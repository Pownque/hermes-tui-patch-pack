"""Engine-tps poller contracts — the footer's system t/s gauge.

``tui_gateway/engine_tps.py`` is rebound onto the server module at import
(``bind_module``), so every seam below is monkeypatched on ``server`` — the
same pattern ``test_change_watcher.py`` uses for the change watcher.  No real
HTTP and no real poller thread: the url/fetch seams are faked per case and
broadcasts land in a list.  The live engine is never touched by this file.
"""

import time
from types import SimpleNamespace

import pytest

from tui_gateway import server


@pytest.fixture()
def tps_events(monkeypatch):
    """Reset poller state and capture ``engine.tps`` broadcasts."""
    server._reset_engine_tps_state()
    server._engine_tps_started = False

    events = []
    monkeypatch.setattr(
        server, "_broadcast_global_event", lambda ev, payload=None: events.append((ev, payload))
    )
    yield events
    server._reset_engine_tps_state()


def _fake_engine(monkeypatch, metrics):
    """Pin the poller at a fake loopback engine serving ``metrics``."""
    monkeypatch.setattr(server, "_engine_tps_metrics_url", lambda: "http://127.0.0.1:8080/metrics")
    monkeypatch.setattr(server, "_engine_tps_fetch", lambda url: metrics)


def _fake_engine_with_status(monkeypatch, metrics, status):
    """Pin the poller at a fake loopback engine serving ``metrics`` on /metrics
    and ``status`` on /v1/status (the prefill gauge's data source)."""
    monkeypatch.setattr(server, "_engine_tps_metrics_url", lambda: "http://127.0.0.1:8080/metrics")
    monkeypatch.setattr(
        server,
        "_engine_tps_fetch",
        lambda url: status if url.endswith("/v1/status") else metrics
    )


GENERATING = {"live": {"state": "generating", "tok_s": 264.9}}
IDLE = {"live": {"state": "idle", "tok_s": None}}


def _status(prompt_ms, at):
    """A /v1/status snapshot whose ``last_timings`` row reads like the live
    engine's (prompt_ms + the request's own ``at`` timestamp)."""
    return {"loaded": True, "asleep": False, "last_timings": {"prompt_ms": prompt_ms, "at": at}}


# ── state mapping (the footer formula) ────────────────────────────────

def test_state_reading_is_the_live_aggregate_while_generating():
    assert server._engine_tps_state(GENERATING) == (True, 264.9)


def test_state_falls_back_to_the_newest_history_sample_when_idle():
    metrics = {
        "live": {"state": "idle", "tok_s": None},
        "history": {"tok_s": [None, 0, 12.5, None, 40.0]},
    }

    # Newest-first scan: 40.0 wins over the older 12.5.
    assert server._engine_tps_state(metrics) == (False, 40.0)


def test_state_is_quiet_without_a_reading():
    assert server._engine_tps_state({}) == (False, None)
    assert server._engine_tps_state(IDLE) == (False, None)


def test_state_rejects_garbage_and_booleans():
    assert server._engine_tps_state({"live": "nonsense", "history": {"tok_s": "nope"}}) == (False, None)
    # bool is an int subclass — True must not read as a 1.0 t/s rate.
    assert server._engine_tps_state({"live": {"state": "generating", "tok_s": True}}) == (False, None)
    assert server._engine_tps_state({"live": {"state": "generating", "tok_s": 0}}) == (False, None)


# ── url derivation ────────────────────────────────────────────────────

def test_metrics_url_is_derived_from_a_loopback_base_url(monkeypatch):
    monkeypatch.setattr(server, "_load_cfg", lambda: {"model": {"base_url": "http://127.0.0.1:8080/v1"}})
    assert server._engine_tps_metrics_url() == "http://127.0.0.1:8080/metrics"


def test_metrics_url_refuses_remote_providers(monkeypatch):
    monkeypatch.setattr(
        server, "_load_cfg", lambda: {"model": {"base_url": "https://api.example.com/v1"}}
    )
    assert server._engine_tps_metrics_url() is None


def test_metrics_url_is_quiet_without_config(monkeypatch):
    def boom():
        raise RuntimeError("no config")

    monkeypatch.setattr(server, "_load_cfg", boom)
    assert server._engine_tps_metrics_url() is None


# ── tick behavior ─────────────────────────────────────────────────────

