import assert from 'node:assert/strict';
import {
  BULK_WARN_OVER, BULK_CONFIRM_OVER, BULK_HARD_MAX, BULK_MAX_ITEMS,
  clampIssueQty, clampSplitQty, perPageFor, estimateBulkPages, presetShortName,
  bulkFilterRows, buildBulkIssueItems, bulkSummary, stockFilterToBulk, newBulkRequestKey,
  splitBulkQueue, queueBatchToRpcItems, estimatePagesWithBoundary, BULK_SPLIT_OPTIONS, BULK_SPLIT_DEFAULT,
  PP_SAFE_PRINT_MAX, PP_SAFE_PRINT_SHEETS, PP_PER_SHEET, takeNextPreprintChunk, preprintChunkRequestKey
} from '../assets/lib/bulklabel.js';
import {
  getPreset, buildLabelSequence, buildLabelPages, pageHeaderGroups, pageHeaderText, MAX_LABELS
} from '../assets/lib/labels.js';
import { buildCategoryIndex } from '../assets/lib/categories.js';

// ---- 발급 매수 제한(0 ~ unlabeled_qty) ----
assert.equal(clampIssueQty(5, 10), 5);
assert.equal(clampIssueQty(10, 10), 10);
assert.equal(clampIssueQty(99, 10), 10);
assert.equal(clampIssueQty(-3, 10), 0);
assert.equal(clampIssueQty('abc', 10), 0);
assert.equal(clampIssueQty(2.9, 10), 2);
assert.equal(clampIssueQty(5, 0), 0);
assert.equal(clampIssueQty('7', 10), 7);

// ---- 페이지 계산: 아이라벨 880 = 280칸, CL923 = 230칸, 롤 = 1매 1쪽 ----
const p880 = getPreset('ILABEL880');
const p923 = getPreset('CL923');
const roll = getPreset('THERMAL_40x20');
assert.equal(BULK_WARN_OVER, 280);
assert.equal(BULK_CONFIRM_OVER, 1000);
assert.equal(BULK_HARD_MAX, 2000);
assert.equal(perPageFor(p880), 280);
assert.equal(perPageFor(p923), 230);
assert.equal(perPageFor(roll), 1);
assert.equal(estimateBulkPages(0, p880), 0);
assert.equal(estimateBulkPages(1, p880), 1);
assert.equal(estimateBulkPages(280, p880), 1);
assert.equal(estimateBulkPages(281, p880), 2);
assert.equal(estimateBulkPages(1001, p880), 4);
assert.equal(estimateBulkPages(3, roll), 3);
assert.equal(presetShortName(p880), '아이라벨 880');
assert.equal(presetShortName(p923), '아이라벨 CL923');

