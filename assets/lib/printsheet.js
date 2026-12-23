/* A4 주문서(인쇄) HTML 빌더 — 순수 함수 (node test/printsheet-test.mjs 로 검증)
   v2.9.4:
     사진 20mm | 빈 여백(pi-spacer) 75mm | 품목·옵션 79mm | 수량 16mm = 190mm
        빈 여백(75mm) 끝이 정확히 가로 정중앙(20 + 75 = 95mm, 50%).
        품목·옵션은 정중앙선에서 text-align: left, 수량은 text-align: right(세로 가운데).
   v2.9.3 (유지): 칸 순서 사진 | 빈 여백(pi-spacer) | 품목·옵션 | 수량
   v2.9.2 (유지):
     ① 연락처(수령인 전화) 하이픈 포맷 — formatPhoneKR
     ② NO(번호 1, 2, 3) 열 제거
     ④ 수령인·연락처 값 글자 크게(굵게) — CSS .pi-val.pi-em */
import { formatPhoneKR } from './phone.js';

export function buildPrintSheetHtml(order, items, h) {
  const { esc, fmtNum, kstDateTimeFull, carrierLabel, itemImage, itemName, itemOption, qrSvg, code128Svg } = h;
  const active = items.filter((it) => it.item_status !== 'CANCELED' && (it.ordered_qty || 0) > (it.canceled_qty || 0));
  const rows = active.map((it) => {
    const qty = Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0));
    const img = itemImage(it.sku) || '';
    return '<tr>' +
      '<td class="pi-photo">' + (img ? '<img class="pi-thumb" src="' + esc(img) + '" alt="" />' : '<div class="pi-thumb-empty"></div>') + '</td>' +
      '<td class="pi-spacer"></td>' +
      '<td class="pi-name">' + esc(itemName(it.sku) || it.product_name || it.sku) +
        (it.option_name || itemOption(it.sku) ? '<div class="pi-opt">' + esc(it.option_name || itemOption(it.sku)) + '</div>' : '') +
        '<div class="pi-opt">' + esc(it.sku || '') + (it.cafe24_variant_code ? ' · ' + esc(it.cafe24_variant_code) : '') + '</div></td>' +
      '<td class="pi-qty">' + fmtNum(qty) + '</td></tr>';
  }).join('');
  return '<div class="print-sheet">' +
    '<div class="print-top">' +
      '<div class="print-qr">' + qrSvg(order.order_id, 5) + '<div class="print-code128">' + code128Svg(order.order_id) + '</div></div>' +
      '<div class="print-oid">' +
        '<div class="p-label">주 문 서 · FIXCON</div>' +
        '<div class="p-code">' + esc(order.order_id) + '</div>' +
        '<div class="p-time">주문 ' + esc(kstDateTimeFull(order.ordered_at)) + '</div>' +
      '</div>' +
    '</div>' +
    '<div class="print-info">' +
      '<div class="pi-row"><span class="pi-key">수령인</span><span class="pi-val pi-em">' + esc(order.receiver_name || '') + '</span></div>' +
      '<div class="pi-row"><span class="pi-key">연락처</span><span class="pi-val pi-em pi-phone">' + esc(formatPhoneKR(order.receiver_phone || '')) + '</span></div>' +
      '<div class="pi-row full"><span class="pi-key">주소</span><span class="pi-val">' + esc((order.receiver_zip ? '[' + order.receiver_zip + '] ' : '') + (order.receiver_address || '')) + '</span></div>' +
      '<div class="pi-row"><span class="pi-key">배송방식</span><span class="pi-val">' + esc(carrierLabel(order.carrier_kind, order.carrier_name)) + '</span></div>' +
      '<div class="pi-row"><span class="pi-key">품목 수</span><span class="pi-val">' + active.length + '종 / ' + fmtNum(active.reduce((a, it) => a + Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0)), 0)) + '개</span></div>' +
    '</div>' +
    '<div class="print-memo">배송메모: ' + esc(order.shipping_memo || '없음') + '</div>' +
    '<table class="print-items">' +
      '<colgroup><col class="pi-col-photo" /><col class="pi-col-rest" /><col class="pi-col-name" /><col class="pi-col-qty" /></colgroup>' +
      '<thead><tr><th class="pi-th-photo">사진</th><th class="pi-th-spacer"></th><th class="pi-th-name">품목 · 옵션</th><th class="pi-th-qty">수량</th></tr></thead>' +
      '<tbody>' + (rows || '<tr><td colspan="4">품목이 없습니다</td></tr>') + '</tbody>' +
    '</table>' +
  '</div>';
}
