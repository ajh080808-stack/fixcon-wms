import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  pickSortTimeMs, groupMergeTimeMs, packCardTier, comparePackCards, sortPackCards
} from '../assets/lib/packsort.js';

/* v2.9.9 → v2.10.1 상품 포장 탭 정렬 (현장 수정 요청 #16 · "밑에서부터 위로")
   Tier 0 = 합쳐진 묶음(orders >= 2) → 최근 합쳐진 시각 DESC, 동률 shipment_id DESC (변경 없음)
   Tier 1 = 단건 + 1장짜리 송장 패키지 → 방금 찍은 시각 DESC(LIFO), 동률 order_id DESC */

function ord(id, t, extra) {
  return { order_id: id, picked_at: t, stage_updated_at: null, ordered_at: null, ...(extra || {}) };
}
function single(o) { return { kind: 'single', ship: null, links: [], orders: [o] }; }
function group(sid, orders, links, shipExtra) {
  return {
    kind: 'group',
    ship: { shipment_id: sid, updated_at: null, ...(shipExtra || {}) },
    links: links.map((l) => ({ shipment_id: sid, order_id: l.order_id, linked_at: l.linked_at, removed_at: null })),
    orders
  };
}
const s = (iso) => iso; // ISO 문자열 그대로
const ids = (cards) => cards.map((c) => (c.kind === 'single' ? 'S:' + c.orders[0].order_id : 'G:' + c.ship.shipment_id));

// 1) 단건은 ordered_at 과 무관하게 picked_at 내림차순(방금 찍은 게 위 — 밑에서부터 위로 쌓임)
{
  const cards = [
    single(ord('A3', s('2026-12-24T09:30:00+09:00'), { ordered_at: s('2026-12-24T08:00:00+09:00') })), // picked 가장 늦음 → 맨 위
    single(ord('A1', s('2026-12-24T09:00:00+09:00'), { ordered_at: s('2026-12-24T09:50:00+09:00') })), // picked 제일 빠름 → 맨 아래
    single(ord('A2', s('2026-12-24T09:10:00+09:00'), { ordered_at: s('2026-12-24T09:00:00+09:00') })),
  ];
  assert.deepEqual(ids(sortPackCards(cards)), ['S:A3', 'S:A2', 'S:A1']);
  // 원본 불변
  assert.deepEqual(ids(cards), ['S:A3', 'S:A1', 'S:A2']);
}

// 2) 1장짜리 송장 패키지(kind group, orders 1장)는 Tier 1 에 남아 단건과 picked_at 내림차순으로 섞인다
{
  const g1 = group(77, [ord('B2', s('2026-12-24T09:20:00+09:00'))], [{ order_id: 'B2', linked_at: s('2026-12-24T09:25:00+09:00') }]);
  const cards = [
    single(ord('B3', s('2026-12-24T09:40:00+09:00'))),
    g1,
    single(ord('B1', s('2026-12-24T09:05:00+09:00'))),
  ];
  assert.equal(packCardTier(g1), 1);
  // linked_at(09:25)이 아니라 주문의 picked_at(09:20) 기준으로 B3(09:40) → B2(09:20) → B1(09:05)
  assert.deepEqual(ids(sortPackCards(cards)), ['S:B3', 'G:77', 'S:B1']);
}

// 3) 2장 이상 묶음은 모든 단건·1장짜리보다 맨 위 (picked_at 이 아무리 빨라도 Tier 0)
{
  const merged = group(50, [
    ord('C2', s('2026-12-24T11:00:00+09:00')),
    ord('C1', s('2026-12-24T08:00:00+09:00')),
  ], [
    { order_id: 'C1', linked_at: s('2026-12-23T10:00:00+09:00') },
    { order_id: 'C2', linked_at: s('2026-12-23T10:00:00+09:00') },
  ]);
  const oneBox = group(51, [ord('C3', s('2026-12-24T07:00:00+09:00'))], [{ order_id: 'C3', linked_at: s('2026-12-22T07:00:00+09:00') }]);
  const cards = [
    single(ord('C4', s('2026-12-24T06:00:00+09:00'))),
    oneBox,
    merged,
    single(ord('C5', s('2026-12-24T06:30:00+09:00'))),
  ];
  assert.equal(packCardTier(merged), 0);
  assert.equal(packCardTier(oneBox), 1);
  // Tier 0(G:50) → Tier 1 DESC: G:51(07:00) → S:C5(06:30) → S:C4(06:00)
  assert.deepEqual(ids(sortPackCards(cards)), ['G:50', 'G:51', 'S:C5', 'S:C4']);
}

