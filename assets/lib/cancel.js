/* 취소 확인 배너·배지 도우미 — 순수 함수 모음 (node test/cancel-test.mjs 로 검증)
   전체 취소(cancel_kind='FULL') / 부분 취소('PARTIAL') 이고 cancel_ack_at 이 비어 있는 주문이
   [신규·피킹] 또는 [발송 대기] 탭 상단 경고 배너·탭 배지의 대상이 된다. */

export function isCancelPending(order) {
  return !!(order && order.cancel_kind && !order.cancel_ack_at);
}

/* 어느 탭 상단에 경고를 띄울지: 취소가 감지된 시점의 단계(cancel_from_stage) 로 정한다. */
export function cancelTabOf(order) {
  const from = String((order && order.cancel_from_stage) || '').toUpperCase();
  if (from === 'PICKED' || from === 'PACKED') return 'ready';
  return 'pick';
}

export function cancelKindTitle(kind) {
  return kind === 'FULL' ? '전체 취소됨 — 출고 중단' : '부분 취소 발생 — 수량/물건 확인 필요';
}

export function cancelKindBadge(kind) {
  return kind === 'FULL' ? '전체 취소 · 확인 필요' : '부분 취소 · 확인 필요';
}

/* 탭별 경고 건수: { pick, ready } */
export function cancelBadgeCounts(pending) {
  const counts = { pick: 0, ready: 0 };
  (pending || []).forEach((o) => {
    const tab = cancelTabOf(o);
    counts[tab] = (counts[tab] || 0) + 1;
  });
  return counts;
}
