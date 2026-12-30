"""fixcon-wms PostgreSQL(Supabase) 저장소.

서버는 DATABASE_URL(postgres 역할, security definer 함수 소유자)로 직접 연결한다.
- OAuth 토큰(oauth_tokens) 저장/조회, sync_logs 기록
- 주문·주문품목 업서트, 시리얼 RPC 호출
- 재고 outbox, 발송처리 잡, 반품 큐, 일일 대조, WMS 사용자 권한 조회
"""
from __future__ import annotations

import json
from decimal import Decimal, InvalidOperation
from typing import Any

import asyncpg

from ..models import LogEntry, Platform, TokenRecord


def jsonable(value: Any) -> Any:
    return json.dumps(value if value is not None else {}, ensure_ascii=False, default=str)


def _numeric(value: Any) -> Decimal | None:
    if value is None:
        return None
    if isinstance(value, Decimal):
        return value
    try:
        return Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None


def _decode_json(value: Any) -> Any:
    if value is None or isinstance(value, (dict, list, bool, int, float)):
        return value
    try:
        return json.loads(value)
    except Exception:
        return value


class PgRepository:
    """v0.8.1(2026-12-24, DB 016): upsert_order · upsert_order_items 는 ON CONFLICT DO UPDATE 에
    WHERE ... IS DISTINCT FROM 가드를 둬서 변경 없는 행은 UPDATE(updated_at·last_synced_at)를 만들지 않는다.
    (20초 폴러가 같은 220행을 반복 인제스트하며 WAL 을 태우던 것을 줄인다 — 값이 바뀐 행만 갱신)"""

    def __init__(self, dsn: str) -> None:
        self.dsn = dsn
        self._pool: asyncpg.Pool | None = None

    async def connect(self) -> None:
        if self._pool is None:
            self._pool = await asyncpg.create_pool(
                self.dsn, min_size=1, max_size=5, command_timeout=30
            )

    @property
    def pool(self) -> asyncpg.Pool:
        if self._pool is None:
            raise RuntimeError("DB 연결이 없습니다")
        return self._pool

    async def close(self) -> None:
        if self._pool is not None:
            await self._pool.close()
            self._pool = None

    async def ping(self) -> bool:
        row = await self.pool.fetchrow("select 1 as ok")
        return bool(row and row["ok"] == 1)

    # ------------------------------------------------------------ OAuth 토큰
    async def load_token(self, store_id: str) -> TokenRecord | None:
        row = await self.pool.fetchrow(
            "select * from public.oauth_tokens where store_id = $1", store_id
        )
        if row is None:
            return None
        return TokenRecord(
            store_id=row["store_id"],
            platform=Platform(row["platform"]),
            access_token=row["access_token"] or "",
            refresh_token=row["refresh_token"],
            token_type=row["token_type"] or "Bearer",
            scopes=tuple(row["scopes"] or ()),
            expires_at=row["expires_at"],
            refresh_expires_at=row["refresh_expires_at"],
            issued_at=row["issued_at"],
            last_error=row["last_error"],
        )

    async def save_token(self, record: TokenRecord) -> None:
        await self.pool.execute(
            """
            insert into public.oauth_tokens
                (store_id, platform, access_token, refresh_token, token_type, scopes,
                 expires_at, refresh_expires_at, issued_at, last_error, updated_at)
            values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
            on conflict (store_id) do update set
                platform = excluded.platform,
                access_token = excluded.access_token,
                refresh_token = excluded.refresh_token,
                token_type = excluded.token_type,
                scopes = excluded.scopes,
                expires_at = excluded.expires_at,
                refresh_expires_at = excluded.refresh_expires_at,
                issued_at = excluded.issued_at,
                last_error = excluded.last_error,
                updated_at = now()
            """,
            record.store_id,
            record.platform.value,
            record.access_token,
            record.refresh_token,
            record.token_type,
            list(record.scopes),
            record.expires_at,
            record.refresh_expires_at,
            record.issued_at,
            record.last_error,
        )

    # ------------------------------------------------------------ 주문·주문품목
    async def upsert_order(self, order: dict[str, Any]) -> None:
        await self.pool.execute(
            """
            insert into public.fc_orders (
              order_id, store_id, member_id, buyer_name, receiver_name, receiver_phone,
              receiver_phone_raw, receiver_zip, receiver_address, receiver_address_norm,
              shipping_memo, ordered_at, paid, paid_at, canceled, order_status_summary,
              order_place_id, market_id, total_qty, merge_group_key, merge_key_kind, merge_hold,
              carrier_code, carrier_name, carrier_kind, raw, last_synced_at, updated_at
            ) values (
              $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
              $23,$24,$25,$26::jsonb, now(), now()
            )
            on conflict (order_id) do update set
              member_id = coalesce(excluded.member_id, public.fc_orders.member_id),
              buyer_name = coalesce(excluded.buyer_name, public.fc_orders.buyer_name),
              receiver_name = excluded.receiver_name,
              receiver_phone = excluded.receiver_phone,
              receiver_phone_raw = excluded.receiver_phone_raw,
              receiver_zip = excluded.receiver_zip,
              receiver_address = excluded.receiver_address,
              receiver_address_norm = excluded.receiver_address_norm,
              shipping_memo = excluded.shipping_memo,
              ordered_at = excluded.ordered_at,
              paid = excluded.paid,
              paid_at = coalesce(excluded.paid_at, public.fc_orders.paid_at),
              canceled = excluded.canceled,
              order_status_summary = excluded.order_status_summary,
              order_place_id = excluded.order_place_id,
              market_id = excluded.market_id,
              total_qty = excluded.total_qty,
              merge_group_key = excluded.merge_group_key,
              merge_key_kind = excluded.merge_key_kind,
              merge_hold = excluded.merge_hold,
              carrier_code = excluded.carrier_code,
              carrier_name = excluded.carrier_name,
              carrier_kind = excluded.carrier_kind,
              raw = excluded.raw,
              last_synced_at = now(),
              updated_at = now()
            where coalesce(excluded.member_id, public.fc_orders.member_id) is distinct from public.fc_orders.member_id
               or coalesce(excluded.buyer_name, public.fc_orders.buyer_name) is distinct from public.fc_orders.buyer_name
               or excluded.receiver_name is distinct from public.fc_orders.receiver_name
               or excluded.receiver_phone is distinct from public.fc_orders.receiver_phone
               or excluded.receiver_phone_raw is distinct from public.fc_orders.receiver_phone_raw
               or excluded.receiver_zip is distinct from public.fc_orders.receiver_zip
               or excluded.receiver_address is distinct from public.fc_orders.receiver_address
               or excluded.receiver_address_norm is distinct from public.fc_orders.receiver_address_norm
               or excluded.shipping_memo is distinct from public.fc_orders.shipping_memo
               or excluded.ordered_at is distinct from public.fc_orders.ordered_at
               or excluded.paid is distinct from public.fc_orders.paid
               or coalesce(excluded.paid_at, public.fc_orders.paid_at) is distinct from public.fc_orders.paid_at
               or excluded.canceled is distinct from public.fc_orders.canceled
               or excluded.order_status_summary is distinct from public.fc_orders.order_status_summary
               or excluded.order_place_id is distinct from public.fc_orders.order_place_id
               or excluded.market_id is distinct from public.fc_orders.market_id
               or excluded.total_qty is distinct from public.fc_orders.total_qty
               or excluded.merge_group_key is distinct from public.fc_orders.merge_group_key
               or excluded.merge_key_kind is distinct from public.fc_orders.merge_key_kind
               or excluded.merge_hold is distinct from public.fc_orders.merge_hold
               or excluded.carrier_code is distinct from public.fc_orders.carrier_code
               or excluded.carrier_name is distinct from public.fc_orders.carrier_name
               or excluded.carrier_kind is distinct from public.fc_orders.carrier_kind
               or excluded.raw is distinct from public.fc_orders.raw
            """,
            order["order_id"], order["store_id"], order.get("member_id"), order.get("buyer_name"),
            order.get("receiver_name") or "", order.get("receiver_phone") or "",
            order.get("receiver_phone_raw") or "", order.get("receiver_zip") or "",
            order.get("receiver_address") or "", order.get("receiver_address_norm") or "",
            order.get("shipping_memo") or "", order["ordered_at"], order.get("paid") or "",
            order.get("paid_at"), bool(order.get("canceled")), order.get("order_status_summary") or "",
            order.get("order_place_id"), order.get("market_id"), int(order.get("total_qty") or 0),
            order.get("merge_group_key"), order.get("merge_key_kind"), bool(order.get("merge_hold")),
            order.get("carrier_code") or "", order.get("carrier_name") or "",
            order.get("carrier_kind") or "ROGEN", jsonable(order.get("raw")),
        )

    async def upsert_order_items(self, items: list[dict[str, Any]]) -> int:
        count = 0
        for it in items:
            await self.pool.execute(
                """
                insert into public.fc_order_items (
                  order_item_id, order_id, sku, cafe24_product_no, cafe24_variant_code,
                  product_name, option_name, ordered_qty, canceled_qty, cafe24_item_status,
                  claim_code, claim_quantity, unmapped, carrier_code, carrier_name,
                  unit_price, option_price, payment_price, updated_at
                ) values (
                  $1, $2,
                  (select sku from public.fc_items where cafe24_variant_code = $3),
                  $4, $3, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now()
                )
                on conflict (order_item_id) do update set
                  sku = coalesce(excluded.sku, public.fc_order_items.sku),
                  cafe24_product_no = excluded.cafe24_product_no,
                  cafe24_variant_code = excluded.cafe24_variant_code,
                  product_name = excluded.product_name,
                  option_name = excluded.option_name,
                  ordered_qty = excluded.ordered_qty,
                  canceled_qty = excluded.canceled_qty,
                  cafe24_item_status = excluded.cafe24_item_status,
                  claim_code = case when excluded.claim_code <> '' then excluded.claim_code else public.fc_order_items.claim_code end,
                  claim_quantity = greatest(public.fc_order_items.claim_quantity, excluded.claim_quantity),
                  unmapped = excluded.sku is null and public.fc_order_items.sku is null,
                  carrier_code = case when excluded.carrier_code <> '' then excluded.carrier_code else public.fc_order_items.carrier_code end,
                  carrier_name = case when excluded.carrier_name <> '' then excluded.carrier_name else public.fc_order_items.carrier_name end,
                  unit_price = coalesce(excluded.unit_price, public.fc_order_items.unit_price),
                  option_price = coalesce(excluded.option_price, public.fc_order_items.option_price),
                  payment_price = coalesce(excluded.payment_price, public.fc_order_items.payment_price),
                  updated_at = now()
                where coalesce(excluded.sku, public.fc_order_items.sku) is distinct from public.fc_order_items.sku
                   or excluded.cafe24_product_no is distinct from public.fc_order_items.cafe24_product_no
                   or excluded.cafe24_variant_code is distinct from public.fc_order_items.cafe24_variant_code
                   or excluded.product_name is distinct from public.fc_order_items.product_name
                   or excluded.option_name is distinct from public.fc_order_items.option_name
                   or excluded.ordered_qty is distinct from public.fc_order_items.ordered_qty
                   or excluded.canceled_qty is distinct from public.fc_order_items.canceled_qty
                   or excluded.cafe24_item_status is distinct from public.fc_order_items.cafe24_item_status
                   or (case when excluded.claim_code <> '' then excluded.claim_code else public.fc_order_items.claim_code end) is distinct from public.fc_order_items.claim_code
                   or greatest(public.fc_order_items.claim_quantity, excluded.claim_quantity) is distinct from public.fc_order_items.claim_quantity
                   or (excluded.sku is null and public.fc_order_items.sku is null) is distinct from public.fc_order_items.unmapped
                   or (case when excluded.carrier_code <> '' then excluded.carrier_code else public.fc_order_items.carrier_code end) is distinct from public.fc_order_items.carrier_code
                   or (case when excluded.carrier_name <> '' then excluded.carrier_name else public.fc_order_items.carrier_name end) is distinct from public.fc_order_items.carrier_name
                   or coalesce(excluded.unit_price, public.fc_order_items.unit_price) is distinct from public.fc_order_items.unit_price
                   or coalesce(excluded.option_price, public.fc_order_items.option_price) is distinct from public.fc_order_items.option_price
                   or coalesce(excluded.payment_price, public.fc_order_items.payment_price) is distinct from public.fc_order_items.payment_price
                """,
                it["order_item_id"], it["order_id"], it.get("cafe24_variant_code") or None,
                it.get("cafe24_product_no") or "", it.get("product_name") or "",
                it.get("option_name") or "", int(it.get("ordered_qty") or 0),
                int(it.get("canceled_qty") or 0), it.get("cafe24_item_status") or "",
                it.get("claim_code") or "", int(it.get("claim_quantity") or 0),
                bool(it.get("unmapped")), it.get("carrier_code") or "", it.get("carrier_name") or "",
                it.get("unit_price"), it.get("option_price"), it.get("payment_price"),
            )
            count += 1
        return count

    # ------------------------------------------------------------ 가격 동기화(카페24 읽기 전용 → DB)
    async def apply_item_prices(self, rows: list[dict[str, Any]]) -> int:
        """fc_items.current_price·price_synced_at 일괄 반영(cafe24_variant_code 매칭).

        0.8.6(Disk IO): 값이 실제로 달라진 행만 UPDATE 한다 `and i.current_price is distinct from s.current_price`.
        카페24 가격이 그대로인 품목은 쓰지 않는다 — 가격 변동 0건이면 UPDATE 튜플 0 · WAL 0
        (이전에는 매일 fc_items 2,784행 전체를 다시 써서 price_synced_at·updated_at 만 바뀌는 UPDATE 를 만들었다).
        """
        if not rows:
            return 0
        payload = json.dumps(rows, ensure_ascii=False, default=str)
        row = await self.pool.fetchrow(
            """
            with src as (
              select x.cafe24_variant_code, x.current_price
                from jsonb_to_recordset($1::jsonb) as x(cafe24_variant_code text, current_price numeric)
            ), upd as (
              update public.fc_items i
                 set current_price = s.current_price,
                     price_synced_at = now(),
                     updated_at = now()
                from src s
               where i.cafe24_variant_code = s.cafe24_variant_code
                 and i.current_price is distinct from s.current_price
              returning 1
            )
            select count(*)::int as updated from upd
            """,
            payload,
        )
        return int(row["updated"] or 0) if row else 0

    async def update_order_item_prices(self, order_id: str, items: list[dict[str, Any]]) -> int:
        """fc_order_items 의 당시 가격(unit_price·option_price·payment_price) 백필."""
        if not items:
            return 0
        payload = json.dumps(items, ensure_ascii=False, default=str)
        row = await self.pool.fetchrow(
            """
            with src as (
              select x.order_item_id, x.unit_price, x.option_price, x.payment_price
                from jsonb_to_recordset($1::jsonb) as x(
                  order_item_id text, unit_price numeric, option_price numeric, payment_price numeric)
            ), upd as (
              update public.fc_order_items oi
                 set unit_price = coalesce(s.unit_price, oi.unit_price),
                     option_price = coalesce(s.option_price, oi.option_price),
                     payment_price = coalesce(s.payment_price, oi.payment_price),
                     updated_at = now()
                from src s
               where oi.order_item_id = s.order_item_id
                 and oi.order_id = $2
              returning 1
            )
            select count(*)::int as updated from upd
            """,
            payload, order_id,
        )
        return int(row["updated"] or 0) if row else 0

    # ------------------------------------------------------------ 신상품 자동 동기화(catalog-sync, insert-only)
    async def catalog_variant_codes(self) -> set[str]:
        """fc_items 에 이미 있는 cafe24_variant_code 전체 집합(읽기 전용)."""
        rows = await self.pool.fetch("select cafe24_variant_code from public.fc_items")
        return {str(r["cafe24_variant_code"]) for r in rows if r["cafe24_variant_code"]}

    async def fc_categories_all(self) -> list[dict[str, Any]]:
        """fc_categories 전체(읽기 전용) — 신규 품목 카테고리 매칭용."""
        rows = await self.pool.fetch(
            "select category_no, name, parent_no, depth, path, sort_order from public.fc_categories"
        )
        return [dict(r) for r in rows]

    async def insert_catalog_items(
        self, categories: list[dict[str, Any]], items: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """catalog-sync(0.8.2): 없는 카테고리·신규 품목만 INSERT — 기존 행은 UPDATE/DELETE 하지 않는다.

        - fc_categories: ON CONFLICT (category_no) DO NOTHING
        - fc_items: ON CONFLICT (cafe24_variant_code) DO NOTHING, sku 는 fc_item_sku_seq 로 FCV-XXXXXX 채번
        - fc_item_stock: 신규 sku 만 INSERT (unlabeled_qty=qty, last_pushed_qty=qty, push_locked=true, version=1)
        - 0.8.5: 신규 fc_items 에는 cafe24_qty(카페24 현재 재고) · cafe24_qty_synced_at 도 함께 세팅(못 읽으면 NULL)
        - 한 트랜잭션 + advisory xact lock 으로 원자적(동시 실행돼도 중복 없음).
        """
        added: list[dict[str, Any]] = []
        if not (categories or items):
            return added
        async with self.pool.acquire() as conn:
            async with conn.transaction():
                await conn.execute("select pg_advisory_xact_lock(72820812)")
                for c in categories or []:
                    cno = str(c.get("category_no") or "").strip()
                    if not cno:
                        continue
                    await conn.execute(
                        """
                        insert into public.fc_categories
                            (category_no, name, parent_no, depth, path, sort_order, synced_at)
                        values ($1, $2, $3, $4, $5, $6, now())
                        on conflict (category_no) do nothing
                        """,
                        cno,
                        str(c.get("name") or ""),
                        (str(c["parent_no"]) if c.get("parent_no") not in (None, "") else None),
                        int(c.get("depth") or 1),
                        str(c.get("path") or ""),
                        int(c.get("sort_order") or 0),
                    )
                for it in items or []:
                    vc = str(it.get("cafe24_variant_code") or "").strip()
                    if not vc:
                        continue
                    qty = max(0, int(it.get("quantity") or 0))
                    image_url = str(it.get("image_url") or "").strip() or None
                    price = _numeric(it.get("current_price"))
                    row = await conn.fetchrow(
                        """
                        insert into public.fc_items (
                          sku, cafe24_product_no, cafe24_variant_code, cafe24_product_code,
                          product_name, option_name, display_name, category_no, category_path,
                          model, part_group, use_inventory, display_flag, selling_flag,
                          cafe24_qty_at_load, migration_status, active, meta,
                          image_url, image_synced_at, current_price, price_synced_at,
                          cafe24_qty, cafe24_qty_synced_at
                        ) values (
                          'FCV-' || lpad(nextval('public.fc_item_sku_seq')::text, 6, '0'),
                          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                          'UNLABELED', true, $15::jsonb,
                          $16, now(), $17::numeric, case when $17::numeric is not null then now() else null end,
                          $18::integer, case when $18::integer is not null then now() else null end
                        )
                        on conflict (cafe24_variant_code) do nothing
                        returning sku
                        """,
                        str(it.get("cafe24_product_no") or ""),
                        vc,
                        (str(it["cafe24_product_code"]) if it.get("cafe24_product_code") else None),
                        str(it.get("product_name") or ""),
                        str(it.get("option_name") or ""),
                        str(it.get("display_name") or ""),
                        (str(it["category_no"]) if it.get("category_no") else None),
                        str(it.get("category_path") or ""),
                        str(it.get("model") or ""),
                        str(it.get("part_group") or ""),
                        str(it.get("use_inventory") or "T"),
                        str(it.get("display_flag") or "T"),
                        str(it.get("selling_flag") or "T"),
                        qty,
                        json.dumps(it.get("meta") or {}, ensure_ascii=False, default=str),
                        image_url,
                        price,
                        it.get("cafe24_qty"),
                    )
                    if row is None:
                        continue
                    sku = str(row["sku"])
                    await conn.execute(
                        """
                        insert into public.fc_item_stock (
                          sku, unlabeled_qty, in_stock_qty, boxed_qty, reserved_qty, discarded_qty,
                          last_pushed_qty, push_locked, version, updated_at
                        ) values ($1, $2, 0, 0, 0, 0, $2, true, 1, now())
                        on conflict (sku) do nothing
                        """,
                        sku, qty,
                    )
                    added.append(
                        {
                            "sku": sku,
                            "cafe24_variant_code": vc,
                            "cafe24_product_no": str(it.get("cafe24_product_no") or ""),
                            "product_name": str(it.get("product_name") or ""),
                            "quantity": qty,
                            "cafe24_qty": it.get("cafe24_qty"),
                        }
                    )
        return added

    async def update_cafe24_quantities(self, rows: list[tuple[str, int]] | list[dict[str, Any]]) -> dict[str, int]:
        """catalog-sync(0.8.5 가드 0.8.6): 카페24 본점 variant.quantity → fc_items.cafe24_qty · cafe24_qty_synced_at 만 갱신.

        0.8.6(Disk IO): 값이 실제로 달라진 행만 UPDATE 한다 `and i.cafe24_qty is distinct from s.cafe24_qty`.
        변경 0건이면 UPDATE 튜플 · WAL · dead tuple 이 0 이다.
        (0.8.5 는 매칭된 fc_items 2,784행 전체를 매번 덮어써 실행마다 ~3.4MB WAL 과 autovacuum 을 유발했다)

        - rows: [(cafe24_variant_code, quantity), ...] (또는 같은 키의 dict)
        - fc_items 의 스냅샷 두 컬럼만 바꾼다. updated_at · cafe24_qty_at_load · 다른 컬럼은 건드리지 않는다.
        - fc_item_stock(바코드/시리얼/미부착/박스 버킷)은 절대 건드리지 않는다. UPDATE/DELETE 도 하지 않는다.
        - 반환: {"synced": 카페24와 매칭되어 확인된 fc_items 수(checked),
                 "changed": 값이 달라 실제로 UPDATE 된 품목 수,
                 "unchanged": 매칭됐지만 값이 같아 UPDATE 를 생략한 품목 수}
        """
        if not rows:
            return {"synced": 0, "changed": 0, "unchanged": 0}
        payload_rows: list[dict[str, Any]] = []
        for r in rows:
            if isinstance(r, dict):
                vc = str(r.get("cafe24_variant_code") or "").strip()
                qty = r.get("cafe24_qty")
            else:
                vc = str(r[0] or "").strip()
                qty = r[1]
            if not vc or qty is None:
                continue
            payload_rows.append({"cafe24_variant_code": vc, "cafe24_qty": int(qty)})
        if not payload_rows:
            return {"synced": 0, "changed": 0, "unchanged": 0}
        payload = json.dumps(payload_rows, ensure_ascii=False)
        row = await self.pool.fetchrow(
            """
            with src as (
              select x.cafe24_variant_code, x.cafe24_qty
                from jsonb_to_recordset($1::jsonb) as x(cafe24_variant_code text, cafe24_qty integer)
            ), matched as (
              select i.cafe24_variant_code as vc
                from public.fc_items i
                join src s on s.cafe24_variant_code = i.cafe24_variant_code
            ), upd as (
              update public.fc_items i
                 set cafe24_qty = s.cafe24_qty,
                     cafe24_qty_synced_at = now()
                from src s
               where i.cafe24_variant_code = s.cafe24_variant_code
                 and i.cafe24_qty is distinct from s.cafe24_qty
              returning 1
            )
            select (select count(*) from matched)::int as synced,
                   (select count(*) from upd)::int as changed,
                   ((select count(*) from matched) - (select count(*) from upd))::int as unchanged
            """,
            payload,
        )
        if not row:
            return {"synced": 0, "changed": 0, "unchanged": 0}
        synced = int(row["synced"] or 0)
        changed = int(row["changed"] or 0)
        unchanged_raw = row["unchanged"]
        unchanged = int(unchanged_raw) if unchanged_raw is not None else max(0, synced - changed)
        return {"synced": synced, "changed": changed, "unchanged": unchanged}

    # ------------------------------------------------------------ RPC helpers
    async def rpc(self, fn: str, *args: Any) -> Any:
        """public.<fn>(args...) 호출 → jsonb 결과(파이썬 객체)."""
        placeholders = ", ".join(f"${i + 1}" for i in range(len(args)))
        sql = f"select public.{fn}({placeholders}) as r"
        row = await self.pool.fetchrow(sql, *args)
        return _decode_json(row["r"]) if row else None

    async def fetch(self, sql: str, *args: Any) -> list[asyncpg.Record]:
        return list(await self.pool.fetch(sql, *args))

    async def fetchrow(self, sql: str, *args: Any) -> asyncpg.Record | None:
        return await self.pool.fetchrow(sql, *args)

    # ------------------------------------------------------------ 재고 outbox
    async def pending_outbox(self, limit: int = 10) -> list[asyncpg.Record]:
        rows = await self.pool.fetch(
            """
            select distinct on (o.sku) o.id, o.sku, o.target_qty, o.source_version, o.reason, o.attempts
              from public.fc_stock_outbox o
             where o.status = 'PENDING'
               and (o.next_attempt_at is null or o.next_attempt_at <= now())
             order by o.sku, o.id desc
             limit $1
            """,
            limit,
        )
        return list(rows)

    async def load_stock_state(self, sku: str) -> asyncpg.Record | None:
        return await self.pool.fetchrow(
            """
            select s.sku, s.unlabeled_qty, s.in_stock_qty, s.boxed_qty, s.reserved_qty, s.discarded_qty,
                   s.last_pushed_qty, s.last_pushed_version, s.push_locked, s.version,
                   greatest(0, s.unlabeled_qty + s.in_stock_qty - s.reserved_qty) as available_qty,
                   i.cafe24_product_no, i.cafe24_variant_code, i.use_inventory, i.display_name, i.active
              from public.fc_item_stock s
              join public.fc_items i on i.sku = s.sku
             where s.sku = $1
            """,
            sku,
        )

    async def finish_outbox(
        self,
        outbox_id: int,
        sku: str,
        status: str,
        *,
        message: str = "",
        blocked_reason: str | None = None,
        http_status: int | None = None,
        retry_at: Any = None,
        attempts_delta: int = 1,
        request: Any = None,
        response: Any = None,
    ) -> None:
        async with self.pool.acquire() as conn:
            async with conn.transaction():
                await conn.execute(
                    """
                    update public.fc_stock_outbox
                       set status = $3,
                           attempts = attempts + $4,
                           last_error = $5,
                           blocked_reason = $6,
                           next_attempt_at = $7,
                           updated_at = now()
                     where id = $1 and sku = $2
                    """,
                    outbox_id, sku, status, attempts_delta, message[:800] if message else None,
                    blocked_reason, retry_at,
                )
                if status != "PENDING":
                    await conn.execute(
                        """
                        update public.fc_stock_outbox
                           set status = 'DONE', last_error = 'superseded', updated_at = now()
                         where sku = $1 and id < $2 and status = 'PENDING'
                        """,
                        sku, outbox_id,
                    )

    async def mark_stock_pushed(self, sku: str, qty: int, version: int | None) -> None:
        await self.pool.execute(
            """
            update public.fc_item_stock
               set last_pushed_qty = $2, last_pushed_version = $3, updated_at = now()
             where sku = $1
            """,
            sku, qty, version,
        )

    # ------------------------------------------------------------ 발송처리 잡
    async def dispatch_job_create(
        self,
        shipment_ids: list[int] | None,
        scope: str,
        requested_by: str,
        trigger_type: str = "MANUAL",
    ) -> dict[str, Any]:
        return await self.rpc(
            "fc_dispatch_job_create", shipment_ids, scope or "packed", requested_by or "", trigger_type or "MANUAL"
        )

    async def dispatch_job_confirm(self, job_id: int, operator: str = "") -> None:
        """v0.7.0: 웹앱 2단계 확인 모달 승인(confirmed=true)을 잡에 기록한다.

        confirmed_at 이 비어 있는 잡은 dispatch_batch.run_job 이 실제 전송을 거부한다.
        """
        await self.pool.execute(
            """
            update public.fc_dispatch_jobs
               set confirmed_at = coalesce(confirmed_at, now()),
                   confirmed_by = case when $2 <> '' then $2 else confirmed_by end
             where job_id = $1
            """,
            job_id, operator or "",
        )

    async def get_job(self, job_id: int) -> asyncpg.Record | None:
        return await self.pool.fetchrow("select * from public.fc_dispatch_jobs where job_id = $1", job_id)

    async def list_jobs(self, limit: int = 20) -> list[asyncpg.Record]:
        return list(
            await self.pool.fetch(
                "select * from public.fc_dispatch_jobs order by job_id desc limit $1", max(1, min(100, limit))
            )
        )

    async def get_job_items(self, job_id: int) -> list[asyncpg.Record]:
        return list(
            await self.pool.fetch(
                """
                select i.*, s.recipient_name, s.recipient_phone, s.tracking_no as shipment_tracking_no,
                       s.status as shipment_status, s.dispatch_status as shipment_dispatch_status
                  from public.fc_dispatch_job_items i
                  left join public.fc_shipments s on s.shipment_id = i.shipment_id
                 where i.job_id = $1
                 order by i.id
                """,
                job_id,
            )
        )

    async def pending_job_items(self, job_id: int) -> list[asyncpg.Record]:
        return list(
            await self.pool.fetch(
                """
                select * from public.fc_dispatch_job_items
                 where job_id = $1
                   and (status = 'PENDING'
                        or (status = 'FAILED' and (next_retry_at is null or next_retry_at <= now())))
                 order by id
                """,
                job_id,
            )
        )

    async def reset_failed_job_items(self, job_id: int) -> int:
        rows = await self.pool.fetch(
            """
            update public.fc_dispatch_job_items
               set status = 'PENDING', next_retry_at = null, updated_at = now()
             where job_id = $1 and status in ('FAILED', 'REFUSED', 'SKIPPED')
            returning id
            """,
            job_id,
        )
        await self.pool.execute(
            "update public.fc_dispatch_jobs set status = 'RUNNING', finished_at = null where job_id = $1 and status in ('DONE','PARTIAL','FAILED')",
            job_id,
        )
        return len(rows)

    # ------------------------------------------------------------ 반품 큐
    async def insert_return_queue(self, rows: list[dict[str, Any]]) -> int:
        added = 0
        for r in rows:
            sku = await self.pool.fetchval(
                "select sku from public.fc_items where cafe24_variant_code = $1",
                r.get("cafe24_variant_code") or None,
            )
            res = await self.pool.execute(
                """
                insert into public.fc_return_queue (
                  store_id, source, order_id, order_item_id, sku, product_name, qty,
                  claim_code, cafe24_item_status, status, payload
                ) values ('FIXCON_CAFE24', 'CAFE24_CLAIM', $1, $2, $3, $4, $5, $6, $7, 'OPEN', $8::jsonb)
                on conflict (coalesce(order_item_id, ''), coalesce(claim_code, '')) where status = 'OPEN' do nothing
                """,
                r.get("order_id"), r.get("order_item_id"), sku, r.get("product_name") or "",
                int(r.get("qty") or 1), r.get("claim_code") or "", r.get("cafe24_item_status") or "",
                jsonable(r),
            )
            if res.endswith(" 1"):
                added += 1
        return added

    # ------------------------------------------------------------ WMS 사용자 권한
    async def wms_user_permissions(self, user_id: str) -> dict[str, Any] | None:
        row = await self.pool.fetchrow(
            """
            select user_id::text as user_id, email, display_name, is_admin, can_outbound, can_inbound,
                   can_print_label, can_adjust_stock, can_manage_products, is_active
              from public.user_permissions where user_id = $1::uuid
            """,
            user_id,
        )
        return dict(row) if row else None

    # ------------------------------------------------------------ 자동 배송완료 / 대조
    async def list_order_ids_by_item_status(self, statuses: list[str], limit: int = 100) -> list[str]:
        rows = await self.pool.fetch(
            """
            select distinct order_id from public.fc_order_items
             where cafe24_item_status = any($1::text[])
             order by order_id limit $2
            """,
            statuses, limit,
        )
        return [r["order_id"] for r in rows]

    async def update_items_cafe24_status(self, order_id: str, status: str) -> None:
        await self.pool.execute(
            "update public.fc_order_items set cafe24_item_status = $2, updated_at = now() where order_id = $1",
            order_id, status,
        )

    async def reconcile_stock_mismatches(self) -> list[dict[str, Any]]:
        rows = await self.pool.fetch(
            """
            with ser as (
              select sku,
                     count(*) filter (where status = 'IN_STOCK') as in_stock,
                     count(*) filter (where status = 'RESERVED') as boxed,
                     count(*) filter (where status = 'DISCARDED') as discarded
                from public.fc_serials group by sku
            ), bind as (
              select s.sku, count(*) as active_bind
                from public.fc_shipment_serials ss
                join public.fc_serials s on s.serial_no = ss.serial_no
               where ss.released_at is null and s.status = 'RESERVED'
               group by s.sku
            )
            select st.sku, st.in_stock_qty, coalesce(ser.in_stock, 0) as ser_in_stock,
                   st.boxed_qty, coalesce(ser.boxed, 0) as ser_boxed,
                   st.discarded_qty, coalesce(ser.discarded, 0) as ser_discarded,
                   st.unlabeled_qty, coalesce(bind.active_bind, 0) as active_bind
              from public.fc_item_stock st
              left join ser on ser.sku = st.sku
              left join bind on bind.sku = st.sku
             where st.in_stock_qty <> coalesce(ser.in_stock, 0)
                or st.boxed_qty <> coalesce(ser.boxed, 0)
                or st.discarded_qty <> coalesce(ser.discarded, 0)
                or coalesce(ser.boxed, 0) <> coalesce(bind.active_bind, 0)
            """
        )
        return [dict(r) for r in rows]

    # ------------------------------------------------------------ 로그
    async def log(self, entry: LogEntry) -> None:
        await self.pool.execute(
            """
            insert into public.sync_logs
                (direction, action, status, platform, store_id, sku, order_id, order_item_id,
                 listing_id, qty_before, qty_after, delta, request, response, http_status, message)
            values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16)
            """,
            entry.direction,
            entry.action,
            entry.status,
            entry.platform,
            entry.store_id,
            entry.sku,
            entry.order_id,
            entry.order_item_id,
            entry.listing_id,
            entry.qty_before,
            entry.qty_after,
            entry.delta,
            jsonable(entry.request),
            jsonable(entry.response),
            entry.http_status,
            entry.message,
        )
