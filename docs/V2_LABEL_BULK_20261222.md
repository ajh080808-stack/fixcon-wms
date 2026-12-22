# 픽스콘 출고센터 v2.5 — 재고 일괄 라벨 발급·인쇄 (2026-12-22)

미부착 버킷(`unlabeled_qty`) 안에서 여러 품목의 고유번호를 한 번에 발급하고 아이라벨 880 / CL923 도면 인쇄 미리보기까지 바로 여는 기능이다. `analo-wms` / `analo-sync` / 아날로 Supabase는 건드리지 않았고, 카페24 본점 데이터는 읽기 전용(GET)만 사용한다. `DRY_RUN=true`, `DISPATCH_DRY_RUN=true`, `FC_STOCK_PUSH_DRY_RUN=true` 유지.
- 웹앱 버전 `2.5.0`, DB 마이그레이션 `server/migrations/006_fixcon_v2_label_bulk.sql` (멱등).

## 1. [입고·라벨] → [라벨 인쇄 · 초기 전환] 맨 위 "재고 일괄 라벨 발급·인쇄" 패널

- **4단계 분류 연동 필터**(대/중/소/세분류, `assets/lib/categories.js` 재사용) + SKU·품목명·옵션 검색 + `미부착 수량 있는 품목만` 체크(기본 켜짐).
- 표: 체크박스 · 대표 썸네일 · SKU · 품목명/옵션 · 총 재고(총 실물) · 미부착 수량 · **발급 매수**(기본값 = 미부착 수량, `0 ~ unlabeled_qty` 정수로 제한, 직접 수정 가능).
- 일괄 조작 바: `현재 목록 전체 선택` · `선택 해제` · `선택 품목 1매씩` · `선택 품목 미부착 전량` · 실시간 요약 `선택 N품목 · 총 M장 (아이라벨 880 기준 약 K페이지)`.
- 체크박스를 켜거나 발급 매수를 직접 고치면 그 품목이 자동으로 선택된다. 발급 매수를 0으로 만들면 선택이 풀리고, 0으로 고쳤다가 다시 체크하면 기본값(미부착 전량)으로 돌아온다. 필터를 바꾸면 현재 목록에 없는 품목은 선택에서 빠진다.
- 안전 가드:
  - 1페이지(아이라벨 880 280칸 / CL923 230칸)를 넘으면 `총 M장 — 1페이지(N칸)를 넘어 약 K페이지로 인쇄됩니다` 안내.
  - **1,000장 초과** → `1,000장 초과 일괄 발급 확인` 모달을 한 번 더 띄운다(한 번에 최대 **2,000장** 안내, 발급 계속/취소).
  - **2,000장 또는 500품목 초과** → 발급 버튼 비활성 + 빨간 안내(나눠서 진행).
- `선택분 일괄 발급 + 라벨 미리보기` 를 누르면:
  1. `fc_initial_bulk_generate_batch` RPC 한 번으로 **단일 트랜잭션** 발급(품목별 사전 검증·`FOR UPDATE` 잠금 후에만 쓰기 시작, 부분 실패 시 쓰기 0).
  2. 진행 상태(`고유번호 발급 중… N품목 · M장`) 표시 → 완료 시 `배치 #N · M장 발급 완료`.
  3. 재고·`미출력 고유번호`·최근 라벨 배치·전환 진척을 즉시 새로고침(방금 발급한 고유번호가 `미출력 고유번호`에 같은 품목으로 바로 보인다).
  4. **아이라벨 880 / CL923 도면 인쇄 미리보기(`#labelView`)가 자동으로 열린다.** 규격은 위 "라벨 인쇄 설정"의 라벨 규격·시작 칸·코드 형식을 그대로 쓴다. `인쇄 완료 확인` 을 누르면 그 배치가 PRINTED가 되고 고유번호가 미출력에서 빠진다.

## 2. [재고] 탭 — `[현재 분류 라벨 뽑기]`

- 재고 필터바(`재고 엑셀 받기` 옆)에 추가. 지금 선택한 **대/중/소/세분류 + 검색어**를 그대로 [입고·라벨] → [라벨 인쇄 · 초기 전환]의 일괄 라벨 발급 화면으로 넘긴다(`미부착 수량 있는 품목만`은 켜진 상태로 시작, 선택·매수는 초기화).
- 넘어가자마자 승계된 필터·목록·요약을 먼저 그리고, 이어서 최신 재고로 다시 그린다. 해당 조건에 미부착 품목이 없으면 토스트로 안내한다.

## 3. DB (`006_fixcon_v2_label_bulk.sql`)

