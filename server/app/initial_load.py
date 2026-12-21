"""초기 적재(설계 5-1) — probe 스냅샷 → Supabase RPC fc_apply_initial_load.

- dry_run=true: DB 에 아무것도 쓰지 않고 신규/기존 건수만 확인.
- apply: 배치(기본 200품목)로 나눠 RPC 호출. 멱등(이미 있는 variant 는 메타데이터만 갱신).
- 초기 재고는 전부 unlabeled_qty(미부착 버킷), push_locked=true, 시리얼 미생성.
- REST 호출은 서버 전용 secret 키(WMS_SUPABASE_SECRET_KEY)로만 한다.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx

from .config import Settings, load_settings


def _headers(settings: Settings) -> dict[str, str]:
    secret = settings.wms_supabase_secret_key
    if not secret:
        raise SystemExit("WMS_SUPABASE_SECRET_KEY 가 없습니다")
    return {
        "apikey": secret,
        "Authorization": f"Bearer {secret}",
        "Content-Type": "application/json",
    }


async def call_initial_load(
    settings: Settings,
    snapshot: dict[str, Any],
    *,
    dry_run: bool,
    batch_size: int = 200,
    actor: str = "cli:initial-load",
) -> dict[str, Any]:
    base = settings.wms_supabase_url.rstrip("/")
    rpc_url = f"{base}/rest/v1/rpc/fc_apply_initial_load"
    cats = snapshot.get("categories") or []
    items = snapshot.get("items") or []
    totals = {
        "dry_run": dry_run,
        "batches": 0,
        "categories": 0,
        "items": 0,
        "new_items": 0,
        "existing_items": 0,
        "total_qty": 0,
    }
    async with httpx.AsyncClient(timeout=120.0, headers=_headers(settings)) as http:
        first = True
        for i in range(0, len(items), batch_size):
            chunk = items[i : i + batch_size]
            payload = {"categories": cats if first else [], "items": chunk}
            first = False
            body = {"p_payload": payload, "p_dry_run": dry_run, "p_actor": actor}
            resp = await http.post(rpc_url, json=body)
            if resp.status_code >= 400:
                raise RuntimeError(f"RPC 실패 HTTP {resp.status_code}: {resp.text[:800]}")
            out = resp.json()
            totals["batches"] += 1
            for k in ("categories", "items", "new_items", "existing_items", "total_qty"):
                totals[k] += int(out.get(k) or 0)
        # 빈 품목(없을 때)도 카테고리만 반영
        if not items:
            resp = await http.post(rpc_url, json={"p_payload": {"categories": cats, "items": []}, "p_dry_run": dry_run, "p_actor": actor})
            if resp.status_code >= 400:
                raise RuntimeError(f"RPC 실패 HTTP {resp.status_code}: {resp.text[:800]}")
            out = resp.json()
            totals["batches"] += 1
            totals["categories"] += int(out.get("categories") or 0)

        # 확인: REST 로 건수 조회(secret 키 + service_role select 권한)
        verify: dict[str, Any] = {}
        for table in ("fc_categories", "fc_items", "fc_item_stock", "fc_initial_load_runs"):
            r = await http.get(f"{base}/rest/v1/{table}?select=*", headers={"Prefer": "count=exact", "Range": "0-0"})
            cr = r.headers.get("content-range") or ""
            verify[table] = int(cr.split("/")[-1]) if "/" in cr and cr.split("/")[-1].isdigit() else None
        totals["db_counts"] = verify
    return totals


async def run_from_snapshot(snapshot_path: str, *, dry_run: bool, batch_size: int = 200) -> dict[str, Any]:
    settings = load_settings("/opt/fixcon-sync/server/.env")
    snapshot = json.loads(Path(snapshot_path).read_text(encoding="utf-8"))
    return await call_initial_load(settings, snapshot, dry_run=dry_run, batch_size=batch_size)
