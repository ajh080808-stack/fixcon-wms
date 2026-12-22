# fixcon-sync (픽스콘 도매 WMS 연동 서버)

픽스콘 카페24 본점(`jyl0403`) 전용 연동 서버. 아날로(`analo-sync`, `sync.analo.kr`, `52.79.43.204`)와 완전히 별도다.

- 서버: AWS Lightsail `fixcon-sync` · `15.165.217.182` · Ubuntu 24.04 · 1GB RAM / 2 vCPU / 40GB
- 도메인: `https://fixcon.analo.kr` (Caddy HTTPS → `127.0.0.1:8081`)
- 경로: `/opt/fixcon-sync/server` · systemd `fixcon-sync.service` · venv `.venv`
- DB: Supabase `fixcon-wms` (`wakmikicathunrjqhgsa`, ap-northeast-2)
- 저장소: `ajh080808-stack/fixcon-wms` (이 디렉터리는 `server/` 로 커밋)

## 2단계 범위 (2026-12-21 · v0.2.0)

- **워커 6종** (FastAPI lifespan 에서 기동):
  - `cafe24-poller` — 60초 간격 주문 수집(GET) + 최근 24시간 취소 감지 → 재고 예약 → 배송사 분류(`0004` 로젠 / `9997` 퀵 / 방문 수령 / 픽스콘 / `당일 추가 주문`) → 같은 거래처 OPEN 박스 1개 자동 합포장, 모호하면 보류 → 취소 시 UNPICK_REQUESTED 경고
  - `stock-outbox` — 2초 루프, 재고 push 아웃박스 (DRY_RUN 이면 DONE 기록만, `last_pushed_qty` 미갱신)
  - `dispatch-batch` — 카페24 발송처리 잡 처리 + 2분 재시도 워커 (DRY_RUN 이면 SKIPPED)
  - `return-sync` — 5분, R40/R10/R00/R30 최근 14일 반품 클레임 → `fc_return_queue`
  - `cafe24-delivered` — 기본 비활성(`CAFE24_AUTO_DELIVERED_ENABLED=false`), DRY_RUN, 배송완료 N30→shipped(SHIPPED)→N40
  - `reconcile-daily` — 매일 03:30 재고 정합성 점검
  - `price-sync` — v0.6.0(007): 매일 1회(기본 15분 뒤) 카페24 읽기 전용 가격 동기화 — 현재 판매가(`product.price + variant.additional_amount` → `fc_items.current_price`) + 가격 없는 주문 품목 백필(`fc_order_items.unit_price/option_price/payment_price`)
- **주문 수집 가격 저장 (v0.6.0·007)** — `Cafe24Poller` 가 읽는 카페24 주문 품목의 `product_price`·`option_price`·`payment_amount` → `fc_order_items.unit_price`·`option_price`·`payment_price`
- **CLI 가격 백필 (읽기 전용 GET)** — `python -m app.cli sync-prices` · `python -m app.cli backfill-order-prices [--all] [--limit N]
- **WMS API** (Supabase JWT 검증 + `user_permissions`):
  `POST /wms/dispatch/batch` · `POST /wms/dispatch/shipment` · `GET /wms/dispatch/jobs` · `GET /wms/dispatch/jobs/{id}` · `POST /wms/dispatch/jobs/{id}/retry` · `POST /wms/initial-load`(admin) · `POST /wms/orders/refresh` · `POST /wms/returns/sync` · `POST /wms/box/reconcile`
- `GET /health` — 워커 기동 여부·마지막 폴링·outbox/발송 큐·자동 배송완료 상태까지 확장
- **백업**: `/etc/cron.d/fixcon-backup` 매일 03:20 → `/opt/fixcon-backup/fixcon-YYYYMMDD.sql.gz` (`scripts/backup.sh`, pg_dump 17, 7일 + 일요일 28일 보관, `deploy/fixcon-backup.cron`)
- **테스트**: `python3 -m pytest -q` (65 tests) · `tests/test_rpc_smoke.sql`·`tests/test_v2_*_smoke.sql`(DB RPC 롤백 스모크, 007 은 `test_v2_preprinted_price_smoke.sql`)
- 1단계: `GET /cafe24/oauth/start|callback`, `POST /cafe24/webhooks`, CLI `probe` / `initial-load`

## 환경변수 (.env, 600)

`DATABASE_URL`, `DRY_RUN=true`, `DISPATCH_DRY_RUN=true`, `FC_STOCK_PUSH_DRY_RUN=true`, `CAFE24_AUTO_DELIVERED_ENABLED=false`, `CAFE24_AUTO_DELIVERED_DRY_RUN=true`, `CAFE24_*`, `WMS_SUPABASE_URL`, `WMS_SUPABASE_ANON_KEY`(publishable), `WMS_SUPABASE_SECRET_KEY`(secret, 서버 전용), `WMS_ALLOWED_ORIGINS`, `FC_OUTBOX_INTERVAL_SEC`, `FC_RETURN_SYNC_INTERVAL_SEC`, `DISPATCH_RETRY_INTERVAL_SEC` 등. 값은 서버 `.env` 에만 둔다.

## 운영 명령

```bash
sudo systemctl status fixcon-sync --no-pager
sudo journalctl -u fixcon-sync -f
curl -s https://fixcon.analo.kr/health | python3 -m json.tool
cd /opt/fixcon-sync/server && . .venv/bin/activate && python -m app.cli probe
/opt/fixcon-sync/server/scripts/backup.sh     # 수동 백업
cat /var/log/fixcon-backup.log
```
