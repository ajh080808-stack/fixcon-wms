import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  pickSortTimeMs, cardAnchorTimeMs, cardAnchorOrderId, comparePackCards, sortPackCards,
  isAutoReopenedShip, isAutoReopenedCard
} from '../assets/lib/packsort.js';

/* v2.10.4 상품 포장 탭 정렬 (재혁 님: "발송 대기까지 넘긴 물건이 또 추가가 들어와서 ... 다시 포장으로 오고 합쳐지고
   송장번호도 동일하게 ... 얘는 순서를 맨 위로")
   - Tier 0(자동 복귀 건만!) = DB 013 이 reopened_reason='AUTO_MERGE' · reopened_at 을 찍은 묶음 카드만 맨 위,
       reopened_at DESC (동률 shipment_id DESC).
   - Tier 1(나머지 전부 — 단건 · 1장짜리 송장 · 일반 OPEN 합쳐짐 · 수동 되돌리기) = v2.10.3 그대로
       cardAnchorTimeMs = min(picked_at) DESC (첫 주문 자리 완전 고정).
   아래 v2.10.3 케이스(1~7 앞부분)는 그대로 유지되고, v2.10.4 케이스가 추가된다. */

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

// 8) v2.10.4 — 발송 대기 자동 복귀 카드만 맨 위(Tier 0) · 나머지는 v2.10.3 그대로(원래 자리 고정)
{
  const A = ord('20261224-0001', kst(14, 0));
  const B = ord('20261224-0002', kst(14, 10));
  const C = ord('20261224-0003', kst(14, 20));
  const D = ord('20261224-0004', kst(14, 30));
  // 일반 OPEN 합쳐짐 A+C (복귀 아님)
  const AC = group(500, [A, C], [
    { order_id: '20261224-0001', linked_at: kst(14, 0) },
    { order_id: '20261224-0003', linked_at: kst(14, 20) },
  ], { status: 'OPEN', tracking_no: null, reopened_at: null, reopened_reason: null });
  // 발송 대기에서 자동 복귀한 R(#900) — 첫 주문은 13:00 (가장 이르지만) 그래도 Tier 0 라서 맨 위, 송장 유지
  const R = group(900, [ord('20261224-0009', kst(13, 0)), ord('20261224-0010', kst(14, 40))], [
    { order_id: '20261224-0009', linked_at: kst(13, 0) },
    { order_id: '20261224-0010', linked_at: kst(14, 40) },
  ], { status: 'OPEN', tracking_no: '45878208843', reopened_at: kst(14, 40), reopened_reason: 'AUTO_MERGE' });
  // 수동 [상품 포장으로 되돌리기] 된 묶음 M — reopened_* 없음(원래 자리 고정)
  const M = group(600, [ord('20261224-0006', kst(14, 25))], [
    { order_id: '20261224-0006', linked_at: kst(14, 0) },
  ], { status: 'OPEN', tracking_no: '45878208899', reopened_at: null, reopened_reason: null });

  assert.equal(isAutoReopenedShip(R.ship), true);
  assert.equal(isAutoReopenedCard(R), true);
  assert.equal(isAutoReopenedCard(AC), false);
  assert.equal(isAutoReopenedCard(M), false);
  assert.equal(isAutoReopenedCard(single(D)), false);
  assert.equal(isAutoReopenedCard({ kind: 'single', ship: R.ship, orders: [D] }), false, 'single 카드는 ship 가 있어도 복귀 Tier 0 아님');
  assert.equal(isAutoReopenedShip({ reopened_reason: 'AUTO_MERGE', reopened_at: null }), false, 'reopened_at 없으면 복귀 아님');
  assert.equal(isAutoReopenedShip({ reopened_reason: 'OTHER', reopened_at: kst(14, 40) }), false, 'AUTO_MERGE 만');

  // 핵심: [R(#900), D(14:30), M(14:25), B(14:10), A+C(14:00)] — 복귀 건만 맨 위, 나머지 첫 주문 피킹 순 고정
  assert.deepEqual(ids(sortPackCards([AC, single(B), M, single(D), R])),
    ['G:900', 'S:20261224-0004', 'G:600', 'S:20261224-0002', 'G:500']);

  // 복귀 카드끼리: reopened_at DESC, 동률이면 shipment_id DESC
  const R2 = group(901, [ord('20261224-0011', kst(12, 0))], [], { status: 'OPEN', reopened_at: kst(14, 50), reopened_reason: 'AUTO_MERGE' });
  const R3 = group(902, [ord('20261224-0012', kst(12, 0))], [], { status: 'OPEN', reopened_at: kst(14, 45), reopened_reason: 'AUTO_MERGE' });
  const R4 = group(903, [ord('20261224-0013', kst(12, 0))], [], { status: 'OPEN', reopened_at: kst(14, 40), reopened_reason: 'AUTO_MERGE' });
  assert.deepEqual(ids(sortPackCards([R, R2, R3, R4])), ['G:901', 'G:902', 'G:903', 'G:900']);
  assert.deepEqual(ids(sortPackCards([R4, R])), ['G:903', 'G:900']);  // reopened_at 동률 → shipment_id DESC

  // 복귀 카드가 없으면 v2.10.3 과 완전히 동일: [D, M, B, A+C]
  assert.deepEqual(ids(sortPackCards([AC, single(B), M, single(D)])),
    ['S:20261224-0004', 'G:600', 'S:20261224-0002', 'G:500']);

  // 재포장 완료(reopened_* NULL 로 클리어) → Tier 0 해제, 첫 주문 기준 자리로 복귀
  const Rdone = group(900, [ord('20261224-0009', kst(13, 0)), ord('20261224-0010', kst(14, 40))], [], { status: 'PACKED', tracking_no: '45878208843', reopened_at: null, reopened_reason: null });
  assert.equal(isAutoReopenedCard(Rdone), false);
  assert.deepEqual(ids(sortPackCards([single(B), Rdone])), ['S:20261224-0002', 'G:900']);
}

