"""HTTP 엔드포인트: /health, 카페24 OAuth(start/callback), 카페24 웹훅 수신."""
from __future__ import annotations

import json
import logging
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

from .channels.cafe24 import ORDER_WEBHOOK_EVENTS, READ_ONLY_WEBHOOK_EVENTS
from .models import LogEntry

log = logging.getLogger("fixcon.api")
router = APIRouter()


@router.get("/health")
async def health(request: Request) -> JSONResponse:
    st = request.app.state
    settings = st.settings
    db_ok = None
    try:
        db_ok = await st.repo.ping()
    except Exception as exc:  # DB 장애는 health 를 503 으로
        return JSONResponse(
            {"ok": False, "service": "fixcon-sync", "db_ok": False, "db_error": str(exc)},
            status_code=503,
        )
    poller = getattr(st, "poller", None)
    outbox_worker = getattr(st, "outbox_worker", None)
    dispatch = getattr(st, "dispatch", None)
    auto_delivered = getattr(st, "cafe24_auto_delivered", None)
    price_sync = getattr(st, "price_sync", None)
    catalog_sync = getattr(st, "catalog_sync", None)
    dispatch_queue: dict = {}
    try:
        row = await st.repo.pool.fetchrow(
            """
            select
              count(*) filter (where j.status in ('QUEUED', 'RUNNING')) as active_jobs,
              count(*) filter (where i.status = 'PENDING') as pending_items,
              count(*) filter (where i.status in ('FAILED', 'REFUSED')) as failed_items
              from public.fc_dispatch_jobs j
              left join public.fc_dispatch_job_items i on i.job_id = j.job_id
            """
        )
        if row:
            dispatch_queue = {
                "active_jobs": int(row["active_jobs"] or 0),
                "pending_items": int(row["pending_items"] or 0),
                "failed_items": int(row["failed_items"] or 0),
            }
    except Exception as exc:
        dispatch_queue = {"error": str(exc)}
    body = {
        "ok": True,
        "service": "fixcon-sync",
        "version": getattr(st, "version", "0.1.0"),
        "time": datetime.now(timezone.utc).isoformat(),
        "dry_run": settings.dry_run,
        "workers_enabled": settings.workers_enabled,
        "workers_started": list(getattr(st, "workers_started", []) or []),
        "db_ok": db_ok,
        "last_poll": (
            {"at": poller.last_poll.isoformat(), "result": poller.last_result, "error": poller.last_error,
             "count": poller.poll_count, "sig_cache": len(getattr(poller, "_sig_cache", {}) or {})}
            if poller is not None and poller.last_poll else None
        ),
        "outbox": (
            {"last_run": outbox_worker.last_run.isoformat() if outbox_worker.last_run else None,
             "summary": outbox_worker.last_summary}
            if outbox_worker is not None else None
        ),
        "channels": {
            "cafe24": {
                "enabled": settings.cafe24.enabled,
                "store_id": settings.cafe24.store_id,
                "mall_id": settings.cafe24.mall_id,
                "poll_interval_sec": settings.cafe24.poll_interval_sec,
                "poll_lookback_min": settings.cafe24.poll_lookback_min,
                "pay_lookback_min": settings.cafe24.pay_lookback_min,
                "redirect_uri": settings.cafe24.redirect_uri,
                "token_loaded": bool(getattr(st, "cafe24_token", None)),
            }
        },
        "wms": {
            "supabase_url_set": bool(settings.wms_supabase_url),
            "anon_key_set": bool(settings.wms_supabase_anon_key),
            "allowed_origins": list(settings.wms_allowed_origins),
        },
        "dispatch": {
            "enabled": settings.dispatch_enabled,
            "dry_run": settings.dispatch_dry_run,
            "auto_retry_enabled": bool(getattr(settings, "dispatch_auto_retry_enabled", False)),
            "confirm_required": True,
            "queue": dispatch_queue,
            "last_result": dispatch.last_result if dispatch is not None else {},
        },
        "fc_stock_push": {
            "dry_run": settings.fc_stock_push_dry_run,
            "drop_block_from": settings.fc_stock_drop_block_from,
            "drop_block_delta": settings.fc_stock_drop_block_delta,
        },
        "cafe24_auto_delivered": {
            "enabled": bool(getattr(auto_delivered, "enabled", False)),
            "dry_run": bool(getattr(auto_delivered, "dry_run", True)),
            "last_run": auto_delivered.last_run.isoformat() if auto_delivered is not None and auto_delivered.last_run else None,
            "last_summary": auto_delivered.last_summary if auto_delivered is not None else {},
        },
        "price_sync": {
            "enabled": price_sync is not None,
            "interval_sec": int(getattr(settings, "fc_price_sync_interval_sec", 86400)),
            "last_run": price_sync.last_run.isoformat() if price_sync is not None and price_sync.last_run else None,
            "last_summary": price_sync.last_summary if price_sync is not None else {},
        },
        "catalog_sync": {
            # 0.8.6: 수동 전용 — enabled = 수동 API(POST /wms/catalog/sync) 사용 가능 여부(워커 인스턴스 존재),
            #   auto_enabled = 백그라운드 자동 주기(기본 OFF), manual_only = 버튼 클릭 시에만 도는 상태.
            "enabled": catalog_sync is not None,
            "auto_enabled": bool(catalog_sync is not None and getattr(settings, "fc_catalog_sync_auto_enabled", False)),
            "manual_only": not bool(catalog_sync is not None and getattr(settings, "fc_catalog_sync_auto_enabled", False)),
            "interval_sec": int(getattr(settings, "fc_catalog_sync_interval_sec", 600)),
            "last_run": catalog_sync.last_run.isoformat() if catalog_sync is not None and catalog_sync.last_run else None,
            "last_summary": catalog_sync.last_summary if catalog_sync is not None else {},
        },
        "fc_merge_auto": settings.fc_merge_auto,
        "fc_cutoff_hour": settings.fc_cutoff_hour,
    }
    return JSONResponse(body)


