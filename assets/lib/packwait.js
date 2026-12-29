/* v2.11.2: 상품 포장 탭 대기 건수 배지 + 새 주문 도착 표시(packwait) — 순수 함수 모음(네트워크·DOM 없음).
   집계 기준은 loadPack() 과 같은 fc_orders: stage = 'PICKED' · paid = 'T' · canceled = false 중
   송장번호가 입력되지 않은 주문 건수 (v2.11.2 수정 요청 #22 — 송장번호 미입력건만 탭에 숫자 표기).
   오알람 방지: 앱 첫 로드(이전 기준값 null)에는 펄스/토스트 없음. 이후 이전 값보다 늘어난 경우에만 알림. */

export const PACK_WAIT_BADGE_TITLE = '상품 포장 대기 주문(피킹 완료, 송장번호 미입력)';
export const PACK_WAIT_PULSE_MS = 2400;
export const PACK_WAIT_BADGE_SELECTORS = [
  '#tabs .tab[data-view="pack"]',
  '#tabbar .tabbtn[data-view="pack"]'
];

export function normalizePackWaitCount(count) {
  const n = Math.floor(Number(count));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* v2.11.2(#22): 송장번호 미입력 주문 건수 — 순수 계산
   - orders    : fc_orders (stage='PICKED' · paid='T' · canceled=false) — 주문 건수 기준
   - links     : fc_shipment_orders (removed_at IS NULL)
   - shipments : fc_shipments (status != 'VOIDED', status·tracking_no 포함)
   반환: 송장번호가 입력된 활성 묶음에 연결되지 않은 주문 건수
   (미연결 단건 = 포함 · tracking_no 가 null/빈 문자열/공백인 묶음 = 포함 · VOIDED 묶음만 있던 주문 = 포함
    · removed_at 이 있는 링크 = 무시 · 송장 있는 활성 묶음 소속 = 제외) */
export function countPackWaitingWithoutTracking(orders, links, shipments) {
  const orderList = Array.isArray(orders) ? orders : [];
  if (!orderList.length) return 0;
  const trackedShipIds = new Set();
  (Array.isArray(shipments) ? shipments : []).forEach((s) => {
    if (!s) return;
    if (String(s.status == null ? '' : s.status).trim().toUpperCase() === 'VOIDED') return;
    const tracking = String(s.tracking_no == null ? '' : s.tracking_no).trim();
    if (!tracking.length) return;
    if (s.shipment_id == null) return;
    trackedShipIds.add(String(s.shipment_id));
  });
  const trackedOrderIds = new Set();
  (Array.isArray(links) ? links : []).forEach((l) => {
    if (!l) return;
    if (l.removed_at != null) return;
    if (l.shipment_id == null || l.order_id == null) return;
    if (!trackedShipIds.has(String(l.shipment_id))) return;
    trackedOrderIds.add(String(l.order_id));
  });
  let n = 0;
  orderList.forEach((o) => {
    if (!o || o.order_id == null) return;
    if (!trackedOrderIds.has(String(o.order_id))) n += 1;
  });
  return n;
}

/* prev: 직전에 화면에 반영한 대기 건수(첫 로드 null) · count: 이번 송장 미입력 건수 · view: 현재 탭(state.view)
   반환: { count, prev, increased, delta, pulse, toast, toastText }
   - prev === null → 기준값만 잡는다(펄스 false · 토스트 false)
   - count > prev → pulse true, pack 탭이 아니면 toast true ("송장 미입력 대기 +N건 (총 M건)")
   - count <= prev(같음·감소) → 조용히 숫자만 갱신 */
export function packWaitTransition(prev, count, view) {
  const now = normalizePackWaitCount(count);
  const had = prev === null || prev === undefined ? null : normalizePackWaitCount(prev);
  const increased = had !== null && now > had;
  const delta = increased ? now - had : 0;
  const toast = increased && view !== 'pack';
  return {
    count: now,
    prev: had,
    increased,
    delta,
    pulse: increased,
    toast,
    toastText: toast ? ('송장 미입력 대기 +' + delta + '건 (총 ' + now + '건)') : ''
  };
}
