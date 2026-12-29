// v2.11.2 상품 포장 탭 대기 건수 배지 + 새 주문 도착 표시(packwait) — 순수 모듈 검증 + 정적 배선 검사
// v2.11.2(#22): 송장번호 미입력 주문 건만 집계(countPackWaitingWithoutTracking)
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import {
  PACK_WAIT_BADGE_TITLE, PACK_WAIT_PULSE_MS, normalizePackWaitCount, packWaitTransition,
  countPackWaitingWithoutTracking
} from '../assets/lib/packwait.js';
import { syncSidebar } from '../assets/lib/themes.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const app = read('../assets/app.js');
const css = read('../assets/styles.css');
const themesCss = read('../assets/themes.css');
const html = read('../index.html');
const cfg = read('../assets/config.js');
const themesJs = read('../assets/lib/themes.js');

/* ---------- 1. 순수 헬퍼: 정규화 · 오알람 방지 · 증가 감지 ---------- */
assert.equal(PACK_WAIT_BADGE_TITLE, '상품 포장 대기 주문(피킹 완료, 송장번호 미입력)');
assert.equal(PACK_WAIT_PULSE_MS, 2400);
assert.equal(normalizePackWaitCount(0), 0);
assert.equal(normalizePackWaitCount(3), 3);
assert.equal(normalizePackWaitCount('5'), 5);
assert.equal(normalizePackWaitCount(-2), 0);
assert.equal(normalizePackWaitCount(null), 0);
assert.equal(normalizePackWaitCount(undefined), 0);
assert.equal(normalizePackWaitCount('abc'), 0);
assert.equal(normalizePackWaitCount(2.9), 2);

// 앱 첫 로드(이전 기준값 null · undefined): 기준값만 잡고 펄스·토스트 없음
let t = packWaitTransition(null, 3, 'pick');
assert.deepEqual(t, { count: 3, prev: null, increased: false, delta: 0, pulse: false, toast: false, toastText: '' });
t = packWaitTransition(undefined, 0, 'pack');
assert.equal(t.pulse, false); assert.equal(t.count, 0);

// 같은 값 · 감소: 조용히 숫자만 갱신
assert.equal(packWaitTransition(3, 3, 'pick').pulse, false);
assert.equal(packWaitTransition(3, 3, 'pick').toast, false);
assert.equal(packWaitTransition(5, 2, 'pick').pulse, false);
assert.equal(packWaitTransition(5, 2, 'pick').count, 2);

// 증가: 다른 탭이면 펄스 + 토스트 ("송장 미입력 대기 +N건 (총 M건)")
t = packWaitTransition(3, 5, 'pick');
assert.equal(t.increased, true); assert.equal(t.delta, 2); assert.equal(t.pulse, true);
assert.equal(t.toast, true);
assert.equal(t.toastText, '송장 미입력 대기 +2건 (총 5건)');
t = packWaitTransition(0, 1, 'ready');
assert.equal(t.toast, true); assert.equal(t.toastText, '송장 미입력 대기 +1건 (총 1건)');
for (const v of ['pick', 'ready', 'done', 'stock', 'inbound', 'returns', 'logs', 'settings', 'requests']) {
  assert.equal(packWaitTransition(1, 2, v).toast, true, v + ' 탭에서는 토스트');
}
// pack 탭을 보고 있으면 펄스만, 토스트 금지
t = packWaitTransition(5, 6, 'pack');
assert.equal(t.pulse, true); assert.equal(t.toast, false); assert.equal(t.toastText, '');

/* ---------- 1b. countPackWaitingWithoutTracking (v2.11.2 · #22) ---------- */
const O = (id) => ({ order_id: id });
const L = (shipment_id, order_id, extra) => Object.assign({ shipment_id, order_id, removed_at: null }, extra || {});
const S = (shipment_id, tracking_no, status, extra) => Object.assign({ shipment_id, tracking_no, status: status || 'OPEN' }, extra || {});

// 0건
assert.equal(countPackWaitingWithoutTracking([], [], []), 0);
assert.equal(countPackWaitingWithoutTracking(null, null, null), 0);
// 0건 — PICKED 주문 있지만 전부 송장 입력 완료 묶음 소속
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, '458412345678', 'OPEN')]), 0);

// 미연결 단건 = 포함
assert.equal(countPackWaitingWithoutTracking([O('A')], [], []), 1);
// 링크는 있으나 shipments 에 없는 묶음 = 포함
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], []), 1);

