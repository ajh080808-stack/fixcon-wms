from __future__ import annotations

import asyncio
import json
from decimal import Decimal

import httpx

from app.catalog_sync import (
    CatalogSyncWorker,
    build_new_items,
    category_from_api,
    category_from_db,
    collect_variant_quantities,
    extract_variant_qty,
    fetch_all_products,
    fetch_product_category_nos,
    fetch_product_variants,
    filter_new_variants,
)
from app.db.postgres import PgRepository
from app.main import create_app
from tests.conftest import NOW


# ---------------------------------------------------------------- 테스트 더블
class _Resp:
    def __init__(self, status_code: int = 200, payload=None):
        self.status_code = status_code
        self._payload = payload if payload is not None else {}

    def json(self):
        return self._payload


class CatalogClient:
    """카페24 읽기 전용 대역 — list_products / _request(GET 상세·count) / categories."""

    def __init__(self, products=None, details=None, categories=None, count=None, count_error=None):
        self.products = list(products or [])
        self.details = dict(details or {})
        self.categories = list(categories or [])
        self.count = count
        self.count_error = count_error
        self.product_calls = []
        self.detail_calls = []
        self.category_calls = []
        self.variant_calls = []
        self.count_calls = 0
        self.fail_products_at = None
        self.fail_detail_status = None
        self.variant_map = {}
        self._requests = []

    async def list_products(self, *, limit=100, offset=0, **extra):
        self.product_calls.append((limit, offset, extra))
        if self.fail_products_at is not None and offset >= self.fail_products_at:
            raise RuntimeError("cafe24 products down")
        return self.products[offset : offset + limit]

    async def list_variants(self, product_no, *, limit=100, offset=0):
        self.variant_calls.append((str(product_no), limit, offset))
        return list(self.variant_map.get(str(product_no), []))[offset : offset + limit]

    async def list_categories(self, *, limit=100, offset=0):
        self.category_calls.append((limit, offset))
        return self.categories[offset : offset + limit]

    async def _request(self, method, path, **kwargs):
        self._requests.append((method, path))
        if path == "/products/count":
            self.count_calls += 1
            if self.count_error is not None:
                raise self.count_error
            n = self.count if self.count is not None else len(self.products)
            return _Resp(200, {"count": n})
        if path.startswith("/products/"):
            pno = path.split("/products/", 1)[1].split("/")[0]
            self.detail_calls.append(pno)
            if self.fail_detail_status is not None:
                return _Resp(self.fail_detail_status, {})
            if pno in self.details:
                return _Resp(200, {"product": self.details[pno]})
            return _Resp(404, {})
        return _Resp(404, {})


class CatalogRepo:
    """PgRepository 대역 — catalog-sync 가 쓰는 메서드만 구현."""

    def __init__(self, codes=None, categories=None):
        self.codes = set(codes or [])
        self.categories = list(categories or [])
        self.insert_calls = []
        self.logs = []
        self.seq = 2776
        self.force_conflict = False
        self.qty_calls = []
        self.qty_map = {}

    async def update_cafe24_quantities(self, rows):
        """0.8.5/0.8.6 대역 — fc_items.cafe24_qty 스냅샷만, 값이 바뀐 행만 갱신(기존 코드에 매칭되는 행만)."""
        self.qty_calls.append(list(rows))
        synced = changed = 0
        for vc, q in rows:
            if vc in self.codes:
                synced += 1
                if self.qty_map.get(vc) != q:
                    changed += 1
                self.qty_map[vc] = q
        return {"synced": synced, "changed": changed, "unchanged": synced - changed}

    async def catalog_variant_codes(self):
        return set(self.codes)

    async def fc_categories_all(self):
        return list(self.categories)

    async def insert_catalog_items(self, categories, items):
        self.insert_calls.append((list(categories), list(items)))
        added = []
        for it in items:
            if self.force_conflict or it["cafe24_variant_code"] in self.codes:
                continue
            self.seq += 1
            sku = f"FCV-{self.seq:06d}"
            self.codes.add(it["cafe24_variant_code"])
            added.append(
                {
                    "sku": sku,
                    "cafe24_variant_code": it["cafe24_variant_code"],
                    "cafe24_product_no": it["cafe24_product_no"],
                    "product_name": it["product_name"],
                    "quantity": it["quantity"],
                }
            )
        return added

    async def log(self, entry):
        self.logs.append(entry)


def _variant(code, qty=10, **over):
    v = {
        "shop_no": 1,
        "variant_code": code,
        "options": None,
        "custom_variant_code": "",
        "display": "T",
        "selling": "T",
        "additional_amount": "0.00",
        "use_inventory": "T",
        "important_inventory": "A",
        "inventory_control_type": "A",
        "display_soldout": "T",
        "quantity": qty,
        "safety_inventory": 0,
        "image": "",
    }
    v.update(over)
    return v


def _product(pno, name, code, price, variants, **over):
    p = {
        "product_no": pno,
        "product_code": code,
        "product_name": name,
        "price": price,
        "list_image": None,
        "small_image": None,
        "tiny_image": None,
        "detail_image": None,
        "display": "T",
        "selling": "T",
        "updated_date": "2026-12-28T17:51:02+09:00",
        "variants": variants,
    }
    p.update(over)
    return p


