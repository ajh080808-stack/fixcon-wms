"""주문 원장 반영(ledger) — v2: 카페24 주문 → fc_orders/fc_order_items → fc_apply_order_state.

v2 흐름
  1) 주문·품목 업서트 (fc_orders / fc_order_items — sku 는 variant_code 로 매칭)
  2) DB RPC fc_apply_order_state(order_id, 카페24 상태, 취소여부, 전품목 발송여부) 로 상태 반영
     - 취소/반품완료      → 예약 해제 + stage CANCELED (1차 피킹분은 unpick 요청)
     - N30/N40/N50(전품목) → 이미 발송됨 → 출고 확정·재고 차감·stage SHIPPED/CLOSED 로 자동 마감
     - 활성 입금완료       → fc_reserve_order (수량 예약만; 자동 합포장 박스는 만들지 않는다)
     - 입금 전            → 아무것도 잡지 않는다
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from .models import LogEntry
from .parsers import parse_cafe24_order
from .status_map import CAFE24_SHIPPED_STATUSES

log = logging.getLogger("fixcon.ledger")

SHIPPED_CODES = frozenset(CAFE24_SHIPPED_STATUSES)


class Ledger:
    def __init__(self, repo, settings) -> None:
        self.repo = repo
        self.settings = settings
        self.last_summary: dict[str, Any] = {}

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

        items = order.get("items") or []
        active_items = [it for it in items if int(it.get("canceled_qty") or 0) < int(it.get("ordered_qty") or 0)]
        statuses = [str(it.get("cafe24_item_status") or "").upper() for it in (active_items or items)]
        all_shipped = bool(active_items) and all(s in SHIPPED_CODES for s in statuses)
        # 전체 취소(모든 품목 canceled_qty >= ordered_qty)만 취소로 본다.
        # 한 품목만 취소되고 다른 품목이 남은 혼합 주문은 활성/발송 상태로 판단한다.
        all_canceled = bool(items) and all(
            int(it.get("canceled_qty") or 0) >= int(it.get("ordered_qty") or 0) for it in items
        )
        # 부분 취소: 일부 품목만(또는 수량 일부만) 취소됐고 주문은 활성인 경우 → DB 가 취소 확인 배너를 띄운다.
        partially_canceled = (not all_canceled) and any(
            0 < int(it.get("canceled_qty") or 0) < int(it.get("ordered_qty") or 0) for it in items
        )
        canceled = bool(order.get("canceled")) or all_canceled
        status = str((statuses[0] if statuses else "") or order.get("order_status_summary") or "").upper()

        state_res = await self.repo.rpc("fc_apply_order_state", order_id, status, canceled, all_shipped)
        action = state_res.get("action") if isinstance(state_res, dict) else None

        summary: dict[str, Any] = {
            "applied": True,
            "order_id": order_id,
            "paid": order["paid"],
            "canceled": canceled,
            "partial_canceled": partially_canceled,
            "cancel_unacked": bool((state_res or {}).get("cancel_unacked")) if isinstance(state_res, dict) else False,
            "all_shipped": all_shipped,
            "status": status,
            "carrier_kind": order["carrier_kind"],
            "state_action": action,
            "stage": (state_res or {}).get("stage") if isinstance(state_res, dict) else None,
            "actions": [{"state": state_res}],
        }

        await self.repo.log(
            LogEntry(
                direction="INBOUND_ORDER", action="ORDER_APPLIED", status="OK",
                platform="CAFE24", store_id=store_id, order_id=order_id,
                message=f"status={status} canceled={canceled} partial={partially_canceled} shipped={all_shipped} "
                        f"carrier={order['carrier_kind']} items={len(items)} action={action}",
            )
        )
        return summary

    async def ingest_orders(self, payloads: list[dict[str, Any]], *, now: datetime | None = None) -> dict[str, Any]:
        counts = {"orders": 0, "applied": 0, "canceled": 0, "partial_canceled": 0, "closed_shipped": 0, "active": 0, "errors": 0}
        for payload in payloads:
            try:
                res = await self.ingest_order_payload(payload, now=now)
                if not res.get("applied"):
                    continue
                counts["orders"] += 1
                counts["applied"] += 1
                action = res.get("state_action") or ""
                if action == "CANCELED":
                    counts["canceled"] += 1
                elif action in ("PARTIAL_CANCEL", "PARTIAL_CANCEL_PENDING"):
                    counts["partial_canceled"] += 1
                elif action == "CLOSED_SHIPPED":
                    counts["closed_shipped"] += 1
                elif action == "ACTIVE":
                    counts["active"] += 1
            except Exception as exc:  # 주문 1건 실패가 폴링 전체를 막지 않는다
                counts["errors"] += 1
                log.exception("ingest order failed: %s", exc)
        self.last_summary = counts
        return counts
