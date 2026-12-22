"""픽스콘 카페24 본점 읽기 전용 Probe (1단계, 설계 5-1 dry-run).

호출하는 것은 전부 GET 뿐이다(카테고리·상품·품목·재고·주문 조회). 쓰기 요청 없음.

호출 전략 (카페24 쿼터: Leaky Bucket 용량 40·초당 2회 감소, 10분 3,000회/600초)
  - GET /categories                                : 4회 안팎 (limit 100, offset)
  - GET /products?embed=variants&limit=100         : 21회 (상품 2,076 × 품목 2,776)
  - GET /products?category={no}&fields=product_no  : 카테고리 366개 매핑(빈 분류 포함)
  - GET /orders?order_status=...                   : 상태별 7회 안팎
  → 총 400회 안팎. 클라이언트 전역 페이서가 초당 2회로 간격을 벌린다.

결과:
  - snapshot JSON: 초기 적재 입력(카테고리·품목) + 통계(주문 배송사 패턴·이상 목록)
  - summary JSON / markdown: 사람이 보는 요약 리포트
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

from .channels.cafe24 import Cafe24Auth, Cafe24Client
from .config import load_settings
from .db.postgres import PgRepository

KST = timezone(timedelta(hours=9))


def _now_kst() -> datetime:
    return datetime.now(KST)


def _opt_summary(options: Any) -> str:
    """variant.options([{name, value}]) → '블랙 / 대' 요약(옵션 값만)."""
    if not options:
        return ""
    parts: list[str] = []
    if isinstance(options, list):
        for o in options:
            if isinstance(o, dict):
                v = str(o.get("value") or o.get("option_value") or "").strip()
                if v and v not in parts:
                    parts.append(v)
            elif o:
                parts.append(str(o))
    elif isinstance(options, dict):
        for _k, v in options.items():
            if v:
                parts.append(str(v))
    return " / ".join(parts)


PART_GROUP_KEYWORDS = [
    ("보호필름", ("보호필름", "필름")),
    ("뒷유리", ("뒷유리", "후면유리", "백글라스", "백글래스")),
    ("배터리", ("배터리",)),
    ("액정", ("액정", "LCD", "OLED", "터치스크린")),
    ("카메라", ("카메라", "렌즈")),
    ("수리도구", ("공구", "수리도구", "툴", "핀셋", "드라이버")),
    ("부자재", ("테이프", "접착", "글루", "부자재", "양면")),
    ("충전", ("충전기", "케이블", "어댑터")),
]


def guess_part_group(product_name: str, path_names: list[str]) -> str:
    if len(path_names) >= 2 and path_names[1]:
        return path_names[1]
    low = product_name.lower()
    for group, kws in PART_GROUP_KEYWORDS:
        for kw in kws:
            if kw.lower() in low:
                return group
    return ""


def guess_model(product_name: str, path_names: list[str]) -> str:
    if len(path_names) >= 3 and path_names[2]:
        return path_names[2]
    m = re.search(
        r"\b(i?P?h?o?n?e? ?\d{1,2}\s?(?:Pro|Pro-?Max|Ultra|Plus|\+|FE|Mini|Max|SE|S)?)\b",
        product_name,
    )
    return m.group(1).strip() if m else ""


async def _fetch_all_categories(client: Cafe24Client) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    offset = 0
    while True:
        page = await client.list_categories(limit=100, offset=offset)
        out.extend(page)
        if len(page) < 100:
            break
        offset += 100
    return out


def product_image_url(p: dict[str, Any]) -> str:
    """카페24 상품 대표 썸네일 URL (list_image → small_image → tiny_image → detail_image)."""
    for key in ("list_image", "small_image", "tiny_image", "detail_image"):
        v = str(p.get(key) or "").strip()
        if v:
            if v.startswith("//"):
                return "https:" + v
            if v.startswith("http://"):
                return "https://" + v[7:]
            return v
    return ""


async def _fetch_all_products_with_variants(client: Cafe24Client) -> list[dict[str, Any]]:
    """GET /products?embed=variants&limit=100 — 상품당 품목 100개까지 함께 온다."""
    out: list[dict[str, Any]] = []
    offset = 0
    while True:
        params: dict[str, str] = {"limit": "100", "embed": "variants"}
        if offset:
            params["offset"] = str(offset)
        resp = await client._request("GET", "/products", params=params)
        body = resp.json()
        if resp.status_code >= 400:
            raise RuntimeError(f"products 목록 실패 HTTP {resp.status_code}: {str(body)[:300]}")
        page = body.get("products") if isinstance(body, dict) else None
        page = [x for x in (page or []) if isinstance(x, dict)]
        out.extend(page)
        if len(page) < 100:
            break
        offset += 100
    return out


async def _map_product_categories(
    client: Cafe24Client, category_nos: list[str]
) -> tuple[dict[str, list[str]], list[dict[str, str]]]:
    """GET /products?category={no}&fields=product_no 로 분류별 상품번호 집합을 모은다."""
    mapping: dict[str, list[str]] = {}
    errors: list[dict[str, str]] = []
    for i, cno in enumerate(category_nos, 1):
        offset = 0
        while True:
            params: dict[str, str] = {
                "limit": "100",
                "category": cno,
                "fields": "product_no",
            }
            if offset:
                params["offset"] = str(offset)
            try:
                resp = await client._request("GET", "/products", params=params)
                body = resp.json()
                if resp.status_code >= 400:
                    raise RuntimeError(f"HTTP {resp.status_code}: {str(body)[:160]}")
                rows = [x for x in (body.get("products") or []) if isinstance(x, dict)]
            except Exception as exc:  # noqa: BLE001
                errors.append({"category_no": cno, "error": str(exc)[:160]})
                break
            for r in rows:
                pno = str(r.get("product_no"))
                lst = mapping.setdefault(pno, [])
                if cno not in lst:
                    lst.append(cno)
            if len(rows) < 100:
                break
            offset += 100
        if i % 50 == 0:
            print(f"[probe] 분류별 상품 매핑 {i}/{len(category_nos)} ...", flush=True)
    return mapping, errors


async def _order_patterns(client: Cafe24Client) -> dict[str, Any]:
    now = _now_kst()
    start30 = now - timedelta(days=30)
    stats: dict[str, Any] = {
        "window_start": start30.isoformat(),
        "window_end": now.isoformat(),
        "by_status": {},
        "n20_carriers": {},
        "n20_payment_methods": {},
        "n20_paid": {},
        "n20_memo_keyword_counts": {},
        "all_status_carriers": {},
        "sample_fields": {},
        "errors": [],
    }
    memo_keywords = ["별도", "따로", "분리", "개별", "급함", "오전", "오후", "당일", "퀵", "방문", "선불", "착불"]
    for st in ("N00", "N10", "N20", "N21", "N22", "N30", "N40"):
        try:
            oo: list[dict[str, Any]] = []
            offset = 0
            while offset < 600:
                page = await client.list_orders(
                    start30, now, limit=100, date_type="order_date", order_status=st, offset=offset
                )
                oo.extend(page)
                if len(page) < 100:
                    break
                offset += 100
            carriers: dict[str, int] = {}
            for o in oo:
                cn = str(o.get("wished_carrier_name") or "(미지정)")
                carriers[cn] = carriers.get(cn, 0) + 1
                if st == "N20":
                    for pm in (o.get("payment_method_name") or []) or ["(없음)"]:
                        stats["n20_payment_methods"][str(pm)] = stats["n20_payment_methods"].get(str(pm), 0) + 1
                    paid = str(o.get("paid") or "")
                    stats["n20_paid"][paid] = stats["n20_paid"].get(paid, 0) + 1
                    for rc in o.get("receivers") or []:
                        memo = str(rc.get("shipping_message") or "")
                        for kw in memo_keywords:
                            if kw in memo:
                                stats["n20_memo_keyword_counts"][kw] = stats["n20_memo_keyword_counts"].get(kw, 0) + 1
            stats["by_status"][st] = {"orders": len(oo), "carriers": carriers}
            if st == "N20":
                stats["n20_carriers"] = carriers
                if oo:
                    o0 = oo[0]
                    it0 = (o0.get("items") or [{}])[0]
                    rc0 = (o0.get("receivers") or [{}])[0]
                    stats["sample_fields"] = {
                        "item_fields": {
                            k: it0.get(k)
                            for k in (
                                "order_item_code",
                                "variant_code",
                                "product_no",
                                "quantity",
                                "order_status",
                                "shipping_company_code",
                                "shipping_company_name",
                                "tracking_no",
                                "status_code",
                                "claim_code",
                            )
                        },
                        "receiver_keys": sorted(rc0.keys()),
                        "wished_carrier_name": o0.get("wished_carrier_name"),
                        "wished_carrier_id": o0.get("wished_carrier_id"),
                        "shipping_status": o0.get("shipping_status"),
                        "shipping_type": o0.get("shipping_type"),
                        "shipping_type_text": o0.get("shipping_type_text"),
                        "paid": o0.get("paid"),
                        "payment_method_name": o0.get("payment_method_name"),
                    }
        except Exception as exc:  # noqa: BLE001
            stats["errors"].append({st: str(exc)[:200]})
    return stats


async def collect(snapshot_path: str | Path) -> dict[str, Any]:
    t0 = time.time()
    settings = load_settings("/opt/fixcon-sync/server/.env")
    repo = PgRepository(settings.database_url)
    await repo.connect()
    try:
        async with httpx.AsyncClient(timeout=90.0) as http:
            auth = Cafe24Auth(settings.cafe24, http, repo)
            client = Cafe24Client(settings.cafe24, http, auth)

            count_resp = await client._request("GET", "/products/count")
            total_products_expected = None
            if count_resp.status_code == 200:
                try:
                    total_products_expected = int(count_resp.json().get("count"))
                except Exception:
                    total_products_expected = None

            # 1) 카테고리
            cats_raw = await _fetch_all_categories(client)
            cat_by_no: dict[str, dict[str, Any]] = {}
            for c in cats_raw:
                cno = str(c.get("category_no"))
                fcn = c.get("full_category_name") or {}
                names = [str(fcn.get(str(d)) or "") for d in (1, 2, 3, 4) if fcn.get(str(d))]
                depth = int(c.get("category_depth") or len(names) or 1)
                parent_raw = c.get("parent_category_no")
                parent = None if depth <= 1 else (str(parent_raw) if parent_raw not in (None, 0, "0", "1") else None)
                cat_by_no[cno] = {
                    "category_no": cno,
                    "name": str(c.get("category_name") or ""),
                    "parent_no": parent,
                    "depth": depth,
                    "path": " > ".join(names) if names else str(c.get("category_name") or ""),
                    "path_names": names,
                    "sort_order": int(c.get("display_order") or 0),
                }
            print(f"[probe] 카테고리 {len(cat_by_no)}개 수집", flush=True)

            # 2) 상품 + 품목(embed=variants)
            products = await _fetch_all_products_with_variants(client)
            print(f"[probe] 상품 {len(products)}개(+품목 embed) 수집", flush=True)

            # 3) 카테고리 ↔ 상품 매핑
            cat_order = sorted(cat_by_no.values(), key=lambda x: (x["depth"], x["sort_order"], x["category_no"]))
            prod_cats, cat_errors = await _map_product_categories(
                client, [c["category_no"] for c in cat_order]
            )
            print(f"[probe] 분류별 상품 매핑 완료: 상품 {len(prod_cats)}개 연결, 오류 {len(cat_errors)}", flush=True)

            # 4) 품목 정리 + 이상 목록
            items: list[dict[str, Any]] = []
            anomalies: dict[str, Any] = {
                "qty_zero_items": 0,
                "qty_negative_items": 0,
                "use_inventory_F": 0,
                "display_F": 0,
                "selling_F": 0,
                "variant_display_F": 0,
                "variant_selling_F": 0,
                "no_option_items": 0,
                "products_no_variants": [],
                "products_no_category": [],
                "products_detail_errors": cat_errors,
                "category_missing": 0,
                "unknown_category_nos": [],
                "variant_truncated_100": [],
                "product_name_duplicates": [],
                "depth_gt_4": [c["category_no"] for c in cat_by_no.values() if c["depth"] > 4],
            }
            use_inv_dist: dict[str, int] = {}
            inv_control_dist: dict[str, int] = {}
            display_soldout_dist: dict[str, int] = {}
            name_counts: dict[str, int] = {}
            total_qty = 0
            no_cat_products: list[str] = []

            for p in sorted(products, key=lambda x: str(x.get("product_no"))):
                pno = str(p.get("product_no"))
                name = str(p.get("product_name") or "")
                name_counts[name] = name_counts.get(name, 0) + 1
                cat_nos = prod_cats.get(pno) or []
                if not cat_nos:
                    no_cat_products.append(pno)
                    anomalies["products_no_category"].append(pno)
                best = None
                for cn in cat_nos:
                    c = cat_by_no.get(cn)
                    if c is None:
                        anomalies["category_missing"] += 1
                        if cn not in anomalies["unknown_category_nos"] and len(anomalies["unknown_category_nos"]) < 30:
                            anomalies["unknown_category_nos"].append(cn)
                        continue
                    if best is None or (c["depth"], -c["sort_order"]) > (best["depth"], -best["sort_order"]):
                        best = c
                category_no = best["category_no"] if best else ""
                category_path = best["path"] if best else ""
                path_names = best["path_names"] if best else []

                variants = p.get("variants") or []
                if not variants:
                    anomalies["products_no_variants"].append(pno)
                    continue
                if len(variants) >= 100:
                    anomalies["variant_truncated_100"].append(pno)
                p_disp = str(p.get("display") or "T")
                p_sell = str(p.get("selling") or "T")
                for v in variants:
                    vc = str(v.get("variant_code") or "")
                    if not vc:
                        continue
                    qty = int(v.get("quantity") or 0)
                    if qty == 0:
                        anomalies["qty_zero_items"] += 1
                    if qty < 0:
                        anomalies["qty_negative_items"] += 1
                    use_inv = str(v.get("use_inventory") or "T")
                    if use_inv == "F":
                        anomalies["use_inventory_F"] += 1
                    v_disp = str(v.get("display") or "T")
                    v_sell = str(v.get("selling") or "T")
                    if p_disp == "F" or v_disp == "F":
                        anomalies["display_F"] += 1
                    if p_sell == "F" or v_sell == "F":
                        anomalies["selling_F"] += 1
                    if v_disp == "F":
                        anomalies["variant_display_F"] += 1
                    if v_sell == "F":
                        anomalies["variant_selling_F"] += 1
                    use_inv_dist[use_inv] = use_inv_dist.get(use_inv, 0) + 1
                    ict = str(v.get("inventory_control_type") or "")
                    inv_control_dist[ict] = inv_control_dist.get(ict, 0) + 1
                    ds = str(v.get("display_soldout") or "")
                    display_soldout_dist[ds] = display_soldout_dist.get(ds, 0) + 1
                    opts = v.get("options")
                    opt_summary = _opt_summary(opts)
                    if not opt_summary:
                        anomalies["no_option_items"] += 1
                    display_name = name + (f" / {opt_summary}" if opt_summary else "")
                    total_qty += max(0, qty)
                    items.append({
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
                        "image_url": product_image_url(p),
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
                    })

            anomalies["product_name_duplicates"] = [
                {"name": n, "count": c} for n, c in name_counts.items() if c > 1
            ]

            # 분류가 하나도 안 잡힌 상품은 상세로 교차 확인(소수일 때만)
            category_detail_check: list[dict[str, Any]] = []
            if 0 < len(no_cat_products) <= 40:
                for pno in no_cat_products:
                    try:
                        resp = await client._request("GET", f"/products/{pno}")
                        body = resp.json()
                        d = body.get("product") or body.get("resource") or body
                        category_detail_check.append({"product_no": pno, "category": d.get("category")})
                    except Exception as exc:  # noqa: BLE001
                        category_detail_check.append({"product_no": pno, "error": str(exc)[:120]})
            anomalies["no_category_detail_check"] = category_detail_check

            # 5) 주문 패턴(최근 30일)
            order_stats = await _order_patterns(client)

            snapshot = {
                "meta": {
                    "collected_at": _now_kst().isoformat(),
                    "mall_id": settings.cafe24.mall_id,
                    "store_id": settings.cafe24.store_id,
                    "source": "cafe24 admin api v2 (GET only)",
                    "products_expected": total_products_expected,
                    "products": len(products),
                    "variants": len(items),
                    "categories": len(cat_by_no),
                    "total_qty": total_qty,
                    "elapsed_sec": round(time.time() - t0, 1),
                },
                "categories": [
                    {k: v for k, v in c.items() if k != "path_names"} for c in cat_order
                ],
                "items": items,
                "anomalies": anomalies,
                "distributions": {
                    "use_inventory": use_inv_dist,
                    "inventory_control_type": inv_control_dist,
                    "display_soldout": display_soldout_dist,
                    "category_depth": {str(d): sum(1 for c in cat_by_no.values() if c["depth"] == d) for d in (1, 2, 3, 4)},
                    "root_categories": [
                        {"category_no": c["category_no"], "name": c["name"]}
                        for c in cat_order
                        if c["depth"] == 1
                    ],
                    "part_groups": _count_by(items, "part_group"),
                },
                "order_stats": order_stats,
            }
            path = Path(snapshot_path)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(snapshot, ensure_ascii=False), encoding="utf-8")
            return snapshot
    finally:
        await repo.close()


def _count_by(items: list[dict[str, Any]], key: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for it in items:
        k = str(it.get(key) or "(빈값)")
        out[k] = out.get(k, 0) + 1
    return dict(sorted(out.items(), key=lambda kv: -kv[1]))


def summarize(snapshot: dict[str, Any]) -> tuple[dict[str, Any], str]:
    m = snapshot["meta"]
    a = snapshot["anomalies"]
    d = snapshot["distributions"]
    o = snapshot["order_stats"]
    summary = {
        "meta": m,
        "distributions": d,
        "anomalies_count": {k: (len(v) if isinstance(v, list) else v) for k, v in a.items()},
        "order_stats": o,
    }
    lines: list[str] = []
    lines.append("# 픽스콘 카페24 본점 읽기 전용 Probe 요약")
    lines.append("")
    lines.append(f"- 수집 시각: {m['collected_at']} (KST) / mall_id `{m['mall_id']}` / 소요 {m['elapsed_sec']}초")
    lines.append(f"- 상품: **{m['products']}개** (products/count 기대값 {m['products_expected']})")
    lines.append(f"- 품목(variant): **{m['variants']}개**, 재고수량 합계 **{m['total_qty']:,}**")
    lines.append(f"- 카테고리: **{m['categories']}개** (깊이별 {d['category_depth']})")
    lines.append("")
    lines.append("## 대분류(깊이 1)")
    for c in d["root_categories"]:
        lines.append(f"- {c['category_no']} {c['name']}")
    lines.append("")
    lines.append("## 재고 설정 분포")
    lines.append(f"- use_inventory: {d['use_inventory']}")
    lines.append(f"- inventory_control_type: {d['inventory_control_type']}")
    lines.append(f"- display_soldout: {d['display_soldout']}")
    lines.append("- part_group 분포: " + json.dumps(d["part_groups"], ensure_ascii=False)[:1500])
    lines.append("")
    lines.append("## 이상 목록 (초기 적재 dry-run 점검)")
    for k, v in a.items():
        if isinstance(v, list):
            if k == "product_name_duplicates":
                lines.append(f"- {k}: {len(v)}개" + (f" (예: {v[:5]})" if v else ""))
            elif k == "products_detail_errors":
                lines.append(f"- {k}: {len(v)}개" + (f" (예: {v[:3]})" if v else ""))
            else:
                lines.append(f"- {k}: {len(v)}개" + (f" (예: {v[:10]})" if v else ""))
        else:
            lines.append(f"- {k}: {v}")
    lines.append("")
    lines.append("## 최근 30일 주문 — 상태별 주문 수와 배송사(wished_carrier_name)")
    for st, info in o.get("by_status", {}).items():
        lines.append(f"- {st}: {info['orders']}건 / {info['carriers']}")
    lines.append("")
    lines.append(f"- 배송준비중(N20) 배송사: {o.get('n20_carriers')}")
    lines.append(f"- 배송준비중(N20) 결제수단: {o.get('n20_payment_methods')}, paid: {o.get('n20_paid')}")
    lines.append(f"- 배송준비중(N20) 배송메모 키워드: {o.get('n20_memo_keyword_counts')}")
    if o.get("errors"):
        lines.append(f"- 조회 오류: {o['errors']}")
    lines.append("")
    lines.append("## 샘플 필드(배송준비중 주문 1건)")
    lines.append("```json")
    lines.append(json.dumps(o.get("sample_fields"), ensure_ascii=False, indent=1)[:3000])
    lines.append("```")
    return summary, "\n".join(lines) + "\n"
