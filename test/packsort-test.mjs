import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  pickSortTimeMs, cardAnchorTimeMs, cardAnchorOrderId, comparePackCards, sortPackCards
} from '../assets/lib/packsort.js';

/* v2.10.3 상품 포장 탭 정렬 (재혁 님: "추가해서 합쳐져서 맨 위로 올라가던거 하지말고 완전 고정")
   - Tier 0(합쳐진 묶음 맨 위) 완전 제거.
   - 모든 카드(단건 · 1장짜리 송장 패키지 · 2장 이상 묶음)가 같은 기준 하나로 정렬:
       기준 시각 cardAnchorTimeMs = 카드 안 주문들의 pickSortTimeMs(picked_at → stage_updated_at → ordered_at) 중 min
       기준 주문 cardAnchorOrderId = 기준 시각이 가장 이른 주문(동률이면 order_id 최소)
       정렬 = 기준 시각 DESC(방금 피킹한 게 위), 시각 없음 맨 뒤, 동률은 기준 order_id DESC */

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
const kst = (h, m) => `2026-12-24T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+09:00`;
const ids = (cards) => cards.map((c) => (c.kind === 'single' ? 'S:' + c.orders[0].order_id : 'G:' + c.ship.shipment_id));

// ── 핵심 시나리오 1: A(14:00) → B(14:10) → C(14:20, A와 같은 업체 추가 주문으로 합쳐짐) → [B, A+C] ──
{
  const A = ord('20261224-0001', kst(14, 0));
  const B = ord('20261224-0002', kst(14, 10));
  const C = ord('20261224-0003', kst(14, 20));

  // 합치기 전: 방금 찍은 B 가 위, 먼저 넘어온 A 가 아래
  assert.deepEqual(ids(sortPackCards([single(A), single(B)])), ['S:20261224-0002', 'S:20261224-0001']);

  // C 가 A 와 합쳐져 묶음 500 이 되어도 — 맨 위로 튀지 않고 A 원래 자리(맨 아래)에 고정
  const AC = group(500, [A, C], [
    { order_id: '20261224-0001', linked_at: kst(14, 0) },
    { order_id: '20261224-0003', linked_at: kst(14, 20) },
  ]);
  assert.equal(cardAnchorTimeMs(AC), new Date(kst(14, 0)).getTime());
  assert.equal(cardAnchorOrderId(AC), '20261224-0001');
  assert.deepEqual(ids(sortPackCards([AC, single(B)])), ['S:20261224-0002', 'G:500']);
  assert.deepEqual(ids(sortPackCards([single(B), AC])), ['S:20261224-0002', 'G:500']);
  // 카드 안 주문 배열 순서([C, A])가 뒤바뀌어도 기준은 가장 이른 A(14:00)
  const ACrev = group(500, [C, A], [
    { order_id: '20261224-0003', linked_at: kst(14, 20) },
    { order_id: '20261224-0001', linked_at: kst(14, 0) },
  ]);
  assert.equal(cardAnchorTimeMs(ACrev), new Date(kst(14, 0)).getTime());
  assert.deepEqual(ids(sortPackCards([ACrev, single(B)])), ['S:20261224-0002', 'G:500']);
}

// ── 핵심 시나리오 2: D(14:30) 추가 → [D, B, A+C] ──
{
  const A = ord('20261224-0001', kst(14, 0));
  const B = ord('20261224-0002', kst(14, 10));
  const C = ord('20261224-0003', kst(14, 20));
  const D = ord('20261224-0004', kst(14, 30));
  const AC = group(500, [A, C], [
    { order_id: '20261224-0001', linked_at: kst(14, 0) },
    { order_id: '20261224-0003', linked_at: kst(14, 20) },
  ]);
  assert.deepEqual(ids(sortPackCards([AC, single(B), single(D)])),
    ['S:20261224-0004', 'S:20261224-0002', 'G:500']);
}

// ── 핵심 시나리오 3: 송장 입력·linked_at 갱신·3번째 추가(E 14:40) → A+C+E 여전히 맨 아래 고정 ──
{
  const A = ord('20261224-0001', kst(14, 0));
  const B = ord('20261224-0002', kst(14, 10));
  const C = ord('20261224-0003', kst(14, 20));
  const D = ord('20261224-0004', kst(14, 30));
  const E = ord('20261224-0005', kst(14, 40));
  const F = ord('20261224-0006', kst(14, 50));

  // A+C 묶음에 E 편입 + 송장 입력으로 shipments.updated_at 16:00 + 링크 linked_at 전부 16:05 로 갱신해도
  const ACE = group(500, [A, C, E], [
    { order_id: '20261224-0001', linked_at: kst(16, 5) },
    { order_id: '20261224-0003', linked_at: kst(16, 5) },
    { order_id: '20261224-0005', linked_at: kst(16, 5) },
  ], { updated_at: kst(16, 0), tracking_no: '45872990500', status: 'OPEN', pair_mode: 'MANUAL' });

  assert.equal(cardAnchorTimeMs(ACE), new Date(kst(14, 0)).getTime());
  assert.equal(cardAnchorOrderId(ACE), '20261224-0001');
  assert.deepEqual(ids(sortPackCards([ACE, single(B), single(D), single(F)])),
    ['S:20261224-0006', 'S:20261224-0004', 'S:20261224-0002', 'G:500']);

  // 2차 검수 일부 완료(verified_at)로 링크가 바뀌어도 자리 불변
  const ACEv = { ...ACE, links: ACE.links.map((l) => ({ ...l, verified_at: kst(16, 10) })) };
  assert.deepEqual(ids(sortPackCards([ACEv, single(B), single(D), single(F)])),
    ['S:20261224-0006', 'S:20261224-0004', 'S:20261224-0002', 'G:500']);
}

