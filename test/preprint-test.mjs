import assert from 'node:assert/strict';
import {
  PP_PER_SHEET, PP_MAX_BATCH_QTY, PP_MAX_BATCH_ITEMS, PP_UNITS, PP_UNIT_DEFAULT,
  ppUnitInfo, clampPreprintQty, preprintFilterRows, preprintRowQty,
  planPreprintBatches, buildPreprintQueueBatches, preprintSummary, newPreprintRequestKey
} from '../assets/lib/bulklabel.js';
import {
  pageHeaderGroups, pageHeaderText, planPageHeader, getPreset, textUnits
} from '../assets/lib/labels.js';
const PT_MM = 25.4 / 72;
import { buildCategoryIndex } from '../assets/lib/categories.js';

// ---- 단위 기본값·한도 ----
assert.equal(PP_PER_SHEET, 280);
assert.equal(PP_MAX_BATCH_QTY, 2800);
assert.equal(PP_MAX_BATCH_ITEMS, 500);
assert.equal(PP_UNIT_DEFAULT, '280');
assert.deepEqual(PP_UNITS.map((u) => u.id), ['280', '560', 'direct']);
assert.equal(ppUnitInfo('280').qty, 280);
assert.equal(ppUnitInfo('560').qty, 560);
assert.equal(ppUnitInfo('nope').id, '280');
assert.equal(clampPreprintQty(0), 1);
assert.equal(clampPreprintQty(-5), 1);
assert.equal(clampPreprintQty('abc'), 1);
assert.equal(clampPreprintQty(5000), 2800);
assert.equal(clampPreprintQty('15'), 15);
assert.equal(preprintRowQty('FCV-1', '280', {}), 280);
assert.equal(preprintRowQty('FCV-1', '560', {}), 560);
assert.equal(preprintRowQty('FCV-1', 'direct', {}), 1);
assert.equal(preprintRowQty('FCV-1', 'direct', { 'FCV-1': 12 }), 12);
assert.equal(preprintRowQty('FCV-1', 'direct', { 'FCV-1': 99999 }), 2800);

// ---- 필터: 미부착 0인 품목도 전부 나온다(예비 스티커는 재고 무관) ----
const stockView = [
  { sku: 'FCV-000002', display_name: '배터리', product_name: '배터리', option_name: '블랙', model: '', category_no: '1', category_path: 'A', unlabeled_qty: 0, in_stock_qty: 5, physical_qty: 5 },
  { sku: 'FCV-000001', display_name: '액정', product_name: '액정', option_name: '', model: '', category_no: '1', category_path: 'A', unlabeled_qty: 10, in_stock_qty: 0, physical_qty: 10 },
  { sku: 'FCV-000003', display_name: '필름', product_name: '필름', option_name: '', model: '', category_no: '2', category_path: 'B', unlabeled_qty: 0, in_stock_qty: 0, physical_qty: 0 }
];
const catIndex = buildCategoryIndex([{ category_no: '1', name: 'A', parent_no: null, depth: 1, path: 'A' }, { category_no: '2', name: 'B', parent_no: null, depth: 1, path: 'B' }]);
assert.equal(preprintFilterRows(stockView, { onlyUnlabeled: true }, catIndex).length, 3, 'onlyUnlabeled 는 무시된다');
assert.deepEqual(preprintFilterRows(stockView, { search: '배터' }, catIndex).map((r) => r.sku), ['FCV-000002']);
assert.equal(preprintFilterRows(stockView, { cat1: '1' }, catIndex).length, 2);

// ---- 품목당 1장(280) 모드: 1품목 = 1배치, 2,776품목 → 2,776배치 ----
const many = Array.from({ length: 2776 }, (_, i) => ({ sku: 'FCV-' + String(i + 1).padStart(6, '0'), unlabeled_qty: 0 }));
const allSel = new Set(many.map((r) => r.sku));
const q280 = buildPreprintQueueBatches(many, allSel, {}, '280');
assert.equal(q280.length, 2776);
assert.deepEqual(q280[0], { index: 1, items: [{ sku: 'FCV-000001', qty: 280 }], total: 280, itemCount: 1, pages: 1 });
const sum280 = preprintSummary(many, allSel, {}, '280');
assert.equal(sum280.batchCount, 2776);
assert.equal(sum280.total, 2776 * 280);
assert.equal(sum280.count, 2776);
assert.equal(sum280.actionable, true);

// 2장(560) 모드: 1품목 = 2장 = 560매, 1배치
const q560 = buildPreprintQueueBatches(many.slice(0, 2), new Set(['FCV-000001']), {}, '560');
assert.equal(q560.length, 1);
assert.equal(q560[0].total, 560);
assert.equal(q560[0].pages, 2);

// ---- 직접 입력 모드: 배치당 2,800매·500품목 한도로 묶는다 ----
const twoItems = [
  { sku: 'FCV-A', qty: 1500 }, { sku: 'FCV-B', qty: 1500 }, { sku: 'FCV-C', qty: 100 }
];
const plan = planPreprintBatches(twoItems, {});
assert.equal(plan.length, 2);
assert.equal(plan[0].total, 1500 + 1300);
assert.equal(plan[0].items[1].qty, 1300);
assert.equal(plan[1].total, 300);
assert.deepEqual(plan[1].items, [{ sku: 'FCV-B', qty: 200 }, { sku: 'FCV-C', qty: 100 }]);

