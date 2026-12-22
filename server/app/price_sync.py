"""카페24 읽기 전용 가격 동기화 (fixcon-sync 0.6.0 · 007).

- 현재 판매가: GET /products?embed=variants (읽기 전용)
    fc_items.current_price = product.price + variant.additional_amount
- 주문 당시 가격: 카페24 주문 품목의 product_price / option_price / payment_amount
    fc_order_items.unit_price / option_price / payment_price
- 카페24 쓰기(PUT/POST)는 하지 않는다. DB(픽스콘 Supabase)만 갱신한다.
- 일일 워커(PriceSyncWorker)가 현재 판매가 동기화 + 아직 가격이 없는 주문 품목 백필을 수행한다.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any

from .models import LogEntry
from .parsers import parse_cafe24_order

log = logging.getLogger("fixcon.price_sync")


def to_decimal(value: Any) -> Decimal | None:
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


def _f(value: Decimal | None) -> float | None:
    return float(value) if value is not None else None


def variant_sale_price(product: dict[str, Any], variant: dict[str, Any]) -> Decimal | None:
    """품목 실제 판매가 = 상품 판매가(product.price) + 옵션 추가금(variant.additional_amount)."""
    base = to_decimal(product.get("price"))
    if base is None:
        return None
    extra = to_decimal(variant.get("additional_amount")) or Decimal("0")
    return (base + extra).quantize(Decimal("0.01"))


def collect_variant_prices(products: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """GET /products?embed=variants 결과 → [{cafe24_variant_code, current_price}] + 통계."""
    rows: list[dict[str, Any]] = []
    stats = {"variants": 0, "blank_code": 0, "no_price": 0, "with_additional": 0, "products": len(products)}
    for p in products or []:
        if not isinstance(p, dict):
            continue
        for v in p.get("variants") or []:
            if not isinstance(v, dict):
                continue
            stats["variants"] += 1
            code = str(v.get("variant_code") or "").strip()
            if not code:
                stats["blank_code"] += 1
                continue
            price = variant_sale_price(p, v)
            if price is None:
                stats["no_price"] += 1
                continue
            extra = to_decimal(v.get("additional_amount")) or Decimal("0")
            if extra != 0:
                stats["with_additional"] += 1
            rows.append({"cafe24_variant_code": code, "current_price": float(price)})
    return rows, stats


async def sync_item_prices(client, repo) -> dict[str, Any]:
    """카페24 본점 상품·품목 현재 판매가 → fc_items.current_price (읽기 전용 GET)."""
    products: list[dict[str, Any]] = []
    offset = 0
    for _ in range(200):  # 상한 20,000상품
        page = await client.list_products(limit=100, offset=offset, embed="variants")
        products.extend(page or [])
        if len(page or []) < 100:
            break
        offset += 100
    rows, stats = collect_variant_prices(products)
    updated = 0
    for i in range(0, len(rows), 500):
        updated += int(await repo.apply_item_prices(rows[i : i + 500]) or 0)
    total_row = await repo.fetchrow(
        "select count(*) as total, count(current_price) as priced from public.fc_items"
    )
    total = int(total_row["total"]) if total_row is not None else None
    priced = int(total_row["priced"]) if total_row is not None else None
    return {
        "ok": True,
        **stats,
        "variants_priced": len(rows),
        "updated": updated,
        "items_total": total,
        "items_priced": priced,
        "at": datetime.now(timezone.utc).isoformat(),
    }


async def backfill_order_prices(
    client, repo, *, limit: int | None = None, only_missing: bool = True
) -> dict[str, Any]:
    """기존 주문(들)을 카페24에서 읽기 전용으로 다시 조회해 fc_order_items 가격을 채운다."""
    where = ""
    if only_missing:
        where = "where oi.unit_price is null and oi.option_price is null and oi.payment_price is null"
    sql = (
        "select oi.order_id, count(*) as items "
        "from public.fc_order_items oi "
        f"{where} "
        "group by oi.order_id order by oi.order_id desc"
    )
    if limit is not None:
        sql += f" limit {int(limit)}"
    rows = await repo.fetch(sql)
    order_ids = [r["order_id"] for r in rows]
    summary: dict[str, Any] = {
        "ok": True,
        "orders": len(order_ids),
        "orders_with_prices": 0,
        "updated_items": 0,
        "empty_orders": 0,
        "errors": 0,
        "error_samples": [],
    }
    for oid in order_ids:
        try:
            payload = await client.get_order(str(oid))
            order = parse_cafe24_order(payload, store_id="FIXCON_CAFE24") or {}
            items = order.get("items") or []
            priced = [
                {
                    "order_item_id": it["order_item_id"],
                    "unit_price": _f(it.get("unit_price")),
                    "option_price": _f(it.get("option_price")),
                    "payment_price": _f(it.get("payment_price")),
                }
                for it in items
                if it.get("order_item_id")
            ]
            if not priced:
                summary["empty_orders"] += 1
                continue
            n = await repo.update_order_item_prices(str(oid), priced)
            summary["updated_items"] += int(n or 0)
            summary["orders_with_prices"] += 1
        except Exception as exc:  # noqa: BLE001 — 주문 1건 실패가 전체를 막지 않는다
            summary["errors"] += 1
            if len(summary["error_samples"]) < 5:
                summary["error_samples"].append(f"{oid}: {exc}"[:200])
    summary["at"] = datetime.now(timezone.utc).isoformat()
    return summary


class PriceSyncWorker:
    """일일 가격 동기화 워커 — 현재 판매가(품목) 동기화 + 가격 없는 주문 품목 백필."""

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
        initial = float(getattr(self.settings, "fc_price_sync_initial_delay_sec", 900))
        total = initial
        while total > 0 and not self._stopping:
            step = min(5.0, total)
            await asyncio.sleep(step)
            total -= step
        while not self._stopping:
            try:
                await self.run_once()
            except Exception:  # noqa: BLE001
                log.exception("price sync failed")
            interval = max(300, int(getattr(self.settings, "fc_price_sync_interval_sec", 86400)))
            slept = 0.0
            while slept < interval and not self._stopping:
                step = min(30.0, interval - slept)
                await asyncio.sleep(step)
                slept += step

    async def run_once(self, *, now: datetime | None = None, include_order_backfill: bool = True) -> dict[str, Any]:
        now = now or datetime.now(timezone.utc)
        res: dict[str, Any] = await sync_item_prices(self.client, self.repo)
        if include_order_backfill:
            try:
                res["order_backfill"] = await backfill_order_prices(self.client, self.repo, only_missing=True)
            except Exception as exc:  # noqa: BLE001
                res["order_backfill"] = {"ok": False, "error": str(exc)[:200]}
        self.last_run = now
        self.last_summary = res
        ob = res.get("order_backfill") or {}
        await self.repo.log(
            LogEntry(
                direction="SYSTEM",
                action="PRICE_SYNC",
                status="OK" if not res.get("errors") else "WARN",
                message=(
                    f"가격 동기화: 품목 {res.get('updated')}/{res.get('items_total')} "
                    f"(품목 {res.get('variants_priced')}개·옵션추가금 {res.get('with_additional')}개) · "
                    f"주문 품목 백필 {ob.get('updated_items', 0)}건/{ob.get('orders', 0)}주문"
                ),
            )
        )
        return res
