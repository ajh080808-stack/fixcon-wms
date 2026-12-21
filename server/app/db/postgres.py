"""fixcon-wms PostgreSQL(Supabase) 저장소 — 1단계 최소 구현.

1단계에서 쓰는 것: OAuth 토큰(oauth_tokens) 저장/조회, sync_logs 기록, 연결 확인.
"""
from __future__ import annotations

import json
from typing import Any

import asyncpg

from ..models import LogEntry, Platform, TokenRecord


def jsonable(value: Any) -> Any:
    return json.dumps(value if value is not None else {}, ensure_ascii=False, default=str)


class PgRepository:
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