# ---------------------------------------------------------------- 카페24 OAuth
@router.get("/cafe24/oauth/start")
async def cafe24_oauth_start(request: Request) -> RedirectResponse:
    st = request.app.state
    auth = getattr(st, "cafe24_auth", None)
    if auth is None:
        raise HTTPException(status_code=503, detail="카페24 설정 없음")
    state = secrets.token_urlsafe(16)
    st.oauth_states[state] = datetime.now(timezone.utc) + timedelta(minutes=10)
    return RedirectResponse(auth.authorize_url(state))


@router.get("/cafe24/oauth/callback", response_class=HTMLResponse)
async def cafe24_oauth_callback(request: Request, code: str = "", state: str = "") -> HTMLResponse:
    st = request.app.state
    auth = getattr(st, "cafe24_auth", None)
    if auth is None:
        raise HTTPException(status_code=503, detail="카페24 설정 없음")
    expires = st.oauth_states.pop(state, None)
    if not expires or expires < datetime.now(timezone.utc):
        return HTMLResponse(
            "<h3>state 검증 실패</h3><p>/cafe24/oauth/start 부터 다시 진행하세요.</p>",
            status_code=400,
        )
    if not code:
        return HTMLResponse("<h3>code 가 없습니다.</h3>", status_code=400)
    try:
        record = await auth.exchange_code(code)
    except Exception as exc:
        return HTMLResponse(f"<h3>토큰 교환 실패</h3><p>{exc}</p>", status_code=400)
    st.cafe24_token = record
    await st.repo.log(
        LogEntry(
            direction="SYSTEM",
            action="CAFE24_TOKEN_ISSUED",
            status="OK",
            platform="CAFE24",
            store_id=record.store_id,
            message=f"expires_at={record.expires_at} scopes={record.scopes}",
        )
    )
    return HTMLResponse(
        "<h3>카페24 인증 완료 (픽스콘 본점)</h3>"
        f"<p>access_token 만료: {record.expires_at}</p>"
        f"<p>refresh_token 만료: {record.refresh_expires_at}</p>"
        f"<p>scope: {', '.join(record.scopes)}</p>"
        "<p>이 창은 닫아도 됩니다.</p>"
    )


# ---------------------------------------------------------------- 카페24 웹훅
@router.post("/cafe24/webhooks")
async def cafe24_webhook(request: Request) -> JSONResponse:
    st = request.app.state
    settings = st.settings
    raw = await request.body()

    expected = settings.cafe24.webhook_verification_code
    if expected:
        given = request.headers.get("X-API-Key") or request.headers.get("x-api-key") or ""
        if not secrets.compare_digest(given, expected):
            return JSONResponse({"ok": False, "error": "invalid_api_key"}, status_code=401)

    try:
        payload = json.loads(raw.decode("utf-8") or "{}")
    except Exception:
        return JSONResponse({"ok": False, "error": "invalid_json"}, status_code=400)

    try:
        event_no = int(payload.get("event_no") or 0)
    except (TypeError, ValueError):
        event_no = 0
    store_id = settings.cafe24.store_id

    if event_no in READ_ONLY_WEBHOOK_EVENTS:
        await st.repo.log(
            LogEntry(
                direction="INBOUND_WEBHOOK",
                action=f"READ_ONLY_EVENT_{event_no}",
                status="SKIPPED",
                platform="CAFE24",
                store_id=store_id,
                message=READ_ONLY_WEBHOOK_EVENTS[event_no],
                response=payload,
            )
        )
        return JSONResponse({"ok": True, "ignored": True, "event_no": event_no})

    if event_no not in ORDER_WEBHOOK_EVENTS:
        await st.repo.log(
            LogEntry(
                direction="INBOUND_WEBHOOK",
                action=f"UNKNOWN_EVENT_{event_no}",
                status="WARN",
                platform="CAFE24",
                store_id=store_id,
                message="알 수 없는 웹훅 event_no (무시)",
                response=payload,
            )
        )
        return JSONResponse({"ok": True, "unknown": True, "event_no": event_no})

    # 주문 이벤트 → 폴러에 즉시 재조회 요청(웹훅이 잦거나 밀려도 폴러가 보정한다)
    order_id = _extract_order_id(payload)
    poller = getattr(st, "poller", None)
    if poller is not None:
        poller.request_refresh(order_id)
    await st.repo.log(
        LogEntry(
            direction="INBOUND_WEBHOOK",
            action=f"EVENT_{event_no}_RECEIVED",
            status="OK",
            platform="CAFE24",
            store_id=store_id,
            order_id=order_id,
            message=f"{ORDER_WEBHOOK_EVENTS[event_no]} → 즉시 재조회 요청",
            response=payload,
        )
    )
    return JSONResponse({"ok": True, "event_no": event_no, "queued": True, "order_id": order_id})


def _extract_order_id(payload: Any) -> str | None:
    """카페24 웹훅 payload 에서 주문번호를 최대한 찾는다(형식이 이벤트마다 다를 수 있어 보수적으로)."""
    if not isinstance(payload, dict):
        return None
    for key in ("order_id",):
        if payload.get(key):
            return str(payload[key])
    res = payload.get("resource")
    if isinstance(res, dict):
        if res.get("order_id"):
            return str(res["order_id"])
        inner = res.get("order")
        if isinstance(inner, dict) and inner.get("order_id"):
            return str(inner["order_id"])
    return None
