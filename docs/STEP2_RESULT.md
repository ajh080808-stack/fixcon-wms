# 픽스콘 WMS 2단계 결과 — 전체 기능·웹앱 UI 구현 (2026-12-21)

**안전 모드 유지**: `DRY_RUN=true`, `DISPATCH_DRY_RUN=true`, `FC_STOCK_PUSH_DRY_RUN=true`, `CAFE24_AUTO_DELIVERED_ENABLED=false`, `CAFE24_AUTO_DELIVERED_DRY_RUN=true` — 카페24 쓰기(재고 PUT·발송처리 POST·자동 배송완료)는 실제로 나가지 않는다. 주문·반품 수집(GET)만 동작.
**아날로 운영 시스템은 건드리지 않았다** (`analo-wms`, Supabase `zpnfgitdyxcmtpnoqwdy`, `analo-sync` `52.79.43.204`, `sync.analo.kr`, `/opt/analo-backup` 무변경).

## 1. DB RPC·마이그레이션 — `server/migrations/002_fixcon_rpcs.sql`

멱등 SQL. Supabase `wakmikicathunrjqhgsa` 에 적용 완료.

- 보조 컬럼: `fc_shipment_serials.unpick_requested/unpick_requested_at`, `fc_shipments.export_seq/split_from/split_to`, `fc_orders.carrier_code/carrier_name/carrier_kind`, `fc_order_items.carrier_code/carrier_name`, `uq_fc_return_queue_open`(OPEN 1건 제한 부분 유니크).
- 내부 헬퍼: `fc_luhn_check`, `fc_serial_valid`, `fc_next_serial`('FC'+8자리+Luhn 1자리 = 11자), `fc_norm_serial`, `fc_actor_name`, `fc_touch_outbox`, `fc_needed_qty`, `fc_refresh_item_status`, `fc_promote_box_primary`.
- 사용자 RPC(`wms_has_permission` 권한 체크 필수): `fc_receive_and_generate`, `fc_label_batch_create`, `fc_initial_bulk_generate`, `fc_label_batch_confirm`, `fc_label_batch_attach`, `fc_jit_issue`, `fc_issue_tracking`, `fc_split_box`, `fc_scan_serial_to_box`, `fc_unscan_serial`, `fc_pack_shipment`, `fc_unpack_shipment`, `fc_unpick_confirm`, `fc_void_shipment`, `fc_return_scan`, `fc_return_arrive`(p_queue_id null 허용 → 수동 반품 MANUAL_SCAN 큐 생성), `fc_return_inspect`, `fc_initial_audit_submit`, `fc_initial_audit_approve`(확인 문구 정확히 `초기실사 승인`), `fc_stock_adjust`(사유 필수).
- 서버 전용(service_role): `fc_reserve_order`, `fc_release_order`, `fc_create_or_attach_box`, `fc_dispatch_job_create`, `fc_dispatch_job_begin`, `fc_confirm_dispatch_result`(8인자, p_dry_run), `fc_dispatch_job_finalize`(DRY_RUN SKIPPED 는 실패로 세지 않음).
- 스모크 테스트 `server/tests/test_rpc_smoke.sql` (BEGIN…ROLLBACK): **ALL RPC SMOKE TESTS PASSED**.

## 2. 백엔드 `fixcon-sync` (배포 완료 · `/opt/fixcon-sync/server`)