// tracking_no null / 빈 문자열 / 공백 = 포함
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, null)]), 1);
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, '')]), 1);
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, '   ')]), 1);
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, undefined)]), 1);

// VOIDED 묶음(송장번호가 남아 있어도) = 포함
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, '458412345678', 'VOIDED')]), 1);
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, '458412345678', 'voided')]), 1);
// 같은 묶음에 VOIDED 행과 활성(OPEN) 행이 함께 내려오면 활성 행의 송장으로 제외
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, '458412345678', 'VOIDED'), S(1, '458412345678', 'OPEN')]), 0);

// removed_at 이 있는 링크 = 무시(포함)
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A', { removed_at: '2026-12-29T07:00:00+00:00' })], [S(1, '458412345678', 'OPEN')]), 1);

// 송장 있는 활성 묶음 소속 = 제외 (PACKED · READY_NO_TRACKING 도 송장 있으면 제외)
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, '458412345678', 'PACKED')]), 0);
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, '458412345678', 'READY_NO_TRACKING')]), 0);
// 송장 앞뒤 공백이 있어도 입력된 것으로 본다
assert.equal(countPackWaitingWithoutTracking([O('A')], [L(1, 'A')], [S(1, ' 458412345678 ', 'OPEN')]), 0);

// 타입 혼재(숫자 shipment_id · 문자열/숫자 order_id) 도 문자열로 정규화해 비교
assert.equal(countPackWaitingWithoutTracking([O('1001')], [L('7', 1001)], [S('7', 458412345678, 'OPEN')]), 0);

// 혼합: PICKED 5건 — 송장 있음 묶음 2건(묶음 #1) + 미입력 3건(미연결 단건 1 + 빈 송장 묶음 #2 소속 2) → 3
const mixedOrders = [O('O1'), O('O2'), O('O3'), O('O4'), O('O5')];
const mixedLinks = [L(1, 'O1'), L(1, 'O2'), L(2, 'O3'), L(2, 'O4')];
const mixedShips = [S(1, '458400000001', 'OPEN'), S(2, '', 'OPEN')];
assert.equal(countPackWaitingWithoutTracking(mixedOrders, mixedLinks, mixedShips), 3);
// 같은 5건에서 묶음 #2 에 송장을 넣으면 1건(미연결 단건만)
assert.equal(countPackWaitingWithoutTracking(mixedOrders, mixedLinks, [S(1, '458400000001', 'OPEN'), S(2, '458400000002', 'OPEN')]), 1);
// 묶음 #1 송장을 삭제하면 O1·O2(빈 송장 묶음 #1) + O5(미연결 단건) = 3건
assert.equal(countPackWaitingWithoutTracking(mixedOrders, mixedLinks, [S(1, null, 'OPEN'), S(2, '458400000002', 'OPEN')]), 3);
// 취소로 링크가 removed_at 처리된 주문 + VOIDED 묶음 잔존 → 포함
const mixedLinks2 = [L(1, 'O1'), L(1, 'O2', { removed_at: '2026-12-29T07:10:00+00:00' }), L(2, 'O3'), L(2, 'O4'), L(3, 'O5')];
const mixedShips2 = [S(1, '458400000001', 'OPEN'), S(2, '', 'OPEN'), S(3, '458400000009', 'VOIDED')];
// O1 제외 · O2(removed_at) 포함 · O3/O4(빈 송장) 포함 · O5(VOIDED) 포함 → 4
assert.equal(countPackWaitingWithoutTracking(mixedOrders, mixedLinks2, mixedShips2), 4);

// 입력 배열은 변형하지 않는다
const snap = JSON.stringify({ mixedOrders, mixedLinks, mixedShips });
countPackWaitingWithoutTracking(mixedOrders, mixedLinks, mixedShips);
assert.equal(JSON.stringify({ mixedOrders, mixedLinks, mixedShips }), snap);

