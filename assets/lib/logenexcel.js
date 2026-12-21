/* 로젠택배 일괄등록 엑셀 (11열, 제목행 없음) — analo-wms 규칙 이식.

   A 수하인명 · B 빈칸 · C 수하인주소 · D 빈칸 · E 수하인핸드폰번호 ·
   F 택배수량(1) · G 택배운임(2800) · H 운임구분('010' 문자열) · I 품목명 · J 빈칸 · K 배송메세지

   픽스콘 규칙
   - 대상: status='OPEN' 이고 송장번호가 없는 박스(송장 대기).
   - 한 박스(shipment) 안의 서로 다른 주문(order_id)은 각각 별도 행으로 뽑는다(주문 1건 = 송장 1건).
   - 품목명은 품목 표시 이름(display_name 또는 상품명+옵션) 그대로, 수량 2 이상은 '품목명 × 2',
     한 주문에 품목 여러 개면 ' # ' 로 잇는다. 취소된 줄은 뺀다.
   - 이 파일은 DB 를 건드리지 않는다. 화면이 가진 데이터로 엑셀만 만든다. */

export const LOGEN_SHEET_NAME = '엑셀파일 첫행-제목없음';
export const LOGEN_FARE = 2800;
export const LOGEN_FARE_CODE = '010';
export const LOGEN_QTY_PER_ROW = 1;
export const LOGEN_ITEM_SEPARATOR = ' # ';
export const LOGEN_COLUMN_COUNT = 11;

const TRACKING_RE = /^[0-9]{8,14}$/;

export function normalizeTracking(value) {
  return String(value == null ? '' : value).replace(/[\s\-]/g, '');
}

export function formatLogenPhone(value) {
  const raw = String(value == null ? '' : value).replace(/\s+/g, '');
  if (!raw) return '';
  if (raw.indexOf('-') !== -1) return raw;
  const digits = raw.replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.length === 11 && digits.slice(0, 2) === '01') return digits.slice(0, 3) + '-' + digits.slice(3, 7) + '-' + digits.slice(7);
  if (digits.length === 12 && digits.slice(0, 4) === '0505') return digits.slice(0, 4) + '-' + digits.slice(4, 8) + '-' + digits.slice(8);
  if (digits.length === 11 && digits.slice(0, 3) === '050') return digits.slice(0, 3) + '-' + digits.slice(3, 7) + '-' + digits.slice(7);
  if (digits.length === 10 && digits.slice(0, 2) === '02') return digits.slice(0, 2) + '-' + digits.slice(2, 6) + '-' + digits.slice(6);
  return digits;
}

export function isLogenTarget(ship) {
  if (!ship) return false;
  if (String(ship.status || '') !== 'OPEN') return false;
  if (TRACKING_RE.test(normalizeTracking(ship.tracking_no))) return false;
  if (ship.tracking_issued_at) return false;
  return true;
}

export function logenTargets(shipments) {
  return (shipments || [])
    .filter(isLogenTarget)
    .sort((a, b) => {
      const ia = Number(a.shipment_id || 0);
      const ib = Number(b.shipment_id || 0);
      return ia - ib;
    });
}

export function itemDisplayName(item) {
  if (!item) return '';
  return String(item.display_name || item.product_name || item.sku || '').trim();
}

export function logenItemText(orderItems) {
  const totals = new Map();
  (orderItems || []).forEach((it) => {
    if (!it) return;
    if (it.item_status === 'CANCELED') return;
    const needed = Math.max(0, Number(it.ordered_qty || 0) - Number(it.canceled_qty || 0) - Number(it.shipped_qty || 0));
    if (needed <= 0) return;
    const name = itemDisplayName(it);
    if (!name) return;
    totals.set(name, (totals.get(name) || 0) + needed);
  });
  const parts = [];
  totals.forEach((qty, name) => parts.push(qty > 1 ? name + ' × ' + qty : name));
  return parts.join(LOGEN_ITEM_SEPARATOR);
}