// ── 핵심 시나리오 4: fallback(picked_at → stage_updated_at → ordered_at) · 단건/1장짜리 송장/묶음 동일 기준 ──
{
  assert.equal(pickSortTimeMs({ picked_at: kst(9, 0), stage_updated_at: kst(8, 0), ordered_at: kst(7, 0) }),
    new Date(kst(9, 0)).getTime());
  assert.equal(pickSortTimeMs({ picked_at: null, stage_updated_at: kst(8, 0), ordered_at: kst(7, 0) }),
    new Date(kst(8, 0)).getTime());
  assert.equal(pickSortTimeMs({ picked_at: null, stage_updated_at: null, ordered_at: kst(7, 0) }),
    new Date(kst(7, 0)).getTime());
  assert.equal(pickSortTimeMs({ picked_at: '', stage_updated_at: '', ordered_at: '' }), null);

  // 1장짜리 송장 패키지(kind group, orders 1장)도 단건과 같은 기준: linked_at(09:25)이 아니라 주문 picked_at(09:20)
  const g1 = group(77, [ord('B2', kst(9, 20))], [{ order_id: 'B2', linked_at: kst(9, 25) }]);
  const B3 = single(ord('B3', kst(9, 40)));
  const B1 = single(ord('B1', kst(9, 5)));
  assert.equal(cardAnchorTimeMs(g1), new Date(kst(9, 20)).getTime());
  assert.deepEqual(ids(sortPackCards([B1, g1, B3])), ['S:B3', 'G:77', 'S:B1']);

  // pick 속성이 없으면 stage_updated_at → ordered_at fallback, 시각 없음은 맨 뒤
  const cards = [
    single(ord('F3', null, { ordered_at: kst(9, 30) })),                           // ordered_at 09:30 → 맨 위
    single(ord('F1', null, { stage_updated_at: kst(9, 0), ordered_at: kst(12, 0) })), // stage_updated_at 09:00
    single(ord('F2', null, { stage_updated_at: null, ordered_at: null })),          // 시각 없음 → 맨 뒤
    single(ord('F0', kst(9, 0))),                                                   // F1 과 동률 → order_id DESC 라 F1 먼저
  ];
  assert.deepEqual(ids(sortPackCards(cards)), ['S:F3', 'S:F1', 'S:F0', 'S:F2']);

  // 묶음의 기준 시각은 '가장 이른' 주문 시각 — 시각 없는 주문은 기준 시각이 될 수 없다
  const mixed = group(88, [
    ord('M1', null, { stage_updated_at: kst(8, 0) }),
    ord('M2', kst(10, 0)),
    ord('M3', null, { stage_updated_at: null, ordered_at: null }),
  ], [{ order_id: 'M1', linked_at: kst(11, 0) }, { order_id: 'M2', linked_at: kst(11, 0) }]);
  assert.equal(cardAnchorTimeMs(mixed), new Date(kst(8, 0)).getTime());
  assert.equal(cardAnchorOrderId(mixed), 'M1');
  // 기준 시각이 같은 묶음끼리는 기준 order_id DESC (동률 주문 안에서는 order_id 최소를 기준으로)
  const gA = group(11, [ord('E2', kst(9, 0)), ord('E1', kst(9, 0))], []);
  const gB = group(99, [ord('E3', kst(9, 0)), ord('E4', kst(9, 0))], []);
  assert.equal(cardAnchorOrderId(gA), 'E1');
  assert.equal(cardAnchorOrderId(gB), 'E3');
  assert.deepEqual(ids(sortPackCards([gA, gB])), ['G:99', 'G:11']);

  // 기준 시각이 모두 없는 카드들: 기준 order_id DESC 로 결정론적, 시각 있는 카드 뒤
  const t = kst(9, 0);
  const tie = ['20261224-0003', '20261224-0001', '20261224-0002'].map((id) => single(ord(id, t)));
  assert.deepEqual(ids(sortPackCards(tie)), ['S:20261224-0003', 'S:20261224-0002', 'S:20261224-0001']);
  assert.equal(comparePackCards(tie[0], tie[1]), -1);
  assert.equal(comparePackCards(tie[1], tie[0]), 1);
}

