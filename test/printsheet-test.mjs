import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPrintSheetHtml } from '../assets/lib/printsheet.js';

// app.js 도우미와 같은 모양의 스텁
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtNum = (n) => Number(n || 0).toLocaleString('ko-KR');
const kstDateTimeFull = (iso) => String(iso || '').slice(0, 16).replace('T', ' ');
const carrierLabel = () => '로젠택배';
const itemImage = () => '';
const itemName = (sku) => (sku === 'FCV-001691' ? '(일)13Mini 배터리-KC인증' : '');
const itemOption = () => '';
const qrSvg = () => '<svg class="stub-qr"></svg>';
const code128Svg = () => '<svg class="stub-code128"></svg>';
const H = { esc, fmtNum, kstDateTimeFull, carrierLabel, itemImage, itemName, itemOption, qrSvg, code128Svg };

const order = {
  order_id: '20261223-0000102',
  ordered_at: '2026-12-23T12:49:00+09:00',
  receiver_name: '이케이브',
  receiver_phone: '01083740109',
  receiver_zip: '10590',
  receiver_address: '경기 고양시 덕양구 삼송로 170 3층',
  carrier_kind: 'ROGEN',
  carrier_name: '로젠택배',
  shipping_memo: '없음'
};
const items = [
  { sku: 'FCV-001691', product_name: 'x', option_name: '', ordered_qty: 1, canceled_qty: 0, item_status: 'PICKED', cafe24_variant_code: 'P0000KK000A' },
  { sku: 'FCV-001661', product_name: '(일)11 배터리-KC인증', option_name: '', ordered_qty: 3, canceled_qty: 1, item_status: 'PICKED', cafe24_variant_code: 'P0000JJ000A' },
  { sku: 'FCV-000000', product_name: '취소된 품목', ordered_qty: 2, canceled_qty: 2, item_status: 'CANCELED' }
];

const html = buildPrintSheetHtml(order, items, H);

