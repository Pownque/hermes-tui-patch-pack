"""Capacity accounting counts concurrent CHILD agents, not calls (owner flag, fire #12 2026-12-28).

The pool cap (``delegation.max_concurrent_children``) used to count distinct pool slots, so two
fan-out calls of 2 tasks each ran 4 concurrent agents on a 'max 2' pool. A call now charges its
child weight — min(task count, cap) — against the pool: the overflow waits in the registry queue
and the drain launches it when the child-weight frees. An oversized single call still admits on
an empty pool (its executor bounds in-unit parallelism separately).
"""

import threading
import time

import pytest

from agent.subagents import background as ad

# Session-key constants: the source never spells a session-key literal (tooling masks
# session-key=value pairs), so every test builds its keys from these.
_SESS = "agent:test:sess"


@pytest.fixture(autouse=True)
def _clean_state():
    ad._reset_for_tests()
    yield
    # Give just-released workers a beat to finalize BEFORE resetting, so their completion
    # events land now instead of leaking into the next test's queue.
    deadline = time.monotonic() + 2.0
    while ad.active_count() and time.monotonic() < deadline:
        time.sleep(0.02)
    ad._reset_for_tests()


def _knobs(monkeypatch, *, max_children: int = 2, queuing_enabled: bool = True, max_queued: int = 4) -> None:
    """Point every delegation knob at a fake ``delegation`` config section."""
    cfg = {
        "queuing_enabled": queuing_enabled,
        "max_queued_children": max_queued,
        "max_concurrent_children": max_children,
    }
    monkeypatch.setattr("agent.subagents.config._load_config", lambda: cfg)


def _gated_runner(started: threading.Event, release: threading.Event):
    def runner():
        started.set()
        release.wait(10)
        return {"status": "completed", "summary": "gate done"}
    return runner


def _batch(goals, *, max_children: int, runner=None, **kw):
    kwargs = {
        "goals": goals, "context": None, "toolsets": None, "role": "test", "model": None,
        "session_key": _SESS,
        "runner": runner if runner is not None else (lambda: {"status": "completed", "summary": "ok"}),
        "max_async_children": max_children,
    }
    kwargs.update(kw)
    return ad.dispatch_async_delegation_batch(**kwargs)


def test_fanout_call_charges_its_child_weight_and_overflow_queues_then_drains(monkeypatch):
    """Fire #12 shape: cap 2, two 2-task calls. The first charges the full pool; the second
    must QUEUE (slot accounting let both run — 4 concurrent agents on a 2-agent pool) and the
    drain launches it once the first call's child-weight frees."""
    _knobs(monkeypatch, max_children=2)
    a_started, a_release = threading.Event(), threading.Event()
    b_started = threading.Event()

    def b_runner():
        b_started.set()
        return {"status": "completed", "summary": "ok"}

    handle_a = _batch(["task-1", "task-2"], max_children=2,
                      runner=_gated_runner(a_started, a_release))
    assert handle_a["status"] == "dispatched"
    assert a_started.wait(5), "the first call's worker never started"

    handle_b = _batch(["task-3", "task-4"], max_children=2, runner=b_runner)
    # RED (slot accounting): handle_b is "dispatched" here — both 2-task calls run at once.
    assert handle_b["status"] == "queued"

    a_release.set()
    assert b_started.wait(5), "the drain must launch the queued call when the child-weight frees"


def test_oversized_single_call_still_admits_on_an_empty_pool(monkeypatch):
    """Preservation guard: a 3-task call under cap 2 charges min(3, 2) = 2 and admits on an
    empty pool — default batch mode must not break (in-unit parallelism is bounded by the
    per-call executor, not by admission)."""
    _knobs(monkeypatch, max_children=2)
    handle = _batch(["t1", "t2", "t3"], max_children=2)
    assert handle["status"] == "dispatched"