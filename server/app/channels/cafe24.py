"""카페24 Admin API 어댑터 (픽스콘 본점 전용).

analo-sync `app/channels/cafe24.py`(2026-12-17 운영 검증본)를 기반으로 픽스콘용으로 분리했다.
- OAuth2 Authorization Code → POST /api/v2/oauth/token (Basic client_id:client_secret)
  access_token 2시간, refresh_token 14일, refresh 1회용(rotation) → 응답 즉시 DB 저장.
- 읽기 전용 메서드만 1단계에서 사용한다(카테고리·상품·품목·재고 상세·주문 조회).
  쓰기(PUT 재고, POST 송장 등) 메서드는 다음 단계에서 추가한다.
"""
from __future__ import annotations

import asyncio
import base64
import logging
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from ..config import Cafe24Settings
from ..models import Platform, TokenRecord

log = logging.getLogger("fixcon.cafe24")

ORDER_WEBHOOK_EVENTS = {
    90023: "주문접수",
    90025: "입금상태",
    90026: "취소",
    90072: "취소(주문)",
    90027: "반품",
    90074: "반품(주문)",
    90028: "교환",
}
READ_ONLY_WEBHOOK_EVENTS = {90075: "재고변경", 90002: "상품수정"}

# OAuth 로 요청하는 권한. 개발자센터 앱 설정에 같은 권한이 등록돼 있어야 승인된다.
# 2026-12-21 픽스콘 새 앱: 주문 읽기+쓰기, 상품 읽기+쓰기, 상품분류 읽기, 배송 읽기+쓰기.
# (analo 기존 앱에서는 mall.read_shipping 이 authorize 에서 invalid_scope 로 거절됐지만,
#  픽스콘 새 앱은 2026-12-21 동의 화면에 "배송: 읽기+쓰기권한"이 정상 표시되고 승인됐다.)
CAFE24_SCOPES = (
    "mall.read_order",
    "mall.write_order",
    "mall.read_product",
    "mall.write_product",
    "mall.read_category",
    "mall.read_shipping",
    "mall.write_shipping",
)


class Cafe24AuthError(RuntimeError):
    pass


class Cafe24ApiError(RuntimeError):
    def __init__(self, status: int, body: Any) -> None:
        self.status = status
        self.body = body
        self.permanent = status in {400, 401, 403, 404, 405, 409, 422}
        super().__init__(f"카페24 API 오류 HTTP {status}: {error_summary(body)}")


def _safe_json(resp: httpx.Response) -> Any:
    try:
        return resp.json()
    except Exception:
        return resp.text


def error_summary(body: Any) -> str:
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            parts = [str(err.get(k)) for k in ("code", "message") if err.get(k)]
            if parts:
                return " ".join(parts)
        return str(body.get("message") or body.get("error_description") or body)[:400]
    return str(body)[:400]


def _parse_dt(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone(timedelta(hours=9)))
    return dt


def _resource_list(body: Any, *keys: str) -> list[dict[str, Any]]:
    """카페24 목록 응답에서 리스트를 꺼낸다({categories:[...]} 등 키 이름이 엔드포인트마다 다르다)."""
    if isinstance(body, list):
        return [x for x in body if isinstance(x, dict)]
    if isinstance(body, dict):
        for key in keys + ("resource",):
            value = body.get(key)
            if isinstance(value, list):
                return [x for x in value if isinstance(x, dict)]
    return []


