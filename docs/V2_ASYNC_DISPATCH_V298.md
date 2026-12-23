# v2.9.8 — 카페24 일괄 전송 비동기 잡 + 진행률 폴링 + Caddy 300s (2026-12-23)

## 배경
2026-12-23 18:55 job 16(47묶음·56장)은 카페24 `POST /api/v2/admin/orders/{id}/shipments` 56/56 HTTP 201 로
전부 성공했으나, 서버가 동기 순차 처리(`91.6초`)로 응답을 붙잡고 있어 Caddy 업스트림 `read_timeout 60s`에
걸려 `504`(CORS 헤더 없음) → Chrome 은 `TypeError: Failed to fetch` 만 표시했다.
진단: `work/fixcon-wms/evidence/2026-12-23-dispatch-job16-failed-to-fetch-diagnosis.md`

## 변경
### 서버 — fixcon-sync 0.8.0
- `wms_api.py`: `POST /wms/dispatch/batch` · `/wms/dispatch/shipment` · `/wms/dispatch/jobs/{id}/retry` ·
  `/wms/box/reconcile` 를 `background=True` 로 전환. 요청 즉시
  `{ok:true, job_id, status:"QUEUED", started:true, shipment_count, order_count, dry_run}` 반환 후
  실행은 백그라운드 태스크(`dispatch-job-{id}` / `dispatch-retry-{id}`)가 맡는다.
- `dispatch_batch.py`: `_spawn_job()` + 완료 콜백(예외 로깅). `confirmed: true` 이중 가드, `confirmed_at` 승인 기록,
  `DISPATCH_DRY_RUN=false` 실발송, `DISPATCH_AUTO_RETRY_ENABLED=false`(자동 재시도 워커 미기동) 그대로.
- `main.py`: `VERSION = "0.8.0"`.
- 안전장치 유지: `FC_STOCK_PUSH_DRY_RUN=true`, `CAFE24_AUTO_DELIVERED_ENABLED=false`, `CAFE24_POLL_INTERVAL_SEC=20`.

### Caddy — 60s → 300s
- `/etc/caddy/Caddyfile` · `server/deploy/Caddyfile` 의 `fixcon.analo.kr` 블록만
  `read_timeout 300s`, `write_timeout 300s` (다른 사이트 설정 없음·무변경).
- `caddy validate` → Valid, `systemctl reload caddy`.
- 백업: `/etc/caddy/Caddyfile.bak.20261223-v298`.

### 프론트 — v2.9.8 (`?v=20261223l`)
- `assets/lib/dispatchprogress.js` (신규, 순수 함수): 잡 상세 응답 → 진행률 통계/문구/결과 객체, `isNetworkError`.
- `assets/app.js`:
  - 확인 모달 `[확인 후 실제 카페24 전송]` → POST 응답의 `job_id` 로 `GET /wms/dispatch/jobs/{job_id}` **1.5초 폴링**.
    진행 바 + **`전송 중… 12 / 56장 (성공 12 · 실패 0)`** 실시간 표시.
    `DONE` / `PARTIAL` / `FAILED` 도착 시 `showDispatchResult` + 발송 대기 목록 갱신.
  - 재전송 모달(`/retry`)도 같은 폴링 경로 사용.
  - POST·폴링 중 `TypeError(Failed to fetch)` → 겁주는 영문 대신 `전송 결과를 확인 중입니다…` 안내.
    `GET /wms/dispatch/jobs?limit=1` 로 방금 만든 잡을 찾아 이어서 폴링하거나, 없으면
    "[카페24 발송처리 잡]에서 확인, 다시 누르지 마세요" 안내.
  - `api()` 가 401 을 받으면 `sb.auth.refreshSession()` **1회** 시도 후 같은 요청을 한 번만 재호출.
    (`/wms/dispatch/**` 401 은 인증 단계 거절 = 잡 미생성 확정이라 재호출 안전)
- `assets/styles.css`: `.dispatch-progress`(다크 진행률 블록·스피너·진행 바) 추가.
- `assets/config.js` `version: '2.9.8'`, `index.html` `styles.css?v=20261223l` / `app.js?v=20261223l`.

## 검증
- `pytest`: 로컬·원격 80 passed (비동기 `background=True` 즉시 반환 테스트, API 비동기 접수·재시도·잡 상세 조회 추가).
- `node test/run-all.mjs`: 전체 통과 (`dispatch-async-test.mjs` 신규 — RUNNING 12/56 → DONE 56/56, 401 갱신, 300s 정적 검증).
- Playwright 라우트 모킹 UI 검증(`tools/ui_verify_v298_dispatch.py`, report `evidence/v298_ui_verify_report.json`):
  - A 정상: POST → `QUEUED` → 폴링 간격 1507/1505/1506ms, `RUNNING 12 → 12 → 30 → DONE`, 진행률 문구·바 21%,
    결과 모달(잡 98 · 처리 56 · 성공 56 · DONE). 스크린샷 `evidence/v298-dispatch-progress.png`.
  - B Failed to fetch → `전송 결과를 확인 중입니다…` → `jobs?limit=1`(잡 99) 복구 폴링 → DONE 56/56. 영문 노출 0.
  - C Failed to fetch + 최근 잡 없음 → 확인 중 안내 + 취소 가능.
  - D 첫 POST 401 → refreshSession 1회 → 새 토큰 재호출 → 잡 100 DONE.
  - 실제 카페24 POST 는 0건(모든 `/wms/dispatch/**` 모킹 응답).
- 배포 확인: `https://fixcon.analo.kr/health` → `version 0.8.0`, `db_ok true`, `dispatch.dry_run false`,
  `auto_retry_enabled false`, `confirm_required true`, `workers_started` 에 `dispatch-batch` 없음,
  Caddy admin config `read_timeout/write_timeout = 300s`.
