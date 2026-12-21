"""일일 대조(reconcile-daily, 매일 03:30 KST) — 읽기 전용.

- fc_serials 상태별 수 ↔ fc_item_stock 카운터(in_stock_qty/boxed_qty/discarded_qty)
- 활성 박스 바인딩 수 ↔ fc_serials RESERVED 수
- 불일치 SKU 가 있으면 sync_logs(WARN) + 알림(alerter).
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from .models import LogEntry

log = logging.getLogger("fixcon.reconcile")
KST = timezone(timedelta(hours=9), "Asia/Seoul")


def seconds_until_next_run(now: datetime, hour: int, minute: int) -> float:
    local = now.astimezone(KST)
    target = local.replace(hour=hour % 24, minute=minute % 60, second=0, microsecond=0)
    if target <= local:
        target += timedelta(days=1)
    return max(1.0, (target - local).total_seconds())


class ReconcileWorker:
    def __init__(self, repo, settings, *, alerter=None) -> None:
        self.repo = repo
        self.settings = settings
        self.alerter = alerter
        self._stopping = False
        self.last_run: datetime | None = None
        self.last_summary: dict = {}

    async def stop(self) -> None:
        self._stopping = True

    async def run(self) -> None:
        initial = float(getattr(self.settings, "fc_reconcile_initial_delay_sec", 600))
        total = initial
        while total > 0 and not self._stopping:
            step = min(5.0, total)
            await asyncio.sleep(step)
            total -= step
        while not self._stopping:
            try:
                await self.run_once()
            except Exception:
                log.exception("reconcile failed")
            wait = seconds_until_next_run(
                datetime.now(timezone.utc),
                int(getattr(self.settings, "fc_reconcile_hour", 3)),
                int(getattr(self.settings, "fc_reconcile_minute", 30)),
            )
            slept = 0.0
            while slept < wait and not self._stopping:
                step = min(30.0, wait - slept)
                await asyncio.sleep(step)
                slept += step

    async def run_once(self, *, now: datetime | None = None) -> dict:
        now = now or datetime.now(timezone.utc)
        mismatches = await self.repo.reconcile_stock_mismatches()
        self.last_run = now
        self.last_summary = {"mismatches": len(mismatches), "sample": mismatches[:10], "at": now.isoformat()}
        if mismatches:
            msg = f"일일 재고 대조 불일치 {len(mismatches)}개 SKU: " + ", ".join(
                f"{m['sku']}(stock {m['in_stock_qty']}/{m['boxed_qty']}/{m['discarded_qty']} vs serial {m['ser_in_stock']}/{m['ser_boxed']}/{m['ser_discarded']}, bind {m['active_bind']})"
                for m in mismatches[:5]
            )
            await self.repo.log(
                LogEntry(
                    direction="SYSTEM", action="RECONCILE_DAILY", status="WARN",
                    message=msg[:1000], response={"mismatches": mismatches[:50]},
                )
            )
            if self.alerter is not None:
                await self.alerter.send(f"[픽스콘] {msg[:400]}", key="reconcile-mismatch", force=True)
        else:
            await self.repo.log(
                LogEntry(
                    direction="SYSTEM", action="RECONCILE_DAILY", status="OK",
                    message="fc_serials ↔ fc_item_stock ↔ 박스 바인딩 일치",
                )
            )
        return self.last_summary