// 4) 복수 묶음은 가장 최근에 합쳐진 시각 내림차순 (linked_at 우선, 없으면 picked_at)
{
  // G2: 2번째 주문이 10:00 에 합쳐짐 → 가장 최근(맨 위)
  const g2 = group(202, [
    ord('D1', s('2026-12-24T07:00:00+09:00')),
    ord('D2', s('2026-12-24T09:00:00+09:00')),
  ], [
    { order_id: 'D1', linked_at: s('2026-12-24T07:00:00+09:00') },
    { order_id: 'D2', linked_at: s('2026-12-24T10:00:00+09:00') },
  ]);
  // G1: linked_at 이 없으면 주문 picked_at 최댓값(08:30) → 10:00 보다 이전
  const g1 = group(101, [
    ord('D3', s('2026-12-24T06:00:00+09:00')),
    ord('D4', s('2026-12-24T08:30:00+09:00')),
  ], []);
  // G3: linked_at 09:00 → G2(10:00) 다음, G1(08:30) 위
  const g3 = group(303, [
    ord('D5', s('2026-12-24T05:00:00+09:00')),
    ord('D6', s('2026-12-24T05:10:00+09:00')),
  ], [
    { order_id: 'D5', linked_at: s('2026-12-24T09:00:00+09:00') },
    { order_id: 'D6', linked_at: s('2026-12-24T05:10:00+09:00') },
  ]);
  assert.equal(groupMergeTimeMs(g2), new Date('2026-12-24T10:00:00+09:00').getTime());
  assert.equal(groupMergeTimeMs(g1), new Date('2026-12-24T08:30:00+09:00').getTime());
  assert.equal(groupMergeTimeMs(g3), new Date('2026-12-24T09:00:00+09:00').getTime());
  const cards = [g1, single(ord('D9', s('2026-12-24T04:00:00+09:00'))), g3, g2];
  assert.deepEqual(ids(sortPackCards(cards)), ['G:202', 'G:303', 'G:101', 'S:D9']);
}

// 4b) 합쳐진 시각이 같으면 shipment_id DESC
{
  const t = s('2026-12-24T10:00:00+09:00');
  const gA = group(11, [ord('E1', t), ord('E2', t)], [{ order_id: 'E1', linked_at: t }, { order_id: 'E2', linked_at: t }]);
  const gB = group(99, [ord('E3', t), ord('E4', t)], [{ order_id: 'E3', linked_at: t }, { order_id: 'E4', linked_at: t }]);
  assert.deepEqual(ids(sortPackCards([gA, gB])), ['G:99', 'G:11']);
}

// 5) picked_at null fallback: stage_updated_at → ordered_at / 동률 order_id DESC
{
  assert.equal(pickSortTimeMs({ picked_at: null, stage_updated_at: '2026-12-24T01:00:00Z', ordered_at: '2026-12-24T00:00:00Z' }),
    new Date('2026-12-24T01:00:00Z').getTime());
  assert.equal(pickSortTimeMs({ picked_at: null, stage_updated_at: null, ordered_at: '2026-12-24T00:00:00Z' }),
    new Date('2026-12-24T00:00:00Z').getTime());
  assert.equal(pickSortTimeMs({ picked_at: '', stage_updated_at: '', ordered_at: '' }), null);

  const cards = [
    single(ord('F3', null, { stage_updated_at: null, ordered_at: s('2026-12-24T09:30:00+09:00') })), // fallback ordered_at 09:30 → 맨 위
    single(ord('F1', null, { stage_updated_at: s('2026-12-24T09:00:00+09:00'), ordered_at: s('2026-12-24T12:00:00+09:00') })), // fallback stage_updated_at 09:00
    single(ord('F2', null, { stage_updated_at: null, ordered_at: null })), // 시각 없음 → 맨 뒤
    single(ord('F0', s('2026-12-24T09:00:00+09:00'))), // F1 과 동률(09:00) → order_id DESC 라 F1 이 먼저
  ];
  assert.deepEqual(ids(sortPackCards(cards)), ['S:F3', 'S:F1', 'S:F0', 'S:F2']);

  // 같은 시각·같은 picked_at 인 단건들: order_id DESC 로 결정론적
  const t = s('2026-12-24T09:00:00+09:00');
  const tie = ['20261224-0003', '20261224-0001', '20261224-0002'].map((id) => single(ord(id, t)));
  assert.deepEqual(ids(sortPackCards(tie)), ['S:20261224-0003', 'S:20261224-0002', 'S:20261224-0001']);
  assert.deepEqual(ids(sortPackCards(tie.slice().reverse())), ['S:20261224-0003', 'S:20261224-0002', 'S:20261224-0001']);
  // 비교자 자체도 일관됨(반대칭): 0003 이 0001 보다 먼저(음수)
  assert.equal(comparePackCards(tie[0], tie[1]), -1);
  assert.equal(comparePackCards(tie[1], tie[0]), 1);
}

