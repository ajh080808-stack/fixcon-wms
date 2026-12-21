"""카페24 주문·카테고리 필드 모양 확인(1회성, 읽기 전용)."""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

import httpx

from app.channels.cafe24 import Cafe24Auth, Cafe24Client
from app.config import load_settings
from app.db.postgres import PgRepository


async def main() -> None:
    s = load_settings("/opt/fixcon-sync/server/.env")
    repo = PgRepository(s.database_url)
    await repo.connect()
    try:
        async with httpx.AsyncClient(timeout=60.0) as http:
            auth = Cafe24Auth(s.cafe24, http, repo)
            client = Cafe24Client(s.cafe24, http, auth)
            now = datetime.now(timezone(timedelta(hours=9)))
            start = now - timedelta(days=1)
            orders = await client.list_orders(start, now, limit=100, date_type="order_date")
            print("orders 1d:", len(orders))
            o = orders[0]
            it = (o.get("items") or [{}])[0]
            rc = (o.get("receivers") or [{}])[0]
            print("order keys:", sorted(o.keys()))
            print("item keys:", sorted(it.keys()))
            print("receiver keys:", sorted(rc.keys()))
            print("order shipping fields:", {k: o.get(k) for k in ("shipping_status", "shipping_type", "wished_carrier_id", "wished_carrier_name", "order_status", "paid", "canceled", "order_date", "payment_date")})
            print("item status fields:", {k: it.get(k) for k in ("order_item_code", "variant_code", "product_no", "quantity", "order_status", "status", "canceled_quantity", "shipped_quantity", "claim_code", "claim_quantity")})
            print("receiver sample:", {k: rc.get(k) for k in ("name", "phone", "cellphone", "zipcode", "address1", "address2", "shipping_message", "receiver_name", "receiver_phone", "receiver_zipcode", "receiver_address1", "receiver_address2", "receiver_shipping_message")})
            for st in ("N00", "N10", "N20", "N21", "N22", "N30"):
                try:
                    oo = await client.list_orders(now - timedelta(days=30), now, limit=100, date_type="order_date", order_status=st)
                    ship = {}
                    for x in oo:
                        key = (x.get("wished_carrier_name") or "무지정") + "/" + str(x.get("shipping_type"))
                        ship[key] = ship.get(key, 0) + 1
                    print(f"order_status={st}: orders={len(oo)} carriers={ship}")
                except Exception as exc:  # noqa: BLE001
                    print(f"order_status={st} 실패: {exc}")
            # 상품 상세에 분류가 있는지
            try:
                resp = await client._request("GET", "/products/2163")
                body = resp.json()
                res = body.get("product") or body.get("resource") or body
                print("product 2163 detail keys has categories?:", [k for k in (res or {}).keys() if "categor" in k.lower()], "mains" in [k.lower() for k in (res or {}).keys()])
                print("categories sample:", json.dumps(res.get("categories") or res.get("category") or None, ensure_ascii=False)[:800])
            except Exception as exc:  # noqa: BLE001
                print("product detail 실패", exc)
            # 카테고리 전체 수
            cats = []
            off = 0
            while True:
                page = await client.list_categories(limit=100, offset=off)
                cats += page
                if len(page) < 100:
                    break
                off += 100
            print("total categories:", len(cats), "depths:", {d: sum(1 for c in cats if c.get("category_depth") == d) for d in (1, 2, 3, 4)})
            print("root categories:", [(c["category_no"], c["category_name"]) for c in cats if c.get("category_depth") == 1])
    finally:
        await repo.close()


if __name__ == "__main__":
    asyncio.run(main())
