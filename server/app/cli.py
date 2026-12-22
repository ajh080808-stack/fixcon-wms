"""fixcon-sync CLI.

사용:
  python -m app.cli probe [--out /opt/fixcon-sync/probe/cafe24_snapshot.json] [--concurrency 8]
  python -m app.cli initial-load --snapshot <json> --dry-run
  python -m app.cli initial-load --snapshot <json> --apply [--batch 200]
  python -m app.cli sync-images   # 카페24 상품 대표 썸네일 → fc_items.image_url (GET 읽기 전용)
  python -m app.cli sync-prices   # 카페24 현재 판매가(상품 price + 옵션 additional_amount) → fc_items.current_price (GET 읽기 전용)
  python -m app.cli backfill-order-prices [--all] [--limit N]  # 기존 주문 품목 당시 가격 → fc_order_items (GET 읽기 전용)
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

from .initial_load import run_from_snapshot
from .probe import collect, summarize


def _default_snapshot_path() -> str:
    from datetime import datetime, timedelta, timezone

    ts = datetime.now(timezone(timedelta(hours=9))).strftime("%Y%m%d_%H%M%S")
    return f"/opt/fixcon-sync/probe/cafe24_snapshot_{ts}.json"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="fixcon-sync")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_probe = sub.add_parser("probe", help="카페24 읽기 전용 수집(카테고리·상품·품목·주문 패턴)")
    p_probe.add_argument("--out", default=None)
    p_probe.add_argument("--concurrency", type=int, default=8)

    p_load = sub.add_parser("initial-load", help="스냅샷을 fixcon-wms DB 에 초기 적재")
    p_load.add_argument("--snapshot", required=True)
    g = p_load.add_mutually_exclusive_group(required=True)
    g.add_argument("--dry-run", action="store_true")
    g.add_argument("--apply", action="store_true")
    p_load.add_argument("--batch", type=int, default=200)

    sub.add_parser("sync-images", help="카페24 상품 대표 썸네일 URL 을 fc_items.image_url 로 반영")
    sub.add_parser("sync-prices", help="카페24 현재 판매가 → fc_items.current_price 반영(읽기 전용)")
    p_bop = sub.add_parser("backfill-order-prices", help="기존 주문 품목의 당시 가격 → fc_order_items 반영(읽기 전용)")
    p_bop.add_argument("--all", action="store_true", help="가격이 이미 있는 주문도 다시 읽어 갱신")
    p_bop.add_argument("--limit", type=int, default=None, help="최대 주문 건수")
    p_rc = sub.add_parser("recheck-active", help="활성 주문 카페24 상태 즉시 재조회·자동 마감")
    p_rc.add_argument("--limit", type=int, default=100)

    args = ap.parse_args(argv)

    if args.cmd == "recheck-active":
        res = asyncio.run(recheck_active_orders(limit=args.limit))
        print(json.dumps(res, ensure_ascii=False, indent=1))
        return 0

    if args.cmd == "sync-images":
        res = asyncio.run(sync_item_images())
        print(json.dumps(res, ensure_ascii=False, indent=1))
        return 0

    if args.cmd == "sync-prices":
        res = asyncio.run(sync_prices())
        print(json.dumps(res, ensure_ascii=False, indent=1))
        return 0

    if args.cmd == "backfill-order-prices":
        res = asyncio.run(backfill_order_prices_cli(only_missing=not args.all, limit=args.limit))
        print(json.dumps(res, ensure_ascii=False, indent=1))
        return 0

    if args.cmd == "probe":
        path = args.out or _default_snapshot_path()
        snap = asyncio.run(collect(path))
        summary, md = summarize(snap)
        summary_path = str(Path(path).with_suffix(".summary.json"))
        md_path = str(Path(path).with_suffix(".summary.md"))
        Path(summary_path).write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
        Path(md_path).write_text(md, encoding="utf-8")
        print(f"[probe] snapshot: {path}")
        print(f"[probe] summary : {summary_path}")
        print(f"[probe] report  : {md_path}")
        print(md)
        return 0

    if args.cmd == "initial-load":
        dry_run = bool(args.dry_run)
        res = asyncio.run(run_from_snapshot(args.snapshot, dry_run=dry_run, batch_size=args.batch))
        print(json.dumps(res, ensure_ascii=False, indent=1))
        return 0
    return 1




async def sync_item_images() -> dict:
    """카페24 GET /products?embed=variants → fc_items.image_url 백필/신규 반영 (읽기 전용)."""
    import httpx

    from .channels.cafe24 import Cafe24Auth, Cafe24Client
    from .config import load_settings
    from .db.postgres import PgRepository
    from .probe import product_image_url

    settings = load_settings("/opt/fixcon-sync/server/.env")
    repo = PgRepository(settings.database_url)
    await repo.connect()
    try:
        async with httpx.AsyncClient(timeout=30.0) as http:
            auth = Cafe24Auth(settings.cafe24, http, repo)
            await auth.load()
            client = Cafe24Client(settings.cafe24, http, auth)
            products: list[dict] = []
            offset = 0
            for _ in range(200):
                page = await client.list_products(limit=100, offset=offset, embed="variants")
                products.extend(page)
                if len(page) < 100:
                    break
                offset += 100
        payload: list[dict] = []
        no_variant = 0
        no_image = 0
        blank_variant = 0
        for p in products:
            url = product_image_url(p)
            variants = p.get("variants") or []
            if not variants:
                no_variant += 1
                continue
            if not url:
                no_image += 1
            for v in variants:
                vc = str(v.get("variant_code") or "").strip()
                if not vc:
                    blank_variant += 1
                    continue
                payload.append({"cafe24_variant_code": vc, "image_url": url})
        updated = 0
        skipped = 0
        for i in range(0, len(payload), 500):
            res = await repo.rpc("fc_apply_item_images", json.dumps(payload[i : i + 500], ensure_ascii=False))
            updated += int((res or {}).get("updated") or 0)
            skipped += int((res or {}).get("skipped") or 0)
        count = await repo.pool.fetchval(
            "select count(*) filter (where coalesce(image_url,'') <> '') from public.fc_items"
        )
        total = await repo.pool.fetchval("select count(*) from public.fc_items")
        return {
            "ok": True, "products": len(products), "variants": len(payload),
            "no_variant_products": no_variant, "no_image_products": no_image,
            "blank_variant_codes": blank_variant,
            "updated": updated, "skipped": skipped,
            "items_with_image": int(count or 0), "items_total": int(total or 0),
        }
    finally:
        await repo.close()


async def recheck_active_orders(limit: int = 100) -> dict:
    import httpx

    from .channels.cafe24 import Cafe24Auth, Cafe24Client
    from .config import load_settings
    from .db.postgres import PgRepository
    from .ledger import Ledger
    from .pollers import Cafe24Poller

    settings = load_settings("/opt/fixcon-sync/server/.env")
    repo = PgRepository(settings.database_url)
    await repo.connect()
    try:
        async with httpx.AsyncClient(timeout=30.0) as http:
            auth = Cafe24Auth(settings.cafe24, http, repo)
            await auth.load()
            client = Cafe24Client(settings.cafe24, http, auth)
            ledger = Ledger(repo, settings)
            poller = Cafe24Poller(client, ledger, repo, settings)
            return await poller.recheck_active(force=True, limit=limit)
    finally:
        await repo.close()


async def sync_prices() -> dict:
    """카페24 GET /products?embed=variants → fc_items.current_price (읽기 전용)."""
    import httpx

    from .channels.cafe24 import Cafe24Auth, Cafe24Client
    from .config import load_settings
    from .db.postgres import PgRepository
    from .price_sync import sync_item_prices

    settings = load_settings("/opt/fixcon-sync/server/.env")
    repo = PgRepository(settings.database_url)
    await repo.connect()
    try:
        async with httpx.AsyncClient(timeout=30.0) as http:
            auth = Cafe24Auth(settings.cafe24, http, repo)
            await auth.load()
            client = Cafe24Client(settings.cafe24, http, auth)
            return await sync_item_prices(client, repo)
    finally:
        await repo.close()


async def backfill_order_prices_cli(*, only_missing: bool = True, limit: int | None = None) -> dict:
    """기존 주문을 카페24 GET /orders/{id} 로 다시 읽어 fc_order_items 가격 백필(읽기 전용)."""
    import httpx

    from .channels.cafe24 import Cafe24Auth, Cafe24Client
    from .config import load_settings
    from .db.postgres import PgRepository
    from .price_sync import backfill_order_prices

    settings = load_settings("/opt/fixcon-sync/server/.env")
    repo = PgRepository(settings.database_url)
    await repo.connect()
    try:
        async with httpx.AsyncClient(timeout=30.0) as http:
            auth = Cafe24Auth(settings.cafe24, http, repo)
            await auth.load()
            client = Cafe24Client(settings.cafe24, http, auth)
            return await backfill_order_prices(client, repo, only_missing=only_missing, limit=limit)
    finally:
        await repo.close()


if __name__ == "__main__":
    sys.exit(main())
