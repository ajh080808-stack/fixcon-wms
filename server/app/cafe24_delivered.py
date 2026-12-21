"""카페24 자동 배송완료 (N30 → N40) — 픽스콘 이식판.

analo-sync `025` 의 자동 배송완료 로직(2026-12-21 운영 검증)을 픽스콘 테이블(fc_order_items)에
맞게 옮겼다. 기본은 꺼짐(CAFE24_AUTO_DELIVERED_ENABLED=false), 켜도 DRY_RUN=true 가 기본이다.

안전 경계(아날로와 동일)
- 자사몰 일반 주문만. 네이버페이(NCHECKOUT)·오픈마켓(market_id/네이버페이 필드) 제외.
- 품목 상태가 배송중(N30)이고 클레임·취소·반품·교환 신호가 없어야 한다.
- 로젠택배(0004)·송장 1개·단일 배송번호, 배송 시작 후 21일 이내만.
- 배송조회(tracker.delivery → 실패 시 ilogen 공식 HTML)에서 배송완료가 확인된 건만,
  배송완료 시각 유예(기본 120분)가 지난 뒤 PUT /orders/{order_id}/shipments/{shipping_code}
  {"request":{"status":"shipped"}} 로 변경한다.
- 조회 실패·타임아웃은 건너뛰고 다음 주기 재시도. 재고·금액은 건드리지 않는다.
"""
from __future__ import annotations

import asyncio
import html as html_lib
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx

from .models import LogEntry
from .tracking import is_tracking_number, normalize_tracking

log = logging.getLogger("fixcon.cafe24_delivered")

KST = timezone(timedelta(hours=9), "Asia/Seoul")

CAFE24_IN_TRANSIT = "N30"
CAFE24_DELIVERED_STATUS = "shipped"
CAFE24_SELF_ORDER_PLACES = frozenset({"self", "cafe24", "mobile", "mobile_d", ""})

CLAIM_DATE_FIELDS = (
    "cancel_date", "cancel_request_date", "refund_date", "return_request_date",
    "return_collected_date", "return_confirmed_date", "exchange_date", "exchange_request_date",
)
MARKET_ITEM_FIELDS = (
    "naver_pay_order_id", "naver_pay_claim_status", "market_item_no",
    "open_market_status", "market_cancel_request", "claim_code",
)
MARKET_PLACE_NAME_HINTS = ("네이버페이", "스마트스토어", "쿠팡", "옥션", "G마켓", "11번가", "인터파크")

TRACKER_BASE = "https://apis.tracker.delivery"
CARRIER_ID = "kr.logen"
ILOGEN_TRACE_URL = "https://www.ilogen.com/web/personal/trace/{tracking_no}"


def _s(v: Any) -> str:
    return str(v or "").strip()


def _parse_dt(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=KST)
    return dt


@dataclass(slots=True)
class DeliveryVerdict:
    delivered: bool | None
    delivered_at: datetime | None = None


@dataclass(slots=True)
class Candidate:
    order_id: str
    shipping_code: str
    tracking_no: str
    item_codes: tuple[str, ...]
    shipped_at: datetime


def tracker_verdict(body: Any) -> DeliveryVerdict:
    """tracker.delivery v1 응답(JSON) → DeliveryVerdict. 판정 불가면 delivered=None."""
    if not isinstance(body, dict):
        return DeliveryVerdict(None)
    state = body.get("state")
    if isinstance(state, dict) and state:
        sid = _s(state.get("id")).lower()
        text = _s(state.get("text"))
        if sid == "delivered" or text == "배송완료":
            return DeliveryVerdict(True, _tracker_delivered_at(body))
        if sid or text:
            return DeliveryVerdict(False)
    progresses = body.get("progresses")
    if isinstance(progresses, list) and progresses:
        last = progresses[-1] if isinstance(progresses[-1], dict) else {}
        status = last.get("status") if isinstance(last.get("status"), dict) else {}
        sid = _s(status.get("id")).lower()
        text = _s(status.get("text"))
        if sid == "delivered" or text == "배송완료":
            return DeliveryVerdict(True, _parse_dt(last.get("time")))
        if sid or text:
            return DeliveryVerdict(False)
    return DeliveryVerdict(None)