// 9) app.js · index.html · config.js 연결(정적)
const app = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
const lib = readFileSync(new URL('../assets/lib/packsort.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const cfg = readFileSync(new URL('../assets/config.js', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../assets/styles.css', import.meta.url), 'utf8');
const libCode = lib.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
assert.ok(app.includes("import { sortPackCards, isAutoReopenedCard, isAutoReopenedShip } from './lib/packsort.js';"), 'app.js imports sortPackCards + isAutoReopened*');
assert.ok(app.includes(".order('picked_at', { ascending: false, nullsFirst: false })"), 'loadPack orders by picked_at desc nulls last (LIFO)');
assert.ok(app.includes(".order('stage_updated_at', { ascending: false, nullsFirst: false })"), 'loadPack orders by stage_updated_at desc');
assert.ok(app.includes(".order('order_id', { ascending: false }).limit(PACK_LIMIT)") && app.includes('const PACK_LIMIT = 500;'), 'loadPack order_id desc · limit 500 (v2.10.7 PACK_LIMIT)');
assert.ok(app.includes('cards = sortPackCards(cards);'), 'renderPack uses sortPackCards');
assert.ok(!app.includes('cards.sort((a, b) => b.ts - a.ts)'), 'old ordered_at DESC sort removed');
assert.ok(app.includes('v2.10.3: 첫 주문 피킹 순 고정'), 'renderPack sort comment (v2.10.3) intact');
assert.ok(app.includes('v2.10.4: DB 013 이 자동 복귀시킨 묶음'), 'loadPack sort comment updated to v2.10.4');
assert.ok(!app.includes('합쳐진 묶음만 맨 위'), 'old Tier 0 comment removed');
assert.ok(app.includes("const PACK_FILTERS = [['all', '전체'], ['single', '단건'], ['grouped', '짝짓기 묶음'], ['verified', '검수·포장 완료']];"), 'PACK_FILTERS unchanged');
assert.ok(html.includes('id="packSortNote"') && html.includes('정렬: 발송 대기 복귀 건 맨 위 / 나머지 첫 주문 피킹 순 고정'), 'index.html sort note updated (v2.10.4)');
assert.ok(cfg.includes("version: '2.11.5'"), 'config version 2.10.7');
assert.ok(html.includes('assets/app.js?v=20261229e') && html.includes('assets/styles.css?v=20261229e'), 'cache busting 20261224l');

// v2.10.4 연결: loadPack 토스트 · renderPack 복귀 배지 · styles
assert.ok(app.includes('fc_auto_pair_scan'), 'loadPack calls fc_auto_pair_scan');
assert.ok(app.includes('const scanReopened = Math.max(0, Number(pairRes && pairRes.reopened) || 0);'), 'loadPack reads scanResult.reopened');
assert.ok(app.includes("s.shipment_id + ':' + s.reopened_at"), 'reopened toast dedupe key = shipment_id:reopened_at');
assert.ok(app.includes('state.pack.reopenedBaseline'), 'first load baseline (no toast for pre-existing reopened cards)');
assert.ok(app.includes('건이 추가 주문과 합쳐져 맨 위로 복귀했어요 (송장 유지 · 기존 검수 유지 · 추가분만 스캔)'), 'reopened toast text');
assert.ok(app.includes('data-auto-reopened-banner="1"'), 'reopened card banner attr');
assert.ok(app.includes('🔄 발송 대기에서 복귀 · 추가 주문 합쳐짐 (송장 유지 · 기존 검수 유지 · 추가분만 스캔)'), 'reopened card badge text');
assert.ok(app.includes(' auto-reopened'), 'reopened card css class');
assert.ok(app.includes("fetchIn('fc_shipments', '*', 'shipment_id', shipIds"), 'loadPack loads fc_shipments with * (reopened_at · reopened_reason included)');
assert.ok(styles.includes('.ready-group.auto-reopened') && styles.includes('.auto-reopened-banner'), 'styles.css v2.10.4 highlight');
assert.ok(!libCode.includes('.updated_at') && !libCode.includes('ship.updated_at'), 'packsort must not use shipments.updated_at');
assert.ok(!libCode.includes('linked_at'), 'packsort must not use links.linked_at');
assert.ok(!libCode.includes('packCardTier') && !libCode.includes('groupMergeTimeMs'), 'old Tier 0 helpers stay removed');
assert.ok(!libCode.includes('cards.sort'), 'no inline sort');
assert.ok(typeof comparePackCards === 'function' && typeof sortPackCards === 'function', 'exports intact');
assert.ok(typeof isAutoReopenedShip === 'function' && typeof isAutoReopenedCard === 'function', 'v2.10.4 exports intact');

console.log('packsort-test PASSED (v2.10.4: 발송 대기 자동 복귀 건만 맨 위 — 나머지 첫 주문 피킹 순 고정)');
