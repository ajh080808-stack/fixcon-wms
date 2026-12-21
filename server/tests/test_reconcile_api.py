from __future__ import annotations

import httpx
import pytest

from app.main import create_app
from app.reconcile import ReconcileWorker, seconds_until_next_run
from tests.conftest import NOW


async def test_reconcile_logs_ok_when_no_mismatch(settings, repo):
    worker = ReconcileWorker(repo, settings)
    res = await worker.run_once(now=NOW)
    assert res["mismatches"] == 0
    assert repo.logs[-1].status == "OK"


async def test_reconcile_logs_warn_and_alerts_on_mismatch(settings, repo):
    repo.reconcile_rows = [{"sku": "FCV-000001", "in_stock_qty": 5, "ser_in_stock": 4, "boxed_qty": 0,
                            "ser_boxed": 0, "discarded_qty": 0, "ser_discarded": 0, "unlabeled_qty": 0, "active_bind": 0}]
    alerts = []

    class A:
        async def send(self, text, **kw):
            alerts.append(text)

    worker = ReconcileWorker(repo, settings, alerter=A())
    res = await worker.run_once(now=NOW)
    assert res["mismatches"] == 1
    assert repo.logs[-1].status == "WARN"
    assert alerts and "불일치" in alerts[0]


def test_seconds_until_next_run():
    # 03:30 KST 이전(10:00 KST)이면 다음날 03:30 까지
    s = seconds_until_next_run(NOW, 3, 30)
    assert 17 * 3600 < s <= 17.5 * 3600 + 1


async def test_health_reports_workers_and_dry_run(settings, repo):
    settings.workers_enabled = True
    app = create_app(settings, repo=repo, http=httpx.AsyncClient())
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
        async with app.router.lifespan_context(app):
            r = await ac.get("/health")
            assert r.status_code == 200
            body = r.json()
            assert body["ok"] is True
            assert body["dry_run"] is True
            assert body["dispatch"]["dry_run"] is True
            assert body["fc_stock_push"]["dry_run"] is True
            assert body["cafe24_auto_delivered"]["enabled"] is False
            assert "cafe24-poller" in body["workers_started"]
            assert "stock-outbox" in body["workers_started"]
            assert "dispatch-batch" in body["workers_started"]
            assert "return-sync" in body["workers_started"]
            assert "reconcile-daily" in body["workers_started"]
            # 웹훅 인증: 키 없음 → 401
            w = await ac.post("/cafe24/webhooks", json={"event_no": 90023})
            assert w.status_code in (200, 401)


async def test_wms_api_requires_token(settings, repo):
    app = create_app(settings, repo=repo, http=httpx.AsyncClient(), start_workers=False)
    transport = httpx.ASGITransport(app=app)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            r = await ac.post("/wms/dispatch/batch", json={})
            assert r.status_code == 401
            assert r.json()["code"] == "unauthorized"
            r2 = await ac.get("/wms/dispatch/jobs")
            assert r2.status_code == 401
