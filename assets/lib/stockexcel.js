/* 픽스콘 재고 엑셀 내보내기 (.xlsx) — 화면 재고 필터 결과를 그대로 시트로 만든다.

   시트 컬럼(17열) — v2.11.5: 맨 앞에 카페24 재고(cafe24_qty, 카페24 본점 현재 재고 · 미연동이면 빈칸) 추가:
   카페24 재고 · 대분류 · 중분류 · 소분류 · 세분류 · SKU · 카페24 상품명 · 옵션 · 전환상태 ·
   가용수량 · 예약수량 · 박스작업중 · 미부착 · 창고시리얼 · 총실물 · 폐기 · 마지막 카페24동기화
   - 이 파일은 DB 를 건드리지 않는다. 화면이 가진 v_fc_item_stock 행으로 엑셀만 만든다.
   - 분류 이름은 fc_categories 트리(categories.js)에서 category_no 로 찾고,
     없으면 category_path('A > B > C')를 대분류·중분류·소분류·세분류 칸으로 나눠 쓴다. */

import { categoryNames } from './categories.js';

export const STOCK_EXCEL_COLUMNS = [
  '카페24 재고',
  '대분류', '중분류', '소분류', '세분류', 'SKU', '카페24 상품명', '옵션', '전환상태',
  '가용수량', '예약수량', '박스작업중', '미부착', '창고시리얼', '총실물', '폐기', '마지막 카페24동기화'
];

export const STOCK_EXCEL_SHEET = '재고';

export const STOCK_MIGRATION_KO = { UNLABELED: '미착수', AUDITED: '실사완료', LABELING: '부착중', CONVERTED: '전환완료' };

function int(v) {
  const n = Number(v);
  return isFinite(n) ? Math.round(n) : 0;
}

/* rows: v_fc_item_stock 행 배열 (화면 필터 결과). index: buildCategoryIndex(fc_categories).
   opts.formatTime(iso) → 'YYYY-MM-DD HH:mm' 문자열. */
export function buildStockExcelAoa(rows, index, opts) {
  const o = opts || {};
  const aoa = [STOCK_EXCEL_COLUMNS.slice()];
  (rows || []).slice().sort((a, b) => String(a.sku || '').localeCompare(String(b.sku || ''))).forEach((r) => {
    const [c1, c2, c3, c4] = categoryNames(index, r.category_no, r.category_path);
    const when = r.updated_at && typeof o.formatTime === 'function' ? o.formatTime(r.updated_at) : (r.updated_at || '');
    // v2.11.5: 카페24 재고(미연동 null 은 빈칸 — 0 과 구분)
    const cafe24Qty = r.cafe24_qty == null ? '' : int(r.cafe24_qty);
    aoa.push([
      cafe24Qty,
      c1, c2, c3, c4,
      String(r.sku || ''),
      String(r.product_name || ''),
      String(r.option_name || ''),
      STOCK_MIGRATION_KO[r.migration_status] || String(r.migration_status || ''),
      int(r.available_qty),
      int(r.reserved_qty),
      int(r.boxed_qty),
      int(r.unlabeled_qty),
      int(r.in_stock_qty),
      int(r.physical_qty),
      int(r.discarded_qty),
      when
    ]);
  });
  return aoa;
}

export function stockExcelFileName(ymd) {
  return '픽스콘_재고_' + (ymd || 'today') + '.xlsx';
}

/* XLSX(SheetJS)로 워크북 만들기. 시트 맨 위 헤더 고정(자동 필터) + 열 너비. */
export function buildStockExcelWorkbook(XLSXlib, rows, index, opts) {
  const aoa = buildStockExcelAoa(rows, index, opts);
  const ws = XLSXlib.utils.aoa_to_sheet(aoa);
  ws['!ref'] = XLSXlib.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: Math.max(0, aoa.length - 1), c: STOCK_EXCEL_COLUMNS.length - 1 }
  });
  ws['!cols'] = [
    { wch: 11 },
    { wch: 12 }, { wch: 16 }, { wch: 18 }, { wch: 22 },
    { wch: 14 }, { wch: 34 }, { wch: 22 }, { wch: 10 },
    { wch: 9 }, { wch: 9 }, { wch: 9 }, { wch: 9 },
    { wch: 9 }, { wch: 9 }, { wch: 8 }, { wch: 18 }
  ];
  ws['!autofilter'] = { ref: XLSXlib.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(0, aoa.length - 1), c: STOCK_EXCEL_COLUMNS.length - 1 } }) };
  const wb = XLSXlib.utils.book_new();
  XLSXlib.utils.book_append_sheet(wb, ws, STOCK_EXCEL_SHEET);
  return wb;
}
