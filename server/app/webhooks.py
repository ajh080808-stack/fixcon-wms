"""HTTP 엔드포인트: /health, 카페24 OAuth(start/callback), 카페24 웹훅 수신."""
from __future__ import annotations

import json
import logging
import secrets
from datetime import datetime, timedelta, timezone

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
    body = {
        "ok": True,
        "service": "fixcon-sync",
        "version": getattr(st, "version", "0.1.0"),
        "time": datetime.now(timezone.utc).isoformat(),
        "dry_run": settings.dry_run,
        "workers_enabled": settings.workers_enabled,
        "workers_started": [],  # 1단계: 워커 미기동(2단계 폴러/합포장/아웃박스 추가)
        "db_ok": db_ok,
        "channels": {
            "cafe24": {
                "enabled": settings.cafe24.enabled,
                "store_id": settings.cafe24.store_id,
                "mall_id": settings.cafe24.mall_id,
                "poll_interval_sec": settings.cafe24.poll_interval_sec,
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
        },
        "fc_stock_push": {
            "dry_run": settings.fc_stock_push_dry_run,
            "drop_block_from": settings.fc_stock_drop_block_from,
            "drop_block_delta": settings.fc_stock_drop_block_delta,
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

    # 1단계에는 폴러가 없으므로 수신 기록만 남긴다(2단계에서 즉시 주문 새로고침 연결).
    await st.repo.log(
        LogEntry(
            direction="INBOUND_WEBHOOK",
            action=f"EVENT_{event_no}_RECEIVED",
            status="OK",
            platform="CAFE24",
            store_id=store_id,
            message=f"{ORDER_WEBHOOK_EVENTS[event_no]} (1단계: 기록만)",
            response=payload,
        )
    )
    return JSONResponse({"ok": True, "event_no": event_no, "queued": False})
