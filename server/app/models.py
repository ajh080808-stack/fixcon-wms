"""공용 모델."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from enum import Enum
from typing import Any


class Platform(str, Enum):
    CAFE24 = "CAFE24"


@dataclass(slots=True)
class TokenRecord:
    store_id: str
    platform: Platform
    access_token: str
    refresh_token: str | None = None
    token_type: str = "Bearer"
    scopes: tuple[str, ...] = ()
    expires_at: datetime | None = None
    refresh_expires_at: datetime | None = None
    issued_at: datetime | None = None
    last_error: str | None = None


@dataclass(slots=True)
class LogEntry:
    direction: str
    action: str
    status: str
    platform: str | None = None
    store_id: str | None = None
    sku: str | None = None
    order_id: str | None = None
    order_item_id: str | None = None
    listing_id: int | None = None
    qty_before: int | None = None
    qty_after: int | None = None
    delta: int | None = None
    request: Any = None
    response: Any = None
    http_status: int | None = None
    message: str | None = None