/* shipments(OPEN·송장 대기) + orders + orderItems + items(표시 이름용) → 엑셀 행 목록 */
export function buildLogenRows(shipments, orders, orderItems, items) {
  const orderById = new Map();
  (orders || []).forEach((o) => { if (o && o.order_id) orderById.set(String(o.order_id), o); });
  const itemBySku = new Map();
  (items || []).forEach((i) => { if (i && i.sku) itemBySku.set(String(i.sku), i); });
  const rows = [];
  logenTargets(shipments).forEach((ship) => {
    const orderIds = (ship.order_ids || []).map(String);
    const list = orderIds.length ? orderIds : (orders || []).filter((o) => o.active_shipment_id === ship.shipment_id).map((o) => o.order_id);
    list.forEach((orderId) => {
      const order = orderById.get(orderId) || {};
      const myItems = (orderItems || [])
        .filter((it) => String(it.order_id) === orderId && it.item_status !== 'CANCELED')
        .map((it) => {
          const prod = itemBySku.get(String(it.sku));
          return { ...it, display_name: it._display_name || (prod ? (prod.display_name || prod.product_name) : (it.product_name || it.sku)) };
        });
      const itemText = logenItemText(myItems);
      if (!itemText) return;
      const recipient = String(ship.recipient_name || order.receiver_name || '').trim();
      const address = String(ship.recipient_address || order.receiver_address || '').trim();
      const rawPhone = ship.recipient_phone || order.receiver_phone || '';
      const phone = formatLogenPhone(rawPhone);
      const memo = String(ship.shipping_memo || order.shipping_memo || '').trim();
      rows.push({
        shipment_id: ship.shipment_id,
        order_id: orderId,
        recipient,
        recipient_address: address,
        recipient_phone: phone,
        shipping_memo: memo,
        item_text: itemText,
        missing_address: !address,
        missing_phone: !phone,
        missing_item: !itemText
      });
    });
  });
  return rows;
}

export function buildLogenAoa(rows) {
  return (rows || []).map((r) => [
    r.recipient || '',
    null,
    r.recipient_address || '',
    null,
    r.recipient_phone || '',
    LOGEN_QTY_PER_ROW,
    LOGEN_FARE,
    String(LOGEN_FARE_CODE),
    r.item_text || '',
    null,
    r.shipping_memo || ''
  ]);
}

export function buildLogenWorkbook(XLSXlib, rows) {
  const aoa = buildLogenAoa(rows);
  const ws = XLSXlib.utils.aoa_to_sheet(aoa);
  ws['!ref'] = XLSXlib.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: Math.max(0, aoa.length - 1), c: LOGEN_COLUMN_COUNT - 1 }
  });
  ws['!cols'] = [
    { wch: 12 }, { wch: 4 }, { wch: 44 }, { wch: 14 }, { wch: 16 },
    { wch: 8 }, { wch: 8 }, { wch: 8 }, { wch: 40 }, { wch: 4 }, { wch: 30 }
  ];
  const wb = XLSXlib.utils.book_new();
  XLSXlib.utils.book_append_sheet(wb, ws, LOGEN_SHEET_NAME);
  return wb;
}

export function logenFileName(now) {
  const d = now ? new Date(now) : new Date();
  const p = (n) => String(n).padStart(2, '0');
  const key = isNaN(d.getTime()) ? '' : d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  return '로젠_일괄등록_' + (key || 'today') + '.xlsx';
}

/* 붙여넣은 송장번호 목록 정리: 줄 단위(탭/쉼표 구분도 허용) → [{line, raw, tracking, error}] */
export function parseTrackingPaste(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  const out = [];
  const seen = new Map();
  lines.forEach((rawLine, idx) => {
    const cells = rawLine.split(/[\t,;]+/).map((s) => s.trim()).filter(Boolean);
    cells.forEach((cell) => {
      const tracking = normalizeTracking(cell);
      if (!tracking) return;
      let error = '';
      if (!TRACKING_RE.test(tracking)) error = '숫자 8~14자리 아님';
      else if (seen.has(tracking)) error = '목록에 중복(첫 줄 ' + seen.get(tracking) + ')';
      if (!error) seen.set(tracking, out.length + 1);
      out.push({ line: out.length + 1, raw: cell, tracking, error });
    });
  });
  return out;
}

/* 붙여넣기 목록 ↔ 대상 박스(순번순) 매칭 미리보기. 개수가 다르면 반영하지 않는다. */
export function matchTrackingPaste(boxes, parsed) {
  const list = (boxes || []).map((s) => ({ shipment_id: s.shipment_id, label: s.box_label || s.recipient_name || '', tracking_no: s.tracking_no || '' }));
  const errors = [];
  if (parsed.length !== list.length) {
    errors.push('송장번호 ' + parsed.length + '개 ↔ 대상 박스 ' + list.length + '개 — 개수가 맞지 않습니다');
  }
  parsed.forEach((p) => { if (p.error) errors.push(p.line + '번째: ' + p.error + ' (' + p.raw + ')'); });
  const matches = list.map((b, i) => ({
    shipment_id: b.shipment_id,
    label: b.label,
    tracking_no: parsed[i] ? parsed[i].tracking : '',
    valid: !!(parsed[i] && !parsed[i].error)
  }));
  return { ok: errors.length === 0, errors, matches };
}
