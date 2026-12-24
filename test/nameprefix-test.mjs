import assert from 'node:assert/strict';
import {
  PREFIX_NONE, extractNamePrefix, matchesNamePrefix, listPrefixOptions
} from '../assets/lib/nameprefix.js';
import { buildCategoryIndex } from '../assets/lib/categories.js';
import { bulkFilterRows, preprintFilterRows } from '../assets/lib/bulklabel.js';

/* v2.10.1 [입고·라벨] 등급·구분((...)) 접두어 필터 — 순수 모듈 nameprefix.js + bulkFilterRows 연동 */

// ---- extractNamePrefix: display_name 우선, 맨 앞 괄호만, 공백 정리 ----
assert.equal(extractNamePrefix({ display_name: '(정) 11액정-도시바' }), '(정)');
assert.equal(extractNamePrefix({ display_name: '(정-인증) 11액정' }), '(정-인증)');
assert.equal(extractNamePrefix({ display_name: '(공재-인증) 12 미니' }), '(공재-인증)');
assert.equal(extractNamePrefix({ display_name: '(카) 14 Pro 액정' }), '(카)');
assert.equal(extractNamePrefix({ display_name: '( 정 ) 11액정' }), '(정)', '괄호 안 앞뒤 공백 정리');
assert.equal(extractNamePrefix({ display_name: '(  정-인증  )액정' }), '(정-인증)');
assert.equal(extractNamePrefix({ display_name: '  (삼) 배터리' }), '(삼)', '앞쪽 공백이 있어도 접두어');
assert.equal(extractNamePrefix({ display_name: '() 액정' }), '', '빈 괄호는 접두어 없음');
assert.equal(extractNamePrefix({ display_name: '(   ) 액정' }), '', '공백만 있는 괄호는 접두어 없음');
assert.equal(extractNamePrefix({ display_name: '11 액정 (정)' }), '', '이름 중간의 괄호는 접두어가 아니다');
assert.equal(extractNamePrefix({ display_name: '아이폰 11 액정' }), '');
assert.equal(extractNamePrefix({ display_name: '', product_name: '(재) 11 액정' }), '(재)', 'display_name 이 비면 product_name');
assert.equal(extractNamePrefix({ product_name: '(일) 12 액정' }), '(일)', 'display_name 이 없으면 product_name');
assert.equal(extractNamePrefix({ display_name: null, product_name: null }), '');
assert.equal(extractNamePrefix({}), '');
assert.equal(extractNamePrefix(null), '');
assert.equal(extractNamePrefix(undefined), '');
assert.equal(extractNamePrefix({ display_name: '(OEM) 케이블' }), '(OEM)');
assert.equal(extractNamePrefix({ display_name: '(A시리즈) 11 액정' }), '(A시리즈)');
assert.equal(extractNamePrefix({ display_name: '(패드+케이블) 11' }), '(패드+케이블)');
assert.equal(extractNamePrefix({ display_name: '(자석+뒷유리) 13' }), '(자석+뒷유리)');

// ---- matchesNamePrefix: '' 전체 · PREFIX_NONE 접두어 없음 · 그 외 정확 일치 ----
assert.equal(PREFIX_NONE, '__NONE__');
const itemJeong = { display_name: '(정) 11액정' };
const itemJeongInj = { display_name: '(정-인증) 11액정' };
const itemNone = { display_name: '아이폰 11 액정' };
const itemGong = { display_name: '(공재-인증) 12 미니' };
const itemKa = { display_name: '(카) 14 Pro 액정' };

