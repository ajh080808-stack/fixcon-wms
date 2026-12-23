"""fixcon-sync 테스트 공용 더블(가짜 Save/DB/카페24 클라이언트). 네트워크·실DB 없이 돈다."""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from app.config import Cafe24Settings, Settings

KST = timezone(timedelta(hours=9))
NOW = datetime(2026, 12, 21, 10, 0, 0, tzinfo=KST)


class FakeRepo:
    """PgRepository 대역 — 호출을 기록하고 결과를 지정한다."""

    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.rpc_results: dict[str, Any] = {}
        self.logs: list[Any] = []
        self.pool = self
        self.connected = False
        self.outbox_rows: list[dict] = []
        self.stock_state: dict[str, dict] = {}
        self.mark_pushed: list[tuple] = []
        self.finish_outbox_calls: list[tuple] = []
        self.job_items: list[dict] = []
        self.jobs: dict[int, dict] = {}
        self.reconcile_rows: list[dict] = []
        self.return_rows: list[dict] = []

    async def connect(self) -> None:
        self.connected = True

    async def close(self) -> None:
        self.connected = False

    async def ping(self) -> bool:
        return True

    async def log(self, entry) -> None:
        self.logs.append(entry)

    async def execute(self, sql, *args):
        # retry_job 이 repo.pool.execute(...) 로 trigger_type 을 바꿀 때 쓰는 대역
        self.calls.append(("execute", (sql, args)))
        return "OK"

    async def rpc(self, fn: str, *args: Any) -> Any:
        self.calls.append((fn, args))
        res = self.rpc_results.get(fn)
        if isinstance(res, list):
            res = res.pop(0) if res else {"ok": True}
        if callable(res):
            return res(*args)
        if res is None:
            return {"ok": True}
        return res

    async def load_token(self, store_id: str):
        return None

    async def save_token(self, record) -> None:
        return None

    # --- outbox
    async def pending_outbox(self, limit: int = 10):
        return self.outbox_rows[:limit]

    async def load_stock_state(self, sku: str):
        return self.stock_state.get(sku)

    async def finish_outbox(self, outbox_id, sku, status, **kw):
        self.finish_outbox_calls.append((outbox_id, sku, status, kw))

    async def mark_stock_pushed(self, sku, qty, version):
        self.mark_pushed.append((sku, qty, version))

    # --- dispatch
    async def dispatch_job_create(self, shipment_ids, scope, requested_by, trigger_type="MANUAL"):
        self.calls.append(("dispatch_job_create", (shipment_ids, scope, requested_by, trigger_type)))
        return self.rpc_results.get("dispatch_job_create", {"ok": True, "job_id": 1, "shipment_count": 1, "order_count": 1})

    async def dispatch_job_confirm(self, job_id: int, operator: str = "") -> None:
        self.calls.append(("dispatch_job_confirm", (job_id, operator)))
        job = dict(self.jobs.get(job_id) or {"job_id": job_id, "status": "QUEUED"})
        job["confirmed_at"] = job.get("confirmed_at") or "2026-12-23T00:00:00Z"
        if operator:
            job["confirmed_by"] = operator
        self.jobs[job_id] = job

    async def pending_job_items(self, job_id: int):
        return [i for i in self.job_items if i.get("job_id", job_id) == job_id]

    async def get_job(self, job_id: int):
        return self.jobs.get(job_id)

    async def get_job_items(self, job_id: int):
        return self.job_items

    async def list_jobs(self, limit: int = 20):
        return list(self.jobs.values())

    async def reset_failed_job_items(self, job_id: int) -> int:
        return self.rpc_results.get("reset_count", 1)

    # --- returns
    async def insert_return_queue(self, rows):
        self.return_rows.extend(rows)
        return len(rows)

    # --- wms perms
    async def wms_user_permissions(self, user_id: str):
        return self.rpc_results.get("perms", {"is_active": True, "can_outbound": True, "is_admin": True})

    # --- reconcile / delivered
    async def reconcile_stock_mismatches(self):
        return self.reconcile_rows

    async def list_order_ids_by_item_status(self, statuses, limit=100):
        return self.rpc_results.get("order_ids", [])

    async def update_items_cafe24_status(self, order_id, status):
        self.calls.append(("update_items_cafe24_status", (order_id, status)))

    async def fetch(self, sql, *args):
        return []

    async def fetchrow(self, sql, *args):
        return None

    async def upsert_order(self, order):
        self.calls.append(("upsert_order", order))

    async def upsert_order_items(self, items):
        self.calls.append(("upsert_order_items", items))


class FakeHttp:
    """httpx.AsyncClient 대역 — 라우트별 응답."""

    def __init__(self, routes: dict[str, Any] | None = None) -> None:
        self.routes = routes or {}
        self.requests: list[tuple] = []

    async def get(self, url, **kw):
        self.requests.append(("GET", url, kw))
        return self._resp(url)

    async def post(self, url, **kw):
        self.requests.append(("POST", url, kw))
        return self._resp(url)

    async def put(self, url, **kw):
        self.requests.append(("PUT", url, kw))
        return self._resp(url)

    def _resp(self, url):
        for key, val in self.routes.items():
            if key in url:
                status, body = val if isinstance(val, tuple) else (200, val)
                text = body if isinstance(body, str) else json.dumps(body)

                class R:
                    status_code = status
                    def json(self):
                        return body
                    text_out = text
                    headers = {}
                r = R()
                r.text = text
                return r
        return type("R", (), {"status_code": 404, "json": lambda self: {}, "text": "", "headers": {}})()

    async def aclose(self):
        return None


