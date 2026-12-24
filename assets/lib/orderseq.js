/* 주문서 회차 번호 순수 헬퍼 — node test/orderseq-test.mjs 로 검증
   v2.10.5 (DB 014_fixcon_order_seq_no.sql):
     · 출고 회차(fc_order_cycles) 안에서 입금완료 주문에 1, 2, 3… 번호(fc_orders.seq_no)를 매긴다.
     · 같은 회차 · 같은 수령인(fc_recipient_pair_key = 정규화 이름) 추가 주문은 같은 번호에
       '추가주문'(seq_is_addon = true · seq_addon_idx = 2, 3…)으로 붙는다.
     · 취소된 번호는 그 회차의 결번으로 남고, 발송 마감이 끝나면 다음 주문부터 1번으로 리셋된다.
   화면 배지: '#1' / '#1 추가' · 인쇄 주문서: 숫자 + '추가주문'/'추가주문 N차' 태그 */

export function orderSeqNo(order) {
  if (!order) return null;
  const n = Number(order.seq_no);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function isAddonOrder(order) {
  return !!(order && order.seq_is_addon === true);
}

export function orderAddonIdx(order) {
  const n = Number(order && order.seq_addon_idx);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

/* 화면 배지 문구: '#1' / '#1 추가' (번호 없는 옛 주문은 '') */
export function formatSeqBadge(order) {
  const n = orderSeqNo(order);
  if (n == null) return '';
  return '#' + n + (isAddonOrder(order) ? ' 추가' : '');
}

/* 인쇄 주문서 추가주문 태그: idx 2 = '추가주문', idx 3 이상 = '추가주문 3차' */
export function printSeqTag(order) {
  if (!isAddonOrder(order)) return '';
  const idx = orderAddonIdx(order);
  return idx >= 3 ? ('추가주문 ' + idx + '차') : '추가주문';
}

/* 인쇄 주문서 초대형 번호: 번호가 없으면 null(옛 주문 호환 — .print-seq 영역을 그리지 않는다) */
export function formatPrintSeq(order) {
  const n = orderSeqNo(order);
  if (n == null) return null;
  return { no: String(n), isAddon: isAddonOrder(order), addonIdx: orderAddonIdx(order), tag: printSeqTag(order) };
}

/* 묶음 카드 헤더 배지: '#1' / '#1 (추가 포함)' / '#2 · #5' — 번호가 하나도 없으면 null */
export function formatGroupSeqBadge(orders) {
  const list = Array.isArray(orders) ? orders : [];
  const withSeq = list.filter((o) => orderSeqNo(o) != null);
  if (!withSeq.length) return null;
  const seqNos = Array.from(new Set(withSeq.map(orderSeqNo))).sort((a, b) => a - b);
  const hasAddon = withSeq.some(isAddonOrder);
  let text = seqNos.map((n) => '#' + n).join(' · ');
  if (hasAddon) text += ' (추가 포함)';
  return { text, hasAddon, seqNos };
}

/* 검색창 번호 검색 — '1' · '#1' · '1 추가' · '#1추가' · '추가'(추가주문만) */
export function seqSearchMatch(order, query) {
  const n = orderSeqNo(order);
  if (n == null) return false;
  const raw = String(query == null ? '' : query).trim().toLowerCase();
  if (!raw) return false;
  const compact = raw.replace(/\s+/g, '');
  const wantsAddon = compact.includes('추가');
  const addon = isAddonOrder(order);
  if (wantsAddon && !addon) return false;
  const digits = compact.replace(/[^0-9]/g, '');
  if (digits) {
    if (String(n) !== digits) return false;
    if (!addon && compact !== digits && compact !== '#' + digits) return false;
    return true;
  }
  return wantsAddon ? addon : false;
}
