from __future__ import annotations

from app.ledger import Ledger
from tests.conftest import NOW, make_order_payload


def _state_calls(repo):
    return [c for c in repo.calls if c[0] == "fc_apply_order_state"]


async def test_ledger_v2_active_paid_reserves_without_auto_box(settings, repo):
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(make_order_payload(), now=NOW)
    assert res["applied"] is True
    calls = _state_calls(repo)
    assert len(calls) == 1
    assert calls[0][1] == ("20261221-0001", "N20", False, False)
    # v2: 자동 합포장 박스(fc_create_or_attach_box)를 만들지 않는다
    fns = [c[0] for c in repo.calls if c[0].startswith("fc_")]
    assert fns == ["fc_apply_order_state"]
    assert repo.calls[0][0] == "upsert_order" and repo.calls[0][1]["order_id"] == "20261221-0001"
    assert any(c[0] == "upsert_order_items" for c in repo.calls)


async def test_ledger_v2_same_day_add_no_auto_merge(settings, repo):
    repo.rpc_results["fc_apply_order_state"] = {"ok": True, "action": "ACTIVE", "stage": "NEW"}
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(
        make_order_payload(carrier_code="9999", carrier_name="당일 추가 주문"), now=NOW
    )
    assert res["carrier_kind"] == "SAME_DAY_ADD"
    assert [c[0] for c in repo.calls if c[0].startswith("fc_")] == ["fc_apply_order_state"]
    assert res["state_action"] == "ACTIVE"


async def test_ledger_v2_quick_visit_fixcon_same_path(settings, repo):
    ledger = Ledger(repo, settings)
    for code, name in (("9997", "퀵배송"), ("9999", "방문 수령"), ("9999", "픽스콘")):
        repo.calls.clear()
        res = await ledger.ingest_order_payload(
            make_order_payload(order_id=f"O-{name}", carrier_code=code, carrier_name=name), now=NOW
        )
        assert [c[0] for c in repo.calls if c[0].startswith("fc_")] == ["fc_apply_order_state"]
        assert res["applied"] is True


async def test_ledger_v2_canceled_sets_canceled_flag(settings, repo):
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(
        make_order_payload(qty=1, item_status="C40"), now=NOW
    )
    calls = _state_calls(repo)
    assert calls and calls[0][1][2] is True  # p_canceled
    assert res["canceled"] is True


async def test_ledger_v2_all_shipped_status_passes_shipped_flag(settings, repo):
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(make_order_payload(item_status="N40"), now=NOW)
    calls = _state_calls(repo)
    assert calls and calls[0][1][3] is True  # p_shipped
    assert res["all_shipped"] is True


async def test_ledger_v2_unpaid_passes_state_but_no_reserve(settings, repo):
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(
        make_order_payload(paid="F", item_status="N00"), now=NOW
    )
    calls = _state_calls(repo)
    assert len(calls) == 1
    # 입금 전은 별도 RPC 없이 DB 가 UNPAID 로 거절한다
    fns = [c[0] for c in repo.calls if c[0].startswith("fc_")]
    assert fns == ["fc_apply_order_state"]
    assert res["applied"] is True


async def test_ledger_v2_partial_cancel_marks_partial_and_reports_unacked(settings, repo):
    repo.rpc_results["fc_apply_order_state"] = {
        "ok": True, "action": "PARTIAL_CANCEL", "stage": "PICKING", "cancel_kind": "PARTIAL"
    }
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(
        make_order_payload(qty=3, canceled=1, item_status="N20"), now=NOW
    )
    calls = _state_calls(repo)
    assert calls and calls[0][1][2] is False  # 전체 취소는 아니다
    assert res["canceled"] is False
    assert res["partial_canceled"] is True
    assert res["state_action"] == "PARTIAL_CANCEL"


async def test_ledger_v2_full_cancel_reports_unacked_warning(settings, repo):
    repo.rpc_results["fc_apply_order_state"] = {
        "ok": True, "action": "CANCELED", "stage": "CANCELED", "cancel_kind": "FULL", "cancel_unacked": True
    }
    ledger = Ledger(repo, settings)
    res = await ledger.ingest_order_payload(make_order_payload(qty=2, canceled=2, item_status="C40"), now=NOW)
    assert res["canceled"] is True
    assert res["partial_canceled"] is False
    assert res["cancel_unacked"] is True


async def test_ingest_orders_counts_and_error_isolation(settings, repo):
    ledger = Ledger(repo, settings)

    def boom(*args):
        raise RuntimeError("db error")

    repo.rpc_results["fc_apply_order_state"] = [
        boom,
        {"ok": True, "action": "CLOSED_SHIPPED"},
        {"ok": True, "action": "CANCELED"},
    ]
    counts = await ledger.ingest_orders(
        [
            make_order_payload(order_id="A"),
            make_order_payload(order_id="B", item_status="N40"),
            make_order_payload(order_id="C", item_status="C40", qty=1),
        ],
        now=NOW,
    )
    assert counts["orders"] == 2
    assert counts["errors"] == 1
    assert counts["closed_shipped"] == 1
    assert counts["canceled"] == 1
