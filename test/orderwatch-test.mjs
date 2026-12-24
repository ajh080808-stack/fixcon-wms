import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ORDER_BACKOFF_BASE_MS, ORDER_BACKOFF_MAX_MS, isUnprintedPaid,
  orderHeadsSignature, nextBackoffMs, diffFreshOrders, countUnprinted
} from '../assets/lib/orderwatch.js';
import {
  getPreset, buildLabelSequence, layoutExactSequence, buildLabelPages,
  planBoundaryLabel, boundaryShiftGroups, boundaryShiftWarning, MAX_LABELS
} from '../assets/lib/labels.js';
import {
  PP_UNITS, PP_SAFE_PRINT_MAX, ppUnitInfo, preprintRowQty,
  buildPreprintQueueBatches, preprintSummary, takeNextPreprintChunk, stockFilterToBulk
} from '../assets/lib/bulklabel.js';

/* v2.10.3
   ① 신규 주문 자동 갱신 — orderwatch.js (시그니처 · 백오프 · 미출력 배지)
   ② 예비 스티커 노란 구분 칸 포함(1장 279매 · 2장 559매 · singleCellBoundary · 밀림 경고)
   ③ [재고] 탭 접두어 필터 승계 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'assets/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'assets/styles.css'), 'utf8');
const cfg = fs.readFileSync(path.join(root, 'assets/config.js'), 'utf8');

// =====================================================================
// ① orderwatch.js
// =====================================================================
assert.equal(ORDER_BACKOFF_BASE_MS, 2000);
assert.equal(ORDER_BACKOFF_MAX_MS, 30000);
assert.deepEqual([0, 1, 2, 3, 4, 5, 99].map(nextBackoffMs), [2000, 4000, 8000, 16000, 30000, 30000, 30000]);
assert.equal(nextBackoffMs(-5), 2000);
assert.equal(nextBackoffMs(undefined), 2000);
assert.equal(nextBackoffMs('2'), 8000);

const headA = { order_id: '20261224-0000362', stage: 'NEW', printed_at: null, canceled: false, paid: 'T', cancel_kind: null, cancel_ack_at: null, updated_at: '2026-12-24T07:10:59+00:00' };
const headB = { order_id: '20261224-0000361', stage: 'PICKING', printed_at: '2026-12-24T07:00:00+00:00', canceled: false, paid: 'T', cancel_kind: null, cancel_ack_at: null, updated_at: '2026-12-24T06:59:00+00:00' };

// 빈 목록 · 순서 무관 · 결정성
assert.equal(orderHeadsSignature([]), '');
assert.equal(orderHeadsSignature(null), '');
assert.equal(orderHeadsSignature([headA, headB]), orderHeadsSignature([headB, headA]), '목록 순서가 달라도 같은 시그니처');
assert.equal(orderHeadsSignature([headA]), orderHeadsSignature([{ ...headA }]));

// fixcon-sync 가 매 폴링마다 updated_at=now() 로 덮어써도 시그니처가 그대로여야 재렌더·스크롤 점프가 없다
assert.equal(orderHeadsSignature([headA]), orderHeadsSignature([{ ...headA, updated_at: '2026-12-24T07:11:20+00:00' }]),
  'updated_at 만 바뀐 폴링은 같은 시그니처(불필요한 재렌더 금지)');

// 화면이 실제로 달라지는 변경은 모두 다른 시그니처
assert.notEqual(orderHeadsSignature([headA]), orderHeadsSignature([{ ...headA, printed_at: '2026-12-24T07:12:00+00:00' }]), '다른 PC 인쇄(printed_at)');
assert.notEqual(orderHeadsSignature([headA]), orderHeadsSignature([{ ...headA, stage: 'PICKING' }]), '피킹 시작(stage)');
assert.notEqual(orderHeadsSignature([headA]), orderHeadsSignature([{ ...headA, canceled: true }]), '취소(canceled)');
assert.notEqual(orderHeadsSignature([headA]), orderHeadsSignature([{ ...headA, paid: 'F' }]), '입금상태(paid)');
assert.notEqual(orderHeadsSignature([headA]), orderHeadsSignature([{ ...headA, cancel_kind: 'PARTIAL' }]), '부분취소(cancel_kind)');
assert.notEqual(orderHeadsSignature([headA]), orderHeadsSignature([{ ...headA, cancel_ack_at: '2026-12-24T07:13:00+00:00' }]), '취소 확인(cancel_ack_at)');
assert.notEqual(orderHeadsSignature([headA]), orderHeadsSignature([headA, { ...headA, order_id: '20261224-0000363' }]), '주문 추가');
assert.notEqual(orderHeadsSignature([headA, headB]), orderHeadsSignature([headA]), '주문 빠짐(피킹 완료 등)');

// 미출력 신규 주문 판별 · 건수
assert.equal(isUnprintedPaid(headA), true);
assert.equal(isUnprintedPaid(headB), false, 'printed_at 있으면 미출력 아님');
assert.equal(isUnprintedPaid({ ...headA, paid: 'F' }), false);
assert.equal(isUnprintedPaid({ ...headA, paid: '' }), false);
assert.equal(isUnprintedPaid({ ...headA, paid: ' t ' }), true, '소문자·공백 paid 도 T 로 인정');
assert.equal(isUnprintedPaid({ ...headA, canceled: true }), false);
assert.equal(isUnprintedPaid(null), false);

const known = new Set([headB.order_id, headA.order_id]);
assert.deepEqual(diffFreshOrders([headA, headB], known), [], '이미 아는 주문은 fresh 아님');
assert.deepEqual(diffFreshOrders([headA, headB], [headA.order_id]).map((o) => o.order_id), [headB.order_id].slice(0, 0), 'headB 는 printed 라 fresh 아님');
const headC = { ...headA, order_id: '20261224-0000363', updated_at: '2026-12-24T07:20:00+00:00' };
assert.deepEqual(diffFreshOrders([headC, headA], known).map((o) => o.order_id), ['20261224-0000363']);
assert.deepEqual(diffFreshOrders([headA, headB, headC, { ...headC, order_id: 'W', paid: 'F' }, { ...headC, order_id: 'X', canceled: true }, { ...headC, order_id: 'Y', printed_at: '2026-12-24T07:21:00+00:00' }], []).map((o) => o.order_id),
  [headA.order_id, headC.order_id], '미출력·입금완료·취소아님만');
assert.equal(countUnprinted([headA, headB, headC, { ...headC, order_id: 'Z', paid: 'F' }]), 2);
assert.equal(countUnprinted([]), 0);
assert.equal(countUnprinted(null), 0);

// =====================================================================
// ② 예비 스티커 노란 구분 칸 포함 (279매 / 559매)
// =====================================================================
assert.deepEqual(PP_UNITS.map((u) => u.id), ['280', '560', 'direct'], '기존 PP_UNITS id 유지');
assert.equal(ppUnitInfo('280').qty, 280, '기본값(boundary 없음) = 280매');
assert.equal(ppUnitInfo('280', false).qty, 280);
assert.equal(ppUnitInfo('280', false).label, '품목당 A4 1장 (280매)');
assert.equal(ppUnitInfo('280', true).qty, 279);
assert.equal(ppUnitInfo('280', true).label, '품목당 A4 1장 (279매)');
assert.equal(ppUnitInfo('280', true).pages, 1);
assert.equal(ppUnitInfo('560', false).qty, 560);
assert.equal(ppUnitInfo('560', false).label, '품목당 2장 (560매)');
assert.equal(ppUnitInfo('560', true).qty, 559);
assert.equal(ppUnitInfo('560', true).label, '품목당 2장 (559매)');
assert.equal(ppUnitInfo('560', true).pages, 2);
assert.equal(ppUnitInfo('direct', true).qty, 0, '직접 입력은 단위 수량 없음');
assert.equal(ppUnitInfo('direct', true).label, '1매씩 직접 입력');

assert.equal(preprintRowQty('FCV-1', '280', {}, false), 280);
assert.equal(preprintRowQty('FCV-1', '280', {}, true), 279);
assert.equal(preprintRowQty('FCV-1', '560', {}, true), 559);
assert.equal(preprintRowQty('FCV-1', 'direct', {}, true), 1);
assert.equal(preprintRowQty('FCV-1', 'direct', { 'FCV-1': 12 }, true), 12);

const rows2 = [
  { sku: 'PP-A', display_name: '엘지 A' },
  { sku: 'PP-B', display_name: '도시바 B' },
  { sku: 'PP-C', display_name: '엘지 C' }
];
const sel2 = new Set(['PP-A', 'PP-B']);

// boundary OFF: 기존 그대로
const q280off = buildPreprintQueueBatches(rows2, sel2, {}, '280', false);
assert.deepEqual(q280off.map((b) => [b.items[0].sku, b.total, b.pages]), [['PP-A', 280, 1], ['PP-B', 280, 1]]);
const q560off = buildPreprintQueueBatches(rows2, sel2, {}, '560', false);
assert.deepEqual(q560off.map((b) => [b.total, b.pages]), [[560, 2], [560, 2]]);
assert.equal(preprintSummary(rows2, sel2, {}, '280', false).total, 560);

// boundary ON: 1장 279매 / 2장 559매
const q280on = buildPreprintQueueBatches(rows2, sel2, {}, '280', true);
assert.deepEqual(q280on.map((b) => [b.items[0].sku, b.items[0].qty, b.total, b.pages]), [['PP-A', 279, 279, 1], ['PP-B', 279, 279, 1]]);
const q560on = buildPreprintQueueBatches(rows2, sel2, {}, '560', true);
assert.deepEqual(q560on.map((b) => [b.items[0].qty, b.total, b.pages]), [[559, 559, 2], [559, 559, 2]]);
const sumOn = preprintSummary(rows2, sel2, {}, '280', true);
assert.equal(sumOn.total, 558);
assert.equal(sumOn.boundary, true);
assert.equal(sumOn.unit.qty, 279);

// 7품목 × (1칸 + 279매) = 1,960칸 = 정확히 7쪽
const manyRows = Array.from({ length: 12 }, (_, i) => ({ sku: 'PP-' + String(i + 1).padStart(3, '0'), display_name: '품목 ' + (i + 1) }));
const allSel = new Set(manyRows.map((r) => r.sku));
const q7on = buildPreprintQueueBatches(manyRows.slice(0, 7), allSel, {}, '280', true).map((b) => ({ ...b, status: 'pending' }));
const chunk7 = takeNextPreprintChunk(q7on, null, null, true);
assert.equal(chunk7.indices.length, 7);
assert.equal(chunk7.total, 7 * 279, '스티커 1,953매');
assert.equal(chunk7.cells, 1960, '노란 구분 7칸 + 스티커 1,953매 = 1,960칸');
assert.equal(chunk7.pages, 7, '정확히 7장');
assert.equal(chunk7.pages <= 7, true);
assert.equal(PP_SAFE_PRINT_MAX, 1960);

const q12on = buildPreprintQueueBatches(manyRows, allSel, {}, '280', true).map((b) => ({ ...b, status: 'pending' }));
const drain = (bs) => {
  const out = [];
  for (let g = 0; g < 50; g++) {
    const c = takeNextPreprintChunk(bs, null, null, true);
    if (!c) break;
    out.push(c);
    c.batches.forEach((b) => { b.status = 'issued'; });
  }
  return out;
};
const chunks12 = drain(q12on);
assert.equal(chunks12.length, 2);
assert.deepEqual(chunks12[0].indices, [1, 2, 3, 4, 5, 6, 7]);
assert.equal(chunks12[0].pages, 7);
assert.equal(chunks12[0].total, 1953);
assert.equal(chunks12[0].cells, 1960);
assert.deepEqual(chunks12[1].indices, [8, 9, 10, 11, 12]);
assert.equal(chunks12[1].total, 5 * 279);
assert.equal(chunks12[1].cells, 5 * 280);
assert.equal(chunks12[1].pages, 5);

// 560매(2장) boundary ON: 1품목 = 559매 + 1칸 = 560칸 = 2쪽, 3품목 = 1,680칸 = 6쪽
const q560on5 = buildPreprintQueueBatches(manyRows.slice(0, 5), allSel, {}, '560', true).map((b) => ({ ...b, status: 'pending' }));
const c560a = takeNextPreprintChunk(q560on5, null, null, true);
assert.equal(c560a.indices.length, 3, '3품목 = 1,680칸 (4품목이면 2,240칸 > 1,960)');
assert.equal(c560a.cells, 3 * 560);
assert.equal(c560a.total, 3 * 559);
assert.equal(c560a.pages, 6);
c560a.batches.forEach((b) => { b.status = 'issued'; });
const c560b = takeNextPreprintChunk(q560on5, null, null, true);
assert.equal(c560b.indices.length, 2);
assert.equal(c560b.cells, 2 * 560);
assert.equal(c560b.pages, 4);

// boundary OFF 는 기존 280/560 동작 그대로
const q12off = buildPreprintQueueBatches(manyRows, allSel, {}, '280', false).map((b) => ({ ...b, status: 'pending' }));
const offChunk = takeNextPreprintChunk(q12off, null, null, false);
assert.equal(offChunk.indices.length, 7);
assert.equal(offChunk.total, 1960);
assert.equal(offChunk.pages, 7);

// ---- labels.js singleCellBoundary: 긴 품목명이어도 노란 구분 칸은 항상 정확히 1칸 ----
const p880 = getPreset('ILABEL880');
assert.equal(p880.cols * p880.rows, 280);
const longName = '(정) 아이폰 15 프로 맥스 아주아주 긴 품목 이름 테스트용 배터리 교체 부품 옵션 블랙 256GB';
// 옵션을 안 켰을 때는 긴 이름이 2칸(병합/이어쓰기)으로 커진다 — singleCellBoundary 가 실제로 필요함을 확인
const normalPlan = planBoundaryLabel({ sku: 'FCV-LONG', name: longName, product: longName, option: '', count: 279 },
  { w: p880.cellW, h: p880.cellH, gapX: p880.gapX, canMerge: true });
assert.equal(normalPlan.span, 2, '기본 계획에서는 긴 이름이 2칸을 쓴다');
const singlePlan = planBoundaryLabel({ sku: 'FCV-LONG', name: longName, product: longName, option: '', count: 279 },
  { w: p880.cellW, h: p880.cellH, gapX: p880.gapX, canMerge: true, singleCell: true });
assert.equal(singlePlan.span, 1, 'singleCell 이면 항상 1칸');
assert.equal(singlePlan.mode, 'single');

function mkRows(sku, name, n) {
  return Array.from({ length: n }, (_, i) => ({ serial_no: 'FC' + sku.replace(/\W/g, '') + String(i).padStart(4, '0'), sku, name, product: name, option: '' }));
}
const longRows = mkRows('LONG-1', longName, 279);
const seqLong = buildLabelSequence(longRows, { boundary: true, singleCellBoundary: true });
assert.equal(seqLong.length, 280, '구분 1칸 + 스티커 279매 = 280칸');
assert.equal(seqLong[0].boundary, true);
assert.equal(seqLong[0].singleCellBoundary, true);
const finalLong = layoutExactSequence(seqLong, p880, 1);
assert.equal(finalLong.length, 280, '2칸으로 커지지 않는다(covered 칸 없음)');
assert.equal(finalLong.filter((r) => r.boundaryCovered).length, 0);
assert.equal(finalLong[0].boundarySpan, 1);
assert.equal(finalLong[0].boundaryPlan.span, 1);
assert.equal(finalLong.filter((r) => !r.boundary).length, 279);
const pagesLong = buildLabelPages(finalLong, p880, 1);
assert.equal(pagesLong.length, 1, '딱 1장');
assert.equal(pagesLong[0].items.length, 280);

// 2품목 × (1칸 + 279매): 1쪽 = [셀0 구분A, 셀1~279 A 279매], 2쪽 = [셀0 구분B, 셀1~279 B 279매] — 밀림 0
const rowsA = mkRows('PP-A', '(정) 엘지 액정 A', 279);
const rowsB = mkRows('PP-B', '(카) 도시바 액정 B', 279);
const seq2 = buildLabelSequence(rowsA.concat(rowsB), { boundary: true, singleCellBoundary: true });
assert.equal(seq2.length, 560);
const final2 = layoutExactSequence(seq2, p880, 1);
assert.equal(final2.length, 560);
const pages2 = buildLabelPages(final2, p880, 1);
assert.equal(pages2.length, 2, '정확히 2쪽');
assert.equal(pages2[0].items.length, 280);
assert.equal(pages2[1].items.length, 280);
assert.equal(pages2[0].items[0].boundary, true);
assert.equal(pages2[0].items[0].sku, 'PP-A');
assert.equal(pages2[0].items[0].count, 279);
assert.equal(pages2[0].items.slice(1).every((r) => !r.boundary && r.sku === 'PP-A' && !r.boundaryCovered), true);
assert.equal(pages2[1].items[0].boundary, true);
assert.equal(pages2[1].items[0].sku, 'PP-B');
assert.equal(pages2[1].items[0].count, 279);
assert.equal(pages2[1].items.slice(1).every((r) => !r.boundary && r.sku === 'PP-B' && !r.boundaryCovered), true);

// singleCellBoundary 옵션은 layoutExactSequence opts 로만 줘도 동작
const seqNoTag = buildLabelSequence(longRows, { boundary: true });
const finalOpts = layoutExactSequence(seqNoTag, p880, 1, { singleCellBoundary: true });
assert.equal(finalOpts.length, 280);
assert.equal(finalOpts[0].boundarySpan, 1);

// ---- 밀림 경고: 이미 280/560매 단위 배치에 boundary ON 일 때만 ----
assert.equal(boundaryShiftWarning(buildLabelSequence(mkRows('OLD', '이미 280매', 280), { boundary: false }), p880, true).includes('280매'), true);
const warn280 = boundaryShiftWarning(buildLabelSequence(mkRows('OLD', '이미 280매', 280), { boundary: false }), p880, true);
assert.ok(warn280.startsWith('⚠️ 이미 280매 단위로 발급된 배치'), warn280);
assert.ok(warn280.includes('[노란 구분 칸 포함](279매)'), warn280);
assert.ok(warn280.includes('구분 칸을 꺼 주세요'), warn280);
assert.equal(boundaryShiftWarning(buildLabelSequence(mkRows('OLD', '이미 280매', 280), { boundary: false }), p880, false), '', 'boundary OFF 면 경고 없음');
assert.equal(boundaryShiftWarning(buildLabelSequence(rowsA, { boundary: true, singleCellBoundary: true }), p880, true), '', '279매 배치 boundary ON 은 경고 없음');
assert.equal(boundaryShiftWarning(buildLabelSequence(mkRows('B560', '560매', 560), { boundary: false }), p880, true).includes('280매 단위'), true, '560은 280의 배수라 경고');
assert.equal(boundaryShiftWarning(buildLabelSequence(mkRows('B279', '559매', 559) /* 559는 배수 아님 */, { boundary: false }), p880, true), '', '559매는 배수 아님');
assert.deepEqual(boundaryShiftGroups(buildLabelSequence(mkRows('G', 'g', 280), { boundary: false }), p880), [{ sku: 'G', count: 280 }]);
assert.deepEqual(boundaryShiftGroups(buildLabelSequence(rowsA, { boundary: true, singleCellBoundary: true }), p880), []);
assert.ok(MAX_LABELS === 2000);

