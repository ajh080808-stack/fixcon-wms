"""카페24 응답 모양 확인용 읽기 전용 스크립트(1회성).

GET 만 호출한다. 응답 필드 이름·품목 embed 동작·주문 상태/배송사 필드 모양을 본다.
"""
from __future__ import annotations

import asyncio
import json
import sys
from datetime import datetime, timedelta, timezone

import httpx

from app.channels.cafe24 import Cafe24Auth, Cafe24Client
from app.config import load_settings
from app.db.postgres import PgRepository


def dump(label, obj, limit=2600):
    print(f"\n=== {label} ===")
    print(json.dumps(obj, ensure_ascii=False, default=str)[:limit])


async def main() -> None:
    s = load_settings("/opt/fixcon-sync/server/.env")
    repo = PgRepository(s.database_url)
    await repo.connect()
    try:
        async with httpx.AsyncClient(timeout=60.0) as http:
            auth = Cafe24Auth(s.cafe24, http, repo)
            client = Cafe24Client(s.cafe24, http, auth)
            cats = await client.list_categories(limit=100)
            dump("categories count+sample", {"n": len(cats), "kinds": sorted({c.get("category_depth") for c in cats}), "sample": cats[:2]}, 3000)
            print("category keys:", sorted(cats[0].keys()) if cats else [])
            prods = await client.list_products(limit=2)
            print("product keys:", sorted(prods[0].keys()) if prods else [])
            dump("product[0]", prods[0] if prods else None, 4000)
            if prods:
                pno = str(prods[0]["product_no"])
                vars_ = await client.list_variants(pno, limit=100)
                dump(f"variants of {pno} (n={len(vars_)})", vars_[:2], 3000)
                if vars_:
                    print("variant keys:", sorted(vars_[0].keys()))
                    vc = vars_[0].get("variant_code")
                    inv = await client.get_variant_inventory_detail(pno, str(vc))
                    dump("inventory detail", inv, 2000)
            prods_ev = await client.list_products(limit=1, embed="variants")
            print("embed=variants has variants?:", bool(prods_ev and prods_ev[0].get("variants")), "len", len(prods_ev[0].get("variants") or []) if prods_ev else 0)
            if prods_ev:
                dump("embed=variants first variant", (prods_ev[0].get("variants") or [None])[0], 1500)
                print("embed keys sample:", sorted(prods_ev[0].keys()))
            # 주문: 최근 3일 전체 + 배송준비중(N20) 상태
            now = datetime.now(timezone(timedelta(hours=9)))
            start = now - timedelta(days=3)
            orders = await client.list_orders(start, now, limit=100, date_type="order_date")
            dump("orders last 3d", {"n": len(orders), "statuses": sorted({str(o.get('order_status')) for o in orders}), "sample0": orders[0] if orders else None}, 3500)
            if orders:
                print("order keys:", sorted(orders[0].keys()))
                it = (orders[0].get("items") or [None])[0]
                print("item keys:", sorted(it.keys()) if it else [])
                rc = (orders[0].get("receivers") or [None])[0]
                print("receiver keys:", sorted(rc.keys()) if rc else [])
            # 배송준비중 상태 필터 시도
            for st in ("N20", "N10", "N21", "N22"):
                try:
                    oo = await client.list_orders(start - timedelta(days=27), now, limit=100, date_type="order_date", order_status=st)
                    print(f"order_status={st}: {len(oo)}")
                except Exception as exc:  # noqa: BLE001
                    print(f"order_status={st} 실패: {exc}")
    finally:
        await repo.close()


if __name__ == "__main__":
    asyncio.run(main())