// ── 5) 원본 불변 · 빈 입력 · 묶음도 단건과 섞여 같은 기준으로만 정렬(더 이상 Tier 0 없음) ──
{
  const merged = group(50, [ord('C2', kst(11, 0)), ord('C1', kst(8, 0))], [
    { order_id: 'C1', linked_at: kst(10, 0) },
    { order_id: 'C2', linked_at: kst(11, 0) },
  ]);
  const oneBox = group(51, [ord('C3', kst(7, 0))], [{ order_id: 'C3', linked_at: kst(7, 0) }]);
  const cards = [
    single(ord('C4', kst(6, 0))),
    oneBox,
    merged,
    single(ord('C5', kst(6, 30))),
  ];
  const before = ids(cards);
  // 묶음 50 은 첫 주문 C1 이 08:00 이므로 07:00(oneBox) · 06:30(C5) · 06:00(C4) 보다 위 — 단건과 같은 기준
  assert.deepEqual(ids(sortPackCards(cards)), ['G:50', 'G:51', 'S:C5', 'S:C4']);
  assert.deepEqual(ids(cards), before, '원본 배열 불변');
  assert.deepEqual(sortPackCards([]), []);
  assert.equal(cardAnchorTimeMs(null), null);
  assert.equal(cardAnchorOrderId(null), '');
}

// 6) 기존 PACK_FILTERS 4개 필터 결과 위에서도 정렬 규칙이 그대로 유지된다
{
  const g2o = group(900, [
    ord('J2', kst(10, 0)),
    ord('J1', kst(7, 0)),
  ], [
    { order_id: 'J1', linked_at: kst(7, 0) },
    { order_id: 'J2', linked_at: kst(10, 0) },
  ]);
  const g1o = group(901, [ord('J3', kst(8, 0))], [{ order_id: 'J3', linked_at: kst(8, 5) }]);
  const s1 = single(ord('J4', kst(6, 30)));
  const all = [s1, g1o, g2o];
  assert.deepEqual(ids(sortPackCards(all.filter((c) => c.kind === 'group' && c.orders.length >= 2))), ['G:900']);
  assert.deepEqual(ids(sortPackCards(all.filter((c) => c.kind === 'single'))), ['S:J4']);
  // 기준 시각 DESC: G:900(J1 07:00) → G:901(J3 08:00)? 08:00 이 07:00 보다 늦으므로 G:901 이 위
  assert.deepEqual(ids(sortPackCards(all)), ['G:901', 'G:900', 'S:J4']);
}

// 7) app.js · index.html · config.js 연결(정적)
const app = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
const lib = readFileSync(new URL('../assets/lib/packsort.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const cfg = readFileSync(new URL('../assets/config.js', import.meta.url), 'utf8');
const libCode = lib.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
assert.ok(app.includes("import { sortPackCards } from './lib/packsort.js';"), 'app.js imports sortPackCards');
assert.ok(app.includes(".order('picked_at', { ascending: false, nullsFirst: false })"), 'loadPack orders by picked_at desc nulls last (LIFO)');
assert.ok(app.includes(".order('stage_updated_at', { ascending: false, nullsFirst: false })"), 'loadPack orders by stage_updated_at desc');
assert.ok(app.includes(".order('order_id', { ascending: false }).limit(500)"), 'loadPack order_id desc · limit 500');
assert.ok(app.includes('cards = sortPackCards(cards);'), 'renderPack uses sortPackCards');
assert.ok(!app.includes('cards.sort((a, b) => b.ts - a.ts)'), 'old ordered_at DESC sort removed');
assert.ok(app.includes('v2.10.3: 첫 주문 피킹 순 고정'), 'renderPack sort comment updated to v2.10.3');
assert.ok(!app.includes('합쳐진 묶음만 맨 위'), 'old Tier 0 comment removed');
assert.ok(app.includes("const PACK_FILTERS = [['all', '전체'], ['single', '단건'], ['grouped', '짝짓기 묶음'], ['verified', '검수·포장 완료']];"), 'PACK_FILTERS unchanged');
assert.ok(html.includes('id="packSortNote"') && html.includes('첫 주문 피킹 순 고정 (추가로 합쳐져도 자리 고정)'), 'index.html sort note updated');
assert.ok(cfg.includes("version: '2.10.3'"), 'config version 2.10.3');
assert.ok(html.includes('assets/app.js?v=20261224f') && html.includes('assets/styles.css?v=20261224f'), 'cache busting 20261224f');
assert.ok(!libCode.includes('.updated_at') && !libCode.includes('ship.updated_at'), 'packsort must not use shipments.updated_at');
assert.ok(!libCode.includes('linked_at'), 'packsort must not use links.linked_at');
assert.ok(!libCode.includes('packCardTier') && !libCode.includes('groupMergeTimeMs'), 'Tier 0 helpers fully removed');
assert.ok(!libCode.includes('cards.sort'), 'no inline sort');
assert.ok(typeof comparePackCards === 'function' && typeof sortPackCards === 'function', 'exports intact');

console.log('packsort-test PASSED (v2.10.3: 첫 주문 피킹 순 고정 — 합쳐져도 자리 불변)');
