from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app.parsers import normalize_cafe24_shipments, parse_cafe24_order, return_claim_items
from app.status_map import (
    aggregate_refusal,
    cafe24_fail_kind,
    cafe24_group_fail_kinds,
    is_payment_waiting,
    is_return_related,
)
from app.tracking import (
    classify_carrier,
    is_tracking_number,
    merge_group_key,
    normalize_address,
    normalize_phone,
    normalize_tracking,
)
from tests.conftest import make_order_payload

KST = timezone(timedelta(hours=9))


def test_tracking_and_merge_key():
    assert normalize_tracking(" 4584-1234-5678 ") == "458412345678"
    assert is_tracking_number("458412345678")
    assert is_tracking_number("12345678")
    assert not is_tracking_number("1234567")
    assert is_tracking_number("45841234567890")
    assert not is_tracking_number("458412345678901")
    assert normalize_phone("010-1234-5678") == "01012345678"
    assert normalize_phone("1234") == ""
    assert normalize_address("경기도 고양시 (일산동구) 고봉로 32-9") == "경기도고양시일산동구고봉로32-9"
    key, kind = merge_group_key("010-1234-5678", "경기도 고양시 일산동구 고봉로 32-9 831호")
    assert kind == "PHONE_ADDR" and key.startswith("01012345678|")
    # 전화 없으면 이름+주소, 둘 다 없으면 빈 키
    assert merge_group_key("", "서울시 강남구", name="김")[1] == "NAME_ADDR"
    assert merge_group_key("", "") == ("", "")


def test_carrier_classification():
    assert classify_carrier("0004", "로젠택배") == "ROGEN"
    assert classify_carrier("9999", "당일 추가 주문") == "SAME_DAY_ADD"
    assert classify_carrier("9997", "퀵배송") == "QUICK"
    assert classify_carrier("9999", "방문 수령") == "VISIT"
    assert classify_carrier("9999", "픽스콘") == "FIXCON"
    assert classify_carrier("", "") == "ROGEN"


def test_parse_order_roggen_and_merge_key():
    payload = make_order_payload(qty=3)
    order = parse_cafe24_order(payload)
    assert order["order_id"] == "20261221-0001"
    assert order["paid"] == "T"
    assert order["canceled"] is False
    assert order["carrier_kind"] == "ROGEN"
    assert order["carrier_code"] == "0004"
    assert order["receiver_phone"] == "01012345678"
    assert order["receiver_address"] == "경기도 고양시 일산동구 고봉로 32-9 831호"
    assert order["merge_key_kind"] == "PHONE_ADDR"
    assert order["merge_group_key"].endswith("경기도고양시일산동구고봉로32-9831호")
    assert order["total_qty"] == 3
    it = order["items"][0]
    assert it["ordered_qty"] == 3 and it["canceled_qty"] == 0
    assert it["cafe24_variant_code"] == "P00000DW000A"
    assert it["unmapped"] is False


def test_parse_order_same_day_add_quick_visit():
    for code, name, kind in (
        ("9999", "당일 추가 주문", "SAME_DAY_ADD"),
        ("9997", "퀵배송", "QUICK"),
        ("9999", "방문 수령", "VISIT"),
        ("9999", "픽스콘", "FIXCON"),
    ):
        order = parse_cafe24_order(make_order_payload(carrier_code=code, carrier_name=name))
        assert order["carrier_kind"] == kind


def test_parse_order_cancel_sets_canceled_qty_and_flag():
    payload = make_order_payload(qty=2, item_status="C40", canceled=0)
    order = parse_cafe24_order(payload)
    assert order["items"][0]["canceled_qty"] == 2
    assert order["canceled"] is True
    assert order["total_qty"] == 0


def test_parse_order_partial_cancel():
    payload = make_order_payload(qty=3, item_status="N20", canceled=1)
    order = parse_cafe24_order(payload)
    assert order["items"][0]["canceled_qty"] == 1
    assert order["canceled"] is False
    assert order["total_qty"] == 2


def test_parse_order_missing_id_returns_none():
    assert parse_cafe24_order({"items": []}) is None


def test_return_claim_items():
    payload = make_order_payload(qty=1, item_status="R40", claim_code="R40")
    order = parse_cafe24_order(payload)
    rows = return_claim_items(order)
    assert len(rows) == 1
    assert rows[0]["order_item_id"] == "20261221-0001-ITEM1"
    assert rows[0]["claim_code"] == "R40"
    normal = parse_cafe24_order(make_order_payload(item_status="N20"))
    assert return_claim_items(normal) == []
    assert is_return_related("R40")
    assert is_return_related("N20", "R10")
    assert not is_return_related("N20", "")


def test_normalize_shipments():
    payload = {"shipments": [{"shipment": {"tracking_no": "4584-1111-2222", "shipping_company_code": "0004",
                                            "order_item_codes": ["A", "B"], "status": "shipping", "shipping_code": "S1"}}]}
    rows = normalize_cafe24_shipments(payload)
    assert rows[0]["tracking_no"] == "458411112222"
    assert rows[0]["order_item_codes"] == ["A", "B"]
    assert rows[0]["carrier_code"] == "0004"


def test_status_fail_kind_and_aggregate():
    assert cafe24_fail_kind("C40") == "canceled"
    assert cafe24_fail_kind("C10") == "claim"
    assert cafe24_fail_kind("R40") == "returned"
    assert cafe24_fail_kind("R10") == "claim"
    assert cafe24_fail_kind("E20") == "exchange"
    assert cafe24_fail_kind("N00") == "payment_waiting"
    assert cafe24_fail_kind("N20", paid="F") == "payment_waiting"
    assert cafe24_fail_kind("N20", paid="M") == "payment_waiting"
    assert cafe24_fail_kind("N20", paid="T") == ""
    assert cafe24_fail_kind("N30", paid="T") == ""
    assert cafe24_fail_kind("X99") == "error"
    assert is_payment_waiting("N00", paid="T")
    assert not is_payment_waiting("C40", paid="F")
    assert aggregate_refusal(["canceled", "canceled"], total=2) == "canceled"
    assert aggregate_refusal(["canceled", "payment_waiting"], total=2) == "partial_canceled"
    assert aggregate_refusal(["canceled", "returned"], total=2) == "canceled"
    assert aggregate_refusal(["canceled"], total=2) == "partial_canceled"
    assert aggregate_refusal(["payment_waiting", "claim"]) == "payment_waiting"
    assert aggregate_refusal([]) == ""


def test_group_fail_kinds():
    payload = make_order_payload(order_id="O1", item_status="C40")
    payload["items"].append({
        "order_item_code": "O1-ITEM2", "order_status": "N20", "product_no": "100", "variant_code": "X",
    })
    n, kinds, reason = cafe24_group_fail_kinds({"order": payload}, "O1", ["O1-ITEM1"])
    assert n == 1 and kinds == ["canceled"] and "취소" in reason
    n2, kinds2, _ = cafe24_group_fail_kinds({"order": payload}, "O1", ["O1-ITEM1", "O1-ITEM2"])
    assert n2 == 2 and kinds2 == ["canceled"]
    # 다른 주문 응답이면 판단하지 않는다
    n3, kinds3, r3 = cafe24_group_fail_kinds({"order": payload}, "OTHER", ["O1-ITEM1"])
    assert n3 == 0 and kinds3 == [] and r3 == ""
