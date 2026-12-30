"""카페24 본점 신상품·신규 옵션 동기화 + 재고 수량 스냅샷 (fixcon-sync 0.8.6 · catalog-sync, 수동 전용).

- 0.8.6(2026-12-31, Disk IO): **수동 전용** — [신상품·재고 가져오기] 버튼(POST /wms/catalog/sync)을 누를 때만 돈다.
  백그라운드 자동 주기(10분)는 기본 OFF — FC_CATALOG_SYNC_AUTO_ENABLED=true 일 때만 돈다.
- 카페24 GET /products?embed=variants (읽기 전용)로 전체 상품·품목을 읽어
  public.fc_items 에 아직 없는 cafe24_variant_code 만 골라 insert-only 로 반영한다.
- 기존 fc_items · fc_categories 행은 UPDATE/DELETE 하지 않는다.
  (부족한 category_no 만 INSERT ... ON CONFLICT DO NOTHING)
- 0.8.5: 같은 GET 응답의 variant.quantity 를 읽어 fc_items.cafe24_qty · cafe24_qty_synced_at
  (읽기 전용 스냅샷, DB 018)만 갱신한다 — fc_item_stock(바코드/시리얼/미부착 버킷)은 절대 건드리지 않는다.
  0.8.6: 값이 실제로 바뀐 품목만 UPDATE 한다(IS DISTINCT FROM 가드, postgres.py) — 변경 0건이면 UPDATE 0 · WAL 0.
  추가 카페24 호출은 없다(카페24 호출은 전부 GET 뿐, 쓰기 PUT/POST 0건).
- 신규 품목 메타데이터(카테고리·모델·부품군·표시명·이미지·판매가·meta)는
  초기 적재(probe.py)와 같은 규칙으로 만든다.
- 자동 주기를 켰을 때만 기본 주기 600초(10분), 기동 후 30초 뒤 첫 실행.
"""
from __future__ import annotations

import asyncio
import logging
import math
from datetime import datetime, timezone
from typing import Any

from .models import LogEntry
from .price_sync import variant_sale_price
from .probe import _opt_summary, guess_model, guess_part_group, product_image_url

log = logging.getLogger("fixcon.catalog_sync")

PAGE_LIMIT = 100
MAX_PRODUCT_PAGES = 200  # 상품 20,000개 상한
MAX_CATEGORY_PAGES = 50  # 카테고리 5,000개 상한
MAX_VARIANT_QTY = 1_000_000  # 0.8.5: 이보다 큰 quantity 는 이상치로 보고 덮어쓰지 않는다(None)


def _int_or_none(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def extract_variant_qty(variant: Any) -> int | None:
    """0.8.5: 카페24 variant.quantity → int | None.

    None/빈값/숫자 아님/불리언/소수/음수/MAX_VARIANT_QTY 초과는 None 을 돌려줘 기존 값을 덮어쓰지 않는다.
    quantity 가 0 인 품절 품목은 정상적인 0 이다(그대로 0 으로 반영).
    """
    if not isinstance(variant, dict):
        return None
    raw = variant.get("quantity")
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, str):
        raw = raw.strip()
        if not raw:
            return None
    try:
        num = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num) or num != int(num):
        return None
    qty = int(num)
    if qty < 0 or qty > MAX_VARIANT_QTY:
        return None
    return qty


def collect_variant_quantities(
    products: list[dict[str, Any]],
    variants_by_product: dict[str, list[dict[str, Any]]],
) -> tuple[list[tuple[str, int]], int]:
    """0.8.5: 전체 카페24 품목에서 (cafe24_variant_code, quantity) 쌍을 모은다.

    반환: (정렬된 [(variant_code, qty), ...], 숫자로 못 읽어 건너뛴 품목 수)
    같은 variant_code 가 여러 번 나오면 마지막 값을 쓴다.
    """
    qty_by_code: dict[str, int] = {}
    skipped = 0
    for p in products:
        pno = str(p.get("product_no") or "")
        for v in variants_by_product.get(pno) or []:
            if not isinstance(v, dict):
                continue
            vc = str(v.get("variant_code") or "").strip()
            if not vc:
                continue
            q = extract_variant_qty(v)
            if q is None:
                skipped += 1
                continue
            qty_by_code[vc] = q
    return sorted(qty_by_code.items()), skipped


