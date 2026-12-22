/* 재고 일괄 라벨 발급·인쇄 도우미 (순수 함수)

   - [입고·라벨] → [라벨 인쇄 · 초기 전환] 맨 위 "재고 일괄 라벨 발급·인쇄" 패널과
     [재고] 탭의 [현재 분류 라벨 뽑기] 가 함께 쓴다.
   - 미부착 버킷(unlabeled_qty) 안에서만 발급한다(0 ~ unlabeled_qty 로 제한).
   - 안전 가드: 아이라벨 880 1페이지(280칸)를 넘으면 페이지 수를 안내하고,
     1,000장을 넘으면 확인 모달을 한 번 더 띄운다. 한 번에 최대 2,000장(서버 RPC 한도)·500품목까지이며,
     그보다 많으면 막지 않고 "대량 인쇄 대기 큐"로 자동 분할한다(splitBulkQueue).
   - 대량 큐: 1,000장(기본) 또는 560·840·1,120·1,680·2,000장(=2·3·4·6·7쪽+) 단위로 품목 단위 묶음을 만들고,
     한 품목이 분할 단위를 넘으면 여러 배치로 이어서 나눈다. 배치는 모두 RPC 한도(2,000장·500품목) 이하다. */

import { deepestSelected, itemMatchesCategory } from './categories.js';

export const BULK_WARN_OVER = 280;
export const BULK_CONFIRM_OVER = 1000;
export const BULK_HARD_MAX = 2000;
export const BULK_MAX_ITEMS = 500;

/* 대량 인쇄 대기 큐 분할 단위 후보(장). 560·840·1120·1680 은 아이라벨 880(280칸) 기준 2·3·4·6쪽에 딱 맞는다. */
export const BULK_SPLIT_OPTIONS = [1000, 560, 840, 1120, 1680, 2000];
export const BULK_SPLIT_DEFAULT = 1000;
export const BULK_SPLIT_LABELS = {
  1000: '1,000장 (기본)',
  560: '560장 = 2장(쪽)',
  840: '840장 = 3장(쪽)',
  1120: '1,120장 = 4장(쪽)',
  1680: '1,680장 = 6장(쪽)',
  2000: '2,000장 (최대)'
};

/* 발급 매수 입력값을 0 ~ unlabeled_qty 정수로 정리한다. */
export function clampIssueQty(value, unlabeledQty) {
  const max = Math.max(0, Math.floor(Number(unlabeledQty) || 0));
  let n = Number(value);
  if (!isFinite(n)) n = 0;
  n = Math.floor(n);
  if (n < 0) n = 0;
  if (n > max) n = max;
  return n;
}

/* 분할 단위를 1 ~ 2,000장 정수로 정리한다(목록에 없으면 가장 가까운 기본값). */
export function clampSplitQty(value) {
  let n = Math.floor(Number(value));
  if (!isFinite(n) || n < 1) n = BULK_SPLIT_DEFAULT;
  if (n > BULK_HARD_MAX) n = BULK_HARD_MAX;
  return n;
}

/* 한 페이지에 몇 칸인지(아이라벨·CL923 은 cols×rows, 열전사 롤은 1매=1쪽). */
export function perPageFor(preset) {
  if (!preset) return 1;
  return preset.exact ? Math.max(1, (Number(preset.cols) || 1) * (Number(preset.rows) || 1)) : 1;
}

/* 예상 페이지 수(구분 라벨 칸 제외 — "약" 표시용). */
export function estimateBulkPages(total, preset) {
  const t = Math.max(0, Math.floor(Number(total) || 0));
  if (!t) return 0;
  return Math.ceil(t / perPageFor(preset));
}

/* 구분(경계) 라벨 칸을 포함한 예상 페이지 수(품목마다 1칸 이상 추가). */
export function estimatePagesWithBoundary(total, itemCount, preset, boundary) {
  const t = Math.max(0, Math.floor(Number(total) || 0));
  const b = boundary === false ? 0 : Math.max(0, Math.floor(Number(itemCount) || 0));
  if (!t) return 0;
  return Math.ceil((t + b) / perPageFor(preset));
}