// =====================================================================
// ③ [재고] 탭 접두어 필터
// =====================================================================
assert.deepEqual(stockFilterToBulk({ cat1: '1', prefix: '(정)', search: '' }), { cat1: '1', cat2: '', cat3: '', cat4: '', prefix: '(정)', search: '' });

// =====================================================================
// 정적 검증: app.js / index.html / styles.css / config.js
// =====================================================================
assert.ok(cfg.includes("version: '2.11.0'"), 'config version 2.10.7');
assert.ok(html.includes('assets/app.js?v=20261224l'), 'app.js cache busting 20261224l');
assert.ok(html.includes('assets/styles.css?v=20261224l'), 'styles.css cache busting 20261224l');

// orderwatch 연결
assert.ok(app.includes("from './lib/orderwatch.js'"), 'orderwatch import');
assert.ok(app.includes('orderHeadsSignature(heads)'), 'heads signature');
assert.ok(app.includes('nextBackoffMs(realtimeRetry)'), 'realtime backoff');
assert.ok(app.includes('diffFreshOrders(heads, state.knownOrders)'), 'fresh diff');
assert.ok(app.includes('countUnprinted(heads)'), 'unprinted badge count');
assert.ok(!app.includes('if (!fresh.length) return;'), '조기 종료 제거됨');
assert.ok(app.includes("if ((fresh.length || sigChanged) && !pickReloaded)"), '시그니처 변경 시에도 피킹 목록 갱신');
assert.ok(app.includes("if (state.pick.ctx) state.pickDirty = true;"), '모달 열려 있으면 미루기');
assert.ok(app.includes('if (state.pickDirty)'), '모달 닫을 때 미뤄 둔 갱신');
// 폴링 20초 · 숨김 탭 제외 · 중복 실행 방지
assert.ok(app.includes("if (!document.hidden && state.session) scheduleOrderScan();"), '20s poll only when visible+session');
assert.ok(app.includes('}, 20000);'), '20000ms poll');
assert.ok(app.includes('if (orderScanInFlight) { orderScanQueued = true; return; }'), 'inFlight guard');
// Realtime 재연결
for (const s of ['SUBSCRIBED', 'CHANNEL_ERROR', 'TIMED_OUT', "'CLOSED'"]) {
  assert.ok(app.includes(s), 'realtime status ' + s);
}
assert.ok(app.includes('function scheduleRealtimeReconnect()'), 'realtime reconnect');
assert.ok(app.includes("document.addEventListener('visibilitychange'"), 'visibilitychange listener');
assert.ok(app.includes("window.addEventListener('focus'"), 'focus listener');
assert.ok(app.includes("window.addEventListener('online'"), 'online listener');
assert.ok(app.includes("event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN'"), 'token refresh/sign-in handling');
assert.ok(app.includes('sb.realtime.setAuth(session.access_token)'), 'realtime.setAuth on token refresh');
// 일시 오류 → connChip 재연결 중… → 연결됨
assert.ok(app.includes('orderFetchFails >= 3'), '3 consecutive failures');
assert.ok(app.includes("chip.textContent = '재연결 중…'"), 'connChip reconnecting text');
assert.ok(app.includes("chip.textContent = '연결됨'"), 'connChip recovered text');
// 배지
assert.ok(app.includes('function applyPickNewBadge(count)'), 'pick badge function');
assert.ok(app.includes('pick-new-badge'), 'pick-new-badge class');
assert.ok(css.includes('.pick-new-badge'), 'pick-new-badge css');
assert.ok(css.includes('.pick-new-badge[hidden]'), 'pick-new-badge hidden css');