def test_tick_broadcasts_the_aggregate_and_dedupes(tps_events, monkeypatch):
    _fake_engine(monkeypatch, GENERATING)

    server._engine_tps_tick()
    assert tps_events == [("engine.tps", {"active": True, "tok_s": 264.9, "prefill_avg_ms": None, "prefill_last_ms": None})]

    # Same reading again → no re-broadcast (deduped by last_emit).
    server._engine_tps_tick()
    assert len(tps_events) == 1

    # Heartbeat: on the 20th tick the gauge is re-emitted even when unchanged,
    # so a TUI that connects mid-idle still picks it up.
    server._engine_tps_ticks = server._ENGINE_TPS_HEARTBEAT_EVERY - 1
    server._engine_tps_tick()
    assert len(tps_events) == 2


def test_tick_shows_the_dimmed_last_known_rate_after_going_idle(tps_events, monkeypatch):
    _fake_engine(monkeypatch, GENERATING)
    server._engine_tps_tick()

    _fake_engine(monkeypatch, IDLE)
    server._engine_tps_tick()
    assert tps_events[-1] == ("engine.tps", {"active": False, "tok_s": 264.9, "prefill_avg_ms": None, "prefill_last_ms": None})


def test_tick_hides_the_gauge_once_the_last_rate_goes_stale(tps_events, monkeypatch):
    _fake_engine(monkeypatch, GENERATING)
    server._engine_tps_tick()

    # Simulate ~100 s of idleness (> _ENGINE_TPS_STALE_AFTER_S = 90).
    server._engine_tps_last_active = time.monotonic() - 100
    _fake_engine(monkeypatch, IDLE)
    server._engine_tps_tick()
    assert tps_events[-1] == ("engine.tps", {"active": False, "tok_s": None, "prefill_avg_ms": None, "prefill_last_ms": None})


def test_tick_hides_only_after_sustained_failures(tps_events, monkeypatch):
    monkeypatch.setattr(server, "_engine_tps_metrics_url", lambda: "http://127.0.0.1:8080/metrics")
    monkeypatch.setattr(server, "_engine_tps_fetch", lambda url: None)

    for _ in range(server._ENGINE_TPS_DOWN_AFTER - 1):
        server._engine_tps_tick()
    assert tps_events == []  # one blip must not blank a working readout

    server._engine_tps_tick()  # 3rd consecutive failure
    assert tps_events == [("engine.tps", {"active": False, "tok_s": None, "prefill_avg_ms": None, "prefill_last_ms": None})]

    server._engine_tps_tick()  # 4th — already blanked, stay quiet
    assert len(tps_events) == 1

    # Recovery resets the failure counter and broadcasts again.
    _fake_engine(monkeypatch, GENERATING)
    server._engine_tps_tick()
    assert tps_events[-1] == ("engine.tps", {"active": True, "tok_s": 264.9, "prefill_avg_ms": None, "prefill_last_ms": None})


def test_tick_stays_quiet_without_a_local_engine(tps_events, monkeypatch):
    monkeypatch.setattr(server, "_engine_tps_metrics_url", lambda: None)

    def forbidden(url):
        pytest.fail("must not fetch without a local engine url")

    monkeypatch.setattr(server, "_engine_tps_fetch", forbidden)

    server._engine_tps_tick()
    assert tps_events == []


def test_tick_survives_a_garbage_snapshot(tps_events, monkeypatch):
    _fake_engine(monkeypatch, {"live": 5, "history": {"tok_s": "nope"}})

    server._engine_tps_tick()
    assert tps_events == [("engine.tps", {"active": False, "tok_s": None, "prefill_avg_ms": None, "prefill_last_ms": None})]


# ── prefill gauge (rolling average from /v1/status) ──────────────────

def test_status_url_mirrors_the_metrics_url_gate(monkeypatch):
    # The prefill source shares the metrics scrape's loopback gate: a remote
    # or unconfigured provider yields None here too and the segment hides.
    monkeypatch.setattr(server, "_engine_tps_metrics_url", lambda: "http://127.0.0.1:8080/metrics")
    assert server._engine_tps_status_url() == "http://127.0.0.1:8080/v1/status"

    monkeypatch.setattr(server, "_engine_tps_metrics_url", lambda: None)
    assert server._engine_tps_status_url() is None