def _tracker_delivered_at(body: dict[str, Any]) -> datetime | None:
    progresses = body.get("progresses")
    if isinstance(progresses, list):
        for row in reversed(progresses):
            if not isinstance(row, dict):
                continue
            status = row.get("status") if isinstance(row.get("status"), dict) else {}
            if _s(status.get("id")).lower() == "delivered" or _s(status.get("text")) == "배송완료":
                dt = _parse_dt(row.get("time"))
                if dt is not None:
                    return dt
    to = body.get("to")
    if isinstance(to, dict):
        return _parse_dt(to.get("time"))
    return None


_ILOGEN_DELIVERED_AT_RE = re.compile(
    r"최종처리\s*시간\s+(\d{4})\.(\d{1,2})\.(\d{1,2})\s+(\d{1,2}):(\d{2})\s*배송완료"
)
_ILOGEN_FINAL_RE = re.compile(r"최종처리\s*시간\s+([^|]{0,60})")


def parse_ilogen_verdict(text: str) -> DeliveryVerdict:
    if not text:
        return DeliveryVerdict(None)
    if "배송자료를 조회할 수 없습니다" in text:
        return DeliveryVerdict(False)
    plain = re.sub(r"<script.*?</script>", " ", text, flags=re.S | re.I)
    plain = re.sub(r"<style.*?</style>", " ", plain, flags=re.S | re.I)
    plain = html_lib.unescape(re.sub(r"<[^>]+>", " ", plain))
    plain = re.sub(r"\s+", " ", plain)
    match = _ILOGEN_DELIVERED_AT_RE.search(plain)
    if match:
        tail = plain[match.end(): match.end() + 20]
        if any(word in tail for word in ("반송", "반품", "취소")):
            return DeliveryVerdict(False)
        year, month, day, hour, minute = (int(g) for g in match.groups())
        try:
            delivered_at = datetime(year, month, day, hour, minute, tzinfo=KST)
        except ValueError:
            delivered_at = None
        return DeliveryVerdict(True, delivered_at)
    if _ILOGEN_FINAL_RE.search(plain):
        return DeliveryVerdict(False)
    return DeliveryVerdict(None)


class LogenDeliveryChecker:
    def __init__(self, http: httpx.AsyncClient, *, tracker_base: str = TRACKER_BASE,
                 carrier: str = CARRIER_ID, ilogen_url: str = ILOGEN_TRACE_URL, timeout: float = 10.0) -> None:
        self.http = http
        self.tracker_base = tracker_base.rstrip("/")
        self.carrier = carrier
        self.ilogen_url = ilogen_url
        self.timeout = timeout

    async def check(self, tracking_no: str) -> DeliveryVerdict:
        tracking = normalize_tracking(tracking_no)
        if not is_tracking_number(tracking):
            return DeliveryVerdict(False)
        verdict = await self._tracker(tracking)
        if verdict.delivered is None:
            verdict = await self._ilogen(tracking)
        return verdict

    async def _tracker(self, tracking_no: str) -> DeliveryVerdict:
        url = f"{self.tracker_base}/carriers/{self.carrier}/tracks/{tracking_no}"
        try:
            resp = await self.http.get(url, timeout=self.timeout)
        except httpx.HTTPError as exc:
            log.warning("tracker.delivery 조회 실패 %s: %s", tracking_no, exc)
            return DeliveryVerdict(None)
        if resp.status_code == 404:
            return DeliveryVerdict(False)
        if resp.status_code != 200:
            return DeliveryVerdict(None)
        try:
            return tracker_verdict(resp.json())
        except Exception:
            return DeliveryVerdict(None)

    async def _ilogen(self, tracking_no: str) -> DeliveryVerdict:
        url = self.ilogen_url.format(tracking_no=tracking_no)
        try:
            resp = await self.http.get(url, timeout=self.timeout, headers={"User-Agent": "Mozilla/5.0 (fixcon-sync)"})
        except httpx.HTTPError as exc:
            log.warning("로젠 배송조회 실패 %s: %s", tracking_no, exc)
            return DeliveryVerdict(None)
        if resp.status_code != 200:
            return DeliveryVerdict(None)
        return parse_ilogen_verdict(resp.text)


