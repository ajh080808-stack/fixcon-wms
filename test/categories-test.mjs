import assert from 'node:assert/strict';
import {
  buildCategoryIndex, childrenOf, descendantNos, categoryNames, itemMatchesCategory, deepestSelected, cascadeOptions
} from '../assets/lib/categories.js';
import {
  buildStockExcelAoa, buildStockExcelWorkbook, stockExcelFileName, STOCK_EXCEL_COLUMNS, STOCK_MIGRATION_KO
} from '../assets/lib/stockexcel.js';

// 픽스콘 fc_categories 구조를 본뜬 표본 (depth 1~4, path ' > ' 연결)
const cats = [
  { category_no: '24', name: 'iPhone', parent_no: null, depth: 1, path: 'iPhone', sort_order: 0 },
  { category_no: '29', name: '액정', parent_no: '24', depth: 2, path: 'iPhone > 액정', sort_order: 1 },
  { category_no: '62', name: '아이폰 11', parent_no: '29', depth: 3, path: 'iPhone > 액정 > 아이폰 11', sort_order: 1 },
  { category_no: '70', name: 'OLED', parent_no: '62', depth: 4, path: 'iPhone > 액정 > 아이폰 11 > OLED', sort_order: 1 },
  { category_no: '30', name: '배터리', parent_no: '24', depth: 2, path: 'iPhone > 배터리', sort_order: 46 },
  { category_no: '25', name: 'iPad', parent_no: null, depth: 1, path: 'iPad', sort_order: 217 },
  { category_no: '230', name: 'IPad', parent_no: '25', depth: 2, path: 'iPad > IPad', sort_order: 243 },
  { category_no: '31', name: '부품', parent_no: '24', depth: 2, path: 'iPhone > 부품', sort_order: 89 }
];
const idx = buildCategoryIndex(cats);

assert.deepEqual(idx.roots.map((c) => c.name), ['iPhone', 'iPad']);
assert.deepEqual(childrenOf(idx, '24').map((c) => c.name), ['액정', '배터리', '부품']); // sort_order 순
assert.deepEqual(Array.from(descendantNos(idx, '29')).sort(), ['29', '62', '70']);
assert.equal(descendantNos(idx, '230').size, 1);

// cascadeOptions: 대분류를 골라야 중분류가 열리고, 단계별로 자식만 나온다
const opt0 = cascadeOptions(idx, {});
assert.equal(opt0[0].disabled, false);
assert.deepEqual(opt0[0].options.map((o) => o.label), ['대분류 전체', 'iPhone', 'iPad']);
assert.equal(opt0[1].disabled, true);
assert.equal(opt0[2].disabled, true);
assert.equal(opt0[3].disabled, true);

const opt1 = cascadeOptions(idx, { cat1: '24' });
assert.equal(opt1[1].disabled, false);
assert.deepEqual(opt1[1].options.map((o) => o.label), ['중분류 전체', '액정', '배터리', '부품']);
assert.equal(opt1[2].disabled, true);

const opt2 = cascadeOptions(idx, { cat1: '24', cat2: '29' });
assert.deepEqual(opt2[2].options.map((o) => o.label), ['소분류 전체', '아이폰 11']);
const opt3 = cascadeOptions(idx, { cat1: '24', cat2: '29', cat3: '62' });
assert.equal(opt3[3].disabled, false);
assert.deepEqual(opt3[3].options.map((o) => o.label), ['세분류 전체', 'OLED']);
// 자식 없는 소분류를 고르면 세분류는 잠긴다
const optNoChild = cascadeOptions(idx, { cat1: '24', cat2: '30' });
assert.equal(optNoChild[3].disabled, true);

// 품목 판정: 고른 분류 + 하위 분류 전체
const rowOled = { sku: 'A', category_no: '70', category_path: 'iPhone > 액정 > 아이폰 11 > OLED' };
const rowIpad = { sku: 'B', category_no: '230', category_path: 'iPad > IPad' };
const rowNoCat = { sku: 'C', category_no: null, category_path: '' };
assert.equal(itemMatchesCategory(rowOled, '', idx), true);
assert.equal(itemMatchesCategory(rowOled, '24', idx), true);
assert.equal(itemMatchesCategory(rowOled, '62', idx), true);
assert.equal(itemMatchesCategory(rowOled, '70', idx), true);
assert.equal(itemMatchesCategory(rowOled, '29', idx), true);
assert.equal(itemMatchesCategory(rowOled, '30', idx), false);
assert.equal(itemMatchesCategory(rowIpad, '24', idx), false);
assert.equal(itemMatchesCategory(rowIpad, '25', idx), true);
assert.equal(itemMatchesCategory(rowNoCat, '24', idx), false);
assert.equal(itemMatchesCategory(rowNoCat, '', idx), true);

assert.equal(deepestSelected({ cat1: '24', cat2: '29', cat3: '', cat4: '' }), '29');
assert.equal(deepestSelected({ cat1: '24', cat2: '29', cat3: '62', cat4: '70' }), '70');

