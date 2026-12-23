from __future__ import annotations

import asyncio
import time

from app.dispatch_batch import DispatchBatchService, DispatchRetryWorker
from tests.conftest import NOW, make_order_payload


def job_item(id=1, order_id="O1", shipment_id=5, tracking="458412345678", codes=("O1-ITEM1",), status="PENDING"):
    return {"id": id, "job_id": 1, "shipment_id": shipment_id, "order_id": order_id,
            "tracking_no": tracking, "order_item_codes": list(codes), "status": status,
            "attempt_count": 0, "next_retry_at": None}


def confirm_job(repo, job_id=1):
    """v0.7.0: 확인 모달 승인(confirmed_at)이 기록된 잡으로 만든다."""
    repo.jobs[job_id] = {"job_id": job_id, "status": "QUEUED",
                         "confirmed_at": "2026-12-23T00:00:00Z", "confirmed_by": "tester"}


def confirm_calls(repo):
    return [c for c in repo.calls if c[0] == "fc_confirm_dispatch_result"]


async def test_run_job_refuses_unconfirmed_job(settings, repo, client):
    """v0.7.0: 확인 기록(confirmed_at)이 없는 잡은 실제 전송하지 않는다(백그라운드·직접 호출 포함)."""
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    repo.jobs[1] = {"job_id": 1, "status": "QUEUED", "confirmed_at": None, "confirmed_by": None}
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["ok"] is False and result["error"] == "not_confirmed"
    assert client.post_calls == []
    assert not any(c[0] == "fc_dispatch_job_begin" for c in repo.calls)
    assert confirm_calls(repo) == []


async def test_run_job_refuses_missing_job_record(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["ok"] is False and result["error"] == "not_confirmed"
    assert client.post_calls == []


async def test_create_and_run_requires_confirmation(settings, repo, client):
    """확인 모달 승인(confirmed=true) 없이는 잡을 만들지도, 전송하지도 않는다."""
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)
    res = await svc.create_and_run(shipment_ids=[5], requested_by="op@fixcon.co.kr", confirmed=False)
    assert res["ok"] is False and res["error"] == "confirmation_required"
    assert not any(c[0] == "dispatch_job_create" for c in repo.calls)
    assert client.post_calls == []


async def test_create_and_run_confirmed_true_marks_and_posts_once(settings, repo, client):
    """confirmed=true로 승인된 요청만 잡을 만들고, 승인 기록 후 Mock 카페24 POST 1회 성공."""
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)
    res = await svc.create_and_run(shipment_ids=[5], requested_by="op@fixcon.co.kr",
                                   confirmed=True, operator="op@fixcon.co.kr")
    assert res["ok"] is True and res["sent"] == 1
    assert len(client.post_calls) == 1
    order_id, body = client.post_calls[0]
    assert order_id == "O1" and body["request"]["tracking_no"] == "458412345678"
    confirm_marks = [c for c in repo.calls if c[0] == "dispatch_job_confirm"]
    assert confirm_marks and confirm_marks[0][1] == (1, "op@fixcon.co.kr")
    assert repo.jobs[1]["confirmed_at"] and repo.jobs[1]["confirmed_by"] == "op@fixcon.co.kr"


async def test_dry_run_skips_post_and_records(settings, repo, client):
    settings.dispatch_dry_run = True
    repo.job_items = [job_item()]
    confirm_job(repo)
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
    confirm_job(repo)
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    client.shipments["O1"] = [{"tracking_no": "458412345678", "carrier_code": "0004"}]
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["already"] == 1
    assert client.post_calls == []  # 같은 송장 중복 POST 방지
    args = confirm_calls(repo)[0][1]
    assert args[1] is True and args[6] is True  # p_ok, p_already_sent