assert.equal(matchesNamePrefix(itemJeong, ''), true, '빈 값은 전체 통과');
assert.equal(matchesNamePrefix(itemNone, ''), true);
assert.equal(matchesNamePrefix(itemJeong, null), true);
assert.equal(matchesNamePrefix(itemJeong, undefined), true);
assert.equal(matchesNamePrefix(itemJeong, '(정)'), true);
assert.equal(matchesNamePrefix(itemJeongInj, '(정)'), false, '부분 일치가 아니라 정확 일치');
assert.equal(matchesNamePrefix(itemJeong, '(정-인증)'), false);
assert.equal(matchesNamePrefix(itemJeongInj, '(정-인증)'), true);
assert.equal(matchesNamePrefix(itemGong, '(공재-인증)'), true);
assert.equal(matchesNamePrefix(itemKa, '(카)'), true);
assert.equal(matchesNamePrefix(itemKa, '(카-인증)'), false);
assert.equal(matchesNamePrefix(itemNone, PREFIX_NONE), true);
assert.equal(matchesNamePrefix({ display_name: '() 액정' }, PREFIX_NONE), true, '빈 괄호는 접두어 없음으로 분류');
assert.equal(matchesNamePrefix(itemJeong, PREFIX_NONE), false);
assert.equal(matchesNamePrefix(itemKa, PREFIX_NONE), false);

// ---- listPrefixOptions: 건수 내림차순, 동률은 이름순, 접두어 없음 맨 마지막 ----
const rows = [
  { sku: 'A1', display_name: '(정) 11액정' },
  { sku: 'A2', display_name: '(카) 14 액정' },
  { sku: 'A3', display_name: '아이폰 11 액정' },
  { sku: 'A4', display_name: '(카) 17 액정' },
  { sku: 'A5', display_name: '(정-인증) 12 액정' },
  { sku: 'A6', display_name: '(공재-인증) 12 미니' },
  { sku: 'A7', display_name: '(카) 16 액정' },
  { sku: 'A8', display_name: '(정) 13 액정' },
  { sku: 'A9', display_name: '액정필름' },
  { sku: 'A10', display_name: '배터리 11' }
];
const opts = listPrefixOptions(rows);
assert.deepEqual(opts, [
  { value: '(카)', label: '(카)', count: 3 },
  { value: '(정)', label: '(정)', count: 2 },
  { value: '(공재-인증)', label: '(공재-인증)', count: 1 },
  { value: '(정-인증)', label: '(정-인증)', count: 1 },
  { value: PREFIX_NONE, label: '접두어 없음', count: 3 }
], '건수 내림차순 → 동률은 이름순(공재-인증 < 정-인증) → 접두어 없음 맨 마지막');
assert.equal(opts[opts.length - 1].value, PREFIX_NONE);

// 접두어 없는 품목이 없으면 '접두어 없음' 항목은 없다
const namedOnly = listPrefixOptions([{ display_name: '(정) a' }, { display_name: '(정) b' }]);
assert.deepEqual(namedOnly, [{ value: '(정)', label: '(정)', count: 2 }]);
assert.deepEqual(listPrefixOptions([]), []);
assert.deepEqual(listPrefixOptions(null), []);

// 동률 이름순 확인(한글 가나다)
const ties = listPrefixOptions([
  { display_name: '(정) a' }, { display_name: '(카) a' }, { display_name: '(삼) a' }, { display_name: '(일) a' }
]);
assert.deepEqual(ties.map((o) => o.value), ['(삼)', '(일)', '(정)', '(카)']);

// ---- bulkFilterRows / preprintFilterRows 에 접두어 필터 반영 ----
const catIndex = buildCategoryIndex([
  { category_no: '1', name: '액정', parent_no: '', depth: 1, path: '액정', sort_order: 1 }
]);
const stockView = [
  { sku: 'FCV-000001', display_name: '(정) 11액정', product_name: '11액정', category_no: '1', category_path: '액정', unlabeled_qty: 5, physical_qty: 5 },
  { sku: 'FCV-000002', display_name: '(정-인증) 11액정', product_name: '11액정', category_no: '1', category_path: '액정', unlabeled_qty: 3, physical_qty: 3 },
  { sku: 'FCV-000003', display_name: '(공재-인증) 12 미니', product_name: '12 미니', category_no: '1', category_path: '액정', unlabeled_qty: 2, physical_qty: 2 },
  { sku: 'FCV-000004', display_name: '(카) 14 Pro 액정', product_name: '14 Pro 액정', category_no: '1', category_path: '액정', unlabeled_qty: 1, physical_qty: 1 },
  { sku: 'FCV-000005', display_name: '아이폰 11 액정', product_name: '아이폰 11 액정', category_no: '1', category_path: '액정', unlabeled_qty: 0, physical_qty: 4 }
];
const skus = (list) => list.map((r) => r.sku);
assert.deepEqual(skus(bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: false }, catIndex)),
  ['FCV-000001', 'FCV-000002', 'FCV-000003', 'FCV-000004', 'FCV-000005'], 'prefix 없으면 전체');
