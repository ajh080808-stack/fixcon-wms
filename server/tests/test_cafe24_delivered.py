from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app.cafe24_delivered import (
    Cafe24AutoDelivered,
    DeliveryVerdict,
    LogenDeliveryChecker,
    evaluate_order,
    parse_ilogen_verdict,
    tracker_verdict,
)
from tests.conftest import NOW, FakeHttp

KST = timezone(timedelta(hours=9))


def n30_order(**kw):
    base = {
        "order_id": "O1",
        "order_date": "2026-12-20T10:00:00+09:00",
        "order_place_id": "self",
        "order_place_name": "카페24",
        "items": [{
            "order_item_code": "O1-ITEM1",
            "order_status": "N30",
            "shipping_company_code": "0004",
            "shipping_code": "SHP1",
            "tracking_no": "4584-1111-2222",
            "shipped_date": "2026-12-20T12:00:00+09:00",
            "claim_quantity": 0,
            "claim_code": "",
        }],
    }
    base.update(kw)
    return base


def test_evaluate_order_accepts_clean_logen_n30():
    cand, reason = evaluate_order(n30_order(), now=NOW, max_age_days=21)
    assert cand is not None, reason
    assert cand.tracking_no == "458411112222"
    assert cand.shipping_code == "SHP1"
    assert cand.item_codes == ("O1-ITEM1",)


def test_evaluate_order_rejects_external_and_claims():
    assert evaluate_order(n30_order(order_place_id="NCHECKOUT"), now=NOW, max_age_days=21)[0] is None
    assert evaluate_order(n30_order(order_place_name="네이버페이 주문"), now=NOW, max_age_days=21)[0] is None
    o = n30_order()
    o["items"][0]["order_status"] = "N20"
    assert evaluate_order(o, now=NOW, max_age_days=21)[0] is None
    o = n30_order()
    o["items"][0]["claim_code"] = "R10"
    assert evaluate_order(o, now=NOW, max_age_days=21)[0] is None
    o = n30_order()
    o["items"][0]["cancel_date"] = "2026-12-20"
    assert evaluate_order(o, now=NOW, max_age_days=21)[0] is None
    o = n30_order()
    o["items"][0]["shipping_company_code"] = "0005"
    assert evaluate_order(o, now=NOW, max_age_days=21)[0] is None
    o = n30_order()
    o["items"][0]["shipped_date"] = "2026-11-01T00:00:00+09:00"
    assert evaluate_order(o, now=NOW, max_age_days=21)[0] is None
    o = n30_order()
    o["items"][0]["tracking_no"] = ""
    assert evaluate_order(o, now=NOW, max_age_days=21)[0] is None
    o = n30_order()
    o["items"].append(dict(o["items"][0], shipping_code="SHP2"))
    assert evaluate_order(o, now=NOW, max_age_days=21)[0] is None


def test_tracker_and_ilogen_verdicts():
    assert tracker_verdict({"state": {"id": "delivered", "text": "배송완료"}}).delivered is True
    assert tracker_verdict({"state": {"id": "in_transit", "text": "배송중"}}).delivered is False
    assert tracker_verdict({}).delivered is None
    v = parse_ilogen_verdict("<html>최종처리 시간 2026.12.21 09:30 배송완료</html>")
    assert v.delivered is True and v.delivered_at.hour == 9
    assert parse_ilogen_verdict("배송자료를 조회할 수 없습니다").delivered is False
    assert parse_ilogen_verdict("최종처리 시간 2026.12.21 09:30 배송완료 반송").delivered is False


async def test_checker_tracker_then_ilogen_fallback():
    http = FakeHttp({"apis.tracker.delivery": (500, {}), "ilogen.com": (200, "최종처리 시간 2026.12.21 08:00 배송완료")})
    checker = LogenDeliveryChecker(http)
    v = await checker.check("458411112222")
    assert v.delivered is True
    assert [r[0] for r in http.requests] == ["GET", "GET"]


async def test_auto_delivered_enabled_false_by_default(settings):
    w = Cafe24AutoDelivered(None, None, settings)
    assert w.enabled is False
    assert w.dry_run is True


async def test_scan_dry_run_and_real_update(settings, repo, client):
    settings.cafe24_auto_delivered_enabled = True
    settings.cafe24_auto_delivered_dry_run = True
    settings.cafe24_auto_delivered_grace_min = 120
    repo.rpc_results["order_ids"] = ["O1"]
    client.orders["O1"] = n30_order()

    class Checker:
        async def check(self, tracking_no):
            return DeliveryVerdict(True, NOW - timedelta(hours=5))

    w = Cafe24AutoDelivered(client, repo, settings, checker=Checker())
    summary = await w.scan_once(now=NOW)
    assert summary["dry_run_updates"] == 1
    assert summary["updated"] == 0
    assert client.updated == []

    settings.cafe24_auto_delivered_dry_run = False
    summary2 = await w.scan_once(now=NOW)
    assert summary2["updated"] == 1
    assert client.updated == [("O1", "SHP1", "shipped")]
    assert ("update_items_cafe24_status", ("O1", "N40")) in repo.calls


async def test_scan_respects_grace_period(settings, repo, client):
    settings.cafe24_auto_delivered_enabled = True
    settings.cafe24_auto_delivered_dry_run = False
    settings.cafe24_auto_delivered_grace_min = 120
    repo.rpc_results["order_ids"] = ["O1"]
    client.orders["O1"] = n30_order()

    class Checker:
        async def check(self, tracking_no):
            return DeliveryVerdict(True, NOW - timedelta(minutes=30))

    w = Cafe24AutoDelivered(client, repo, settings, checker=Checker())
    summary = await w.scan_once(now=NOW)
    assert summary["grace_wait"] == 1
    assert client.updated == []
