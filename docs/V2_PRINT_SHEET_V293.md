# 픽스콘 출고센터 v2.9.3 (2026-12-23) — A4 주문서 물건·수량 오른쪽 정렬

- 웹앱 `2.9.3` (캐시 버스팅 `styles.css?v=20261223f`, `app.js?v=20261223f`), DB·서버·`analo-*` 무변경(정적 프론트엔드만).
- 사용자 요청(2026-12-23 17:09 · v2.9.2 미리보기 `evidence/v292-print-sheet-preview.png` 확인 후):
  `"아 그 물건하고 수량은 오른쪽으로 정열해줘"`

## 변경

| # | 항목 | 내용 |
|---|---|---|
| 1 | 열 순서 | `사진(20mm) \| 빈 여백(pi-spacer, 남은 폭 ≈54mm) \| 품목·옵션(100mm) \| 수량(16mm)` 4칸 `table-layout: fixed`. 품목·옵션과 수량이 바짝 붙은 채 페이지 오른쪽 끝에 붙는다. 빈 여백 칸은 줄 구분선을 페이지 끝까지 유지하려고 둔 내용 없는 칸 |
| 2 | 오른쪽 정렬 | 헤더 `품목 · 옵션`(`th.pi-th-name`)·`수량`(`th.pi-th-qty`)과 본문 `.pi-name`·`.pi-qty` 모두 `text-align: right`. 사진 헤더는 왼쪽 그대로 |
| 3 | 긴 품목명 | `word-break: keep-all; overflow-wrap: anywhere` 유지 — 100mm 칸 안에서 줄바꿈되고 모든 줄이 오른쪽 정렬 |

유지(v2.9.2): 연락처 하이픈(`formatPhoneKR`), `NO`(번호 1, 2, 3) 열 없음, 수령인·연락처 값 `14pt`·`700` 굵게 + baseline 정렬·연락처 `nowrap`, 상단 QR·Code128·주문번호·주문일시, 주소/배송방식/품목 수 표, 배송메모, 썸네일, 빈 품목 `colspan="4"`, 인쇄 기록 RPC.

## 검증

- `node test/run-all.mjs` 전부 통과 (`printsheet-test.mjs` 를 새 칸 순서·헤더 클래스·colgroup 순서로 갱신)
- `LD_LIBRARY_PATH=/workspace/.chrome/libs python3 tools/ui_verify_v293_print.py` (Playwright, 합성 주문 3품목+취소 1품목 미리보기): ALL PASS
  - ① 버전 `2.9.3` · `?v=20261223f` · 빌더 열 순서 ② 연락처 `010-8374-0109` 한 줄(nowrap) 유지
  - ③ 헤더 순서 `사진 · 빈 여백 · 품목 · 옵션 · 수량` · 본문 칸 순서 `pi-photo → pi-spacer → pi-name → pi-qty`
  - ④ 사진 20mm(왼쪽 0mm) · 빈 여백 54.01mm · 품목 100.0mm · 수량 16.0mm · 품목-수량 간격 0.0mm · 수량 오른쪽 여백 0.0mm
  - ④ 헤더·본문 `text-align: right`, 실제 글자 Range 끝선이 칸 오른쪽 안쪽 여백에 0.013px 오차로 붙음(긴 품목명 2줄 줄바꿈 포함)
  - ⑤ 수령인·연락처 14pt(18.67px)·700 · 주소 등 11pt 유지 ⑥ 긴 품목명 줄바꿈·넘침 0 ⑦ QR·Code128·주문번호·주문일시·배송메모 유지 · 에러 0
- 스크린샷: `evidence/v293-print-sheet-preview.png` (보고서 `evidence/v293_print_verify_report.json`)
- GitHub Pages 라이브: `assets/config.js` `version: '2.9.3'`, `index.html` `?v=20261223f`, `assets/lib/printsheet.js`·`assets/styles.css` 200 확인.
