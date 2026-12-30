from __future__ import annotations

from datetime import timedelta

from app.pollers import Cafe24Poller
from tests.conftest import NOW, make_order_payload


class RecheckRepo:
    def __init__(self, rows):
        self.rows = rows
        self.fetches = []
        self.logs = []

    async def fetch(self, sql, *args):
        self.fetches.append((sql, args))
        if "stage in ('NEW','PICKING','PICKED','PACKED','READY_NO_TRACKING')" in sql:
            return [{"order_id": r} for r in self.rows]
        return []

    async def log(self, entry):
        self.logs.append(entry)


class FakeLedger:
    def __init__(self, actions=None):
        self.calls = []
        self.actions = actions or {}

    async def ingest_order_payload(self, payload, *, now=None):
        oid = payload.get("order_id")
        self.calls.append((oid, now))
        return {"applied": True, "order_id": oid, "state_action": self.actions.get(oid, "ACTIVE")}


class FakeClient:
    def __init__(self, orders):
        self.orders = orders
        self.gets = []

    async def get_order(self, order_id):
        self.gets.append(order_id)
        if order_id not in self.orders:
            raise RuntimeError("boom")
        return self.orders[order_id]


async def test_active_recheck_checks_stale_orders_and_summarizes(settings):
    rows = ["O1", "O2", "O3"]
    repo = RecheckRepo(rows)
    orders = {
        "O1": make_order_payload(order_id="O1", item_status="N40"),
        "O2": make_order_payload(order_id="O2", item_status="N30"),
        "O3": make_order_payload(order_id="O3", item_status="N20"),
    }
    ledger = FakeLedger({"O1": "CLOSED_SHIPPED", "O2": "CLOSED_SHIPPED", "O3": "ACTIVE"})
    client = FakeClient(orders)
    poller = Cafe24Poller(client, ledger, repo, settings)

    summary = await poller.recheck_active(now=NOW, force=True, limit=50)
    assert summary["candidates"] == 3
    assert summary["checked"] == 3
    assert summary["closed_shipped"] == 2
    assert summary["canceled"] == 0
    assert summary["active"] == 1
    assert summary["errors"] == 0
    assert client.gets == ["O1", "O2", "O3"]
    # SQL 인자에 stale 초와 limit 이 전달된다
    sql, args = repo.fetches[0]
    assert args == (settings.fc_active_recheck_stale_sec, 50)


async def test_active_recheck_respects_interval_unless_forced(settings):
    settings.fc_active_recheck_interval_sec = 300
    repo = RecheckRepo(["O1"])
    client = FakeClient({"O1": make_order_payload(order_id="O1", item_status="N30")})
    poller = Cafe24Poller(client, FakeLedger({"O1": "CLOSED_SHIPPED"}), repo, settings)

    first = await poller.recheck_active(now=NOW)
    assert first["checked"] == 1
    second = await poller.recheck_active(now=NOW + timedelta(seconds=30))
    assert second.get("skipped") is True
    third = await poller.recheck_active(now=NOW + timedelta(seconds=301))
    assert third.get("checked") == 1
    forced = await poller.recheck_active(now=NOW + timedelta(seconds=302), force=True)
    assert forced.get("checked") == 1
    assert len(client.gets) == 3


async def test_active_recheck_counts_partial_cancel_and_unacked(settings):
    repo = RecheckRepo(["O1", "O2"])
    orders = {
        "O1": make_order_payload(order_id="O1", item_status="N20"),
        "O2": make_order_payload(order_id="O2", item_status="N20"),
    }

    class PartialLedger(FakeLedger):
        async def ingest_order_payload(self, payload, *, now=None):
            oid = payload.get("order_id")
            self.calls.append((oid, now))
            if oid == "O1":
                return {"applied": True, "order_id": oid, "state_action": "PARTIAL_CANCEL", "cancel_unacked": True}
            return {"applied": True, "order_id": oid, "state_action": "ACTIVE", "cancel_unacked": False}

    poller = Cafe24Poller(FakeClient(orders), PartialLedger(), repo, settings)
    summary = await poller.recheck_active(now=NOW, force=True, limit=50)
    assert summary["partial_canceled"] == 1
    assert summary["cancel_unacked"] == 1
    assert summary["canceled"] == 0
    assert summary["active"] == 1
    assert summary["checked"] == 2


