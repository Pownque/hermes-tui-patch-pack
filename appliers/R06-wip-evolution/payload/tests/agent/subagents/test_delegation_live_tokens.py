"""LIVE-TOKEN ROUND (2026-12-27): live token counters on running delegation rows.

Pins the three legs the owner's tracker pane depends on, each at the layer that
owns it:

1. ``batch._batch_token_usage`` — the dispatch-injected sampler that sums the
   unit's children's RUNNING counters (the same positive-only trio the settle
   path persists).
2. ``batch._dispatch_unit`` — the real wiring: every background delegate_task
   routes through it, so the registry record always carries the sampler.
3. ``background.live_token_usage`` — the registry reader the gateway's
   ``delegation.list`` feed samples through (``methods_delegations``), gated by
   unit state and positive-only: an unstarted/counter-less child ships NO keys
   (honest '—', never a fabricated 0).
"""

from __future__ import annotations

import inspect
from dataclasses import fields
from types import SimpleNamespace
from typing import Any

import pytest

from agent.subagents import background as ad
from agent.subagents.batch import _Batch, _batch_token_usage, _dispatch_unit


@pytest.fixture(autouse=True)
def _clean_registry():
    """Surgically undo any record a test seeds — never touch the executor."""
    with ad._records_lock:
        before = set(ad._records)
    yield
    with ad._records_lock:
        for did in set(ad._records) - before:
            ad._records.pop(did, None)


def _child(**counters) -> SimpleNamespace:
    return SimpleNamespace(**counters)


# ── 1. the sampler: sums the trio, positive-only ──────────────────────────────

def test_batch_token_usage_sums_the_trio():
    children = [
        _child(session_prompt_tokens=100, session_completion_tokens=40,
               _last_prompt_size_tokens=500),
        _child(session_prompt_tokens=50, session_completion_tokens=10),
    ]
    assert _batch_token_usage(children) == {
        "input_tokens": 150, "output_tokens": 50, "final_context_tokens": 500}


def test_batch_token_usage_counterless_children_ship_no_keys():
    """The _fabricated_entry rule: an unstarted child (no counters yet)
    contributes NOTHING — never a fabricated 0."""
    assert _batch_token_usage([SimpleNamespace(), SimpleNamespace()]) == {}
    assert _batch_token_usage([]) == {}


def test_batch_token_usage_skips_bools_and_non_numbers():
    children = [_child(session_prompt_tokens=True, session_completion_tokens="9",
                       _last_prompt_size_tokens=None)]
    assert _batch_token_usage(children) == {}


def test_batch_token_usage_is_positive_only():
    children = [_child(session_prompt_tokens=0, session_completion_tokens=-5,
                       _last_prompt_size_tokens=3)]
    assert _batch_token_usage(children) == {"final_context_tokens": 3}


# ── 2. the dispatch wiring: _dispatch_unit injects the sampler ────────────────

def _unit(children):
    blanks: dict[str, Any] = {f.name: None for f in fields(_Batch)}
    batch = _Batch(**blanks)
    task = {"goal": "probe"}
    batch.task_list, batch.live_writers, batch.top_role = [task] * len(children), [], "leaf"
    batch.children = [(i, task, c) for i, c in enumerate(children)]
    batch.creds = {"model": None}
    return batch


def test_dispatch_unit_wires_the_live_token_sampler(monkeypatch):
    """The REAL path: ``_dispatch_unit`` hands the registry a ``token_usage_fn``
    that sums the unit's children — the same function the record stores and
    ``live_token_usage`` samples. (Every background delegate_task routes here,
    n==1 included.)"""
    seen = []
    monkeypatch.setattr(ad, "dispatch_async_delegation_batch",
                        lambda **kw: seen.append(kw) or {"status": "dispatched",
                                                         "delegation_id": "deleg_wire"})
    children = [
        _child(session_prompt_tokens=100, session_completion_tokens=40,
               _last_prompt_size_tokens=500),
        _child(session_prompt_tokens=50, session_completion_tokens=10),
    ]
    _dispatch_unit(_unit(children), "deleg_wire", None, {})
    assert len(seen) == 1
    fn = seen[0]["token_usage_fn"]
    assert fn() == {"input_tokens": 150, "output_tokens": 50, "final_context_tokens": 500}


def test_batch_dispatcher_defaults_token_usage_to_none():
    """Backward compat: callers that predate the round (cron, evals) dispatch
    without a sampler — the registry record simply carries no counters."""
    sig = inspect.signature(ad.dispatch_async_delegation_batch)
    assert sig.parameters["token_usage_fn"].default is None


# ── 3. the registry reader: state-gated, positive-only, never raises ──────────

def _seed(did: str, status: str, sampler=None) -> None:
    record: dict = {"delegation_id": did, "status": status}
    if sampler is not None:
        record["_token_usage_fn"] = sampler
    with ad._records_lock:
        ad._records[did] = record


def test_live_token_usage_samples_a_running_record():
    _seed("deleg_live_s", "running",
          lambda: {"input_tokens": 5, "output_tokens": 2, "final_context_tokens": 9})
    assert ad.live_token_usage("deleg_live_s") == {
        "input_tokens": 5, "output_tokens": 2, "final_context_tokens": 9}


def test_live_token_usage_queued_record_still_samples():
    """A queued unit owns a durable row and owes a completion — its children
    have not started, so the sampler's positive-only sum is empty, but the
    reader must not error on the state."""
    _seed("deleg_queued_s", "queued", lambda: {"output_tokens": 0})
    assert ad.live_token_usage("deleg_queued_s") == {}


def test_live_token_usage_unknown_id_is_empty():
    assert ad.live_token_usage("deleg_never_seen") == {}


def test_live_token_usage_settled_record_is_empty():
    """Settled: the settle path owns the row's token fields from now on."""
    _seed("deleg_done_s", "completed",
          lambda: {"input_tokens": 5, "output_tokens": 2, "final_context_tokens": 9})
    assert ad.live_token_usage("deleg_done_s") == {}


def test_live_token_usage_counterless_record_is_empty():
    """No sampler (legacy dispatch, or _finalize already cleared it): honest
    '—', never a fabricated 0."""
    _seed("deleg_cold_s", "running")
    assert ad.live_token_usage("deleg_cold_s") == {}


def test_live_token_usage_broken_sampler_is_empty():
    def _boom():
        raise RuntimeError("child went away")

    _seed("deleg_boom_s", "running", _boom)
    assert ad.live_token_usage("deleg_boom_s") == {}


def test_live_token_usage_is_positive_only():
    _seed("deleg_pos_s", "running",
          lambda: {"input_tokens": 0, "output_tokens": -3, "final_context_tokens": 7.9,
                   "junk": "12", "flag": True})
    assert ad.live_token_usage("deleg_pos_s") == {"final_context_tokens": 7}


def test_live_token_usage_non_dict_sampler_is_empty():
    _seed("deleg_nd_s", "running", lambda: None)
    assert ad.live_token_usage("deleg_nd_s") == {}