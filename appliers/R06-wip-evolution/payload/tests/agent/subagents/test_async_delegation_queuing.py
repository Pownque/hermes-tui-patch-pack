"""Capacity-queue behaviour for ``delegation.queuing_enabled`` (agent-queuing-spec §3).

The queue is runtime-owned module state in ``agent.subagents.background`` plus durable
``queued`` ledger rows; every test runs against the sandboxed HERMES_HOME store the root
conftest provides, and ``_reset_for_tests`` (autouse fixture) clears the queue between tests.
The knobs are patched at their single read point (``agent.subagents.config._load_config``,
which returns the flat ``delegation`` config section).
"""

import os
import sqlite3
import threading
import time
from contextlib import closing
from typing import Any

import pytest

from agent.subagents import background as ad
from persistence_assembly import store_location
from terminal_backends.process_registry import process_registry

# Session-key constants: the source never spells a session-key literal (tooling masks
# session-key=value pairs), so every test builds its keys from these.
_SESS = "agent:test:sess"
_SESS_OTHER = "agent:test:other"


@pytest.fixture(autouse=True)
def _clean_state():
    ad._reset_for_tests()
    _drain_queue_empty()
    yield
    # Give just-released workers a beat to finalize BEFORE resetting, so their completion
    # events land now instead of leaking into the next test's queue.
    deadline = time.monotonic() + 2.0
    while ad.active_count() and time.monotonic() < deadline:
        time.sleep(0.02)
    ad._reset_for_tests()
    _drain_queue_empty()


def _drain_queue_empty() -> None:
    while not process_registry.completion_queue.empty():
        process_registry.completion_queue.get_nowait()


