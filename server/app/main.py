"""fixcon-sync FastAPI 앱 조립 (2단계: 워커·WMS API 포함).

실행: uvicorn app.main:app --host 127.0.0.1 --port 8081
기본값은 DRY_RUN=true · DISPATCH_DRY_RUN=true · FC_STOCK_PUSH_DRY_RUN=true. .env 에서만 바꾼다.

워커(설계 7-3)
  cafe24-poller      20초(첫 20초 뒤)   주문 수집(GET) → 예약·합포장 OPEN 박스·취소 해제
                     (0.8.7: order_date 창 + pay_date 입금일 창 + cancel_complete_date 창 · 창 간 order_id 중복 제거
                      · 직전 처리와 서명이 같은 주문은 자동 창 조회에서 건너뛴다)
  stock-outbox       2초(배치 10)       fc_stock_outbox → 가용 수량 PUT (기본 DRY_RUN)
  dispatch-batch     2분 재시도         막판 일괄 발송처리 잡 재개 (DRY_RUN 기본)
  return-sync        5분(첫 60초 뒤)    반품 클레임 → fc_return_queue
  cafe24-auto-delivered 30분(기본 OFF)  N30 → N40 자동 배송완료
  reconcile-daily    매일 03:30          시리얼 ↔ 카운터 ↔ 박스 바인딩 대조(읽기 전용)
  price-sync         매일 1회(기본 15분 뒤)  카페24 읽기 전용 가격 동기화(현재 판매가 + 주문 당시 가격 백필)
  catalog-sync       수동 전용(기본 OFF · 0.8.6)  [신상품·재고 가져오기] 버튼 → POST /wms/catalog/sync 를 누를 때만
                     카페24 신상품·신규 옵션 반영(fc_items insert-only) + 재고 수량 스냅샷(cafe24_qty) 갱신
                     (FC_CATALOG_SYNC_AUTO_ENABLED=true 일 때만 10분 자동 주기 · 기본 false)
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
from typing import Any

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .cafe24_delivered import Cafe24AutoDelivered
from .catalog_sync import CatalogSyncWorker
from .channels.cafe24 import Cafe24Auth, Cafe24Client
from .config import Settings, load_settings
from .db.postgres import PgRepository
from .dispatch_batch import DispatchBatchService, DispatchRetryWorker
from .ledger import Ledger
from .models import LogEntry
from .notify import Alerter
from .outbox import StockOutboxWorker
from .pollers import Cafe24Poller
from .price_sync import PriceSyncWorker
from .reconcile import ReconcileWorker
from .return_sync import ReturnSyncWorker
from .webhooks import router
from .wms_api import router as wms_router

log = logging.getLogger("fixcon.main")

VERSION = "0.8.7"


def create_app(
    settings: Settings | None = None,
    *,
    repo: Any = None,
    http: httpx.AsyncClient | None = None,
    start_workers: bool | None = None,
) -> FastAPI:
    settings = settings or load_settings()
    logging.basicConfig(
        level=getattr(logging, settings.log_level, logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    log.info(
        "기동: DRY_RUN=%s workers=%s cafe24=%s mall_id=%s dispatch_dry_run=%s stock_push_dry_run=%s",
        settings.dry_run, settings.workers_enabled, settings.cafe24.enabled,
        settings.cafe24.mall_id, settings.dispatch_dry_run, settings.fc_stock_push_dry_run,
    )
    if not settings.dry_run:
        log.warning("DRY_RUN=false — 실제 쇼핑몰 쓰기 요청이 나갈 수 있습니다.")
    if not settings.dispatch_dry_run:
        log.warning("DISPATCH_DRY_RUN=false — 카페24 발송처리 POST 가 실제로 나갑니다.")
    if not settings.fc_stock_push_dry_run:
        log.warning("FC_STOCK_PUSH_DRY_RUN=false — 카페24 재고 PUT 이 실제로 나갑니다.")

    app = FastAPI(title="fixcon-sync", version=VERSION)
    app.include_router(router)
    app.include_router(wms_router)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.wms_allowed_origins or ()),
        allow_origin_regex=r"^http://(localhost|127\.0\.0\.1):[0-9]{2,5}$",
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "apikey"],
        max_age=600,
    )
    app.state.settings = settings
    app.state.version = VERSION
    app.state.oauth_states = {}
    app.state.cafe24_token = None
    app.state.workers_started = []
    app.state.tasks = []
    app.state.last_poll = None
    app.state.poller = None
    app.state.outbox_worker = None
    app.state.dispatch = None
    app.state.dispatch_retry = None
    app.state.return_sync = None
    app.state.reconcile = None
    app.state.price_sync = None
    app.state.catalog_sync = None
    app.state.catalog_sync_lock = asyncio.Lock()  # v0.8.4: POST /wms/catalog/sync 중복 동시 실행 방지
    app.state.cafe24_auto_delivered = None
    app.state.cafe24_client = None

    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):
        client = http or httpx.AsyncClient(timeout=30.0)
        app.state.http = client
        if repo is not None:
            app.state.repo = repo
            if hasattr(repo, "connect"):
                await repo.connect()
        else:
            pg = PgRepository(settings.database_url)
            await pg.connect()
            app.state.repo = pg

        alerter = Alerter(
            telegram_token=settings.alert_telegram_token,
            telegram_chat_id=settings.alert_telegram_chat_id,
            webhook_url=settings.alert_webhook_url,
            http=client,
        )
        app.state.alerter = alerter

        cafe24_client = None
        if settings.cafe24.enabled:
            auth = Cafe24Auth(settings.cafe24, client, app.state.repo)
            cafe24_client = Cafe24Client(settings.cafe24, client, auth)
            app.state.cafe24_auth = auth
            app.state.cafe24_client = cafe24_client
            try:
                app.state.cafe24_token = await auth.load()
            except Exception as exc:
                log.warning("카페24 토큰 조회 실패: %s", exc)

        ledger = Ledger(app.state.repo, settings)
        app.state.ledger = ledger
        poller = Cafe24Poller(cafe24_client, ledger, app.state.repo, settings, alerter=alerter) if cafe24_client else None
        app.state.poller = poller
        outbox_worker = StockOutboxWorker(app.state.repo, settings, cafe24_client, alerter=alerter)
        app.state.outbox_worker = outbox_worker
        dispatch = DispatchBatchService(app.state.repo, settings, cafe24_client, alerter=alerter)
        app.state.dispatch = dispatch
        dispatch_retry = DispatchRetryWorker(dispatch, app.state.repo, settings)
        app.state.dispatch_retry = dispatch_retry
        return_sync = ReturnSyncWorker(cafe24_client, app.state.repo, settings, alerter=alerter) if cafe24_client else None
        app.state.return_sync = return_sync
        reconcile = ReconcileWorker(app.state.repo, settings, alerter=alerter)
        app.state.reconcile = reconcile
        price_sync = PriceSyncWorker(cafe24_client, app.state.repo, settings, alerter=alerter) if cafe24_client else None
        app.state.price_sync = price_sync
        catalog_sync = (
            CatalogSyncWorker(cafe24_client, app.state.repo, settings, alerter=alerter)
            if cafe24_client is not None and bool(getattr(settings, "fc_catalog_sync_enabled", True))
            else None
        )
        app.state.catalog_sync = catalog_sync
        auto_delivered = (
            Cafe24AutoDelivered(cafe24_client, app.state.repo, settings, http=client, alerter=alerter)
            if cafe24_client is not None else None
        )
        app.state.cafe24_auto_delivered = auto_delivered

        tasks: list[asyncio.Task] = []
        started: list[str] = []
        should_start = settings.workers_enabled if start_workers is None else start_workers
        if should_start:
            if poller is not None:
                tasks.append(asyncio.create_task(poller.run(), name="cafe24-poller"))
                started.append("cafe24-poller")
            if cafe24_client is not None:
                tasks.append(asyncio.create_task(outbox_worker.run(), name="stock-outbox"))
                started.append("stock-outbox")
                # v0.7.0(v2.9): 실제 전송(DISPATCH_DRY_RUN=false)에서는 사용자 확인 버튼만 전송한다.
                # 백그라운드 재시도(dispatch-batch)는 DRY_RUN 이거나 DISPATCH_AUTO_RETRY_ENABLED=true 일 때만 기동.
                if settings.dispatch_dry_run or bool(getattr(settings, "dispatch_auto_retry_enabled", False)):
                    tasks.append(asyncio.create_task(dispatch_retry.run(), name="dispatch-retry"))
                    started.append("dispatch-batch")
                if return_sync is not None:
                    tasks.append(asyncio.create_task(return_sync.run(), name="return-sync"))
                    started.append("return-sync")
                if auto_delivered is not None and auto_delivered.enabled:
                    tasks.append(asyncio.create_task(auto_delivered.run(), name="cafe24-auto-delivered"))
                    started.append("cafe24-auto-delivered")
            tasks.append(asyncio.create_task(reconcile.run(), name="reconcile-daily"))
            started.append("reconcile-daily")
            if price_sync is not None:
                tasks.append(asyncio.create_task(price_sync.run(), name="price-sync"))
                started.append("price-sync")
            # v0.8.6(Disk IO): catalog-sync 는 수동 전용 — 워커 인스턴스는 POST /wms/catalog/sync · GET /wms/catalog/status
            #   용으로 항상 만들어 두고(app.state.catalog_sync), 백그라운드 주기 task 는 auto_enabled=true 일 때만 돌린다.
            if catalog_sync is not None and bool(getattr(settings, "fc_catalog_sync_auto_enabled", False)):
                tasks.append(asyncio.create_task(catalog_sync.run(), name="catalog-sync"))
                started.append("catalog-sync")
        app.state.tasks = tasks
        app.state.workers_started = started
        if not started:
            log.warning("워커가 기동되지 않았습니다(workers_enabled=%s)", should_start)

        try:
            await app.state.repo.log(
                LogEntry(direction="SYSTEM", action="SERVER_START", status="OK",
                         message=f"version={VERSION} dry_run={settings.dry_run} dispatch_dry_run={settings.dispatch_dry_run} "
                                 f"stock_push_dry_run={settings.fc_stock_push_dry_run} workers={started}")
            )
        except Exception:
            log.warning("SERVER_START 로그 기록 실패")

        try:
            yield
        finally:
            for worker in (poller, auto_delivered):
                if worker is not None and hasattr(worker, "stop"):
                    with contextlib.suppress(Exception):
                        await worker.stop()
            for worker in (outbox_worker, dispatch_retry, return_sync, reconcile, price_sync, catalog_sync):
                if worker is not None and hasattr(worker, "stop"):
                    with contextlib.suppress(Exception):
                        await worker.stop()
            for task in tasks:
                task.cancel()
            for task in tasks:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
            if hasattr(app.state.repo, "close"):
                with contextlib.suppress(Exception):
                    await app.state.repo.close()
            with contextlib.suppress(Exception):
                await client.aclose()

    app.router.lifespan_context = lifespan
    return app


app = create_app()
