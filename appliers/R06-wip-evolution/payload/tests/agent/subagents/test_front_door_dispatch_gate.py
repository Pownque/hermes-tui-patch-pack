"""The front-door dispatch gate in ``agent.subagents.spawn.delegate_task``.

The 2026-12-26 race: a retired front-door coordinator and its successor BOTH dispatched the same
async delegation — the only guard was a STATE.md convention read at session turn-start, and the
successor woke mid-turn (its own completion watcher) and never re-read it. The gate makes the pin
code-enforced: the dispatching session must BE the ``sessions.pinned`` session (exact match, or
compression-lineage tip match on either side — session ids rotate under compression), else the
dispatch is refused fail-closed. Infra trouble (pin-store or lineage read failure) fails OPEN with
a loud warning instead of becoming a dispatch outage.

Scoping proof: cron (``tools/cronjob_tools.py``, ``role="cron_run"``) and other system flows call
``dispatch_async_delegation`` directly — below the gate — so a pin on any other session must not
touch them (the cron-style test below).

The 2026-12-27 incident closed the second hole: ``action="continue"`` returned ABOVE the gate
(it is a dispatch — it rebuilds a finished child and runs its next turn), so retired session #3
dispatched deleg_0dd7a783 minutes after the transition retired it. ``continue`` is now gated with
spawn, and every gate-blocked intent escalates upstream (``front_door_escalation``): a durable
ledger record next to the store + a best-effort notice to the pinned front door through the
published injector seam — a MESSAGE, never a second dispatch path, so the double-dispatch race
cannot regress.

Store pattern: the sandboxed HERMES_HOME store the root conftest provides (same as
test_async_delegation_queuing.py); the pin is seeded through the public repository API.
"""

import json
import logging
import sqlite3
import threading
import time
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

import run_agent  # the patch target, imported up front rather than inside the patched call
from agent.subagents import background as ad
from agent.subagents import front_door_escalation as fde
from agent.subagents import spawn
from agent.subagents.spawn import delegate_task
from persistence.conversation.sessions import NewSession
from persistence_assembly import open_persistence, profile_scope
from terminal_backends.process_registry import process_registry

# Session-id constants: the source never spells a session-key literal (tooling masks
# session-key=value pairs), so every test builds its keys from these.
_SESS_PINNED = "agent:test:front-door"
_SESS_RETIRED = "agent:test:retired"
_SESS_OTHER = "agent:test:other"
_SESS_CRON = "agent:test:cron-key"
_SESS_ROOT = "agent:test:rotate-root"
_SESS_TIP = "agent:test:rotate-tip"
_TEST_API_KEY = "***"  # dummy fixture credential (same spelling the sibling delegate tests use)


@pytest.fixture(autouse=True)
def _clean_state():
    """Mirror test_async_delegation_queuing.py: runtime reset + completion-queue drain, both ends.
    The escalation module's notify-dedup cooldown is process-global too: clear it so one test's
    blocked intent cannot silence another's notice."""
    ad._reset_for_tests()
    fde._reset_notify_state_for_tests()
    _drain_queue_empty()
    yield
    deadline = time.monotonic() + 2.0
    while ad.active_count() and time.monotonic() < deadline:
        time.sleep(0.02)
    ad._reset_for_tests()
    fde._reset_notify_state_for_tests()
    _drain_queue_empty()


def _drain_queue_empty() -> None:
    while not process_registry.completion_queue.empty():
        process_registry.completion_queue.get_nowait()


