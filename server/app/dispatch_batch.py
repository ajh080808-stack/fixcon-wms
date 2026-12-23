"""막판 일괄 발송처리 워커/서비스 (설계 5-5 · 7-3).

흐름
  1) [일괄 카페24 발송처리] 버튼 → fc_dispatch_job_create (PACKED·tracking 있는 박스의 활성 주문별 job item)
  2) 잡 실행(begin) → 박스 DISPATCH_PENDING
  3) 항목마다:
     a. Precheck: GET /admin/orders/{order_id} (items, receivers) 최신 상태
        - 이미 같은 송장으로 발송됨(배송조회 GET shipments) → ALREADY_SENT 성공 확정
        - 취소·반품·부분취소·입금대기·교환·클레임 → REFUSED(refusal_code) 기록,
          취소/반품이면 fc_release_order 로 박스 연결 해제·UNPICK 경고
     b. DISPATCH_DRY_RUN=true 이면 실제 POST 없이 SKIPPED('DRY_RUN') 로 기록만 남긴다.
     c. 실제 실행: 건별 POST /admin/orders/{order_id}/shipments (아날로 운영 검증 형식) →
        2xx 성공 → fc_confirm_dispatch_result(성공). 타임아웃은 즉시 재시도하지 않고
        사후 조회(GET shipments / GET order 상태 N30)로 확인되면 ALREADY_SENT 로 확정.
  4) finalize: 잡 상태(DONE/PARTIAL/FAILED)와 카운터 계산.
안전장치
  - SHIPPED 는 단방향(성공 확정 후 롤백 없음).
  - 모든 상태 변경은 fc_confirm_dispatch_result 안에서만 일어난다.
"""
from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timezone
from typing import Any

from .models import LogEntry
from .status_map import (
    REFUSAL_CANCELED,
    REFUSAL_RETURNED,
    aggregate_refusal,
    cafe24_fail_kind,
    cafe24_fail_reason,
    cafe24_group_fail_kinds,
)
from .tracking import is_tracking_number, normalize_tracking

log = logging.getLogger("fixcon.dispatch")


