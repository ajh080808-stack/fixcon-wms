/* 재고 일괄 라벨 발급·인쇄 도우미 (순수 함수)

   - [입고·라벨] → [라벨 인쇄 · 초기 전환] 맨 위 "재고 일괄 라벨 발급·인쇄" 패널과
     [재고] 탭의 [현재 분류 라벨 뽑기] 가 함께 쓴다.
   - 미부착 버킷(unlabeled_qty) 안에서만 발급한다(0 ~ unlabeled_qty 로 제한).
   - 안전 가드: 아이라벨 880 1페이지(280칸)를 넘으면 페이지 수를 안내하고,
     1,000장을 넘으면 확인 모달을 한 번 더 띄우며, 한 번에 최대 2,000장(서버 RPC 한도)까지다. */

import { deepestSelected, itemMatchesCategory } from './categories.js';

export const BULK_WARN_OVER = 280;
export const BULK_CONFIRM_OVER = 1000;
export const BULK_HARD_MAX = 2000;
export const BULK_MAX_ITEMS = 500;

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

/* 실시간 요약 + 안전 가드 판정. */
export function bulkSummary(rows, selected, qtyMap, preset) {
  const items = buildBulkIssueItems(rows, selected, qtyMap);
  const total = items.reduce((a, x) => a + x.qty, 0);
  const perPage = perPageFor(preset);
  const pages = estimateBulkPages(total, preset);
  const count = items.length;
  const selCount = selected instanceof Set ? selected.size : (selected || []).length;
  return {
    items, count, selCount, total, pages, perPage,
    overPage: total > perPage,
    overConfirm: total > BULK_CONFIRM_OVER,
    overMax: total > BULK_HARD_MAX,
    overItems: count > BULK_MAX_ITEMS,
    canIssue: count > 0 && total > 0 && total <= BULK_HARD_MAX && count <= BULK_MAX_ITEMS
  };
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
