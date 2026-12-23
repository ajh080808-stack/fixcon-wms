# 픽스콘 출고센터 v2.9.5 (2026-12-23) — A4 주문서 사진까지 오른쪽 절반 이동

- 웹앱 `2.9.5` (캐시 버스팅 `styles.css?v=20261223i`, `app.js?v=20261223i`), DB·서버·`analo-*` 무변경(정적 프론트엔드만).
- 사용자 요청(2026-12-23 17:21 · v2.9.4 미리보기 `evidence/v294-print-sheet-preview.png` 확인 후):
  `"이거 사진도 오른쪽으로 보내줘"`

## 변경

| # | 항목 | 내용 |
|---|---|---|
| 1 | 왼쪽 절반 통째 빈 여백 | 열 순서를 `빈 여백(pi-spacer) → 사진 → 품목·옵션 → 수량` 으로 재배치. `빈 여백` 95mm 가 0~95mm(가로 정중앙 50%)를 그대로 차지하고 줄 구분선은 페이지 끝까지 유지한다 |
| 2 | 열 폭 고정 | `빈 여백 95mm \| 사진 18mm \| 품목·옵션 62mm \| 수량 15mm` = **190mm** (A4 인쇄 폭 210 − 좌우 여백 10×2). 사진 칸 왼쪽 경계 **95mm(50%)**, 품목·옵션 칸 왼쪽 경계 **113mm** |
| 3 | 사진 칸 | 폭 18mm · 썸네일 `16mm → 14mm`(빈 썸네일 상자 포함) · 왼쪽 정렬(`td.pi-photo`·`th.pi-th-photo` `text-align: left`). 사진·품목·옵션·수량 세 칸이 오른쪽 절반(95~190mm)에 나란히 놓인다 |
| 4 | 정렬 | `품목·옵션` 헤더(`th.pi-th-name`)·본문(`.pi-name`)·옵션/SKU 줄(`.pi-name .pi-opt`) **`text-align: left`**, `수량` 헤더·본문 **`text-align: right`**, 세로 가운데 정렬·긴 품목명 줄바꿈(`word-break: keep-all; overflow-wrap: anywhere`) 유지 |

유지(v2.9.2~v2.9.4): 연락처 하이픈(`formatPhoneKR`), `NO`(번호 1, 2, 3) 열 없음, 수령인·연락처 값 `14pt`·`700` 굵게 + baseline 정렬·연락처 `nowrap`, 상단 헤더 컴팩트(`.print-top` 34.02mm · QR 22mm · Code128 44×8mm · 주문번호 16pt · 라벨 8pt · 주문일시 9pt), 주소/배송방식/품목 수 표, 배송메모, 빈 품목 `colspan="4"`, 인쇄 기록 RPC.

## 검증

- `/workspace/.local/node/bin/node test/run-all.mjs` 전부 통과 (`printsheet-test.mjs` 에 열 순서 `pi-spacer → pi-photo → pi-name → pi-qty`·CSS 칸 폭 95/18/62/15mm·합 190mm·썸네일 14mm·사진 left·`pi-th-photo`/`td.pi-photo` left 검증 추가)
- `LD_LIBRARY_PATH=/workspace/.chrome/libs python3 tools/ui_verify_v295_print.py` (Playwright, 합성 주문 3품목+취소 1품목 미리보기): **ALL PASS**
  - ① 버전 `2.9.5` · `?v=20261223i` · 빌더 열 순서(빈 여백→사진→품목·옵션→수량) ② 연락처 `010-8374-0109` 한 줄(nowrap) 유지
  - ③ 헤더 순서 `빈 여백 · 사진 · 품목 · 옵션 · 수량` · 본문 칸 순서 `pi-spacer → pi-photo → pi-name → pi-qty`
  - ④ 빈 여백 0.0mm부터 95.0mm · **사진 칸 왼쪽 경계 95.0mm(50%) · 폭 18.0mm** · 품목·옵션 왼쪽 경계 113.0mm · 폭 62.0mm · 수량 15.0mm · 네 칸 합 190.0mm · 품목-수량 간격 0.0mm · 수량 오른쪽 여백 0.0mm
  - ④ 헤더·본문 `품목·옵션 left`, `수량 right`, `사진 left` · 품목 헤더/본문(긴 품목명 4줄 포함) 모든 줄의 글자 왼쪽 선이 칸 왼쪽 안쪽 여백에 0.013px 오차로 붙고, 수량 글자 오른쪽 선이 오른쪽 안쪽 여백에 0.013px 오차로 붙음
  - ④-k 사진 칸 썸네일 14.0×14.0mm(빈 상자 포함) · 왼쪽 정렬 · 칸 안에 머뭄
  - ⑤ 수령인·연락처 14pt(18.67px)·700 · 주소 등 11pt 유지 ⑥ 긴 품목명 줄바꿈·넘침 0·수량 칸 침범 0 ⑦ QR·Code128·주문번호·주문일시·배송메모 유지 · 에러 0
  - ⑧ 상단 헤더 높이 34.02mm(62.52mm 대비 54.4%) · QR 22.0×22.0mm · Code128 칸 44.0×8.0mm · 주문번호 16pt/라벨 8pt/주문일시 9pt · 헤더 칸 넘침 0
- 스크린샷: `evidence/v295-print-sheet-preview.png` (보고서 `evidence/v295_print_verify_report.json`)
- GitHub Pages 라이브: `assets/config.js` `version: '2.9.5'`, `index.html` `?v=20261223i`, `assets/styles.css`·`assets/lib/printsheet.js` 200 확인.