/* 짧은 규격 이름: '아이라벨 880 (12×12mm, 280칸)' → '아이라벨 880' */
export function presetShortName(preset) {
  return String((preset && preset.label) || (preset && preset.id) || '아이라벨 880').replace(/\s*\(.*$/, '');
}

/* 대/중/소/세분류 + 검색 + "미부착 수량 있는 품목만" 필터. 재고 탭과 같은 규칙(categories.js). */
export function bulkFilterRows(stockView, filter, catIndex) {
  const f = filter || {};
  const q = String(f.search || '').trim().toLowerCase();
  const catSel = deepestSelected(f);
  return (stockView || []).filter((s) => {
    if (!itemMatchesCategory(s, catSel, catIndex)) return false;
    if (f.onlyUnlabeled && !((s.unlabeled_qty || 0) > 0)) return false;
    if (q) {
      const hay = [s.sku, s.display_name, s.product_name, s.option_name, s.model]
        .map((v) => String(v == null ? '' : v)).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }).sort((a, b) => String(a.sku).localeCompare(String(b.sku)));
}

/* 선택한 품목의 발급 목록. qtyMap 에 없으면 기본값 = unlabeled_qty. 0장은 뺀다. */
export function buildBulkIssueItems(rows, selected, qtyMap) {
  const sel = selected instanceof Set ? selected : new Set(selected || []);
  const out = [];
  (rows || []).forEach((r) => {
    if (!sel.has(r.sku)) return;
    const raw = qtyMap && qtyMap[r.sku] != null ? qtyMap[r.sku] : r.unlabeled_qty;
    const qty = clampIssueQty(raw, r.unlabeled_qty);
    if (qty > 0) out.push({ sku: r.sku, qty });
  });
  return out;
}

/* 실시간 요약 + 안전 가드 판정.
   canIssue      : 지금 바로 단일 배치로 발급 가능(≤2,000장·≤500품목)
   queueMode     : 한도 초과 → "자동으로 배치 나누어 발급·인쇄" 모드(버튼은 살아 있다)
   canQueue      : 대량 인쇄 대기 큐를 만들 수 있음
   actionable    : 버튼을 누를 수 있음(canIssue || canQueue) */
export function bulkSummary(rows, selected, qtyMap, preset) {
  const items = buildBulkIssueItems(rows, selected, qtyMap);
  const total = items.reduce((a, x) => a + x.qty, 0);
  const perPage = perPageFor(preset);
  const pages = estimateBulkPages(total, preset);
  const count = items.length;
  const selCount = selected instanceof Set ? selected.size : (selected || []).length;
  const overPage = total > perPage;
  const overConfirm = total > BULK_CONFIRM_OVER;
  const overMax = total > BULK_HARD_MAX;
  const overItems = count > BULK_MAX_ITEMS;
  const canIssue = count > 0 && total > 0 && !overMax && !overItems;
  const queueMode = count > 0 && total > 0 && (overMax || overItems);
  return {
    items, count, selCount, total, pages, perPage,
    overPage, overConfirm, overMax, overItems,
    canIssue, queueMode, canQueue: queueMode, actionable: canIssue || queueMode
  };
}

/* 대량 인쇄 대기 큐 분할(순수 함수).
   - items: [{sku, qty}] (buildBulkIssueItems 결과, SKU 순)
   - opts: { maxQty(기본 1,000, 최대 2,000), maxItems(기본 500), preset, boundary(기본 true) }
   - 규칙:
     1) 품목은 될 수 있는 대로 쪼개지 않고 한 배치 안에 통째로 넣는다.
     2) 현재 배치에 다음 품목을 넣으면 maxQty 또는 maxItems 를 넘으면 새 배치를 시작한다.
     3) 한 품목의 수량이 maxQty 를 넘으면 앞 배치를 닫고, 그 품목만 maxQty 씩 여러 배치에 이어서 나눈다(part/parts 표시).
     4) 모든 배치의 total ≤ min(maxQty, 2,000), itemCount ≤ 500 을 보장한다. */
export function splitBulkQueue(items, opts) {
  const o = opts || {};
  const maxQty = Math.min(BULK_HARD_MAX, Math.max(1, Math.floor(Number(o.maxQty) || BULK_SPLIT_DEFAULT)));
  const maxItems = Math.max(1, Math.min(BULK_MAX_ITEMS, Math.floor(Number(o.maxItems) || BULK_MAX_ITEMS)));
  const preset = o.preset || null;
  const boundary = o.boundary !== false;
  const list = (items || []).filter((x) => x && x.sku && Number(x.qty) > 0);
  const out = [];
  let cur = { items: [], total: 0 };
  const flush = () => {
    if (cur.items.length) {
      out.push({
        index: out.length + 1,
        items: cur.items,
        total: cur.total,
        itemCount: cur.items.length,
        pages: estimatePagesWithBoundary(cur.total, cur.items.length, preset, boundary)
      });
      cur = { items: [], total: 0 };
    }
  };
  for (const it of list) {
    const qty = Math.max(1, Math.floor(Number(it.qty)));
    if (qty > maxQty) {
      flush();
      const parts = Math.ceil(qty / maxQty);
      let left = qty;
      let part = 0;
      while (left > 0) {
        const chunk = Math.min(left, maxQty);
        part += 1;
        const entry = { sku: it.sku, qty: chunk, part, parts };
        out.push({
          index: out.length + 1,
          items: [entry],
          total: chunk,
          itemCount: 1,
          pages: estimatePagesWithBoundary(chunk, 1, preset, boundary)
        });
        left -= chunk;
      }
      continue;
    }
    if (cur.items.length >= maxItems || cur.total + qty > maxQty) flush();
    cur.items.push({ sku: it.sku, qty });
    cur.total += qty;
  }
  flush();
  return out;
}

/* 대량 큐의 배치 1개를 RPC의 p_items 형식으로 바꾼다(part 표시는 RPC에 보내지 않는다). */
export function queueBatchToRpcItems(batch) {
  const map = new Map();
  (batch && batch.items || []).forEach((x) => {
    map.set(x.sku, (map.get(x.sku) || 0) + Math.max(0, Math.floor(Number(x.qty) || 0)));
  });
  return Array.from(map.entries()).map(([sku, qty]) => ({ sku, qty }));
}

/* [재고] 탭 필터에서 [라벨 인쇄 · 초기 전환] 일괄 발급 화면으로 넘길 값(분류 4단계 + 검색어). */
export function stockFilterToBulk(stockFilter) {
  const f = stockFilter || {};
  return {
    cat1: f.cat1 || '', cat2: f.cat2 || '', cat3: f.cat3 || '', cat4: f.cat4 || '',
    search: String(f.search || '')
  };
}

/* RPC 멱등 키(같은 발급 요청을 두 번 보내도 한 번만 발급되게). */
export function newBulkRequestKey(now, rand) {
  const t = now == null ? Date.now() : Number(now);
  const r = rand == null ? Math.random().toString(36).slice(2, 10) : String(rand);
  return 'bulk-' + t.toString(36) + '-' + r;
}

/* =====================================================================
   예비 스티커(PREPRINTED) 발급 도우미 (순수 함수)
   - 재고 수량(unlabeled·in_stock·boxed·reserved)을 1도 바꾸지 않는 “미리 뽑아 두는 스티커”.
   - 단위: 품목당 A4 1장(280매, 기본) / 2장(560매) / 1매씩 직접 입력(품목별 수량).
   - 280/560 모드는 1품목 = 1배치(1품목 = 1장=280칸 …)로 쪼개고,
     직접 입력 모드는 한 배치 최대 2,800매·500품목으로 묶는다(RPC 안전 한도).
   ===================================================================== */
export const PP_PER_SHEET = 280;
export const PP_MAX_BATCH_QTY = 2800;
export const PP_MAX_BATCH_ITEMS = 500;
export const PP_UNITS = [
  { id: '280', label: '품목당 A4 1장 (280매)', qty: 280, pages: 1 },
  { id: '560', label: '품목당 2장 (560매)', qty: 560, pages: 2 },
  { id: 'direct', label: '1매씩 직접 입력', qty: 0, pages: 0 }
];
export const PP_UNIT_DEFAULT = '280';

export function ppUnitInfo(unitId) {
  return PP_UNITS.find((u) => u.id === unitId) || PP_UNITS[0];
}

export function clampPreprintQty(value) {
  let n = Math.floor(Number(value));
  if (!isFinite(n) || n < 1) n = 1;
  if (n > PP_MAX_BATCH_QTY) n = PP_MAX_BATCH_QTY;
  return n;
}

/* 예비 스티커 목록 필터 — 재고 유무와 상관없이 분류·검색어만으로 거른다(전체 2,776품목). */
export function preprintFilterRows(stockView, filter, catIndex) {
  return bulkFilterRows(stockView, { ...(filter || {}), onlyUnlabeled: false }, catIndex);
}

/* 직접 입력 모드의 품목별 수량(1 ~ 2,800). qtyMap 에 없으면 1. */
export function preprintRowQty(sku, unitId, qtyMap) {
  const u = ppUnitInfo(unitId);
  if (u.qty > 0) return u.qty;
  const raw = qtyMap && qtyMap[sku] != null ? qtyMap[sku] : 1;
  return clampPreprintQty(raw);
}

/* 배치 계획: items [{sku, qty}] → [{index, items, total, itemCount, pages}] */
export function planPreprintBatches(items, opts) {
  const o = opts || {};
  const maxQty = Math.min(PP_MAX_BATCH_QTY, Math.max(1, Math.floor(Number(o.maxQty) || PP_MAX_BATCH_QTY)));
  const maxItems = Math.max(1, Math.min(PP_MAX_BATCH_ITEMS, Math.floor(Number(o.maxItems) || PP_MAX_BATCH_ITEMS)));
  const out = [];
  let cur = { items: [], total: 0 };
  const flush = () => {
    if (!cur.items.length) return;
    out.push({
      index: out.length + 1,
      items: cur.items,
      total: cur.total,
      itemCount: cur.items.length,
      pages: Math.max(1, Math.ceil(cur.total / PP_PER_SHEET))
    });
    cur = { items: [], total: 0 };
  };
  for (const it of items || []) {
    if (!it || !it.sku) continue;
    let qty = clampPreprintQty(it.qty);
    while (qty > 0) {
      const room = maxQty - cur.total;
      if (cur.items.length >= maxItems || room <= 0) flush();
      const take = Math.min(qty, maxQty - cur.total);
      cur.items.push({ sku: it.sku, qty: take });
      cur.total += take;
      qty -= take;
      if (cur.total >= maxQty) flush();
    }
  }
  flush();
  return out;
}

/* 선택한 품목·단위 → 예비 스티커 배치 목록(DB 쓰기 0, 브라우저 메모리·localStorage 큐용). */
export function buildPreprintQueueBatches(rows, selected, qtyMap, unitId) {
  const sel = selected instanceof Set ? selected : new Set(selected || []);
  const unit = ppUnitInfo(unitId);
  const picked = (rows || []).filter((r) => r && sel.has(r.sku)).sort((a, b) => String(a.sku).localeCompare(String(b.sku)));
  if (unit.qty > 0) {
    return picked.map((r, i) => ({
      index: i + 1, items: [{ sku: r.sku, qty: unit.qty }], total: unit.qty, itemCount: 1, pages: unit.pages
    }));
  }
  const items = picked.map((r) => ({ sku: r.sku, qty: preprintRowQty(r.sku, unitId, qtyMap) }));
  return planPreprintBatches(items, { maxQty: PP_MAX_BATCH_QTY, maxItems: PP_MAX_BATCH_ITEMS });
}

/* 실시간 요약. */
export function preprintSummary(rows, selected, qtyMap, unitId) {
  const batches = buildPreprintQueueBatches(rows, selected, qtyMap, unitId);
  const total = batches.reduce((a, b) => a + b.total, 0);
  const itemCount = new Set(batches.flatMap((b) => b.items.map((x) => x.sku))).size;
  return {
    unit: ppUnitInfo(unitId),
    batches,
    batchCount: batches.length,
    count: itemCount,
    total,
    perSheet: PP_PER_SHEET,
    actionable: batches.length > 0
  };
}

/* 예비 스티커 RPC 멱등 키. */
export function newPreprintRequestKey(now, rand) {
  const t = now == null ? Date.now() : Number(now);
  const r = rand == null ? Math.random().toString(36).slice(2, 10) : String(rand);
  return 'pp-' + t.toString(36) + '-' + r;
}