- `fc_label_batches.request_key text` + 부분 유니크 인덱스(`where request_key is not null`).
- 신규 RPC **`fc_initial_bulk_generate_batch(p_items jsonb, p_preset text, p_start_cell integer, p_note text, p_request_key text)`** (security definer, `can_print_label` 권한):
  - `p_items` 예: `[{"sku":"FCV-000001","qty":21},{"sku":"FCV-000012","qty":13}]` (중복 SKU는 합산).
  - 검증: 배열 여부, 수량 1 이상 정수, 품목 ≤ 500, 합계 ≤ 2,000장, 규격 5종, 품목 존재, **`unlabeled_qty` 이하**. 전부 통과해야만 쓰기 시작 — 어느 한 품목이라도 실패하면 아무것도 바꾸지 않는다.
  - 쓰기: `fc_label_batches` 1건(`kind='INITIAL_BULK'`, `cell_count`=합계, `request_key`) → 품목별 `fc_receipts`(`INITIAL_LOAD`)·`fc_serials`(`origin='INITIAL_BULK'`, `IN_STOCK`)·`fc_serial_events`(`RECEIVED`)·`fc_label_batch_serials(cell_no = start_cell + 순번)` → `fc_item_stock` (`unlabeled_qty -qty`, `in_stock_qty +qty`, `version+1` — 총 실물 불변) → `fc_items.migration_status` (`UNLABELED/AUDITED → LABELING`) → `fc_touch_outbox(sku,'INITIAL_BULK_ISSUE')`.
  - **멱등**: `p_request_key` 로 advisory xact lock + 기존 배치 조회. 같은 키 재요청은 기존 배치를 `idempotent:true` 로 돌려주고 새로 발급하지 않는다.
  - 기존 `fc_initial_bulk_generate(sku, qty)`(품목 1개, ≤800, `[라벨 발행]` 버튼)는 그대로 유지한다.
- `fc_label_batch_confirm` / `fc_label_batch_attach` 는 변경 없이 006 배치에도 그대로 동작한다.
- `assets/lib/labels.js`: 도면 라벨 상한 `MAX_LABELS` 800 → **2000**, 상한을 "구분 라벨 칸을 뺀 실제 라벨 수" 기준으로 바꿔 품목 경계 라벨이 끼어도 마지막 라벨이 잘리지 않게 했다. 기존 `fc_label_batch_create` 일반 경로의 800장 캡은 그대로다.

## 4. 웹앱 파일

- `assets/lib/bulklabel.js` — 필터·발급 매수 클램프·페이지 추정·발급 목록·요약/가드 판정·재고 필터 승계·멱등 키 (순수 함수, `test/bulk-label-test.mjs`).
- `index.html`/`assets/styles.css` — 패널, `#bulkSearchBar`, `.bulk-label-wrap`, `.bulk-guard`, 확인 모달 본문 스타일. **print CSS(`bfa353e`)는 그대로** — 라벨 인쇄는 `body.label-open > :not(#labelView)` 로 `#labelView`만, A4 주문서는 `body:not(.label-open)` 로 `#printRoot`만 인쇄된다. 캐시 버스팅: `styles.css?v=20261222e`, `app.js?v=20261222d`.
- `assets/app.js` — `state.bulk`, `renderBulkLabels`/`updateBulkSummary`/`actBulkIssue`/`bulkConfirmModal`, 재고→일괄 라벨 이동 핸들러, 이벤트 연결.
- `assets/lib/guide.js` — 입고·라벨 `재고 일괄 라벨 발급·인쇄` 항목, 재고 `현재 분류 라벨 뽑기` 한 줄 추가.
- `assets/config.js` — `version: '2.5.0'`.

## 5. 검증 (2026-12-22)

- 006 적용 2회(멱등) 성공. `server/tests/test_v2_label_bulk_smoke.sql` 통과(BEGIN..ROLLBACK): 권한(`forbidden`), 입력 검증(`bad_items`/`no_items`/`bad_preset`/`bad_qty`/`not_found`/`insufficient_unlabeled`/`too_many`/`too_many_items`), 부분 실패 시 쓰기 0, 다중 품목+중복 SKU 합산+시작 칸 57, 배치·시리얼·이벤트·영수증·재고 이동·LABELING·outbox, 멱등 재요청, `fc_label_batch_confirm` 5매, CL923 전량 소진 후 미부착 0 가드.
- Node: `node test/run-all.mjs` 9개 통과(`bulk-label-test` 추가).
- Playwright `tools/ui_verify_v5_label_bulk.py` (1440×950 + 390×844, 실 DB 대신 테스트가 만든 배치·시리얼만 골라 원복): **55/55 통과**, 콘솔/페이지 에러 0, 모바일 가로 넘침 0. 리포트 `evidence/v5_label_bulk_ui_report.json`, 스크린샷 `evidence/v5-desktop-00~05-*.png`·`v5-mobile-01~02-*.png`, print 미디어 PDF `evidence/v5-bulk-label-print.pdf`(1쪽·210×297mm·비백지).
- 참고: 검증 도중 실사용 DB와 같은 시간대에 사용자가 16:42 입고 2건·16:45 라벨 발행을 했고, 그중 16:42 테스트 입고 2건(영수증 #55·#56, 시리얼 42개)은 별도로 안전 확인 후 원복했다(`evidence/reset2_20261222_pre_snapshot.json`·`reset2_20261222_pre_backup.sql`).