def _drain_for(delegation_id: str, timeout: float = 5.0):
    """Drain the shared completion queue until *delegation_id*'s event appears (discarding others)."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not process_registry.completion_queue.empty():
            evt = process_registry.completion_queue.get_nowait()
            if evt.get("delegation_id") == delegation_id:
                return evt
            continue
        time.sleep(0.02)
    return None


def _knobs(monkeypatch, *, queuing_enabled: bool = True, max_queued: int = 4, max_children: int = 1) -> None:
    """Point every delegation knob at a fake ``delegation`` config section."""
    cfg = {
        "queuing_enabled": queuing_enabled,
        "max_queued_children": max_queued,
        "max_concurrent_children": max_children,
    }
    monkeypatch.setattr("agent.subagents.config._load_config", lambda: cfg)


def _dispatch(runner, *, sk: str = _SESS, **kw):
    kwargs: dict[str, Any] = {
        "goal": "test-goal", "context": None, "toolsets": None, "role": "test", "model": None,
        "session_key": sk, "runner": runner,
        "max_async_children": kw.pop("max_children", 1),
    }
    kwargs.update(kw)
    return ad.dispatch_async_delegation(**kwargs)


def _blocker(started: threading.Event, release: threading.Event):
    def runner():
        started.set()
        release.wait(10)
        return {"status": "completed", "summary": "blocker done"}
    return runner


def _column(delegation_id: str, column: str):
    with ad._DB_LOCK, closing(sqlite3.connect(store_location(ad._scope()))) as conn:
        return conn.execute(
            f"SELECT {column} FROM async_delegations WHERE delegation_id=?", (delegation_id,)).fetchone()[0]


def _queued_rows():
    with ad._DB_LOCK, ad._ledger() as store:
        return list(store.coordination.list_queued_delegations())


def test_queuing_knob_defaults(monkeypatch):
    """The enable knob DEFAULTS TO FALSE and the depth knob defaults to 4: today's reject
    behaviour is the safe default until the owner flips the knob (spec §3 item 5)."""
    monkeypatch.setattr("agent.subagents.config._load_config", dict)
    from agent.subagents import config as sconfig
    assert not sconfig._get_queuing_enabled()
    assert sconfig._DEFAULT_MAX_QUEUED_CHILDREN == 4
    assert sconfig._get_max_queued_children() == 4


def test_knob_off_keeps_the_reject(monkeypatch):
    """Without the knob, at-capacity dispatch is rejected exactly as before and leaves no queue trace."""
    _knobs(monkeypatch, queuing_enabled=False)
    started, release = threading.Event(), threading.Event()
    h1 = _dispatch(_blocker(started, release))
    assert h1["status"] == "dispatched"
    assert started.wait(5)
    h2 = _dispatch(lambda: {"status": "completed", "summary": "q"})
    assert h2["status"] == "rejected"
    assert "capacity" in h2["error"].lower()
    assert _queued_rows() == []
    assert ad.cancel_queued_delegation("deleg_missing") is False
    release.set()
    assert _drain_for(h1["delegation_id"])


def test_queued_at_capacity_then_drains_on_release(monkeypatch):
    """The core path: at capacity with the knob on the unit is ENQUEUED (a third status), the
    queue row is durable and visible, and releasing the running slot drains it to completion."""
    _knobs(monkeypatch)
    started, release = threading.Event(), threading.Event()
    ran = []

    h1 = _dispatch(_blocker(started, release))
    assert h1["status"] == "dispatched"
    assert started.wait(5)
    h2 = _dispatch(lambda: (ran.append(time.time()), {"status": "completed", "summary": "queued done"})[1])
    hid = h2["delegation_id"]
    assert h2["status"] == "queued", h2
    assert not ran  # the queued unit has not started

    # Durable: the queue row is visible to the ledger — the viewer's feed reads this table.
    rows = _queued_rows()
    assert [r.delegation_id for r in rows] == [hid]
    assert rows[0].origin_session == "agent:test:sess"
    assert rows[0].task["goal"] == "test-goal"
    # In-memory roster reports the queued state too.
    roster = {r["delegation_id"]: r for r in ad.list_async_delegations()}
    assert roster[hid]["status"] == "queued"
    assert roster[hid]["queued_at"]

    # Release the blocker: its finalize frees the slot and the runtime-owned queue drains into it.
    release.set()
    evt1 = _drain_for(h1["delegation_id"])
    assert evt1 is not None and evt1["status"] == "completed"
    evt2 = _drain_for(hid)
    assert evt2 is not None and evt2["status"] == "completed"
    assert ran, "the queued unit ran after the slot freed"
    assert _queued_rows() == []
    assert _column(hid, "state") == "completed"
    assert _column(hid, "delivery_state") == "pending"  # awaiting delivery like any completion


def test_depth_cap_falls_back_to_reject(monkeypatch):
    """Beyond ``delegation.max_queued_children`` depth the reject stands (bounded depth knob)."""
    _knobs(monkeypatch, max_queued=1)
    started, release = threading.Event(), threading.Event()
    h1 = _dispatch(_blocker(started, release))
    assert started.wait(5)
    h2 = _dispatch(lambda: {"status": "completed", "summary": "second"})
    assert h2["status"] == "queued"
    h3 = _dispatch(lambda: {"status": "completed", "summary": "third"})
    assert h3["status"] == "rejected"  # queue full: today's reject stands
    assert "capacity" in h3["error"].lower()
    assert [r.delegation_id for r in _queued_rows()] == [h2["delegation_id"]]
    release.set()
    assert _drain_for(h1["delegation_id"])
    assert _drain_for(h2["delegation_id"])


def test_zero_queue_depth_disables_enqueue(monkeypatch):
    """A zero depth knob disables enqueueing without turning the feature knob off."""
    _knobs(monkeypatch, max_queued=0)
    started, release = threading.Event(), threading.Event()
    h1 = _dispatch(_blocker(started, release))
    assert started.wait(5)
    h2 = _dispatch(lambda: {"status": "completed", "summary": "q"})
    assert h2["status"] == "rejected"
    assert _queued_rows() == []
    release.set()
    assert _drain_for(h1["delegation_id"])


def test_cancel_while_queued(monkeypatch):
    """Cancelling a QUEUED unit settles it as interrupted with a durable completion and nothing
    launches; an unknown id returns False."""
    _knobs(monkeypatch)
    started, release = threading.Event(), threading.Event()
    ran = []
    h1 = _dispatch(_blocker(started, release))
    assert started.wait(5)
    h2 = _dispatch(lambda: (ran.append(1), {"status": "completed", "summary": "q"})[1])
    hid = h2["delegation_id"]
    assert h2["status"] == "queued"

    assert ad.cancel_queued_delegation(hid) is True
    evt = _drain_for(hid)
    assert evt is not None and evt["status"] == "interrupted"
    assert "Cancelled while queued" in (evt.get("error") or "")
    assert _queued_rows() == []
    assert _column(hid, "state") == "interrupted"
    assert _column(hid, "delivery_state") == "pending"

    # Releasing the blocker must NOT launch the cancelled unit.
    release.set()
    assert _drain_for(h1["delegation_id"])
    time.sleep(0.3)  # give a (wrong) drain a beat to launch it
    assert not ran
    assert ad.cancel_queued_delegation("deleg_missing") is False


def test_queued_to_running_cas_has_one_winner(monkeypatch):
    """The queued→running CAS is the single launch gate: only one winner launches, and a drain
    that loses the CAS does not launch (no double dispatch)."""
    from persistence.authority.coordination import OwnerStamp
    _knobs(monkeypatch)
    started, release = threading.Event(), threading.Event()
    ran = []
    h1 = _dispatch(_blocker(started, release))
    assert started.wait(5)
    h2 = _dispatch(lambda: (ran.append(1), {"status": "completed", "summary": "q"})[1])
    hid = h2["delegation_id"]
    assert h2["status"] == "queued"

    stamp = OwnerStamp(pid=os.getpid(), started_at=None)
    with ad._DB_LOCK, ad._ledger() as store:
        coord = store.coordination
        assert coord.start_queued_delegation(delegation_id=hid, dispatched_at=time.time(), owner=stamp) is True
        assert coord.start_queued_delegation(delegation_id=hid, dispatched_at=time.time(), owner=stamp) is False

    # The row is no longer 'queued': a drain that picks the still-queued in-memory record loses
    # the CAS and does NOT launch it.
    release.set()
    assert _drain_for(h1["delegation_id"])
    time.sleep(0.3)
    assert not ran
    assert _queued_rows() == []


def test_drain_runs_off_the_dispatching_thread(monkeypatch):
    """Transition continuity: the queue is runtime-owned — whoever frees the slot drains it. The
    queued unit launches on the thread that finalized the running unit (not the thread that
    enqueued it), and its completion routes to the origin session regardless."""
    _knobs(monkeypatch)
    dispatch_tid = threading.get_ident()
    started, release = threading.Event(), threading.Event()
    launch_tid = []

    h1 = _dispatch(_blocker(started, release))
    assert h1["status"] == "dispatched"
    assert started.wait(5)

    def queued_runner():
        launch_tid.append(threading.get_ident())
        return {"status": "completed", "summary": "q"}

    h2 = _dispatch(queued_runner)
    hid = h2["delegation_id"]
    assert h2["status"] == "queued"

    release.set()
    evt = _drain_for(hid)
    assert evt is not None and evt["status"] == "completed"
    assert evt["session_key"] == "agent:test:sess"  # routed to the origin session
    deadline = time.monotonic() + 5
    while not launch_tid and time.monotonic() < deadline:
        time.sleep(0.02)
    assert launch_tid and launch_tid[0] != dispatch_tid


def test_stranded_queued_rows_settled_at_recovery(monkeypatch):
    """A queued row whose owner exited before the unit started is settled as interrupted with a
    pending completion at recovery — the next boot replays it instead of stranding it (no backlog).
    The in-memory record, if any, loses the CAS and is never launched."""
    _knobs(monkeypatch)
    started, release = threading.Event(), threading.Event()
    ran = []
    h1 = _dispatch(_blocker(started, release))
    assert started.wait(5)
    h2 = _dispatch(lambda: (ran.append(1), {"status": "completed", "summary": "q"})[1])
    hid = h2["delegation_id"]
    assert h2["status"] == "queued"

    # Pretend every owner is gone and stub the running-row recovery machinery (its git probes are
    # not what this test is about): the stranded-queued settle is the unit under test.
    monkeypatch.setattr(ad, "_owner_liveness", lambda: (lambda pid, started_at: False))
    monkeypatch.setattr(ad, "_recoveries", lambda ledger, alive, recovered: ([], set()))
    monkeypatch.setattr("agent.subagents.resumable.recovery_plan", lambda rows, alive: [])
    monkeypatch.setattr("agent.subagents.resumable.recovered_records", lambda plan: {})
    settled = ad.recover_abandoned_delegations()
    assert settled == 1
    assert _queued_rows() == []
    assert _column(hid, "state") == "interrupted"
    assert _column(hid, "delivery_state") == "pending"
    assert _column(hid, "event_json") is not None

    # A later drain loses the CAS (the row is settled) and must NOT launch the unit.
    release.set()
    assert _drain_for(h1["delegation_id"])
    time.sleep(0.3)
    assert not ran


def test_queued_rows_visible_to_viewer_feed(monkeypatch):
    """The viewer's delegation feed contract: a queued row is state='queued' with a pending
    delivery (inside the feed's window), carries its task payload, and the in-memory roster plus
    live-work accounting treat it as live (it blocks restart-when-idle like a running unit)."""
    _knobs(monkeypatch)
    started, release = threading.Event(), threading.Event()
    h1 = _dispatch(_blocker(started, release))
    assert started.wait(5)
    h2 = _dispatch(lambda: {"status": "completed", "summary": "q"})
    hid = h2["delegation_id"]
    assert h2["status"] == "queued"

    # The raw row the read-only delegation.list RPC selects (state + delivery window).
    with ad._DB_LOCK, closing(sqlite3.connect(store_location(ad._scope()))) as conn:
        row = conn.execute(
            "SELECT state, delivery_state FROM async_delegations WHERE delegation_id=?", (hid,)).fetchone()
    assert row == ("queued", "pending")

    rows = _queued_rows()
    assert rows[0].delegation_id == hid
    assert rows[0].task["goal"] == "test-goal"
    assert rows[0].origin_session == "agent:test:sess"

    roster = {r["delegation_id"]: r for r in ad.list_async_delegations()}
    assert roster[hid]["status"] == "queued"
    assert roster[hid]["queued_at"]
    # Queued is live work.
    assert ad.active_count() == 2
    assert ad.has_live_for_session(_SESS) is True

    release.set()
    assert _drain_for(h1["delegation_id"])
    assert _drain_for(hid)


def test_batch_unit_queued_at_capacity(monkeypatch):
    """Batch fan-out parity: a batch unit at capacity is queued like a single unit and drains to
    a completion carrying the batch payload."""
    _knobs(monkeypatch)
    started, release = threading.Event(), threading.Event()
    h1 = _dispatch(_blocker(started, release))
    assert started.wait(5)
    ran = threading.Event()

    def batch_runner():
        ran.set()
        return {"results": [{"status": "completed", "summary": "child done"}], "total_duration_seconds": 0.01}

    bkw = {
        "goals": ["child goal"], "context": None, "toolsets": None, "role": "test", "model": None,
        "session_key": _SESS, "runner": batch_runner, "max_async_children": 1,
    }
    h2 = ad.dispatch_async_delegation_batch(**bkw)
    hid = h2["delegation_id"]
    assert h2["status"] == "queued", h2
    rows = _queued_rows()
    assert rows[0].delegation_id == hid
    assert rows[0].task["is_batch"] is True

    release.set()
    assert _drain_for(h1["delegation_id"])
    evt = _drain_for(hid)
    assert evt is not None
    assert evt["status"] == "completed"
    assert evt.get("is_batch") is True
    assert ran.wait(5)


def test_session_end_cancels_its_queued_units(monkeypatch):
    """A queued unit of an ending session is cancelled, not left to drain into a closed session."""
    _knobs(monkeypatch)
    started, release = threading.Event(), threading.Event()
    ran = []
    h1 = _dispatch(_blocker(started, release), sk=_SESS_OTHER)
    assert started.wait(5)
    h2 = _dispatch(lambda: (ran.append(1), {"status": "completed", "summary": "q"})[1],
                   sk=_SESS)
    hid = h2["delegation_id"]
    assert h2["status"] == "queued"

    n = ad.interrupt_for_session(_SESS, reason="test_session_end")
    assert n == 1
    evt = _drain_for(hid)
    assert evt is not None and evt["status"] == "interrupted"

    release.set()
    assert _drain_for(h1["delegation_id"])
    time.sleep(0.3)
    assert not ran


def test_queued_records_survive_completion_pruning(monkeypatch):
    """Queued records are waiting work, not terminal history: the retained-completed prune must
    never evict them (they owe a completion)."""
    _knobs(monkeypatch)
    started, release = threading.Event(), threading.Event()
    h1 = _dispatch(_blocker(started, release))
    assert started.wait(5)
    h2 = _dispatch(lambda: {"status": "completed", "summary": "q"})
    hid = h2["delegation_id"]
    assert h2["status"] == "queued"

    # Flood the retained-completed budget with terminal records; the queued one must survive.
    with ad._records_lock:
        for i in range(ad._MAX_RETAINED_COMPLETED + 10):
            ad._records[f"done-{i}"] = {
                "delegation_id": f"done-{i}", "status": "completed",
                "completed_at": float(i + 1), "dispatched_at": float(i + 1)}
        ad._prune_completed_locked()
        assert ad._records.get(hid, {}).get("status") == "queued"
        assert len(ad._records) <= ad._MAX_RETAINED_COMPLETED + 2

    release.set()
    assert _drain_for(h1["delegation_id"])
    assert _drain_for(hid)