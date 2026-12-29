/* v2.11.1: 상품 포장 탭 대기 건수 배지 + 새 주문 도착 표시(packwait) — 순수 함수 모음(네트워크·DOM 없음).
   집계 기준은 loadPack() 과 같은 fc_orders: stage = 'PICKED' · paid = 'T' · canceled = false (주문 건수).
   오알람 방지: 앱 첫 로드(이전 기준값 null)에는 펄스/토스트 없음. 이후 이전 값보다 늘어난 경우에만 알림. */

export const PACK_WAIT_BADGE_TITLE = '상품 포장 대기 주문(피킹 완료, 송장 입력 대기)';
export const PACK_WAIT_PULSE_MS = 2400;
export const PACK_WAIT_BADGE_SELECTORS = [
  '#tabs .tab[data-view="pack"]',
  '#tabbar .tabbtn[data-view="pack"]'
];

export function normalizePackWaitCount(count) {
  const n = Math.floor(Number(count));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* prev: 직전에 화면에 반영한 대기 건수(첫 로드 null) · count: 이번 head-count 결과 · view: 현재 탭(state.view)
   반환: { count, prev, increased, delta, pulse, toast, toastText }
   - prev === null → 기준값만 잡는다(펄스 false · 토스트 false)
   - count > prev → pulse true, pack 탭이 아니면 toast true ("상품 포장 대기 +N건 (총 M건)")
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
    toastText: toast ? ('상품 포장 대기 +' + delta + '건 (총 ' + now + '건)') : ''
  };
}