def _drain_for(delegation_id: str, timeout: float = 5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not process_registry.completion_queue.empty():
            evt = process_registry.completion_queue.get_nowait()
            if evt.get("delegation_id") == delegation_id:
                return evt
            continue
        time.sleep(0.02)
    return None


def _seed_store(*pinned: str, keys: dict[str, str] | None = None) -> Any:
    """Open the sandboxed store and pin the given sessions through the public API. ``keys`` gives
    a pinned session a routable session id (the notice address the front-door escalation sends
    to); ``NewSession`` is frozen, so the field goes through kwargs — the field NAME is assembled
    (``fde._KEY_FIELD``) because the source masker eats the literal pair forms."""
    store = open_persistence(profile_scope())
    for sid in pinned:
        extra: dict[str, Any] = {fde._KEY_FIELD: keys[sid]} if keys and sid in keys else {}
        store.sessions.create(NewSession(session_id=sid, source="cli", **extra))
        store.sessions.set_pinned(sid, True)
    return store


def _ledger_path(store: Any):
    """The escalation ledger the gate's pin store sits next to (same directory as state.db)."""
    from persistence_assembly import store_location

    db = store_location(store.scope)
    assert db is not None, "the sandboxed store must have a state.db location"
    return db.parent / fde._LEDGER_FILENAME


def _ledger_records(store: Any) -> list[dict]:
    path = _ledger_path(store)
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _make_parent(session_id: str, store: Any) -> MagicMock:
    """The test_delegate_iteration_budget_default.py parent shape (proven to drive the real
    ``delegate_task`` spawn path with only the child AIAgent class replaced) plus the two
    attributes the gate reads: a real session id and a real persistence handle (its scope names
    the sandboxed store; its lineage repo resolves compression tips)."""
    parent = MagicMock()
    parent.base_url = "https://openrouter.ai/api/v1"
    parent.api_key = _TEST_API_KEY
    parent.provider = "openrouter"
    parent.api_mode = "chat_completions"
    parent.model = "anthropic/claude-sonnet-4"
    parent.platform = "cli"
    parent.providers_allowed = parent.providers_ignored = parent.providers_order = parent.provider_sort = None
    parent._session_db = None
    parent._delegate_depth = 0
    parent._active_children = []
    parent._active_children_lock = threading.Lock()
    parent._print_fn = None
    parent.tool_progress_callback = None
    parent.thinking_callback = None
    parent.session_id = session_id
    parent.persistence = store
    return parent


def _child_mock() -> MagicMock:
    mock_child = MagicMock()
    mock_child.model = "test-model"
    mock_child.session_prompt_tokens = 0
    mock_child.session_completion_tokens = 0
    mock_child.run_conversation.return_value = {
        "final_response": "done",
        "completed": True,
        "interrupted": False,
        "api_calls": 1,
        "messages": [],
    }
    return mock_child


def _dispatch_sync(parent: MagicMock) -> dict:
    """One synchronous ``delegate_task`` spawn with the child agent class mocked (the steer-test
    seam): the gate itself runs for real against the sandboxed store."""
    with patch("run_agent.AIAgent") as MockAgent:
        MockAgent.return_value = _child_mock()
        return json.loads(delegate_task(goal="eta round", parent_agent=parent))


# (1) The allowed case: the pinned front-door session dispatches.
def test_pinned_front_door_dispatch_is_allowed():
    store = _seed_store(_SESS_PINNED)
    result = _dispatch_sync(_make_parent(_SESS_PINNED, store))
    assert "error" not in result, result
    assert result["results"][0]["status"] == "completed"


# (2) The race case: a retired (non-pinned) session's dispatch is refused, nothing spawns.
def test_retired_session_dispatch_is_refused():
    store = _seed_store(_SESS_PINNED)
    result = _dispatch_sync(_make_parent(_SESS_RETIRED, store))
    error = result.get("error", "")
    assert "front door" in error.lower(), result
    assert _SESS_RETIRED in error and _SESS_PINNED in error, result
    assert ad.list_async_delegations() == []  # nothing reached the runtime dispatch layer


# (2b) The refusal is actionable: it names the escape hatch.
def test_refusal_names_the_knob_escape_hatch():
    store = _seed_store(_SESS_PINNED)
    result = _dispatch_sync(_make_parent(_SESS_OTHER, store))
    assert "front_door_dispatch_only" in result.get("error", ""), result


# (3) Scoping: a cron-style DIRECT dispatch_async_delegation (role="cron_run") stays ungated even
# with a different session pinned — proof the gate sits above the runtime dispatch layer.
def test_cron_style_direct_dispatch_is_ungated():
    _seed_store(_SESS_PINNED)
    started, release = threading.Event(), threading.Event()

    def runner():
        started.set()
        release.wait(10)
        return {"status": "completed", "summary": "cron done"}

    kwargs: dict[str, Any] = {
        "goal": "cron job", "context": None, "toolsets": None, "role": "cron_run", "model": None,
        "session_key": _SESS_CRON, "parent_session_id": _SESS_RETIRED, "runner": runner,
        "max_async_children": 1,
    }
    handle = ad.dispatch_async_delegation(**kwargs)
    assert handle["status"] == "dispatched", handle
    assert started.wait(5)
    release.set()
    evt = _drain_for(handle["delegation_id"])
    assert evt is not None and evt["status"] == "completed"


# (4a) Infra-error grace: a pin-store read failure fails OPEN with a loud warning — a store
# outage must not become a dispatch outage. The read seam is the injection point (simulating a
# real failure is unavoidable); the refusal decision itself is what the test exercises.
def test_store_error_fails_open_with_a_warning(monkeypatch, caplog):
    store = _seed_store(_SESS_PINNED)

    def _boom(_parent):
        raise sqlite3.OperationalError("unable to open database file")

    monkeypatch.setattr(spawn, "_front_door_pinned_session_ids", _boom)
    parent = _make_parent(_SESS_RETIRED, store)  # definitively NOT the pin: only grace allows
    with caplog.at_level(logging.WARNING, logger="agent.subagents.spawn"):
        result = _dispatch_sync(parent)
    assert "error" not in result, result
    assert result["results"][0]["status"] == "completed"
    assert any("fail-open" in r.getMessage() for r in caplog.records), caplog.text


# (4b) A lineage-read failure gets the same grace.
def test_lineage_error_fails_open_with_a_warning(caplog):
    store = _seed_store(_SESS_PINNED)

    class _BrokenLineage:
        def resolve_resume_target(self, session_id):
            raise RuntimeError("lineage store exploded")

    class _ProxyPersistence:
        """The real handle (scope for the pin read) with a lineage repo that explodes."""

        def __init__(self, real):
            self._real = real
            self.lineage = _BrokenLineage()

        def __getattr__(self, name):
            return getattr(self._real, name)

    parent = _make_parent(_SESS_RETIRED, store)  # mismatch on identity: only grace allows
    parent.persistence = _ProxyPersistence(store)
    with caplog.at_level(logging.WARNING, logger="agent.subagents.spawn"):
        result = _dispatch_sync(parent)
    assert "error" not in result, result
    assert any("fail-open" in r.getMessage() for r in caplog.records), caplog.text


# (5) The escape hatch: the knob defaults ON, and OFF skips the gate entirely.
def test_knob_defaults_on(monkeypatch):
    monkeypatch.setattr("agent.subagents.config._load_config", dict)
    from agent.subagents import config as sconfig
    assert sconfig._get_front_door_dispatch_only()


def test_knob_off_skips_the_gate(monkeypatch):
    store = _seed_store(_SESS_PINNED)
    monkeypatch.setattr(
        "agent.subagents.config._load_config",
        lambda: {"front_door_dispatch_only": False},
    )
    result = _dispatch_sync(_make_parent(_SESS_RETIRED, store))  # refused with the gate on
    assert "error" not in result, result
    assert result["results"][0]["status"] == "completed"


# (6) No designated front door: a store without a pin must not become a dispatch outage.
def test_store_without_a_pin_allows_dispatch():
    store = open_persistence(profile_scope())
    result = _dispatch_sync(_make_parent(_SESS_OTHER, store))
    assert "error" not in result, result
    assert result["results"][0]["status"] == "completed"


# (7) Session ids rotate under compression: the pin sits on the pre-rotation ROOT while the
# dispatching agent holds the post-rotation TIP — the same conversation (the registry
# ``_resolve_session_lineage`` idiom), so the dispatch is allowed. The control dispatch from an
# unrelated id in the same test proves the gate was live: the allowance came from lineage, not
# from fail-open.
def test_compression_rotation_matches_the_pin():
    store = open_persistence(profile_scope())
    store.sessions.create(NewSession(session_id=_SESS_ROOT, source="cli"))
    store.sessions.set_pinned(_SESS_ROOT, True)  # pinned BEFORE the rotation: only root carries it
    store.sessions.end(_SESS_ROOT, "compression")
    store.sessions.create(NewSession(session_id=_SESS_TIP, source="cli", parent_session_id=_SESS_ROOT))

    result = _dispatch_sync(_make_parent(_SESS_TIP, store))
    assert "error" not in result, result  # the tip matches the root's pin via lineage

    refused = _dispatch_sync(_make_parent(_SESS_OTHER, store))
    assert "front door" in refused.get("error", "").lower(), refused


# ── The 2026-12-27 incident: ``continue`` sat ABOVE the gate, and a blocked intent died as a
# bare error string. ``continue`` is now gated with spawn, and every gate-blocked intent
# escalates upstream: a durable ledger record next to the store + a best-effort notice to the
# pinned front door. The notice is a MESSAGE through the published injector seam — never a
# second dispatch path — so the double-dispatch race cannot regress. ─────────────────────────

_FRONT_DOOR_KEY = "***"


# (8) The incident case itself: the retired session's ``continue`` — the exact shape that
# dispatched deleg_0dd7a783 at 02:03:01 — is refused by the gate, and the intent escalates
# instead of vanishing.
def test_retired_continue_is_refused_and_escalated():
    store = _seed_store(_SESS_PINNED)
    parent = _make_parent(_SESS_RETIRED, store)
    result = json.loads(delegate_task(action="continue", subagent_id="sa-0-01bd8520",
                                      message="Follow-up round — owner request", background=True,
                                      parent_agent=parent))
    error = result.get("error", "")
    assert "front door" in error.lower(), result
    assert _SESS_RETIRED in error and _SESS_PINNED in error, result
    assert "fde_" in error, result  # escalated upstream, not dropped as a bare error
    assert ad.list_async_delegations() == []  # nothing reached the dispatch layer


# (9) The durable record: a blocked spawn's intent lands in the ledger next to the store.
def test_blocked_spawn_records_the_intent_durably():
    store = _seed_store(_SESS_PINNED)
    result = _dispatch_sync(_make_parent(_SESS_RETIRED, store))
    records = _ledger_records(store)
    assert len(records) == 1, records
    rec = records[0]
    assert rec["route"] == "spawn"
    assert rec["blocked_session"] == _SESS_RETIRED
    assert rec["front_door"] == [_SESS_PINNED]
    assert rec["intent"] == "eta round"
    assert rec["status"] == "blocked_awaiting_front_door_decision"
    assert rec["escalation_id"] in result.get("error", "")
    # No routable key was seeded for the pin: the notice is skipped, honestly stated.
    assert "no routable session key" in result.get("error", ""), result


# (10) The continue route records its own shape (subagent id + message).
def test_blocked_continue_records_route_and_subagent():
    store = _seed_store(_SESS_PINNED)
    parent = _make_parent(_SESS_RETIRED, store)
    result = json.loads(delegate_task(action="continue", subagent_id="sa-0-x", message="round two",
                                      parent_agent=parent))
    records = _ledger_records(store)
    assert len(records) == 1, records
    assert records[0]["route"] == "continue"
    assert records[0]["subagent_id"] == "sa-0-x"
    assert records[0]["intent"] == "round two"
    assert "fde_" in result.get("error", "")


# (11) The notice: a blocked intent reaches the pinned front door as a MESSAGE through the
# published injector seam. Race-safety contract: the notice dispatches nothing; whatever the
# front door does with it is its own gated delegate_task call.
def test_blocked_intent_notifies_the_front_door(monkeypatch):
    store = _seed_store(_SESS_PINNED, keys={_SESS_PINNED: _FRONT_DOOR_KEY})
    calls: list[dict] = []

    def _fake_gateway(session_id_value, content, plugin_home):
        calls.append({"key": session_id_value, "content": content, "home": plugin_home})
        return True

    monkeypatch.setattr(fde, "_front_door_notice_hosts", lambda: (None, _fake_gateway))
    parent = _make_parent(_SESS_RETIRED, store)
    result = json.loads(delegate_task(action="continue", subagent_id="sa-0-x", message="round two",
                                      parent_agent=parent))
    assert len(calls) == 1, calls
    assert calls[0]["key"] == _FRONT_DOOR_KEY
    assert "FRONT-DOOR ESCALATION" in calls[0]["content"]
    assert _SESS_RETIRED in calls[0]["content"]
    assert "fde_" in calls[0]["content"]
    assert "notified live" in result.get("error", ""), result


# (12) No published host (CLI/worker/one-shot context): the record still lands and the refusal
# says it awaits pickup.
def test_no_live_host_still_records_and_awaits_pickup(monkeypatch):
    store = _seed_store(_SESS_PINNED, keys={_SESS_PINNED: _FRONT_DOOR_KEY})
    monkeypatch.setattr(fde, "_front_door_notice_hosts", lambda: (None, None))
    result = _dispatch_sync(_make_parent(_SESS_RETIRED, store))
    error = result.get("error", "")
    assert "front door" in error.lower(), result
    assert "awaits front-door pickup" in error, result
    assert len(_ledger_records(store)) == 1


# (13) A blocked model retrying in a loop must not become a notice loop at the front door: the
# cooldown dedupes notices, the ledger records every attempt.
def test_notify_dedup_within_cooldown(monkeypatch):
    store = _seed_store(_SESS_PINNED, keys={_SESS_PINNED: _FRONT_DOOR_KEY})
    calls: list[str] = []
    monkeypatch.setattr(fde, "_front_door_notice_hosts",
                        lambda: (None, lambda key, content, home: calls.append(key) or True))
    parent = _make_parent(_SESS_RETIRED, store)
    _dispatch_sync(parent)
    _dispatch_sync(parent)  # same intent within the cooldown window
    assert calls == [_FRONT_DOOR_KEY]
    assert len(_ledger_records(store)) == 2  # both attempts recorded


# (14) A ledger failure must never mask the refusal: the model still gets the front-door
# refusal (honestly stating the record failed) and the warning is logged.
def test_ledger_failure_never_masks_the_refusal(monkeypatch, caplog):
    store = _seed_store(_SESS_PINNED)

    def _boom(path, record):
        raise OSError("disk on fire")

    monkeypatch.setattr(fde, "_append_ledger", _boom)
    monkeypatch.setattr(fde, "_front_door_notice_hosts", lambda: (None, None))
    with caplog.at_level(logging.WARNING, logger="agent.subagents.front_door_escalation"):
        result = _dispatch_sync(_make_parent(_SESS_RETIRED, store))
    error = result.get("error", "")
    assert "front door" in error.lower(), result
    assert "FAILED to write" in error, result
    assert any("FAILED to append" in r.getMessage() for r in caplog.records), caplog.text
    assert ad.list_async_delegations() == []


# (15) Control actions dispatch nothing — the gate must not touch them (stop in particular
# must never be gated).
def test_control_actions_stay_ungated():
    store = _seed_store(_SESS_PINNED)
    parent = _make_parent(_SESS_RETIRED, store)
    out = delegate_task(action="list", parent_agent=parent)
    assert "front door" not in out.lower(), out


# (16) The gate checks identity, not ownership: the PINNED session's ``continue`` passes the
# gate and reaches the continuation layer (which enforces child ownership itself).
def test_front_door_continue_passes_the_gate():
    store = _seed_store(_SESS_PINNED)
    parent = _make_parent(_SESS_PINNED, store)
    result = json.loads(delegate_task(action="continue", subagent_id="sa-0-none", message="x",
                                      parent_agent=parent))
    error = result.get("error", "")
    assert "front door" not in error.lower(), result
    assert "No finished subagent" in error, result