class DispatchBatchService:
    def __init__(self, repo, settings, client, *, alerter=None) -> None:
        self.repo = repo
        self.settings = settings
        self.client = client
        self.alerter = alerter
        self._locks: dict[int, asyncio.Lock] = {}
        self._tasks: set[asyncio.Task] = set()
        self.last_result: dict[str, Any] = {}

    @property
    def dry_run(self) -> bool:
        return bool(getattr(self.settings, "dispatch_dry_run", True))

    @property
    def shipping_status(self) -> str:
        return getattr(self.settings, "dispatch_shipping_status", "shipping") or "shipping"

    def _lock_for(self, job_id: int) -> asyncio.Lock:
        lock = self._locks.get(job_id)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[job_id] = lock
        return lock

    async def create_job(
        self,
        *,
        shipment_ids: list[int] | None = None,
        scope: str = "packed",
        requested_by: str = "",
        trigger_type: str = "MANUAL",
    ) -> dict[str, Any]:
        return await self.repo.dispatch_job_create(shipment_ids, scope, requested_by, trigger_type)

    async def _find_pending_cancel(self, shipment_ids: list[int] | None) -> dict[str, Any] | None:
        """취소 확인 대기 중인 주문이 있는 PACKED 묶음이면 그 주문/묶음 정보를 돌려준다.

        카페24에서 취소가 감지되어도 작업자가 [취소 확인]을 누르기 전에는 발송처리하면 안 된다.
        (DB 쪽 트리거 trg_fc_dispatch_job_items_guard_cancel 과 이중 방어)
        """
        try:
            rows = await self.repo.fetch(
                """
                select o.order_id, s.shipment_id
                  from public.fc_shipments s
                  join public.fc_orders o
                    on o.cancel_kind is not null and o.cancel_ack_at is null
                   and (o.cancel_shipment_id = s.shipment_id
                        or exists (select 1 from public.fc_shipment_orders so
                                    where so.shipment_id = s.shipment_id and so.order_id = o.order_id
                                      and so.removed_at is null))
                 where s.status = 'PACKED'
                   and ($1::bigint[] is null or s.shipment_id = any($1::bigint[]))
                 order by o.cancel_detected_at nulls first, o.order_id
                 limit 1
                """,
                shipment_ids,
            )
        except Exception as exc:  # 조회 실패가 발송처리 자체를 막지는 않는다(DB 트리거가 최종 방어)
            log.warning("pending cancel 조회 실패(무시): %s", exc)
            return None
        if rows:
            row = rows[0]
            return {"order_id": str(row["order_id"]), "shipment_id": int(row["shipment_id"])}
        return None

    async def create_and_run(
        self,
        *,
        shipment_ids: list[int] | None = None,
        scope: str = "packed",
        requested_by: str = "",
        trigger_type: str = "MANUAL",
        background: bool = False,
        confirmed: bool = False,
        operator: str = "",
    ) -> dict[str, Any]:
        # v0.7.0(v2.9) 안전 가드: 웹앱 [카페24 송장번호 일괄 전송] → 확인 모달([확인 후 실제 카페24 전송])을
        # 눌러 confirmed=true 로 들어온 요청만 잡을 만들고 실행한다. 확인 없는 요청은 잡조차 만들지 않는다.
        if not confirmed:
            return {
                "ok": False,
                "error": "confirmation_required",
                "message": "확인 모달 승인(confirmed=true) 없이는 카페24로 전송할 수 없습니다.",
            }
        bad = await self._find_pending_cancel(shipment_ids)
        if bad is not None:
            return {
                "ok": False,
                "error": "pending_cancel",
                "message": "취소 확인 대기 중인 주문이 있는 묶음은 발송처리할 수 없습니다. 먼저 [취소 확인]을 눌러 주세요: "
                           + bad["order_id"],
                "order_id": bad["order_id"],
                "shipment_id": bad["shipment_id"],
            }
        created = await self.create_job(
            shipment_ids=shipment_ids, scope=scope, requested_by=requested_by, trigger_type=trigger_type
        )
        if not created or not created.get("ok"):
            return created or {"ok": False, "error": "no_targets"}
        job_id = int(created["job_id"])
        # 승인 기록(confirmed_at/confirmed_by) — run_job 은 이 기록이 없는 잡을 실행하지 않는다(이중 가드)
        await self._mark_confirmed(job_id, operator or requested_by)
        if background:
            # v0.8.0(v2.9.8): 비동기 잡 — 요청은 즉시 job_id 를 돌려주고 실행은 백그라운드 태스크가 맡는다.
            # (서버 동기 순차 처리 91.6초 > Caddy 60초 → 504/CORS 누락 → Failed to fetch 재발 방지)
            self._spawn_job(job_id, f"dispatch-job-{job_id}")
            return {"ok": True, "job_id": job_id, "status": "QUEUED", "started": True,
                    "shipment_count": created.get("shipment_count"), "order_count": created.get("order_count")}
        result = await self.run_job(job_id)
        return {"ok": True, "job_id": job_id, **result}

    def _spawn_job(self, job_id: int, name: str) -> asyncio.Task:
        task = asyncio.create_task(self.run_job(job_id), name=name)
        self._tasks.add(task)
        task.add_done_callback(self._job_task_done)
        return task

    def _job_task_done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            log.error("dispatch job task failed: %s", exc, exc_info=exc)

    async def _mark_confirmed(self, job_id: int, operator: str) -> None:
        fn = getattr(self.repo, "dispatch_job_confirm", None)
        if fn is not None:
            await fn(job_id, operator or "")

    async def _job_is_confirmed(self, job_id: int) -> bool:
        """확인 모달 승인(confirmed_at)이 기록된 잡인지 확인한다. 확인 기록이 없으면 전송하지 않는다."""
        try:
            job = await self.repo.get_job(job_id)
        except Exception:
            return False
        if job is None:
            return False
        try:
            val = job.get("confirmed_at") if hasattr(job, "get") else job["confirmed_at"]
        except Exception:
            return False
        return bool(val)

    async def run_job(self, job_id: int, *, now: datetime | None = None) -> dict[str, Any]:
        async with self._lock_for(job_id):
            # 이중 가드: 승인 기록이 없는 잡은 begin 조차 하지 않는다(백그라운드 재시도·직접 호출 포함)
            if not await self._job_is_confirmed(job_id):
                return {"ok": False, "error": "not_confirmed", "job_id": job_id,
                        "message": "확인 모달 승인(confirmed)이 기록되지 않은 잡은 실행하지 않습니다."}
            now = now or datetime.now(timezone.utc)
            begin = await self.repo.rpc("fc_dispatch_job_begin", job_id)
            if not begin or not begin.get("ok"):
                return begin or {"ok": False, "error": "begin_failed"}
            items = await self.repo.pending_job_items(job_id)
            summary = {"job_id": job_id, "processed": 0, "sent": 0, "already": 0, "refused": 0,
                       "failed": 0, "dry_run": 0, "skipped": 0}
            for item in items:
                try:
                    outcome = await self._process_item(item, now=now)
                    summary["processed"] += 1
                    key = outcome.get("outcome", "failed")
                    summary[key] = summary.get(key, 0) + 1
                except Exception as exc:  # 한 항목 실패가 잡 전체를 막지 않는다
                    log.exception("dispatch item %s failed: %s", item["id"], exc)
                    await self.repo.rpc(
                        "fc_confirm_dispatch_result", int(item["id"]), False, "error", None,
                        f"처리 예외: {exc}", "{}", False, False,
                    )
                    summary["failed"] += 1
            final = await self.repo.rpc("fc_dispatch_job_finalize", job_id)
            summary["final"] = final
            self.last_result = summary
            await self.repo.log(
                LogEntry(
                    direction="OUTBOUND_DISPATCH", action="DISPATCH_JOB", status="OK",
                    platform="CAFE24", store_id=self.settings.cafe24.store_id,
                    message=f"job={job_id} {summary} dry_run={self.dry_run}",
                )
            )
            return summary

    async def _already_shipped(self, order_id: str, tracking_no: str) -> bool:
        try:
            rows = await self.client.get_order_shipments(order_id)
        except Exception:
            return False
        for sh in rows:
            if normalize_tracking(sh.get("tracking_no")) == normalize_tracking(tracking_no):
                return True
        return False

    async def _process_item(self, item, *, now: datetime) -> dict[str, Any]:
        job_item_id = int(item["id"])
        order_id = str(item["order_id"])
        tracking_no = normalize_tracking(item["tracking_no"])
        codes = list(item["order_item_codes"] or [])

        if not is_tracking_number(tracking_no):
            await self.repo.rpc(
                "fc_confirm_dispatch_result", job_item_id, False, "error", None,
                f"송장번호 형식이 아닙니다: {tracking_no}", "{}", False, False,
            )
            return {"outcome": "failed"}

        # 1) 이미 같은 송장으로 발송처리 됐는지 확인(중복 방어)
        if await self._already_shipped(order_id, tracking_no):
            await self.repo.rpc(
                "fc_confirm_dispatch_result", job_item_id, True, None, 200,
                "이미 같은 송장으로 발송처리됨(재조회 확인)", json.dumps({"already_sent": True}), True, False,
            )
            return {"outcome": "already"}

        # 2) 최신 주문 상태 Precheck
        payload: dict[str, Any] | None
        try:
            payload = await self.client.get_order(order_id)
        except Exception as exc:
            await self.repo.rpc(
                "fc_confirm_dispatch_result", job_item_id, False, "error", None,
                f"주문 조회 실패: {exc}", "{}", False, False,
            )
            return {"outcome": "failed"}

        matched, kinds, first_reason = cafe24_group_fail_kinds(payload, order_id, codes)
        if matched == 0 and isinstance(payload, dict):
            # 주문 응답에 우리 품목 코드가 없으면 품목 상태를 직접 못 본다 → 보수적으로 재시도(FAILED)
            order_obj = payload.get("order") if isinstance(payload.get("order"), dict) else payload
            order_items = order_obj.get("items") or []
            if order_items:
                # 코드가 비어 있으면 주문의 전체 품목 상태로 판단
                kinds2: list[str] = []
                paid = str(order_obj.get("paid") or "")
                for it in order_items:
                    st = str(it.get("order_status") or it.get("status") or "")
                    k = cafe24_fail_kind(st, paid=paid)
                    if k:
                        kinds2.append(k)
                kinds = kinds2
        if kinds:
            refusal = aggregate_refusal(kinds, total=max(1, matched or len(codes) or 1))
            message = first_reason or cafe24_fail_reason("", paid="") or refusal
            await self.repo.rpc(
                "fc_confirm_dispatch_result", job_item_id, False, refusal, 409,
                message, json.dumps({"kinds": kinds}), False, False,
            )
            if refusal in (REFUSAL_CANCELED, REFUSAL_RETURNED) or refusal == "partial_canceled":
                # 취소·반품이면 박스 연결 해제·UNPICK 경고(이미 스캔한 시리얼은 작업자가 꺼내 확인)
                await self.repo.rpc("fc_release_order", order_id, f"dispatch refused: {refusal}")
            if self.alerter is not None and refusal in (REFUSAL_CANCELED, REFUSAL_RETURNED):
                await self.alerter.send(
                    f"[픽스콘] 발송처리 취소·반품 경고: 주문 {order_id} / 송장 {tracking_no} — 박스에서 빼세요",
                    key=f"refused:{order_id}:{tracking_no}",
                )
            return {"outcome": "refused"}

        # 3) DRY_RUN — 실제 쓰기 없이 기록만
        if self.dry_run:
            await self.repo.rpc(
                "fc_confirm_dispatch_result", job_item_id, True, None, 200,
                f"DRY_RUN: 카페24 발송처리 생략(POST /orders/{order_id}/shipments, 송장 {tracking_no}, 품목 {len(codes)}건) — 실제로는 보내지 않았습니다",
                json.dumps({"dry_run": True, "order_id": order_id, "tracking_no": tracking_no}),
                False, True,
            )
            await self.repo.log(
                LogEntry(
                    direction="OUTBOUND_DISPATCH", action="DISPATCH_DRY_RUN", status="DRY_RUN",
                    platform="CAFE24", store_id=self.settings.cafe24.store_id, order_id=order_id,
                    message=f"DRY_RUN 발송처리(생략): tracking={tracking_no} items={codes}",
                )
            )
            return {"outcome": "dry_run"}

        # 4) 실제 발송처리 POST (건별 — 아날로 운영 검증 형식)
        body = self.client.build_shipment_payload(
            order_id, tracking_no, codes,
            shipping_company_code=getattr(self.settings, "dispatch_shipping_company_code", "0004"),
            status=self.shipping_status,
        )
        try:
            status_code, resp_body = await self.client.create_order_shipment(order_id, body)
        except Exception as exc:
            # 타임아웃·네트워크 — 즉시 재시도 금지. 사후 조회로 이미 등록됐는지 확인한다.
            if await self._already_shipped(order_id, tracking_no):
                await self.repo.rpc(
                    "fc_confirm_dispatch_result", job_item_id, True, None, 200,
                    "타임아웃 후 재조회에서 발송처리 확인(ALREADY_SENT)", json.dumps({"rechecked": True}),
                    True, False,
                )
                return {"outcome": "already"}
            await self.repo.rpc(
                "fc_confirm_dispatch_result", job_item_id, False, "error", None,
                f"발송처리 요청 예외: {exc}", "{}", False, False,
            )
            return {"outcome": "failed"}

        if 200 <= status_code < 300:
            await self.repo.rpc(
                "fc_confirm_dispatch_result", job_item_id, True, None, status_code,
                "카페24 발송처리 성공", json.dumps(resp_body, ensure_ascii=False, default=str), False, False,
            )
            return {"outcome": "sent"}

        # 4xx/5xx: 응답에 이미 등록됐다는 내용이면 성공 처리(사후 조회 우선)
        if await self._already_shipped(order_id, tracking_no):
            await self.repo.rpc(
                "fc_confirm_dispatch_result", job_item_id, True, None, status_code,
                "응답 오류였지만 재조회에서 발송처리 확인(ALREADY_SENT)",
                json.dumps(resp_body, ensure_ascii=False, default=str), True, False,
            )
            return {"outcome": "already"}

        # 주문 상태를 다시 읽어 거절 사유 분류
        refusal = "error"
        message = f"카페24 응답 HTTP {status_code}"
        try:
            payload2 = await self.client.get_order(order_id)
            _, kinds2, reason2 = cafe24_group_fail_kinds(payload2, order_id, codes)
            if kinds2:
                refusal = aggregate_refusal(kinds2, total=max(1, len(codes) or 1))
                message = reason2 or message
            elif status_code in (400, 409, 422):
                refusal = "error"
        except Exception:
            pass
        await self.repo.rpc(
            "fc_confirm_dispatch_result", job_item_id, False, refusal, status_code,
            message, json.dumps(resp_body, ensure_ascii=False, default=str), False, False,
        )
        return {"outcome": "refused" if refusal != "error" else "failed"}

    async def retry_job(self, job_id: int, *, background: bool = True, confirmed: bool = False,
                        operator: str = "") -> dict[str, Any]:
        # 재시도도 웹앱 확인 모달 승인(confirmed=true)이 있어야만 실행한다.
        if not confirmed:
            return {"ok": False, "error": "confirmation_required",
                    "message": "확인 모달 승인(confirmed=true) 없이는 재전송할 수 없습니다."}
        reset = await self.repo.reset_failed_job_items(job_id)
        if reset == 0:
            return {"ok": False, "error": "nothing_to_retry", "message": "재시도할 항목이 없습니다"}
        await self._mark_confirmed(job_id, operator)
        job = await self.repo.get_job(job_id)
        if job is not None:
            await self.repo.pool.execute(
                "update public.fc_dispatch_jobs set trigger_type = 'RETRY' where job_id = $1 and trigger_type = 'MANUAL'",
                job_id,
            )
        if background:
            self._spawn_job(job_id, f"dispatch-retry-{job_id}")
            return {"ok": True, "job_id": job_id, "status": "QUEUED", "started": True, "reset": reset}
        result = await self.run_job(job_id)
        return {"ok": True, "job_id": job_id, **result}

    async def run_pending_job(self, job_id: int) -> dict[str, Any]:
        """재시도 워커용: QUEUED/RUNNING 이면서 PENDING 이 남은 잡을 이어서 처리."""
        items = await self.repo.pending_job_items(job_id)
        if not items:
            await self.repo.rpc("fc_dispatch_job_finalize", job_id)
            return {"job_id": job_id, "processed": 0}
        return await self.run_job(job_id)


