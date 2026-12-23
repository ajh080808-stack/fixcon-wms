# 픽스콘 출고센터 v2.9.4 (2026-12-23) — A4 주문서 품목·옵션 정중앙 기준 오른쪽 절반 배치

- 웹앱 `2.9.4` (캐시 버스팅 `styles.css?v=20261223h`, `app.js?v=20261223h`), DB·서버·`analo-*` 무변경(정적 프론트엔드만).
- 사용자 요청(2026-12-23 17:17 · v2.9.3 미리보기 `evidence/v293-print-sheet-preview.png` 확인 후):
  `"이거 주문건 상품쪽만 중앙을 기준으로 오른쪽 정렬로 해줄수 있어?"`
- 즉시 정정(2026-12-23 17:18):
  `"아 정렬은 왼쪽이구나"` → 위치는 가로 정중앙(95mm, 50%)에서 시작하는 오른쪽 절반 그대로, `품목·옵션` 헤더·본문 텍스트 정렬을 `text-align: left` 로.

- 추가 요청(2026-12-23 17:19):
  `"그리고 주문서 맨 윗부분이 너무 큰거같아 한 절반정도로 사이즈도 줄여줘"` → 상단 헤더(`.print-top`)를 기존 62.52mm → 34.02mm(54.4%)로 축소(아래 #4).

## 변경

| # | 항목 | 내용 |
|---|---|---|
| 1 | 열 폭 고정 | `사진 20mm \| 빈 여백(pi-spacer) 75mm \| 품목·옵션 79mm \| 수량 16mm` = **190mm** (A4 인쇄 폭 210 − 좌우 여백 10×2). `빈 여백`은 `auto` → `75mm` 고정이라 `20 + 75 = 95mm`(가로 정중앙 50%)에서 `품목·옵션` 칸이 시작한다 |
| 2 | 정렬 | `품목·옵션` 헤더(`th.pi-th-name`)·본문(`.pi-name`)·옵션/SKU 줄(`.pi-name .pi-opt`) **`text-align: left`** — 정중앙선에서 가지런히 시작. `수량` 헤더(`th.pi-th-qty`)·본문(`.pi-qty`)은 **`text-align: right`** 유지. `사진` 왼쪽 그대로 |
| 3 | 세로·줄바꿈 | `vertical-align: middle`, 긴 품목명 `word-break: keep-all; overflow-wrap: anywhere` 유지 — 79mm 안에서 줄바꿈되고 모든 줄이 왼쪽 정렬 |

| 4 | 상단 헤더 컴팩트 | `.print-top` 높이 **62.52mm → 34.02mm (54.4%)**. QR SVG `42mm → 22mm`(모듈 약 0.67mm, 스캔 가능) · Code128 칸 `44×13mm → 44×8mm`(가로 폭 44mm 유지는 모듈 폭 0.21mm·실제 바코드 높이 약 7.3mm로 기존과 동일) · `.print-code128` 여백 2→1mm · `.print-top` gap 10→5mm·하단 패딩 5→2.5mm · 주문번호 27→16pt · `주 문 서 · FIXCON` 10→8pt · 주문일시 12→9pt·여백 1.5→0.8mm |

유지(v2.9.2·v2.9.3): 연락처 하이픈(`formatPhoneKR`), `NO`(번호 1, 2, 3) 열 없음, 수령인·연락처 값 `14pt`·`700` 굵게 + baseline 정렬·연락처 `nowrap`, 상단 QR·Code128·주문번호·주문일시, 주소/배송방식/품목 수 표, 배송메모, 썸네일, 빈 품목 `colspan="4"`, 인쇄 기록 RPC, 칸 순서 `사진 → 빈 여백 → 품목·옵션 → 수량`.

## 검증

- `/workspace/.local/node/bin/node test/run-all.mjs` 전부 통과 (`printsheet-test.mjs` 에 CSS 칸 폭 20/75/79/16mm·합 190mm·`pi-th-name`/`.pi-name`/`.pi-opt` left·`pi-th-qty`/`.pi-qty` right 검증 추가)
- `LD_LIBRARY_PATH=/workspace/.chrome/libs python3 tools/ui_verify_v294_print.py` (Playwright, 합성 주문 3품목+취소 1품목 미리보기): **ALL PASS**
  - ① 버전 `2.9.4` · `?v=20261223g` · 빌더 열 순서 ② 연락처 `010-8374-0109` 한 줄(nowrap) 유지
  - ③ 헤더 순서 `사진 · 빈 여백 · 품목 · 옵션 · 수량` · 본문 칸 순서 `pi-photo → pi-spacer → pi-name → pi-qty`
  - ④ 사진 20.0mm(왼쪽 0mm) · 빈 여백 75.0mm · 사진+빈 여백 94.99mm → **품목·옵션 칸 왼쪽 경계 94.99mm(95mm = 50%)** · 품목 79.0mm · 수량 16.01mm · 네 칸 합 190.0mm · 품목-수량 간격 0.0mm · 수량 오른쪽 여백 0.0mm
  - ④ 헤더·본문 `품목·옵션 left`, `수량 right`, `사진 left` · 품목 헤더/본문(긴 품목명 3줄 포함) 모든 줄의 글자 왼쪽 선이 칸 왼쪽 안쪽 여백에 0.013px 오차로 붙고, 수량 글자 오른쪽 선이 오른쪽 안쪽 여백에 0.013px 오차로 붙음
  - ⑤ 수령인·연락처 14pt(18.67px)·700 · 주소 등 11pt 유지 ⑥ 긴 품목명 줄바꿈·넘침 0·수량 칸 침범 0 ⑦ QR·Code128·주문번호·주문일시·배송메모 유지 · 에러 0
  - ⑧ 상단 헤더 높이 34.02mm(62.52mm 대비 54.4%) · QR 22.0×22.0mm · Code128 칸 44.0×8.0mm · 주문번호 16pt/라벨 8pt/주문일시 9pt · 헤더 칸 넘침 0
- 스크린샷: `evidence/v294-print-sheet-preview.png` (보고서 `evidence/v294_print_verify_report.json`)
- GitHub Pages 라이브: `assets/config.js` `version: '2.9.4'`, `index.html` `?v=20261223h`, `assets/styles.css`·`assets/lib/printsheet.js` 200 확인.
