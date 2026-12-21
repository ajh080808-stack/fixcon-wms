"""fixcon-sync FastAPI 앱 조립 (1단계: 기본 서버).

실행: uvicorn app.main:app --host 127.0.0.1 --port 8081
기본값은 DRY_RUN=true. .env 에서만 바꾼다.
"""
from __future__ import annotations

import contextlib
import logging
from typing import Any

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .channels.cafe24 import Cafe24Auth, Cafe24Client
from .config import Settings, load_settings
from .db.postgres import PgRepository
from .webhooks import router

log = logging.getLogger("fixcon.main")


def create_app(
    settings: Settings | None = None,
    *,
    repo: Any = None,
    http: httpx.AsyncClient | None = None,
) -> FastAPI:
    settings = settings or load_settings()
    logging.basicConfig(
        level=getattr(logging, settings.log_level, logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    log.info(
        "기동: DRY_RUN=%s workers=%s cafe24=%s mall_id=%s",
        settings.dry_run,
        settings.workers_enabled,
        settings.cafe24.enabled,
        settings.cafe24.mall_id,
    )
    if not settings.dry_run:
        log.warning("DRY_RUN=false — 실제 쇼핑몰 쓰기 요청이 나갈 수 있습니다.")

    app = FastAPI(title="fixcon-sync", version="0.1.0")
    app.include_router(router)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.wms_allowed_origins or ()),
        allow_origin_regex=r"^http://(localhost|127\.0\.0\.1):[0-9]{2,5}$",
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "apikey"],
        max_age=600,
    )
    app.state.settings = settings
    app.state.version = "0.1.0"
    app.state.oauth_states = {}
    app.state.cafe24_token = None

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

        if settings.cafe24.enabled:
            auth = Cafe24Auth(settings.cafe24, client, app.state.repo)
            app.state.cafe24_auth = auth
            app.state.cafe24_client = Cafe24Client(settings.cafe24, client, auth)
            try:
                app.state.cafe24_token = await auth.load()
            except Exception as exc:  # 토큰 조회 실패가 기동을 막지는 않는다
                log.warning("카페24 토큰 조회 실패: %s", exc)
        try:
            yield
        finally:
            await client.aclose()
            if hasattr(app.state.repo, "close"):
                await app.state.repo.close()

    app.router.lifespan_context = lifespan
    return app


app = create_app()