BATTERY = _product(2172, "(고) 6S 배터리-KC인증", "P0000DFO", "14300.00", [_variant("P0000DFO000A", 10)])
FILM = _product(
    2171,
    "(삼) S26 Ultra 보호필름",
    "P0000DFN",
    "880.00",
    [_variant("P0000DFN000A", 50, options=[{"name": "기종", "value": "256GB"}], additional_amount="200.00")],
    list_image="//fixcon.co.kr/web/product/medium/202612/abc.jpg",
)

CAT_93 = {
    "category_no": 93,
    "category_name": "아이폰 6S",
    "parent_category_no": 30,
    "category_depth": 3,
    "full_category_name": {"1": "iPhone", "2": "배터리", "3": "아이폰 6S", "4": None},
    "display_order": 51,
}
CAT_466 = {
    "category_no": 466,
    "category_name": "S26 Ultra",
    "parent_category_no": 446,
    "category_depth": 3,
    "full_category_name": {"1": "Samsung", "2": "S시리즈", "3": "S26 Ultra", "4": None},
    "display_order": 347,
}
DB_CATS = [
    {"category_no": "93", "name": "아이폰 6S", "parent_no": "30", "depth": 3,
     "path": "iPhone > 배터리 > 아이폰 6S", "sort_order": 51},
    {"category_no": "466", "name": "S26 Ultra", "parent_no": "446", "depth": 3,
     "path": "Samsung > S시리즈 > S26 Ultra", "sort_order": 347},
]


# ---------------------------------------------------------------- 읽기·필터 단위 테스트
async def test_fetch_all_products_paginates_and_validates_count():
    products = [_product(i, f"상품{i}", f"P{i}", "100.00", [_variant(f"V{i}")]) for i in range(150)]
    client = CatalogClient(products, count=150)
    got = await fetch_all_products(client)
    assert len(got) == 150
    assert client.product_calls == [
        (100, 0, {"embed": "variants"}),
        (100, 100, {"embed": "variants"}),
    ]
    assert client.count_calls == 1

    # count 보다 적게 수집 → 쓰지 않고 중단
    short = CatalogClient(products, count=151)
    try:
        await fetch_all_products(short)
        raise AssertionError("RuntimeError expected")
    except RuntimeError as exc:
        assert "불완전" in str(exc)

    # 빈 응답 → 중단
    empty = CatalogClient([], count=0)
    try:
        await fetch_all_products(empty)
        raise AssertionError("RuntimeError expected")
    except RuntimeError as exc:
        assert "비어" in str(exc)

    # count 조회 실패는 치명적이지 않다
    ok_client = CatalogClient(products, count_error=RuntimeError("count down"))
    assert len(await fetch_all_products(ok_client)) == 150


async def test_extract_variant_qty_parses_zero_int_and_rejects_bad_values():
    assert extract_variant_qty({"quantity": 0}) == 0          # 품절 = 정상 0
    assert extract_variant_qty({"quantity": 42}) == 42
    assert extract_variant_qty({"quantity": "17"}) == 17
    assert extract_variant_qty({"quantity": "0"}) == 0
    assert extract_variant_qty({"quantity": 3.0}) == 3
    assert extract_variant_qty({"quantity": None}) is None     # 못 읽으면 기존 값 덮어쓰지 않음
    assert extract_variant_qty({"quantity": ""}) is None
    assert extract_variant_qty({"quantity": "  "}) is None
    assert extract_variant_qty({"quantity": "abc"}) is None
    assert extract_variant_qty({"quantity": "3.5"}) is None
    assert extract_variant_qty({"quantity": -1}) is None        # 음수
    assert extract_variant_qty({"quantity": True}) is None      # 불리언
    assert extract_variant_qty({"quantity": float("nan")}) is None
    assert extract_variant_qty({"quantity": 10**9}) is None     # 이상치
    assert extract_variant_qty({}) is None
    assert extract_variant_qty(None) is None


def test_collect_variant_quantities_dedupes_and_counts_skipped():
    products = [
        {"product_no": 10, "variants": [_variant("A", 0), _variant("B", 42), _variant("C", None), _variant("B", 7)]},
        {"product_no": 11, "variants": [_variant("", 5)]},
    ]
    vbp = {str(p["product_no"]): p["variants"] for p in products}
    rows, skipped = collect_variant_quantities(products, vbp)
    assert rows == [("A", 0), ("B", 7)]   # 같은 코드는 마지막 값
    assert skipped == 1                      # C(None) 하나만 건너뜀


def test_filter_new_variants_skips_existing_and_blank():
    products = [
        {"product_no": 10, "variants": [_variant("A"), _variant(""), _variant(None)]},
        {"product_no": 11, "variants": [_variant("B"), _variant("A")]},
    ]
    vbp = {str(p["product_no"]): p["variants"] for p in products}
    new, stats = filter_new_variants(products, vbp, {"A"})
    assert [(e["product_no"], e["variant_code"]) for e in new] == [("11", "B")]
    assert stats == {"variants": 5, "existing": 2, "skipped_blank": 2}