/* ---------- 2. syncSidebar — 코발트 ERP 좌측 사이드바에 앰버(is-wait) 배지 ---------- */
const mkCls = (list) => ({
  contains: (c) => list.includes(c),
  toggle(c, on) { if (on) { if (!list.includes(c)) list.push(c); } else { const i = list.indexOf(c); if (i >= 0) list.splice(i, 1); } }
});
function sbDoc(tabBadges) {
  const sideBadge = { textContent: '', hidden: true, classList: mkCls(['fc-sb-badge']) };
  const btn = {
    dataset: { themeView: 'pack' }, classList: mkCls(['fc-sb-item']),
    setAttribute() {}, removeAttribute() {},
    querySelector: (s) => (s === '.fc-sb-badge' ? sideBadge : null)
  };
  const side = { querySelectorAll: (sel) => (sel === '.fc-sb-item' ? [btn] : []) };
  const packTab = {
    querySelectorAll: (sel) => (sel === '.tab-badge' ? tabBadges : (sel === '.pick-new-badge' ? [] : []))
  };
  const doc = {
    querySelector: (sel) => {
      if (sel === '#fcSidebar') return side;
      if (sel === '#tabs .tab[data-view="pack"]') return packTab;
      return null;
    }
  };
  return { doc, sideBadge };
}
// 대기 배지만 → is-wait(앰버) · is-new 아님
let fake = sbDoc([{ hidden: false, textContent: '5', classList: mkCls(['tab-badge', 'pack-wait-badge']) }]);
assert.equal(syncSidebar(fake.doc), true);
assert.equal(fake.sideBadge.textContent, '5');
assert.equal(fake.sideBadge.hidden, false);
assert.equal(fake.sideBadge.classList.contains('is-wait'), true);
assert.equal(fake.sideBadge.classList.contains('is-new'), false);
// 취소(빨강) + 대기 공존 → 빨강 우선
fake = sbDoc([
  { hidden: false, textContent: '1', classList: mkCls(['tab-badge', 'cancel']) },
  { hidden: false, textContent: '5', classList: mkCls(['tab-badge', 'pack-wait-badge']) }
]);
syncSidebar(fake.doc);
assert.equal(fake.sideBadge.textContent, '6', '사이드바 배지는 두 배지 합');
assert.equal(fake.sideBadge.classList.contains('is-wait'), false);
assert.equal(fake.sideBadge.classList.contains('is-new'), false);
// 0건(숨김) → 사이드바 배지 숨김
fake = sbDoc([{ hidden: true, textContent: '0', classList: mkCls(['tab-badge', 'pack-wait-badge']) }]);
syncSidebar(fake.doc);
assert.equal(fake.sideBadge.hidden, true);
assert.equal(fake.sideBadge.textContent, '');

/* ---------- 3. app.js 정적 배선 ---------- */
assert.ok(app.includes("from './lib/packwait.js'"), 'app.js 에서 packwait.js import');
assert.ok(app.includes('countPackWaitingWithoutTracking'), 'app.js 에서 countPackWaitingWithoutTracking 사용');
assert.ok(app.includes('normalizePackWaitCount') && app.includes('packWaitTransition') && app.includes('PACK_WAIT_BADGE_TITLE') && app.includes('PACK_WAIT_PULSE_MS'));
assert.ok(app.includes('function applyPackWaitBadge(count)'), 'applyPackWaitBadge');
assert.ok(app.includes('function pulsePackWaitBadge()'), 'pulsePackWaitBadge');
assert.ok(app.includes('function fetchPackWaitCount()'), 'fetchPackWaitCount');
assert.ok(app.includes('async function refreshPackWaitBadge()'), 'refreshPackWaitBadge');
assert.ok(app.includes('#tabs .tab[data-view="pack"]') && app.includes('#tabbar .tabbtn[data-view="pack"]'), '데스크톱·모바일 탭 대상');
assert.ok(app.includes("b.setAttribute('data-pack-wait-badge', '1')"), 'data-pack-wait-badge 속성');
assert.ok(app.includes("b.className = 'tab-badge pack-wait-badge'"), 'tab-badge pack-wait-badge 클래스');
assert.ok(app.includes("b.title = PACK_WAIT_BADGE_TITLE"), '툴팁');
assert.ok(app.includes("b.hidden = n === 0"), '0건이면 hidden');

