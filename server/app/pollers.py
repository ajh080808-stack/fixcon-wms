"""카페24 본점 주문 폴러 (60초 간격 · 웹훅 즉시 보정) — v2.

- 주문일(order_date) 창: 최근 CAFE24_POLL_LOOKBACK_MIN(기본 30분) — 겹쳐 조회해 경계 유실을 막는다.
- 취소완료일(cancel_complete_date) 창: 최근 CAFE24_CANCEL_LOOKBACK_MIN(기본 24시간).
- 웹훅(90023 주문접수 / 90025 입금상태 / 90026 취소 등)이 오면 해당 주문을 즉시 재조회한다.
- v2 활성 주문 재조회(자동 마감): FC_ACTIVE_RECHECK_INTERVAL_SEC(기본 300초)마다, 활성 단계
  (NEW/PICKING/PICKED/PACKED)와 무송장 대기(READY_NO_TRACKING) 주문 중 cafe24_checked_at 이
  오래된 순으로 최대 FC_ACTIVE_RECHECK_LIMIT(기본 20)건을 개별 GET 으로 재조회한다.
  카페24가 N30/N40/N50 이거나 취소/반품완료면 fc_apply_order_state 가 자동 마감한다.
  (0.8.3: 방문 수령·퀵배송 등 무송장 포장 완료(READY_NO_TRACKING) 주문이 카페24에서 먼저
   발송 처리된 뒤 WMS에 남아 회차 자동 마감을 막던 문제 수정 — 같은 경로로 자동 마감한다.)
  (초당 2회 제한 안에서 60초마다 최대 20건 → 0.33 rps 수준으로 여유)
- 카페24 호출은 전부 GET(읽기)만 한다. 쓰기는 하지 않는다.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from .ledger import Ledger
from .models import LogEntry

log = logging.getLogger("fixcon.poller")

KST = timezone(timedelta(hours=9), "Asia/Seoul")


class Cafe24Poller:
    def __init__(self, client, ledger: Ledger, repo, settings, *, alerter=None) -> None:
        self.client = client
        self.ledger = ledger
        self.repo = repo
        self.settings = settings
        self.alerter = alerter
        self._stopping = False
        self._wake = asyncio.Event()
        self._refresh_ids: list[str] = []
        self.last_poll: datetime | None = None
        self.last_result: dict[str, Any] = {}
        self.poll_count = 0
        self.last_error: str = ""
        self._last_active_recheck: datetime | None = None
        self.active_recheck_summary: dict[str, Any] = {}
        # 테스트에서 sleep을 건너뛰기 위한 훅
        self._initial_delay_sec = float(getattr(settings, "worker_initial_delay_sec", 20))

    async def stop(self) -> None:
        self._stopping = True
        self._wake.set()

    def request_refresh(self, order_id: str | None = None) -> None:
        if order_id:
            oid = str(order_id)
            if oid not in self._refresh_ids:
                self._refresh_ids.append(oid)
                if len(self._refresh_ids) > 50:
                    self._refresh_ids = self._refresh_ids[-50:]
        self._wake.set()

    async def run(self) -> None:
        if self._initial_delay_sec > 0:
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=self._initial_delay_sec)
                self._wake.clear()
            except asyncio.TimeoutError:
                pass
        while not self._stopping:
            try:
                await self.poll_once()
            except Exception as exc:  # 폴러는 절대 죽지 않는다
                self.last_error = str(exc)
                log.exception("cafe24 poll failed")
                if self.alerter is not None:
                    await self.alerter.send(f"[픽스콘] 카페24 주문 폴링 실패: {exc}", key="cafe24-poll-fail")
            interval = max(15, int(self.settings.cafe24.poll_interval_sec))
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=interval)
                self._wake.clear()
                await asyncio.sleep(1.5)  # 웹훅 연타 완충
            except asyncio.TimeoutError:
                pass

    async def poll_once(self, *, now: datetime | None = None) -> dict[str, Any]:
        now = now or datetime.now(timezone.utc)
        applied_total = 0
        errors = 0

        # 1) 웹훅으로 요청된 주문 즉시 재조회
        queued = list(self._refresh_ids)
        self._refresh_ids.clear()
        for oid in queued:
            try:
                res = await self.refresh_order(oid, now=now)
                applied_total += 1 if res.get("applied") else 0
            except Exception as exc:
                errors += 1
                log.warning("refresh order %s failed: %s", oid, exc)

        # 2) 주문일 창
        try:
            applied_total += await self._poll_window(
                now=now, date_type="order_date", lookback_min=self.settings.cafe24.poll_lookback_min
            )
        except Exception as exc:
            errors += 1
            self.last_error = str(exc)
            log.exception("order_date poll failed")

        # 3) 취소완료일 창
        cancel_min = int(self.settings.cafe24.cancel_lookback_min or 0)
        if cancel_min > 0:
            try:
                applied_total += await self._poll_window(
                    now=now, date_type="cancel_complete_date", lookback_min=cancel_min
                )
            except Exception as exc:
                errors += 1
                self.last_error = str(exc)
                log.exception("cancel_complete_date poll failed")

        # 4) 활성 주문 카페24 최신 상태 재조회 → 자동 마감
        recheck: dict[str, Any] = {}
        try:
            recheck = await self.recheck_active(now=now)
        except Exception as exc:
            errors += 1
            log.exception("active recheck failed: %s", exc)
            recheck = {"error": str(exc)}

        self.poll_count += 1
        self.last_poll = now
        self.last_result = {
            "applied": applied_total,
            "errors": errors,
            "refreshed": len(queued),
            "ledger": dict(self.ledger.last_summary or {}),
            "recheck": recheck,
            "at": now.isoformat(),
        }
        if applied_total > 0:
            await self.repo.log(
                LogEntry(
                    direction="INBOUND_ORDER", action="CAFE24_POLL", status="OK",
                    platform="CAFE24", store_id=self.settings.cafe24.store_id,
                    message=f"orders applied={applied_total} errors={errors} {self.ledger.last_summary}",
                )
            )
        return self.last_result

    async def _poll_window(self, *, now: datetime, date_type: str, lookback_min: int) -> int:
        start = now - timedelta(minutes=lookback_min)
        orders: list[dict[str, Any]] = []
        offset = 0
        for _ in range(10):  # 안전 상한 1,000건
            page = await self.client.list_orders(start, now, date_type=date_type, limit=100, offset=offset)
            orders.extend(page)
            if len(page) < 100:
                break
            offset += 100
        applied = 0
        for order in orders:
            order_id = str(order.get("order_id") or "")
            if not order_id:
                continue
            payload = order
            if not (order.get("items") or order.get("order_items")):
                payload = await self.client.get_order(order_id)
            res = await self.ledger.ingest_order_payload(payload, now=now)
            if res.get("applied"):
                applied += 1
        return applied

    async def recheck_active(
        self,
        *,
        now: datetime | None = None,
        force: bool = False,
        limit: int | None = None,
    ) -> dict[str, Any]:
        """활성(NEW/PICKING/PICKED/PACKED)·무송장 대기(READY_NO_TRACKING) 주문의 카페24 최신 상태를 재조회해 자동 마감한다.

        - force=False: FC_ACTIVE_RECHECK_INTERVAL_SEC 마다 1회만 실제 조회.
        - cafe24_checked_at 이 오래된 순으로 최대 limit 건(기본 FC_ACTIVE_RECHECK_LIMIT)만.
        """
        now = now or datetime.now(timezone.utc)
        interval = max(0, int(getattr(self.settings, "fc_active_recheck_interval_sec", 300)))
        if not force and interval > 0 and self._last_active_recheck is not None:
            if (now - self._last_active_recheck).total_seconds() < interval:
                return {"skipped": True, "reason": "interval", "last": dict(self.active_recheck_summary or {})}
        if self.client is None:
            return {"skipped": True, "reason": "no_client"}

        # 수동 [주문 새로고침]과 자동 폴러가 겹치지 않게 PostgreSQL advisory lock 으로 직렬화한다.
        # (이미 다른 쪽이 재확인 중이면 이번 주기는 건너뛴다)
        lock_conn = None
        pool = getattr(self.repo, "pool", None)
        if pool is not None and hasattr(pool, "acquire"):
            try:
                lock_conn = await pool.acquire()
                got = await lock_conn.fetchval("select pg_try_advisory_lock(hashtext('fixcon_cafe24_recheck'))")
                if not got:
                    await pool.release(lock_conn)
                    lock_conn = None
                    return {"skipped": True, "reason": "locked"}
            except Exception as exc:
                log.warning("recheck advisory lock 준비 실패(무시하고 진행): %s", exc)
                if lock_conn is not None:
                    try:
                        await pool.release(lock_conn)
                    except Exception:
                        pass
                    lock_conn = None
        try:
            return await self._recheck_active_run(now=now, limit=limit)
        finally:
            if lock_conn is not None:
                try:
                    await lock_conn.execute("select pg_advisory_unlock(hashtext('fixcon_cafe24_recheck'))")
                except Exception:
                    pass
                try:
                    await self.repo.pool.release(lock_conn)
                except Exception:
                    pass

    async def _recheck_active_run(self, *, now: datetime, limit: int | None) -> dict[str, Any]:
        stale_sec = max(30, int(getattr(self.settings, "fc_active_recheck_stale_sec", 300)))
        max_rows = max(1, int(limit if limit is not None else getattr(self.settings, "fc_active_recheck_limit", 20)))
        # 0.8.3: READY_NO_TRACKING(무송장 포장 완료·발송 대기) 도 포함한다.
        #   카페24에서 N30/N40/N50 이 되면 fc_apply_order_state 가 출고 확정·SHIPPED/CLOSED 로 마감하고
        #   (연결된 무송장 묶음은 fc_recompute_shipment 가 VOIDED 정리, 취소면 fc_release_order 가 정리),
        #   orders AFTER UPDATE 트리거가 fc_maybe_auto_close_cycle 로 회차 마감까지 이어 준다.
        rows = await self.repo.fetch(
            """
            select o.order_id
              from public.fc_orders o
             where o.stage in ('NEW','PICKING','PICKED','PACKED','READY_NO_TRACKING')
               and not o.canceled
               and (o.cafe24_checked_at is null
                    or o.cafe24_checked_at < now() - make_interval(secs => $1))
               and not exists (
                    select 1 from public.fc_shipment_orders so
                      join public.fc_shipments s on s.shipment_id = so.shipment_id
                     where so.order_id = o.order_id and so.removed_at is null
                       and s.status = 'DISPATCH_PENDING'
               )
               and not exists (
                    select 1 from public.fc_dispatch_job_items i
                      join public.fc_dispatch_jobs j on j.job_id = i.job_id
                     where i.order_id = o.order_id and i.status in ('PENDING','SENDING')
                       and j.status in ('QUEUED','RUNNING')
               )
             order by o.cafe24_checked_at nulls first, o.ordered_at asc
             limit $2
            """,
            stale_sec,
            max_rows,
        )
        order_ids = [r["order_id"] for r in rows]
        summary: dict[str, Any] = {
            "checked": 0, "applied": 0, "closed_shipped": 0, "canceled": 0,
            "partial_canceled": 0, "cancel_unacked": 0,
            "active": 0, "errors": 0, "candidates": len(order_ids),
        }
        for oid in order_ids:
            try:
                payload = await self.client.get_order(str(oid))
                res = await self.ledger.ingest_order_payload(payload, now=now)
                summary["checked"] += 1
                if res.get("applied"):
                    summary["applied"] += 1
                action = res.get("state_action") or ""
                if action == "CLOSED_SHIPPED":
                    summary["closed_shipped"] += 1
                elif action == "CANCELED":
                    summary["canceled"] += 1
                elif action in ("PARTIAL_CANCEL", "PARTIAL_CANCEL_PENDING"):
                    summary["partial_canceled"] += 1
                elif action == "ACTIVE":
                    summary["active"] += 1
                if res.get("cancel_unacked"):
                    summary["cancel_unacked"] += 1
            except Exception as exc:
                summary["errors"] += 1
                log.warning("active recheck %s failed: %s", oid, exc)
        self._last_active_recheck = now
        self.active_recheck_summary = summary
        if summary["closed_shipped"] or summary["canceled"] or summary["partial_canceled"]:
            await self.repo.log(
                LogEntry(
                    direction="SYSTEM", action="CAFE24_RECHECK_CLOSE", status="OK",
                    platform="CAFE24", store_id=self.settings.cafe24.store_id,
                    message=f"active recheck closed_shipped={summary['closed_shipped']} canceled={summary['canceled']} "
                            f"partial_canceled={summary['partial_canceled']} cancel_unacked={summary['cancel_unacked']} "
                            f"checked={summary['checked']}",
                )
            )
        return summary

    async def refresh_order(self, order_id: str, *, now: datetime | None = None) -> dict[str, Any]:
        now = now or datetime.now(timezone.utc)
        payload = await self.client.get_order(order_id)
        return await self.ledger.ingest_order_payload(payload, now=now)

    async def refresh_recent(self, *, minutes: int = 180, now: datetime | None = None) -> dict[str, Any]:
        """최근 창 즉시 재조회(웹 '주문 새로고침' 버튼)."""
        now = now or datetime.now(timezone.utc)
        applied = await self._poll_window(now=now, date_type="order_date", lookback_min=minutes)
        recheck = await self.recheck_active(now=now, force=True, limit=100)
        return {"ok": True, "applied": applied, "minutes": minutes, "recheck": recheck}
