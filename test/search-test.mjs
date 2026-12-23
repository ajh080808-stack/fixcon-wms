import assert from 'node:assert/strict';
import {
  SEARCH_FIELD_SEP, normalizeSearchQuery, searchTokens, buildSearchIndex,
  matchesSearchIndex, matchesSearch, stockItemSearchFields, matchesStockItem
} from '../assets/lib/search.js';
import { bulkFilterRows, preprintFilterRows } from '../assets/lib/bulklabel.js';
import { buildCategoryIndex } from '../assets/lib/categories.js';

// ---- 검색어 정리 ----
assert.equal(normalizeSearchQuery('  블랙   15\t프로 '), '블랙 15 프로');
assert.equal(normalizeSearchQuery(null), '');
assert.deepEqual(searchTokens('블랙 15 프로'), ['블랙', '15', '프로']);
assert.deepEqual(searchTokens('   '), []);
assert.deepEqual(searchTokens('아이폰15 액정'), ['아이폰15', '액정']);

// ---- 기준 품목: SKU · 품목명 · 상품명 · 옵션 · 모델 · 분류경로 ----
const item = {
  sku: 'FCV-000460',
  display_name: '아이폰 15 프로 액정 블랙',
  product_name: '아이폰 15 프로 액정',
  option_name: '블랙',
  model: '아이폰 15 프로',
  category_path: 'iPhone > 액정 > 아이폰 15 프로',
  unlabeled_qty: 10,
  category_no: '1'
};

// ---- 다중 단어: 순서 무관, 모든 토큰 포함 ----
assert.equal(matchesStockItem(item, '블랙 15 프로'), true, '"블랙 15 프로" → "아이폰 15 프로 액정 블랙" 매칭');
assert.equal(matchesStockItem(item, '프로 15 블랙'), true, '토큰 순서가 달라도 매칭');
assert.equal(matchesStockItem(item, '블랙 15'), true);
assert.equal(matchesStockItem(item, '아이폰 액정 블랙'), true);
assert.equal(matchesStockItem(item, '블랙 15 프로 16'), false, '토큰 하나라도 없으면 미매칭');
assert.equal(matchesSearch(['아이폰 15 프로 액정', '블랙'], '블랙 15 프로'), true);

// ---- 띄어쓰기 차이 (compact haystack 매칭) ----
const spaced = { sku: 'FCV-000764', display_name: '아이폰 15 액정', product_name: '', option_name: '', model: '', category_path: '' };
assert.equal(matchesStockItem(spaced, '아이폰15 액정'), true, '"아이폰15 액정" → "아이폰 15 액정"');
assert.equal(matchesStockItem(spaced, '아이폰 15액정'), true);
assert.equal(matchesStockItem(item, '15프로'), true, '"15프로" → "15 프로"');
assert.equal(matchesStockItem(item, '15 프로'), true);
assert.equal(matchesStockItem(item, '아이폰15액정'), false, '사이에 "프로" 가 끼어 있으면 붙여 쓴 한 토큰은 미매칭');
assert.equal(matchesStockItem(spaced, '아이폰15액정'), true);
const pro = { sku: 'FCV-000037', display_name: '아이폰 15 Pro 액정', option_name: '', model: '', category_path: '' };
assert.equal(matchesStockItem(pro, '15pro'), true, '"15pro" → "15 Pro" (대소문자 무시 + 띄어쓰기 무시)');
assert.equal(matchesStockItem(pro, '15 pro'), true);
assert.equal(matchesStockItem(pro, '15PRO 액정'), true);

// ---- compact 색인은 필드 경계를 넘지 않는다 ----
const split = { sku: 'FCV-X', display_name: '15', option_name: '프로', model: '', category_path: '' };
const splitIdx = buildSearchIndex(stockItemSearchFields(split));
assert.ok(splitIdx.compact.includes(SEARCH_FIELD_SEP), '필드 경계 구분자가 있어야 한다');
assert.equal(matchesStockItem(split, '15프로'), false, '다른 필드의 "15" + "프로" 가 이어 붙어 오탐하지 않는다');
assert.equal(matchesStockItem(split, '15 프로'), true, '토큰 2개("15", "프로")로는 각각 들어 있어 매칭');
assert.equal(matchesStockItem({ sku: 'A', display_name: '15', option_name: '1' }, '151'), false);

// ---- 단일 SKU 검색 · 부분 일치 · 대소문자 ----
assert.equal(matchesStockItem(item, 'FCV-000460'), true);
assert.equal(matchesStockItem(item, 'fcv-000460'), true);
assert.equal(matchesStockItem(item, '000460'), true);
assert.equal(matchesStockItem(item, '액정'), true);
assert.equal(matchesStockItem(item, '프로'), true);

// ---- 미일치 ----
assert.equal(matchesStockItem(item, '갤럭시'), false);
assert.equal(matchesStockItem(item, '아이폰 16'), false);
assert.equal(matchesStockItem(item, '아이폰16'), false);
assert.equal(matchesStockItem(item, '블랙 화이트'), false);

// ---- 빈 검색어는 전체 통과 ----
assert.equal(matchesStockItem(item, ''), true);
assert.equal(matchesStockItem(item, '   '), true);
assert.equal(matchesStockItem(item, null), true);
assert.equal(matchesSearchIndex(buildSearchIndex(['아무거나']), '  '), true);

