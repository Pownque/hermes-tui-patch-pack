"""TOKEN NEW-METRIC ROUND (2026-12-26): the settle paths persist the child's
FINAL CONTEXT SIZE — the full prompt of its LAST API call (``_last_prompt_size_tokens``,
the window it ended with; stamped by ``agent.turn_usage.record_response_usage``
on every usage response) — as ``final_context_tokens`` on the result entry.

That component is what lets the agent tracker render the owner's "new tokens"
metric (total output + final context size) instead of the re-send-inflated
billing total. The billing ``tokens`` dict stays byte-identical: this round
ADDS a field, it removes nothing.

House rule (the ``_fabricated_entry`` pattern): positive-only — an unstarted
or counter-less child ships NO ``final_context_tokens`` key. Honest unknown,
never a fabricated 0.

Spec: the-internal-token-new-metric-round-brief-2026-12-26.md.
"""
from types import SimpleNamespace

from agent.subagents.child_run import _SchemaOutcome, _build_result_entry, _fabricated_entry


def _child(**over):
    """A completed-child double with the attributes ``_build_result_entry`` reads."""
    child = SimpleNamespace(
        _delegate_role="leaf",
        session_prompt_tokens=1_000,
        session_completion_tokens=250,
        model="m",
        _last_prompt_size_tokens=190_000,
    )
    for key, value in over.items():
        setattr(child, key, value)
    return child


def _completed_result():
    return {"final_response": "ok", "completed": True}


# ── _build_result_entry: the completed/interrupted settle path ────────────────

def test_build_result_entry_persists_the_final_context_when_positive():
    entry = _build_result_entry(_child(), _completed_result(), 0, 1.0, _SchemaOutcome(None, None, [], 0))
    assert entry["final_context_tokens"] == 190_000
    # The billing totals stay byte-identical — this round adds, never removes.
    assert entry["tokens"] == {"input": 1_000, "output": 250}


def test_build_result_entry_omits_final_context_when_never_recorded():
    # A child whose last attribute is absent (counter-less double): no key.
    child = _child()
    del child._last_prompt_size_tokens
    entry = _build_result_entry(child, _completed_result(), 0, 1.0, _SchemaOutcome(None, None, [], 0))
    assert "final_context_tokens" not in entry
    assert entry["tokens"] == {"input": 1_000, "output": 250}


def test_build_result_entry_omits_final_context_when_zero():
    # Never a fabricated 0: a zero window-size reading ships no key.
    entry = _build_result_entry(_child(_last_prompt_size_tokens=0), _completed_result(), 0, 1.0,
                                _SchemaOutcome(None, None, [], 0))
    assert "final_context_tokens" not in entry


# ── _fabricated_entry: the interrupt/timeout/error settle paths ───────────────

def test_fabricated_entry_carries_the_final_context_when_positive():
    child = SimpleNamespace(_delegate_role="leaf", session_prompt_tokens=120,
                            session_completion_tokens=30, _last_prompt_size_tokens=45_000)
    entry = _fabricated_entry(0, "timeout", "stale heartbeat", child, 12.5)
    assert entry["final_context_tokens"] == 45_000
    # The billing counters ride unchanged alongside.
    assert entry["tokens"] == {"input": 120, "output": 30}


def test_fabricated_entry_omits_final_context_when_unrecorded():
    # Unstarted / counter-less child: no key at all.
    bare = SimpleNamespace(_delegate_role="leaf")
    assert "final_context_tokens" not in _fabricated_entry(1, "error", "boom", bare)
    # Zero reading: still no key (never a fabricated 0).
    zero = SimpleNamespace(session_prompt_tokens=7, session_completion_tokens=0, _last_prompt_size_tokens=0)
    assert "final_context_tokens" not in _fabricated_entry(2, "timeout", "stale", zero)