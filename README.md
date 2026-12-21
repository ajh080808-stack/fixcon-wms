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
- 최초 로그인 시 4단계 튜토리얼 1회 자동 팝업, 상단 헤더·모바일 더보기의 **사용 가이드**에서 탭별 조작법·예외 대처 상시 열람.

### 테스트
```bash
npm test                      # node test/run-all.mjs (파서·로젠 엑셀·스캔·라벨 도면·시리얼 체크섬)
cd server && python3 -m pytest -q   # fixcon-sync 단위·통합 테스트 49개
```

### 2단계 산출물
- `index.html`, `assets/app.js`, `assets/config.js`, `assets/styles.css`, `assets/lib/{auth,serial,logenexcel,labels,guide,parse}.js`
- `server/migrations/002_fixcon_rpcs.sql` — security definer RPC·권한 체크(`wms_has_permission`)
- `server/app/` — pollers(`cafe24-poller` 60s), ledger, outbox(`stock-outbox`), dispatch_batch, return_sync, cafe24_delivered, reconcile, wms_api, tracking, parsers, status_map, notify
- `server/scripts/backup.sh`, `server/deploy/fixcon-backup.cron` (매일 03:20 `pg_dump` → `/opt/fixcon-backup/fixcon-YYYYMMDD.sql.gz`)
- `docs/STEP2_RESULT.md` — 검증 결과·배포·커트오버 전 확인사항
- 1단계 산출물: `server/migrations/001_fixcon_schema.sql`, `cafe24_snapshot_20261221.summary.md`, `initial_load_*.json`
