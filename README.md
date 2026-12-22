# fixcon-wms

픽스콘 도매 전용 바코드 입출고·합포장 검수 웹앱 저장소입니다.

- 아날로 운영 시스템(`analo-wms`, `analo-sync`)과 저장소·데이터베이스·서버를 완전히 분리합니다.
- 카페24 픽스콘 본점(`jyl0403`) 단독 연동입니다.
- 재고 기준은 개별 고유번호(시리얼) 원장이고, 금액·가격을 바꾸는 기능은 두지 않습니다.

## 상태 (2026-12-22 · v2 전면 리뉴얼 + 운영 보강 완료)

**v2 완료** — 현장 피드백에 맞춰 **주문번호당 1장(자동 합포장 제거)** · **주문서 A4 인쇄(주문번호 QR)** · **1차 피킹 → 발송 대기(수동 짝짓기·송장) → 2차 검수(송장 → 주문서 바코드)** 흐름으로 전면 개편했습니다. 상세: `docs/V2_RENEWAL_20261222.md`.
**운영 보강(2.3.0 · 004)** — 1차 피킹 **수동 확인**(스캔 생략: `+1 수동 확인`·`수량 전부 확인`·`전체 수동 확인`) · 발송 대기 **수령인 기준 자동 짝짓기**(이름+연락처+주소, 해제한 주문은 재자동묶임 방지) · **취소 확인 배너/버튼**(전체·부분 취소 경고 → `[취소 확인]`). 상세: `docs/V2_OPS_20261222.md`.

**엣지 보완(2.4.0 · 005)** — **클릭 없이 바로 스캔**(전역 HID 스캐너 + 상단 `스캔 대기 중` 배지) · PACKED(미발송) 송장에 **추가 주문 합치기**·**발송 대기로 되돌리기** · **송장 수정/삭제** · 완료 탭 PACKED 묶음 카드(**이 주문 빼기(분리)**·**+ 주문 추가 합치기**) · PACKED 취소의 **완료 탭 빨간 배지/배너**(박스에서 빼기 안내) · 발송 완료 송장 원장 재사용 차단. 상세: `docs/V2_EDGE_20261222.md`.
**재고 일괄 라벨(2.5.0 · 006)** — [입고·라벨] → [라벨 인쇄 · 초기 전환] 맨 위 **재고 일괄 라벨 발급·인쇄**(4단계 분류·검색·미부착만 필터, 체크박스 선택, 1매씩/미부착 전량/발급 매수 직접 수정, 실시간 품목·장수·페이지 요약, 280장 안내·1,000장 초과 확인·최대 2,000장) · 발급 직후 **아이라벨 880/CL923 도면 미리보기 자동 열림** · [재고] 탭 **[현재 분류 라벨 뽑기]** 필터 승계 · DB `fc_initial_bulk_generate_batch`(단일 트랜잭션·멱등). 상세: `docs/V2_LABEL_BULK_20261222.md`.
**안전 모드(DRY_RUN) 유지** — 카페24 쓰기(재고 PUT·발송처리 POST·자동 배송완료)는 실제로 나가지 않습니다. 아날로 시스템과는 저장소·DB·서버가 분리되어 있습니다.

- 웹앱(정적): 이 저장소 루트 (`index.html`, `assets/`, `test/`) → GitHub Pages `https://ajh080808-stack.github.io/fixcon-wms/`
- Supabase: 프로젝트 `fixcon-wms` · 서울 리전 `ap-northeast-2` · ref `wakmikicathunrjqhgsa`
- 동기화 서버: AWS Lightsail 서울 `fixcon-sync` · `15.165.217.182` · `https://fixcon.analo.kr` (Caddy → 127.0.0.1:8081) · v0.4.0
- 서버 코드: `server/` (`app/`, `deploy/`, `migrations/`, `scripts/`, `tests/`)

### 주요 화면 (8탭)
① 신규·피킹(주문서 카드·펄스/딩동 알림·A4 주문서 인쇄·1차 피킹) / ② 발송 대기(체크박스 짝짓기·해제·송장 입력/수정·무송장 출고·2차 검수 패널) / ③ 완료·발송내역(검수 완료·발송됨·카페24 마감·취소, DRY_RUN 발송처리) / ④ 재고(4단계 분류 필터·썸네일·엑셀 받기·실사 조정) / ⑤ 입고·라벨(서브탭: 입고 처리 / 라벨 인쇄·초기 전환, 아이라벨 880·CL923 도면 미리보기·칸 선택) / ⑥ 고유번호·반품 / ⑦ 입출고 내역 / ⑧ 설정(알림음·계정·운영 관리·계정/권한)
- 모든 목록·주문서·인쇄물·피킹 화면에 카페24 대표 썸네일(`fc_items.image_url`, 2,776/2,776 품목).
- 최초 로그인 시 **인터랙티브 스포트라이트 투어(13단계)** 자동 시작, [사용 가이드]에서 언제든 재시작.
- 폴러가 60초 주기로 신규 주문을 읽고, 5분 주기로 활성 주문의 카페24 최신 상태를 재확인해 이미 배송중·완료·취소된 주문을 자동 마감합니다.

### 테스트
```bash
npm test                      # node test/run-all.mjs (파서·스캔·라벨 도면·시리얼 체크섬·투어 배치·취소 배지)
cd server && python3 -m pytest -q   # fixcon-sync 단위·통합 테스트 55개
```

### 2단계 산출물
- `index.html`, `assets/app.js`, `assets/config.js`, `assets/styles.css`, `assets/lib/{auth,serial,logenexcel,labels,guide,tour,categories,stockexcel,parse,cancel}.js`
- `docs/UI_UPDATE_20261221.md` — 스포트라이트 투어·라벨 도면 미리보기·개별 송장 입력/수정·분류 연동 필터·재고 엑셀 변경 정리
- `docs/V2_OPS_20261222.md` — 수동 확인·수령인 자동 짝짓기·취소 확인 배너 변경 정리(마이그레이션 004)
- `docs/V2_EDGE_20261222.md` — PACKED 송장 합치기·수정/삭제·전역 스캐너·취소/분리 엣지 보완 변경 정리(마이그레이션 005)
- `docs/V2_LABEL_BULK_20261222.md` — 재고 일괄 라벨 발급·인쇄 변경 정리(마이그레이션 006)
- `server/migrations/002_fixcon_rpcs.sql` — security definer RPC·권한 체크(`wms_has_permission`)
- `server/app/` — pollers(`cafe24-poller` 60s), ledger, outbox(`stock-outbox`), dispatch_batch, return_sync, cafe24_delivered, reconcile, wms_api, tracking, parsers, status_map, notify
- `server/scripts/backup.sh`, `server/deploy/fixcon-backup.cron` (매일 03:20 `pg_dump` → `/opt/fixcon-backup/fixcon-YYYYMMDD.sql.gz`)
- `docs/STEP2_RESULT.md` — 검증 결과·배포·커트오버 전 확인사항
- 1단계 산출물: `server/migrations/001_fixcon_schema.sql`, `cafe24_snapshot_20261221.summary.md`, `initial_load_*.json`
