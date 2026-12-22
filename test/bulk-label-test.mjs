import assert from 'node:assert/strict';
import {
  BULK_WARN_OVER, BULK_CONFIRM_OVER, BULK_HARD_MAX, BULK_MAX_ITEMS,
  clampIssueQty, perPageFor, estimateBulkPages, presetShortName,
  bulkFilterRows, buildBulkIssueItems, bulkSummary, stockFilterToBulk, newBulkRequestKey
} from '../assets/lib/bulklabel.js';
import { getPreset, buildLabelSequence, MAX_LABELS } from '../assets/lib/labels.js';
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

// ---- 재고 탭 필터 승계 ----
assert.deepEqual(stockFilterToBulk({ cat1: '1', cat2: '11', cat3: '111', cat4: '', search: '11 Pro', onlyStock: true, part: 'X' }),
  { cat1: '1', cat2: '11', cat3: '111', cat4: '', search: '11 Pro' });
assert.deepEqual(stockFilterToBulk(null), { cat1: '', cat2: '', cat3: '', cat4: '', search: '' });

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

console.log('bulk-label-test OK');
