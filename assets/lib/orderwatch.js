/* 주문 감시 도우미 — 순수 함수 모음 (node test/orderwatch-test.mjs 로 검증)
   v2.10.2: 신규 주문·상태 변경을 F5 없이 확실히 반영하기 위한 시그니처·재연결 백오프·미출력 배지 계산.

   [시그니처에 updated_at 을 넣지 않는 이유]
   fixcon-sync 는 20초마다 최근 30분 주문을 다시 ingest 하면서 upsert_order 의
   `on conflict do update set ... updated_at = now()` 를 실행한다(server/app/db/postgres.py).
   그래서 내용이 하나도 안 바뀐 주문도 updated_at 이 매 폴링마다 새로 찍힌다.
   updated_at 을 시그니처에 넣으면 20초마다 목록이 통째로 다시 그려져 스크롤이 튀고 깜빡인다.
   실제로 화면(피킹 카드)이 달라지는 필드만 모아 변경 여부를 판단한다:
     order_id, stage, printed_at, canceled, paid, cancel_kind, cancel_ack_at
   (신규 주문 추가·다른 PC 인쇄·피킹 시작/이동·취소/입금 상태 변경은 모두 이 값들로 잡힌다.) */

export const ORDER_BACKOFF_BASE_MS = 2000;
export const ORDER_BACKOFF_MAX_MS = 30000;

/* 미출력 신규 주문: 입금완료(paid='T') · 취소 아님 · 아직 주문서 미출력 */
export function isUnprintedPaid(order) {
  if (!order) return false;
  const paid = String(order.paid == null ? '' : order.paid).trim().toUpperCase();
  return paid === 'T' && !order.canceled && !order.printed_at;
}

const SIG_FIELDS = ['order_id', 'stage', 'printed_at', 'canceled', 'paid', 'cancel_kind', 'cancel_ack_at'];

function sigVal(v) {
  if (v == null) return '';
  if (typeof v === 'boolean') return v ? '1' : '0';
  return String(v);
}

/* 주문 목록의 내용 시그니처. 순서(정렬)가 달라도 같은 목록이면 같은 문자열을 돌려준다. */
export function orderHeadsSignature(heads) {
  const list = Array.isArray(heads) ? heads.filter((o) => o && o.order_id != null) : [];
  if (!list.length) return '';
  return list
    .map((o) => ({ o, key: String(o.order_id) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ o }) => SIG_FIELDS.map((f) => sigVal(o[f])).join('\u001f'))
    .join('\u001e');
}

/* 재연결 백오프: attempt 0 → 2s, 1 → 4s, 2 → 8s, 3 → 16s, 4+ → 30s(최대). */
export function nextBackoffMs(attempt) {
  const a = Math.max(0, Math.floor(Number(attempt) || 0));
  return Math.min(ORDER_BACKOFF_MAX_MS, ORDER_BACKOFF_BASE_MS * Math.pow(2, a));
}

/* 아직 알림을 띄우지 않은 신규 미출력 주문만 골라낸다. knownSet/knownArray 어느 쪽이든 받는다. */
export function diffFreshOrders(heads, known) {
  const knownSet = known instanceof Set ? known : new Set(Array.isArray(known) ? known : []);
  return (Array.isArray(heads) ? heads : []).filter((o) => isUnprintedPaid(o) && !knownSet.has(String(o.order_id)));
}

/* 신규·피킹 탭 배지에 띄울 미출력 주문 건수. */
export function countUnprinted(heads) {
  return (Array.isArray(heads) ? heads : []).filter((o) => isUnprintedPaid(o)).length;
}