# ---------------------------------------------------------------- 카페24 읽기(GET 전용)
async def fetch_all_products(client) -> list[dict[str, Any]]:
    """GET /products?embed=variants 전체 페이지.

    빈 응답·페이지 상한 초과·/products/count 보다 적게 수집되면 RuntimeError 로 중단한다
    (아무것도 쓰지 않고 다음 주기에 다시 시도).
    """
    products: list[dict[str, Any]] = []
    offset = 0
    for _ in range(MAX_PRODUCT_PAGES):
        page = await client.list_products(limit=PAGE_LIMIT, offset=offset, embed="variants")
        rows = [x for x in (page or []) if isinstance(x, dict)]
        if offset == 0 and not rows:
            raise RuntimeError("카페24 products 응답이 비어 있음 (동기화 중단)")
        products.extend(rows)
        if len(rows) < PAGE_LIMIT:
            break
        offset += PAGE_LIMIT
    else:
        raise RuntimeError("카페24 products 페이지 상한 초과 (동기화 중단)")

    # /products/count 와 교차검증 — 수집이 덜 됐으면 아무것도 쓰지 않는다
    expected: int | None = None
    try:
        resp = await client._request("GET", "/products/count")
        if getattr(resp, "status_code", 0) == 200:
            expected = _int_or_none((resp.json() or {}).get("count"))
    except Exception:  # noqa: BLE001 — 검증 엔드포인트 실패는 치명적이지 않다
        expected = None
    if expected is not None and len(products) < expected:
        raise RuntimeError(
            f"카페24 products 수집 불완전: {len(products)} < {expected} (동기화 중단)"
        )
    return products


async def fetch_product_variants(client, product: dict[str, Any]) -> list[dict[str, Any]]:
    """상품의 품목 목록. embed=variants 는 상품당 100품목 상한이라 100개면 전용 API 로 보완한다."""
    variants = [v for v in (product.get("variants") or []) if isinstance(v, dict)]
    if len(variants) < PAGE_LIMIT:
        return variants
    pno = str(product.get("product_no") or "")
    full: list[dict[str, Any]] = []
    offset = 0
    for _ in range(MAX_PRODUCT_PAGES):
        page = await client.list_variants(pno, limit=PAGE_LIMIT, offset=offset)
        rows = [x for x in (page or []) if isinstance(x, dict)]
        full.extend(rows)
        if len(rows) < PAGE_LIMIT:
            break
        offset += PAGE_LIMIT
    return full or variants


async def fetch_product_category_nos(client, product_nos: list[str]) -> dict[str, list[str]]:
    """신규 상품의 카테고리 번호 — GET /products/{product_no} 응답의 category 목록."""
    out: dict[str, list[str]] = {}
    for pno in product_nos:
        resp = await client._request("GET", f"/products/{pno}")
        status = int(getattr(resp, "status_code", 0) or 0)
        if status >= 400:
            raise RuntimeError(f"카페24 상품 상세 실패 product_no={pno} HTTP {status}")
        body = resp.json() or {}
        detail = body.get("product") or body.get("resource") or body
        cats = detail.get("category") if isinstance(detail, dict) else None
        nos: list[str] = []
        if isinstance(cats, list):
            for c in cats:
                if isinstance(c, dict) and c.get("category_no") not in (None, ""):
                    cno = str(c.get("category_no"))
                    if cno not in nos:
                        nos.append(cno)
        out[pno] = nos
    return out


async def fetch_all_categories(client) -> list[dict[str, Any]]:
    """GET /categories 전체 페이지 (신규 카테고리가 DB 에 없을 때만 호출)."""
    out: list[dict[str, Any]] = []
    offset = 0
    for _ in range(MAX_CATEGORY_PAGES):
        page = await client.list_categories(limit=PAGE_LIMIT, offset=offset)
        rows = [x for x in (page or []) if isinstance(x, dict)]
        out.extend(rows)
        if len(rows) < PAGE_LIMIT:
            break
        offset += PAGE_LIMIT
    return out