class FakeCafe24Client:
    def __init__(self) -> None:
        self.orders: dict[str, dict] = {}
        self.order_list_pages: dict[str, list] = {}
        self.shipments: dict[str, list] = {}
        self.post_calls: list[tuple] = []
        self.post_status = 200
        self.post_body: Any = {"shipment": {"shipping_code": "S1"}}
        self.get_order_error: Exception | None = None
        self.push_calls: list[tuple] = []
        self.push_result: dict | None = None
        self.updated: list[tuple] = []
        self.update_status = 200
        self.put_status = 200
        self.list_orders_calls: list[dict] = []

    async def get_order(self, order_id: str):
        if self.get_order_error:
            raise self.get_order_error
        return self.orders.get(order_id, {"order_id": order_id, "items": [], "receivers": []})

    async def list_orders(self, start, end, *, limit=100, date_type="order_date", order_status=None, offset=0, embed="items,receivers"):
        self.list_orders_calls.append({"date_type": date_type, "order_status": order_status, "offset": offset, "limit": limit})
        key = f"{date_type}:{order_status or ''}"
        return list(self.order_list_pages.get(key, []))

    async def get_order_shipments(self, order_id: str):
        return list(self.shipments.get(order_id, []))

    def build_shipment_payload(self, order_id, tracking_no, codes, *, shipping_company_code="0004", status="shipping"):
        return {"shop_no": 1, "request": {"tracking_no": tracking_no, "shipping_company_code": shipping_company_code,
                                          "status": status, "order_item_code": list(codes)}}

    async def create_order_shipment(self, order_id, payload):
        self.post_calls.append((order_id, payload))
        return self.post_status, self.post_body

    async def update_order_shipment_status(self, order_id, shipping_code, *, status="shipped", shop_no=None):
        self.updated.append((order_id, shipping_code, status))
        return self.update_status, {"shipment": {"status": status}}

    async def push_stock(self, product_no, variant_code, target_qty, *, dry_run):
        self.push_calls.append((product_no, variant_code, target_qty, dry_run))
        if self.push_result is not None:
            return self.push_result
        if dry_run:
            return {"ok": True, "dry_run": True, "message": f"DRY_RUN: 신규 {target_qty}", "request": {"quantity": target_qty}}
        return {"ok": True, "http_status": 200, "message": f"3 → {target_qty}", "after": target_qty, "request": {}, "response": {}}


@pytest.fixture
def settings() -> Settings:
    return Settings(
        database_url="postgresql://u:p@localhost/x",
        dry_run=True,
        workers_enabled=False,
        cafe24=Cafe24Settings(store_id="FIXCON_CAFE24", mall_id="jyl0403", client_id="cid", client_secret="sec"),
        dispatch_enabled=True,
        dispatch_dry_run=True,
        fc_stock_push_dry_run=True,
        wms_supabase_url="https://example.supabase.co",
        wms_supabase_anon_key="anon",
    )


@pytest.fixture
def repo() -> FakeRepo:
    return FakeRepo()


@pytest.fixture
def client() -> FakeCafe24Client:
    return FakeCafe24Client()


def make_order_payload(
    order_id="20261221-0001",
    *,
    carrier_code="0004",
    carrier_name="로젠택배",
    paid="T",
    item_status="N20",
    qty=2,
    canceled=0,
    variant_code="P00000DW000A",
    item_code=None,
    receiver_name="홍길동",
    phone="010-1234-5678",
    address="경기도 고양시 일산동구 고봉로 32-9",
    address2="831호",
    zipcode="10364",
    memo="",
    order_date="2026-12-21T09:10:00+09:00",
    claim_code="",
):
    item_code = item_code or f"{order_id}-ITEM1"
    return {
        "order_id": order_id,
        "order_date": order_date,
        "paid": paid,
        "order_place_id": "self",
        "order_place_name": "카페24",
        "wished_carrier_id": 7 if carrier_code == "0004" else 9,
        "wished_carrier_name": carrier_name,
        "receivers": [{
            "name": receiver_name, "cellphone": phone, "phone": "",
            "zipcode": zipcode, "address1": address, "address2": address2,
            "shipping_message": memo,
        }],
        "items": [{
            "order_item_code": item_code,
            "product_no": "100",
            "variant_code": variant_code,
            "product_name": "테스트 품목",
            "option_value": "",
            "quantity": qty,
            "order_status": item_status,
            "canceled_quantity": canceled,
            "shipping_company_code": carrier_code,
            "shipping_company_name": carrier_name,
            "claim_code": claim_code,
            "shipping_code": "",
            "tracking_no": "",
            "shipped_date": "",
        }],
    }
