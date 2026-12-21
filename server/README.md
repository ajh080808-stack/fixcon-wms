# fixcon-sync (픽스콘 도매 WMS 연동 서버)

픽스콘 카페24 본점(`jyl0403`) 전용 연동 서버. 아날로(`analo-sync`, `sync.analo.kr`, `52.79.43.204`)와 완전히 별도다.

- 서버: AWS Lightsail `fixcon-sync` · `15.165.217.182` · Ubuntu 24.04 · 1GB RAM / 2 vCPU / 40GB
- 도메인: `https://fixcon.analo.kr` (Caddy HTTPS → `127.0.0.1:8081`)
- 경로: `/opt/fixcon-sync/server` · systemd `fixcon-sync.service` · venv `.venv`
- DB: Supabase `fixcon-wms` (`wakmikicathunrjqhgsa`, ap-northeast-2)
- 저장소: `ajh080808-stack/fixcon-wms` (이 디렉터리는 `server/` 로 커밋)

## 1단계 범위 (2026-12-21)

- `GET /health` — 기본 상태(설정·토큰 로드·DB 연결)
- `GET /cafe24/oauth/start`, `GET /cafe24/oauth/callback` — 카페24 OAuth(Authorization Code) → `oauth_tokens` 저장
- `POST /cafe24/webhooks` — `X-API-Key`(웹훅 인증정보) 검증 후 `sync_logs` 기록
- CLI: `python -m app.cli probe` (카페24 읽기 전용 수집), `python -m app.cli initial-load --dry-run|--apply`
- 워커(폴러·아웃박스·합포장·발송처리)는 2단계부터.

## 환경변수 (.env, 600)

`DATABASE_URL`, `DRY_RUN=true`, `CAFE24_*`, `WMS_SUPABASE_URL`, `WMS_SUPABASE_ANON_KEY`(publishable), `WMS_SUPABASE_SECRET_KEY`(secret, 서버 전용), `WMS_ALLOWED_ORIGINS`, `DISPATCH_DRY_RUN=true`, `FC_STOCK_PUSH_DRY_RUN=true`, `FC_*` 등. 값은 서버 `.env` 에만 둔다.

## 운영 명령

```bash
sudo systemctl status fixcon-sync --no-pager
sudo journalctl -u fixcon-sync -f
curl -s https://fixcon.analo.kr/health | python3 -m json.tool
cd /opt/fixcon-sync/server && . .venv/bin/activate && python -m app.cli probe
```