# ---------------------------------------------------------------- 카테고리·품목 변환(probe.py 와 같은 규칙)
def category_from_api(c: dict[str, Any]) -> dict[str, Any]:
    """GET /categories 항목 → fc_categories 행 + path_names (probe.py 와 동일)."""
    cno = str(c.get("category_no"))
    fcn = c.get("full_category_name") or {}
    names = [str(fcn.get(str(d)) or "") for d in (1, 2, 3, 4) if fcn.get(str(d))]
    depth = int(c.get("category_depth") or len(names) or 1)
    parent_raw = c.get("parent_category_no")
    parent = None if depth <= 1 else (str(parent_raw) if parent_raw not in (None, 0, "0", "1") else None)
    return {
        "category_no": cno,
        "name": str(c.get("category_name") or ""),
        "parent_no": parent,
        "depth": depth,
        "path": " > ".join(names) if names else str(c.get("category_name") or ""),
        "path_names": names,
        "sort_order": int(c.get("display_order") or 0),
    }


def category_from_db(row: dict[str, Any]) -> dict[str, Any]:
    """fc_categories 행 → API 항목과 같은 모양(path_names 포함)."""
    name = str(row.get("name") or "")
    path = str(row.get("path") or "")
    names = path.split(" > ") if path else ([name] if name else [])
    return {
        "category_no": str(row.get("category_no")),
        "name": name,
        "parent_no": row.get("parent_no"),
        "depth": int(row.get("depth") or len(names) or 1),
        "path": path or (names[0] if names else ""),
        "path_names": names,
        "sort_order": int(row.get("sort_order") or 0),
    }


