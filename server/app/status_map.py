"""카페24 주문 상태 분류 · 발송처리 거절(refusal_code) 분류.

analo-sync `app/status_map.py` · `app/dispatch.py` 에서 카페24 부분만 옮겼다.
상태 코드는 지어내지 않는다 — 공식 코드표와 실측(2026-12-19 · 2026-12-21) 기준.

  N00 입금전 · N10 상품준비중 · N20 배송준비중 · N21 배송대기 · N22 배송보류
  N30 배송중 · N40 배송완료 · N50 구매확정
  C00 취소신청 · C10 취소접수 · C34/C36 취소처리중 · C40 취소완료 · C47/C48/C49 입금전취소
  R00 반품신청 · R10/R12/R30/R34/R36 반품진행 · R40 반품완료
  E00 교환신청 · E10/E12/E20/E30/E32/E34/E36 교환진행 · E40 교환완료
"""
from __future__ import annotations

from typing import Any, Iterable

# ---------------------------------------------------------------- 거절(refusal) 코드
REFUSAL_CANCELED = "canceled"
REFUSAL_RETURNED = "returned"
REFUSAL_PARTIAL_CANCELED = "partial_canceled"
REFUSAL_PAYMENT_WAITING = "payment_waiting"
REFUSAL_NOT_CONFIRMED = "not_confirmed"
REFUSAL_EXCHANGE = "exchange"
REFUSAL_CLAIM = "claim"
REFUSAL_ERROR = "error"
REFUSAL_CODES = (
    REFUSAL_CANCELED,
    REFUSAL_RETURNED,
    REFUSAL_PARTIAL_CANCELED,
    REFUSAL_PAYMENT_WAITING,
    REFUSAL_NOT_CONFIRMED,
    REFUSAL_EXCHANGE,
    REFUSAL_CLAIM,
    REFUSAL_ERROR,
)

# ---------------------------------------------------------------- 상태 집합
CAFE24_CANCEL_DONE_PREFIX = "C4"
CAFE24_RETURN_DONE_PREFIX = "R4"
CAFE24_PRE_SHIP = {"N0", "N1", "N2", "N00", "N10", "N20", "N21", "N22"}
CAFE24_RESERVE = frozenset({"N0", "N1", "N2", "N00", "N10", "N20", "N21", "N22"})
CAFE24_RELEASE = frozenset({"N3", "N4", "N30", "N40", "N50", "C1", "C2", "R1", "R2", "R3", "R4", "E1", "E2"})
CAFE24_RELEASE_PREFIXES = ("C", "R", "E")
CAFE24_PAYMENT_WAITING = frozenset({"N0", "N00"})
# 주문 결제 여부(order.paid): T 입금완료 / F 미입금 / M 부분입금. M 도 미수금이 남아 출고를 막는다.
CAFE24_UNPAID_PAID = frozenset({"F", "M"})
CAFE24_SHIPPED_STATUSES = frozenset({"N30", "N40", "N50"})
CAFE24_RETURN_DONE = frozenset({"R40"})
CAFE24_RETURN_ACTIVE_PREFIX = "R"
CAFE24_CANCEL_PREFIX = "C"
CAFE24_EXCHANGE_PREFIX = "E"


def status_code(status: str) -> str:
    return str(status or "").strip().upper()


def is_cancel_done(status: str) -> bool:
    s = status_code(status)
    return s.startswith(CAFE24_CANCEL_DONE_PREFIX) or s in {"CANCELED", "CANCELED_BY_NOPAYMENT"}


def is_return_done(status: str) -> bool:
    s = status_code(status)
    return s.startswith(CAFE24_RETURN_DONE_PREFIX) or s == "RETURNED"


def is_return_related(status: str, claim_code: Any = None) -> bool:
    """반품 클레임(진행 중이든 완료든)인가 — 반품 큐 적재 대상 판정."""
    s = status_code(status)
    if s.startswith(CAFE24_RETURN_ACTIVE_PREFIX):
        return True
    claim = str(claim_code or "").strip().upper()
    return claim.startswith("R") or "RETURN" in claim


def is_payment_waiting(status: str, *, paid: str = "") -> bool:
    s = status_code(status)
    p = str(paid or "").strip().upper()
    if s[:1] in ("C", "R", "E"):
        return False
    if s in CAFE24_PAYMENT_WAITING:
        return True
    return p in CAFE24_UNPAID_PAID and (not s or s in CAFE24_PRE_SHIP)


def resolve_intent(status: str, *, ordered_qty: int, canceled_qty: int = 0, shipped_qty: int = 0) -> tuple[str, int]:
    """카페24 품목 상태 → ('RESERVE'|'RELEASE'|'NOOP', 남은 필요 수량)."""
    s = status_code(status)
    qty = max(0, int(ordered_qty or 0))
    if s in CAFE24_RELEASE or (s and s[:1] in CAFE24_RELEASE_PREFIXES):
        return "RELEASE", 0
    if s in CAFE24_RESERVE:
        target = max(0, qty - max(0, int(canceled_qty or 0)) - max(0, int(shipped_qty or 0)))
        return "RESERVE", target
    return "NOOP", 0


