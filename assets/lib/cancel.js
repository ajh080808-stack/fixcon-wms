/* 취소 확인 배너·배지 도우미 — 순수 함수 모음 (node test/cancel-test.mjs 로 검증)
   전체 취소(cancel_kind='FULL') / 부분 취소('PARTIAL') 이고 cancel_ack_at 이 비어 있는 주문이
   취소가 감지된 단계(cancel_from_stage)에 따라
   [신규·피킹] / [상품 포장] / [발송 대기] / [완료·발송내역] 탭의 상단 경고 배너·탭 배지의 대상이 된다.
   v2.9 4탭: NEW/PICKING → pick,  PICKED → pack,  PACKED·READY_NO_TRACKING → ready,  SHIPPED/CLOSED → done */

export function isCancelPending(order) {
  return !!(order && order.cancel_kind && !order.cancel_ack_at);
}

/* 어느 탭 상단에 경고를 띄울지: 취소가 감지된 시점의 단계(cancel_from_stage) 로 정한다. */
export function cancelTabOf(order) {
  const from = String((order && order.cancel_from_stage) || '').toUpperCase();
  if (from === 'SHIPPED' || from === 'CLOSED') return 'done';
  if (from === 'PACKED' || from === 'READY_NO_TRACKING') return 'ready';
  if (from === 'PICKED') return 'pack';
  return 'pick';
}

export function cancelKindTitle(kind) {
  return kind === 'FULL' ? '전체 취소됨 — 출고 중단' : '부분 취소 발생 — 수량/물건 확인 필요';
}

export function cancelKindBadge(kind) {
  return kind === 'FULL' ? '전체 취소 · 확인 필요' : '부분 취소 · 확인 필요';
}

/* 탭별 경고 건수: { pick, pack, ready, done } */
export function cancelBadgeCounts(pending) {
  const counts = { pick: 0, pack: 0, ready: 0, done: 0 };
  (pending || []).forEach((o) => {
    const tab = cancelTabOf(o);
    counts[tab] = (counts[tab] || 0) + 1;
  });
  return counts;
}

/* PACKED·READY_NO_TRACKING(발송 대기)에서 감지된 취소인지 — 박스에서 물건을 빼야 하는 빨간 안내 대상 */
export function isPackedCancel(order) {
  const from = String((order && order.cancel_from_stage) || '').toUpperCase();
  return from === 'PACKED' || from === 'READY_NO_TRACKING';
}
