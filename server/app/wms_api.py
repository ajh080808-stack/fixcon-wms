"""fixcon-wms(정적 웹) → fixcon-sync 서버 API.

인증: Authorization: Bearer <Supabase access_token> → {WMS_SUPABASE_URL}/auth/v1/user 로 검증.
권한: DB user_permissions (is_active + 필요한 권한) — 서버는 postgres 연결로 직접 확인한다.
CORS: main.py CORSMiddleware 가 WMS_ALLOWED_ORIGINS 만 허용.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

log = logging.getLogger("fixcon.wms_api")
router = APIRouter()

FAIL_STATUS = {
    "unauthorized": 401,
    "forbidden": 403,
    "not_found": 404,
    "disabled": 503,
    "not_configured": 503,
    "bad_request": 400,
    "no_targets": 409,
    "nothing_to_retry": 409,
    "pending_cancel": 409,
    "confirmation_required": 400,
    "not_confirmed": 409,
    "db_failed": 502,
}


def _error(code: str, message: str, status: int | None = None) -> JSONResponse:
    return JSONResponse({"ok": False, "code": code, "message": message},
                        status_code=status or FAIL_STATUS.get(code, 400))


async def auth_user(request: Request) -> tuple[str, str] | None:
    st = request.app.state
    settings = st.settings
    base = (settings.wms_supabase_url or "").rstrip("/")
    if not base:
        return None
    header = request.headers.get("authorization") or ""
    if not header.lower().startswith("bearer "):
        return None
    token = header[7:].strip()
    if not token:
        return None
    headers = {"Authorization": f"Bearer {token}"}
    if settings.wms_supabase_anon_key:
        headers["apikey"] = settings.wms_supabase_anon_key
    try:
        resp = await st.http.get(f"{base}/auth/v1/user", headers=headers, timeout=10.0)
    except Exception as exc:
        log.warning("supabase auth 확인 실패: %s", exc)
        return None
    if resp.status_code != 200:
        return None
    try:
        body = resp.json()
    except Exception:
        return None
    user_id = str((body or {}).get("id") or "").strip()
    if not user_id:
        return None
    return user_id, str(body.get("email") or "")


async def require_perm(request: Request, perm: str) -> tuple[str, str] | JSONResponse:
    st = request.app.state
    if not getattr(st.settings, "wms_supabase_url", ""):
        return _error("not_configured", "서버에 로그인 확인 설정(WMS_SUPABASE_URL)이 없습니다")
    user = await auth_user(request)
    if user is None:
        return _error("unauthorized", "로그인이 만료되었습니다. 다시 로그인한 뒤 시도해 주세요")
    user_id, email = user
    try:
        perms = await st.repo.wms_user_permissions(user_id)
    except Exception as exc:
        log.warning("권한 조회 실패: %s", exc)
        perms = None
    if not perms or not perms.get("is_active"):
        return _error("forbidden", "사용할 수 없는 계정입니다. 관리자에게 문의하세요")
    if perm and not perms.get(perm):
        return _error("forbidden", "이 작업을 할 권한이 없습니다. 관리자에게 요청하세요")
    return user


def _row_to_dict(row) -> dict:
    out = {}
    for k, v in dict(row).items():
        if isinstance(v, datetime):
            out[k] = v.isoformat()
        else:
            out[k] = v
    return out


class DispatchBatchRequest(BaseModel):
    shipment_ids: list[int] | None = None
    scope: str = Field(default="packed", max_length=40)
    # v0.7.0(v2.9): 웹앱 [카페24 송장번호 일괄 전송] → 확인 모달에서 [확인 후 실제 카페24 전송]을 눌렀을 때만 true
    confirmed: bool = False
    operator: str | None = Field(default=None, max_length=120)


class DispatchShipmentRequest(BaseModel):
    shipment_id: int = Field(..., ge=1)
    confirmed: bool = False
    operator: str | None = Field(default=None, max_length=120)


class DispatchRetryRequest(BaseModel):
    confirmed: bool = False
    operator: str | None = Field(default=None, max_length=120)


class InitialLoadRequest(BaseModel):
    dry_run: bool = True


class OrdersRefreshRequest(BaseModel):
    order_id: str | None = Field(default=None, max_length=64)
    minutes: int = Field(default=180, ge=5, le=1440)


class BoxReconcileRequest(BaseModel):
    shipment_id: int = Field(..., ge=1)
    confirmed: bool = False
    operator: str | None = Field(default=None, max_length=120)


def _service(request: Request, name: str):
    return getattr(request.app.state, name, None)


@router.post("/wms/dispatch/batch")
async def wms_dispatch_batch(payload: DispatchBatchRequest, request: Request) -> JSONResponse:
    st = request.app.state
    if not getattr(st.settings, "dispatch_enabled", True):
        return _error("disabled", "서버에서 발송처리 기능이 꺼져 있습니다")
    auth = await require_perm(request, "can_outbound")
    if isinstance(auth, JSONResponse):
        return auth
    user_id, email = auth
    service = _service(request, "dispatch")
    if service is None:
        return _error("disabled", "서버에 발송처리 기능이 준비되지 않았습니다")
    ids = payload.shipment_ids if payload.shipment_ids else None
    # v0.8.0(v2.9.8): 비동기 잡(background=True) — 즉시 {ok, job_id, status, ...} 반환,
    # 실행은 백그라운드 태스크가 맡는다. 프론트는 GET /wms/dispatch/jobs/{job_id} 를 1.5초마다 폴링.
    result = await service.create_and_run(
        shipment_ids=ids, scope=payload.scope or "packed", requested_by=email or user_id,
        trigger_type="MANUAL", background=True,
        confirmed=bool(payload.confirmed), operator=payload.operator or email or user_id,
    )
    if not result.get("ok"):
        code = str(result.get("error") or "bad_request")
        return JSONResponse(result, status_code=FAIL_STATUS.get(code, 400))
    result["dry_run"] = service.dry_run
    return JSONResponse(result, status_code=200)


@router.post("/wms/dispatch/shipment")
async def wms_dispatch_shipment(payload: DispatchShipmentRequest, request: Request) -> JSONResponse:
    st = request.app.state
    if not getattr(st.settings, "dispatch_enabled", True):
        return _error("disabled", "서버에서 발송처리 기능이 꺼져 있습니다")
    auth = await require_perm(request, "can_outbound")
    if isinstance(auth, JSONResponse):
        return auth
    user_id, email = auth
    service = _service(request, "dispatch")
    if service is None:
        return _error("disabled", "서버에 발송처리 기능이 준비되지 않았습니다")
    result = await service.create_and_run(
        shipment_ids=[payload.shipment_id], scope="single", requested_by=email or user_id,
        trigger_type="SINGLE", background=True,
        confirmed=bool(payload.confirmed), operator=payload.operator or email or user_id,
    )
    if not result.get("ok"):
        code = str(result.get("error") or "bad_request")
        return JSONResponse(result, status_code=FAIL_STATUS.get(code, 400))
    result["dry_run"] = service.dry_run
    return JSONResponse(result, status_code=200)


@router.get("/wms/dispatch/jobs")
async def wms_dispatch_jobs(request: Request, limit: int = 20) -> JSONResponse:
    auth = await require_perm(request, "")
    if isinstance(auth, JSONResponse):
        return auth
    rows = await request.app.state.repo.list_jobs(limit)
    return JSONResponse({"ok": True, "jobs": [_row_to_dict(r) for r in rows]})


@router.get("/wms/dispatch/jobs/{job_id}")
async def wms_dispatch_job(job_id: int, request: Request) -> JSONResponse:
    auth = await require_perm(request, "")
    if isinstance(auth, JSONResponse):
        return auth
    repo = request.app.state.repo
    job = await repo.get_job(job_id)
    if job is None:
        return _error("not_found", "발송처리 잡을 찾을 수 없습니다")
    items = await repo.get_job_items(job_id)
    return JSONResponse({
        "ok": True,
        "job": _row_to_dict(job),
        "items": [_row_to_dict(i) for i in items],
        "dry_run": bool(getattr(request.app.state.settings, "dispatch_dry_run", True)),
    })


@router.post("/wms/dispatch/jobs/{job_id}/retry")
async def wms_dispatch_retry(job_id: int, request: Request, payload: DispatchRetryRequest | None = None) -> JSONResponse:
    if not getattr(request.app.state.settings, "dispatch_enabled", True):
        return _error("disabled", "서버에서 발송처리 기능이 꺼져 있습니다")
    auth = await require_perm(request, "can_outbound")
    if isinstance(auth, JSONResponse):
        return auth
    user_id, email = auth
    service = _service(request, "dispatch")
    if service is None:
        return _error("disabled", "서버에 발송처리 기능이 준비되지 않았습니다")
    body = payload or DispatchRetryRequest()
    # v0.8.0(v2.9.8): 재시도도 비동기 잡 — 즉시 job_id 반환 후 폴링.
    result = await service.retry_job(
        job_id, background=True, confirmed=bool(body.confirmed),
        operator=body.operator or email or user_id,
    )
    if not result.get("ok"):
        code = str(result.get("error") or "bad_request")
        return JSONResponse(result, status_code=FAIL_STATUS.get(code, 400))
    result["dry_run"] = service.dry_run
    return JSONResponse(result, status_code=200)


@router.post("/wms/initial-load")
async def wms_initial_load(payload: InitialLoadRequest, request: Request) -> JSONResponse:
    auth = await require_perm(request, "is_admin")
    if isinstance(auth, JSONResponse):
        return auth
    user_id, email = auth
    st = request.app.state
    client = getattr(st, "cafe24_client", None)
    if client is None:
        return _error("disabled", "카페24 설정이 없습니다")
    try:
        from .initial_load import call_initial_load
        from .probe import collect
        from pathlib import Path

        ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        path = f"/opt/fixcon-sync/probe/api_snapshot_{ts}.json"
        snapshot = await collect(path)
        res = await call_initial_load(st.settings, snapshot, dry_run=bool(payload.dry_run),
                                      batch_size=200, actor=f"wms:{email or user_id}")
        res["snapshot"] = path
        return JSONResponse({"ok": True, **res})
    except Exception as exc:
        log.exception("initial-load API failed")
        return _error("db_failed", f"초기 적재 실패: {exc}", 502)


@router.post("/wms/orders/refresh")
async def wms_orders_refresh(payload: OrdersRefreshRequest, request: Request) -> JSONResponse:
    auth = await require_perm(request, "can_outbound")
    if isinstance(auth, JSONResponse):
        return auth
    poller = _service(request, "poller")
    if poller is None:
        return _error("disabled", "주문 폴러가 없습니다")
    try:
        if payload.order_id:
            res = await poller.refresh_order(payload.order_id)
            return JSONResponse({"ok": True, "order": res})
        res = await poller.refresh_recent(minutes=payload.minutes)
        return JSONResponse(res)
    except Exception as exc:
        log.exception("order refresh failed")
        return _error("db_failed", f"주문 새로고침 실패: {exc}", 502)


@router.post("/wms/returns/sync")
async def wms_returns_sync(request: Request) -> JSONResponse:
    auth = await require_perm(request, "can_outbound")
    if isinstance(auth, JSONResponse):
        return auth
    worker = _service(request, "return_sync")
    if worker is None:
        return _error("disabled", "반품 동기화 워커가 없습니다")
    try:
        res = await worker.sync_once()
        return JSONResponse({"ok": True, **res})
    except Exception as exc:
        log.exception("returns sync failed")
        return _error("db_failed", f"반품 동기화 실패: {exc}", 502)


# v0.8.4: [재고] 탭 [신상품 가져오기] — 카페24 본점 신상품·신규 옵션을 기다리지 않고 지금 바로 동기화한다.
#   v0.8.5: 같은 실행에서 카페24 variant.quantity → fc_items.cafe24_qty 스냅샷도 함께 갱신(qty_synced · qty_changed 응답).
#   v0.8.6: 수동 전용(자동 주기 기본 OFF) — 이 버튼을 누를 때만 돈다. 값이 바뀐 품목만 UPDATE(qty_unchanged 추가).
#   · POST /wms/orders/refresh · POST /wms/returns/sync 와 같은 인증(can_outbound) · 워커 없으면 503.
#   · app.state.catalog_sync_lock(asyncio.Lock)으로 중복 동시 실행을 막는다 — 이미 돌고 있으면
#     {"ok": true, "already_running": true, ...} 를 즉시 돌려준다(새 작업을 시작하지 않음).
#   · 실제 작업은 catalog_sync.run_once() 그대로 — 카페24 GET 읽기 전용 + fc_items insert-only(0.8.2 와 동일),
#     기존 fc_items 는 cafe24_qty · cafe24_qty_synced_at 스냅샷 두 컬럼만 갱신(fc_item_stock 무변경).
@router.post("/wms/catalog/sync")
async def wms_catalog_sync(request: Request) -> JSONResponse:
    auth = await require_perm(request, "can_outbound")
    if isinstance(auth, JSONResponse):
        return auth
    st = request.app.state
    worker = _service(request, "catalog_sync")
    if worker is None:
        return _error("disabled", "신상품 동기화 워커가 없습니다")
    lock = getattr(st, "catalog_sync_lock", None)
    if lock is None:
        lock = asyncio.Lock()
        st.catalog_sync_lock = lock
    # 이벤트 루프 안에서 locked() 확인 → acquire() 까지 await 가 끼지 않아 원자적이다(한 번에 한 요청만).
    if lock.locked():
        return JSONResponse({"ok": True, "already_running": True,
                             "message": "이미 신상품 동기화가 진행 중입니다."})
    await lock.acquire()
    try:
        summary = await worker.run_once()
    except Exception as exc:  # run_once 는 예외를 summary 로 돌려주지만, 방어적으로 한 번 더
        log.exception("catalog sync failed")
        return _error("db_failed", f"신상품 동기화 실패: {exc}", 502)
    finally:
        lock.release()
    summary = summary or {}
    ran_at = datetime.now(timezone.utc).isoformat()
    body = {
        "ok": bool(summary.get("ok")),
        "already_running": False,
        "added": int(summary.get("added") or 0),
        "added_skus": list(summary.get("added_skus") or []),
        "categories_added": int(summary.get("categories_added") or 0),
        "products": int(summary.get("products") or 0),
        "variants": int(summary.get("variants") or 0),
        "existing": int(summary.get("existing") or 0),
        "qty_synced": int(summary.get("qty_synced") or 0),
        "qty_changed": int(summary.get("qty_changed") or 0),
        "qty_unchanged": int(summary.get("qty_unchanged") or 0),
        "ran_at": ran_at,
    }
    if summary.get("error"):
        body["error"] = str(summary.get("error"))
    return JSONResponse(body)


@router.get("/wms/catalog/status")
async def wms_catalog_status(request: Request) -> JSONResponse:
    """신상품 동기화 상태(마지막 실행 시각 · 요약 · 진행 중 여부) — 읽기 전용."""
    auth = await require_perm(request, "")
    if isinstance(auth, JSONResponse):
        return auth
    st = request.app.state
    worker = _service(request, "catalog_sync")
    if worker is None:
        return _error("disabled", "신상품 동기화 워커가 없습니다")
    lock = getattr(st, "catalog_sync_lock", None)
    last_run = getattr(worker, "last_run", None)
    # v0.8.6: 수동 전용 — 자동 주기는 기본 OFF(FC_CATALOG_SYNC_AUTO_ENABLED=true 일 때만).
    auto_enabled = bool(getattr(st.settings, "fc_catalog_sync_auto_enabled", False)) if getattr(st, "settings", None) is not None else False
    return JSONResponse({
        "ok": True,
        "running": bool(lock is not None and lock.locked()),
        "auto_enabled": auto_enabled,
        "manual_only": not auto_enabled,
        "last_run": last_run.isoformat() if last_run else None,
        "last_summary": dict(getattr(worker, "last_summary", None) or {}),
    })


@router.post("/wms/box/reconcile")
async def wms_box_reconcile(payload: BoxReconcileRequest, request: Request) -> JSONResponse:
    auth = await require_perm(request, "can_outbound")
    if isinstance(auth, JSONResponse):
        return auth
    user_id, email = auth
    service = _service(request, "dispatch")
    if service is None:
        return _error("disabled", "서버에 발송처리 기능이 준비되지 않았습니다")
    # 미확정 박스(PACKED/DISPATCH_PENDING)도 같은 잡 경로로 다시 훑어
    # 이미 발송처리됐는지(ALREADY_SENT)·거절 사유를 재확인한다.
    result = await service.create_and_run(
        shipment_ids=[payload.shipment_id], scope="reconcile",
        requested_by=f"reconcile:{email or user_id}", trigger_type="SINGLE", background=True,
        confirmed=bool(payload.confirmed), operator=payload.operator or email or user_id,
    )
    if not result.get("ok"):
        code = str(result.get("error") or "bad_request")
        return JSONResponse(result, status_code=FAIL_STATUS.get(code, 400))
    result["dry_run"] = service.dry_run
    return JSONResponse(result, status_code=200)