// ---- 분류 4단계 연동 필터 + 검색 + 미부착만 ----
const cats = [
  { category_no: '1', name: '액정', parent_no: '', depth: 1, path: '액정', sort_order: 1 },
  { category_no: '11', name: '11 시리즈', parent_no: '1', depth: 2, path: '액정 > 11 시리즈', sort_order: 1 },
  { category_no: '111', name: '11 프로', parent_no: '11', depth: 3, path: '액정 > 11 시리즈 > 11 프로', sort_order: 1 },
  { category_no: '1111', name: '11 Pro 일반', parent_no: '111', depth: 4, path: '액정 > 11 시리즈 > 11 프로 > 11 Pro 일반', sort_order: 1 },
  { category_no: '2', name: '배터리', parent_no: '', depth: 1, path: '배터리', sort_order: 2 }
];
const catIndex = buildCategoryIndex(cats);
const stockView = [
  { sku: 'FCV-000003', display_name: '11 Pro 맥스 터치', product_name: '터치', option_name: 'A', model: '11 Pro', category_no: '1111', category_path: '액정 > 11 시리즈 > 11 프로 > 11 Pro 일반', unlabeled_qty: 5, physical_qty: 5 },
  { sku: 'FCV-000001', display_name: '11 액정-도시바', product_name: '액정', option_name: 'B', model: '11', category_no: '111', category_path: '액정 > 11 시리즈 > 11 프로', unlabeled_qty: 21, physical_qty: 21 },
  { sku: 'FCV-000002', display_name: '11 액정-젠지', product_name: '액정', option_name: 'C', model: '11', category_no: '111', category_path: '액정 > 11 시리즈 > 11 프로', unlabeled_qty: 0, physical_qty: 3 },
  { sku: 'FCV-000900', display_name: '배터리 11', product_name: '배터리', option_name: '', model: '11', category_no: '2', category_path: '배터리', unlabeled_qty: 7, physical_qty: 7 }
];
const onlyUnlabeled = bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: true }, catIndex);
assert.deepEqual(onlyUnlabeled.map((r) => r.sku), ['FCV-000001', 'FCV-000003']);
const withZero = bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: false }, catIndex);
assert.deepEqual(withZero.map((r) => r.sku), ['FCV-000001', 'FCV-000002', 'FCV-000003']);
const deep = bulkFilterRows(stockView, { cat1: '1', cat2: '11', cat3: '111', cat4: '1111', onlyUnlabeled: true }, catIndex);
assert.deepEqual(deep.map((r) => r.sku), ['FCV-000003']);
const search = bulkFilterRows(stockView, { search: '젠지', onlyUnlabeled: true }, catIndex);
assert.deepEqual(search.map((r) => r.sku), []); // 미부착 0 이라 제외
const searchAll = bulkFilterRows(stockView, { search: '젠지', onlyUnlabeled: false }, catIndex);
assert.deepEqual(searchAll.map((r) => r.sku), ['FCV-000002']);
const optionHit = bulkFilterRows(stockView, { search: '배터리', onlyUnlabeled: true }, catIndex);
assert.deepEqual(optionHit.map((r) => r.sku), ['FCV-000900']);

// ---- 선택 품목 발급 목록/요약 ----
const rows = onlyUnlabeled; // FCV-000001(21), FCV-000003(5)
const sel = new Set(['FCV-000001', 'FCV-000003']);
const items = buildBulkIssueItems(rows, sel, {});
assert.deepEqual(items, [{ sku: 'FCV-000001', qty: 21 }, { sku: 'FCV-000003', qty: 5 }]);
assert.deepEqual(buildBulkIssueItems(rows, sel, { 'FCV-000001': 1, 'FCV-000003': 1 }), [{ sku: 'FCV-000001', qty: 1 }, { sku: 'FCV-000003', qty: 1 }]);
assert.deepEqual(buildBulkIssueItems(rows, sel, { 'FCV-000001': 0, 'FCV-000003': 99 }), [{ sku: 'FCV-000003', qty: 5 }]); // 0 제외, 상한 클램프

let sum = bulkSummary(rows, sel, { 'FCV-000001': 1, 'FCV-000003': 1 }, p880);
assert.equal(sum.count, 2);
assert.equal(sum.total, 2);
assert.equal(sum.pages, 1);
assert.equal(sum.overPage, false);
assert.equal(sum.overConfirm, false);
assert.equal(sum.canIssue, true);

// 1페이지(280) 초과 안내, 1,000장 초과 확인, 2,000장 초과 차단
sum = bulkSummary(rows, sel, { 'FCV-000001': 21, 'FCV-000003': 5 }, p880);
assert.equal(sum.total, 26);
assert.equal(sum.overPage, false);
const big = [{ sku: 'A', unlabeled_qty: 1500 }, { sku: 'B', unlabeled_qty: 600 }];
const bigSel = new Set(['A', 'B']);
sum = bulkSummary(big, bigSel, {}, p880);
assert.equal(sum.total, 2100);
assert.equal(sum.overMax, true);
assert.equal(sum.overConfirm, true);
assert.equal(sum.canIssue, false);
sum = bulkSummary(big, new Set(['A']), {}, p880);
assert.equal(sum.total, 1500);
assert.equal(sum.overPage, true);
assert.equal(sum.overConfirm, true);
assert.equal(sum.overMax, false);
assert.equal(sum.pages, 6);
assert.equal(sum.canIssue, true);
sum = bulkSummary([{ sku: 'A', unlabeled_qty: 300 }], new Set(['A']), {}, p880);
assert.equal(sum.overPage, true);
assert.equal(sum.overConfirm, false);
assert.equal(sum.canIssue, true);
sum = bulkSummary([{ sku: 'A', unlabeled_qty: 1000 }], new Set(['A']), {}, p880);
assert.equal(sum.overConfirm, false); // 정확히 1,000장은 모달 없음
sum = bulkSummary([{ sku: 'A', unlabeled_qty: 1001 }], new Set(['A']), {}, p880);
assert.equal(sum.overConfirm, true);
// 품목 수 상한(500)
const many = Array.from({ length: 501 }, (_, i) => ({ sku: 'S' + i, unlabeled_qty: 1 }));
sum = bulkSummary(many, new Set(many.map((r) => r.sku)), {}, p880);
assert.equal(sum.overItems, true);
assert.equal(sum.canIssue, false);
assert.equal(BULK_MAX_ITEMS, 500);

