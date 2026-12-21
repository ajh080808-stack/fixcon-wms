import assert from 'node:assert/strict';
import {
  buildLogenRows, buildLogenAoa, formatLogenPhone, isLogenTarget, logenTargets, logenFileName,
  parseTrackingPaste, matchTrackingPaste, LOGEN_COLUMN_COUNT, LOGEN_SHEET_NAME, LOGEN_FARE, LOGEN_FARE_CODE
} from '../assets/lib/logenexcel.js';
import { buildLogenWorkbook } from '../assets/lib/logenexcel.js';

const shipments = [
  { shipment_id: 2, status: 'OPEN', tracking_no: null, recipient_name: '김철수', recipient_address: '서울시 강남구 1', recipient_phone: '01011112222', shipping_memo: '문앞', order_ids: ['O-1', 'O-2'] },
  { shipment_id: 1, status: 'OPEN', tracking_no: null, recipient_name: '이영희', recipient_address: '부산시 해운대 2', recipient_phone: '010-3333-4444', shipping_memo: '', order_ids: ['O-3'] },
  { shipment_id: 3, status: 'OPEN', tracking_no: '458411112222', recipient_name: '송장있음', recipient_address: 'x', recipient_phone: '01000000000', shipping_memo: '', order_ids: ['O-4'] },
  { shipment_id: 4, status: 'PACKED', tracking_no: null, recipient_name: '패킹됨', recipient_address: 'x', recipient_phone: '01000000000', shipping_memo: '', order_ids: ['O-5'] },
  { shipment_id: 5, status: 'VOIDED', tracking_no: null, recipient_name: '빈박스', recipient_address: 'x', recipient_phone: '01000000000', shipping_memo: '', order_ids: [] }
];
const orders = [
  { order_id: 'O-1', receiver_name: '김철수', receiver_address: '서울시 강남구 1', receiver_phone: '01011112222', shipping_memo: '문앞' },
  { order_id: 'O-2', receiver_name: '김철수', receiver_address: '서울시 강남구 1', receiver_phone: '01011112222', shipping_memo: '문앞' },
  { order_id: 'O-3', receiver_name: '이영희', receiver_address: '부산시 해운대 2', receiver_phone: '010-3333-4444', shipping_memo: '' },
  { order_id: 'O-4', receiver_name: '송장있음' },
  { order_id: 'O-5', receiver_name: '패킹됨' }
];
const orderItems = [
  { order_item_id: 'i1', order_id: 'O-1', sku: 'A', ordered_qty: 2, canceled_qty: 0, shipped_qty: 0, item_status: 'BOXED', product_name: '액정' },
  { order_item_id: 'i2', order_id: 'O-1', sku: 'B', ordered_qty: 1, canceled_qty: 0, shipped_qty: 0, item_status: 'BOXED', product_name: '배터리' },
  { order_item_id: 'i3', order_id: 'O-2', sku: 'A', ordered_qty: 1, canceled_qty: 0, shipped_qty: 0, item_status: 'BOXED', product_name: '액정' },
  { order_item_id: 'i4', order_id: 'O-2', sku: 'C', ordered_qty: 1, canceled_qty: 1, shipped_qty: 0, item_status: 'CANCELED', product_name: '취소품' },
  { order_item_id: 'i5', order_id: 'O-3', sku: 'B', ordered_qty: 1, canceled_qty: 0, shipped_qty: 0, item_status: 'BOXED', product_name: '배터리' },
  { order_item_id: 'i6', order_id: 'O-5', sku: 'B', ordered_qty: 1, canceled_qty: 0, shipped_qty: 0, item_status: 'BOXED', product_name: '배터리' }
];
const items = [
  { sku: 'A', display_name: '아이폰 15 액정', product_name: '액정' },
  { sku: 'B', display_name: '아이폰 15 배터리', product_name: '배터리' }
];

// 대상 판정: OPEN 이면서 송장 없음
assert.equal(isLogenTarget(shipments[0]), true);
assert.equal(isLogenTarget(shipments[2]), false);
assert.equal(isLogenTarget(shipments[3]), false);
assert.deepEqual(logenTargets(shipments).map((s) => s.shipment_id), [1, 2]);
assert.equal(formatLogenPhone('01012345678'), '010-1234-5678');
assert.equal(formatLogenPhone('010-1234-5678'), '010-1234-5678');
assert.equal(formatLogenPhone('050512345678'), '0505-1234-5678');
assert.equal(formatLogenPhone(''), '');

