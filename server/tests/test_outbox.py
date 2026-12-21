from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app.outbox import StockOutboxWorker, backoff_seconds
from tests.conftest import NOW


def stock_state(**kw):
    base = {
        "sku": "FCV-000001", "unlabeled_qty": 0, "in_stock_qty": 10, "boxed_qty": 0,
        "reserved_qty": 0, "discarded_qty": 0, "last_pushed_qty": 10, "last_pushed_version": 1,
        "push_locked": False, "version": 3, "available_qty": 10,
        "cafe24_product_no": "100", "cafe24_variant_code": "P00000DW000A",
        "use_inventory": "T", "display_name": "품목", "active": True,
    }
    base.update(kw)
    return base


def outbox_row(id=1, sku="FCV-000001", target=8, attempts=0):
    return {"id": id, "sku": sku, "target_qty": target, "source_version": 3, "reason": "RECEIVE", "attempts": attempts}


async def test_dry_run_marks_done_without_marking_pushed(settings, repo, client):
    settings.fc_stock_push_dry_run = True
    repo.outbox_rows = [outbox_row()]
    repo.stock_state["FCV-000001"] = stock_state(available_qty=12, last_pushed_qty=10)
    worker = StockOutboxWorker(repo, settings, client)
    summary = await worker.run_once(now=NOW)
    assert summary["dry_run"] == 1
    assert client.push_calls and client.push_calls[0][3] is True  # dry_run
    assert repo.mark_pushed == []
    assert repo.finish_outbox_calls[-1][2] == "DONE"
    assert "DRY_RUN" in repo.finish_outbox_calls[-1][3]["message"]


async def test_push_locked_and_use_inventory_f_block(settings, repo, client):
    repo.outbox_rows = [outbox_row(id=1, sku="A"), outbox_row(id=2, sku="B")]
    repo.stock_state["A"] = stock_state(sku="A", push_locked=True, available_qty=5)
    repo.stock_state["B"] = stock_state(sku="B", use_inventory="F", available_qty=5)
    worker = StockOutboxWorker(repo, settings, client)
    summary = await worker.run_once(now=NOW)
    assert summary["blocked"] == 2
    assert client.push_calls == []
    assert {c[2] for c in repo.finish_outbox_calls} == {"BLOCKED"}


async def test_no_change_skips(settings, repo, client):
    repo.outbox_rows = [outbox_row()]
    repo.stock_state["FCV-000001"] = stock_state(available_qty=10, last_pushed_qty=10)
    worker = StockOutboxWorker(repo, settings, client)
    summary = await worker.run_once(now=NOW)
    assert summary["skipped"] == 1
    assert client.push_calls == []


async def test_drop_block(settings, repo, client):
    settings.fc_stock_push_dry_run = False
    repo.outbox_rows = [outbox_row()]
    # 10 → 0 (기준 5 이상, 0으로 급락) → BLOCKED
    repo.stock_state["FCV-000001"] = stock_state(available_qty=0, last_pushed_qty=10)
    worker = StockOutboxWorker(repo, settings, client)
    summary = await worker.run_once(now=NOW)
    assert summary["blocked"] == 1
    assert client.push_calls == []
    assert repo.finish_outbox_calls[-1][3]["blocked_reason"] == "drop_block"
    # 12 → 6 (한 번에 10 이상 감소 아님) → 통과
    repo.finish_outbox_calls.clear()
    repo.stock_state["FCV-000001"] = stock_state(available_qty=6, last_pushed_qty=12)
    summary = await worker.run_once(now=NOW)
    assert summary["done"] == 1
    assert client.push_calls[-1][3] is False


async def test_real_push_success_marks_pushed(settings, repo, client):
    settings.fc_stock_push_dry_run = False
    repo.outbox_rows = [outbox_row()]
    repo.stock_state["FCV-000001"] = stock_state(available_qty=12, last_pushed_qty=10)
    worker = StockOutboxWorker(repo, settings, client)
    summary = await worker.run_once(now=NOW)
    assert summary["done"] == 1
    assert repo.mark_pushed == [("FCV-000001", 12, 3)]
    assert client.push_calls[0][:3] == ("100", "P00000DW000A", 12)


async def test_permanent_error_dead_letter_and_transient_retry(settings, repo, client):
    settings.fc_stock_push_dry_run = False
    repo.outbox_rows = [outbox_row(id=1, sku="A"), outbox_row(id=2, sku="B")]
    repo.stock_state["A"] = stock_state(sku="A", available_qty=12, last_pushed_qty=10)
    repo.stock_state["B"] = stock_state(sku="B", available_qty=12, last_pushed_qty=10)

    calls = {"n": 0}

    async def push(product_no, variant_code, target_qty, *, dry_run):
        calls["n"] += 1
        if calls["n"] == 1:
            return {"ok": False, "permanent": True, "http_status": 400, "message": "bad request"}
        return {"ok": False, "message": "timeout"}

    client.push_stock = push
    worker = StockOutboxWorker(repo, settings, client)
    summary = await worker.run_once(now=NOW)
    assert summary["dead"] == 1
    assert summary["retry"] == 1
    statuses = {c[1]: c[2] for c in repo.finish_outbox_calls}
    assert statuses["A"] == "DEAD_LETTER"
    assert statuses["B"] == "PENDING"
    retry_call = [c for c in repo.finish_outbox_calls if c[1] == "B"][-1]
    assert retry_call[3]["retry_at"] > NOW


def test_backoff_capped():
    assert backoff_seconds(1, jitter=0) == 4
    assert backoff_seconds(20, max_sec=300, jitter=0) == 300
