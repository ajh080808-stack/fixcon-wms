"""fixcon-sync 환경설정.

원칙
- DRY_RUN 기본값은 반드시 True. 이 값을 False 로 바꾸는 순간이 실제로 카페24에 쓰기를 보내는 순간이다.
- 값이 비어 있는 채널은 기동하지 않는다(자격증명 없이 도는 워커는 사고만 만든다).
- 픽스콘 전용 값만 둔다. 아날로(analo) URL·키를 넣지 않는다.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def _env_bool(name: str, default: bool) -> bool:
    raw = _env(name)
    if raw == "":
        return default
    return raw.lower() in {"1", "true", "yes", "y", "on"}


def _env_int(name: str, default: int) -> int:
    raw = _env(name)
    if raw == "":
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    raw = _env(name)
    if raw == "":
        return default
    try:
        return float(raw)
    except ValueError:
        return default


@dataclass(slots=True)
class Cafe24Settings:
    store_id: str = "FIXCON_CAFE24"
    mall_id: str = ""
    client_id: str = ""
    client_secret: str = ""
    shop_no: int = 1
    redirect_uri: str = "https://fixcon.analo.kr/cafe24/oauth/callback"
    webhook_verification_code: str = ""
    poll_interval_sec: int = 20
    poll_lookback_min: int = 30
    # 0.8.7: 입금일(pay_date) 창 — 주문일 창 밖에서 뒤늦게 입금된 주문을 20초 안에 반영한다. 0이면 비활성.
    pay_lookback_min: int = 30
    cancel_lookback_min: int = 1440
    api_version: str = ""
    # 카페24 Admin API 는 Leaky Bucket(용량 40, 초당 2회 감소) + 10분 3,000회/600초 쿼터.
    # 초당 2회 이하로 페이싱한다(기본 2.0).
    max_rps: float = 2.0

    @property
    def enabled(self) -> bool:
        return bool(self.mall_id and self.client_id and self.client_secret)

    @property
    def base_url(self) -> str:
        return f"https://{self.mall_id}.cafe24api.com/api/v2"


@dataclass(slots=True)
class Settings:
    database_url: str = ""
    dry_run: bool = True
    workers_enabled: bool = True
    log_level: str = "INFO"
    host: str = "127.0.0.1"
    port: int = 8081

    admin_token: str = ""

    alert_telegram_token: str = ""
    alert_telegram_chat_id: str = ""
    alert_webhook_url: str = ""

    # WMS 웹(정적 페이지) → fixcon-sync 서버 호출. Supabase 로그인 JWT 검증 + DB 권한 확인.
    wms_supabase_url: str = ""
    wms_supabase_anon_key: str = ""
    wms_supabase_secret_key: str = ""
    wms_allowed_origins: tuple[str, ...] = ("https://ajh080808-stack.github.io",)

    # 발송처리
    dispatch_enabled: bool = True
    dispatch_dry_run: bool = True
    # v0.7.0(v2.9): 실제 전송(DISPATCH_DRY_RUN=false)에서는 백그라운드 재시도 워커가 자동으로 잡을 이어서
    # 보내지 않는다. 오직 웹앱 [카페24 송장번호 일괄 전송] → 확인 모달(confirmed=true) 승인 요청만 전송한다.
    # 자동 재개가 꼭 필요하면 이 값을 true 로 켠다(기본 false).
    dispatch_auto_retry_enabled: bool = False
    dispatch_retry_interval_sec: int = 120
    dispatch_max_attempts: int = 5
    dispatch_shipping_status: str = "shipping"
    dispatch_shipping_company_code: str = "0004"

    # 재고 push
    fc_stock_push_dry_run: bool = True
    fc_stock_drop_block_from: int = 5
    fc_stock_drop_block_delta: int = 10
    fc_outbox_interval_sec: int = 2
    fc_outbox_batch: int = 10
    fc_outbox_max_attempts: int = 5
    fc_outbox_max_backoff_sec: int = 300

    # 워커 주기·초기 지연
    worker_initial_delay_sec: int = 20
    fc_return_sync_interval_sec: int = 300
    fc_reconcile_hour: int = 3
    fc_reconcile_minute: int = 30
    fc_reconcile_initial_delay_sec: int = 600

    # 카페24 자동 배송완료 (N30 -> N40)
    cafe24_auto_delivered_enabled: bool = False
    cafe24_auto_delivered_dry_run: bool = True
    cafe24_auto_delivered_interval_sec: int = 1800
    cafe24_auto_delivered_max_age_days: int = 21
    cafe24_auto_delivered_grace_min: int = 120
    cafe24_auto_delivered_logen_code: str = "0004"

    # v2: 활성 주문 카페24 상태 주기 재조회(자동 마감)
    fc_active_recheck_interval_sec: int = 300
    fc_active_recheck_limit: int = 20
    fc_active_recheck_stale_sec: int = 300

    # v0.6.0(007): 현재 판매가·주문 당시 가격 동기화(카페24 읽기 전용) — 기본 일 1회
    fc_price_sync_interval_sec: int = 86400
    fc_price_sync_initial_delay_sec: int = 900

    # v0.8.2: 카페24 본점 신상품·신규 옵션 동기화(읽기 전용 GET → fc_items/fc_item_stock insert-only)
    # v0.8.6(2026-12-31): 수동 전용 — [신상품·재고 가져오기] 버튼(POST /wms/catalog/sync)을 누를 때만 돈다.
    #   fc_catalog_sync_enabled: 수동 API 포함 기능 사용 여부(워커 인스턴스 생성)
    #   fc_catalog_sync_auto_enabled: 백그라운드 자동 주기(기본 OFF · 켤 때만 FC_CATALOG_SYNC_INTERVAL_SEC 마다)
    fc_catalog_sync_enabled: bool = True
    fc_catalog_sync_auto_enabled: bool = False
    fc_catalog_sync_interval_sec: int = 600
    fc_catalog_sync_initial_delay_sec: int = 30

    # 합포장·마감시각 (v1 호환 값 · v2 는 자동 합포장을 쓰지 않는다)
    fc_merge_auto: bool = False
    fc_cutoff_hour: int = 19

    cafe24: Cafe24Settings = field(default_factory=Cafe24Settings)

    @property
    def alerts_enabled(self) -> bool:
        return bool(self.alert_telegram_token and self.alert_telegram_chat_id) or bool(
            self.alert_webhook_url
        )


def load_env_file(path: str | Path = ".env") -> None:
    try:
        from dotenv import load_dotenv  # type: ignore
    except Exception:  # pragma: no cover
        return
    if Path(path).exists():
        load_dotenv(path, override=False)


def load_settings(env_file: str | Path = ".env") -> Settings:
    load_env_file(env_file)
    cafe24 = Cafe24Settings(
        store_id=_env("CAFE24_STORE_ID", "FIXCON_CAFE24"),
        mall_id=_env("CAFE24_MALL_ID"),
        client_id=_env("CAFE24_CLIENT_ID"),
        client_secret=_env("CAFE24_CLIENT_SECRET"),
        shop_no=_env_int("CAFE24_SHOP_NO", 1),
        redirect_uri=_env("CAFE24_REDIRECT_URI", "https://fixcon.analo.kr/cafe24/oauth/callback"),
        webhook_verification_code=_env("CAFE24_WEBHOOK_VERIFICATION_CODE"),
        poll_interval_sec=_env_int("CAFE24_POLL_INTERVAL_SEC", 20),
        poll_lookback_min=_env_int("CAFE24_POLL_LOOKBACK_MIN", 30),
        pay_lookback_min=_env_int("CAFE24_PAY_LOOKBACK_MIN", 30),
        cancel_lookback_min=_env_int("CAFE24_CANCEL_LOOKBACK_MIN", 1440),
        api_version=_env("CAFE24_API_VERSION", ""),
        max_rps=_env_float("CAFE24_MAX_RPS", 2.0),
    )
    return Settings(
        database_url=_env("DATABASE_URL"),
        dry_run=_env_bool("DRY_RUN", True),
        workers_enabled=_env_bool("WORKERS_ENABLED", True),
        log_level=_env("LOG_LEVEL", "INFO").upper(),
        host=_env("HOST", "127.0.0.1"),
        port=_env_int("PORT", 8081),
        admin_token=_env("ADMIN_TOKEN"),
        alert_telegram_token=_env("ALERT_TELEGRAM_BOT_TOKEN"),
        alert_telegram_chat_id=_env("ALERT_TELEGRAM_CHAT_ID"),
        alert_webhook_url=_env("ALERT_WEBHOOK_URL"),
        wms_supabase_url=_env("WMS_SUPABASE_URL").rstrip("/"),
        wms_supabase_anon_key=_env("WMS_SUPABASE_ANON_KEY"),
        wms_supabase_secret_key=_env("WMS_SUPABASE_SECRET_KEY"),
        wms_allowed_origins=tuple(
            x.strip()
            for x in _env("WMS_ALLOWED_ORIGINS", "https://ajh080808-stack.github.io").split(",")
            if x.strip()
        ),
        dispatch_enabled=_env_bool("DISPATCH_ENABLED", True),
        dispatch_dry_run=_env_bool("DISPATCH_DRY_RUN", True),
        dispatch_auto_retry_enabled=_env_bool("DISPATCH_AUTO_RETRY_ENABLED", False),
        dispatch_retry_interval_sec=_env_int("DISPATCH_RETRY_INTERVAL_SEC", 120),
        dispatch_max_attempts=_env_int("DISPATCH_MAX_ATTEMPTS", 5),
        dispatch_shipping_status=_env("DISPATCH_SHIPPING_STATUS", "shipping"),
        dispatch_shipping_company_code=_env("DISPATCH_SHIPPING_COMPANY_CODE", "0004"),
        fc_stock_push_dry_run=_env_bool("FC_STOCK_PUSH_DRY_RUN", True),
        fc_stock_drop_block_from=_env_int("FC_STOCK_DROP_BLOCK_FROM", 5),
        fc_stock_drop_block_delta=_env_int("FC_STOCK_DROP_BLOCK_DELTA", 10),
        fc_outbox_interval_sec=_env_int("FC_OUTBOX_INTERVAL_SEC", 2),
        fc_outbox_batch=_env_int("FC_OUTBOX_BATCH", 10),
        fc_outbox_max_attempts=_env_int("FC_OUTBOX_MAX_ATTEMPTS", 5),
        fc_outbox_max_backoff_sec=_env_int("FC_OUTBOX_MAX_BACKOFF_SEC", 300),
        worker_initial_delay_sec=_env_int("WORKER_INITIAL_DELAY_SEC", 20),
        fc_return_sync_interval_sec=_env_int("FC_RETURN_SYNC_INTERVAL_SEC", 300),
        fc_reconcile_hour=_env_int("FC_RECONCILE_HOUR", 3),
        fc_reconcile_minute=_env_int("FC_RECONCILE_MINUTE", 30),
        fc_reconcile_initial_delay_sec=_env_int("FC_RECONCILE_INITIAL_DELAY_SEC", 600),
        cafe24_auto_delivered_enabled=_env_bool("CAFE24_AUTO_DELIVERED_ENABLED", False),
        cafe24_auto_delivered_dry_run=_env_bool("CAFE24_AUTO_DELIVERED_DRY_RUN", True),
        cafe24_auto_delivered_interval_sec=_env_int("CAFE24_AUTO_DELIVERED_INTERVAL_SEC", 1800),
        cafe24_auto_delivered_max_age_days=_env_int("CAFE24_AUTO_DELIVERED_MAX_AGE_DAYS", 21),
        cafe24_auto_delivered_grace_min=_env_int("CAFE24_AUTO_DELIVERED_GRACE_MIN", 120),
        cafe24_auto_delivered_logen_code=_env("CAFE24_AUTO_DELIVERED_LOGEN_CODE", "0004"),
        fc_active_recheck_interval_sec=_env_int("FC_ACTIVE_RECHECK_INTERVAL_SEC", 300),
        fc_active_recheck_limit=_env_int("FC_ACTIVE_RECHECK_LIMIT", 20),
        fc_active_recheck_stale_sec=_env_int("FC_ACTIVE_RECHECK_STALE_SEC", 300),
        fc_price_sync_interval_sec=_env_int("FC_PRICE_SYNC_INTERVAL_SEC", 86400),
        fc_price_sync_initial_delay_sec=_env_int("FC_PRICE_SYNC_INITIAL_DELAY_SEC", 900),
        fc_catalog_sync_enabled=_env_bool("FC_CATALOG_SYNC_ENABLED", True),
        fc_catalog_sync_auto_enabled=_env_bool("FC_CATALOG_SYNC_AUTO_ENABLED", False),
        fc_catalog_sync_interval_sec=_env_int("FC_CATALOG_SYNC_INTERVAL_SEC", 600),
        fc_catalog_sync_initial_delay_sec=_env_int("FC_CATALOG_SYNC_INITIAL_DELAY_SEC", 30),
        fc_merge_auto=_env_bool("FC_MERGE_AUTO", False),
        fc_cutoff_hour=_env_int("FC_CUTOFF_HOUR", 19),
        cafe24=cafe24,
    )