// v2.11.2(#22) 집계: PICKED · paid T · canceled false 주문 전체(order_id) → 송장 미입력만
const fw = app.slice(app.indexOf('async function fetchPackWaitCount()'), app.indexOf('async function refreshPackWaitBadge()'));
assert.ok(fw.includes("fetchAll('fc_orders', 'order_id'"), 'fc_orders 주문 id 페이징 조회(500건 상한 없음)');
assert.ok(fw.includes("q.eq('stage', 'PICKED').eq('paid', 'T').eq('canceled', false)"), '집계 기준 PICKED·paid T·canceled false');
assert.ok(fw.includes('if (!orders.length) return 0;'), '0건이면 바로 0');
assert.ok(fw.includes("fetchIn('fc_shipment_orders', 'shipment_id,order_id,removed_at', 'order_id', ids") && fw.includes("q.is('removed_at', null)"), '활성 링크 조회');
assert.ok(fw.includes("fetchIn('fc_shipments', 'shipment_id,tracking_no,status', 'shipment_id', shipIds") && fw.includes("q.neq('status', 'VOIDED')"), 'VOIDED 제외 묶음 조회');
assert.ok(fw.includes('countPackWaitingWithoutTracking(orders, links, ships)'), '순수 함수로 송장 미입력 건 계산');
assert.ok(!fw.includes("{ count: 'exact', head: true }"), 'v2.11.1 전체 head count 제거');
// 조회 오류 시 조용히 이전 상태 유지
assert.ok(app.includes('try { count = await fetchPackWaitCount(); } catch (e) { return null; }'), '오류 시 이전 상태 유지');

