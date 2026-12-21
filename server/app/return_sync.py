"""반품 클레임 동기화 (5분 간격) + 반품 대조 — 카페24 반품 상태/claim_code → fc_return_queue.

- 읽기(GET)만 한다.
- 중복 방지: uq_fc_return_queue_open (order_item_id, claim_code) where status='OPEN' + on conflict do nothing.
- 반품 '접수'(R00~R30 등)와 '완료'(R40) 모두 큐에 넣는다. 창고에서 고유번호를 스캔하면 그 큐에 연결된다.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from .models import LogEntry
from .parsers import parse_cafe24_order, return_claim_items

log = logging.getLogger("fixcon.returns")

KST = timezone(timedelta(hours=9), "Asia/Seoul")


class ReturnSyncWorker:
    def __init__(self, client, repo, settings, *, alerter=None, lookback_days: int = 14) -> None:
        self.client = client
        self.repo = repo
        self.settings = settings
        self.alerter = alerter
        self.lookback_days = lookback_days
        self._stopping = False
        self.last_run: datetime | None = None
        self.last_summary: dict[str, Any] = {}

    async def stop(self) -> None:
        self._stopping = True

    async def run(self) -> None:
        interval = max(60, int(getattr(self.settings, "fc_return_sync_interval_sec", 300)))
        # 폴러가 먼저 돈 뒤에 시작하도록 살짝 늦게 출발
        await asyncio.sleep(min(60, interval))
        while not self._stopping:
            try:
                await self.sync_once()
            except Exception as exc:
                log.exception("return sync failed")
                if self.alerter is not None:
                    await self.alerter.send(f"[픽스콘] 반품 동기화 실패: {exc}", key="return-sync-fail")
            for _ in range(interval):
                if self._stopping:
                    return
                await asyncio.sleep(1)

    async def sync_once(self, *, now: datetime | None = None) -> dict[str, Any]:
        now = now or datetime.now(timezone.utc)
        start = now - timedelta(days=self.lookback_days)
        orders: list[dict[str, Any]] = []
        for status in ("R40", "R10", "R00", "R30"):
            try:
                offset = 0
                for _ in range(5):
                    page = await self.client.list_orders(
                        start, now, date_type="order_date", order_status=status, limit=100, offset=offset
                    )
                    orders.extend(page)
                    if len(page) < 100:
                        break
                    offset += 100
            except Exception as exc:
                log.warning("return sync list status=%s failed: %s", status, exc)

        rows: list[dict[str, Any]] = []
        seen_orders: set[str] = set()
        for payload in orders:
            oid = str(payload.get("order_id") or "")
            if not oid or oid in seen_orders:
                continue
            seen_orders.add(oid)
            if not (payload.get("items") or payload.get("order_items")):
                try:
                    payload = await self.client.get_order(oid)
                except Exception as exc:
                    log.warning("return sync get_order %s failed: %s", oid, exc)
                    continue
            parsed = parse_cafe24_order(payload, self.settings.cafe24.store_id, fallback_at=now)
            if not parsed:
                continue
            for item in return_claim_items(parsed):
                purl = next((i for i in parsed["items"] if i["order_item_id"] == item["order_item_id"]), None)
                item["cafe24_variant_code"] = purl["cafe24_variant_code"] if purl else ""
                rows.append(item)

        added = await self.repo.insert_return_queue(rows) if rows else 0
        self.last_run = now
        self.last_summary = {"orders": len(seen_orders), "claim_items": len(rows), "added": added, "at": now.isoformat()}
        if added:
            await self.repo.log(
                LogEntry(
                    direction="INBOUND_RETURN", action="RETURN_SYNC", status="OK",
                    platform="CAFE24", store_id=self.settings.cafe24.store_id,
                    message=f"반품 큐 {added}건 추가(후보 {len(rows)}건)",
                )
            )
        return self.last_summary