// ---- 재고 탭 필터 승계 (v2.10.2: 접두어 prefix 도 함께) ----
assert.deepEqual(stockFilterToBulk({ cat1: '1', cat2: '11', cat3: '111', cat4: '', prefix: '(정)', search: '11 Pro', onlyStock: true, part: 'X' }),
  { cat1: '1', cat2: '11', cat3: '111', cat4: '', prefix: '(정)', search: '11 Pro' });
assert.deepEqual(stockFilterToBulk(null), { cat1: '', cat2: '', cat3: '', cat4: '', prefix: '', search: '' });

// ---- 멱등 키 ----
const k1 = newBulkRequestKey(1000, 'abcd1234');
assert.equal(k1, newBulkRequestKey(1000, 'abcd1234'));
assert.notEqual(k1, newBulkRequestKey(1001, 'abcd1234'));
assert.ok(k1.startsWith('bulk-'));

// ---- 라벨 도면: 일괄 배치 최대 2,000장까지 잘리지 않는다(경계 라벨 포함) ----
assert.equal(MAX_LABELS, 2000);
const seqRows = [];
for (let i = 0; i < 300; i++) seqRows.push({ serial_no: 'FC' + String(i).padStart(9, '0'), sku: i < 150 ? 'A' : 'B', name: '품목' });
const seq = buildLabelSequence(seqRows, { boundary: true });
assert.equal(seq.filter((r) => !r.boundary).length, 300);
assert.equal(seq.filter((r) => r.boundary).length, 2);
const maxRows = Array.from({ length: 2100 }, (_, i) => ({ serial_no: 'FC' + String(i).padStart(9, '0'), sku: 'S' + Math.floor(i / 400), name: '품목' }));
const capped = buildLabelSequence(maxRows, { boundary: true });
assert.equal(capped.filter((r) => !r.boundary).length, 2000);
assert.equal(capped.filter((r) => r.boundary).length, 5);

// ---- v2.6: 2,000장 초과는 막지 않고 대량 인쇄 대기 큐 모드로 ----
assert.equal(BULK_SPLIT_DEFAULT, 1000);
assert.deepEqual(BULK_SPLIT_OPTIONS, [1000, 560, 840, 1120, 1680, 2000]);
assert.equal(clampSplitQty(840), 840);
assert.equal(clampSplitQty(0), 1000);
assert.equal(clampSplitQty(9999), 2000);
sum = bulkSummary(big, bigSel, {}, p880); // 1,500 + 600 = 2,100장
assert.equal(sum.total, 2100);
assert.equal(sum.overMax, true);
assert.equal(sum.canIssue, false); // 단일 배치로는 불가
assert.equal(sum.queueMode, true); // 대량 큐로는 가능
assert.equal(sum.canQueue, true);
assert.equal(sum.actionable, true); // 버튼은 살아 있다
assert.equal(bulkSummary([{ sku: 'A', unlabeled_qty: 50 }], new Set(['A']), {}, p880).queueMode, false);