// 품목 수 501개 → 500품목 + 1품목 두 배치
const manyItems = Array.from({ length: 501 }, (_, i) => ({ sku: 'S' + i, qty: 1 }));
const planItems = planPreprintBatches(manyItems, {});
assert.equal(planItems.length, 2);
assert.equal(planItems[0].itemCount, 500);
assert.equal(planItems[1].itemCount, 1);

// 한 품목이 2,800매 한도를 넘으면(직접 clamp 로는 안 넘지만) 이어서 나눈다
const big = planPreprintBatches([{ sku: 'FCV-BIG', qty: 2800 }, { sku: 'FCV-NEXT', qty: 1 }], {});
assert.equal(big.length, 2);
assert.equal(big[0].total, 2800);
assert.equal(big[1].total, 1);

// 직접 입력 요약
const directRows = [
  { sku: 'FCV-100' }, { sku: 'FCV-200' }
];
const directSel = new Set(['FCV-100', 'FCV-200']);
const directSum = preprintSummary(directRows, directSel, { 'FCV-100': 1200, 'FCV-200': 2000 }, 'direct');
assert.equal(directSum.total, 3200);
assert.equal(directSum.batchCount, 2);
assert.equal(directSum.count, 2);

// 빈 선택 → 큐 없음
assert.equal(preprintSummary(directRows, new Set(), {}, '280').actionable, false);

// 멱등 키 형식
const k = newPreprintRequestKey(1700000000000, 'abcd1234');
assert.equal(k, 'pp-' + (1700000000000).toString(36) + '-abcd1234');

// ---- 상단 품목 헤더 ----
const rows = [
  { sku: 'FCV-000001', serial_no: 'FC1', name: '(정) 11액정-도시바', product: '(정) 11액정-도시바', option: '' },
  { sku: 'FCV-000001', serial_no: 'FC2', name: '(정) 11액정-도시바', product: '(정) 11액정-도시바', option: '' }
];
const groups = pageHeaderGroups(rows);
assert.equal(groups.length, 1);
assert.equal(groups[0].count, 2);
const head1 = pageHeaderText(groups);
assert.equal(head1.sku, 'FCV-000001');
assert.equal(head1.name, '(정) 11액정-도시바');

// 옵션이 표시 이름에 없으면 옵션을 덧붙인다
const optRows = [{ sku: 'FCV-000002', serial_no: 'FC3', name: '풀커버필름', product: '풀커버필름', option: '7 / 8 / SE2' }];
assert.equal(pageHeaderText(pageHeaderGroups(optRows)).name, '풀커버필름 / 7 / 8 / SE2');

// 여러 SKU 가 섞인 페이지
const mixed = pageHeaderText(pageHeaderGroups([
  { sku: 'FCV-A', serial_no: 'X1', name: '품목가' },
  { sku: 'FCV-A', serial_no: 'X2', name: '품목가' },
  { sku: 'FCV-B', serial_no: 'X3', name: '품목나' }
]));
assert.equal(mixed.sku, 'FCV-A');
assert.ok(mixed.name.startsWith('품목가 외 1품목 · 총 3칸'));

// 글자 크기: 짧은 이름은 한 줄 큰 pt, 아주 긴 이름은 2줄로 축소되고 상단 밴드 높이(7.4mm) 안에 들어간다
const p880 = getPreset('ILABEL880');
const bandH = p880.padY - 0.9 - 1.2; // 9.5 - 2.1 = 7.4mm
const shortPlan = planPageHeader({ sku: 'FCV-000001', name: '(정) 11액정-도시바' }, 194, bandH);
assert.equal(shortPlan.oneLine, true);
assert.ok(shortPlan.pt >= 12 && shortPlan.pt * PT_MM * 1.16 <= bandH);
assert.ok(textUnits(shortPlan.lines[0]) * shortPlan.pt * PT_MM <= 194);

const longName = '(카) 17Pro-Max액정-RJ Oled-120Hz (삼성 정품급 부품 교체용 / 블랙 / 풀세트 구성) 아이폰 17 프로 맥스 전용 방수 접착 테이프 포함 특별 한정 패키지 에디션 모음';
const longPlan = planPageHeader({ sku: 'FCV-001234', name: longName }, 194, bandH);
assert.equal(longPlan.oneLine, false);
assert.ok(longPlan.lines.length === 2);
assert.ok(longPlan.lines.every((ln) => textUnits(ln) * longPlan.pt * PT_MM <= 194), '2줄 모두 폭 안');
assert.ok(longPlan.lines.length * longPlan.pt * PT_MM * 1.16 <= bandH, '상단 9mm 여백(밴드) 높이 안');
assert.ok(longPlan.lines.join(' ').includes('풀세트'));

console.log('preprint-test OK');
