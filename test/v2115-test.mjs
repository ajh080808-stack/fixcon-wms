// v2.11.5 정적 검증 — 재고 화면 단순화(품목·재고(카페24)·바코드 전환 3칸 + 요약 4개) + [바코드 상세 보기] 토글 + [신상품·재고 가져오기]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const app = read('../assets/app.js');
const css = read('../assets/styles.css');
const html = read('../index.html');
const cfg = read('../assets/config.js');
const excel = read('../assets/lib/stockexcel.js');

assert.ok(cfg.includes("version: '2.11.6'"), 'config version 2.11.5');
assert.ok(html.includes('assets/app.js?v=20261231a') && html.includes('assets/styles.css?v=20261231a')
  && html.includes('assets/themes.css?v=20261231a'), 'cache busting 20261231a');

// ① [바코드 상세 보기] 토글 — 기본 꺼짐(localStorage fc_wms_stock_detail_v1)
assert.ok(html.includes('id="stockDetailToggle"') && html.includes('바코드 상세 보기'), 'index.html 상세 보기 토글');
assert.ok(app.includes("const STOCK_DETAIL_KEY = 'fc_wms_stock_detail_v1';"), 'localStorage 키');
assert.ok(app.includes("localStorage.getItem(STOCK_DETAIL_KEY) === '1'"), '기본 false (1 일 때만 상세)');
assert.ok(app.includes("$('#stockDetailToggle').addEventListener('change'"), '토글 이벤트 바인딩');
assert.ok(app.includes('initStockDetailToggle();'), 'init 에서 저장값 복원');
assert.ok(app.includes('stockDetail: false'), 'state 기본값');

// ② 기본(단순) 모드 — 요약 4개 · 표 3칸 · 카페24 재고 크게
assert.ok(app.includes('총 재고 (카페24 기준)') && app.includes('<span>품목</span>') && app.includes('<span>품절</span>')
  && app.includes('<span>마지막 확인</span>'), '단순 요약 4개 라벨');
assert.ok(app.includes('<th>품목</th><th class="stk-qty-col">재고 (카페24)</th><th class="stk-conv-col">바코드 전환</th>'), '단순 표 3칸 헤더');
assert.ok(app.includes("tbl.classList.add('stock-simple')") && app.includes("tbl.classList.remove('stock-simple')"), '단순/상세 클래스 전환');
assert.ok(app.includes('class="stk-qty is-null"') && app.includes('미연동'), 'null → 미연동');
assert.ok(app.includes('class="stk-qty is-zero"') && app.includes('품절'), '0 → 품절 강조');
assert.ok(app.includes('stockCafe24QtyHtml(s)'), '재고 숫자 렌더러');
assert.ok(app.includes('s.cafe24_qty_synced_at && (!a.syncedAt || s.cafe24_qty_synced_at > a.syncedAt)'), '마지막 동기화 = 최신 synced_at');
assert.ok(app.includes('stats.classList.add(\'is-simple\')') && app.includes('stats.classList.remove(\'is-simple\')'), '요약 단순 클래스');

// ③ 상세 모드 — 종전 10칸 표·8개 숫자 그대로 유지
assert.ok(app.includes('<th>품목</th><th>가용</th><th>예약</th><th>박스</th><th>총 실물</th><th>창고</th><th>미부착</th><th>폐기</th><th>전환</th><th>카페24 push</th>'), '상세 10칸 헤더 유지');
assert.ok(app.includes("cell('총 실물', sum.physical) + cell('가용', sum.available) + cell('예약', sum.reserved)"), '상세 8개 숫자 유지');
assert.ok(app.includes("cell('박스 작업중', sum.boxed) + cell('창고재고', sum.inStock) + cell('미부착', sum.unlabeled) + cell('폐기', sum.discarded)"), '상세 8개 숫자 유지 2');

// ④ 품목 상세 모달 — 맨 위 카페24 재고 크게 + 접힌 <details> 안에 내부 버킷·시리얼 유지
assert.ok(app.includes("'<div class=\"sd-cafe24\">'") && app.includes("'<div class=\"sd-cafe24-label\">카페24 재고</div>'"), '모달 카페24 재고 블럭');
assert.ok(app.includes('마지막 변경 ') && app.includes('kstDateTimeFull(s.cafe24_qty_synced_at)'), '모달 마지막 변경 시각');
assert.ok(app.includes("'<details class=\"sd-inner\"><summary>바코드 내부 상세 보기</summary>'"), '접힌 details');
assert.ok(app.includes('가용 = 미부착 + 창고 − 예약') && app.includes('박스 작업중 / 총 실물 / 폐기') && app.includes('카페24 push'), '내부 버킷 유지');
assert.ok(app.includes('시리얼 최근 300개') && app.includes('sdAdjust') && app.includes('sdAudit'), '시리얼 목록·실사 버튼 유지');

// ⑤ [신상품·재고 가져오기] 버튼·토스트
assert.ok(html.includes('>신상품·재고 가져오기</button>'), '버튼 라벨');
assert.ok(html.includes('title="카페24 신상품·신규 옵션과 실제 재고 수량을 지금 바로 가져옵니다. 자동으로 돌지 않고 이 버튼을 누를 때만 확인합니다."'), '버튼 툴팁');
assert.ok(app.includes("label || '신상품·재고 가져오기'"), '버튼 복귀 라벨');
assert.ok(app.includes("'신상품 ' + added + '개 추가, 재고 ' + changed + '개 갱신했어요!'"), '토스트: 추가+갱신');
assert.ok(app.includes("'재고 수량 ' + changed + '개 최신화했어요! (신상품 없음)'"), '토스트: 재고만 갱신');
assert.ok(app.includes("'모두 최신이에요! (전체 ' + checked + '개 확인)'"), '토스트: 변동 없음');
assert.ok(app.includes('const changed = Math.max(0, Number(res && res.qty_changed) || 0);'), 'qty_changed 파싱');
assert.ok(app.includes('await refreshCoreStock();\n      await loadStock();'), '재고만 갱신돼도 재조회');

// ⑥ 엑셀 — 카페24 재고 열이 맨 앞
assert.ok(excel.includes("'카페24 재고',") && excel.includes('const cafe24Qty = r.cafe24_qty == null ? \'\' : int(r.cafe24_qty);'), '엑셀 카페24 재고 열');

// ⑦ CSS — 새 단순화 스타일은 화면 전용(@media print 앞) + 인쇄 블록 무변경 전제
const marker = css.indexOf('/* v2.11.5: 재고 화면 단순화');
const firstPrint = css.indexOf('@media print {');
assert.ok(marker > 0 && marker < firstPrint, 'v2.11.5 CSS 는 @media print 앞(화면 전용)');
assert.ok(css.includes('.stat-strip.is-simple .stat b { font-size: 32px; }'), '요약 숫자 크게');
assert.ok(css.includes('.stock-simple .stk-qty { font-family: var(--mono); font-size: 30px; font-weight: 800;'), '표 재고 숫자 크게');
assert.ok(css.includes('.stock-simple .stk-qty.is-zero { color: var(--err); }') && css.includes('.stock-simple .stk-qty.is-null'), '0·미연동 스타일');
assert.ok(css.includes('.sd-cafe24-qty .stk-qty { font-family: var(--mono); font-size: 40px; font-weight: 800;'), '모달 카페24 재고 크게');

console.log('v2115-test passed');
