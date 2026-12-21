# fixcon-wms

픽스콘 도매 전용 바코드 입출고·합포장 검수 웹앱 저장소입니다.

- 아날로 운영 시스템(`analo-wms`, `analo-sync`)과 저장소·데이터베이스·서버를 완전히 분리합니다.
- 카페24 픽스콘 본점(`jyl0403`) 단독 연동입니다.
- 재고 기준은 개별 고유번호(시리얼) 원장이고, 금액·가격을 바꾸는 기능은 두지 않습니다.

## 상태 (2026-12-21 · 2단계 완료)

**2단계 완료** — 웹앱 UI 8탭 + 온보딩/사용 가이드, `fixcon-sync` 워커 5종·WMS API·백업 cron. **안전 모드(DRY_RUN) 유지** — 카페24 쓰기(재고 PUT·발송처리 POST·자동 배송완료)는 실제로 나가지 않습니다.

- 웹앱(정적): 이 저장소 루트 (`index.html`, `assets/`, `test/`) → GitHub Pages `https://ajh080808-stack.github.io/fixcon-wms/`
- Supabase: 프로젝트 `fixcon-wms` · 서울 리전 `ap-northeast-2` · ref `wakmikicathunrjqhgsa`
- 동기화 서버: AWS Lightsail 서울 `fixcon-sync` · `15.165.217.182` · `https://fixcon.analo.kr` (Caddy → 127.0.0.1:8081)
- 서버 코드: `server/` (`app/`, `deploy/`, `migrations/`, `scripts/`, `tests/`)

### 주요 화면 (8탭)
출고 검수(합포장 박스·스캔) / 입고 / 라벨 인쇄(아이라벨 880·CL923·열전사 40×20·50×30·60×40, 초기 벌크 부착 진척) / 재고 / 고유번호·반품 / 입출고 내역 / 계정·권한 / 설정
- 최초 로그인 시 **인터랙티브 스포트라이트 투어**(11단계: 탭 → 입고 분류/발급 → 라벨 도면 미리보기·칸 선택 → 출고 KPI/로젠 엑셀/박스 스캔/일괄 발송 → 고유번호·반품 스캔 → 가이드 안내) 1회 자동 시작. 실제 화면 요소를 어두운 오버레이 위로 뚫어 강조하고 말풍선 카드·"여기 눌러 보세요" 포인터로 안내하며, 강조된 곳을 직접 눌러도 다음 단계로 넘어갑니다(투어 중 DB 변경 0 — 클릭을 캡처 단계에서 가로챔). 모바일 390px 자동 배치·하단 고정 카드 fallback.
- 상단 헤더·모바일 더보기의 **사용 가이드**에서 탭별 조작법·예외 대처 상시 열람 + **"🎯 화면 짚어주는 투어 다시 시작"** 버튼.
- **라벨 도면 미리보기·칸 선택**: 라벨 인쇄 탭 상단 버튼으로 입고·배치 생성 전에도 아이라벨 880(280칸)·CL923(230칸) 도면을 눈으로 보고 칸을 눌러 시작 칸을 고릅니다(샘플 고유번호 · DB 기록 없음 · 닫으면 규격/시작 칸이 라벨 인쇄에 반영).
- **개별 송장 입력/수정**: 출고 검수 박스 카드(`송장 입력`/`송장 수정`)와 스캔 모달 상단 메타(`송장 미입력` 옆 버튼)에서 OPEN 박스 1개의 송장번호를 숫자 8~14자리 검증 후 `fc_issue_tracking` 1건으로 즉시 반영. OPEN 박스는 기존 송장을 새 번호로 교체할 수 있음.
- **재고 분류 연동 필터**: 픽스콘 쇼핑몰 `fc_categories` 트리 그대로 대분류 → 중분류 → 소분류 → 세분류 연동 드롭다운(재고·입고 탭). 상위 분류를 고르면 하위만 열리고, 고른 분류(하위 전체) 품목만 즉시 조회.
- **재고 엑셀 받기**: 현재 필터 결과(또는 전체)를 `픽스콘_재고_YYYY-MM-DD.xlsx`(16열: 대분류·중분류·소분류·세분류·SKU·카페24 상품명·옵션·전환상태·가용수량·예약수량·박스작업중·미부착·창고시리얼·총실물·폐기·마지막 카페24동기화)로 내려받음.

### 테스트
```bash
npm test                      # node test/run-all.mjs (파서·로젠 엑셀·스캔·라벨 도면·시리얼 체크섬)
cd server && python3 -m pytest -q   # fixcon-sync 단위·통합 테스트 49개
```

### 2단계 산출물
- `index.html`, `assets/app.js`, `assets/config.js`, `assets/styles.css`, `assets/lib/{auth,serial,logenexcel,labels,guide,tour,categories,stockexcel,parse}.js`
- `docs/UI_UPDATE_20261221.md` — 스포트라이트 투어·라벨 도면 미리보기·개별 송장 입력/수정·분류 연동 필터·재고 엑셀 변경 정리
- `server/migrations/002_fixcon_rpcs.sql` — security definer RPC·권한 체크(`wms_has_permission`)
- `server/app/` — pollers(`cafe24-poller` 60s), ledger, outbox(`stock-outbox`), dispatch_batch, return_sync, cafe24_delivered, reconcile, wms_api, tracking, parsers, status_map, notify
- `server/scripts/backup.sh`, `server/deploy/fixcon-backup.cron` (매일 03:20 `pg_dump` → `/opt/fixcon-backup/fixcon-YYYYMMDD.sql.gz`)
- `docs/STEP2_RESULT.md` — 검증 결과·배포·커트오버 전 확인사항
- 1단계 산출물: `server/migrations/001_fixcon_schema.sql`, `cafe24_snapshot_20261221.summary.md`, `initial_load_*.json`