async def test_fetch_product_variants_uses_list_variants_when_100():
    full = [_variant(f"V{i}") for i in range(105)]
    client = CatalogClient()
    client.variant_map["77"] = full
    p = {"product_no": 77, "variants": full[:100]}
    got = await fetch_product_variants(client, p)
    assert len(got) == 105
    assert client.variant_calls == [("77", 100, 0), ("77", 100, 100)]

    # 100개 미만이면 embed 결과 그대로
    p2 = {"product_no": 78, "variants": full[:5]}
    assert len(await fetch_product_variants(client, p2)) == 5


async def test_fetch_product_category_nos_and_error():
    client = CatalogClient(details={"2172": {"category": [{"category_no": 93}]}})
    assert await fetch_product_category_nos(client, ["2172"]) == {"2172": ["93"]}
    client.fail_detail_status = 500
    try:
        await fetch_product_category_nos(client, ["2172"])
        raise AssertionError("RuntimeError expected")
    except RuntimeError as exc:
        assert "HTTP 500" in str(exc)


def test_category_from_api_and_db_match_probe_style():
    api = category_from_api(CAT_93)
    db = category_from_db(DB_CATS[0])
    assert api["path"] == db["path"] == "iPhone > 배터리 > 아이폰 6S"
    assert api["path_names"] == db["path_names"] == ["iPhone", "배터리", "아이폰 6S"]
    assert api["parent_no"] == db["parent_no"] == "30"
    assert api["depth"] == db["depth"] == 3
    assert api["sort_order"] == db["sort_order"] == 51

    root = category_from_api({"category_no": 24, "category_name": "iPhone", "parent_category_no": 1,
                              "category_depth": 1, "full_category_name": {"1": "iPhone"}, "display_order": 0})
    assert root["parent_no"] is None and root["path"] == "iPhone"
    assert category_from_api({"category_no": 5, "category_name": "x", "category_depth": 2,
                              "parent_category_no": 24, "full_category_name": {"1": "a", "2": "x"}})["parent_no"] == "24"


# ---------------------------------------------------------------- 워커 run_once 테스트
async def test_run_once_no_new_items_is_zero_writes():
    products = [_product(1, "기존상품", "P1", "1000.00", [_variant("V1")])]
    client = CatalogClient(products, details={"1": {"category": [{"category_no": 93}]}})
    repo = CatalogRepo(codes={"V1"}, categories=DB_CATS)
    worker = CatalogSyncWorker(client, repo, _settings())
    res = await worker.run_once(now=NOW)
    assert res["ok"] is True
    assert res["added"] == 0 and res["added_skus"] == []
    assert res["products"] == 1 and res["variants"] == 1 and res["existing"] == 1
    assert res["errors"] == 0 and res["skipped_blank"] == 0
    assert repo.insert_calls == []          # 신상품 INSERT 0건
    assert repo.logs == []                  # 신규 0개면 로그도 쓰지 않는다
    assert client.detail_calls == []        # 상세 조회도 하지 않는다
    # 0.8.5: 새 품목이 없어도 카페24 재고 스냅샷(cafe24_qty)은 갱신한다
    assert repo.qty_calls == [[("V1", 10)]]
    assert res["qty_synced"] == 1 and res["qty_changed"] == 1 and res["qty_skipped"] == 0
    assert res["qty_unchanged"] == 0
    assert repo.qty_map == {"V1": 10}
    assert worker.last_run == NOW
    assert worker.last_summary["added"] == 0


async def test_run_once_updates_cafe24_qty_snapshot_zero_and_none():
    """0.8.5: quantity=42 · 0 · None(스킵) — 바뀐 품목만 qty_changed 로 센다."""
    products = [_product(1, "기존상품", "P1", "1000.00", [_variant("V1", 42), _variant("V2", 0), _variant("V3", None)])]
    client = CatalogClient(products, details={"1": {"category": [{"category_no": 93}]}})
    repo = CatalogRepo(codes={"V1", "V2", "V3"}, categories=DB_CATS)
    repo.qty_map = {"V1": 40, "V2": 0}     # V1 만 2개 늘고, V2 는 그대로 0, V3 는 이전 값 유지
    worker = CatalogSyncWorker(client, repo, _settings())
    res = await worker.run_once(now=NOW)
    assert res["ok"] is True and res["added"] == 0
    assert repo.qty_calls == [[("V1", 42), ("V2", 0)]]   # None 인 V3 는 보내지 않는다
    assert res["qty_synced"] == 2 and res["qty_changed"] == 1 and res["qty_skipped"] == 1
    assert res["qty_unchanged"] == 1                      # 0.8.6: V2 는 그대로 0 이라 UPDATE 생략
    assert repo.qty_map == {"V1": 42, "V2": 0}             # V3 는 덮어쓰지 않는다
    assert repo.insert_calls == [] and repo.logs == []
    assert all(m == "GET" for m, _ in client._requests)


