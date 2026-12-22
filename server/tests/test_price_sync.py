from __future__ import annotations

from decimal import Decimal

from app.db.postgres import PgRepository
from app.parsers import parse_cafe24_order
from app.price_sync import (
    PriceSyncWorker,
    backfill_order_prices,
    collect_variant_prices,
    sync_item_prices,
    to_decimal,
    variant_sale_price,
)
from tests.conftest import NOW, FakeCafe24Client, make_order_payload


def test_variant_sale_price_adds_additional_amount():
    p = {"price": "115500.00"}
    assert variant_sale_price(p, {"variant_code": "V1", "additional_amount": "5500.00"}) == Decimal("121000.00")
    assert variant_sale_price(p, {"variant_code": "V2", "additional_amount": "0.00"}) == Decimal("115500.00")
    assert variant_sale_price({}, {"variant_code": "V3", "additional_amount": "0"}) is None
    assert to_decimal("") is None
    assert to_decimal(None) is None
    assert to_decimal("abc") is None


def test_collect_variant_prices_rows_and_stats():
    products = [
        {"product_no": 1, "price": "10000.00", "variants": [
            {"variant_code": "A1", "additional_amount": "0.00"},
            {"variant_code": "A2", "additional_amount": "2000.00"},
            {"variant_code": "", "additional_amount": "0.00"},
        ]},
        {"product_no": 2, "price": None, "variants": [{"variant_code": "B1", "additional_amount": "0"}]},
        {"product_no": 3, "price": "500", "variants": []},
    ]
    rows, stats = collect_variant_prices(products)
    assert rows == [
        {"cafe24_variant_code": "A1", "current_price": 10000.0},
        {"cafe24_variant_code": "A2", "current_price": 12000.0},
    ]
    assert stats["products"] == 3
    assert stats["variants"] == 4
    assert stats["blank_code"] == 1
    assert stats["no_price"] == 1
    assert stats["with_additional"] == 1


def test_parse_order_items_prices():
    payload = make_order_payload(qty=2)
    payload["items"][0].update({"product_price": "30800.00", "option_price": "500.00", "payment_amount": None})
    it = parse_cafe24_order(payload)["items"][0]
    assert it["unit_price"] == Decimal("30800.00")
    assert it["option_price"] == Decimal("500.00")
    assert it["payment_price"] is None
    # 가격 필드가 없는 기존 응답은 None
    it0 = parse_cafe24_order(make_order_payload())["items"][0]
    assert it0["unit_price"] is None and it0["option_price"] is None and it0["payment_price"] is None
    payload["items"][0].update({"payment_amount": "31300.00"})
    assert parse_cafe24_order(payload)["items"][0]["payment_price"] == Decimal("31300.00")


class PriceClient(FakeCafe24Client):
    def __init__(self, products):
        super().__init__()
        self.products = products
        self.product_calls = []

    async def list_products(self, *, limit=100, offset=0, **extra):
        self.product_calls.append((limit, offset, extra))
        return self.products[offset : offset + limit]


class PriceRepo:
    def __init__(self):
        self.price_rows = []
        self.order_updates = []
        self.logs = []
        self.order_rows = []
        self.totals = {"total": 3, "priced": 2}

    async def apply_item_prices(self, rows):
        self.price_rows.extend(rows)
        return len(rows)

    async def update_order_item_prices(self, order_id, items):
        self.order_updates.append((order_id, items))
        return len(items)

    async def fetch(self, sql, *args):
        assert "fc_order_items" in sql
        return self.order_rows

    async def fetchrow(self, sql, *args):
        return self.totals

    async def log(self, entry):
        self.logs.append(entry)


async def test_sync_item_prices_reads_only_and_updates():
    products = [{
        "product_no": 1, "price": "1000.00",
        "variants": [{"variant_code": f"V{i}", "additional_amount": "0.00"} for i in range(3)],
    }]
    client = PriceClient(products)
    repo = PriceRepo()
    res = await sync_item_prices(client, repo)
    assert res["ok"] is True
    assert res["products"] == 1 and res["variants"] == 3 and res["variants_priced"] == 3
    assert repo.price_rows[0] == {"cafe24_variant_code": "V0", "current_price": 1000.0}
    assert res["updated"] == 3 and res["items_total"] == 3 and res["items_priced"] == 2
    assert client.product_calls[0] == (100, 0, {"embed": "variants"})


async def test_backfill_order_prices_updates_existing_orders():
    client = PriceClient([])
    payload = make_order_payload(order_id="20261221-0100", qty=1)
    payload["items"][0].update({"product_price": "30800.00", "option_price": "0.00", "payment_amount": None})
    client.orders["20261221-0100"] = payload
    repo = PriceRepo()
    repo.order_rows = [{"order_id": "20261221-0100", "items": 1}]
    res = await backfill_order_prices(client, repo)
    assert res["orders"] == 1 and res["orders_with_prices"] == 1 and res["updated_items"] == 1
    oid, items = repo.order_updates[0]
    assert oid == "20261221-0100"
    assert items[0]["order_item_id"] == "20261221-0100-ITEM1"
    assert items[0]["unit_price"] == 30800.0
    assert items[0]["option_price"] == 0.0
    assert items[0]["payment_price"] is None


async def test_backfill_order_prices_counts_errors():
    class Boom(FakeCafe24Client):
        async def get_order(self, order_id):
            raise RuntimeError("boom")

    repo = PriceRepo()
    repo.order_rows = [{"order_id": "O1", "items": 1}]
    res = await backfill_order_prices(Boom(), repo)
    assert res["errors"] == 1 and res["updated_items"] == 0 and res["error_samples"]


async def test_price_sync_worker_run_once(settings):
    products = [{
        "product_no": 1, "price": "5000.00",
        "variants": [{"variant_code": "W1", "additional_amount": "1500.00"}],
    }]
    client = PriceClient(products)
    repo = PriceRepo()
    worker = PriceSyncWorker(client, repo, settings)
    res = await worker.run_once(now=NOW)
    assert res["variants_priced"] == 1
    assert repo.price_rows[0]["current_price"] == 6500.0
    assert "order_backfill" in res
    assert repo.logs and repo.logs[-1].action == "PRICE_SYNC"
    assert worker.last_run == NOW


async def test_repo_upsert_order_items_writes_prices():
    class FakePool:
        def __init__(self):
            self.calls = []

        async def execute(self, sql, *args):
            self.calls.append((sql, args))

    repo = PgRepository("postgresql://u:p@localhost/x")
    pool = FakePool()
    repo._pool = pool
    n = await repo.upsert_order_items([{
        "order_item_id": "OI-1", "order_id": "O-1", "cafe24_variant_code": "V1",
        "cafe24_product_no": "100", "product_name": "p", "option_name": "",
        "ordered_qty": 1, "canceled_qty": 0, "cafe24_item_status": "N20",
        "claim_code": "", "claim_quantity": 0, "unmapped": False,
        "carrier_code": "0004", "carrier_name": "로젠택배",
        "unit_price": Decimal("30800.00"), "option_price": Decimal("0.00"), "payment_price": None,
    }])
    assert n == 1
    sql, args = pool.calls[0]
    assert "unit_price" in sql and "option_price" in sql and "payment_price" in sql
    assert "coalesce(excluded.unit_price, public.fc_order_items.unit_price)" in sql
    assert args[-3:] == (Decimal("30800.00"), Decimal("0.00"), None)
