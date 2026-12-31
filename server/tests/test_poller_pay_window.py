"""fixcon-sync 0.8.7 — 지연 입금 즉시 반영(pay_date 창 · 창 간 중복 제거) + 동일 서명 스킵(반복 DB 쓰기·sync_logs 차단)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app.pollers import Cafe24Poller, order_signature
from tests.conftest import FakeCafe24Client, make_order_payload

KST = timezone(timedelta(hours=9))


class PollRepo:
    def __init__(self) -> None:
        self.logs = []
        self.fetches = []

    async def fetch(self, sql, *args):
        self.fetches.append((sql, args))
        return []

    async def log(self, entry):
        self.logs.append(entry)


class RecordingLedger:
    """호출 기록 대역 — fail_on 은 예외, not_applied 는 applied=False."""

    def __init__(self, *, fail_on=None, not_applied=None, actions=None):
        self.calls: list[tuple] = []
        self.last_summary: dict = {}
        self.fail_on = set(fail_on or [])
        self.not_applied = set(not_applied or [])
        self.actions = actions or {}
        self.fail_times = 0

    async def ingest_order_payload(self, payload, *, now=None):
        oid = payload.get("order_id")
        self.calls.append((oid, payload.get("paid"), payload))
        if oid in self.fail_on:
            self.fail_on.discard(oid)
            raise RuntimeError("boom")
        if oid in self.not_applied:
            return {"applied": False, "reason": "not_applied"}
        return {"applied": True, "order_id": oid, "state_action": self.actions.get(oid, "ACTIVE")}


def _client(order_date_orders=None, pay_orders=None, cancel_orders=None):
    c = FakeCafe24Client()
    c.order_list_pages["order_date:"] = list(order_date_orders or [])
    c.order_list_pages["pay_date:"] = list(pay_orders or [])
    c.order_list_pages["cancel_complete_date:"] = list(cancel_orders or [])
    return c


def _delayed_order(paid="T", item_status="N20", memo=""):
    """20261231-0000016 — 10:27:06 접수, 11:19:23 입금."""
    p = make_order_payload(
        order_id="20261231-0000016",
        paid=paid,
        item_status=item_status,
        memo=memo,
        order_date="2026-12-31T10:27:06+09:00",
    )
    if paid == "T":
        p["paid_date"] = "2026-12-31T11:19:23+09:00"
    return p


# ---------------------------------------------------------------- pay_date 창
async def test_poll_once_queries_pay_date_window(settings):
    client = _client()
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    now = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)
    res = await poller.poll_once(now=now)

    types = [c["date_type"] for c in client.list_orders_calls]
    assert types == ["order_date", "pay_date", "cancel_complete_date"]
    assert res["windows"]["pay_date"]["fetched"] == 0
    assert res["errors"] == 0


async def test_pay_date_window_disabled_when_zero(settings):
    settings.cafe24.pay_lookback_min = 0
    client = _client(pay_orders=[_delayed_order("T")])
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    res = await poller.poll_once(now=datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST))

    types = [c["date_type"] for c in client.list_orders_calls]
    assert "pay_date" not in types
    assert ledger.calls == []
    assert res["applied"] == 0


async def test_delayed_payment_inside_pay_window_is_applied(settings):
    """주문(10:27)은 order_date 30분 창(10:49~11:19) 밖이지만, 11:19 입금은 pay_date 창 안 → 즉시 반영."""
    client = _client(pay_orders=[_delayed_order("T")])
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    res = await poller.poll_once(now=datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST))

    assert res["applied"] == 1
    assert len(ledger.calls) == 1
    oid, paid, payload = ledger.calls[0]
    assert oid == "20261231-0000016"
    assert paid == "T"
    assert payload["paid_date"] == "2026-12-31T11:19:23+09:00"
    assert res["windows"]["order_date"]["fetched"] == 0
    assert res["windows"]["pay_date"]["applied"] == 1


async def test_unpaid_order_then_late_payment_applied(settings):
    """10:28 틱에서 paid=F 로 먼저 반영된 뒤 11:19:23 paid=T 로 입금된 주문이 다음 틱에 바로 반영된다."""
    client = _client(order_date_orders=[_delayed_order("F")])
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)

    first = await poller.poll_once(now=datetime(2026, 12, 31, 10, 28, 0, tzinfo=KST))
    assert first["applied"] == 1 and ledger.calls[-1][1] == "F"

    # 11:19:40 틱 — order_date 창(10:49~)에는 없고 pay_date 창에 paid=T 로 나온다
    client.order_list_pages["order_date:"] = []
    client.order_list_pages["pay_date:"] = [_delayed_order("T")]
    second = await poller.poll_once(now=datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST))
    assert second["applied"] == 1
    assert second["windows"]["pay_date"]["applied"] == 1
    assert ledger.calls[-1][0] == "20261231-0000016" and ledger.calls[-1][1] == "T"
    assert len(ledger.calls) == 2


# ---------------------------------------------------------------- 창 간 order_id 중복 제거
async def test_order_id_deduped_across_windows_in_one_tick(settings):
    order = _delayed_order("T")
    client = _client(order_date_orders=[order], pay_orders=[order], cancel_orders=[order])
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    res = await poller.poll_once(now=datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST))

    assert len(ledger.calls) == 1
    assert res["applied"] == 1
    assert res["deduped"] == 2
    assert res["windows"]["pay_date"]["deduped"] == 1
    assert res["windows"]["cancel_complete_date"]["deduped"] == 1


# ---------------------------------------------------------------- 동일 서명 스킵
async def test_same_payload_in_pay_window_written_once_over_90_polls(settings):
    """방금 입금된 건이 pay_date 30분 창에 89번 더 나와도 DB 쓰기는 첫 1회만."""
    client = _client(pay_orders=[_delayed_order("T")])
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    for i in range(90):
        res = await poller.poll_once(now=t0 + timedelta(seconds=20 * i))

    assert len(ledger.calls) == 1                      # 90회 중 1회만 ingest
    assert res["applied"] == 0
    assert res["skipped_unchanged"] == 1
    assert res["windows"]["pay_date"]["skipped"] == 1
    assert res["windows"]["pay_date"]["fetched"] == 1


async def test_paid_change_triggers_reingest(settings):
    client = _client(pay_orders=[_delayed_order("F")])
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    await poller.poll_once(now=t0)
    await poller.poll_once(now=t0 + timedelta(seconds=20))
    assert len(ledger.calls) == 1

    client.order_list_pages["pay_date:"] = [_delayed_order("T")]
    res = await poller.poll_once(now=t0 + timedelta(seconds=40))
    assert len(ledger.calls) == 2
    assert ledger.calls[-1][1] == "T"
    assert res["applied"] == 1


async def test_item_status_or_memo_change_triggers_reingest(settings):
    client = _client(order_date_orders=[_delayed_order("T", item_status="N20")])
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    await poller.poll_once(now=t0)
    await poller.poll_once(now=t0 + timedelta(seconds=20))
    assert len(ledger.calls) == 1

    # 품목 상태 변경(N20 → N30) → 서명이 달라져 재반영
    client.order_list_pages["order_date:"] = [_delayed_order("T", item_status="N30")]
    res = await poller.poll_once(now=t0 + timedelta(seconds=40))
    assert len(ledger.calls) == 2
    assert res["applied"] == 1

    # 배송메모 변경 → 재반영
    client.order_list_pages["order_date:"] = [_delayed_order("T", item_status="N30", memo="문 앞")]
    res = await poller.poll_once(now=t0 + timedelta(seconds=60))
    assert len(ledger.calls) == 3
    assert res["applied"] == 1


# ---------------------------------------------------------------- 수동·웹훅·재조회 경로는 캐시 우회
async def test_refresh_order_bypasses_cache(settings):
    order = _delayed_order("T")
    client = _client(order_date_orders=[order])
    client.orders[order["order_id"]] = order
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    await poller.poll_once(now=t0)
    assert len(ledger.calls) == 1
    assert order["order_id"] in poller._sig_cache

    res = await poller.refresh_order(order["order_id"], now=t0)
    assert res["applied"] is True
    assert len(ledger.calls) == 2                      # 같은 payload 여도 수동 재조회는 항상 반영


async def test_webhook_queued_refresh_bypasses_cache(settings):
    order = _delayed_order("T")
    client = _client(order_date_orders=[order])
    client.orders[order["order_id"]] = order
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    await poller.poll_once(now=t0)
    poller.request_refresh(order["order_id"])
    # 웹훅 재조회가 먼저 ingest(1) → 같은 틱 order_date 창은 갱신된 서명과 같아 스킵
    res = await poller.poll_once(now=t0 + timedelta(seconds=20))
    assert len(ledger.calls) == 2
    assert res["refreshed"] == 1
    assert res["skipped_unchanged"] == 1


async def test_recheck_active_bypasses_cache_and_refreshes_signature(settings):
    class RecheckRepo(PollRepo):
        def __init__(self, rows):
            super().__init__()
            self.rows = rows

        async def fetch(self, sql, *args):
            self.fetches.append((sql, args))
            if "stage in ('NEW','PICKING','PICKED','PACKED','READY_NO_TRACKING')" in sql:
                return [{"order_id": r} for r in self.rows]
            return []

    order = _delayed_order("T")
    client = _client(order_date_orders=[order])
    client.orders[order["order_id"]] = order
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, RecheckRepo([order["order_id"]]), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)
    poller._last_active_recheck = t0  # 첫 poll_once 의 자동 recheck 는 interval 로 건너뛰게

    await poller.poll_once(now=t0)
    assert len(ledger.calls) == 1
    summary = await poller.recheck_active(now=t0 + timedelta(seconds=60), force=True)
    assert summary["checked"] == 1
    assert len(ledger.calls) == 2                      # 캐시를 거치지 않고 항상 최신 반영
    assert order["order_id"] in poller._sig_cache


async def test_manual_refresh_recent_always_ingests_and_covers_pay_window(settings):
    order = _delayed_order("T")
    client = _client(order_date_orders=[order], pay_orders=[order])
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    await poller.poll_once(now=t0)
    assert len(ledger.calls) == 1

    res = await poller.refresh_recent(minutes=180, now=t0 + timedelta(seconds=30))
    assert res["ok"] is True
    assert len(ledger.calls) == 2                      # 수동 새로고침은 캐시를 거치지 않는다
    assert "pay_date" in res["windows"]
    assert res["windows"]["pay_date"]["deduped"] == 1  # 같은 틱 order_date·pay_date 중복은 1번만
    assert res["applied"] == 1


# ---------------------------------------------------------------- 실패 시 캐시 미저장 · 상한
async def test_failure_is_not_cached(settings):
    order = _delayed_order("T")
    client = _client(pay_orders=[order])
    ledger = RecordingLedger(fail_on={"20261231-0000016"})
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    res = await poller.poll_once(now=t0)
    assert res["errors"] == 1
    assert "20261231-0000016" not in poller._sig_cache

    res2 = await poller.poll_once(now=t0 + timedelta(seconds=20))
    assert res2["applied"] == 1                        # 예외 뒤 다음 틱에 다시 시도한다
    assert len(ledger.calls) == 2


async def test_not_applied_result_is_not_cached(settings):
    order = _delayed_order("T")
    client = _client(pay_orders=[order])
    ledger = RecordingLedger(not_applied={"20261231-0000016"})
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    await poller.poll_once(now=t0)
    assert "20261231-0000016" not in poller._sig_cache
    ledger.not_applied.clear()
    res = await poller.poll_once(now=t0 + timedelta(seconds=20))
    assert res["applied"] == 1
    assert len(ledger.calls) == 2


async def test_signature_cache_size_is_bounded(settings):
    orders = [
        make_order_payload(order_id=f"O{i}", order_date="2026-12-31T11:19:00+09:00")
        for i in range(5)
    ]
    client = _client(order_date_orders=orders)
    ledger = RecordingLedger()
    poller = Cafe24Poller(client, ledger, PollRepo(), settings)
    poller._sig_cache_max = 2

    await poller.poll_once(now=datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST))
    assert len(poller._sig_cache) == 2
    assert list(poller._sig_cache.keys()) == ["O3", "O4"]   # 오래된 순 제거(FIFO/LRU)


async def test_fresh_poller_ingests_once_after_restart(settings):
    """서버 재기동 직후 첫 폴링은 서명이 비어 1회 정상 반영, 이후 조용해진다."""
    client = _client(pay_orders=[_delayed_order("T")])
    ledger = RecordingLedger()
    t0 = datetime(2026, 12, 31, 11, 19, 40, tzinfo=KST)

    p1 = Cafe24Poller(client, ledger, PollRepo(), settings)
    await p1.poll_once(now=t0)
    assert len(ledger.calls) == 1

    # 재기동 = 새 인스턴스(메모리 캐시 비어 있음) → 1회 더 반영 후 다시 침묵
    p2 = Cafe24Poller(client, ledger, PollRepo(), settings)
    await p2.poll_once(now=t0 + timedelta(seconds=20))
    await p2.poll_once(now=t0 + timedelta(seconds=40))
    assert len(ledger.calls) == 2


def test_order_signature_changes_with_paid_flag():
    a = order_signature(_delayed_order("F"))
    b = order_signature(_delayed_order("T"))
    assert a and b and a != b
    assert order_signature({"items": []}) is None