def evaluate_order(order: dict[str, Any], *, now: datetime, max_age_days: int, logen_code: str = "0004") -> tuple[Candidate | None, str]:
    """카페24 주문(embed items,receivers) → Candidate 또는 (None, 제외 사유)."""
    if not isinstance(order, dict):
        return None, "not_dict"
    order_id = _s(order.get("order_id"))
    if not order_id:
        return None, "no_order_id"
    place = _s(order.get("order_place_id")).lower()
    place_name = _s(order.get("order_place_name"))
    if place and place not in CAFE24_SELF_ORDER_PLACES:
        return None, f"external_place:{place}"
    if any(h in place_name for h in MARKET_PLACE_NAME_HINTS):
        return None, "external_place_name"
    if _s(order.get("naverpay_payment_information")) not in ("", "N"):
        return None, "naverpay"
    items = order.get("items") or []
    if not isinstance(items, list) or not items:
        return None, "no_items"
    shipping_codes: set[str] = set()
    tracking_nos: set[str] = set()
    item_codes: list[str] = []
    shipped_dates: list[datetime] = []
    for it in items:
        if not isinstance(it, dict):
            continue
        st = _s(it.get("order_status") or it.get("order_item_status")).upper()
        if st != CAFE24_IN_TRANSIT:
            return None, f"status:{st}"
        for f in MARKET_ITEM_FIELDS:
            if _s(it.get(f)):
                return None, f"market_field:{f}"
        if it.get("claim_quantity") not in (0, "0", None, ""):
            return None, "claim_quantity"
        for f in CLAIM_DATE_FIELDS:
            if it.get(f):
                return None, f"claim_date:{f}"
        sc = _s(it.get("shipping_company_code"))
        if sc and sc != logen_code:
            return None, "not_logen"
        shipping_code = _s(it.get("shipping_code"))
        tracking = normalize_tracking(it.get("tracking_no"))
        if not shipping_code:
            return None, "no_shipping_code"
        if not is_tracking_number(tracking):
            return None, "no_tracking"
        shipping_codes.add(shipping_code)
        tracking_nos.add(tracking)
        code = _s(it.get("order_item_code"))
        if code:
            item_codes.append(code)
        shipped = _parse_dt(it.get("shipped_date"))
        if shipped is not None:
            shipped_dates.append(shipped)
    if len(shipping_codes) != 1:
        return None, f"multi_shipping_code:{len(shipping_codes)}"
    if len(tracking_nos) != 1:
        return None, f"multi_tracking:{len(tracking_nos)}"
    shipped_at = min(shipped_dates) if shipped_dates else _parse_dt(order.get("order_date"))
    if shipped_at is None:
        return None, "no_date"
    if max_age_days > 0 and now - shipped_at > timedelta(days=max_age_days):
        return None, "too_old"
    return Candidate(order_id, next(iter(shipping_codes)), next(iter(tracking_nos)),
                     tuple(item_codes), shipped_at), ""