def filter_new_variants(
    products: list[dict[str, Any]],
    variants_by_product: dict[str, list[dict[str, Any]]],
    existing_codes: set[str],
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """카페24 품목 중 DB(fc_items)에 없는 신규 variant 만 추린다."""
    new_entries: list[dict[str, Any]] = []
    seen_new: set[str] = set()
    stats = {"variants": 0, "existing": 0, "skipped_blank": 0}
    for p in products:
        pno = str(p.get("product_no") or "")
        for v in variants_by_product.get(pno) or []:
            stats["variants"] += 1
            vc = str(v.get("variant_code") or "").strip()
            if not vc:
                stats["skipped_blank"] += 1
                continue
            if vc in existing_codes:
                stats["existing"] += 1
                continue
            if vc in seen_new:
                continue
            seen_new.add(vc)
            new_entries.append({"product": p, "variant": v, "product_no": pno, "variant_code": vc})
    return new_entries, stats


def build_new_items(
    new_entries: list[dict[str, Any]],
    prod_cats: dict[str, list[str]],
    cat_by_no: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    """신규 variant → fc_items INSERT 입력(probe.py 초기 적재와 같은 필드·규칙)."""
    items: list[dict[str, Any]] = []
    for e in new_entries:
        p = e["product"]
        v = e["variant"]
        pno = e["product_no"]
        vc = e["variant_code"]
        cat_nos = prod_cats.get(pno) or []
        best = None
        for cn in cat_nos:
            c = cat_by_no.get(cn)
            if c is None:
                continue
            if best is None or (c["depth"], -c["sort_order"]) > (best["depth"], -best["sort_order"]):
                best = c
        category_no = best["category_no"] if best else ""
        category_path = best["path"] if best else ""
        path_names = best["path_names"] if best else []

        name = str(p.get("product_name") or "")
        opts = v.get("options")
        opt_summary = _opt_summary(opts)
        display_name = name + (f" / {opt_summary}" if opt_summary else "")
        qty = max(0, _int_or_none(v.get("quantity")) or 0)
        cafe24_qty = extract_variant_qty(v)  # 0.8.5: cafe24_qty 스냅샷(못 읽으면 None → 미연동 표시)
        use_inv = str(v.get("use_inventory") or "T")
        v_disp = str(v.get("display") or "T")
        v_sell = str(v.get("selling") or "T")
        p_disp = str(p.get("display") or "T")
        p_sell = str(p.get("selling") or "T")
        ict = str(v.get("inventory_control_type") or "")
        ds = str(v.get("display_soldout") or "")
        price = variant_sale_price(p, v)
        items.append(
            {
                "cafe24_product_no": pno,
                "cafe24_variant_code": vc,
                "cafe24_product_code": str(p.get("product_code") or ""),
                "product_name": name,
                "option_name": opt_summary,
                "display_name": display_name,
                "category_no": category_no,
                "category_path": category_path,
                "model": guess_model(name, path_names),
                "part_group": guess_part_group(name, path_names),
                "use_inventory": use_inv,
                "display_flag": v_disp,
                "selling_flag": v_sell,
                "quantity": qty,
                "cafe24_qty": cafe24_qty,
                "image_url": product_image_url(p),
                "current_price": price,
                "meta": {
                    "all_category_nos": cat_nos,
                    "options": opts,
                    "important_inventory": v.get("important_inventory"),
                    "inventory_control_type": ict,
                    "display_soldout": ds,
                    "safety_inventory": v.get("safety_inventory"),
                    "product_display": p_disp,
                    "product_selling": p_sell,
                    "variant_display": v_disp,
                    "variant_selling": v_sell,
                    "custom_variant_code": v.get("custom_variant_code") or "",
                    "image": v.get("image") or "",
                    "product_updated_date": p.get("updated_date"),
                },
            }
        )
    return items


# ---------------------------------------------------------------- 워커
class CatalogSyncWorker:
    """카페24 신상품·신규 옵션 자동 동기화 + 재고 수량 스냅샷 워커 (insert-only + cafe24_qty 스냅샷)."""

    def __init__(self, client, repo, settings, *, alerter=None) -> None:
        self.client = client
        self.repo = repo
        self.settings = settings
        self.alerter = alerter
        self._stopping = False
        self.last_run: datetime | None = None
        self.last_summary: dict[str, Any] = {}

    async def stop(self) -> None:
        self._stopping = True

    async def run(self) -> None:
        initial = max(0.0, float(getattr(self.settings, "fc_catalog_sync_initial_delay_sec", 30)))
        total = initial
        while total > 0 and not self._stopping:
            step = min(5.0, total)
            await asyncio.sleep(step)
            total -= step
        while not self._stopping:
            try:
                await self.run_once()
            except Exception:  # noqa: BLE001 — 워커 하나의 실패가 서버에 영향을 주지 않게
                log.exception("catalog sync failed")
            interval = max(60, int(getattr(self.settings, "fc_catalog_sync_interval_sec", 600)))
            slept = 0.0
            while slept < interval and not self._stopping:
                step = min(30.0, interval - slept)
                await asyncio.sleep(step)
                slept += step

    async def run_once(self, *, now: datetime | None = None, dry_run: bool = False) -> dict[str, Any]:
        """1회 동기화. dry_run=True 면 DB 에 쓰지 않고 계획만 돌려준다(검증용)."""
        now = now or datetime.now(timezone.utc)
        summary: dict[str, Any] = {
            "ok": False,
            "products": 0,
            "variants": 0,
            "existing": 0,
            "added": 0,
            "added_skus": [],
            "categories_added": 0,
            "skipped_blank": 0,
            "qty_synced": 0,
            "qty_changed": 0,
            "qty_unchanged": 0,
            "qty_skipped": 0,
            "errors": 0,
            "at": now.isoformat(),
        }
        try:
            products = await fetch_all_products(self.client)
            summary["products"] = len(products)

            variants_by_product: dict[str, list[dict[str, Any]]] = {}
            for p in products:
                pno = str(p.get("product_no") or "")
                variants_by_product[pno] = await fetch_product_variants(self.client, p)

            existing_codes = await self.repo.catalog_variant_codes()
            new_entries, stats = filter_new_variants(products, variants_by_product, existing_codes)
            summary["variants"] = stats["variants"]
            summary["existing"] = stats["existing"]
            summary["skipped_blank"] = stats["skipped_blank"]

            # 0.8.5: 같은 GET 응답의 variant.quantity → fc_items.cafe24_qty · cafe24_qty_synced_at 만 갱신.
            #   0.8.6: 값이 실제로 바뀐 품목만 UPDATE(IS DISTINCT FROM 가드) — qty_synced=확인된 수, qty_changed=갱신 수, qty_unchanged=생략 수.
            #   기존 품목부터 먼저 갱신하므로 qty_changed 는 이번에 새로 INSERT 되는 품목을 포함하지 않는다.
            #   fc_item_stock(바코드/시리얼/미부착 내부 버킷)은 건드리지 않는다.
            qty_rows, qty_skipped = collect_variant_quantities(products, variants_by_product)
            summary["qty_skipped"] = qty_skipped
            if dry_run:
                summary["qty_planned"] = len(qty_rows)
            elif qty_rows:
                qres = await self.repo.update_cafe24_quantities(qty_rows) or {}
                summary["qty_synced"] = int(qres.get("synced") or 0)
                summary["qty_changed"] = int(qres.get("changed") or 0)
                summary["qty_unchanged"] = int(qres.get("unchanged") or 0)

            if not new_entries:
                # 신규 0개 → 신상품 INSERT 없음 · 카페24 재고 스냅샷만 갱신하고 종료(로그도 남기지 않는다)
                summary["ok"] = True
                self.last_run = now
                self.last_summary = summary
                return summary

            # 신규 품목이 속한 상품의 카테고리 번호 — 상품 상세(GET, 읽기 전용)
            prod_cats = await fetch_product_category_nos(
                self.client, sorted({e["product_no"] for e in new_entries})
            )

            db_cats = await self.repo.fc_categories_all()
            cat_by_no: dict[str, dict[str, Any]] = {}
            for row in db_cats:
                if row.get("category_no") in (None, ""):
                    continue
                c = category_from_db(row)
                cat_by_no[c["category_no"]] = c

            needed = {cn for nos in prod_cats.values() for cn in nos}
            missing = sorted(cn for cn in needed if cn not in cat_by_no)
            categories_to_insert: list[dict[str, Any]] = []
            if missing:
                api_cats = await fetch_all_categories(self.client)
                api_by_no = {
                    str(c.get("category_no")): category_from_api(c)
                    for c in api_cats
                    if c.get("category_no") not in (None, "")
                }
                for cn in missing:
                    c = api_by_no.get(cn)
                    if c is not None:
                        cat_by_no[cn] = c
                        categories_to_insert.append(
                            {k: v for k, v in c.items() if k != "path_names"}
                        )

            items = build_new_items(new_entries, prod_cats, cat_by_no)

            if dry_run:
                summary.update(
                    {
                        "ok": True,
                        "dry_run": True,
                        "planned": len(items),
                        "planned_items": [
                            {
                                "cafe24_variant_code": it["cafe24_variant_code"],
                                "cafe24_product_no": it["cafe24_product_no"],
                                "product_name": it["product_name"],
                                "display_name": it["display_name"],
                                "category_no": it["category_no"],
                                "category_path": it["category_path"],
                                "model": it["model"],
                                "part_group": it["part_group"],
                                "quantity": it["quantity"],
                                "cafe24_qty": it.get("cafe24_qty"),
                                "image_url": it["image_url"],
                                "current_price": float(it["current_price"]) if it["current_price"] is not None else None,
                            }
                            for it in items
                        ],
                        "categories_to_add": [c["category_no"] for c in categories_to_insert],
                    }
                )
                self.last_run = now
                self.last_summary = summary
                return summary

            added = await self.repo.insert_catalog_items(categories_to_insert, items)
            added_skus = [str(a["sku"]) for a in added]
            summary["ok"] = True
            summary["added"] = len(added)
            summary["added_skus"] = added_skus
            summary["categories_added"] = len(categories_to_insert)
            summary["conflicts"] = max(0, len(items) - len(added))
            summary["added_items"] = [
                {
                    "sku": str(a.get("sku") or ""),
                    "cafe24_variant_code": str(a.get("cafe24_variant_code") or ""),
                    "cafe24_product_no": str(a.get("cafe24_product_no") or ""),
                    "product_name": str(a.get("product_name") or ""),
                    "quantity": int(a.get("quantity") or 0),
                }
                for a in added
            ]
            if added or categories_to_insert:
                await self.repo.log(
                    LogEntry(
                        direction="SYSTEM",
                        action="CATALOG_SYNC",
                        status="OK",
                        platform="CAFE24",
                        store_id=str(getattr(getattr(self.settings, "cafe24", None), "store_id", "") or ""),
                        message=(
                            f"신상품 자동 반영: {len(added)}개 · sku={','.join(added_skus) or '-'} · "
                            f"카테고리 추가 {len(categories_to_insert)}개 · "
                            f"전체 품목 {stats['variants']}개(기존 {stats['existing']})"
                        ),
                    )
                )
        except Exception as exc:  # noqa: BLE001
            log.exception("catalog sync failed")
            summary["ok"] = False
            summary["errors"] = int(summary.get("errors") or 0) + 1
            summary["error"] = str(exc)[:300]
            try:
                await self.repo.log(
                    LogEntry(
                        direction="SYSTEM",
                        action="CATALOG_SYNC",
                        status="WARN",
                        platform="CAFE24",
                        message=f"신상품 자동 동기화 실패: {str(exc)[:300]}",
                    )
                )
            except Exception:  # noqa: BLE001
                log.warning("catalog sync 실패 로그 기록 실패")

        self.last_run = now
        self.last_summary = summary
        return summary
