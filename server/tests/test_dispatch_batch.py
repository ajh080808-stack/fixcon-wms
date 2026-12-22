from __future__ import annotations

from app.dispatch_batch import DispatchBatchService, DispatchRetryWorker
from tests.conftest import NOW, make_order_payload


def job_item(id=1, order_id="O1", shipment_id=5, tracking="458412345678", codes=("O1-ITEM1",), status="PENDING"):
    return {"id": id, "job_id": 1, "shipment_id": shipment_id, "order_id": order_id,
            "tracking_no": tracking, "order_item_codes": list(codes), "status": status,
            "attempt_count": 0, "next_retry_at": None}


def confirm_calls(repo):
    return [c for c in repo.calls if c[0] == "fc_confirm_dispatch_result"]


async def test_dry_run_skips_post_and_records(settings, repo, client):
    settings.dispatch_dry_run = True
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["dry_run"] == 1
    assert client.post_calls == []  # 실제 POST 없음
    calls = confirm_calls(repo)
    assert len(calls) == 1
    args = calls[0][1]
    assert args[0] == 1 and args[-1] is True  # p_dry_run=True
    assert "DRY_RUN" in args[4]
    assert any(c[0] == "fc_dispatch_job_begin" for c in repo.calls)
    assert any(c[0] == "fc_dispatch_job_finalize" for c in repo.calls)


async def test_already_sent_is_confirmed_success(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    client.shipments["O1"] = [{"tracking_no": "458412345678", "carrier_code": "0004"}]
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["already"] == 1
    assert client.post_calls == []
    args = confirm_calls(repo)[0][1]
    assert args[1] is True and args[6] is True  # p_ok, p_already_sent


async def test_canceled_refusal_releases_order(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1", item_status="C40")
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["refused"] == 1
    assert client.post_calls == []
    args = confirm_calls(repo)[0][1]
    assert args[1] is False and args[2] == "canceled"
    assert any(c[0] == "fc_release_order" and c[1][0] == "O1" for c in repo.calls)


async def test_real_post_success(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["sent"] == 1
    assert len(client.post_calls) == 1
    order_id, body = client.post_calls[0]
    assert order_id == "O1"
    assert body["request"]["tracking_no"] == "458412345678"
    assert body["request"]["shipping_company_code"] == "0004"
    assert body["request"]["status"] == "shipping"
    assert body["request"]["order_item_code"] == ["O1-ITEM1"]
    args = confirm_calls(repo)[0][1]
    assert args[1] is True and args[7] is False


async def test_timeout_recheck_already_sent(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")

    async def boom(order_id, payload):
        raise TimeoutError("read timeout")

    client.create_order_shipment = boom
    client.shipments["O1"] = [{"tracking_no": "458412345678", "carrier_code": "0004"}]
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["already"] == 1
    args = confirm_calls(repo)[0][1]
    assert args[1] is True and args[6] is True


async def test_timeout_without_evidence_is_failed(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")

    async def boom(order_id, payload):
        raise TimeoutError("read timeout")

    client.create_order_shipment = boom
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    # exception path calls confirm with p_ok False + refusal 'error'
    args = confirm_calls(repo)[0][1]
    assert args[1] is False and args[2] == "error"


async def test_invalid_tracking_fails_without_api(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item(tracking="abc")]
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["failed"] == 1
    assert client.post_calls == []
    assert confirm_calls(repo)[0][1][2] == "error"


async def test_payment_waiting_refusal_no_release(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1", item_status="N00", paid="F")
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["refused"] == 1
    args = confirm_calls(repo)[0][1]
    assert args[2] == "payment_waiting"
    assert not any(c[0] == "fc_release_order" for c in repo.calls)


async def test_create_and_run_returns_no_targets(settings, repo, client):
    svc = DispatchBatchService(repo, settings, client)
    repo.rpc_results["dispatch_job_create"] = {"ok": False, "error": "no_targets"}
    res = await svc.create_and_run(requested_by="tester")
    assert res["ok"] is False and res["error"] == "no_targets"


async def test_retry_worker_resumes_pending_jobs(settings, repo, client):
    settings.dispatch_dry_run = True
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)

    async def fake_fetch(sql, *args):
        return [{"job_id": 1}]

    repo.fetch = fake_fetch
    worker = DispatchRetryWorker(svc, repo, settings)
    res = await worker.run_once(now=NOW)
    assert res["jobs"] == 1
    assert res["results"][0]["dry_run"] == 1


async def test_create_and_run_blocks_when_pending_cancel(settings, repo, client):
    svc = DispatchBatchService(repo, settings, client)

    async def fake_fetch(sql, *args):
        if "cancel_kind" in sql:
            return [{"order_id": "O9", "shipment_id": 77}]
        return []

    repo.fetch = fake_fetch
    res = await svc.create_and_run(shipment_ids=[77], requested_by="tester")
    assert res["ok"] is False and res["error"] == "pending_cancel"
    assert "O9" in res["message"]
    assert not any(c[0] == "dispatch_job_create" for c in repo.calls)