async def test_run_once_inserts_new_items_with_probe_style_metadata():
    client = CatalogClient(
        [BATTERY, FILM],
        details={"2172": {"category": [{"category_no": 93}]}, "2171": {"category": [{"category_no": 466}]}},
    )
    repo = CatalogRepo(codes={"OLD0001"}, categories=DB_CATS)
    worker = CatalogSyncWorker(client, repo, _settings())
    res = await worker.run_once(now=NOW)

    assert res["ok"] is True
    assert res["products"] == 2 and res["variants"] == 2 and res["existing"] == 0
    assert res["added"] == 2 and res["added_skus"] == ["FCV-002777", "FCV-002778"]
    assert res["categories_added"] == 0 and res["errors"] == 0
    assert len(repo.insert_calls) == 1
    cats, items = repo.insert_calls[0]
    assert cats == []                       # 기존 카테고리는 다시 넣지 않는다
    assert len(items) == 2

    b, f = items
    assert b["cafe24_product_no"] == "2172" and b["cafe24_variant_code"] == "P0000DFO000A"
    assert b["cafe24_product_code"] == "P0000DFO"
    assert b["product_name"] == "(고) 6S 배터리-KC인증"
    assert b["option_name"] == "" and b["display_name"] == "(고) 6S 배터리-KC인증"
    assert b["category_no"] == "93" and b["category_path"] == "iPhone > 배터리 > 아이폰 6S"
    assert b["model"] == "아이폰 6S" and b["part_group"] == "배터리"
    assert b["quantity"] == 10 and b["use_inventory"] == "T"
    assert b["cafe24_qty"] == 10 and f["cafe24_qty"] == 50   # 0.8.5: 카페24 현재 재고 스냅샷
    assert b["display_flag"] == "T" and b["selling_flag"] == "T"
    assert b["image_url"] == ""
    assert b["current_price"] == Decimal("14300.00")
    assert b["meta"]["all_category_nos"] == ["93"]
    assert b["meta"]["important_inventory"] == "A"
    assert b["meta"]["inventory_control_type"] == "A"
    assert b["meta"]["display_soldout"] == "T"
    assert b["meta"]["product_updated_date"] == "2026-12-28T17:51:02+09:00"

    assert f["category_no"] == "466" and f["category_path"] == "Samsung > S시리즈 > S26 Ultra"
    assert f["option_name"] == "256GB"
    assert f["display_name"] == "(삼) S26 Ultra 보호필름 / 256GB"
    assert f["model"] == "S26 Ultra" and f["part_group"] == "S시리즈"
    assert f["image_url"] == "https://fixcon.co.kr/web/product/medium/202612/abc.jpg"
    assert f["current_price"] == Decimal("1080.00")
    assert f["meta"]["options"] == [{"name": "기종", "value": "256GB"}]

    assert repo.logs[-1].action == "CATALOG_SYNC" and repo.logs[-1].status == "OK"
    assert "FCV-002777" in repo.logs[-1].message
    assert worker.last_run == NOW
    assert [a["sku"] for a in res["added_items"]] == ["FCV-002777", "FCV-002778"]
    # 카페24 호출은 GET 뿐
    assert client._requests and all(m == "GET" for m, _ in client._requests)


async def test_run_once_adds_only_missing_categories():
    new_cat = {
        "category_no": 999,
        "category_name": "S27",
        "parent_category_no": 446,
        "category_depth": 3,
        "full_category_name": {"1": "Samsung", "2": "S시리즈", "3": "S27"},
        "display_order": 400,
    }
    prod = _product(2180, "(삼) S27 보호필름", "P0000DFX", "880.00", [_variant("P0000DFX000A", 5)])
    client = CatalogClient(
        [prod],
        details={"2180": {"category": [{"category_no": 999}]}},
        categories=[CAT_93, CAT_466, new_cat],
    )
    repo = CatalogRepo(codes={"OLD0001"}, categories=DB_CATS)
    worker = CatalogSyncWorker(client, repo, _settings())
    res = await worker.run_once(now=NOW)

    assert res["ok"] is True and res["added"] == 1 and res["categories_added"] == 1
    cats, items = repo.insert_calls[0]
    assert cats == [{"category_no": "999", "name": "S27", "parent_no": "446", "depth": 3,
                     "path": "Samsung > S시리즈 > S27", "sort_order": 400}]
    assert items[0]["category_no"] == "999" and items[0]["category_path"] == "Samsung > S시리즈 > S27"
    assert items[0]["model"] == "S27" and items[0]["part_group"] == "S시리즈"
    # 카테고리 API 를 한 번(1페이지)만 읽었다
    assert client.category_calls == [(100, 0)]


async def test_run_once_aborts_on_products_error_without_write():
    products = [_product(i, f"상품{i}", f"P{i}", "100.00", [_variant(f"V{i}")]) for i in range(150)]
    client = CatalogClient(products, count=150)
    client.fail_products_at = 100
    repo = CatalogRepo(categories=DB_CATS)
    worker = CatalogSyncWorker(client, repo, _settings())
    res = await worker.run_once(now=NOW)
    assert res["ok"] is False and res["errors"] == 1
    assert "cafe24 products down" in res["error"]
    assert repo.insert_calls == []
    assert repo.logs[-1].action == "CATALOG_SYNC" and repo.logs[-1].status == "WARN"
    assert worker.last_summary["errors"] == 1


