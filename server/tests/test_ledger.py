from __future__ import annotations

from app.ledger import Ledger
from tests.conftest import NOW, make_order_payload


async def test_ledger_roggen_reserves_and_creates_box(settings, repo):
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(make_order_payload(), now=NOW)
    assert res["applied"] is True
    fns = [c[0] for c in repo.calls if c[0].startswith("fc_")]
    assert fns == ["fc_reserve_order", "fc_create_or_attach_box"]
    assert repo.calls[0][0] == "upsert_order" and repo.calls[0][1]["order_id"] == "20261221-0001"
    # upsert_order_items 는 sku 매핑을 서버에서 하지 않고 DB 서브쿼리로 맡긴다
    assert any(c[0] == "upsert_order_items" for c in repo.calls)


async def test_ledger_same_day_add_uses_box_flow(settings, repo):
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(
        make_order_payload(carrier_code="9999", carrier_name="당일 추가 주문"), now=NOW
    )
    fns = [c[0] for c in repo.calls if c[0].startswith("fc_")]
    assert fns == ["fc_reserve_order", "fc_create_or_attach_box"]
    assert res["carrier_kind"] == "SAME_DAY_ADD"


async def test_ledger_quick_and_visit_are_manual_only(settings, repo):
    ledger = Ledger(repo, settings)
    for code, name in (("9997", "퀵배송"), ("9999", "방문 수령"), ("9999", "픽스콘")):
        repo.calls.clear()
        res = await ledger.ingest_order_payload(
            make_order_payload(order_id=f"O-{name}", carrier_code=code, carrier_name=name), now=NOW
        )
        fns = [c[0] for c in repo.calls if c[0].startswith("fc_")]
        assert fns == ["fc_reserve_order"], fns  # 예약만, 박스 자동 생성 없음
        assert any("manual" in a for a in res["actions"])


async def test_ledger_canceled_releases_only(settings, repo):
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(
        make_order_payload(qty=1, item_status="C40"), now=NOW
    )
    fns = [c[0] for c in repo.calls if c[0].startswith("fc_")]
    assert fns == ["fc_release_order"]
    assert res["canceled"] is True


async def test_ledger_unpaid_does_nothing(settings, repo):
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(
        make_order_payload(paid="F", item_status="N00"), now=NOW
    )
    assert [c[0] for c in repo.calls if c[0].startswith("fc_")] == []
    assert any("skip" in a for a in res["actions"])


async def test_ledger_logs_held_merge(settings, repo):
    repo.rpc_results["fc_create_or_attach_box"] = [
        {"ok": True, "action": "HELD", "reason": "multiple_open_boxes"},
    ]
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(make_order_payload(), now=NOW)
    assert any("box" in a and a["box"]["action"] == "HELD" for a in res["actions"])
    assert any(getattr(l, "action", "") == "BOX_MERGE_HELD" for l in repo.logs)


async def test_ingest_orders_counts_and_error_isolation(settings, repo):
    ledger = Ledger(repo, settings)

    def boom(*args):
        raise RuntimeError("db error")

    repo.rpc_results["fc_reserve_order"] = [boom, {"ok": True}]
    counts = await ledger.ingest_orders([make_order_payload(order_id="A"), make_order_payload(order_id="B")], now=NOW)
    assert counts["orders"] == 1
    assert counts["errors"] == 1