def cafe24_fail_kind(status: str, *, paid: str = "") -> str:
    """카페24 품목 상태(+주문 paid) → 발송처리가 안 되는 종류(refusal_code). '' 이면 거절 사유 없음."""
    s = status_code(status)
    p = str(paid or "").strip().upper()
    if s.startswith("C"):
        return REFUSAL_CANCELED if s.startswith(CAFE24_CANCEL_DONE_PREFIX) else REFUSAL_CLAIM
    if s.startswith("R"):
        return REFUSAL_RETURNED if s.startswith(CAFE24_RETURN_DONE_PREFIX) else REFUSAL_CLAIM
    if s.startswith("E"):
        return REFUSAL_EXCHANGE
    if s in {"N0", "N00"}:
        return REFUSAL_PAYMENT_WAITING
    if p in CAFE24_UNPAID_PAID and (not s or s in CAFE24_PRE_SHIP):
        return REFUSAL_PAYMENT_WAITING
    if s in {"N1", "N2", "N10", "N20", "N21", "N22", "N30", "N40", "N50"} or not s:
        return ""
    return REFUSAL_ERROR


def cafe24_fail_reason(status: str, *, paid: str = "") -> str:
    kind = cafe24_fail_kind(status, paid=paid)
    s = status_code(status)
    if kind == REFUSAL_CANCELED:
        return "취소된 주문입니다"
    if kind == REFUSAL_RETURNED:
        return "반품이 완료된 주문입니다"
    if kind == REFUSAL_PAYMENT_WAITING:
        return "아직 입금 전(무통장입금 대기)이라 발송처리할 수 없습니다"
    if kind == REFUSAL_EXCHANGE:
        return "교환 진행 중인 주문입니다"
    if kind == REFUSAL_CLAIM:
        return f"클레임이 진행 중인 주문입니다(상태 {s or '진행 중'})"
    return ""


def aggregate_refusal(kinds: Iterable[str], *, total: int | None = None) -> str:
    """여러 품목(합포장)의 거절 종류 → 대표 refusal_code 1개."""
    codes = [str(k or "").strip() for k in kinds if str(k or "").strip()]
    if not codes:
        return ""
    unique = set(codes)
    all_failed = total is None or len(codes) >= max(1, int(total))
    terminal = {REFUSAL_CANCELED, REFUSAL_RETURNED}
    if all_failed and unique <= terminal:
        return REFUSAL_CANCELED if REFUSAL_CANCELED in unique else REFUSAL_RETURNED
    if unique & terminal:
        return REFUSAL_PARTIAL_CANCELED
    for code in (REFUSAL_PAYMENT_WAITING, REFUSAL_NOT_CONFIRMED, REFUSAL_EXCHANGE, REFUSAL_CLAIM):
        if code in unique:
            return code
    return REFUSAL_ERROR


def cafe24_group_fail_kinds(
    payload: dict[str, Any] | None, order_id: str, wanted_codes: Iterable[str]
) -> tuple[int, list[str], str]:
    """카페24 주문 상세 → 우리 품목만 골라 (품목 수, refusal 종류들, 첫 사유)."""
    if not isinstance(payload, dict):
        return 0, [], ""
    order = payload.get("order") if isinstance(payload.get("order"), dict) else payload
    got_id = str(order.get("order_id") or payload.get("order_id") or "")
    if got_id and str(order_id) and got_id != str(order_id):
        return 0, [], ""
    items = order.get("items") or payload.get("items") or []
    if not isinstance(items, list):
        return 0, [], ""
    wanted = {str(c) for c in (wanted_codes or []) if c}
    matched = [
        it for it in items
        if isinstance(it, dict) and (not wanted or str(it.get("order_item_code") or "") in wanted)
    ]
    if not matched:
        return 0, [], ""
    paid = str(order.get("paid") or "").strip().upper()
    kinds: list[str] = []
    first = ""
    for it in matched:
        st = str(
            it.get("order_status") or it.get("order_item_status") or it.get("status") or ""
        ).strip().upper()
        kind = cafe24_fail_kind(st, paid=paid)
        if not kind:
            continue
        kinds.append(kind)
        if not first:
            first = f"{order_id}: {cafe24_fail_reason(st, paid=paid) or kind}"
    return len(matched), kinds, first


# 색상 등급(프론트 표시용): 빨강=폐기·빼기, 주황=부분취소, 파랑=보류
TERMINAL_REFUSALS = {REFUSAL_CANCELED, REFUSAL_RETURNED, REFUSAL_PARTIAL_CANCELED}
HOLD_REFUSALS = {REFUSAL_PAYMENT_WAITING, REFUSAL_NOT_CONFIRMED, REFUSAL_EXCHANGE, REFUSAL_CLAIM}