// 6) ship.updated_at 만 최신이어도 순서가 흔들리지 않는다
{
  const t0 = s('2026-12-24T08:00:00+09:00');
  const t1 = s('2026-12-24T09:00:00+09:00');
  // G10 은 08:00 에 합쳐졌지만 송장 입력으로 shipments.updated_at 이 12:59
  const g10 = group(10, [ord('H1', t0), ord('H2', t0)], [{ order_id: 'H1', linked_at: t0 }, { order_id: 'H2', linked_at: t0 }],
    { updated_at: s('2026-12-24T12:59:00+09:00') });
  // G20 은 09:00 에 합쳐짐, updated_at 은 그대로
  const g20 = group(20, [ord('H3', t1), ord('H4', t1)], [{ order_id: 'H3', linked_at: t1 }, { order_id: 'H4', linked_at: t1 }],
    { updated_at: t1 });
  assert.deepEqual(ids(sortPackCards([g10, g20])), ['G:20', 'G:10']);
  // updated_at 만 바뀌어도 결과 동일
  g10.ship.updated_at = s('2026-12-24T23:59:00+09:00');
  assert.deepEqual(ids(sortPackCards([g10, g20])), ['G:20', 'G:10']);
}

// 7) 계산 확인: 묶음 시각은 linked_at 과 주문 피킹 시각 중 가장 늦은 값
{
  const g = group(5, [ord('I1', s('2026-12-24T10:30:00+09:00')), ord('I2', s('2026-12-24T07:00:00+09:00'))],
    [{ order_id: 'I1', linked_at: s('2026-12-24T07:00:00+09:00') }, { order_id: 'I2', linked_at: s('2026-12-24T09:00:00+09:00') }]);
  assert.equal(groupMergeTimeMs(g), new Date('2026-12-24T10:30:00+09:00').getTime());
}

// 8) app.js 연결(정적) — loadPack 쿼리·renderPack 정렬 교체·기존 필터 유지
const app = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
const lib = readFileSync(new URL('../assets/lib/packsort.js', import.meta.url), 'utf8');
const libCode = lib.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
assert.ok(app.includes("import { sortPackCards } from './lib/packsort.js';"), 'app.js imports sortPackCards');
assert.ok(app.includes(".order('picked_at', { ascending: false, nullsFirst: false })"), 'loadPack orders by picked_at desc nulls last (LIFO)');
assert.ok(app.includes(".order('stage_updated_at', { ascending: false, nullsFirst: false })"), 'loadPack orders by stage_updated_at desc');
assert.ok(app.includes(".order('order_id', { ascending: false }).limit(500)"), 'loadPack order_id desc · limit 500');
assert.ok(app.includes('cards = sortPackCards(cards);'), 'renderPack uses sortPackCards');
assert.ok(!app.includes('cards.sort((a, b) => b.ts - a.ts)'), 'old ordered_at DESC sort removed');
assert.ok(app.includes("const PACK_FILTERS = [['all', '전체'], ['single', '단건'], ['grouped', '짝짓기 묶음'], ['verified', '검수·포장 완료']];"), 'PACK_FILTERS unchanged');
assert.ok(!libCode.includes('.updated_at'), 'packsort must not use shipments.updated_at');
assert.ok(!libCode.includes('ship.updated_at') && !libCode.includes('cards.sort'), 'no shipment.updated_at / inline sort');

// 9) 기존 PACK_FILTERS 4개 필터 결과 위에서도 정렬 규칙이 그대로 유지된다
{
  const g2o = group(900, [
    ord('J2', s('2026-12-24T10:00:00+09:00')),
    ord('J1', s('2026-12-24T07:00:00+09:00')),
  ], [
    { order_id: 'J1', linked_at: s('2026-12-24T07:00:00+09:00') },
    { order_id: 'J2', linked_at: s('2026-12-24T10:00:00+09:00') },
  ]);
  const g1o = group(901, [ord('J3', s('2026-12-24T08:00:00+09:00'))], [{ order_id: 'J3', linked_at: s('2026-12-24T08:05:00+09:00') }]);
  const s1 = single(ord('J4', s('2026-12-24T06:30:00+09:00')));
  const all = [s1, g1o, g2o];
  // 'grouped' 필터: 2장 이상 묶음만
  assert.deepEqual(ids(sortPackCards(all.filter((c) => c.kind === 'group' && c.orders.length >= 2))), ['G:900']);
  // 'single' 필터: 단건만
  assert.deepEqual(ids(sortPackCards(all.filter((c) => c.kind === 'single'))), ['S:J4']);
  // 'all': Tier 0 → Tier 1(방금 찍은 순 DESC)
  assert.deepEqual(ids(sortPackCards(all)), ['G:900', 'G:901', 'S:J4']);
}

console.log('packsort-test PASSED');