assert.deepEqual(skus(bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: false, prefix: '(정)' }, catIndex)), ['FCV-000001']);
assert.deepEqual(skus(bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: false, prefix: '(정-인증)' }, catIndex)), ['FCV-000002']);
assert.deepEqual(skus(bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: false, prefix: '(공재-인증)' }, catIndex)), ['FCV-000003']);
assert.deepEqual(skus(bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: false, prefix: '(카)' }, catIndex)), ['FCV-000004']);
assert.deepEqual(skus(bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: false, prefix: PREFIX_NONE }, catIndex)), ['FCV-000005']);
assert.deepEqual(skus(bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: true, prefix: PREFIX_NONE }, catIndex)), [], '미부착만 + 접두어 없음 → 미부착 0이라 없음');
// 예비 스티커는 onlyUnlabeled 를 무시하고 접두어 필터를 그대로 적용한다
assert.deepEqual(skus(preprintFilterRows(stockView, { prefix: PREFIX_NONE }, catIndex)), ['FCV-000005']);
assert.deepEqual(skus(preprintFilterRows(stockView, { prefix: '(카)' }, catIndex)), ['FCV-000004']);
assert.equal(preprintFilterRows(stockView, {}, catIndex).length, 5);
// 접두어 옵션은 접두어 필터를 빼고 본 base 목록에서 만든다
const baseRows = bulkFilterRows(stockView, { cat1: '1', onlyUnlabeled: false, prefix: '' }, catIndex);
assert.deepEqual(listPrefixOptions(baseRows), [
  { value: '(공재-인증)', label: '(공재-인증)', count: 1 },
  { value: '(정-인증)', label: '(정-인증)', count: 1 },
  { value: '(정)', label: '(정)', count: 1 },
  { value: '(카)', label: '(카)', count: 1 },
  { value: PREFIX_NONE, label: '접두어 없음', count: 1 }
]);

// ---- app.js / index.html 정적 연결(3곳 필터바 · 중분류 바로 다음 칸) ----
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const app = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
for (const [cat2, pref] of [['inCat2', 'inPrefix'], ['bulkCat2', 'bulkPrefix'], ['ppCat2', 'ppPrefix']]) {
  const re = new RegExp('id="' + cat2 + '"[^>]*></select>\\s*<select id="' + pref + '"');
  assert.ok(re.test(html), pref + ' select is directly after ' + cat2 + ' (no other control between)');
}
assert.ok(app.includes("renderPrefixSelect('inPrefix', state.in, base)"), 'inbound prefix select rendered');
assert.ok(app.includes("renderPrefixSelect('bulkPrefix', state.bulk,"), 'bulk prefix select rendered');
assert.ok(app.includes("renderPrefixSelect('ppPrefix', state.preprint,"), 'preprint prefix select rendered');
assert.ok(app.includes("bindPrefixSelect('inPrefix', state.in,"), 'inbound prefix select bound');
assert.ok(app.includes("bindPrefixSelect('bulkPrefix', state.bulk,"), 'bulk prefix select bound');
assert.ok(app.includes("bindPrefixSelect('ppPrefix', state.preprint,"), 'preprint prefix select bound');

console.log('nameprefix-test PASSED');