class Cafe24Auth:
    """access_token 2시간 / refresh_token 14일. 만료 10분 전에 미리 갱신하고 즉시 저장한다."""

    def __init__(self, settings: Cafe24Settings, http: httpx.AsyncClient, repo=None) -> None:
        self.settings = settings
        self.http = http
        self.repo = repo
        self._record: TokenRecord | None = None
        self._lock = asyncio.Lock()

    def authorize_url(self, state: str) -> str:
        # 카페24 authorize 는 scope 구분자를 %20 으로 기대한다(analo 2026-12-17 확인).
        query = urlencode(
            {
                "response_type": "code",
                "client_id": self.settings.client_id,
                "state": state,
                "redirect_uri": self.settings.redirect_uri,
                "scope": " ".join(CAFE24_SCOPES),
            },
            quote_via=quote,
        )
        return f"{self.settings.base_url}/oauth/authorize?{query}"

    def _basic(self) -> str:
        raw = f"{self.settings.client_id}:{self.settings.client_secret}".encode()
        return "Basic " + base64.b64encode(raw).decode()

    async def _post_token(self, data: dict[str, str]) -> TokenRecord:
        resp = await self.http.post(
            f"{self.settings.base_url}/oauth/token",
            data=data,
            headers={
                "Authorization": self._basic(),
                "Content-Type": "application/x-www-form-urlencoded",
            },
        )
        body: Any = _safe_json(resp)
        if resp.status_code >= 400 or not isinstance(body, dict) or not body.get("access_token"):
            raise Cafe24AuthError(
                f"카페24 토큰 요청 실패 HTTP {resp.status_code}: {error_summary(body)}"
            )
        record = TokenRecord(
            store_id=self.settings.store_id,
            platform=Platform.CAFE24,
            access_token=str(body["access_token"]),
            refresh_token=body.get("refresh_token"),
            token_type=str(body.get("token_type") or "Bearer"),
            scopes=tuple(body.get("scopes") or ()),
            expires_at=_parse_dt(body.get("expires_at")),
            refresh_expires_at=_parse_dt(body.get("refresh_token_expires_at")),
            issued_at=_parse_dt(body.get("issued_at")) or datetime.now(timezone.utc),
        )
        self._record = record
        if self.repo is not None:
            await self.repo.save_token(record)
        return record

    async def exchange_code(self, code: str, redirect_uri: str | None = None) -> TokenRecord:
        return await self._post_token(
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": redirect_uri or self.settings.redirect_uri,
            }
        )

    async def load(self) -> TokenRecord | None:
        if self._record is None and self.repo is not None:
            self._record = await self.repo.load_token(self.settings.store_id)
        return self._record

    async def access_token(self, *, force: bool = False) -> str:
        async with self._lock:
            record = None if force else await self.load()
            if record and record.access_token and record.expires_at:
                if record.expires_at - timedelta(minutes=10) > datetime.now(timezone.utc):
                    return record.access_token
            return await self._refresh_locked()

    async def _refresh_locked(self) -> str:
        record = await self.load()
        if not record or not record.refresh_token:
            raise Cafe24AuthError(
                "카페24 refresh_token 이 없습니다. /cafe24/oauth/start 로 최초 인증을 먼저 하세요."
            )
        try:
            new = await self._post_token(
                {"grant_type": "refresh_token", "refresh_token": record.refresh_token}
            )
        except Cafe24AuthError as exc:
            if self.repo is not None and record is not None:
                record.last_error = str(exc)
                await self.repo.save_token(record)
            raise
        return new.access_token

    async def refresh_now(self) -> TokenRecord:
        async with self._lock:
            await self._refresh_locked()
            assert self._record is not None
            return self._record