async def test_run_once_aborts_on_detail_error_without_write():
    client = CatalogClient([BATTERY], details={})
    client.fail_detail_status = 500
    repo = CatalogRepo(categories=DB_CATS)
    worker = CatalogSyncWorker(client, repo, _settings())
    res = await worker.run_once(now=NOW)
    assert res["ok"] is False and res["errors"] == 1
    assert repo.insert_calls == []


async def test_run_once_dry_run_plans_without_writes():
    client = CatalogClient(
        [BATTERY, FILM],
        details={"2172": {"category": [{"category_no": 93}]}, "2171": {"category": [{"category_no": 466}]}},
    )
    repo = CatalogRepo(categories=DB_CATS)
    worker = CatalogSyncWorker(client, repo, _settings())
    res = await worker.run_once(now=NOW, dry_run=True)
    assert res["ok"] is True and res["dry_run"] is True
    assert res["planned"] == 2
    assert [p["cafe24_variant_code"] for p in res["planned_items"]] == ["P0000DFO000A", "P0000DFN000A"]
    assert res["planned_items"][0]["category_no"] == "93"
    assert res["planned_items"][0]["current_price"] == 14300.0
    assert res["planned_items"][0]["cafe24_qty"] == 10
    assert res["qty_planned"] == 2 and res["qty_synced"] == 0 and res["qty_changed"] == 0
    assert res["categories_to_add"] == []
    assert repo.insert_calls == [] and repo.logs == [] and repo.qty_calls == []


async def test_run_once_conflict_not_counted_as_added():
    client = CatalogClient([BATTERY], details={"2172": {"category": [{"category_no": 93}]}})
    repo = CatalogRepo(categories=DB_CATS)
    repo.force_conflict = True
    worker = CatalogSyncWorker(client, repo, _settings())
    res = await worker.run_once(now=NOW)
    assert res["ok"] is True and res["added"] == 0 and res["conflicts"] == 1
    assert repo.logs == []                  # 실제 추가 0 → 로그도 쓰지 않는다


# ---------------------------------------------------------------- PgRepository insert-only 검증
class _AsyncCtx:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False


class FakeConn:
    def __init__(self):
        self.calls = []

    async def execute(self, sql, *args):
        self.calls.append((sql, args))
        return "OK"

    async def fetchrow(self, sql, *args):
        self.calls.append((sql, args))
        return {"sku": "FCV-002777"}

    def transaction(self):
        return _AsyncCtx()


class _Acquire:
    def __init__(self, conn):
        self.conn = conn

    async def __aenter__(self):
        return self.conn

    async def __aexit__(self, *a):
        return False


class FakePool:
    def __init__(self, conn):
        self.conn = conn

    def acquire(self):
        return _Acquire(self.conn)


async def test_pg_insert_catalog_items_is_insert_only():
    conn = FakeConn()
    repo = PgRepository("postgresql://u:p@localhost/x")
    repo._pool = FakePool(conn)

    cats = [{"category_no": "999", "name": "S27", "parent_no": "446", "depth": 3,
             "path": "Samsung > S시리즈 > S27", "sort_order": 400}]
    items = [{
        "cafe24_product_no": "2172", "cafe24_variant_code": "P0000DFO000A",
        "cafe24_product_code": "P0000DFO", "product_name": "(고) 6S 배터리-KC인증",
        "option_name": "", "display_name": "(고) 6S 배터리-KC인증",
        "category_no": "93", "category_path": "iPhone > 배터리 > 아이폰 6S",
        "model": "아이폰 6S", "part_group": "배터리", "use_inventory": "T",
        "display_flag": "T", "selling_flag": "T", "quantity": 10, "cafe24_qty": 10,
        "image_url": "", "current_price": Decimal("14300.00"), "meta": {"all_category_nos": ["93"]},
    }]
    added = await repo.insert_catalog_items(cats, items)
    assert [a["sku"] for a in added] == ["FCV-002777"]
    assert added[0]["cafe24_variant_code"] == "P0000DFO000A" and added[0]["quantity"] == 10

    sqls = [sql.strip().lower() for sql, _ in conn.calls]
    assert any(s.startswith("select pg_advisory_xact_lock") for s in sqls)
    for s in sqls:
        assert not s.startswith(("update ", "delete "))
        assert "do update" not in s and "delete from" not in s
    assert any("insert into public.fc_categories" in s and "on conflict (category_no) do nothing" in s for s in sqls)
    assert any("insert into public.fc_items" in s and "on conflict (cafe24_variant_code) do nothing" in s for s in sqls)
    assert any("insert into public.fc_item_stock" in s and "on conflict (sku) do nothing" in s for s in sqls)

    item_call = next((sql, args) for sql, args in conn.calls if "insert into public.fc_items" in sql)
    assert "nextval('public.fc_item_sku_seq')" in item_call[0]
    assert "'UNLABELED', true" in item_call[0]
    args = item_call[1]
    assert args[0] == "2172" and args[1] == "P0000DFO000A" and args[6] == "93"
    assert args[15] == "" or args[15] is None  # image_url 빈값 → None
    assert args[15] is None
    assert args[16] == Decimal("14300.00")
    assert json.loads(args[14]) == {"all_category_nos": ["93"]}
    # 0.8.5: cafe24_qty · cafe24_qty_synced_at 도 같은 INSERT 에서 세팅
    assert "cafe24_qty" in item_call[0] and "cafe24_qty_synced_at" in item_call[0]
    assert args[17] == 10

    stock_call = next((sql, args) for sql, args in conn.calls if "insert into public.fc_item_stock" in sql)
    assert stock_call[1] == ("FCV-002777", 10)
    assert "push_locked" in stock_call[0] and "true" in stock_call[0]