- `cafe24-poller` 60초 간격(GET): 최근 30분 주문 + 24시간 취소 감지 → 입금완료 주문 → 재고 예약 → 배송사 분류(`0004` 로젠 / `9997` 퀵 / 방문 수령 / 픽스콘 / `당일 추가 주문` = SAME_DAY_ADD) → 로젠·당일 추가는 같은 거래처(`phone`·`cellphone`+정규화 주소) OPEN 박스 1개면 자동 합포장(MERGED_ADDITION), 2개 이상 모호 시 보류, 배송메모 "따로/별도/분리/개별"은 새 박스. 퀵·방문·픽스콘·기타는 예약만 하고 수동 출고. 취소·수량 감소 시 UNPICK_REQUESTED 경고(자동 재고 복귀 없음).
- `stock-outbox` 2초 루프 — DRY_RUN: DONE 처리 + 메시지 DRY_RUN, `last_pushed_qty` 미갱신, `push_locked`·`use_inventory=F`·급감 가드.
- `dispatch-batch` — Precheck(ALREADY_SENT/REFUSED + refusal_code, 취소·반품은 박스 빼기 경고, 입금대기·클레임은 보류, 부분취소는 취소줄 제외) → DRY_RUN 이면 SKIPPED → 실운영이면 주문별 `POST /orders/{id}/shipments`(tracking_no, shipping_company_code `0004`, status `shipping`) → 타임아웃 사후 재조회. 2분 재시도 워커.
- `return-sync` 5분(R40/R10/R00/R30 최근 14일 → `fc_return_queue`), `cafe24-delivered`(기본 enabled=false, ilogen HTML 판정, N30→PUT shipped→N40, DRY_RUN), `reconcile-daily` 매일 03:30.
- WMS API(JWT 검증 + `user_permissions`): `POST /wms/dispatch/batch`, `POST /wms/dispatch/shipment`, `GET /wms/dispatch/jobs`, `GET /wms/dispatch/jobs/{id}`, `POST /wms/dispatch/jobs/{id}/retry`, `POST /wms/initial-load`(admin), `POST /wms/orders/refresh`, `POST /wms/returns/sync`, `POST /wms/box/reconcile`.
- `/health` 라이브: `version 0.2.0`, `dry_run true`, `workers_started ["cafe24-poller","stock-outbox","dispatch-batch","return-sync","reconcile-daily"]`, `db_ok true`, `allowed_origins ["https://ajh080808-stack.github.io"]`.
- 백업: PGDG 저장소로 `postgresql-client-17` 설치(서버 DB 17.12 일치), `/etc/cron.d/fixcon-backup` 매일 03:20, `/opt/fixcon-backup/fixcon-YYYYMMDD.sql.gz` (gzip·CREATE TABLE·최소크기 검증, 7일 + 일요일 28일 보관). 수동 실행 성공: `fixcon-20261221.sql.gz` 155,567바이트(원본 SQL 2,153,433바이트, 테이블 23개, `gzip -t` OK).
- **pytest 49 tests passed** (`server/tests/`: parsers/ledger/outbox/dispatch_batch/return_sync/cafe24_delivered/reconcile_api).

## 3. 프론트엔드 `fixcon-wms` 정적 웹앱 (`repo/` → GitHub Pages)

8개 탭: **출고 검수(합포장 박스 + 스캔 화면) / 입고 / 라벨 인쇄 / 재고 / 고유번호·반품 / 입출고 내역 / 계정·권한 / 설정**. 모바일 390px 하단 탭바(출고·입고·재고·반품·더보기: 라벨·내역·계정·설정·사용 가이드).

