"""v0.7.0(v2.9) — 웹앱 확인 모달 승인(confirmed=true) 없이는 카페24 발송처리 API 가 동작하지 않는다."""
from __future__ import annotations

import asyncio

import httpx

from app.main import create_app
from tests.conftest import FakeHttp, NOW, make_order_payload

AUTH = {"Authorization": "Bearer test-token"}
USER_ROUTES = {"auth/v1/user": (200, {"id": "11111111-1111-1111-1111-111111111111", "email": "op@fixcon.co.kr"})}


def job_item(id=1, order_id="O1", shipment_id=5, tracking="458412345678", codes=("O1-ITEM1",), status="PENDING"):
    return {"id": id, "job_id": 1, "shipment_id": shipment_id, "order_id": order_id,
            "tracking_no": tracking, "order_item_codes": list(codes), "status": status,
            "attempt_count": 0, "next_retry_at": None}


async def _client_for(settings, repo):
    http = FakeHttp(USER_ROUTES)
    app = create_app(settings, repo=repo, http=http, start_workers=False)
    return app


async def test_batch_without_confirmed_is_rejected(settings, repo):
    settings.dispatch_dry_run = True
    app = await _client_for(settings, repo)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/dispatch/batch", json={"shipment_ids": [5]}, headers=AUTH)
            assert r.status_code == 400
            body = r.json()
            assert body["ok"] is False and (body.get("code") or body.get("error")) == "confirmation_required"
            assert not any(c[0] == "dispatch_job_create" for c in repo.calls)
            # confirmed=false 명시도 차단
            r2 = await ac.post("/wms/dispatch/batch", json={"shipment_ids": [5], "confirmed": False}, headers=AUTH)
            assert r2.status_code == 400 and (r2.json().get("code") or r2.json().get("error")) == "confirmation_required"
            assert not any(c[0] == "dispatch_job_create" for c in repo.calls)


async def test_batch_with_confirmed_true_returns_job_and_runs_in_background(settings, repo, client):
    """v0.8.0(v2.9.8): 확인된 요청은 즉시 {ok, job_id, status} 를 돌려주고 실행은 백그라운드 태스크가 맡는다."""
    settings.dispatch_dry_run = True
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    app = await _client_for(settings, repo)
    async with app.router.lifespan_context(app):
        app.state.dispatch.client = client  # Mock 카페24 로 교체
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/dispatch/batch",
                              json={"shipment_ids": [5], "confirmed": True}, headers=AUTH)
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["ok"] is True and body["dry_run"] is True and body["job_id"] == 1
            # 비동기 접수 — 처리 결과(processed/sent)가 아니라 잡 상태를 즉시 돌려준다
            assert body["status"] == "QUEUED" and body["started"] is True
            assert body["shipment_count"] == 1 and body["order_count"] == 1
            assert "processed" not in body
            marks = [c for c in repo.calls if c[0] == "dispatch_job_confirm"]
            assert marks and marks[0][1] == (1, "op@fixcon.co.kr")
            assert repo.jobs[1]["confirmed_at"] and repo.jobs[1]["confirmed_by"] == "op@fixcon.co.kr"
            # 백그라운드 태스크가 카페24 처리를 마칠 때까지 기다린다
            tasks = list(app.state.dispatch._tasks)
            assert tasks, "background task must be scheduled"
            await asyncio.gather(*tasks)
            assert any(c[0] == "fc_dispatch_job_begin" for c in repo.calls)
            assert any(c[0] == "fc_confirm_dispatch_result" for c in repo.calls)
            # dry_run 이므로 실제 POST 없음
            assert client.post_calls == []
            # 프론트가 1.5초 간격으로 폴링하는 잡 상세 조회
            d = await ac.get("/wms/dispatch/jobs/1", headers=AUTH)
            assert d.status_code == 200, d.text
            detail = d.json()
            assert detail["ok"] is True and detail["job"]["job_id"] == 1
            assert len(detail["items"]) == 1 and detail["dry_run"] is True


async def test_retry_endpoint_confirmed_returns_job_id_immediately(settings, repo, client):
    """v0.8.0(v2.9.8): 재시도도 비동기 — 즉시 job_id/status 를 돌려준다."""
    settings.dispatch_dry_run = True
    repo.job_items = [job_item(status="FAILED")]
    repo.jobs[1] = {"job_id": 1, "status": "PARTIAL", "confirmed_at": "2026-12-23T00:00:00Z",
                    "trigger_type": "MANUAL"}
    app = await _client_for(settings, repo)
    async with app.router.lifespan_context(app):
        app.state.dispatch.client = client
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/dispatch/jobs/1/retry", json={"confirmed": True}, headers=AUTH)
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["ok"] is True and body["job_id"] == 1 and body["started"] is True
            assert body["status"] == "QUEUED" and body["dry_run"] is True
            tasks = list(app.state.dispatch._tasks)
            assert tasks
            await asyncio.gather(*tasks)
            assert client.post_calls == []


async def test_shipment_single_endpoint_requires_confirmed(settings, repo):
    settings.dispatch_dry_run = True
    app = await _client_for(settings, repo)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/dispatch/shipment", json={"shipment_id": 5}, headers=AUTH)
            assert r.status_code == 400 and (r.json().get("code") or r.json().get("error")) == "confirmation_required"
            assert not any(c[0] == "dispatch_job_create" for c in repo.calls)


async def test_retry_endpoint_requires_confirmed(settings, repo):
    settings.dispatch_dry_run = True
    app = await _client_for(settings, repo)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/dispatch/jobs/1/retry", json={}, headers=AUTH)
            assert r.status_code == 400 and (r.json().get("code") or r.json().get("error")) == "confirmation_required"
            r2 = await ac.post("/wms/dispatch/jobs/1/retry", headers=AUTH)
            assert r2.status_code == 400 and (r2.json().get("code") or r2.json().get("error")) == "confirmation_required"


async def test_reconcile_endpoint_requires_confirmed(settings, repo):
    settings.dispatch_dry_run = True
    app = await _client_for(settings, repo)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/box/reconcile", json={"shipment_id": 5}, headers=AUTH)
            assert r.status_code == 400 and (r.json().get("code") or r.json().get("error")) == "confirmation_required"


async def test_health_reports_confirm_required_and_auto_retry(settings, repo):
    settings.dispatch_dry_run = False
    settings.dispatch_auto_retry_enabled = False
    app = await _client_for(settings, repo)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.get("/health")
            assert r.status_code == 200
            body = r.json()
            assert body["version"] == "0.8.1"
            assert body["dispatch"]["dry_run"] is False
            assert body["dispatch"]["confirm_required"] is True
            assert body["dispatch"]["auto_retry_enabled"] is False
            assert body["dry_run"] is True
            assert body["fc_stock_push"]["dry_run"] is True
            assert body["cafe24_auto_delivered"]["enabled"] is False