// 예비 스티커 boundary UI · 연결
assert.ok(html.includes('id="ppBoundary"'), 'ppBoundary checkbox');
assert.ok(html.includes('노란 구분 칸 포함'), 'ppBoundary label');
assert.ok(html.includes('1장 279매'), '279매 안내');
const ppRowHtml = html.slice(html.indexOf('<div class="pp-row">'), html.indexOf('</div>', html.indexOf('<div class="pp-row">')));
assert.ok(ppRowHtml.indexOf('id="ppUnit"') < ppRowHtml.indexOf('id="ppBoundary"'), 'ppUnit 바로 옆에 ppBoundary');
assert.ok(css.includes('.pp-boundary'), 'pp-boundary css');
assert.ok(css.includes('.lv-boundary-warn'), 'lv-boundary-warn css');
assert.ok(html.includes('id="bulkBoundaryNote"'), '일괄 라벨 안내 문구');
assert.ok(html.includes('노란 구분 칸 포함 시 1장 279매 / 미포함 시 280매'), '일괄 라벨 279/280 안내');
assert.ok(app.includes('boundary, singleCellBoundary: boundary, pageHeader: true'), 'preprint printer open boundary+singleCell');
assert.ok(app.includes('const boundary = !!q.boundary;'), 'queue boundary reused on reopen');
assert.ok(app.includes('takeNextPreprintChunk(q && q.batches, null, null, !!(q && q.boundary))'), 'chunk boundary aware');
assert.ok(app.includes('buildPreprintQueueBatches(ppFilteredRows(), state.preprint.selected, state.preprint.qty, unit, boundary)'), 'queue build boundary aware');
assert.ok(app.includes('function syncPpUnitSelect()'), 'unit option label sync');
assert.ok(app.includes('279매') || app.includes('279'), '279 label/help');
assert.ok(fs.readFileSync(path.join(root, 'assets/lib/labels.js'), 'utf8').includes("id=\"lvBoundaryWarn\""), 'warning element in preview modal');