async def test_canceled_refusal_releases_order(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    confirm_job(repo)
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
    confirm_job(repo)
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
    confirm_job(repo)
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
    confirm_job(repo)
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
    confirm_job(repo)
    svc = DispatchBatchService(repo, settings, client)
    result = await svc.run_job(1, now=NOW)
    assert result["failed"] == 1
    assert client.post_calls == []
    assert confirm_calls(repo)[0][1][2] == "error"


async def test_payment_waiting_refusal_no_release(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    confirm_job(repo)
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
    res = await svc.create_and_run(requested_by="tester", confirmed=True)
    assert res["ok"] is False and res["error"] == "no_targets"


async def test_retry_job_requires_confirmation(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    confirm_job(repo)
    svc = DispatchBatchService(repo, settings, client)
    res = await svc.retry_job(1, background=False, confirmed=False)
    assert res["ok"] is False and res["error"] == "confirmation_required"
    assert client.post_calls == []


async def test_retry_worker_resumes_pending_jobs_in_dry_run(settings, repo, client):
    settings.dispatch_dry_run = True
    repo.job_items = [job_item()]
    confirm_job(repo)
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)

    async def fake_fetch(sql, *args):
        return [{"job_id": 1}]

    repo.fetch = fake_fetch
    worker = DispatchRetryWorker(svc, repo, settings)
    res = await worker.run_once(now=NOW)
    assert res["jobs"] == 1
    assert res["results"][0]["dry_run"] == 1


async def test_retry_worker_does_not_auto_send_when_live(settings, repo, client):
    """v0.7.0: 실제 전송 모드에서는 자동 재시도 워커가 백그라운드로 잡을 이어서 보내지 않는다."""
    settings.dispatch_dry_run = False
    settings.dispatch_auto_retry_enabled = False
    repo.job_items = [job_item()]
    confirm_job(repo)
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)
    called = {"fetch": 0}

    async def fake_fetch(sql, *args):
        called["fetch"] += 1
        return [{"job_id": 1}]

    repo.fetch = fake_fetch
    worker = DispatchRetryWorker(svc, repo, settings)
    res = await worker.run_once(now=NOW)
    assert res["jobs"] == 0 and res["skipped"] == "auto_retry_disabled_live"
    assert called["fetch"] == 0
    assert client.post_calls == []


async def test_create_and_run_blocks_when_pending_cancel(settings, repo, client):
    svc = DispatchBatchService(repo, settings, client)

    async def fake_fetch(sql, *args):
        if "cancel_kind" in sql:
            return [{"order_id": "O9", "shipment_id": 77}]
        return []

    repo.fetch = fake_fetch
    res = await svc.create_and_run(shipment_ids=[77], requested_by="tester", confirmed=True)
    assert res["ok"] is False and res["error"] == "pending_cancel"
    assert "O9" in res["message"]
    assert not any(c[0] == "dispatch_job_create" for c in repo.calls)


# ---------------------------------------------------------------------------
# v0.8.0(v2.9.8): 비동기 일괄 전송 — 요청은 즉시 job_id 를 돌려주고 실행은 백그라운드
# ---------------------------------------------------------------------------
async def test_create_and_run_background_returns_immediately(settings, repo, client):
    """카페24 응답이 느려도 POST 핸들러는 기다리지 않는다(동기 91.6초 → Caddy 504 재발 방지)."""
    settings.dispatch_dry_run = False
    repo.job_items = [job_item()]
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    gate = asyncio.Event()
    orig_get_order = client.get_order

    async def slow_get_order(order_id):
        await gate.wait()
        return await orig_get_order(order_id)

    client.get_order = slow_get_order
    svc = DispatchBatchService(repo, settings, client)
    t0 = time.monotonic()
    res = await svc.create_and_run(
        shipment_ids=[5], requested_by="op@fixcon.co.kr", trigger_type="MANUAL",
        background=True, confirmed=True, operator="op@fixcon.co.kr",
    )
    elapsed = time.monotonic() - t0
    assert elapsed < 0.5, f"background=True must return immediately (took {elapsed:.2f}s)"
    assert res["ok"] is True and res["job_id"] == 1
    assert res["status"] == "QUEUED" and res["started"] is True
    assert res["shipment_count"] == 1 and res["order_count"] == 1
    # 승인 기록은 응답 전에 끝나 있고, 카페24 처리는 아직 시작 전(게이트 대기)
    assert repo.jobs[1]["confirmed_at"] and repo.jobs[1]["confirmed_by"] == "op@fixcon.co.kr"
    assert client.post_calls == []
    tasks = list(svc._tasks)
    assert len(tasks) == 1 and tasks[0].get_name() == "dispatch-job-1"
    gate.set()
    await asyncio.gather(*tasks)
    assert len(client.post_calls) == 1
    assert any(c[0] == "fc_confirm_dispatch_result" for c in repo.calls)
    assert not svc._tasks  # 완료 콜백이 태스크를 정리


async def test_retry_job_background_returns_job_id_and_runs(settings, repo, client):
    settings.dispatch_dry_run = False
    repo.job_items = [job_item(status="FAILED")]
    repo.jobs[1] = {"job_id": 1, "status": "PARTIAL", "confirmed_at": "2026-12-23T00:00:00Z",
                    "confirmed_by": "tester", "trigger_type": "MANUAL"}
    client.orders["O1"] = make_order_payload(order_id="O1", item_code="O1-ITEM1")
    svc = DispatchBatchService(repo, settings, client)
    res = await svc.retry_job(1, background=True, confirmed=True, operator="op@fixcon.co.kr")
    assert res["ok"] is True and res["job_id"] == 1 and res["reset"] == 1
    assert res["status"] == "QUEUED" and res["started"] is True
    tasks = list(svc._tasks)
    assert len(tasks) == 1 and tasks[0].get_name() == "dispatch-retry-1"
    await asyncio.gather(*tasks)
    assert len(client.post_calls) == 1
    assert not svc._tasks
