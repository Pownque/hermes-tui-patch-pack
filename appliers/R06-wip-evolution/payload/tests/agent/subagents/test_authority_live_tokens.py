"""LIVE-TOKEN AUTHORITY FIX (2026-12-27): the token trio on the AUTHORITY path's rows.

The E7 blind spot: the previous round pinned the live reading on the LEGACY
``subagent.list`` handler (``tui_gateway.methods_subagents._live_token_usage``) and graded
green, but every ``subagent.list`` from an authority-attached client (owner TUI, CLI,
probes) is served by the gateway AUTHORITY layer — ``ws.py`` ``_WS_OWNER_READ_METHODS`` →
``session_ancillary.handlers`` → ``read(kind='subagents')`` → ``_project`` →
``subagent_row`` — whose row builder emitted NO token keys at all, so live rows still
showed ``—``.

These tests pin the authority path: ``subagent_row`` (and the ``_project``
kind='subagents' wiring) emit the same positive-only trio the legacy reader emits, via
ONE shared implementation (``agent.subagents.token_usage.record_token_usage``) — keys
absent until positive, never a fabricated 0.
"""

from __future__ import annotations

from types import SimpleNamespace

from agent.subagents import token_usage
from gateway import session_ancillary
from tui_gateway.methods_subagents import _live_token_usage

_TOKEN_KEYS = ("input_tokens", "output_tokens", "final_context_tokens")


def _record(**counters):
    """A registry-shaped record whose ``agent`` carries the given counter attributes."""
    return {
        "subagent_id": "sa-authority", "parent_id": "owner-sess", "depth": 1,
        "goal": "probe goal", "delegation_id": "deleg-authority", "model": "test-model",
        "started_at": 123.0, "status": "running", "tool_count": 2,
        "last_tool": "read_file", "accepting_steer": True,
        "agent": SimpleNamespace(session_id="child-sess", **counters),
    }


# ── the shared reader: the rule itself ────────────────────────────────────────

def test_shared_reader_maps_the_trio_when_counters_are_positive():
    record = _record(session_prompt_tokens=1200, session_completion_tokens=340,
                     _last_prompt_size_tokens=50_000)
    assert token_usage.record_token_usage(record) == {
        "input_tokens": 1200, "output_tokens": 340, "final_context_tokens": 50_000}


def test_shared_reader_is_positive_only():
    """The _fabricated_entry rule: zero/negative counters ship NO keys — never a 0."""
    record = _record(session_prompt_tokens=0, session_completion_tokens=-5)
    assert token_usage.record_token_usage(record) == {}


def test_shared_reader_skips_bools_and_non_numbers():
    record = _record(session_prompt_tokens=True, session_completion_tokens="9",
                     _last_prompt_size_tokens=None)
    assert token_usage.record_token_usage(record) == {}


def test_shared_reader_truncates_float_counters():
    """int() truncation before the positivity check — 7.9 ships as 7, 0.4 as nothing."""
    record = _record(_last_prompt_size_tokens=7.9, session_prompt_tokens=0.4)
    assert token_usage.record_token_usage(record) == {"final_context_tokens": 7}


def test_shared_reader_without_an_agent_is_empty():
    assert token_usage.record_token_usage({"subagent_id": "sa-x"}) == {}
    assert token_usage.record_token_usage({"agent": None}) == {}


# ── the AUTHORITY path: subagent_row emits the keys ──────────────────────────

def test_authority_row_carries_positive_live_token_counters():
    row = session_ancillary.subagent_row(
        _record(session_prompt_tokens=1200, session_completion_tokens=340,
                _last_prompt_size_tokens=50_000))
    assert row["input_tokens"] == 1200
    assert row["output_tokens"] == 340
    assert row["final_context_tokens"] == 50_000
    # The row's pre-existing projection is untouched.
    assert row["subagent_id"] == "sa-authority"
    assert row["status"] == "running"
    assert row["child_session_id"] == "child-sess"


def test_authority_row_omits_token_keys_until_positive():
    row = session_ancillary.subagent_row(
        _record(session_prompt_tokens=0, session_completion_tokens=-3))
    assert not any(key in row for key in _TOKEN_KEYS)


def test_authority_row_without_an_agent_omits_token_keys():
    row = session_ancillary.subagent_row({"subagent_id": "sa-x", "goal": "g"})
    assert row["child_session_id"] is None
    assert not any(key in row for key in _TOKEN_KEYS)


def test_project_subagents_wiring_projects_rows_with_token_keys(monkeypatch):
    """The ``read(kind='subagents')`` projection routes every record through
    ``subagent_row`` — the wiring authority-attached clients actually ride."""
    records = [
        _record(session_prompt_tokens=800, session_completion_tokens=12,
                _last_prompt_size_tokens=2048),
        _record(session_prompt_tokens=0),
    ]
    monkeypatch.setattr(session_ancillary, "_require_current_route", lambda *a, **k: None)
    monkeypatch.setattr(session_ancillary, "_owner_objects", lambda *a, **k: (None, records))
    out = session_ancillary._project(None, None, {}, "subagents")
    assert out["delegations"] == []
    assert out["subagents"][0]["input_tokens"] == 800
    assert out["subagents"][0]["output_tokens"] == 12
    assert out["subagents"][0]["final_context_tokens"] == 2048
    assert not any(key in out["subagents"][1] for key in _TOKEN_KEYS)


# ── ONE implementation: both paths agree, and both delegate ──────────────────

def test_both_paths_agree_key_for_key():
    records = [
        _record(session_prompt_tokens=1200, session_completion_tokens=340,
                _last_prompt_size_tokens=50_000),
        _record(session_prompt_tokens=0, session_completion_tokens=7.9),
        _record(session_prompt_tokens=True, session_completion_tokens="x",
                _last_prompt_size_tokens=None),
        {"subagent_id": "sa-x", "goal": "g", "status": "running"},
    ]
    for record in records:
        legacy = _live_token_usage(record)
        row = session_ancillary.subagent_row(record)
        assert {key: value for key, value in row.items() if key in _TOKEN_KEYS} == legacy


def test_both_paths_route_through_the_shared_helper(monkeypatch):
    """Spy on the shared reader: BOTH call sites must resolve it at call time (the
    function-level import convention), so an inlined re-implementation fails here."""
    calls = []

    def spy(record):
        calls.append(record)
        return {"input_tokens": 1, "output_tokens": 2, "final_context_tokens": 3}

    monkeypatch.setattr(token_usage, "record_token_usage", spy)
    record = _record(session_prompt_tokens=99_999)
    row = session_ancillary.subagent_row(record)
    legacy = _live_token_usage(record)
    assert len(calls) == 2
    assert {key: row[key] for key in _TOKEN_KEYS} == {"input_tokens": 1, "output_tokens": 2,
                                                      "final_context_tokens": 3}
    assert legacy == {"input_tokens": 1, "output_tokens": 2, "final_context_tokens": 3}