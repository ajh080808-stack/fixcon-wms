/* 상품 포장 탭 수령인 블록 HTML — 순수 함수 (node test/packrecipient-test.mjs 로 검증)
   v2.9.10: [상품 포장] 카드의 업체명·전화번호·주소·배송메모를 12px 흐린 회색 한 줄에서
   시인성 높은 3줄 블록(.pack-recipient)으로 분리한다.
     1줄 .pack-recipient-top   : 업체명(수령인) + 전화번호(하이픈 포맷)
     2줄 .pack-recipient-addr  : 주소
     3줄 .pack-recipient-memo  : 배송메모(연한 노란 강조 박스, 메모가 있을 때만)
   빈 값이면 해당 줄을 아예 그리지 않아 ' · ' 같은 빈 구분자가 남지 않는다. */
import { formatPhoneKR } from './phone.js';

function escHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function buildPackRecipientHtml(ord) {
  const o = ord || {};
  const name = String(o.receiver_name == null ? '' : o.receiver_name).trim();
  const phone = String(formatPhoneKR(o.receiver_phone == null ? '' : o.receiver_phone) || '').trim();
  const addr = String(o.receiver_address == null ? '' : o.receiver_address).trim();
  const memo = String(o.shipping_memo == null ? '' : o.shipping_memo).trim();
  if (!name && !phone && !addr && !memo) return '';

  const top = (name || phone)
    ? '<div class="pack-recipient-top">' +
        (name ? '<span class="pack-recipient-name">' + escHtml(name) + '</span>' : '') +
        (phone ? '<span class="pack-recipient-phone">' + escHtml(phone) + '</span>' : '') +
      '</div>'
    : '';
  const addrHtml = addr ? '<div class="pack-recipient-addr">' + escHtml(addr) + '</div>' : '';
  const memoHtml = memo ? '<div class="pack-recipient-memo">메모: ' + escHtml(memo) + '</div>' : '';

  return '<div class="pack-recipient">' + top + addrHtml + memoHtml + '</div>';
}
