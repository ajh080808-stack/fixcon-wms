# 픽스콘 출고센터 v2.9.2 (2026-12-23) — A4 주문서 양식 수정

- 웹앱 `2.9.2` (캐시 버스팅 `styles.css?v=20261223e`, `app.js?v=20261223e`), DB·서버·`analo-*` 무변경(정적 프론트엔드만).
- 사용자 요청(2026-12-23 16:59 · 17:02):
  `"지금 주문서 뽑을때 핸드폰번호 - 표시좀 넣어주고 / 넘버 1 2 3 나오는거 지워주고 / 수량이 너무 왼쪽이라 위치좀 가깝게 옮겨줘"`
  `"그리고 업체명과 핸드폰번호 크기도 조금만 더 키워줘"`

## 변경

| # | 항목 | 내용 |
|---|---|---|
| 1 | 연락처 하이픈 | `assets/lib/phone.js` `formatPhoneKR()` 신규. `01083740109` → `010-8374-0109` (01x 11자리 3-4-4, 10자리 3-3-4), 서울 `02` 2-4-4/2-3-4, 기타 지역번호 3-3-4/3-4-4, 8자리 대표번호 `1588-1234`, 안심번호 `050x` 4-4-4. 이미 하이픈이 있어도 숫자만 뽑아 재정규화, 빈 값·비표준은 원문 유지 |
| 2 | NO 열 삭제 | `<thead>` `NO` 헤더·`<tbody>` 번호 숫자 칸 제거 |
| 3 | 수량 위치 | `사진(20mm) \| 품목·옵션(100mm) \| 수량(16mm, 가운데 정렬) \| 빈 여백` 4칸 `table-layout: fixed`. 빈 여백 칸(`pi-spacer`)은 줄 구분선을 페이지 끝까지 유지하기 위한 내용 없는 칸. 긴 품목명은 `word-break: keep-all; overflow-wrap: anywhere` 로 줄바꿈. 빈 품목 `colspan="4"` |
| 4 | 수령인·연락처 글씨 | `.print-info .pi-val.pi-em` — `14pt` · `font-weight: 700` (기존 11pt). `.pi-row { align-items: baseline }`, 연락처 `.pi-phone { white-space: nowrap }` 한 줄 고정. 주소·배송방식·품목 수 행은 11pt 그대로 |
| 5 | 빌더 분리 | `buildPrintSheetHtml` 을 `assets/lib/printsheet.js` 로 이동(순수 함수, app.js 도우미를 인자로 받음) → Node 테스트·Playwright 미리보기 렌더가 같은 빌더를 사용 |

유지: 상단 QR·Code128·주문번호·주문일시, 주소/배송방식/품목 수 표, 배송메모, 썸네일, 인쇄 기록 RPC.

## 검증

- `node test/run-all.mjs` 전부 통과 (`phone-test.mjs` · `printsheet-test.mjs` 신규, `test/run-all.mjs` 에 등록)
- `python3 tools/ui_verify_v292_print.py` (Playwright, 합성 주문 3품목+취소 1품목 미리보기): ALL PASS
  - ① 버전 2.9.2 · `?v=20261223e` · app.js → lib/printsheet.js ② `010-8374-0109` 한 줄(nowrap) ③ NO 헤더·번호 칸 없음
  - ④ 수량 칸이 품목·옵션 바로 옆(간격 0mm) · 페이지 오른쪽 40mm 이상 여백 · 헤더/숫자 center 일치 · 값 1,1,2
  - ⑤ 수령인·연락처 14pt(18.67px)·700, 주소 등 11pt 유지 · baseline 정렬 ⑥ 긴 품목명 줄바꿈·넘침 0 ⑦ QR·Code128·주문번호·주문일시·배송메모 유지 · 에러 0
- 스크린샷: `evidence/v292-print-sheet-preview.png` (보고서 `evidence/v292_print_verify_report.json`)
- GitHub Pages 라이브: `assets/config.js` `version: '2.9.2'`, `index.html` `?v=20261223e`, `assets/lib/phone.js` · `assets/lib/printsheet.js` 200 확인.
