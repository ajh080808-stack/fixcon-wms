"""카페24 주문 응답 → fixcon-wms 저장용 정규화 Dict.

analo-sync `app/parsers.py` 의 카페24 부분을 픽스콘 모델(합포장 거래처 키·배송사 분류·취소수량)에
맞게 다듬었다. v0.6.0(007)부터 주문 품목의 당시 가격(product_price·option_price·payment_amount)을
읽어 unit_price·option_price·payment_price 로 저장한다. 이 값은 조회(당시 구매가 vs 현재 판매가)용이고
금액을 바꾸는 기능은 없다.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any, Iterable

from .status_map import is_cancel_done, is_return_related
from .tracking import (
    WISHED_CARRIER_ID_TO_CODE,
    classify_carrier,
    merge_group_key,
    normalize_address,
    normalize_phone,
    normalize_tracking,
)

KST = timezone(__import__("datetime").timedelta(hours=9), "Asia/Seoul")


def _s(v: Any) -> str:
    return str(v or "").strip()


def parse_dt(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=KST)
    return dt


def _clean_address(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _num(value: Any) -> Decimal | None:
    """카페24 금액 문자열('30800.00') → Decimal. 비어 있으면 None."""
    if value is None:
        return None
    if isinstance(value, Decimal):
        return value
    text = str(value).strip()
    if text == "":
        return None
    try:
        return Decimal(text)
    except (InvalidOperation, ValueError):
        return None


def _memo(*values: Any) -> str:
    for v in values:
        if v is None:
            continue
        text = str(v).strip()
        if text:
            return text
    return ""


def normalize_cafe24_shipments(payload: Any) -> list[dict[str, Any]]:
    """GET /orders/{order_id}/shipments 응답 → [{tracking_no, carrier_code, order_item_codes, ...}]."""
    rows: list[dict[str, Any]] = []
    block = None
    if isinstance(payload, dict):
        for key in ("shipments", "shipping", "resource"):
            if isinstance(payload.get(key), list):
                block = payload[key]
                break
    elif isinstance(payload, list):
        block = payload
    if not isinstance(block, list):
        return rows
    for sh in block:
        if not isinstance(sh, dict):
            continue
        inner = sh.get("shipment") if isinstance(sh.get("shipment"), dict) else sh
        tracking_no = normalize_tracking(
            inner.get("tracking_no")
            or inner.get("invoice_no")
            or inner.get("trackingNumber")
            or inner.get("tracking_number")
        )
        if not tracking_no:
            continue
        codes = inner.get("order_item_codes") or inner.get("item_codes") or []
        if not codes and isinstance(inner.get("items"), list):
            codes = [(i or {}).get("order_item_code") for i in inner.get("items", []) if isinstance(i, dict)]
        rows.append(
            {
                "tracking_no": tracking_no,
                "carrier_code": _s(inner.get("shipping_company_code") or inner.get("carrier_id")),
                "order_item_codes": [str(c) for c in codes if c],
                "status": _s(inner.get("status")),
                "shipping_code": _s(inner.get("shipping_code")),
                "registered_at": parse_dt(inner.get("regist_date") or inner.get("tracking_no_update_date")),
            }
        )
    return rows


def parse_cafe24_order(
    order_json: dict[str, Any],
    store_id: str = "FIXCON_CAFE24",
    *,
    fallback_at: datetime | None = None,
) -> dict[str, Any] | None:
    """카페24 주문 1건 → {order..., items:[...]}. order_id 가 없으면 None."""
    fallback_at = fallback_at or datetime.now(timezone.utc)
    order = order_json.get("order") if isinstance(order_json.get("order"), dict) else order_json
    order_id = _s(order.get("order_id") or order.get("orderId"))
    if not order_id:
        return None
    items_raw = order.get("items") or order.get("order_items") or order_json.get("items") or []
    if not isinstance(items_raw, list):
        items_raw = []
    ordered_at = parse_dt(order.get("order_date")) or fallback_at
    paid_at = parse_dt(order.get("paid_date") or order.get("payment_date"))
    paid = _s(order.get("paid")).upper()

    receivers = order.get("receivers") or order_json.get("receivers") or []
    receiver = receivers[0] if isinstance(receivers, list) and receivers and isinstance(receivers[0], dict) else {}
    receiver_name = _s(receiver.get("name"))
    raw_address = _memo(
        receiver.get("address_full"),
        " ".join(x for x in (_s(receiver.get("address1")), _s(receiver.get("address2"))) if x),
        receiver.get("address"),
    )
    receiver_address = _clean_address(raw_address)
    receiver_zip = _s(receiver.get("zipcode") or receiver.get("zip_code"))
    phone_raw = _s(receiver.get("cellphone") or receiver.get("phone") or receiver.get("virtual_phone_no"))
    phone_norm = normalize_phone(phone_raw)
    shipping_memo = _memo(receiver.get("shipping_message"), receiver.get("shippingMessage"))
    address_norm = normalize_address(f"{receiver_zip} {receiver_address}")
    mkey, mkind = merge_group_key(phone_norm, address_norm, name=receiver_name)

    # 배송사: 품목 shipping_company_code 우선, 없으면 주문 wished_carrier_*
    wished_name = _s(order.get("wished_carrier_name"))
    wished_id = _s(order.get("wished_carrier_id"))
    wished_code = WISHED_CARRIER_ID_TO_CODE.get(wished_id, "")

    items: list[dict[str, Any]] = []
    for it in items_raw:
        if not isinstance(it, dict):
            continue
        item_code = _s(it.get("order_item_code") or it.get("order_item_no"))
        if not item_code:
            continue
        status = _s(it.get("order_status") or it.get("order_item_status") or it.get("status")).upper()
        qty = int(it.get("quantity") or 0)
        canceled = int(it.get("canceled_quantity") or it.get("cancel_qty") or 0)
        if is_cancel_done(status) and canceled < qty:
            canceled = qty
        canceled = max(0, min(qty, canceled))
        variant_code = _s(it.get("variant_code"))
        item_carrier_code = _s(it.get("shipping_company_code")) or wished_code
        item_carrier_name = _s(it.get("shipping_company_name")) or wished_name
        items.append(
            {
                "order_item_id": item_code,
                "order_id": order_id,
                "cafe24_product_no": _s(it.get("product_no")),
                "cafe24_variant_code": variant_code,
                "product_name": _s(it.get("product_name")),
                "option_name": _s(it.get("option_value") or it.get("option_name")),
                "ordered_qty": qty,
                "canceled_qty": canceled,
                "cafe24_item_status": status,
                "claim_code": _memo(it.get("claim_code")),
                "claim_quantity": int(it.get("claim_quantity") or 0),
                "unmapped": variant_code == "",
                "carrier_code": item_carrier_code,
                "carrier_name": item_carrier_name,
                "is_return_claim": is_return_related(status, it.get("claim_code")),
                # 주문 당시 가격 (카페24 주문 품목 필드, 읽기 전용)
                "unit_price": _num(it.get("product_price")),
                "option_price": _num(it.get("option_price")),
                "payment_price": _num(it.get("payment_amount")),
            }
        )

    carrier_code = next((i["carrier_code"] for i in items if i["carrier_code"]), wished_code)
    carrier_name = next((i["carrier_name"] for i in items if i["carrier_name"]), wished_name)
    carrier_kind = classify_carrier(carrier_code, carrier_name)

    total_qty = sum(max(0, i["ordered_qty"] - i["canceled_qty"]) for i in items)
    all_canceled = bool(items) and all(i["canceled_qty"] >= i["ordered_qty"] for i in items)
    first_status = next((i["cafe24_item_status"] for i in items if i["cafe24_item_status"]), "")

    raw = {
        "order_id": order_id,
        "order_date": order.get("order_date"),
        "paid": paid,
        "wished_carrier_id": wished_id,
        "wished_carrier_name": wished_name,
        "order_status": order.get("order_status"),
        "shipping_status": order.get("shipping_status"),
        "member_id": order.get("member_id"),
    }

    return {
        "order_id": order_id,
        "store_id": store_id,
        "member_id": _s(order.get("member_id")) or None,
        "buyer_name": _s(order.get("buyer_name") or (order.get("buyer") or {}).get("name")) or None,
        "receiver_name": receiver_name,
        "receiver_phone": phone_norm,
        "receiver_phone_raw": phone_raw,
        "receiver_zip": receiver_zip,
        "receiver_address": receiver_address,
        "receiver_address_norm": address_norm,
        "shipping_memo": shipping_memo,
        "ordered_at": ordered_at,
        "paid": paid,
        "paid_at": paid_at,
        "canceled": all_canceled,
        "order_status_summary": first_status,
        "order_place_id": _s(order.get("order_place_id")) or None,
        "market_id": _s(order.get("market_id")) or None,
        "total_qty": total_qty,
        "merge_group_key": mkey or None,
        "merge_key_kind": mkind or None,
        "merge_hold": any(kw in shipping_memo for kw in ("따로", "별도", "분리", "개별")),
        "carrier_code": carrier_code,
        "carrier_name": carrier_name,
        "carrier_kind": carrier_kind,
        "raw": raw,
        "items": items,
    }


def return_claim_items(order: dict[str, Any]) -> list[dict[str, Any]]:
    """주문에서 반품 큐(fc_return_queue)에 넣을 품목만 뽑는다(반품 상태 또는 claim_code)."""
    out: list[dict[str, Any]] = []
    for it in order.get("items") or []:
        if not it.get("is_return_claim"):
            continue
        if it.get("claim_quantity", 0) <= 0 and not it.get("cafe24_item_status", "").startswith("R"):
            continue
        out.append(
            {
                "order_id": order["order_id"],
                "order_item_id": it["order_item_id"],
                "product_name": it.get("product_name", ""),
                "qty": max(1, int(it.get("claim_quantity") or 1)),
                "claim_code": it.get("claim_code") or it.get("cafe24_item_status") or "",
                "cafe24_item_status": it.get("cafe24_item_status", ""),
                "cafe24_variant_code": it.get("cafe24_variant_code", ""),
            }
        )
    return out


def filter_items_by_codes(items: Iterable[dict[str, Any]], codes: Iterable[str]) -> list[dict[str, Any]]:
    wanted = {str(c) for c in codes if c}
    return [i for i in items if not wanted or i.get("order_item_id") in wanted]
