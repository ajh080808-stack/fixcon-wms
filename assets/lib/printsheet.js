/* A4 주문서(인쇄) HTML 빌더 — 순수 함수 (node test/printsheet-test.mjs 로 검증)
   v2.10.7: 인쇄 바닥글 사이트 주소·머리글 제거 — styles.css @page margin 0 + .print-sheet padding 10mm
       (box-decoration-break: clone · 다중 페이지 thead 반복). 이 빌더의 마크업(.print-sheet/.print-items thead/tr)은 그대로.
   v2.10.6: 상단 헤더(.print-top) 3블록 순서만 변경 — [번호(.print-seq) 왼쪽] · [QR+Code128(.print-qr) 가운데] · [주문서(.print-oid) 오른쪽]
       · order.seq_no 가 없으면 .print-seq 없이 [QR] · [주문서] 자연 배치(기존 호환)
   v2.10.5 (DB 014): 상단 헤더 오른쪽 빈 공간에 출고 회차 번호 초대형 표시 — .print-seq > .p-seq-no(52~56pt)
       · 같은 수령인 추가 주문이면 숫자 바로 아래 검정 반전 배지 .p-seq-tag ('추가주문' / '추가주문 3차')
       · order.seq_no 가 없는 옛 주문은 .print-seq 영역을 그리지 않는다(기존 호환)
   v2.9.10: 정보 표에서 연락처와 배송방식의 위치를 서로 맞바꿈
      1행 수령인 | 배송방식 · 2행(전폭) 주소 · 3행 연락처 | 품목 수
   v2.9.5:
     빈 여백(pi-spacer) 95mm | 사진 18mm | 품목·옵션 62mm | 수량 15mm = 190mm
        왼쪽 절반(0~95mm)은 통째로 빈 여백, 오른쪽 절반(95~190mm)에 사진 + 품목·옵션 + 수량 세 칸.
        사진은 왼쪽 정렬(썸네일 14mm), 품목·옵션은 text-align: left, 수량은 text-align: right(세로 가운데).
   v2.9.4 (유지): 상단 헤더 컴팩트(QR 22mm·Code128 44×8mm·주문번호 16pt)
   v2.9.3 (유지): 칸 순서 빈 여백(pi-spacer) | 사진 | 품목·옵션 | 수량
   v2.9.2 (유지):
     ① 연락처(수령인 전화) 하이픈 포맷 — formatPhoneKR
     ② NO(번호 1, 2, 3) 열 제거
     ④ 수령인·연락처 값 글자 크게(굵게) — CSS .pi-val.pi-em */
import { formatPhoneKR } from './phone.js';
import { formatPrintSeq } from './orderseq.js';

export function buildPrintSheetHtml(order, items, h) {
  const { esc, fmtNum, kstDateTimeFull, carrierLabel, itemImage, itemName, itemOption, qrSvg, code128Svg } = h;
  const seq = formatPrintSeq(order);
  const seqHtml = seq
    ? '<div class="print-seq" data-print-seq="' + esc(seq.no) + '">' +
        '<div class="p-seq-no">' + esc(seq.no) + '</div>' +
        (seq.tag ? '<div class="p-seq-tag">' + esc(seq.tag) + '</div>' : '') +
      '</div>'
    : '';
  const active = items.filter((it) => it.item_status !== 'CANCELED' && (it.ordered_qty || 0) > (it.canceled_qty || 0));
  const rows = active.map((it) => {
    const qty = Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0));
    const img = itemImage(it.sku) || '';
    return '<tr>' +
      '<td class="pi-spacer"></td>' +
      '<td class="pi-photo">' + (img ? '<img class="pi-thumb" src="' + esc(img) + '" alt="" />' : '<div class="pi-thumb-empty"></div>') + '</td>' +
      '<td class="pi-name">' + esc(itemName(it.sku) || it.product_name || it.sku) +
        (it.option_name || itemOption(it.sku) ? '<div class="pi-opt">' + esc(it.option_name || itemOption(it.sku)) + '</div>' : '') +
        '<div class="pi-opt">' + esc(it.sku || '') + (it.cafe24_variant_code ? ' · ' + esc(it.cafe24_variant_code) : '') + '</div></td>' +
      '<td class="pi-qty">' + fmtNum(qty) + '</td></tr>';
  }).join('');
  return '<div class="print-sheet">' +
    '<div class="print-top">' +
      seqHtml +
      '<div class="print-qr">' + qrSvg(order.order_id, 5) + '<div class="print-code128">' + code128Svg(order.order_id) + '</div></div>' +
      '<div class="print-oid">' +
        '<div class="p-label">주 문 서 · FIXCON</div>' +
        '<div class="p-code">' + esc(order.order_id) + '</div>' +
        '<div class="p-time">주문 ' + esc(kstDateTimeFull(order.ordered_at)) + '</div>' +
      '</div>' +
    '</div>' +
    '<div class="print-info">' +
      '<div class="pi-row"><span class="pi-key">수령인</span><span class="pi-val pi-em">' + esc(order.receiver_name || '') + '</span></div>' +
      '<div class="pi-row"><span class="pi-key">배송방식</span><span class="pi-val">' + esc(carrierLabel(order.carrier_kind, order.carrier_name)) + '</span></div>' +
      '<div class="pi-row full"><span class="pi-key">주소</span><span class="pi-val">' + esc((order.receiver_zip ? '[' + order.receiver_zip + '] ' : '') + (order.receiver_address || '')) + '</span></div>' +
      '<div class="pi-row"><span class="pi-key">연락처</span><span class="pi-val pi-em pi-phone">' + esc(formatPhoneKR(order.receiver_phone || '')) + '</span></div>' +
      '<div class="pi-row"><span class="pi-key">품목 수</span><span class="pi-val">' + active.length + '종 / ' + fmtNum(active.reduce((a, it) => a + Math.max(0, (it.ordered_qty || 0) - (it.canceled_qty || 0)), 0)) + '개</span></div>' +
    '</div>' +
    '<div class="print-memo">배송메모: ' + esc(order.shipping_memo || '없음') + '</div>' +
    '<table class="print-items">' +
      '<colgroup><col class="pi-col-rest" /><col class="pi-col-photo" /><col class="pi-col-name" /><col class="pi-col-qty" /></colgroup>' +
      '<thead><tr><th class="pi-th-spacer"></th><th class="pi-th-photo">사진</th><th class="pi-th-name">품목 · 옵션</th><th class="pi-th-qty">수량</th></tr></thead>' +
      '<tbody>' + (rows || '<tr><td colspan="4">품목이 없습니다</td></tr>') + '</tbody>' +
    '</table>' +
  '</div>';
}
