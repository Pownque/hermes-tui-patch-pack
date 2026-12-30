"""TOKEN-DISPLAY FIX (2026-12-26): the interrupt/timeout/error fabrication paths
persist the child's recorded session token usage (positive-only), so a batch
whose children never returned still carries their partial usage into the
durable ``result_json`` the agent tracker's ``delegation.list`` feed sums.

The completed path already persists tokens via ``_build_result_entry``; these
tests pin the fabrication sibling. House rule: a child with nothing recorded
ships NO ``tokens`` key — honest unknown, never a fabricated 0.
"""
from types import SimpleNamespace

from agent.subagents.child_run import _fabricated_entry


def test_fabricated_entry_carries_the_positive_recorded_tokens():
    child = SimpleNamespace(_delegate_role="leaf", session_prompt_tokens=120, session_completion_tokens=30)
    entry = _fabricated_entry(0, "interrupted", "Stopped while waiting for the batch's shared prompt cache", child, 12.5)
    assert entry["tokens"] == {"input": 120, "output": 30}
    # The rest of the fabricated shape is untouched.
    assert entry["task_index"] == 0
    assert entry["status"] == "interrupted"
    assert entry["api_calls"] == 0
    assert entry["_child_role"] == "leaf"


def test_fabricated_entry_omits_tokens_when_nothing_was_recorded():
    # Unstarted child (``unstarted_auto``) / counter-less double: no key at all.
    bare = SimpleNamespace(_delegate_role="leaf")
    assert "tokens" not in _fabricated_entry(1, "error", "boom", bare)
    # Counters present but zero: still no key (never a fabricated 0).
    zero = SimpleNamespace(_delegate_role="leaf", session_prompt_tokens=0, session_completion_tokens=0)
    assert "tokens" not in _fabricated_entry(2, "timeout", "stale heartbeat", zero)


def test_fabricated_entry_includes_tokens_when_only_one_side_is_positive():
    child = SimpleNamespace(session_prompt_tokens=7, session_completion_tokens=0)
    entry = _fabricated_entry(3, "error", "provider rejected", child)
    assert entry["tokens"] == {"input": 7, "output": 0}