class _QtyConn:
    def __init__(self):
        self.calls = []

    async def fetchrow(self, sql, *args):
        self.calls.append((sql, args))
        return {"synced": 2, "changed": 1, "unchanged": 1}


class _QtyPool:
    def __init__(self, conn):
        self.conn = conn

    async def fetchrow(self, sql, *args):
        return await self.conn.fetchrow(sql, *args)


async def test_pg_update_cafe24_quantities_touches_only_snapshot_columns():
    conn = _QtyConn()
    repo = PgRepository("postgresql://u:p@localhost/x")
    repo._pool = _QtyPool(conn)
    res = await repo.update_cafe24_quantities([("P0000DFO000A", 42), ("P0000DFN000A", 0)])
    assert res == {"synced": 2, "changed": 1, "unchanged": 1}
    assert len(conn.calls) == 1
    sql, args = conn.calls[0]
    low = sql.lower()
    assert "update public.fc_items i" in low
    assert "set cafe24_qty = s.cafe24_qty" in low and "cafe24_qty_synced_at = now()" in low
    # 0.8.6(Disk IO): 값이 실제로 바뀐 행만 UPDATE — 변경 0건이면 UPDATE 튜플 0
    assert "i.cafe24_qty is distinct from s.cafe24_qty" in low
    assert "fc_item_stock" not in low                 # 내부 버킷 테이블 무변경
    assert "updated_at" not in low                    # updated_at · 다른 컬럼 무변경
    assert "cafe24_qty_at_load" not in low
    assert "delete " not in low
    payload = json.loads(args[0])
    assert payload == [{"cafe24_variant_code": "P0000DFO000A", "cafe24_qty": 42},
                       {"cafe24_variant_code": "P0000DFN000A", "cafe24_qty": 0}]
    # 빈 입력 · None qty 는 DB 호출 0건
    assert await repo.update_cafe24_quantities([]) == {"synced": 0, "changed": 0, "unchanged": 0}
    assert await repo.update_cafe24_quantities([("X", None)]) == {"synced": 0, "changed": 0, "unchanged": 0}
    assert len(conn.calls) == 1


async def test_pg_apply_item_prices_guards_unchanged_rows():
    """0.8.6(Disk IO): 가격이 그대로인 품목은 UPDATE 하지 않는다(IS DISTINCT FROM 가드)."""
    class _PriceConn:
        def __init__(self):
            self.calls = []

        async def fetchrow(self, sql, *args):
            self.calls.append((sql, args))
            return {"updated": 0}

    conn = _PriceConn()
    repo = PgRepository("postgresql://u:p@localhost/x")
    repo._pool = _QtyPool(conn)
    n = await repo.apply_item_prices([{"cafe24_variant_code": "P0000DFO000A", "current_price": 14300.0}])
    assert n == 0
    sql, _ = conn.calls[0]
    low = sql.lower()
    assert "update public.fc_items i" in low
    assert "i.current_price is distinct from s.current_price" in low
    assert "delete " not in low and "fc_item_stock" not in low
    assert await repo.apply_item_prices([]) == 0
    assert len(conn.calls) == 1


def _settings():
    from app.config import Cafe24Settings, Settings

    return Settings(
        database_url="postgresql://u:p@localhost/x",
        dry_run=True,
        workers_enabled=False,
        cafe24=Cafe24Settings(store_id="FIXCON_CAFE24", mall_id="jyl0403", client_id="cid", client_secret="sec"),
    )