async def test_active_recheck_counts_errors(settings):
    repo = RecheckRepo(["BAD", "O1"])
    client = FakeClient({"O1": make_order_payload(order_id="O1", item_status="N20")})
    poller = Cafe24Poller(client, FakeLedger(), repo, settings)
    summary = await poller.recheck_active(now=NOW, force=True)
    assert summary["errors"] == 1
    assert summary["checked"] == 1


async def test_active_recheck_skips_when_advisory_lock_held(settings):
    class LockConn:
        async def fetchval(self, sql):
            assert "pg_try_advisory_lock" in sql
            return False

        async def execute(self, sql):
            return None

    class LockedPool:
        def __init__(self):
            self.released = 0

        async def acquire(self):
            return LockConn()

        async def release(self, conn):
            self.released += 1

    class LockRepo(RecheckRepo):
        def __init__(self):
            super().__init__(["O1"])
            self.pool = LockedPool()

    repo = LockRepo()
    client = FakeClient({"O1": make_order_payload(order_id="O1", item_status="N20")})
    poller = Cafe24Poller(client, FakeLedger(), repo, settings)
    res = await poller.recheck_active(now=NOW, force=True)
    assert res["skipped"] is True and res["reason"] == "locked"
    assert client.gets == []
    assert repo.pool.released == 1


# ---- 0.8.3: 무송장 대기(READY_NO_TRACKING) 재조회 ----
async def test_active_recheck_query_includes_ready_no_tracking_stage(settings):
    """재조회 대상 SQL 이 무송장 대기(READY_NO_TRACKING) 주문을 포함해야 한다."""
    repo = RecheckRepo([])
    poller = Cafe24Poller(FakeClient({}), FakeLedger(), repo, settings)
    await poller.recheck_active(now=NOW, force=True, limit=50)
    assert repo.fetches, "recheck 가 DB 조회를 실행해야 한다"
    sql, _args = repo.fetches[0]
    assert "o.stage in ('NEW','PICKING','PICKED','PACKED','READY_NO_TRACKING')" in sql
    # 취소된 주문·발송처리 진행 중 묶음 제외 조건은 그대로 유지된다
    assert "and not o.canceled" in sql
    assert "s.status = 'DISPATCH_PENDING'" in sql
    assert "i.status in ('PENDING','SENDING')" in sql


async def test_active_recheck_ready_no_tracking_n30_ships_and_n20_stays(settings):
    """무송장 대기 주문: 카페24 N30 → 발송 확정(CLOSED_SHIPPED), 아직 N20 이면 그대로(ACTIVE)·취소 C40 은 CANCELED."""
    rows = ["RNT-N30", "RNT-N20", "RNT-C40"]
    repo = RecheckRepo(rows)
    orders = {
        "RNT-N30": make_order_payload(order_id="RNT-N30", item_status="N30", carrier_code="0009", carrier_name="직접수령"),
        "RNT-N20": make_order_payload(order_id="RNT-N20", item_status="N20", carrier_code="0009", carrier_name="직접수령"),
        "RNT-C40": make_order_payload(order_id="RNT-C40", item_status="C40", canceled=2),
    }
    ledger = FakeLedger({"RNT-N30": "CLOSED_SHIPPED", "RNT-N20": "ACTIVE", "RNT-C40": "CANCELED"})
    client = FakeClient(orders)
    poller = Cafe24Poller(client, ledger, repo, settings)

    summary = await poller.recheck_active(now=NOW, force=True, limit=50)
    # 무송장 대기 3건 모두 개별 GET 으로 재조회됐다
    assert summary["candidates"] == 3
    assert summary["checked"] == 3
    assert client.gets == ["RNT-N30", "RNT-N20", "RNT-C40"]
    # N30 → 발송 확정 1건, N20 → 상태 유지 1건, C40 → 취소 1건
    assert summary["closed_shipped"] == 1
    assert summary["active"] == 1
    assert summary["canceled"] == 1
    assert summary["errors"] == 0
    # N20 건은 applied 만 되고 닫힘 사유로 집계되지 않는다
    assert ledger.calls[1][0] == "RNT-N20"
    assert any(getattr(e, "action", "") == "CAFE24_RECHECK_CLOSE" for e in repo.logs)
