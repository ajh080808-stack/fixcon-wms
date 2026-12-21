"""주문 원장 반영(ledger) — 카페24 주문 → fc_orders/fc_order_items → 예약·박스·해제.

흐름(설계 5-3):
  1) 주문·품목 업서트 (fc_orders / fc_order_items — sku 는 variant_code 로 매칭)
  2) 입금완료(paid=T)·취소 아님  → fc_reserve_order(예약) → 박스 흐름이면 fc_create_or_attach_box
     · carrier_kind 가 ROGEN / SAME_DAY_ADD 이면 자동 박스 흐름
       (SAME_DAY_ADD = '당일 추가 주문' 은 같은 거래처의 OPEN 박스에 자동 합포장)
     · QUICK(퀵배송) / VISIT(방문 수령) / FIXCON(픽스콘) / OTHER → 예약만 하고 '수동 출고' 큐로 분리
  3) 취소·전부취소        → fc_release_order (미스캔 예약 해제, 스캔 시리얼은 UNPICK_REQUESTED)
  4) 취소가 아닌데 입금 전(paid!=T) → 아무것도 잡지 않는다(입금 대기는 송장 대기·판매 알림을 만들지 않는다)
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from .models import LogEntry
from .parsers import parse_cafe24_order
from .tracking import BOX_CARRIER_KINDS, MANUAL_CARRIER_KINDS

log = logging.getLogger("fixcon.ledger")


class Ledger:
    def __init__(self, repo, settings) -> None:
        self.repo = repo
        self.settings = settings
        self.last_summary: dict[str, Any] = {}

    def is_box_carrier(self, carrier_kind: str) -> bool:
        if carrier_kind in MANUAL_CARRIER_KINDS:
            return False
        return carrier_kind in BOX_CARRIER_KINDS

    async def ingest_order_payload(
        self, payload: dict[str, Any], *, now: datetime | None = None
    ) -> dict[str, Any]:
        now = now or datetime.now(timezone.utc)
        store_id = self.settings.cafe24.store_id
        order = parse_cafe24_order(payload, store_id, fallback_at=now)
        if order is None:
            return {"applied": False, "reason": "no_order_id"}
        order_id = order["order_id"]

        await self.repo.upsert_order(order)
        await self.repo.upsert_order_items(order["items"])

        summary: dict[str, Any] = {
            "applied": True,
            "order_id": order_id,
            "paid": order["paid"],
            "canceled": order["canceled"],
            "carrier_kind": order["carrier_kind"],
            "actions": [],
        }

        is_paid = str(order["paid"]).upper() == "T"
        if order["canceled"]:
            res = await self.repo.rpc("fc_release_order", order_id, "cafe24 canceled")
            summary["actions"].append({"release": res})
            return summary

        if not is_paid:
            summary["actions"].append({"skip": "not_paid"})
            return summary

        # 예약 (가용 범위에서 잡고 부족분은 shortage 로 남긴다)
        reserve_res = await self.repo.rpc("fc_reserve_order", order_id)
        summary["actions"].append({"reserve": reserve_res})

        if self.is_box_carrier(order["carrier_kind"]):
            box_res = await self.repo.rpc("fc_create_or_attach_box", order_id)
            summary["actions"].append({"box": box_res})
            # 합포장 보류(HELD: 같은 고객 OPEN 박스 2개 이상)는 로그로 남긴다
            if isinstance(box_res, dict) and box_res.get("action") == "HELD":
                await self.repo.log(
                    LogEntry(
                        direction="SYSTEM", action="BOX_MERGE_HELD", status="WARN",
                        platform="CAFE24", store_id=store_id, order_id=order_id,
                        message="같은 거래처 OPEN 박스가 2개 이상이라 자동 합포장을 보류했습니다",
                    )
                )
        else:
            summary["actions"].append({"manual": order["carrier_kind"]})

        await self.repo.log(
            LogEntry(
                direction="INBOUND_ORDER", action="ORDER_APPLIED", status="OK",
                platform="CAFE24", store_id=store_id, order_id=order_id,
                message=f"carrier={order['carrier_kind']} items={len(order['items'])} "
                        f"actions={[list(a.keys())[0] for a in summary['actions']]}",
            )
        )
        return summary

    async def ingest_orders(self, payloads: list[dict[str, Any]], *, now: datetime | None = None) -> dict[str, Any]:
        counts = {"orders": 0, "applied": 0, "released": 0, "boxes": 0, "manual": 0, "held": 0, "errors": 0}
        for payload in payloads:
            try:
                res = await self.ingest_order_payload(payload, now=now)
                if not res.get("applied"):
                    continue
                counts["orders"] += 1
                counts["applied"] += 1
                for act in res.get("actions", []):
                    if "release" in act:
                        counts["released"] += 1
                    elif "box" in act:
                        action = (act["box"] or {}).get("action")
                        if action in ("CREATED", "MERGED_ADDITION"):
                            counts["boxes"] += 1
                        elif action == "HELD":
                            counts["held"] += 1
                    elif "manual" in act:
                        counts["manual"] += 1
            except Exception as exc:  # 주문 1건 실패가 폴링 전체를 막지 않는다
                counts["errors"] += 1
                log.exception("ingest order failed: %s", exc)
        self.last_summary = counts
        return counts
