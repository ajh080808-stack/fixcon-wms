from __future__ import annotations

from app.return_sync import ReturnSyncWorker
from tests.conftest import NOW, make_order_payload


async def test_return_sync_collects_claim_items(settings, repo, client):
    client.order_list_pages["order_date:R40"] = [make_order_payload(order_id="O1", item_status="R40", claim_code="R40")]
    client.order_list_pages["order_date:R10"] = [make_order_payload(order_id="O2", item_status="R10", claim_code="R10")]
    client.orders["O1"] = make_order_payload(order_id="O1", item_status="R40", claim_code="R40")
    client.orders["O2"] = make_order_payload(order_id="O2", item_status="R10", claim_code="R10")
    worker = ReturnSyncWorker(client, repo, settings)
    res = await worker.sync_once(now=NOW)
    assert res["claim_items"] == 2
    assert res["added"] == 2
    orders = {r["order_id"] for r in repo.return_rows}
    assert orders == {"O1", "O2"}
    assert all(r["claim_code"] for r in repo.return_rows)
    # 반품 상태가 아닌 일반 주문은 큐에 넣지 않는다
    client.order_list_pages = {"order_date:R40": [make_order_payload(order_id="O3", item_status="N20")]}
    client.orders["O3"] = make_order_payload(order_id="O3", item_status="N20")
    repo.return_rows.clear()
    res2 = await worker.sync_once(now=NOW)
    assert res2["added"] == 0


async def test_return_sync_swallows_list_errors(settings, repo, client):
    async def boom(*a, **k):
        raise RuntimeError("cafe24 down")

    client.list_orders = boom
    worker = ReturnSyncWorker(client, repo, settings)
    res = await worker.sync_once(now=NOW)
    assert res["added"] == 0
    assert res["claim_items"] == 0