const rows = buildLogenRows(shipments, orders, orderItems, items);
// 박스 2(주문 2건) → 행 2개, 박스 1(주문 1건) → 행 1개 (shipment_id 오름차순)
assert.equal(rows.length, 3);
assert.deepEqual(rows.map((r) => r.order_id), ['O-3', 'O-1', 'O-2']);
const r1 = rows[1];
assert.equal(r1.shipment_id, 2);
assert.equal(r1.recipient, '김철수');
assert.equal(r1.recipient_phone, '010-1111-2222');
assert.equal(r1.item_text, '아이폰 15 액정 × 2 # 아이폰 15 배터리');
const r2 = rows[2];
assert.equal(r2.item_text, '아이폰 15 액정'); // 취소된 C 는 빠진다
const r3 = rows[0];
assert.equal(r3.recipient_phone, '010-3333-4444');

const aoa = buildLogenAoa(rows);
assert.equal(aoa.length, 3);
aoa.forEach((row) => assert.equal(row.length, LOGEN_COLUMN_COUNT));
// A 수하인명, B null, C 주소, D null, E 전화, F 1, G 2800, H '010' 문자열, I 품목명, J null, K 메모
assert.equal(aoa[1][0], '김철수');
assert.equal(aoa[1][1], null);
assert.equal(aoa[1][2], '서울시 강남구 1');
assert.equal(aoa[1][3], null);
assert.equal(aoa[1][4], '010-1111-2222');
assert.equal(aoa[1][5], 1);
assert.equal(aoa[1][6], LOGEN_FARE);
assert.equal(aoa[1][7], LOGEN_FARE_CODE);
assert.equal(typeof aoa[1][7], 'string');
assert.equal(aoa[1][8], '아이폰 15 액정 × 2 # 아이폰 15 배터리');
assert.equal(aoa[1][9], null);
assert.equal(aoa[1][10], '문앞');
assert.equal(LOGEN_SHEET_NAME, '엑셀파일 첫행-제목없음');
assert.match(logenFileName(new Date('2026-12-21T01:00:00+09:00')), /^로젠_일괄등록_2026-12-21\.xlsx$/);

// 최소 XLSX 스텁으로 워크북 생성 경로 확인
const stub = {
  utils: {
    aoa_to_sheet: (a) => ({ a }),
    encode_range: (r) => `A1:K${r.e.r + 1}`,
    book_new: () => ({ sheets: [] }),
    book_append_sheet: (wb, ws, name) => { wb.sheets.push({ ws, name }); }
  }
};
const wb = buildLogenWorkbook(stub, rows);
assert.equal(wb.sheets[0].name, LOGEN_SHEET_NAME);
assert.equal(wb.sheets[0].ws['!ref'], 'A1:K3');

// 송장번호 붙여넣기 파싱·매칭
const parsed = parseTrackingPaste('458411112222\n4584-2222-3333\n');
assert.equal(parsed.length, 2);
assert.equal(parsed[0].tracking, '458411112222');
assert.equal(parsed[1].tracking, '458422223333');
assert.equal(parsed[0].error, '');

const targets = logenTargets(shipments);
const mm = matchTrackingPaste(targets, parsed);
assert.equal(mm.ok, true);
assert.equal(mm.matches.length, 2);
assert.equal(mm.matches[0].shipment_id, 1);
assert.equal(mm.matches[0].tracking_no, '458411112222');
assert.equal(mm.matches[1].shipment_id, 2);

const bad = parseTrackingPaste('458411112222\n458411112222\nabc\n');
assert.equal(bad[0].error, '');
assert.match(bad[1].error, /중복/);
assert.match(bad[2].error, /8~14/);
const mm2 = matchTrackingPaste(targets, bad);
assert.equal(mm2.ok, false);
assert.ok(mm2.errors.length >= 2);
const mm3 = matchTrackingPaste(targets, parseTrackingPaste('458411112222'));
assert.equal(mm3.ok, false);
assert.ok(mm3.errors[0].includes('개수가 맞지 않습니다'));
console.log('logenexcel-test OK');