class Cafe24AutoDelivered:
    def __init__(self, client, repo, settings, *, http: httpx.AsyncClient | None = None, alerter=None,
                 checker: LogenDeliveryChecker | None = None) -> None:
        self.client = client
        self.repo = repo
        self.settings = settings
        self.http = http
        self.alerter = alerter
        self._checker = checker
        self._lock = asyncio.Lock()
        self._stopping = False
        self.last_run: datetime | None = None
        self.last_summary: dict[str, Any] = {}

    @property
    def enabled(self) -> bool:
        return bool(getattr(self.settings, "cafe24_auto_delivered_enabled", False))

    @property
    def dry_run(self) -> bool:
        return bool(getattr(self.settings, "cafe24_auto_delivered_dry_run", True))

    async def stop(self) -> None:
        self._stopping = True

    async def run(self) -> None:
        interval = max(300, int(getattr(self.settings, "cafe24_auto_delivered_interval_sec", 1800)))
        await asyncio.sleep(30)
        while not self._stopping:
            try:
                await self.scan_once()
            except Exception as exc:
                log.exception("cafe24 auto delivered failed")
                if self.alerter is not None:
                    await self.alerter.send(f"[픽스콘] 자동 배송완료 실패: {exc}", key="auto-delivered-fail")
            for _ in range(interval):
                if self._stopping:
                    return
                await asyncio.sleep(1)

    def _checker_instance(self) -> LogenDeliveryChecker:
        if self._checker is None:
            self._checker = LogenDeliveryChecker(self.http)
        return self._checker

    async def scan_once(self, *, now: datetime | None = None) -> dict[str, Any]:
        if self._lock.locked():
            return {"skipped": "busy"}
        async with self._lock:
            return await self._scan_locked(now=now)

    async def _scan_locked(self, *, now: datetime | None = None) -> dict[str, Any]:
        now = now or datetime.now(timezone.utc)
        max_age = int(getattr(self.settings, "cafe24_auto_delivered_max_age_days", 21))
        grace_min = int(getattr(self.settings, "cafe24_auto_delivered_grace_min", 120))
        logen_code = getattr(self.settings, "cafe24_auto_delivered_logen_code", "0004")
        store_id = getattr(self.settings.cafe24, "store_id", "FIXCON_CAFE24")
        summary: dict[str, Any] = {
            "orders": 0, "candidates": 0, "skipped": 0, "delivered": 0, "not_delivered": 0,
            "lookup_unknown": 0, "grace_wait": 0, "dry_run_updates": 0, "updated": 0, "failed": 0,
            "skip_reasons": {},
        }

        order_ids = await self.repo.list_order_ids_by_item_status([CAFE24_IN_TRANSIT], limit=100)
        summary["orders"] = len(order_ids)
        checker = self._checker_instance()
        for oid in order_ids:
            try:
                payload = await self.client.get_order(oid)
            except Exception as exc:
                log.warning("자동 배송완료 주문 조회 실패 %s: %s", oid, exc)
                summary["skipped"] += 1
                continue
            order = payload.get("order") if isinstance(payload.get("order"), dict) else payload
            cand, reason = evaluate_order(order, now=now, max_age_days=max_age, logen_code=logen_code)
            if cand is None:
                summary["skipped"] += 1
                summary["skip_reasons"][reason] = summary["skip_reasons"].get(reason, 0) + 1
                continue
            summary["candidates"] += 1
            try:
                verdict = await checker.check(cand.tracking_no)
            except Exception as exc:
                log.warning("배송조회 예외 %s: %s", cand.tracking_no, exc)
                verdict = DeliveryVerdict(None)
            if verdict.delivered is None:
                summary["lookup_unknown"] += 1
                continue
            if not verdict.delivered:
                summary["not_delivered"] += 1
                continue
            summary["delivered"] += 1
            if grace_min > 0 and verdict.delivered_at is not None and now - verdict.delivered_at < timedelta(minutes=grace_min):
                summary["grace_wait"] += 1
                continue
            if self.dry_run:
                summary["dry_run_updates"] += 1
                await self._log(cand, store_id=store_id, status="DRY_RUN",
                                message=f"DRY_RUN: 배송완료 확인 → 카페24 배송완료 처리 예정(배송번호 {cand.shipping_code}, 송장 {cand.tracking_no})")
                continue
            # PUT 직전 재확인
            try:
                fresh_payload = await self.client.get_order(cand.order_id)
                fresh = fresh_payload.get("order") if isinstance(fresh_payload.get("order"), dict) else fresh_payload
                again, why = evaluate_order(fresh, now=now, max_age_days=max_age, logen_code=logen_code)
            except Exception as exc:
                log.warning("재확인 실패 %s: %s", cand.order_id, exc)
                again, why = None, "recheck_error"
            if again is None or again.tracking_no != cand.tracking_no or again.shipping_code != cand.shipping_code:
                summary["skipped"] += 1
                continue
            try:
                status_code, body = await self.client.update_order_shipment_status(
                    cand.order_id, cand.shipping_code, status=CAFE24_DELIVERED_STATUS
                )
            except Exception as exc:
                summary["failed"] += 1
                await self._log(cand, store_id=store_id, status="FAILED", message=f"배송완료 처리 예외: {exc}")
                continue
            if 200 <= status_code < 300:
                summary["updated"] += 1
                await self.repo.update_items_cafe24_status(cand.order_id, "N40")
                await self._log(cand, store_id=store_id, status="OK",
                                message=f"카페24 배송완료 처리(N30→N40, 배송번호 {cand.shipping_code}, 송장 {cand.tracking_no})")
            else:
                summary["failed"] += 1
                await self._log(cand, store_id=store_id, status="FAILED", message=f"카페24 응답 HTTP {status_code}: {str(body)[:300]}")

        self.last_run = now
        self.last_summary = summary
        await self.repo.log(
            LogEntry(direction="SYSTEM", action="CAFE24_AUTO_DELIVERED_SCAN", status="OK",
                     platform="CAFE24", store_id=store_id, message=str(summary)[:1000])
        )
        return summary

    async def _log(self, cand: Candidate, *, store_id: str, status: str, message: str) -> None:
        await self.repo.log(
            LogEntry(direction="OUTBOUND_DELIVERED", action="CAFE24_AUTO_DELIVERED", status=status,
                     platform="CAFE24", store_id=store_id, order_id=cand.order_id,
                     message=message[:800])
        )
