"""운송장 정규화 · 거래처(합포장) 키 · 배송사 분류.

아날로 `app/tracking.py` 에서 픽스콘용으로 다듬었다.
- 운송장번호: 숫자 8~14자리.
- 합포장 키(merge_group_key): 정규화 휴대폰 + 정규화 주소(우편번호+도로명+상세).
  회원ID 단독 병합 금지(같은 사업자라도 지점·직배송 주소가 다름).
- 배송사 코드 분류(2026-12-21 실측):
    0004 로젠택배(실 택배)
    9999 당일 추가 주문 / 방문 수령 / 픽스콘(자체배송)
    9997 퀵배송
"""
from __future__ import annotations

import re
import unicodedata
from typing import Any

TRACKING_RE = re.compile(r"^[0-9]{8,14}$")

CARRIER_KIND_ROGEN = "ROGEN"
CARRIER_KIND_SAME_DAY = "SAME_DAY_ADD"
CARRIER_KIND_QUICK = "QUICK"
CARRIER_KIND_VISIT = "VISIT"
CARRIER_KIND_FIXCON = "FIXCON"
CARRIER_KIND_OTHER = "OTHER"

CARRIER_KIND_LABELS = {
    CARRIER_KIND_ROGEN: "로젠택배",
    CARRIER_KIND_SAME_DAY: "당일 추가 주문",
    CARRIER_KIND_QUICK: "퀵배송",
    CARRIER_KIND_VISIT: "방문 수령",
    CARRIER_KIND_FIXCON: "픽스콘(자체배송)",
    CARRIER_KIND_OTHER: "기타",
}

# 실 택배가 아닌(수동 출고 분리) 종류
MANUAL_CARRIER_KINDS = {CARRIER_KIND_QUICK, CARRIER_KIND_VISIT, CARRIER_KIND_FIXCON}
# 박스 흐름(로젠 엑셀·스캔)을 타는 종류
BOX_CARRIER_KINDS = {CARRIER_KIND_ROGEN, CARRIER_KIND_SAME_DAY, CARRIER_KIND_OTHER}

# wished_carrier_id → 코드(실측 2026-12-21)
WISHED_CARRIER_ID_TO_CODE = {"7": "0004", "9": "9999", "10": "9997", "11": "9999"}


def normalize_tracking(value: Any) -> str:
    if value is None:
        return ""
    return re.sub(r"[\s\-]", "", str(value))


def is_tracking_number(value: Any) -> bool:
    return bool(TRACKING_RE.match(normalize_tracking(value)))


def normalize_phone(value: Any) -> str:
    """휴대폰/안심번호 숫자만. 8자리 미만이면 빈 문자열(키로 쓰지 않는다)."""
    digits = re.sub(r"\D", "", str(value or ""))
    return digits if len(digits) >= 8 else ""


def normalize_address(value: Any) -> str:
    """비교용 주소: 소문자, 공백 제거, 괄호·특수문자 정리."""
    text = unicodedata.normalize("NFKC", str(value or "")).lower()
    text = re.sub(r"[()\[\]{}]", "", text)
    text = re.sub(r"[\s,]+", "", text)
    return text.strip()


def merge_group_key(phone: Any, address_norm: Any, *, name: Any = "") -> tuple[str, str]:
    """(merge_group_key, merge_key_kind). 휴대폰+정규화 주소 조합이 기본."""
    ph = normalize_phone(phone)
    addr = normalize_address(address_norm)
    if ph and addr:
        return f"{ph}|{addr}", "PHONE_ADDR"
    if ph:
        return "", ""
    if addr and name:
        return f"N:{str(name).strip()}|{addr}", "NAME_ADDR"
    return "", ""


def classify_carrier(code: Any, name: Any = "") -> str:
    """배송사 코드·이름 → carrier_kind."""
    c = str(code or "").strip()
    n = str(name or "").strip()
    if c == "0004" or ("로젠" in n):
        return CARRIER_KIND_ROGEN
    if c == "9997" or ("퀵" in n):
        return CARRIER_KIND_QUICK
    if "방문" in n or "수령" in n:
        return CARRIER_KIND_VISIT
    if "픽스콘" in n:
        return CARRIER_KIND_FIXCON
    if ("당일" in n and ("추가" in n or "주문" in n)) or "추가 주문" in n:
        return CARRIER_KIND_SAME_DAY
    if c == "9999":
        return CARRIER_KIND_OTHER
    if not c and not n:
        return CARRIER_KIND_ROGEN
    return CARRIER_KIND_OTHER


def carrier_kind_label(kind: Any) -> str:
    return CARRIER_KIND_LABELS.get(str(kind or ""), "기타")