class DispatchRetryWorker:
    """2분 간격: 재시도 시각이 된 FAILED 항목이 남은 RUNNING 잡을 이어서 처리한다."""

    def __init__(self, service: DispatchBatchService, repo, settings) -> None:
        self.service = service
        self.repo = repo
        self.settings = settings
        self._stopping = False
        self.last_run: datetime | None = None
        self.last_summary: dict[str, Any] = {}

    async def stop(self) -> None:
        self._stopping = True

    async def run(self) -> None:
        interval = max(30, int(getattr(self.settings, "dispatch_retry_interval_sec", 120)))
        while not self._stopping:
            try:
                await self.run_once()
            except Exception:
                log.exception("dispatch retry loop error")
            for _ in range(interval):
                if self._stopping:
                    return
                await asyncio.sleep(1)

    async def run_once(self, *, now: datetime | None = None) -> dict[str, Any]:
        now = now or datetime.now(timezone.utc)
        self.last_run = now
        # v0.7.0(v2.9): 실제 전송 모드(DISPATCH_DRY_RUN=false)에서는 자동 재시도가 꺼져 있으면
        # 백그라운드 워커가 잡을 이어서 보내지 않는다(오직 사용자 확인 버튼 요청만 전송).
        if not self.service.dry_run and not bool(getattr(self.settings, "dispatch_auto_retry_enabled", False)):
            self.last_summary = {"jobs": 0, "skipped": "auto_retry_disabled_live"}
            return self.last_summary
        rows = await self.repo.fetch(
            """
            select distinct j.job_id
              from public.fc_dispatch_jobs j
              join public.fc_dispatch_job_items i on i.job_id = j.job_id
             where j.status in ('QUEUED', 'RUNNING')
               and j.confirmed_at is not null
               and (i.status = 'PENDING'
                    or (i.status = 'FAILED' and (i.next_retry_at is null or i.next_retry_at <= now())))
             order by j.job_id
             limit 5
            """
        )
        results = []
        for row in rows:
            try:
                results.append(await self.service.run_pending_job(int(row["job_id"])))
            except Exception as exc:
                log.exception("resume dispatch job %s failed: %s", row["job_id"], exc)
                results.append({"job_id": int(row["job_id"]), "error": str(exc)})
        self.last_summary = {"jobs": len(results), "results": results}
        return self.last_summary