// 엑셀 열용 이름 4칸 — 트리에서 찾고, 없으면 path 를 나눠 쓴다
assert.deepEqual(categoryNames(idx, '70', ''), ['iPhone', '액정', '아이폰 11', 'OLED']);
assert.deepEqual(categoryNames(idx, '30', ''), ['iPhone', '배터리', '', '']);
assert.deepEqual(categoryNames(idx, null, 'iPhone > 액정 > 아이폰 11'), ['iPhone', '액정', '아이폰 11', '']);
assert.deepEqual(categoryNames(idx, '999', 'iPad > IPad'), ['iPad', 'IPad', '', '']);

// ---- 재고 엑셀 AOA (v2.11.5: 맨 앞 '카페24 재고' 열 추가 → 17열) ----
const stockRows = [
  { sku: 'FCV-000002', product_name: '13Pro-Max 실버', option_name: '실버', category_no: '70', category_path: '', migration_status: 'LABELING',
    cafe24_qty: 12, available_qty: 3, reserved_qty: 1, boxed_qty: 0, unlabeled_qty: 5, in_stock_qty: 2, physical_qty: 7, discarded_qty: 1, updated_at: '2026-12-20T15:05:00+00:00' },
  { sku: 'FCV-000001', product_name: '11액정-도시바', option_name: '', category_no: '62', category_path: '', migration_status: 'CONVERTED',
    cafe24_qty: null, available_qty: 10, reserved_qty: 0, boxed_qty: 0, unlabeled_qty: 0, in_stock_qty: 10, physical_qty: 10, discarded_qty: 0, updated_at: '2026-12-21T09:00:00+00:00' },
  { sku: 'FCV-000003', product_name: '12 액정-품절', option_name: '', category_no: '62', category_path: '', migration_status: 'UNLABELED',
    cafe24_qty: 0, available_qty: 0, reserved_qty: 0, boxed_qty: 0, unlabeled_qty: 0, in_stock_qty: 0, physical_qty: 0, discarded_qty: 0, updated_at: '2026-12-21T09:00:00+00:00' }
];
assert.equal(STOCK_EXCEL_COLUMNS.length, 17);
assert.deepEqual(STOCK_EXCEL_COLUMNS, ['카페24 재고', '대분류', '중분류', '소분류', '세분류', 'SKU', '카페24 상품명', '옵션', '전환상태',
  '가용수량', '예약수량', '박스작업중', '미부착', '창고시리얼', '총실물', '폐기', '마지막 카페24동기화']);
const aoa = buildStockExcelAoa(stockRows, idx, { formatTime: (iso) => 'T:' + iso.slice(0, 10) });
assert.equal(aoa.length, 4);
assert.deepEqual(aoa[0], STOCK_EXCEL_COLUMNS);
// SKU 오름차순 정렬
assert.equal(aoa[1][5], 'FCV-000001');
assert.equal(aoa[1][0], '');              // cafe24_qty null(미연동) → 빈칸
assert.equal(aoa[2][0], 12);              // 카페24 재고가 맨 앞
assert.equal(aoa[3][0], 0);               // 카페24 재고 0(품절)은 빈칸이 아니라 0
assert.deepEqual(aoa[1].slice(1, 9), ['iPhone', '액정', '아이폰 11', '', 'FCV-000001', '11액정-도시바', '', STOCK_MIGRATION_KO.CONVERTED]);
assert.deepEqual(aoa[1].slice(9, 16), [10, 0, 0, 0, 10, 10, 0]);
assert.equal(aoa[1][16], 'T:2026-12-21');
assert.deepEqual(aoa[2].slice(1, 9), ['iPhone', '액정', '아이폰 11', 'OLED', 'FCV-000002', '13Pro-Max 실버', '실버', '부착중']);
assert.deepEqual(aoa[2].slice(9, 16), [3, 1, 0, 5, 2, 7, 1]);
assert.equal(aoa[2][16], 'T:2026-12-20');

// SheetJS 대신 최소 가짜 XLSX 로 워크북 모양 확인
const fakeXLSX = {
  utils: {
    aoa_to_sheet: (a) => ({ aoa: a }),
    encode_range: (r) => r.s.r + ':' + r.s.c + '-' + r.e.r + ':' + r.e.c,
    book_new: () => ({ sheets: [] }),
    book_append_sheet: (wb, ws, name) => { wb.sheets.push({ name, ws }); }
  }
};
const wb = buildStockExcelWorkbook(fakeXLSX, stockRows, idx, { formatTime: (iso) => 'T:' + iso.slice(0, 10) });
assert.equal(wb.sheets.length, 1);
assert.equal(wb.sheets[0].name, '재고');
assert.equal(wb.sheets[0].ws.aoa.length, 4);
assert.ok(wb.sheets[0].ws['!autofilter']);
assert.ok(Array.isArray(wb.sheets[0].ws['!cols']) && wb.sheets[0].ws['!cols'].length === 17);
assert.equal(stockExcelFileName('2026-12-21'), '픽스콘_재고_2026-12-21.xlsx');

console.log('categories-test OK');