- `index.html`, `assets/app.js`, `assets/config.js`, `assets/styles.css`(아날로 스타일 계승 + 픽스콘 전용 CSS), `assets/lib/{auth,serial,logenexcel,labels,guide,parse}.js`, 벤더(supabase/qrcode/jsbarcode/xlsx).
- 출고 검수: KPI 4칸(송장 대기/합포장 가능/출고 완료·발송 대기/발송 실패·예외), 필터 칩(전체~발송 완료·수동 출고), 박스 카드(수하인·송장·거래처·주문 배지·진행률), **로젠 엑셀 받기**(11열 AOA: 수하인/빈칸/주소/빈칸/전화/1/2800/'010'/품목명 ` # `·` × n`/빈칸/메모, 시트 `엑셀파일 첫행-제목없음`, 파일 `로젠_일괄등록_YYYY-MM-DD.xlsx`), **송장번호 일괄 입력**(shipment_id 오름차순 ↔ 줄 매칭, 8~14자리·중복·개수 검증 후 `fc_issue_tracking`), **새 박스로 분리**, **박스 열기(되돌리기)**, **출고 완료**, **카페24 발송처리/일괄 발송처리**(/wms/dispatch/batch scope packed), **발송결과 보기**(잡 목록·항목·재시도), **주문 새로고침**, 박스 무효, 취소 경고 패널("박스에서 빼세요").
- 박스 스캔 화면: 고정 스캔 입력창 + 한글 IME 복원(`scanCandidates`) + 체크섬 검증(`serial.js` = DB Luhn 동일), 효과음·진동·화면 플래시, RPC 에러 코드별 안내(bad_serial/not_found/wrong_sku/other_box/already_scanned/already_shipped/over_scan/box_not_open), 품목별 진행률·시리얼 칩·스캔 취소, **실물 회수 확인**(unpick), **출고분 즉석 발행(JIT)** + 열전사 40×20 Code128 라벨 즉시 인쇄(확인 시 자동 부착), 출고 완료 후 다음 박스 자동 열기 옵션.
- 입고: 품목 검색→수량·메모→`fc_receive_and_generate`→발급 시리얼 목록 + [라벨 출력], 최근 입고 내역.
- 라벨 인쇄: 미출력 고유번호 품목별(수량 입력/최대), 재출력(REPRINT), 최근 라벨 배치(열어서 인쇄/인쇄 완료 확인/부착 완료/재출력), **초기 벌크 부착 진척**(UNLABELED→AUDITED→LABELING→CONVERTED 배지·미부착·창고·push 잠김, 실사 입력, 라벨 발행, 관리자 PENDING 차액 승인 `초기실사 승인`/반려).
- 라벨 프린터(`labels.js`): 아이라벨 880(12×12, 14×20=280칸), CL923(18×12, 10×23=230칸), 열전사 40×20·50×30·60×40. 도면 절대 좌표(transform mm), QR 기본(작은 칸)·Code128, 시작 칸(빈 칸 건너뛰기·도면 칸 클릭), 0.2mm 가로/세로 보정(규격별 localStorage), 품목 경계 구분 라벨, 재단선, 인쇄/PDF(`@page`).
- 재고: stat strip, 대분류/부품군/전환상태/재고있음/검색 필터, 80행 페이징, 상세 모달(시리얼 최근 300개·상태별 수·실사 조정(사유 필수·expected version)·초기 실사 입력).
- 고유번호·반품: 스캔 즉시 품목·상태·입고일·라벨·최근 출고·출고 횟수·전체 타임라인, 반품 입고/양품 복귀/폐기/수동 반품 접수, 반품 대기 큐(OPEN/RETURN_RECEIVED), 반품 동기화.
- 입출고 내역: 오늘 요약(입고·발행/출고 확정/반품 도착/폐기), 기간·구분·검색, CSV 다운로드(BOM).
- 계정·권한: `wms_admin_list_users`, 6종+활성 토글 즉시 저장, 직원 추가(`wms_admin_create_user`), 비밀번호 지정(`wms_admin_set_password`), 내 비밀번호 변경(`wms_change_my_password`).
- 설정: 효과음·볼륨·자동 포커스·진동·다음 박스 자동 열기(localStorage), 내 계정, 운영 관리(health·워커·DRY_RUN 상태·주문 새로고침·반품 동기화·계정/권한), 앱 정보.
- **온보딩·사용 가이드(사용자 요청)**: 최초 로그인 시 1회 자동 4단계 튜토리얼(① 입고·고유번호 라벨 인쇄 ② 합포장 박스 스캔 출고 ③ 막판 일괄 카페24 발송 ④ 반품·바코드 이력 조회) + "다시 보지 않기"(localStorage `fixcon.guide.seen.v1.<user_id>`). 상단 헤더 및 모바일 더보기 시트에 상시 **[사용 가이드]** 버튼 → 10개 섹션(시작하기/출고 검수/박스 스캔 화면/입고/라벨 인쇄/재고·실사 조정/고유번호·반품/입출고 내역/계정·권한·설정/예외 대처 모음: 새 박스로 분리, 당일 추가 주문 합포장, 출고분 즉석 발행, 취소 경고 "박스에서 빼세요", 초기 전환).

## 4. 검증