// ---- 분류경로(category_path)도 검색 대상 ----
const catOnly = {
  sku: 'FCV-000026', display_name: '(베젤형) 15 그린', product_name: '(베젤형) 15 그린',
  option_name: '', model: '베젤형', category_path: 'iPhone > 하우징 > 베젤형 > 아이폰 15'
};
assert.equal(matchesStockItem(catOnly, '아이폰15'), true, '분류경로 "아이폰 15" 로도 걸린다');
assert.equal(matchesStockItem(catOnly, '아이폰 액정'), false, '분류경로에 "액정" 이 없으면 미매칭');
assert.equal(matchesStockItem(catOnly, '하우징 베젤형 15'), true);

// ---- 정규식 특수문자가 들어가도 안전 ----
assert.equal(matchesStockItem(item, '(정)'), false);
assert.equal(matchesStockItem({ sku: 'A', display_name: '(정) 11액정-도시바' }, '(정)'), true);
assert.equal(matchesStockItem(item, '.*'), false);

// ---- 필터 함수 공용 적용: bulkFilterRows · preprintFilterRows ----
const stockView = [
  { sku: 'FCV-000003', display_name: '(일반형) 13Pro-Max 알파인 그린', product_name: '(일반형) 13Pro-Max 알파인 그린', option_name: '', model: '일반형', category_path: 'iPhone > 하우징 > 일반형 > 아이폰 13Pro-Max', category_no: '313', unlabeled_qty: 4, in_stock_qty: 0, physical_qty: 4 },
  { sku: 'FCV-000460', display_name: '15Pro-Max 전원볼륨케이블', product_name: '15Pro-Max 전원볼륨케이블', option_name: '', model: '아이폰 15 Pro-Max', category_path: 'iPhone > 부품 > 아이폰 15 Pro-Max', category_no: '320', unlabeled_qty: 10, in_stock_qty: 0, physical_qty: 10 },
  { sku: 'FCV-000764', display_name: '(카) 15Pro-Max액정-GX Oled', product_name: '(카) 15Pro-Max액정-GX Oled', option_name: '', model: '아이폰 15 Pro-Max', category_path: 'iPhone > 액정 > 아이폰 15 Pro-Max', category_no: '500', unlabeled_qty: 0, in_stock_qty: 5, physical_qty: 5 },
  { sku: 'FCV-001960', display_name: '(카) 8+화이트', product_name: '(카) 8+화이트', option_name: '', model: '아이폰 8+', category_path: 'iPhone > 액정 > 아이폰 8+', category_no: '501', unlabeled_qty: 0, in_stock_qty: 3, physical_qty: 3 }
];
const catIndex = buildCategoryIndex([
  { category_no: '313', name: '일반형', parent_no: null, depth: 1, path: '일반형' },
  { category_no: '320', name: '부품', parent_no: null, depth: 1, path: '부품' },
  { category_no: '500', name: '액정', parent_no: null, depth: 1, path: '액정' },
  { category_no: '501', name: '액정2', parent_no: null, depth: 1, path: '액정2' }
]);

// 빈 검색어 → 전체(정렬: SKU 순)
assert.deepEqual(bulkFilterRows(stockView, { search: '' }, catIndex).map((r) => r.sku), ['FCV-000003', 'FCV-000460', 'FCV-000764', 'FCV-001960']);
assert.equal(bulkFilterRows(stockView, { search: '   ' }, catIndex).length, 4);
// 다중 단어 순서 무관
assert.deepEqual(bulkFilterRows(stockView, { search: '액정 15pro' }, catIndex).map((r) => r.sku), ['FCV-000764']);
// 띄어쓰기 차이 + 분류경로
assert.deepEqual(bulkFilterRows(stockView, { search: '아이폰15 액정' }, catIndex).map((r) => r.sku), ['FCV-000764']);
assert.deepEqual(bulkFilterRows(stockView, { search: '아이폰 액정' }, catIndex).map((r) => r.sku), ['FCV-000764', 'FCV-001960']);
// 단일 SKU · 부분 일치 · 미일치
assert.deepEqual(bulkFilterRows(stockView, { search: 'FCV-000460' }, catIndex).map((r) => r.sku), ['FCV-000460']);
assert.deepEqual(bulkFilterRows(stockView, { search: '전원볼륨' }, catIndex).map((r) => r.sku), ['FCV-000460']);
assert.equal(bulkFilterRows(stockView, { search: '갤럭시 액정' }, catIndex).length, 0);
// 미부착만 필터와 함께
assert.deepEqual(bulkFilterRows(stockView, { search: '아이폰15 액정', onlyUnlabeled: true }, catIndex).map((r) => r.sku), []);
assert.deepEqual(bulkFilterRows(stockView, { search: '15pro', onlyUnlabeled: true }, catIndex).map((r) => r.sku), ['FCV-000460']);

// 예비 스티커 필터: 미부착 필터 무시 · 같은 스마트 검색
assert.equal(preprintFilterRows(stockView, { search: '', onlyUnlabeled: true }, catIndex).length, 4);
assert.deepEqual(preprintFilterRows(stockView, { search: '아이폰 액정' }, catIndex).map((r) => r.sku), ['FCV-000764', 'FCV-001960']);
assert.deepEqual(preprintFilterRows(stockView, { search: '아이폰15 액정' }, catIndex).map((r) => r.sku), ['FCV-000764']);
assert.deepEqual(preprintFilterRows(stockView, { search: '하우징 알파인' }, catIndex).map((r) => r.sku), ['FCV-000003']);

console.log('search-test: OK');
