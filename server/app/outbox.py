"""재고 outbox 워커 — 가용 수량(available_qty)을 카페24 품목 재고로 PUT.

원칙(설계 5-6):
- 절대 수량 PUT 만 보낸다(증감 API 없음). 목표값은 처리 직전 v_fc_item_stock 기준으로 다시 읽는다.
- FC_STOCK_PUSH_DRY_RUN=true 이면 실제 PUT 을 보내지 않고 outbox 를 DONE(메시지에 DRY_RUN)으로 끝낸다.
  last_pushed_qty 는 실제 PUT 성공 때만 갱신한다.
- 잠금장치: push_locked(초기 미전환) · use_inventory='F' · 급락 차단 · version 낙관 잠금.
- 다른 PENDING 행은 최신 행 처리 시 superseded 로 정리한다.
"""
from __future__ import annotations

import asyncio
import logging
import random
from datetime import datetime, timedelta, timezone

from .models import LogEntry

log = logging.getLogger("fixcon.outbox")


def backoff_seconds(attempts: int, *, max_sec: int = 300, jitter: float = 1.0) -> float:
    base = min(max_sec, (2 ** max(1, attempts)) * 2)
    return float(base) + (random.uniform(0, jitter) if jitter else 0.0)


class StockOutboxWorker:
    def __init__(self, repo, settings, client, *, alerter=None, jitter: float = 1.0) -> None:
        self.repo = repo
        self.settings = settings
        self.client = client
        self.alerter = alerter
        self.jitter = jitter
        self._wake = asyncio.Event()
        self._stopping = False
        self.pushed: list[dict] = []
        self.last_run: datetime | None = None
        self.last_summary: dict = {}

    def wake(self) -> None:
        self._wake.set()

    async def stop(self) -> None:
        self._stopping = True
        self._wake.set()

    @property
    def dry_run(self) -> bool:
        return bool(getattr(self.settings, "fc_stock_push_dry_run", True))

    async def run(self) -> None:
        while not self._stopping:
            try:
                await self.run_once()
            except Exception:  # 워커는 절대 죽지 않는다
                log.exception("outbox loop error")
            interval = max(1, int(getattr(self.settings, "fc_outbox_interval_sec", 2)))
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=interval)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()

    def drop_block_reason(self, last_pushed: int | None, target_qty: int) -> str:
        if last_pushed is None:
            return ""
        last = int(last_pushed)
        target = max(0, int(target_qty))
        if target >= last:
            return ""
        from_limit = int(getattr(self.settings, "fc_stock_drop_block_from", 5) or 0)
        delta_limit = int(getattr(self.settings, "fc_stock_drop_block_delta", 10) or 0)
        if from_limit > 0 and target == 0 and last >= from_limit:
            return f"급락 차단: 채널 {last}개 → 0개(기준 {from_limit}개 이상)"
        if delta_limit > 0 and (last - target) >= delta_limit:
            return f"급락 차단: 채널 {last}개 → {target}개(한 번에 {last - target}개 감소)"
        return ""

    async def run_once(self, *, now: datetime | None = None) -> dict:
        now = now or datetime.now(timezone.utc)
        self.last_run = now
        limit = max(1, int(getattr(self.settings, "fc_outbox_batch", 10)))
        items = await self.repo.pending_outbox(limit)
        summary = {"checked": 0, "dry_run": 0, "done": 0, "blocked": 0, "skipped": 0, "retry": 0, "dead": 0}
        for item in items:
            summary["checked"] += 1
            try:
                kind = await self._process(item, now=now)
                summary[kind] = summary.get(kind, 0) + 1
            except Exception as exc:  # 한 건 실패가 나머지를 막지 않는다
                log.exception("outbox item %s failed: %s", item["id"], exc)
                await self._retry_or_dead(item, str(exc), now=now, summary=summary)
        self.last_summary = summary
        return summary

    async def _process(self, item, *, now: datetime) -> str:
        sku = item["sku"]
        state = await self.repo.load_stock_state(sku)
        if state is None:
            await self.repo.finish_outbox(item["id"], sku, "DEAD_LETTER", message="품목 재고 행 없음")
            return "dead"

        target_qty = int(state["available_qty"])
        attempts = int(item["attempts"] or 0)

        if state["push_locked"]:
            await self.repo.finish_outbox(item["id"], sku, "BLOCKED", message="push_locked: 초기 미전환 품목",
                                          blocked_reason="push_locked", attempts_delta=0)
            return "blocked"

        if str(state["use_inventory"] or "T") == "F":
            await self.repo.finish_outbox(item["id"], sku, "BLOCKED", message="use_inventory=F — 카페24가 재고를 차감하지 않는 품목",
                                          blocked_reason="use_inventory_F", attempts_delta=0)
            return "blocked"

        last_pushed = state["last_pushed_qty"]
        if last_pushed is not None and int(last_pushed) == target_qty:
            await self.repo.finish_outbox(item["id"], sku, "DONE", message=f"변경 없음(이미 {target_qty})", attempts_delta=0)
            return "skipped"

        reason = self.drop_block_reason(last_pushed, target_qty)
        if reason:
            if self.dry_run:
                await self.repo.finish_outbox(item["id"], sku, "DONE",
                                              message=f"DRY_RUN: 보냈다면 BLOCKED — {reason}", attempts_delta=0)
                return "dry_run"
            await self.repo.finish_outbox(item["id"], sku, "BLOCKED", message=reason, blocked_reason="drop_block", attempts_delta=0)
            if self.alerter is not None:
                await self.alerter.send(
                    f"[픽스콘] 재고 급락 보류: {sku} 목표 {target_qty}. {reason}",
                    key=f"dropblock:{sku}:{target_qty}",
                )
            return "blocked"

        product_no = str(state["cafe24_product_no"])
        variant_code = str(state["cafe24_variant_code"])
        outcome = await self.client.push_stock(product_no, variant_code, target_qty, dry_run=self.dry_run)

        if outcome.get("dry_run"):
            await self.repo.finish_outbox(item["id"], sku, "DONE", message=outcome.get("message", "DRY_RUN"), attempts_delta=0)
            self.pushed.append({"sku": sku, "target": target_qty, "status": "DRY_RUN"})
            await self.repo.log(
                LogEntry(
                    direction="OUTBOUND_STOCK", action="STOCK_PUSH_DRY_RUN", status="DRY_RUN",
                    platform="CAFE24", store_id=self.settings.cafe24.store_id, sku=sku,
                    qty_before=int(last_pushed) if last_pushed is not None else None,
                    qty_after=target_qty, delta=(target_qty - int(last_pushed)) if last_pushed is not None else None,
                    request=outcome.get("request"), message=outcome.get("message"),
                )
            )
            return "dry_run"

        if outcome.get("ok"):
            after = outcome.get("after")
            new_pushed = int(after) if after is not None else target_qty
            await self.repo.mark_stock_pushed(sku, new_pushed, int(state["version"]))
            await self.repo.finish_outbox(item["id"], sku, "DONE", message=outcome.get("message", ""),
                                          http_status=outcome.get("http_status"), attempts_delta=1)
            self.pushed.append({"sku": sku, "target": target_qty, "status": "DONE"})
            await self.repo.log(
                LogEntry(
                    direction="OUTBOUND_STOCK", action="STOCK_PUSH", status="OK",
                    platform="CAFE24", store_id=self.settings.cafe24.store_id, sku=sku,
                    qty_before=int(last_pushed) if last_pushed is not None else None,
                    qty_after=target_qty, http_status=outcome.get("http_status"),
                    request=outcome.get("request"), response=outcome.get("response"),
                    message=outcome.get("message"),
                )
            )
            return "done"

        if outcome.get("permanent"):
            await self.repo.finish_outbox(item["id"], sku, "DEAD_LETTER", message=outcome.get("message", ""),
                                          http_status=outcome.get("http_status"), attempts_delta=1)
            if self.alerter is not None:
                await self.alerter.send(
                    f"[픽스콘] 재고 전송 실패(DEAD_LETTER): {sku} 목표 {target_qty}. 원인: {outcome.get('message')}",
                    key=f"dead:{sku}:{item['id']}",
                )
            return "dead"

        await self._retry_or_dead(item, outcome.get("message", "error"), now=now, summary=None,
                                  http_status=outcome.get("http_status"), attempts_override=attempts)
        return "retry"

    async def _retry_or_dead(self, item, message: str, *, now: datetime, summary: dict | None,
                             http_status: int | None = None, attempts_override: int | None = None) -> None:
        attempts = int(attempts_override if attempts_override is not None else (item["attempts"] or 0))
        max_attempts = int(getattr(self.settings, "fc_outbox_max_attempts", 5))
        sku = item["sku"]
        if attempts + 1 >= max_attempts:
            await self.repo.finish_outbox(item["id"], sku, "DEAD_LETTER", message=message, http_status=http_status, attempts_delta=1)
            if summary is not None:
                summary["dead"] = summary.get("dead", 0) + 1
            if self.alerter is not None:
                await self.alerter.send(f"[픽스콘] 재고 전송 실패(DEAD_LETTER): {sku}. 원인: {message}",
                                        key=f"dead:{sku}:{item['id']}")
            return
        retry_at = now + timedelta(
            seconds=backoff_seconds(attempts + 1, max_sec=int(getattr(self.settings, "fc_outbox_max_backoff_sec", 300)), jitter=self.jitter)
        )
        await self.repo.finish_outbox(item["id"], sku, "PENDING", message=message, http_status=http_status,
                                      retry_at=retry_at, attempts_delta=1)
        if summary is not None:
            summary["retry"] = summary.get("retry", 0) + 1