assert.ok(app.includes('if (t.pulse) pulsePackWaitBadge();'), '증가 시에만 펄스');
assert.ok(app.includes('if (t.toast && t.toastText) toast(t.toastText'), '증가 + 다른 탭일 때만 toast');
assert.ok(app.includes('if (packWaitFetchInFlight) { packWaitFetchQueued = true; return null; }'), '중복 조회 방지');
// 기존 Realtime 채널 하나만 — 새 채널 생성 0
const channelCalls = app.match(/sb\.channel\(/g) || [];
assert.equal(channelCalls.length, 1, 'sb.channel() 호출은 기존 fc-orders-v2 하나뿐');
assert.ok(app.includes("sb.channel('fc-orders-v2')") && !app.includes('fc-orders-v2-pack'), '새 채널 없음');
// 기존 스캔·폴링·로더 흐름에 통합
assert.ok(app.includes('// v2.11.1: 상품 포장 대기 건수 배지 — 피킹 완료로 옮겨진 주문을 기존 스캔 흐름에서 함께 감지'), 'scanNewOrders 통합');
assert.ok(app.includes('// v2.11.1: 피킹 완료 후 상품 포장 대기 건수 즉시 반영'), 'loadPick 통합');
assert.ok(app.includes('// v2.11.1: 상품 포장 탭 대기 건수 배지 갱신'), 'loadPack 통합');
assert.ok(app.includes('// v2.11.1: 탭 전환 시 상품 포장 대기 건수 즉시 반영'), 'switchView 통합');
assert.ok((app.match(/refreshPackWaitBadge\(\)/g) || []).length >= 5, 'refreshPackWaitBadge 호출 지점');
assert.ok(app.includes("'}, 20000);'") || app.includes('}, 20000);'), '20초 폴링 유지');
// 송장 입력·삭제 후에는 reloadActiveTab → loadPack → refreshPackWaitBadge 경로
const otm = app.slice(app.indexOf('function openTrackingModal('), app.indexOf('async function openOrderTracking('));
assert.ok(otm.includes('await reloadActiveTab();'), '송장 입력/수정 후 active 탭 재로드');
assert.ok(app.includes('async function reloadActiveTab() {\n  if (state.view === \'pack\') { try { await loadPack(); } catch (e) {} }'), 'reloadActiveTab → loadPack');
const actClear = app.slice(app.indexOf('async function actClearTracking('), app.indexOf('async function actRemoveOrderFromShipment('));
assert.ok(actClear.includes('await reloadActiveTab();'), '송장 삭제 후 재로드');
// 강제 비프/음성 없음
const pwBlock = app.slice(app.indexOf('let packWaitPrev = null;'), app.indexOf('/* v2.10.2: Realtime 안정화'));
assert.ok(pwBlock.length > 500 && !/playOk\(|playErr\(|playDone\(|dingDong\(|soundPack\./.test(pwBlock), '대기 배지 코드에 알림음 호출 0');

/* ---------- 4. styles.css — 앰버 배지 · 펄스 · @media screen 전용 · 인쇄 무영향 ---------- */
assert.ok(css.includes('.tab-badge.pack-wait-badge { background: #B45309; color: #fff; }'), '앰버 기본 스타일');
assert.ok(css.includes('.tab-badge.pack-wait-badge[hidden] { display: none; }'), 'hidden 처리');
assert.ok(css.includes('.pack-wait-badge.is-pulse { animation: packWaitPulse'), '펄스 애니메이션');
assert.ok(css.includes('@keyframes packWaitPulse'), 'keyframes');
assert.ok(css.includes('prefers-reduced-motion: reduce'), '모션 줄이기 배려');
assert.ok(!css.includes('data-theme'), 'styles.css 에 테마 규칙 없음(기본 테마 보존)');
const pwAt = css.indexOf('.tab-badge.pack-wait-badge');
const lastPrint = css.lastIndexOf('@media print');
assert.ok(pwAt > lastPrint, '대기 배지 규칙은 모든 @media print 블록 뒤');
assert.equal(css.indexOf('@media print', pwAt), -1, '대기 배지 규칙 뒤에 @media print 없음');
assert.ok(css.indexOf('@media screen {') < pwAt, '대기 배지 규칙은 @media screen 안');

/* ---------- 5. themes.css — 6종 테마 호환(앰버 고정 · 사이드바 is-wait) ---------- */
assert.ok(themesCss.includes(':not(.cancel):not(.pack-wait-badge) { background: var(--blue); color: #fff; }'), '빛 테마 파란 배지 규칙에서 pack-wait 제외');
assert.ok(themesCss.includes(':not(.cancel):not(.pack-wait-badge) { background: #2563EB; color: #fff; }'), 'pro-dark 파란 배지 규칙에서 pack-wait 제외');
assert.ok(themesCss.includes('html:is([data-theme="clean-light"],[data-theme="studio-neutral"],[data-theme="pro-dark"],[data-theme="cobalt-erp"],[data-theme="pink-cat"]) .tab-badge.pack-wait-badge,\nhtml:is([data-theme="clean-light"],[data-theme="studio-neutral"],[data-theme="pro-dark"],[data-theme="cobalt-erp"],[data-theme="pink-cat"]) .tab.active .tab-badge.pack-wait-badge { background: #B45309; color: #fff; box-shadow: none; }'), '5개 테마 공통 앰버 고정(핑크캣 활성 탭 포함)');
assert.ok(themesCss.includes('.fc-sb-badge.is-wait { background: #B45309; color: #fff; }'), '사이드바 앰버');
assert.ok(themesCss.includes('.fc-sb-item.active .fc-sb-badge.is-wait { background: #fff; color: #92400E; }'), '사이드바 활성 항목 앰버');
assert.ok(themesCss.includes('html[data-theme="cobalt-erp"] .fc-sb-item.is-wait-pulse .fc-sb-badge { animation: packWaitPulse'), '사이드바 펄스');
// 테마 오버라이드 규칙이 @media screen 블록 안에 있는지
const screenAt = themesCss.indexOf('@media screen {');
const amberAt = themesCss.indexOf('.tab-badge.pack-wait-badge,');
assert.ok(amberAt > screenAt, '테마 앰버 규칙은 @media screen 안');
// @media screen 밖(앞부분)에 테마 선택자 없음
assert.ok(!/html\[data-theme=/.test(themesCss.slice(0, screenAt)), '@media screen 앞에 테마 선택자 없음');
// themes.js 는 is-wait 처리
assert.ok(themesJs.includes("badge.classList.toggle('is-wait', wait && !red);"), 'syncSidebar is-wait');
assert.ok(themesJs.includes("b.classList.contains('pack-wait-badge')"), 'syncSidebar pack-wait 구분');

/* ---------- 6. index.html · config · docs ---------- */
assert.ok(html.includes('data-theme-view="pack" data-perm="can_outbound">상품 포장<span class="fc-sb-badge" hidden></span></button>'), '사이드바 상품 포장 배지 슬롯');
assert.ok(html.includes('assets/styles.css?v=20261229d') && html.includes('assets/themes.css?v=20261229d') && html.includes('assets/app.js?v=20261229d'), '캐시버스팅 20261229b');
assert.ok(cfg.includes("version: '2.11.4'"), 'config version 2.11.2');
assert.ok(existsSync(new URL('../docs/V2_11_2_20261229.md', import.meta.url)), 'docs/V2_11_2_20261229.md 존재');
const doc = read('../docs/V2_11_2_20261229.md');
assert.ok(doc.includes('v2.11.2') && doc.includes('?v=20261229b') && doc.includes('countPackWaitingWithoutTracking'), 'v2.11.2 문서');

console.log('packwait-test PASSED (v2.11.2: 송장 미입력만 집계 · 오알람 방지 · 앰버 6테마 · 사이드바 is-wait · 인쇄 무영향)');