// 분할: 기본 1,000장 — 품목 단위로 깔끔하게 묶고, 초과 품목은 이어서 나눈다
const splitItems = [{ sku: 'A', qty: 600 }, { sku: 'B', qty: 300 }, { sku: 'C', qty: 500 }, { sku: 'D', qty: 2500 }, { sku: 'E', qty: 100 }];
const q1000 = splitBulkQueue(splitItems, { maxQty: 1000, maxItems: 500, preset: p880, boundary: true });
assert.deepEqual(q1000.map((b) => [b.index, b.total, b.itemCount, b.items.map((x) => x.sku).join(',')]), [
  [1, 900, 2, 'A,B'], [2, 500, 1, 'C'], [3, 1000, 1, 'D'], [4, 1000, 1, 'D'], [5, 500, 1, 'D'], [6, 100, 1, 'E']
]);
assert.deepEqual(q1000[2].items[0], { sku: 'D', qty: 1000, part: 1, parts: 3 });
assert.deepEqual(q1000[4].items[0], { sku: 'D', qty: 500, part: 3, parts: 3 });
// 모든 배치가 RPC 한도(2,000장·500품목) 이하
assert.ok(q1000.every((b) => b.total <= 2000 && b.itemCount <= 500));
assert.deepEqual(queueBatchToRpcItems(q1000[2]), [{ sku: 'D', qty: 1000 }]);
// 560장(2쪽) 단위: 560을 넘는 품목 A(600)는 560 + 40 으로 이어 나누고, 작은 품목 B(300)는 별도 배치
const q560 = splitBulkQueue([{ sku: 'A', qty: 600 }, { sku: 'B', qty: 300 }], { maxQty: 560, maxItems: 500, preset: p880, boundary: true });
assert.deepEqual(q560.map((b) => [b.total, b.itemCount]), [[560, 1], [40, 1], [300, 1]]);
assert.deepEqual(q560[0].items[0], { sku: 'A', qty: 560, part: 1, parts: 2 });
assert.deepEqual(q560[1].items[0], { sku: 'A', qty: 40, part: 2, parts: 2 });
// 분할 단위보다 작은 품목들은 한 배치에 함께 묶는다
assert.deepEqual(splitBulkQueue([{ sku: 'A', qty: 200 }, { sku: 'B', qty: 159 }, { sku: 'C', qty: 202 }], { maxQty: 560, maxItems: 500 }).map((b) => [b.total, b.itemCount]), [[359, 2], [202, 1]]);
// 840·1120·1680 단위
assert.deepEqual(splitBulkQueue([{ sku: 'A', qty: 3000 }], { maxQty: 840, maxItems: 500 }).map((b) => b.total), [840, 840, 840, 480]);
assert.deepEqual(splitBulkQueue([{ sku: 'A', qty: 5000 }], { maxQty: 1680, maxItems: 500 }).map((b) => b.total), [1680, 1680, 1640]);
assert.deepEqual(splitBulkQueue([{ sku: 'A', qty: 5000 }], { maxQty: 2000, maxItems: 500 }).map((b) => b.total), [2000, 2000, 1000]);
// 품목 500개 한도도 지킨다(1개씩 600품목 → 500품목 + 100품목)
const manyItems = Array.from({ length: 600 }, (_, i) => ({ sku: 'S' + String(i).padStart(4, '0'), qty: 1 }));
const qItems = splitBulkQueue(manyItems, { maxQty: 1000, maxItems: 500, preset: p880 });
assert.deepEqual(qItems.map((b) => [b.total, b.itemCount]), [[500, 500], [100, 100]]);
// 전체 39,481장·2,295품목(실제 규모) — 1,000장 단위면 40개 내외, 모두 한도 이하
const hugeItems = Array.from({ length: 2295 }, (_, i) => ({ sku: 'H' + i, qty: 17 }));
const qHuge = splitBulkQueue(hugeItems, { maxQty: 1000, maxItems: 500, preset: p880 });
const hugeTotal = qHuge.reduce((a, b) => a + b.total, 0);
assert.equal(hugeTotal, 2295 * 17);
assert.ok(qHuge.every((b) => b.total <= 1000 && b.itemCount <= 500));
assert.ok(qHuge.length >= 40 && qHuge.length <= 42);
// 구분 칸 포함 페이지 추정
assert.equal(estimatePagesWithBoundary(280, 1, p880, true), 2);
assert.equal(estimatePagesWithBoundary(280, 1, p880, false), 1);
assert.equal(q1000[0].pages, Math.ceil((900 + 2) / 280));