# ---------------------------------------------------------------- /health 노출
async def test_health_exposes_catalog_sync():
    """0.8.6: 기본은 수동 전용 — 워커 인스턴스는 있고(POST 버튼용) 백그라운드 자동 주기만 OFF."""
    from tests.conftest import FakeRepo

    st = _settings()
    st.workers_enabled = True
    assert st.fc_catalog_sync_auto_enabled is False   # 기본값 = 수동 전용
    repo = FakeRepo()
    app = create_app(st, repo=repo, http=httpx.AsyncClient())
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
        async with app.router.lifespan_context(app):
            r = await ac.get("/health")
            assert r.status_code == 200
            body = r.json()
            assert body["version"] == "0.8.7"
            assert "catalog-sync" not in body["workers_started"]   # 자동 주기 OFF → task 없음
            assert app.state.catalog_sync is not None             # 수동 버튼(POST /wms/catalog/sync)용 인스턴스는 있음
            cs = body["catalog_sync"]
            assert cs["enabled"] is True
            assert cs["auto_enabled"] is False
            assert cs["manual_only"] is True
            assert cs["interval_sec"] == 600
            assert cs["last_run"] is None and cs["last_summary"] == {}
            # 기존 워커들은 그대로 (catalog-sync 만 수동 전용)
            for name in ("cafe24-poller", "stock-outbox", "dispatch-batch", "return-sync", "reconcile-daily", "price-sync"):
                assert name in body["workers_started"]
            # 기존 안전 잠금은 그대로
            assert body["dry_run"] is True
            assert body["fc_stock_push"]["dry_run"] is True
            assert body["dispatch"]["auto_retry_enabled"] is False
            assert body["cafe24_auto_delivered"]["enabled"] is False


async def test_health_catalog_sync_auto_when_flag_on():
    """FC_CATALOG_SYNC_AUTO_ENABLED=true 일 때만 백그라운드 주기 task 가 돈다(선택)."""
    from tests.conftest import FakeRepo

    st = _settings()
    st.workers_enabled = True
    st.fc_catalog_sync_auto_enabled = True
    repo = FakeRepo()
    app = create_app(st, repo=repo, http=httpx.AsyncClient())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
        async with app.router.lifespan_context(app):
            body = (await ac.get("/health")).json()
            assert "catalog-sync" in body["workers_started"]
            cs = body["catalog_sync"]
            assert cs["enabled"] is True and cs["auto_enabled"] is True and cs["manual_only"] is False


# ---------------------------------------------------------------- v0.8.4: 신상품 즉시 동기화 API
_API_USER_ROUTES = {"auth/v1/user": (200, {"id": "11111111-1111-1111-1111-111111111111", "email": "op@fixcon.co.kr"})}
_API_AUTH = {"Authorization": "Bearer test-token"}


def _api_settings():
    from app.config import Cafe24Settings, Settings

    return Settings(
        database_url="postgresql://u:p@localhost/x",
        dry_run=True,
        workers_enabled=False,
        cafe24=Cafe24Settings(store_id="FIXCON_CAFE24", mall_id="jyl0403", client_id="cid", client_secret="sec"),
        wms_supabase_url="https://example.supabase.co",
        wms_supabase_anon_key="anon",
    )


def _api_app(worker=None, repo=None, http=None):
    from tests.conftest import FakeHttp, FakeRepo

    st = _api_settings()
    repo = repo or FakeRepo()
    app = create_app(st, repo=repo, http=http or FakeHttp(_API_USER_ROUTES), start_workers=False)
    return app, repo


async def test_catalog_sync_api_rejects_unauthenticated_with_401():
    app, repo = _api_app()
    async with app.router.lifespan_context(app):
        app.state.catalog_sync = CatalogSyncWorker(CatalogClient([BATTERY]), CatalogRepo(codes={"P0000DFO000A"}), _api_settings())
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/catalog/sync")
            assert r.status_code == 401
            assert r.json()["ok"] is False and r.json()["code"] == "unauthorized"
            # 잘못된 토큰도 401 (Supabase auth 가 401 을 돌려주는 경우)
    from tests.conftest import FakeHttp

    app2, _ = _api_app(http=FakeHttp({"auth/v1/user": (401, {})}))
    async with app2.router.lifespan_context(app2):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app2), base_url="http://test") as ac:
            r = await ac.post("/wms/catalog/sync", headers={"Authorization": "Bearer bad-token"})
            assert r.status_code == 401
            r2 = await ac.get("/wms/catalog/status", headers={"Authorization": "Bearer bad-token"})
            assert r2.status_code == 401


async def test_catalog_sync_api_rejects_user_without_permission_with_403():
    from tests.conftest import FakeRepo

    repo = FakeRepo()
    repo.rpc_results["perms"] = {"is_active": True, "can_outbound": False}
    app, _ = _api_app(repo=repo)
    async with app.router.lifespan_context(app):
        app.state.catalog_sync = CatalogSyncWorker(CatalogClient([BATTERY]), CatalogRepo(), _api_settings())
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/catalog/sync", headers=_API_AUTH)
            assert r.status_code == 403
            assert r.json()["ok"] is False and r.json()["code"] == "forbidden"
            # 읽기 전용 상태 조회는 활성 계정이면 통과(can_outbound 필요 없음)
            r2 = await ac.get("/wms/catalog/status", headers=_API_AUTH)
            assert r2.status_code == 200


async def test_catalog_sync_api_returns_503_when_worker_missing():
    app, _ = _api_app()
    async with app.router.lifespan_context(app):
        app.state.catalog_sync = None
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/catalog/sync", headers=_API_AUTH)
            assert r.status_code == 503
            assert r.json()["ok"] is False and r.json()["code"] == "disabled"
            r2 = await ac.get("/wms/catalog/status", headers=_API_AUTH)
            assert r2.status_code == 503