- **Node 테스트** `node test/run-all.mjs` → `serial-test OK`, `logenexcel-test OK`, `labels-test OK`, `parse-test OK`, `ALL NODE TESTS PASSED` (시리얼 체크섬 1..500 왕복·한글 IME `ㄹㅊ000000171`→`FC000000171`, 로젠 11열·전화 포맷·송장 매칭, 라벨 도면 880/923 좌표·시작 칸·경계 라벨·쪽 나누기, 파서).
- **Playwright 실화면 검증** (`tools/ui_verify.py`, 로컬 Chromium, 실제 Supabase·fixcon-sync 연결): `evidence/ui_verify_report.json`, 스크린샷 `evidence/desktop-*.png`(15장) / `mobile-*.png`(6장). 통과 항목: 로그인→자동 튜토리얼 4단계→닫기 / 출고 검수 박스 18개·KPI / 가이드 10섹션·예외 섹션 / 재고 2,776품목·상세 모달 / 입고 1개 발급→라벨 프린터(아이라벨 880: 1매+구분 1칸)→인쇄 완료 확인 / 라벨 탭 진척·배치·부착 완료 / 박스 스캔 모달→JIT 즉석 발급→열전사 40×20 Code128 라벨(1매 1쪽)→인쇄 확인→스캔 취소 복구 / 반품 탭 시리얼 조회(타임라인 3줄) / 입출고 내역 41건 / 설정 health / 계정 1명 / 모바일 390px(overflow 0, 하단 탭바·더보기 시트·가이드·재고 80행·반품 스캔). `page_errors: []`, `console_errors: []`.
- 검증 중 생성된 테스트 데이터(시리얼 14개·입고 12건·라벨 배치 11건·박스 바인딩 8건)는 검증 후 **정리해 초기 기준 상태로 복구**했다: `fc_serials 0`, `fc_item_stock` 미부착 39,651 / 창고 0 / 박스 0 / 예약 124 (poller 가 만든 실제 주문 예약), `fc_order_items` boxed 0.
- 라이브 DB 상태(검증·정리 후): `fc_items 2,776`, `fc_item_stock 2,776`, `fc_orders 21`, `fc_order_items 73`, `fc_shipments 19`(모두 OPEN — 정리 시점), `fc_shipment_orders(활성) 20`, `fc_stock_outbox 87`, `fc_return_queue 0`, `fc_dispatch_jobs 0`, `user_permissions 1`(관리자 6권한 true).

## 5. 배포 — 라이브 확인 완료

- GitHub 저장소 `ajh080808-stack/fixcon-wms` `main` 브랜치에 웹앱 + 최신 `server/` + 문서 푸시 (`705c1ac..ea3960c`).
- **GitHub Pages 활성 상태 확인** (`source: main /`, `https_enforced: true`, `status: built`) → 라이브 주소 **`https://ajh080808-stack.github.io/fixcon-wms/`** HTTP 200, `index.html`·`assets/app.js` sha256 로컬과 동일.
- **라이브 실접속 검증** (`tools/live_verify.py`, 읽기 전용): `evidence/live_verify_report.json` + `evidence/live-desktop-*.png`·`live-mobile-*.png`. 로그인→4단계 튜토리얼→출고 검수(박스 21개·송장 대기 21)→사용 가이드(10섹션)→재고(2,776품목·80행)→설정 health(`연결됨 · 안전모드`, 워커 5종, DRY_RUN 켜짐)→모바일 390px(overflow 0, 하단 탭바). `page_errors: []`, `console_errors: []`.
- 서버 `.env` `WMS_ALLOWED_ORIGINS` 에 `https://ajh080808-stack.github.io` 등록돼 Pages 도메인에서 WMS API 호출 가능함을 라이브 화면에서 확인. Supabase CORS 전체 허용.
- Pages API 로 쓰기(활성화)는 GitHub App 토큰 권한 밖(403)이지만 Pages 는 이미 켜져 있어 쓰기 작업은 필요 없었다.

## 6. 다음 단계(실전 테스트·커트오버) 전 확인 필요

1. ~~GitHub Pages 활성화 및 라이브 접속 확인~~ — 완료(§5).
2. 현장 바코드 스캐너가 2D(QR)를 지원하는지 — 미지원이면 12×12 아이라벨은 1D(Code128)가 스캔이 어려우니 열전사(Code128/QR) 또는 2D 스캐너로 전환. QR은 2D 스캐너/스마트폰 카메라 앱으로 확인.
3. 실제 주문 몇 건(소량)으로 카페24 발송처리 N30(shipping)·N40(배송완료) 상태 반영, 재고 push 왕복을 **DRY_RUN 해제 전에** 테스트 주문/테스트 스토어로 먼저 검증.
4. `DRY_RUN=false` 전환 시점과 범위(재고 push → 발송처리 → 자동 배송완료 순), 자동 배송완료는 `CAFE24_AUTO_DELIVERED_ENABLED=true` + `DRY_RUN=false` 로 별도 켜기.
5. 초기 2,776 품목 벌크 전환(실사 → 라벨 발행 → 부착 완료) 작업 순서·분담, 인쇄 용지(아이라벨 880/CL923/열전사) 준비.
6. 직원 계정 생성(현재 관리자 1명) 및 권한 배분.
7. 카페24 웹훅/60초 폴러가 실주문을 계속 수집 중이므로, 커트오버 전에 실제 운영 시작 시점을 정해 이전 테스트 주문(2026-12-21 이후 수집분)의 처리 기준을 정한다.