// =====================================================================
// v2.10.1: 예비 스티커 대기 큐 한 번에 묶음 발급 + 인쇄 (takeNextPreprintChunk)
// =====================================================================
assert.equal(MAX_LABELS, 2000, 'labels.js MAX_LABELS = 2000 (브라우저 인쇄 1회 한도)');
assert.equal(PP_PER_SHEET, 280);
assert.equal(PP_SAFE_PRINT_MAX, 1960, '7 × 280 = 1,960매 — 2,000 안쪽의 최대 안전 묶음');
assert.equal(PP_SAFE_PRINT_SHEETS, 7);
assert.ok(PP_SAFE_PRINT_MAX <= MAX_LABELS && PP_SAFE_PRINT_MAX % PP_PER_SHEET === 0);

const ppBatch = (i, qty, sku) => ({
  index: i, status: 'pending', items: [{ sku: sku || ('PP-' + String(i).padStart(3, '0')), qty }],
  total: qty, itemCount: 1, pages: Math.ceil(qty / PP_PER_SHEET)
});
/* 배치 목록에서 묶음을 차례로 꺼내며 발급된 배치를 issued 로 바꿔 나간다 */
function drainChunks(batches) {
  const out = [];
  for (let guard = 0; guard < 100; guard++) {
    const c = takeNextPreprintChunk(batches);
    if (!c) break;
    out.push(c);
    c.batches.forEach((b) => { b.status = 'issued'; });
  }
  return out;
}