async def test_catalog_sync_api_success_added_zero():
    products = [_product(1, "기존상품", "P1", "1000.00", [_variant("V1")])]
    client = CatalogClient(products, details={"1": {"category": [{"category_no": 93}]}})
    worker = CatalogSyncWorker(client, CatalogRepo(codes={"V1"}, categories=DB_CATS), _api_settings())
    app, _ = _api_app()
    async with app.router.lifespan_context(app):
        app.state.catalog_sync = worker
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/catalog/sync", headers=_API_AUTH)
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["ok"] is True and body["already_running"] is False
            assert body["added"] == 0 and body["added_skus"] == []
            assert body["categories_added"] == 0
            assert body["products"] == 1 and body["variants"] == 1 and body["existing"] == 1
            assert body["qty_synced"] == 1 and body["qty_changed"] == 1   # 0.8.5: 재고 스냅샷 갱신 건수
            assert body["qty_unchanged"] == 0                            # 0.8.6: 변경 없어 생략된 품목 수
            assert body["ran_at"] and isinstance(body["ran_at"], str)
            assert "error" not in body
            # 상태 조회 — 마지막 실행 시각·요약 · 수동 전용 표시
            s = await ac.get("/wms/catalog/status", headers=_API_AUTH)
            assert s.status_code == 200
            sb = s.json()
            assert sb["ok"] is True and sb["running"] is False
            assert sb["auto_enabled"] is False and sb["manual_only"] is True
            assert sb["last_run"] is not None and sb["last_summary"]["added"] == 0


async def test_catalog_sync_api_success_added_two():
    client = CatalogClient(
        [BATTERY, FILM],
        details={"2172": {"category": [{"category_no": 93}]}, "2171": {"category": [{"category_no": 466}]}},
    )
    repo = CatalogRepo(codes={"OLD0001"}, categories=DB_CATS)
    worker = CatalogSyncWorker(client, repo, _api_settings())
    app, _ = _api_app()
    async with app.router.lifespan_context(app):
        app.state.catalog_sync = worker
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/catalog/sync", headers=_API_AUTH)
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["ok"] is True and body["already_running"] is False
            assert body["added"] == 2 and body["added_skus"] == ["FCV-002777", "FCV-002778"]
            assert body["products"] == 2 and body["variants"] == 2 and body["existing"] == 0
            assert body["categories_added"] == 0
            assert body["ran_at"]
            assert len(repo.insert_calls) == 1
            assert all(m == "GET" for m, _ in client._requests)


async def test_catalog_sync_api_reports_error_summary_without_500():
    client = CatalogClient([BATTERY], details={})
    client.fail_detail_status = 500
    worker = CatalogSyncWorker(client, CatalogRepo(categories=DB_CATS), _api_settings())
    app, _ = _api_app()
    async with app.router.lifespan_context(app):
        app.state.catalog_sync = worker
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post("/wms/catalog/sync", headers=_API_AUTH)
            assert r.status_code == 200
            body = r.json()
            assert body["ok"] is False and body["added"] == 0 and body["error"]


class _SlowCatalogWorker(CatalogSyncWorker):
    """run_once 를 붙잡아 두는 워커 — 동시 호출 already_running 검증용."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.calls = 0

    async def run_once(self, **kw):
        self.calls += 1
        self.entered.set()
        await self.release.wait()
        return {"ok": True, "added": 1, "added_skus": ["FCV-002777"], "categories_added": 0,
                "products": 1, "variants": 1, "existing": 0, "errors": 0, "qty_synced": 1, "qty_changed": 0}


async def test_catalog_sync_api_concurrent_call_returns_already_running():
    worker = _SlowCatalogWorker(CatalogClient([BATTERY]), CatalogRepo(), _api_settings())
    app, _ = _api_app()
    async with app.router.lifespan_context(app):
        app.state.catalog_sync = worker
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as ac:
            first = asyncio.create_task(ac.post("/wms/catalog/sync", headers=_API_AUTH))
            await asyncio.wait_for(worker.entered.wait(), 2)
            # 진행 중 상태 조회
            st = await ac.get("/wms/catalog/status", headers=_API_AUTH)
            assert st.status_code == 200 and st.json()["running"] is True
            # 두 번째 동시 호출 → 새 작업 없이 already_running
            r2 = await ac.post("/wms/catalog/sync", headers=_API_AUTH)
            assert r2.status_code == 200, r2.text
            b2 = r2.json()
            assert b2["ok"] is True and b2["already_running"] is True
            assert b2["message"] == "이미 신상품 동기화가 진행 중입니다."
            assert worker.calls == 1
            worker.release.set()
            r1 = await first
            assert r1.status_code == 200, r1.text
            b1 = r1.json()
            assert b1["ok"] is True and b1["already_running"] is False and b1["added"] == 1
            assert b1["added_skus"] == ["FCV-002777"]
            assert worker.calls == 1
            # 끝난 뒤에는 다시 실행될 수 있다 (lock 해제됨)
            worker.release.set()
            r3 = await ac.post("/wms/catalog/sync", headers=_API_AUTH)
            assert r3.status_code == 200 and r3.json()["already_running"] is False
            assert worker.calls == 2