def test_tick_carries_the_rolling_prefill_average(tps_events, monkeypatch):
    # Three completed requests, then an idle poll that re-reads the same row.
    _fake_engine_with_status(monkeypatch, GENERATING, _status(100.0, 1000.0))
    server._engine_tps_tick()
    _fake_engine_with_status(monkeypatch, GENERATING, _status(300.0, 1001.0))
    server._engine_tps_tick()
    _fake_engine_with_status(monkeypatch, GENERATING, _status(500.0, 1002.0))
    server._engine_tps_tick()

    assert tps_events[-1] == (
        "engine.tps",
        {"active": True, "tok_s": 264.9, "prefill_avg_ms": 300.0, "prefill_last_ms": 500.0},
    )

    # A poll between requests re-reads the same last_timings row — it must
    # not be counted twice, and the unchanged frame must not re-broadcast.
    server._engine_tps_tick()
    assert len(tps_events) == 3


def test_prefill_average_is_short_window_not_all_time(tps_events, monkeypatch):
    # 15 requests: the average spans only the last 10 samples, not all time.
    _fake_engine_with_status(monkeypatch, GENERATING, _status(100.0, 1000.0))
    server._engine_tps_tick()  # sample 1: 100.0
    for i in range(2, 16):
        _fake_engine_with_status(monkeypatch, GENERATING, _status(1000.0, 1000.0 + i))
        server._engine_tps_tick()

    assert tps_events[-1][1]["prefill_avg_ms"] == 1000.0  # the lone early 100.0 dropped out
    assert tps_events[-1][1]["prefill_last_ms"] == 1000.0


def test_tick_hides_prefill_when_the_status_endpoint_is_down(tps_events, monkeypatch):
    # /metrics healthy, /v1/status wedged → the prefill keys stay null while
    # the decode gauge keeps working.
    monkeypatch.setattr(server, "_engine_tps_metrics_url", lambda: "http://127.0.0.1:8080/metrics")
    monkeypatch.setattr(
        server, "_engine_tps_fetch", lambda url: None if url.endswith("/v1/status") else GENERATING
    )

    server._engine_tps_tick()
    assert tps_events[-1] == (
        "engine.tps",
        {"active": True, "tok_s": 264.9, "prefill_avg_ms": None, "prefill_last_ms": None},
    )


def test_tick_hides_prefill_once_the_last_sample_goes_stale(tps_events, monkeypatch):
    _fake_engine_with_status(monkeypatch, GENERATING, _status(250.0, 1000.0))
    server._engine_tps_tick()
    assert tps_events[-1][1]["prefill_avg_ms"] == 250.0

    # Simulate > _ENGINE_TPS_STALE_AFTER_S of no new request (mirrors the
    # t/s gauge's staleness rule).
    server._engine_tps_prefill_last_seen = time.monotonic() - 100
    server._engine_tps_tick()
    assert tps_events[-1][1]["prefill_avg_ms"] is None
    assert tps_events[-1][1]["prefill_last_ms"] is None


def test_prefill_rejects_garbage_and_booleans(tps_events, monkeypatch):
    # Garbage /v1/status snapshots never feed the window.
    _fake_engine_with_status(monkeypatch, GENERATING, {"last_timings": "nonsense"})
    server._engine_tps_tick()
    _fake_engine_with_status(monkeypatch, GENERATING, {"last_timings": {"prompt_ms": True, "at": 1000.0}})
    server._engine_tps_tick()
    _fake_engine_with_status(monkeypatch, GENERATING, {"last_timings": {"prompt_ms": 0, "at": 1001.0}})
    server._engine_tps_tick()
    _fake_engine_with_status(monkeypatch, GENERATING, {"last_timings": {"prompt_ms": -5.0, "at": 1002.0}})
    server._engine_tps_tick()
    # No request identity → cannot dedupe → skip rather than double-count.
    _fake_engine_with_status(monkeypatch, GENERATING, {"last_timings": {"prompt_ms": 120.0}})
    server._engine_tps_tick()

    assert tps_events[-1][1]["prefill_avg_ms"] is None
    assert tps_events[-1][1]["prefill_last_ms"] is None


# ── fetch + thread seams ──────────────────────────────────────────────

def test_fetch_returns_none_for_an_unreachable_port():
    # Port 1 on loopback is closed — connection refused, no engine involved.
    assert server._engine_tps_fetch("http://127.0.0.1:1/metrics") is None


def test_ensure_poller_starts_exactly_one_daemon_thread(monkeypatch, tps_events):
    started = []

    class FakeThread:
        def __init__(self, *, target, name, daemon):
            self.target = target
            self.name = name
            self.daemon = daemon
            started.append(self)

        def start(self):
            pass

    monkeypatch.setattr(server, "threading", SimpleNamespace(Thread=FakeThread))

    server._ensure_engine_tps_poller()
    server._ensure_engine_tps_poller()

    assert len(started) == 1
    assert started[0].name == "hermes-engine-tps"
    assert started[0].daemon is True