// 280매(1장) 12개 → 7개(1,960매=7장) + 5개(1,400매=5장)
{
  const bs = Array.from({ length: 12 }, (_, i) => ppBatch(i + 1, 280));
  const chunks = drainChunks(bs);
  assert.equal(chunks.length, 2);
  assert.deepEqual(chunks[0].indices, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(chunks[0].total, 1960);
  assert.equal(chunks[0].pages, 7);
  assert.equal(chunks[0].itemCount, 7);
  assert.equal(chunks[0].items.length, 7);
  assert.ok(chunks[0].items.every((x) => x.qty === 280));
  assert.deepEqual(chunks[1].indices, [8, 9, 10, 11, 12]);
  assert.equal(chunks[1].total, 1400);
  assert.equal(chunks[1].pages, 5);
}

// 560매(2장) 5개 → 3개(1,680매=6장) + 2개(1,120매=4장)
{
  const bs = Array.from({ length: 5 }, (_, i) => ({ ...ppBatch(i + 1, 560), pages: 2 }));
  const chunks = drainChunks(bs);
  assert.equal(chunks.length, 2);
  assert.deepEqual(chunks[0].indices, [1, 2, 3]);
  assert.equal(chunks[0].total, 1680);
  assert.equal(chunks[0].pages, 6);
  assert.deepEqual(chunks[1].indices, [4, 5]);
  assert.equal(chunks[1].total, 1120);
  assert.equal(chunks[1].pages, 4);
}

// 직접 입력 경계: [600,600,600,600] → 3개 1,800매(7장) + 1개 600매 / [1000,1000,500] → 1000 + 1500
{
  const bs = Array.from({ length: 4 }, (_, i) => ({ ...ppBatch(i + 1, 600), pages: 3 }));
  const chunks = drainChunks(bs);
  assert.deepEqual(chunks.map((c) => c.total), [1800, 600]);
  assert.equal(chunks[0].pages, 7);

  const bs2 = [
    { ...ppBatch(1, 1000), items: [{ sku: 'A', qty: 1000 }], pages: 4 },
    { ...ppBatch(2, 1000), items: [{ sku: 'B', qty: 1000 }], pages: 4 },
    { ...ppBatch(3, 500), items: [{ sku: 'C', qty: 500 }], pages: 2 }
  ];
  const c2 = drainChunks(bs2);
  assert.deepEqual(c2.map((c) => c.total), [1000, 1500], '1000+1000=2000 > 1960 이므로 첫 묶음은 1000매만');
  assert.deepEqual(c2[1].indices, [2, 3]);
}

// 단일 초과 배치(직접 입력 2,800매): 그 배치 하나만 그대로 <=2,800 RPC 한도 내로 가져간다
{
  const huge = { index: 1, status: 'pending', items: [{ sku: 'BIG', qty: 2800 }], total: 2800, itemCount: 1, pages: 10 };
  const next = { ...ppBatch(2, 280) };
  const c1 = takeNextPreprintChunk([huge, next]);
  assert.deepEqual(c1.indices, [1]);
  assert.equal(c1.total, 2800);
  assert.equal(c1.pages, 10);
  assert.deepEqual(c1.items, [{ sku: 'BIG', qty: 2800 }]);
  huge.status = 'issued';
  const c2 = takeNextPreprintChunk([huge, next]);
  assert.deepEqual(c2.indices, [2]);
  assert.equal(c2.total, 280);

  // 초과 배치가 앞이 아니어도 순서를 지킨다: [500, 2800, 300] → [500] → [2800] → [300]
  const a = { ...ppBatch(1, 500), items: [{ sku: 'A', qty: 500 }] };
  const big = { ...ppBatch(2, 2800), items: [{ sku: 'BIG', qty: 2800 }], pages: 10 };
  const c = { ...ppBatch(3, 300), items: [{ sku: 'C', qty: 300 }], pages: 2 };
  const got = drainChunks([a, big, c]);
  assert.deepEqual(got.map((x) => x.indices), [[1], [2], [3]]);
  assert.deepEqual(got.map((x) => x.total), [500, 2800, 300]);
}

// p_items 합산: 같은 SKU 가 두 배치에 나뉘어 있어도 SKU 별로 합쳐 하나의 p_items 로
{
  const bs = [
    { index: 1, status: 'pending', items: [{ sku: 'A', qty: 400 }, { sku: 'B', qty: 100 }], total: 500, itemCount: 2, pages: 2 },
    { index: 2, status: 'pending', items: [{ sku: 'A', qty: 300 }, { sku: 'C', qty: 200 }], total: 500, itemCount: 2, pages: 2 }
  ];
  const c1 = takeNextPreprintChunk(bs);
  assert.equal(c1.total, 1000);
  assert.equal(c1.itemCount, 4);
  assert.deepEqual(c1.items, [{ sku: 'A', qty: 700 }, { sku: 'B', qty: 100 }, { sku: 'C', qty: 200 }]);
  assert.equal(c1.items.reduce((a, x) => a + x.qty, 0), 1000);
}

// failed 배치도 대기처럼 다시 묶음에 포함, issued/printed 는 제외
{
  const bs = [
    { ...ppBatch(1, 280), status: 'printed' },
    { ...ppBatch(2, 280), status: 'issued' },
    { ...ppBatch(3, 280), status: 'failed' },
    { ...ppBatch(4, 280), status: 'pending' }
  ];
  const c = takeNextPreprintChunk(bs);
  assert.deepEqual(c.indices, [3, 4]);
  assert.equal(c.total, 560);
  assert.equal(takeNextPreprintChunk(bs.filter((b) => b.status === 'printed')), null);
  assert.equal(takeNextPreprintChunk([]), null);
  assert.equal(takeNextPreprintChunk(null), null);
}

// 품목 수 500 한도: 600배치(각 1품목 1매) → 500 + 100
{
  const bs = Array.from({ length: 600 }, (_, i) => ({ index: i + 1, status: 'pending', items: [{ sku: 'S' + i, qty: 1 }], total: 1, itemCount: 1, pages: 1 }));
  const chunks = drainChunks(bs);
  assert.deepEqual(chunks.map((c) => c.batches.length), [500, 100]);
  assert.ok(chunks.every((c) => c.itemCount <= 500));
}

// 멱등 키: 같은 묶음이면 항상 같은 키, 묶음이 바뀌면 다른 키
{
  const bs = Array.from({ length: 7 }, (_, i) => ({ ...ppBatch(i + 1, 280), requestKey: 'pp-k' + i + '-abcd1234' }));
  const k1 = preprintChunkRequestKey(bs);
  const k2 = preprintChunkRequestKey(bs.map((b) => ({ ...b })));
  assert.equal(k1, k2);
  assert.ok(k1.length <= 120, 'RPC request_key 120자 제한 이내');
  assert.ok(k1.startsWith('ppc-'));
  assert.notEqual(k1, preprintChunkRequestKey(bs.slice(0, 6)));
  assert.notEqual(k1, preprintChunkRequestKey(bs.slice().reverse()));
}

// =====================================================================
// v2.10.1: 다품목 묶음 인쇄의 페이지별 상단 헤더 일치 검증 (labels.js)
//   280매=1쪽 · 560매=2쪽이라 7품목(1,960매) 묶음은 7쪽, 각 쪽 헤더가 그 쪽 SKU 와 일치
//   직접 입력(임의 수량)으로 한 쪽에 두 SKU 가 섞이면 'SKU 외 N품목 · 총 N칸' 으로 안전 표시
// =====================================================================
{
  const p = p880;
  // 280매 모드 7품목 = 1,960매
  const rows280 = [];
  for (let k = 0; k < 7; k++) {
    const sku = 'PP-' + String(k + 1).padStart(3, '0');
    for (let i = 0; i < 280; i++) rows280.push({ serial_no: 'FC' + (k * 280 + i), sku, name: sku + ' 품목명', product: sku + ' 품목명', option: '' });
  }
  const seq = buildLabelSequence(rows280, { boundary: false });
  assert.equal(seq.length, 1960);
  const pages = buildLabelPages(seq, p, 1);
  assert.equal(pages.length, 7, '1,960매 = 7장');
  pages.forEach((pg, i) => {
    const g = pageHeaderGroups(pg.items);
    const t = pageHeaderText(g);
    assert.equal(g.length, 1, '쪽마다 한 SKU');
    assert.equal(t.sku, 'PP-' + String(i + 1).padStart(3, '0'), '쪽 ' + (i + 1) + ' 헤더 SKU 일치');
    assert.equal(pg.items.every((r) => r.sku === t.sku), true);
    assert.equal(pg.items.length, 280);
  });

  // 560매 모드 3품목 = 1,680매 → 6쪽, 같은 SKU 가 두 쪽 연속
  const rows560 = [];
  for (let k = 0; k < 3; k++) {
    const sku = 'PP-56X-' + (k + 1);
    for (let i = 0; i < 560; i++) rows560.push({ serial_no: 'FC' + (k * 560 + i), sku, name: '품목 ' + (k + 1) });
  }
  const pages560 = buildLabelPages(buildLabelSequence(rows560, { boundary: false }), p, 1);
  assert.equal(pages560.length, 6);
  assert.deepEqual(pages560.map((pg) => pageHeaderText(pageHeaderGroups(pg.items)).sku), ['PP-56X-1', 'PP-56X-1', 'PP-56X-2', 'PP-56X-2', 'PP-56X-3', 'PP-56X-3']);

  // 직접 입력 혼합: 400 + 200 → 3쪽(page2 는 두 SKU 혼합 → 'PP-D1 외 1품목 · 총 280칸')
  const rowsDirect = [];
  for (let i = 0; i < 400; i++) rowsDirect.push({ serial_no: 'FC' + i, sku: 'PP-D1', name: '혼합가' });
  for (let i = 0; i < 200; i++) rowsDirect.push({ serial_no: 'FD' + i, sku: 'PP-D2', name: '혼합나' });
  const pagesD = buildLabelPages(buildLabelSequence(rowsDirect, { boundary: false }), p, 1);
  assert.equal(pagesD.length, 3);
  assert.equal(pageHeaderText(pageHeaderGroups(pagesD[0].items)).sku, 'PP-D1');
  const mix = pageHeaderText(pageHeaderGroups(pagesD[1].items));
  assert.equal(mix.sku, 'PP-D1');
  assert.ok(mix.name.startsWith('혼합가 외 1품목 · 총 280칸'), mix.name);
  assert.equal(pageHeaderText(pageHeaderGroups(pagesD[2].items)).sku, 'PP-D2');
  assert.equal(pageHeaderGroups(pagesD[2].items)[0].count, 40);

  // MAX_LABELS=2000 상한: 2,000매 초과 행은 2,000매에서 잘린다(안전 묶음 1,960매는 여유)
  const rowsOver = Array.from({ length: 2100 }, (_, i) => ({ serial_no: 'FC' + i, sku: 'S1', name: 'X' }));
  assert.equal(buildLabelSequence(rowsOver, { boundary: false }).length, 2000);
  assert.equal(buildLabelSequence(rows280, { boundary: false }).length, 1960);
}

console.log('bulk-label-test OK');