// 재고 탭 접두어 필터
const stockFiltersHtml = html.slice(html.indexOf('<div class="stock-filters">'), html.indexOf('</div>', html.indexOf('<div class="stock-filters">')));
assert.ok(stockFiltersHtml.indexOf('id="stockCat2"') >= 0 && stockFiltersHtml.indexOf('id="stockPrefix"') > stockFiltersHtml.indexOf('id="stockCat2"'), 'stockPrefix after stockCat2');
const afterCat2 = stockFiltersHtml.slice(stockFiltersHtml.indexOf('id="stockCat2"'));
const nextAfterCat2 = afterCat2.slice(afterCat2.indexOf('</select>') + 9).trim();
assert.ok(nextAfterCat2.startsWith('<select id="stockPrefix"'), 'stockCat2 바로 다음 칸이 stockPrefix: ' + nextAfterCat2.slice(0, 60));
assert.ok(app.includes('matchesNamePrefix(s, state.stock.prefix)'), 'stock prefix filter');
assert.ok(app.includes("renderPrefixSelect('stockPrefix', state.stock, stockBaseFiltered())"), 'stock prefix options');
assert.ok(app.includes("bindPrefixSelect('stockPrefix', state.stock"), 'stock prefix binding');
assert.ok(app.includes('state.bulk.prefix = b.prefix || \'\';'), 'stock->bulk prefix carry');
assert.ok(/stock: \{ page: 1, search: '', cat1: '', cat2: '', cat3: '', cat4: '', prefix: '',/.test(app), 'state.stock.prefix');

console.log('orderwatch-test PASSED (v2.10.4: orderwatch + 예비 스티커 279매 boundary + 재고 접두어)');