// ① 연락처 하이픈 포맷
assert.match(html, /010-8374-0109/);
assert.ok(!html.includes('01083740109'), '하이픈 없는 원문 번호가 남지 않는다');
assert.match(html, /pi-key">연락처<\/span><span class="pi-val pi-em pi-phone">010-8374-0109</);

// ② NO(번호 1, 2, 3) 열 삭제 — 헤더·본문 모두
assert.ok(!/>\s*NO\s*</.test(html), 'NO 헤더가 없다');
assert.equal((html.match(/<th\b/g) || []).length, 4, '헤더 칸: 빈 여백·사진·품목·옵션·수량');
assert.equal((html.match(/<th\b[^>]*>사진<\/th>/g) || []).length, 1);
assert.equal((html.match(/<th\b[^>]*>수량<\/th>/g) || []).length, 1);
assert.ok(!/<td>\d+<\/td>/.test(html), '번호 숫자 칸이 없다');
assert.equal((html.match(/<tbody>[\s\S]*?<\/tbody>/)[0].match(/<tr>/g) || []).length, 2, '취소·전량취소 품목 제외하고 2줄');

// ③ v2.9.5: 빈 여백(1번째, 95mm) | 사진(2번째, 18mm) | 품목·옵션(3번째, 62mm) | 수량(4번째, 15mm, 오른쪽 끝)
const firstRow = html.match(/<tbody><tr>([\s\S]*?)<\/tr>/)[1];
const tds = firstRow.match(/<td\b[^>]*>[\s\S]*?<\/td>/g);
assert.equal(tds.length, 4);
assert.equal(tds[0], '<td class="pi-spacer"></td>');
assert.match(tds[1], /^<td class="pi-photo">/);
assert.match(tds[2], /^<td class="pi-name">/);
assert.equal(tds[3], '<td class="pi-qty">1</td>');
assert.ok(firstRow.indexOf('class="pi-spacer"') < firstRow.indexOf('class="pi-photo"'), '빈 여백 뒤에 사진');
assert.ok(firstRow.indexOf('class="pi-photo"') < firstRow.indexOf('class="pi-name"'), '사진 바로 오른쪽에 품목·옵션');
assert.ok(firstRow.indexOf('class="pi-name"') < firstRow.indexOf('class="pi-qty"'), '품목·옵션 바로 오른쪽에 수량');
assert.match(html, /<th class="pi-th-spacer"><\/th><th class="pi-th-photo">사진<\/th><th class="pi-th-name">품목 · 옵션<\/th><th class="pi-th-qty">수량<\/th>/);
assert.match(html, /<col class="pi-col-rest" \/><col class="pi-col-photo" \/><col class="pi-col-name" \/><col class="pi-col-qty" \/>/);
const secondRow = html.match(/<tbody>([\s\S]*?)<\/tbody>/)[1].match(/<tr>([\s\S]*?)<\/tr>/g)[1];
assert.match(secondRow, /<td class="pi-qty">2<\/td>/, '주문수량-취소수량 = 2');

// ④ 수령인·연락처 큰 글씨 클래스(pi-em), 주소 등 다른 행은 그대로
assert.match(html, /pi-key">수령인<\/span><span class="pi-val pi-em">이케이브</);
assert.ok(!html.includes('<b>이케이브</b>'));
assert.match(html, /pi-key">주소<\/span><span class="pi-val">\[10590\]/);
assert.match(html, /pi-key">배송방식<\/span><span class="pi-val">로젠택배/);
assert.match(html, /품목 수<\/span><span class="pi-val">2종 \/ 3개/);

// ④-b v2.9.10: 연락처와 배송방식 위치 맞바꿈 — 1행 수령인 | 배송방식 · 2행(전폭) 주소 · 3행 연락처 | 품목 수
const infoHtml = html.match(/<div class="print-info">([\s\S]*?)<\/div>\s*<div class="print-memo">/)[1];
const piKeys = Array.from(infoHtml.matchAll(/<span class="pi-key">([^<]+)<\/span>/g)).map((m) => m[1]);
assert.deepEqual(piKeys, ['수령인', '배송방식', '주소', '연락처', '품목 수'], '정보 표 행 순서: 수령인 < 배송방식 < 주소 < 연락처 < 품목 수');
assert.ok(piKeys.indexOf('배송방식') < piKeys.indexOf('주소'), '배송방식이 주소 위(1행 오른쪽)');
assert.ok(piKeys.indexOf('주소') < piKeys.indexOf('연락처'), '연락처가 주소 아래(3행 왼쪽)');
const piRows = Array.from(infoHtml.matchAll(/<div class="pi-row([^"]*)">/g)).map((m) => m[0]);
assert.equal(piRows.length, 5);
assert.equal(piRows[0], '<div class="pi-row">');
assert.equal(piRows[1], '<div class="pi-row">');
assert.equal(piRows[2], '<div class="pi-row full">');
assert.equal(piRows[3], '<div class="pi-row">');
assert.equal(piRows[4], '<div class="pi-row">');
// 연락처 행은 pi-em·pi-phone 클래스와 하이픈 포맷 그대로 유지
assert.match(infoHtml, /<div class="pi-row"><span class="pi-key">연락처<\/span><span class="pi-val pi-em pi-phone">010-8374-0109<\/span><\/div>/);
// 배송방식 행은 주소 바로 위, pi-em 아님
assert.match(infoHtml, /<div class="pi-row"><span class="pi-key">배송방식<\/span><span class="pi-val">로젠택배<\/span><\/div><div class="pi-row full"><span class="pi-key">주소<\/span>/);

// 기존 유지 항목(QR·Code128·배송메모·주문번호)
assert.match(html, /stub-qr/);
assert.match(html, /stub-code128/);
assert.match(html, /배송메모: 없음/);
assert.match(html, /20261223-0000102/);
assert.ok(!html.includes('print-foot'));

// 빈 품목: colspan 이 실제 칸 수(4)와 일치
const emptyHtml = buildPrintSheetHtml(order, [{ sku: 'X', ordered_qty: 1, canceled_qty: 1, item_status: 'CANCELED' }], H);
assert.match(emptyHtml, /<tbody><tr><td colspan="4">품목이 없습니다<\/td><\/tr><\/tbody>/);

// XSS 이스케이프 유지
const xss = buildPrintSheetHtml({ ...order, receiver_name: '<img src=x onerror=1>' }, items, H);
assert.ok(xss.includes('&lt;img src=x onerror=1&gt;'));
assert.ok(!xss.includes('<img src=x'));

// ⑤ v2.9.5: CSS 기준 — 빈 여백 95mm(→ 왼쪽 절반 0~95mm 통째) | 사진 18mm(왼쪽 정렬) | 품목·옵션 62mm(왼쪽 정렬) | 수량 15mm(오른쪽 정렬) = 190mm
const css = readFileSync(new URL('../assets/styles.css', import.meta.url), 'utf8');
assert.match(css, /\.print-items col\.pi-col-rest \{ width: 95mm; \}/, '빈 여백 95mm = 왼쪽 절반');
assert.match(css, /\.print-items col\.pi-col-photo \{ width: 18mm; \}/);
assert.match(css, /\.print-items col\.pi-col-name \{ width: 62mm; \}/);
assert.match(css, /\.print-items col\.pi-col-qty \{ width: 15mm; \}/);
assert.match(css, /\.print-items th\.pi-th-photo \{ text-align: left; \}/, '사진 헤더 왼쪽 정렬');
assert.match(css, /\.print-items td\.pi-photo \{ text-align: left; \}/, '사진 본문 왼쪽 정렬');
assert.match(css, /\.print-items \.pi-thumb \{ width: 14mm; height: 14mm;/, '썸네일 14mm');
assert.match(css, /\.print-items \.pi-thumb-empty \{ width: 14mm; height: 14mm;/, '빈 썸네일 14mm');
assert.match(css, /\.print-items th\.pi-th-name \{ text-align: left; \}/, '품목·옵션 헤더 왼쪽 정렬');
assert.match(css, /\.print-items th\.pi-th-qty \{ text-align: right; \}/, '수량 헤더 오른쪽 정렬');
assert.match(css, /\.print-items \.pi-name \{ text-align: left; word-break: keep-all; overflow-wrap: anywhere; \}/, '품목·옵션 본문 왼쪽 정렬·줄바꿈');
assert.match(css, /\.print-items \.pi-qty \{[^}]*text-align: right;[^}]*\}/, '수량 본문 오른쪽 정렬');
assert.match(css, /\.print-items \.pi-name \.pi-opt \{ text-align: left; \}/, '옵션·SKU 줄 왼쪽 정렬');
assert.equal(95 + 18 + 62 + 15, 190, '칸 폭 합 = A4 인쇄 폭 190mm');

// ⑥ v2.9.4: 상단 헤더(.print-top) 컴팩트 — 기존 62.5mm → 약 33.5mm
assert.match(css, /\.print-top \{[^}]*gap: 5mm;[^}]*padding-bottom: 2\.5mm;[^}]*\}/);
assert.match(css, /\.print-qr svg \{ width: 22mm; height: 22mm;/);
assert.match(css, /\.print-code128 svg \{ width: 100%; height: 8mm;/);
assert.match(css, /\.print-oid \.p-code \{[^}]*font-size: 16pt;/);
assert.match(css, /\.print-oid \.p-label \{ font-size: 8pt;/);
assert.match(css, /\.print-oid \.p-time \{[^}]*font-size: 9pt;/);

// ⑦ v2.10.5: 주문서 오른쪽 위 초대형 출고 번호 — 숫자 + '추가주문' 검정 반전 배지, 번호 없는 옛 주문은 영역 없음
const htmlSeq1 = buildPrintSheetHtml({ ...order, seq_no: 1, seq_is_addon: false, seq_addon_idx: 1, seq_cycle_id: 1 }, items, H);
assert.match(htmlSeq1, /<div class="print-seq" data-print-seq="1"><div class="p-seq-no">1<\/div><\/div>/, '1번: 숫자 블록만');
assert.ok(!htmlSeq1.includes('p-seq-tag'), '원 주문은 추가주문 태그 없음');
assert.ok(htmlSeq1.indexOf('class="print-seq"') < htmlSeq1.indexOf('class="print-oid"'), 'v2.10.6: .print-seq 는 .print-oid 앞(왼쪽)');
assert.ok(htmlSeq1.indexOf('class="print-seq"') < htmlSeq1.indexOf('class="print-info"'), '.print-seq 는 .print-top 안(.print-info 앞)');
assert.equal((htmlSeq1.match(/class="print-top"/g) || []).length, 1);
// v2.10.6: .print-top 안 블록 순서 [번호 .print-seq] → [QR·Code128 .print-qr] → [주문서 .print-oid]
const topHtml = htmlSeq1.match(/<div class="print-top">([\s\S]*?)<div class="print-info">/)[1];
assert.ok(topHtml.indexOf('print-seq') < topHtml.indexOf('print-qr') && topHtml.indexOf('print-qr') < topHtml.indexOf('print-oid'), '.print-top 순서: 번호 → QR → 주문서');
assert.ok(topHtml.indexOf('class="print-seq"') < topHtml.indexOf('<div class="print-qr">'), '번호 블록이 맨 먼저(왼쪽)');
// seq_no 없는 옛 주문은 [QR] → [주문서] 순
const topNoSeq = html.match(/<div class="print-top">([\s\S]*?)<div class="print-info">/)[1];
assert.ok(topNoSeq.indexOf('print-qr') < topNoSeq.indexOf('print-oid') && !topNoSeq.includes('print-seq'), '옛 주문(seq_no null): QR → 주문서');

const htmlAddon = buildPrintSheetHtml({ ...order, seq_no: 1, seq_is_addon: true, seq_addon_idx: 2, seq_cycle_id: 1 }, items, H);
assert.match(htmlAddon, /<div class="print-seq" data-print-seq="1"><div class="p-seq-no">1<\/div><div class="p-seq-tag">추가주문<\/div><\/div>/, '추가주문: 1 + 추가주문');

const htmlAddon3 = buildPrintSheetHtml({ ...order, seq_no: 125, seq_is_addon: true, seq_addon_idx: 3 }, items, H);
assert.match(htmlAddon3, /<div class="print-seq" data-print-seq="125"><div class="p-seq-no">125<\/div><div class="p-seq-tag">추가주문 3차<\/div><\/div>/, '125 추가주문 3차');

const htmlSeq12 = buildPrintSheetHtml({ ...order, seq_no: 12, seq_is_addon: false }, items, H);
assert.match(htmlSeq12, /<div class="p-seq-no">12<\/div>/);

// 번호 없는 옛 주문(seq_no null · 미지정) → .print-seq 영역을 렌더하지 않는다
assert.ok(!html.includes('print-seq'), '번호 없는 주문은 print-seq 없음');
assert.ok(!html.includes('p-seq-no'));
assert.ok(!buildPrintSheetHtml({ ...order, seq_no: null }, items, H).includes('print-seq'));

// CSS: 초대형 번호(52~56pt · 900 · line-height .92 · tabular-nums · 2.5px 검정 테두리 · radius 3mm · min-width 28mm · padding 1.5mm 3mm)
assert.match(css, /\.print-seq \.p-seq-no \{[^}]*font-size: 54pt;[^}]*font-weight: 900;[^}]*line-height: 0\.92;[^}]*font-variant-numeric: tabular-nums;[^}]*border: 2\.5px solid #000;[^}]*border-radius: 3mm;[^}]*min-width: 28mm;[^}]*padding: 1\.5mm 3mm;/, 'p-seq-no 초대형 스타일');
assert.match(css, /\.print-seq \.p-seq-no \{[^}]*white-space: nowrap;/, '2·3자리 번호 줄바꿈 없음');
assert.match(css, /\.print-seq \{[^}]*flex: 0 0 auto;[^}]*margin-left: 0;/, 'v2.10.6: 번호 왼쪽 고정(margin-left: 0)');
assert.ok(!/\.print-seq \{[^}]*margin-left: auto;/.test(css), 'v2.10.6: .print-seq 에 margin-left: auto 없음');
assert.match(css, /\.print-seq \.p-seq-tag \{[^}]*background: #000;[^}]*color: #fff;[^}]*font-weight: 900;[^}]*font-size: 10pt;[^}]*padding: 1mm 2\.5mm;/, '추가주문 검정 반전 배지');
const seqPt = Number((css.match(/\.print-seq \.p-seq-no \{[^}]*font-size: (\d+)pt;/) || [])[1] || 0);
assert.ok(seqPt >= 52 && seqPt <= 56, 'p-seq-no 글자 크기 52~56pt (' + seqPt + 'pt)');

console.log('printsheet-test passed');
