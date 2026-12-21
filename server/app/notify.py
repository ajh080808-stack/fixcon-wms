"""알림(텔레그램 / 웹훅). 설정이 없으면 로그로만 남긴다. analo-sync notify.py 이식."""
from __future__ import annotations

import hashlib
import logging
import time
from typing import Any

import httpx

log = logging.getLogger("fixcon.alerts")


class Alerter:
    def __init__(
        self,
        *,
        telegram_token: str = "",
        telegram_chat_id: str = "",
        webhook_url: str = "",
        http: httpx.AsyncClient | None = None,
        dedupe_sec: float = 60.0,
    ) -> None:
        self.telegram_token = telegram_token
        self.telegram_chat_id = telegram_chat_id
        self.webhook_url = webhook_url
        self.http = http
        self.dedupe_sec = dedupe_sec
        self._seen: dict[str, float] = {}
        self.sent: list[str] = []

    @property
    def enabled(self) -> bool:
        return bool(self.telegram_token and self.telegram_chat_id) or bool(self.webhook_url)

    async def send(self, text: str, *, key: str | None = None, force: bool = False) -> None:
        now = time.monotonic()
        dedupe_key = key or hashlib.sha1(text.encode("utf-8")).hexdigest()
        last = self._seen.get(dedupe_key)
        if not force and last is not None and now - last < self.dedupe_sec:
            return
        self._seen[dedupe_key] = now
        self.sent.append(text)
        log.warning("ALERT %s", text)

        if self.telegram_token and self.telegram_chat_id and self.http is not None:
            try:
                await self.http.post(
                    f"https://api.telegram.org/bot{self.telegram_token}/sendMessage",
                    json={"chat_id": self.telegram_chat_id, "text": text},
                    timeout=10,
                )
            except Exception as exc:  # 알림 실패가 동기화를 멈추면 안 된다
                log.error("텔레그램 알림 실패: %s", exc)
        if self.webhook_url and self.http is not None:
            try:
                await self.http.post(self.webhook_url, json={"text": text}, timeout=10)
            except Exception as exc:
                log.error("웹훅 알림 실패: %s", exc)


class NullAlerter:
    def __init__(self) -> None:
        self.sent: list[str] = []
        self.enabled = False

    async def send(self, text: str, *, key: Any = None, force: bool = False) -> None:
        self.sent.append(text)
        log.warning("ALERT %s", text)