class Cafe24Client:
    platform = Platform.CAFE24.value

    def __init__(self, settings: Cafe24Settings, http: httpx.AsyncClient, auth: Cafe24Auth) -> None:
        self.settings = settings
        self.http = http
        self.auth = auth
        self._throttle_lock = asyncio.Lock()
        self._next_at = 0.0

    async def _throttle(self) -> None:
        """전역 페이서: 초당 max_rps 를 넘지 않게 호출 간격을 벌린다.

        카페24 Admin API 는 Leaky Bucket(용량 40, 초당 2회 감소)이라 초당 2회 이하가 안전하다.
        """
        interval = 1.0 / max(0.1, float(self.settings.max_rps or 2.0))
        async with self._throttle_lock:
            now = time.monotonic()
            wait = self._next_at - now
            if wait > 0:
                await asyncio.sleep(wait)
                now = time.monotonic()
            self._next_at = max(now, self._next_at) + interval

    async def _request(self, method: str, path: str, **kwargs) -> httpx.Response:
        await self._throttle()
        token = await self.auth.access_token()
        headers = dict(kwargs.pop("headers", {}) or {})
        headers["Authorization"] = f"Bearer {token}"
        if self.settings.api_version:
            headers["X-Cafe24-Api-Version"] = self.settings.api_version
        url = f"{self.settings.base_url}/admin{path}"
        resp = await self.http.request(method, url, headers=headers, **kwargs)
        if resp.status_code == 401:
            token = await self.auth.access_token(force=True)
            headers["Authorization"] = f"Bearer {token}"
            resp = await self.http.request(method, url, headers=headers, **kwargs)
        # 호출제한: Admin API 는 mall_id×API 단위 Leaky Bucket(용량 40, 초당 2회 감소) +
        # 10분당 3,000회/600초 총량 쿼터. 429 는 X-Cafe24-Call-Remain 헤더를 우선한다.
        tries = 0
        while resp.status_code == 429 and tries < 6:
            tries += 1
            delay = 5.0 * tries
            remain = resp.headers.get("X-Cafe24-Call-Remain")
            if remain:
                try:
                    delay = min(90.0, max(1.0, float(remain) + 1.0))
                except ValueError:
                    pass
            ra = resp.headers.get("Retry-After")
            if ra:
                try:
                    delay = min(60.0, max(1.0, float(ra)))
                except ValueError:
                    pass
            log.warning("카페24 429 rate limit: %s %s (재시도 %s, %.1fs)", method, path, tries, delay)
            await asyncio.sleep(delay)
            resp = await self.http.request(method, url, headers=headers, **kwargs)
        return resp

    # ------------------------------------------------------------ 조회
    async def get_order(self, order_id: str) -> dict[str, Any]:
        resp = await self._request(
            "GET", f"/orders/{order_id}", params={"embed": "items,receivers"}
        )
        body = _safe_json(resp)
        if resp.status_code >= 400:
            raise Cafe24ApiError(resp.status_code, body)
        if isinstance(body, dict):
            order = body.get("order")
            if isinstance(order, dict):
                return order
            return body
        return {}

    async def get_order_shipments(self, order_id: str) -> list[dict[str, Any]]:
        """GET /admin/orders/{order_id}/shipments — 주문에 등록된 배송(송장) 목록."""
        from ..parsers import normalize_cafe24_shipments

        resp = await self._request("GET", f"/orders/{order_id}/shipments")
        body = _safe_json(resp)
        if resp.status_code >= 400:
            raise Cafe24ApiError(resp.status_code, body)
        return normalize_cafe24_shipments(body)

    # ------------------------------------------------------------ 쓰기(발송처리)
    def build_shipment_payload(
        self,
        order_id: str,
        tracking_no: str,
        order_item_codes: list[str],
        *,
        shipping_company_code: str = "0004",
        status: str = "shipping",
    ) -> dict[str, Any]:
        """POST /admin/orders/{order_id}/shipments 바디(2026-12-17 아날로 운영 검증 형식)."""
        request: dict[str, Any] = {
            "tracking_no": tracking_no,
            "shipping_company_code": shipping_company_code,
            "status": status,
        }
        codes = [str(c).strip() for c in order_item_codes if str(c or "").strip()]
        if codes:
            request["order_item_code"] = codes
        return {"shop_no": int(self.settings.shop_no or 1), "request": request}

    async def create_order_shipment(
        self, order_id: str, payload: dict[str, Any]
    ) -> tuple[int, Any]:
        """주문 배송 정보 등록(송장 등록 = 발송처리). 성공은 200/201."""
        resp = await self._request("POST", f"/orders/{order_id}/shipments", json=payload)
        return resp.status_code, _safe_json(resp)

    async def create_shipments_batch(self, payload: dict[str, Any]) -> tuple[int, Any]:
        """POST /admin/shipments 다중 발송처리(≤100건). 실패 시 호출 쪽이 건별로 fallback 한다."""
        resp = await self._request("POST", "/shipments", json=payload)
        return resp.status_code, _safe_json(resp)

    async def update_order_shipment_status(
        self,
        order_id: str,
        shipping_code: str,
        *,
        status: str = "shipped",
        shop_no: int | None = None,
    ) -> tuple[int, Any]:
        """PUT /admin/orders/{order_id}/shipments/{shipping_code} — 배송 상태 변경(자동 배송완료)."""
        payload = {
            "shop_no": int(shop_no if shop_no is not None else (self.settings.shop_no or 1)),
            "request": {"status": status},
        }
        resp = await self._request(
            "PUT",
            f"/orders/{order_id}/shipments/{quote(str(shipping_code), safe='')}",
            json=payload,
        )
        return resp.status_code, _safe_json(resp)

    # ------------------------------------------------------------ 재고 반영(실제 PUT)
    async def get_variant_inventory(self, product_no: str, variant_code: str) -> int | None:
        inv = await self.get_variant_inventory_detail(product_no, variant_code)
        if inv is not None and inv.get("quantity") is not None:
            try:
                return int(inv["quantity"])
            except (TypeError, ValueError):
                return None
        return None

    def build_inventory_payload(self, target_qty: int, current: dict[str, Any] | None = None) -> dict[str, Any]:
        """품목 재고 수정 바디. 현재 재고 상세 값을 그대로 되돌려 보내 설정 초기화를 막는다."""
        request: dict[str, Any] = {}
        if current:
            for key in ("use_inventory", "important_inventory", "inventory_control_type",
                        "display_soldout", "safety_inventory", "origin_code"):
                value = current.get(key)
                if value is not None and value != "":
                    request[key] = value
        request.setdefault("use_inventory", "T")
        request["quantity"] = max(0, int(target_qty))
        return {"shop_no": int(self.settings.shop_no or 1), "request": request}

    async def push_stock(
        self, product_no: str, variant_code: str, target_qty: int, *, dry_run: bool
    ) -> dict[str, Any]:
        """가용 수량 PUT. dry_run 이면 GET 조회만 하고 보냈다면 보낼 바디를 돌려준다."""
        if not variant_code:
            return {"ok": False, "permanent": True, "message": "카페24 품목(variant_code) 누락"}
        if dry_run:
            before = None
            try:
                before = await self.get_variant_inventory(product_no, variant_code)
            except Exception:
                before = None
            payload = self.build_inventory_payload(target_qty)
            return {
                "ok": True, "dry_run": True,
                "message": f"DRY_RUN: 신규 {target_qty} / 채널 현재 {before} (PUT 생략)",
                "request": payload,
            }
        payload: dict[str, Any] | None = None
        try:
            current = None
            try:
                current = await self.get_variant_inventory_detail(product_no, variant_code)
            except Exception:
                current = None
            payload = self.build_inventory_payload(target_qty, current)
            before = None
            if current is not None and current.get("quantity") is not None:
                try:
                    before = int(current["quantity"])
                except (TypeError, ValueError):
                    before = None
            resp = await self._request(
                "PUT", f"/products/{product_no}/variants/{variant_code}/inventories", json=payload
            )
            body = _safe_json(resp)
            ok = 200 <= resp.status_code < 300
            permanent = resp.status_code in {400, 401, 403, 404, 405, 409, 422}
            after = None
            if isinstance(body, dict):
                inv = body.get("inventory") or body.get("resource")
                if isinstance(inv, dict) and inv.get("quantity") is not None:
                    try:
                        after = int(inv["quantity"])
                    except (TypeError, ValueError):
                        after = None
            message = f"{before} → {after} (목표 {target_qty})" if ok else error_summary(body)
            return {
                "ok": ok, "http_status": resp.status_code, "permanent": permanent,
                "message": message, "request": payload, "response": body, "after": after,
            }
        except httpx.HTTPError as exc:
            return {"ok": False, "message": f"네트워크 오류: {exc}", "request": payload}
        except Cafe24AuthError as exc:
            permanent = "refresh_token 이 없습니다" in str(exc)
            return {"ok": False, "permanent": permanent, "message": f"인증 실패: {exc}", "request": payload}
        except Cafe24ApiError as exc:
            return {"ok": False, "http_status": exc.status, "permanent": exc.permanent,
                    "message": str(exc), "request": payload, "response": exc.body}

    async def list_orders(
        self,
        start: datetime,
        end: datetime,
        *,
        limit: int = 100,
        date_type: str = "order_date",
        order_status: str | None = None,
        offset: int = 0,
        embed: str = "items,receivers",
    ) -> list[dict[str, Any]]:
        params: dict[str, str] = {
            "start_date": start.astimezone().strftime("%Y-%m-%dT%H:%M:%S"),
            "end_date": end.astimezone().strftime("%Y-%m-%dT%H:%M:%S"),
            "date_type": date_type,
            "embed": embed,
            "limit": str(limit),
        }
        if order_status:
            params["order_status"] = str(order_status)
        if offset:
            params["offset"] = str(int(offset))
        resp = await self._request("GET", "/orders", params=params)
        body = _safe_json(resp)
        if resp.status_code >= 400:
            raise Cafe24ApiError(resp.status_code, body)
        return _resource_list(body, "orders")

    async def list_categories(self, *, limit: int = 100, offset: int = 0) -> list[dict[str, Any]]:
        """GET /admin/categories (scope mall.read_category, 요청제한 100건)."""
        params: dict[str, str] = {"limit": str(limit)}
        if offset:
            params["offset"] = str(offset)
        resp = await self._request("GET", "/categories", params=params)
        body = _safe_json(resp)
        if resp.status_code >= 400:
            raise Cafe24ApiError(resp.status_code, body)
        return _resource_list(body, "categories")

    async def list_products(
        self, *, limit: int = 100, offset: int = 0, **extra: Any
    ) -> list[dict[str, Any]]:
        params: dict[str, str] = {"limit": str(limit)}
        if offset:
            params["offset"] = str(offset)
        for k, v in extra.items():
            if v is not None and v != "":
                params[k] = str(v)
        resp = await self._request("GET", "/products", params=params)
        body = _safe_json(resp)
        if resp.status_code >= 400:
            raise Cafe24ApiError(resp.status_code, body)
        return _resource_list(body, "products")

    async def list_variants(
        self, product_no: str, *, limit: int = 100, offset: int = 0
    ) -> list[dict[str, Any]]:
        """GET /admin/products/{product_no}/variants (scope mall.read_product, 100건)."""
        params: dict[str, str] = {"limit": str(limit)}
        if offset:
            params["offset"] = str(offset)
        resp = await self._request("GET", f"/products/{product_no}/variants", params=params)
        body = _safe_json(resp)
        if resp.status_code >= 400:
            raise Cafe24ApiError(resp.status_code, body)
        return _resource_list(body, "variants")

    async def get_variant_inventory_detail(
        self, product_no: str, variant_code: str
    ) -> dict[str, Any] | None:
        resp = await self._request(
            "GET", f"/products/{product_no}/variants/{variant_code}/inventories"
        )
        body = _safe_json(resp)
        if resp.status_code >= 400:
            raise Cafe24ApiError(resp.status_code, body)
        if isinstance(body, dict):
            inv = body.get("inventory") or body.get("resource") or body
            if isinstance(inv, dict):
                return inv
        return None
