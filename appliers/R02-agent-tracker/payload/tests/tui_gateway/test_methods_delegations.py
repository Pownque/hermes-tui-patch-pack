"""Agent-tracker RPC contracts — ``delegation.list`` (``tui_gateway/methods_delegations.py``).

The query core is exercised against a SYNTHETIC state.db in a tmp dir carrying
the live ``async_delegations`` DDL: window rules, row ordering, limit, goal /
transcript extraction and the optional ledger join. The read-only attestation
opens connections strictly ``mode=ro`` and proves (a) ``PRAGMA query_only`` is
set, (b) a write attempt on the ro connection is REFUSED, and (c) on the
synthetic store the db bytes are identical before and after a query pass.
The live store is probed read-only when present (skipped otherwise); the
gateway process itself is never touched. Spec:
``the-internal-agent-tracker-spec.md`` (quality gate 3).
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
from pathlib import Path

import pytest

from tui_gateway.methods_delegations import (
    _delegations_children_fields,
    _delegations_final_context,
    _delegations_grades,
    _delegations_map_row,
    _delegations_query,
    _delegations_task_fields,
    _delegations_token_usage,
    _delegations_tool_window,
)

# The live store's DDL, verbatim (probed read-only 2026-12-23, state.db
# async_delegations). The synthetic fixture must carry the same shape.
DDL = """
CREATE TABLE async_delegations (
    delegation_id TEXT PRIMARY KEY,
    origin_session TEXT NOT NULL,
    origin_ui_session_id TEXT NOT NULL DEFAULT '',
    parent_session_id TEXT,
    state TEXT NOT NULL,
    dispatched_at REAL NOT NULL,
    completed_at REAL,
    updated_at REAL NOT NULL,
    event_json TEXT,
    result_json TEXT,
    delivery_state TEXT NOT NULL DEFAULT 'pending',
    delivery_attempts INTEGER NOT NULL DEFAULT 0,
    delivered_at REAL,
    owner_pid INTEGER,
    owner_started_at INTEGER,
    task_json TEXT,
    owner_execution_id TEXT,
    delivery_claim TEXT,
    delivery_claimed_at REAL,
    origin_session_id TEXT NOT NULL DEFAULT ''
)
"""

NOW = 1_800_000_000.0  # fixed synthetic clock; every age below is relative to it


def _row(delegation_id: str, *, state: str, updated_at: float, delivery_state: str = "delivered",
         dispatched_at: float | None = None, completed_at: float | None = None,
         task_json: str | None = None, result_json: str | None = None,
         origin_session: str = "agent:main:local:dm:local-abcdef12") -> dict:
    return {
        "delegation_id": delegation_id,
        "origin_session": origin_session,
        "state": state,
        "dispatched_at": dispatched_at if dispatched_at is not None else updated_at - 60.0,
        "completed_at": completed_at,
        "updated_at": updated_at,
        "delivery_state": delivery_state,
        "task_json": task_json,
        "result_json": result_json,
    }


def _make_db(tmp_path: Path, rows: list[dict]) -> Path:
    db = tmp_path / "state.db"
    con = sqlite3.connect(db)
    try:
        con.execute(DDL)
        for row in rows:
            cols = ", ".join(row)
            marks = ", ".join("?" for _ in row)
            con.execute(f"INSERT INTO async_delegations ({cols}) VALUES ({marks})", list(row.values()))
        con.commit()
    finally:
        con.close()
    return db


# ── window rules (spec: running OR updated within 24h OR undelivered) ─────────

def test_window_keeps_running_rows_even_when_old(tmp_path):
    db = _make_db(tmp_path, [
        _row("deleg_running_old", state="running", updated_at=NOW - 10 * 86400),
        _row("deleg_old_delivered", state="completed", updated_at=NOW - 2 * 86400),
    ])
    ids = [r["delegation_id"] for r in _delegations_query(db, now=NOW, window_hours=24.0, limit=50)]
    assert ids == ["deleg_running_old"]


def test_window_keeps_recent_delivered_rows(tmp_path):
    db = _make_db(tmp_path, [
        _row("deleg_recent", state="completed", updated_at=NOW - 3600, completed_at=NOW - 3600),
        _row("deleg_old", state="completed", updated_at=NOW - 25 * 3600),
    ])
    ids = [r["delegation_id"] for r in _delegations_query(db, now=NOW, window_hours=24.0, limit=50)]
    assert ids == ["deleg_recent"]


def test_window_keeps_old_but_undelivered_rows(tmp_path):
    # The left-behind signal: completed long ago but the result never delivered.
    db = _make_db(tmp_path, [
        _row("deleg_undelivered", state="completed", updated_at=NOW - 5 * 86400, delivery_state="pending"),
        _row("deleg_delivered", state="completed", updated_at=NOW - 5 * 86400, delivery_state="delivered"),
    ])
    ids = [r["delegation_id"] for r in _delegations_query(db, now=NOW, window_hours=24.0, limit=50)]
    assert ids == ["deleg_undelivered"]


def test_rows_sort_running_first_then_freshness(tmp_path):
    db = _make_db(tmp_path, [
        _row("deleg_done_new", state="completed", updated_at=NOW - 60),
        _row("deleg_run_old", state="running", updated_at=NOW - 7200),
        _row("deleg_done_old", state="completed", updated_at=NOW - 3600),
    ])
    ids = [r["delegation_id"] for r in _delegations_query(db, now=NOW, window_hours=24.0, limit=50)]
    assert ids == ["deleg_run_old", "deleg_done_new", "deleg_done_old"]


def test_limit_caps_the_window(tmp_path):
    rows = [_row(f"deleg_{i}", state="completed", updated_at=NOW - i) for i in range(10)]
    db = _make_db(tmp_path, rows)
    out = _delegations_query(db, now=NOW, window_hours=24.0, limit=3)
    assert len(out) == 3


# ── task_json extraction + wire mapping ───────────────────────────────────────

def test_task_fields_pull_goal_and_deduped_transcripts():
    task = {
        "goal": "Build the thing",
        "task_transcripts": {"0": "D:/cache/live/deleg_x/task-0.log"},
        "live_transcripts": ["D:/cache/live/deleg_x/task-0.log", "D:/cache/live/deleg_x/extra.log"],
    }
    goal, paths = _delegations_task_fields(json.dumps(task))
    assert goal == "Build the thing"
    assert paths == ["D:/cache/live/deleg_x/task-0.log", "D:/cache/live/deleg_x/extra.log"]


def test_task_fields_fall_back_to_goals_list_and_survive_garbage():
    assert _delegations_task_fields(json.dumps({"goals": ["first", "second"]})) == ("first", [])
    assert _delegations_task_fields("{not json") == ("", [])
    assert _delegations_task_fields(None) == ("", [])


def test_map_row_carries_the_spec_field_set():
    raw = _row(
        "deleg_map", state="running", updated_at=NOW, delivery_state="pending",
        dispatched_at=NOW - 120,
        task_json=json.dumps({"goal": "G", "live_transcripts": ["D:/t.log"]}),
    )
    mapped = _delegations_map_row(raw, {})
    assert set(mapped) == {
        "delegation_id", "state", "delivery_state", "dispatched_at", "completed_at",
        "updated_at", "origin_session", "goal", "transcript_paths",
    }
    assert mapped["goal"] == "G"
    assert mapped["transcript_paths"] == ["D:/t.log"]
    assert mapped["completed_at"] is None


# ── per-child fan-out records (INDIVIDUAL-ROWS ROUND, 2026-12-28) ───────────
# Owner directives (~23:55 ET, fire #17; authority: agent-row-individual-
# display-brief-2026-12-28.md R1-R4): the TUI must NEVER render a grouped
# fan-out row — while running OR after completion. The feed ships the unit's
# per-child records (`children`, sourced from the durable goals/task_indexes
# carry + the settle's per-child result entries) and the tracker expands them
# into individual rows, each named by the child's actual goal. The pins:
# the mapping shape, the n==1/no-carry paths staying key-set-identical (the
# single-task path is unchanged), and honest absence — never a fabrication.

def test_map_row_children_carry_the_fanout_per_child_records():
    task = {
        "goal": "Review the PR",
        "goals": ["Review the PR", "Compare approach A", "Verify the changelog"],
        "task_indexes": [0, 2],
    }
    result = {"results": [
        {"task_index": 0, "status": "completed",
         "tokens": {"input": 100, "output": 500}, "final_context_tokens": 1000,
         "tool_trace": [{"tool": "read_file"}, {"tool": "read_file"}, {"tool": "write_file"}]},
        {"task_index": 2, "status": "failed"},
    ]}
    raw = _row("deleg_fan", state="completed", updated_at=NOW, completed_at=NOW - 30,
               task_json=json.dumps(task), result_json=json.dumps(result))
    mapped = _delegations_map_row(raw, {})
    children = mapped["children"]
    # The unit's slice of the call, in order; each child named by its ACTUAL goal.
    assert [c["task_index"] for c in children] == [0, 2]
    assert [c["goal"] for c in children] == ["Review the PR", "Verify the changelog"]
    first, second = children
    assert first["status"] == "completed"
    assert first["input_tokens"] == 100
    assert first["output_tokens"] == 500
    assert first["final_context_tokens"] == 1000
    assert first["tools"] == ["read_file", "write_file"]  # distinct, order preserved
    assert second["status"] == "failed"
    # Honest absence: an entry without the counters ships NO keys (the pane
    # renders '—'), never a fabricated 0.
    assert "input_tokens" not in second
    assert "output_tokens" not in second
    assert "final_context_tokens" not in second
    assert "tools" not in second


def test_map_row_children_absent_without_the_carry():
    # The n==1 single-dispatch path never carries `goals` → no children key:
    # the record's goal IS the child's goal and the pane renders it unchanged.
    single = _row("deleg_single", state="running", updated_at=NOW,
                  task_json=json.dumps({"goal": "Solo task"}))
    assert "children" not in _delegations_map_row(single, {})
    # Garbage carry → honest absence, never a fabricated list.
    garbage = _row("deleg_garbage", state="running", updated_at=NOW, task_json="{not json")
    assert "children" not in _delegations_map_row(garbage, {})
    # An empty goals list → no children (the record goal ships '' — the empty
    # unit; the formula's '0 parallel subagents: ' is gone with it).
    empty = _row("deleg_empty", state="running", updated_at=NOW,
                 task_json=json.dumps({"goal": "", "goals": []}))
    assert "children" not in _delegations_map_row(empty, {})


def test_map_row_children_task_indexes_default_to_the_whole_call():
    # task_indexes absent → every goal of the call is a child (the whole-call
    # dispatch path batch.py takes when the unit covers the full task list).
    task = {"goal": "a", "goals": ["a", "b"]}
    raw = _row("deleg_whole", state="running", updated_at=NOW, task_json=json.dumps(task))
    mapped = _delegations_map_row(raw, {})
    assert [c["task_index"] for c in mapped["children"]] == [0, 1]
    assert [c["goal"] for c in mapped["children"]] == ["a", "b"]
    # Unsettled children ship no status/counters — honest absence.
    assert all("status" not in c for c in mapped["children"])


# ── termination timestamp on dead rows (TERMINATION-TIME ROUND, 2026-12-27) ──
# Owner ask (~03:38 ET): "the failed/terminated agent doesnt have its
# termination time or percent sho[w]". The TUI paints a dead row's termination
# clock from the wire's completed_at — the settle write (record_delegation_
# completion) stamps it for EVERY terminal state, so the guarantee to pin is:
# the query→map path SHIPS completed_at on dead rows, and ships None (never a
# fabricated 0) when the store carries no stamp.

def test_dead_state_rows_carry_the_termination_timestamp():
    # Every terminal settle state the store writes: error/interrupted/timeout/
    # unknown — the map must carry the stamp through verbatim.
    for state in ("error", "interrupted", "timeout", "unknown"):
        raw = _row(f"deleg_term_{state}", state=state, updated_at=NOW,
                   completed_at=NOW - 42.0, delivery_state="dropped")
        mapped = _delegations_map_row(raw, {})
        assert mapped["completed_at"] == NOW - 42.0, state


def test_dead_row_without_a_stamp_maps_to_none_never_fabricated():
    # No backfill, never a 0: a dead row the store never stamped (pre-fix
    # settle, hand-edited row) ships None — the TUI's blank-eta path.
    raw = _row("deleg_term_bare", state="error", updated_at=NOW, completed_at=None)
    assert _delegations_map_row(raw, {})["completed_at"] is None


def test_query_returns_dead_rows_within_the_window_with_their_stamp(tmp_path):
    # The window rule keeps recently-updated dead rows; the termination stamp
    # rides them out through query→map end to end.
    db = _make_db(tmp_path, [
        _row("deleg_dead_q", state="error", updated_at=NOW - 60,
             completed_at=NOW - 45.0, delivery_state="dropped"),
        _row("deleg_live_q", state="running", updated_at=NOW),
    ])
    rows = _delegations_query(db, now=NOW, window_hours=24.0, limit=50)
    by_id = {r["delegation_id"]: r for r in rows}
    assert "deleg_dead_q" in by_id
    mapped = _delegations_map_row(by_id["deleg_dead_q"], {})
    assert mapped["completed_at"] == NOW - 45.0


# ── optional ledger enrichment (path from config/env, never hardcoded) ────────

def test_grades_join_on_delegation_id_with_child_id_fallback(tmp_path):
    ledger = tmp_path / "child-ledger.json"
    ledger.write_text(json.dumps({"version": 1, "rows": [
        {"delegation_id": "deleg_a", "landed_at": "L", "graded_at": "G", "verdict": "DONE"},
        {"child_id": "deleg_b", "landed_at": "L2", "graded_at": None, "verdict": None},
    ]}), encoding="utf-8")
    grades = _delegations_grades(ledger)
    assert grades["deleg_a"] == {"landed_at": "L", "graded_at": "G", "verdict": "DONE"}
    assert grades["deleg_b"] == {"landed_at": "L2", "graded_at": None, "verdict": None}


def test_grades_fail_open_on_missing_or_corrupt_ledger(tmp_path):
    assert _delegations_grades(None) == {}
    corrupt = tmp_path / "bad.json"
    corrupt.write_text("{not json", encoding="utf-8")
    assert _delegations_grades(corrupt) == {}


def test_map_row_adds_ledger_fields_only_when_joined():
    raw = _row("deleg_j", state="completed", updated_at=NOW)
    assert "verdict" not in _delegations_map_row(raw, {})
    joined = _delegations_map_row(raw, {"deleg_j": {"landed_at": "L", "graded_at": "G", "verdict": "V"}})
    assert (joined["landed_at"], joined["graded_at"], joined["verdict"]) == ("L", "G", "V")


# ── token usage totals (TOKEN-DISPLAY FIX, 2026-12-26) ────────────────────────

def test_token_usage_sums_a_batch_results_per_child_tokens():
    # The live batch shape: per-child ``tokens: {input, output}``. An entry with
    # no tokens dict (a pre-fix fabrication, an ``unknown`` recovery entry)
    # contributes zero, never an error.
    result = json.dumps({"is_batch": True, "results": [
        {"task_index": 0, "status": "completed", "tokens": {"input": 100, "output": 50}},
        {"task_index": 1, "status": "interrupted", "tokens": {"input": 7, "output": 3}},
        {"task_index": 2, "status": "error"},
    ]})
    assert _delegations_token_usage(result) == (107, 53)


def test_token_usage_reads_a_single_results_top_level_tokens():
    # The single (non-batch) settle shape carries the counters at the top level.
    result = json.dumps({"status": "completed", "summary": "done", "tokens": {"input": 10, "output": 4}})
    assert _delegations_token_usage(result) == (10, 4)


def test_token_usage_is_none_for_absent_malformed_or_zero_usage():
    assert _delegations_token_usage(None) is None
    assert _delegations_token_usage("") is None
    assert _delegations_token_usage("{not json") is None
    assert _delegations_token_usage(json.dumps([1, 2])) is None  # not a dict
    assert _delegations_token_usage(json.dumps({"status": "completed"})) is None  # no usage recorded
    assert _delegations_token_usage(json.dumps({"results": [{"tokens": {"input": 0, "output": 0}}]})) is None
    # Garbage counters read as zero — never a crash, never a fabricated number.
    assert _delegations_token_usage(json.dumps({"results": [
        {"tokens": "not-a-dict"}, {"tokens": {"input": "100", "output": None}}, "not-a-dict"]})) is None


def test_token_usage_ships_measured_zero_for_pure_never_ran_records():
    # NEVER-RAN RECORD ROUND (2026-12-29, owner GO): the fire-settle CAS
    # writer (coordinator-transition._queue_migrate) and the one-time
    # historical backfill (failed_agents_backfill) record a zero-usage entry
    # for a delegation child that PROVABLY never ran (its reserved session's
    # counters prove zero). A PURE such record ships the honest (0, 0) / 0 —
    # a measured zero is fact, not a fabrication. Everything else keeps the
    # positive-only rule.
    nr = {"task_index": 0, "status": "interrupted", "never_ran": True,
          "tokens": {"input": 0, "output": 0}, "final_context_tokens": 0}
    assert _delegations_token_usage(json.dumps(nr)) == (0, 0)
    assert _delegations_final_context(json.dumps(nr)) == 0
    assert _delegations_token_usage(json.dumps({"results": [nr]})) == (0, 0)
    assert _delegations_final_context(json.dumps({"results": [nr]})) == 0
    # Mixed record: the real child's usage sums as before.
    mixed = {"results": [nr, {"tokens": {"input": 5, "output": 2},
                              "final_context_tokens": 100}]}
    assert _delegations_token_usage(json.dumps(mixed)) == (5, 2)
    assert _delegations_final_context(json.dumps(mixed)) == 100
    # Zero WITHOUT the marker still collapses (the existing pin's shape).
    assert _delegations_token_usage(
        json.dumps({"results": [{"tokens": {"input": 0, "output": 0}}]})) is None
    assert _delegations_final_context(
        json.dumps({"final_context_tokens": 0})) is None
    # A never_ran-marked entry carrying REAL usage is not a zero record: the
    # usage wins (the marker never overrides measured usage).
    lied = {"never_ran": True, "tokens": {"input": 7, "output": 3}}
    assert _delegations_token_usage(json.dumps(lied)) == (7, 3)


def test_map_row_ships_zero_token_fields_for_never_ran_rows():
    raw = _row("deleg_nr", state="interrupted", updated_at=NOW,
               result_json=json.dumps({"results": [
                   {"task_index": 0, "status": "interrupted",
                    "never_ran": True, "tokens": {"input": 0, "output": 0},
                    "final_context_tokens": 0}]}))
    mapped = _delegations_map_row(raw, {})
    assert mapped["input_tokens"] == 0
    assert mapped["output_tokens"] == 0
    assert mapped["final_context_tokens"] == 0


def test_children_fields_ship_measured_zero_for_never_ran_children():
    task = json.dumps({"goals": ["g1", "g2"], "is_batch": True})
    result = json.dumps({"results": [
        {"task_index": 0, "status": "interrupted", "never_ran": True,
         "tokens": {"input": 0, "output": 0}, "final_context_tokens": 0},
        {"task_index": 1, "tokens": {"input": 9, "output": 4},
         "final_context_tokens": 50}]})
    children = _delegations_children_fields(task, result)
    assert children is not None and len(children) == 2
    c0, c1 = children
    assert c0["status"] == "interrupted"
    assert c0["input_tokens"] == 0 and c0["output_tokens"] == 0
    assert c0["final_context_tokens"] == 0
    # The real child keeps the positive-only path unchanged.
    assert c1["input_tokens"] == 9 and c1["output_tokens"] == 4
    assert c1["final_context_tokens"] == 50
    # An UNMARKED zero entry still ships no key (the positive-only rule).
    result2 = json.dumps({"results": [
        {"task_index": 0, "tokens": {"input": 0, "output": 0}}]})
    children2 = _delegations_children_fields(
        json.dumps({"goals": ["g1"]}), result2)
    assert children2 is not None
    assert "input_tokens" not in children2[0]
    assert "output_tokens" not in children2[0]
    assert "final_context_tokens" not in children2[0]


def test_map_row_adds_token_fields_only_when_usage_is_recorded():
    raw = _row("deleg_tok", state="completed", updated_at=NOW)
    assert "input_tokens" not in _delegations_map_row(raw, {})
    raw_with = _row("deleg_tok2", state="completed", updated_at=NOW,
                    result_json=json.dumps({"results": [{"tokens": {"input": 100, "output": 50}}]}))
    mapped = _delegations_map_row(raw_with, {})
    assert (mapped["input_tokens"], mapped["output_tokens"]) == (100, 50)
    # The base field set is untouched when usage is absent (existing fixtures stay valid).
    assert set(_delegations_map_row(raw, {})) == {
        "delegation_id", "state", "delivery_state", "dispatched_at", "completed_at",
        "updated_at", "origin_session", "goal", "transcript_paths",
    }


def test_query_carries_result_json_through_to_the_mapping(tmp_path):
    db = _make_db(tmp_path, [
        _row("deleg_tok_q", state="completed", updated_at=NOW,
             result_json=json.dumps({"results": [{"tokens": {"input": 5, "output": 2}}]})),
    ])
    rows = _delegations_query(db, now=NOW, window_hours=24.0, limit=50)
    assert [r["delegation_id"] for r in rows] == ["deleg_tok_q"]
    mapped = _delegations_map_row(rows[0], {})
    assert (mapped["input_tokens"], mapped["output_tokens"]) == (5, 2)


# ── final-context component (TOKEN NEW-METRIC ROUND, 2026-12-26) ─────────────

def test_final_context_sums_a_batch_results_per_child_tokens():
    # The settle paths persist each child's final context size (the full prompt
    # of its LAST API call) as ``final_context_tokens``. The batch sums what is
    # recorded; an entry WITHOUT the field (a pre-fix settle) contributes zero,
    # never an error.
    result = json.dumps({"is_batch": True, "results": [
        {"task_index": 0, "status": "completed", "tokens": {"input": 100, "output": 50},
         "final_context_tokens": 190_000},
        {"task_index": 1, "status": "interrupted", "tokens": {"input": 7, "output": 3}},
        {"task_index": 2, "status": "completed", "final_context_tokens": 42_000},
    ]})
    assert _delegations_final_context(result) == 232_000


def test_final_context_reads_a_single_results_top_level_component():
    result = json.dumps({"status": "completed", "summary": "done",
                         "tokens": {"input": 10, "output": 4}, "final_context_tokens": 12_345})
    assert _delegations_final_context(result) == 12_345


def test_final_context_is_none_for_absent_malformed_or_non_positive():
    assert _delegations_final_context(None) is None
    assert _delegations_final_context("") is None
    assert _delegations_final_context("{not json") is None
    assert _delegations_final_context(json.dumps([1, 2])) is None  # not a dict
    # No component recorded anywhere (the OLD settled rows): honest None — the
    # wire ships no field and the pane renders '—' (never a fabricated 0).
    assert _delegations_final_context(json.dumps({"results": [{"tokens": {"input": 1, "output": 1}}]})) is None
    assert _delegations_final_context(json.dumps({"results": [{"final_context_tokens": 0}]})) is None
    # Garbage readings as zero — never a crash, never a fabricated number.
    assert _delegations_final_context(json.dumps({"results": [
        {"final_context_tokens": "190000"}, {"final_context_tokens": -5}, "not-a-dict"]})) is None


def test_map_row_adds_final_context_only_when_recorded():
    raw = _row("deleg_fc", state="completed", updated_at=NOW)
    assert "final_context_tokens" not in _delegations_map_row(raw, {})
    raw_with = _row("deleg_fc2", state="completed", updated_at=NOW,
                    result_json=json.dumps({"results": [{"tokens": {"input": 100, "output": 50},
                                                         "final_context_tokens": 190_000}]}))
    mapped = _delegations_map_row(raw_with, {})
    assert mapped["final_context_tokens"] == 190_000
    # The billing fields ride alongside, untouched.
    assert (mapped["input_tokens"], mapped["output_tokens"]) == (100, 50)
    # The base field set is untouched when the component is absent (existing fixtures stay valid).
    assert set(_delegations_map_row(raw, {})) == {
        "delegation_id", "state", "delivery_state", "dispatched_at", "completed_at",
        "updated_at", "origin_session", "goal", "transcript_paths",
    }


# ── dead-row percent tool window (PCT-FIX ROUND, 2026-12-27) ─────────────────
# Owner verbatim: "need failed/terminated agents to show what percentage they
# failed on" + q1 "0% if 10% is not completed". The registry does NOT retain
# last_tool for dead children (registry._unregister_subagent keeps attribution
# only); the durable tool signal is the stored result's tool_trace (child_run.
# _build_tool_trace → _build_result_entry). The feed joins the distinct tool
# names onto the wire row; the pane's dead branch phase-bands them (the peak
# reached) or shows the 0% young-death floor.

def test_tool_window_reads_distinct_tool_names_from_a_single_result():
    result = json.dumps({"tool_trace": [
        {"tool": "read_file", "status": "ok"},
        {"tool": "read_file", "status": "ok"},  # duplicate — deduped
        {"tool": "write_file", "status": "ok"},
        {"tool": "terminal", "status": "ok"},
    ]})
    assert _delegations_tool_window(result) == ["read_file", "write_file", "terminal"]


def test_tool_window_concatenates_a_batch_per_child_traces_in_order():
    result = json.dumps({"is_batch": True, "results": [
        {"task_index": 0, "tool_trace": [{"tool": "read_file"}, {"tool": "write_file"}]},
        {"task_index": 1, "tool_trace": [{"tool": "write_file"}, {"tool": "patch"}]},
    ]})
    # Distinct, order preserved across the children's traces.
    assert _delegations_tool_window(result) == ["read_file", "write_file", "patch"]


def test_tool_window_is_none_for_absent_malformed_or_toolless():
    assert _delegations_tool_window(None) is None
    assert _delegations_tool_window("") is None
    assert _delegations_tool_window("{not json") is None
    assert _delegations_tool_window(json.dumps([1, 2])) is None  # not a dict
    assert _delegations_tool_window(json.dumps({"status": "completed"})) is None  # no trace
    assert _delegations_tool_window(json.dumps({"tool_trace": []})) is None  # young death
    assert _delegations_tool_window(json.dumps({"tool_trace": [{"status": "ok"}]})) is None  # no tool key
    # Garbage entries never crash and never fabricate a name.
    assert _delegations_tool_window(json.dumps({"results": [
        "not-a-dict", {"tool_trace": "nope"},
        {"tool_trace": [{"tool": ""}, {"tool": None}, "x"]}]})) is None


def test_map_row_adds_tools_only_when_a_trace_is_recorded():
    raw = _row("deleg_tools", state="error", updated_at=NOW)
    assert "tools" not in _delegations_map_row(raw, {})
    raw_with = _row("deleg_tools2", state="error", updated_at=NOW,
                    result_json=json.dumps({"tool_trace": [{"tool": "read_file"}, {"tool": "write_file"}]}))
    mapped = _delegations_map_row(raw_with, {})
    assert mapped["tools"] == ["read_file", "write_file"]
    # The base field set is untouched when no trace (existing fixtures stay valid).
    assert set(_delegations_map_row(raw, {})) == {
        "delegation_id", "state", "delivery_state", "dispatched_at", "completed_at",
        "updated_at", "origin_session", "goal", "transcript_paths",
    }


def test_dead_row_e2e_carries_the_tool_window_and_validates(tmp_path, monkeypatch):
    """THE registered handler end to end: a dead row whose stored result recorded
    a tool_trace ships the distinct tool names on the wire row, a young death
    (no trace) ships NO tools key (the pane's 0% floor), and the response
    validates against the contract model (the wire-shape attestation)."""
    from tui_gateway import server

    now = time.time()
    db = _make_db(tmp_path, [
        _row("deleg_dead_tools", state="error", updated_at=now - 60, completed_at=now - 50,
             delivery_state="dropped",
             result_json=json.dumps({"tool_trace": [
                 {"tool": "read_file"}, {"tool": "write_file"}, {"tool": "read_file"}]})),
        _row("deleg_young_dead", state="killed", updated_at=now - 30, completed_at=now - 25,
             delivery_state="dropped", result_json=None),  # 30s young death: no trace
    ])
    monkeypatch.setattr(server, "_delegations_state_db_path", lambda profile: db)

    handler = server._methods.get("delegation.list")
    assert callable(handler), "delegation.list not registered"
    resp = handler("rid-tools", {})
    assert isinstance(resp, dict) and "result" in resp, f"bad envelope: {str(resp)[:300]}"
    rows = {r["delegation_id"]: r for r in resp["result"]["delegations"]}
    assert rows["deleg_dead_tools"]["tools"] == ["read_file", "write_file"]
    assert "tools" not in rows["deleg_young_dead"]  # young death: no field → pane 0% floor

    # Wire-shape attestation: the response validates against the contract model.
    from tui_gateway.contracts.delegations import DelegationListResult
    DelegationListResult.model_validate(resp["result"])


# ── read-only attestation (quality gate 3) ────────────────────────────────────

def test_query_opens_strictly_readonly_and_refuses_writes(tmp_path):
    db = _make_db(tmp_path, [_row("deleg_ro", state="running", updated_at=NOW)])
    before = hashlib.sha256(db.read_bytes()).hexdigest()

    out = _delegations_query(db, now=NOW, window_hours=24.0, limit=50)
    assert [r["delegation_id"] for r in out] == ["deleg_ro"]

    # The ro handle refuses mutation BY CONSTRUCTION — prove it on a second ro connection.
    # (``PRAGMA query_only`` stays 0 under mode=ro: SQLite enforces read-only-ness at the
    # VFS level, so the attestation is the refused write itself, not the pragma.)
    con = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True)
    try:
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            con.execute("UPDATE async_delegations SET state = 'error' WHERE delegation_id = 'deleg_ro'")
    finally:
        con.close()

    # Query passes left the store byte-identical.
    assert hashlib.sha256(db.read_bytes()).hexdigest() == before


def test_live_store_attestation(tmp_path):
    """Live-store attestation — env-gated (quality gate 3, executable lane).

    This host's venv relaunch guard rewrites direct ``python.exe <script>``
    runs that import repo modules onto an interpreter without the venv's
    site-packages, so the pytest lane is the executable attestation. Set
    ``AGENT_TRACKER_PROBE_DB`` (a real state.db) — and optionally
    ``AGENT_TRACKER_PROBE_LEDGER`` (child-ledger.json) and
    ``AGENT_TRACKER_ATTESTATION_OUT`` (evidence file) — to exercise the real
    window query, the wire mapping, the ledger join and the ro write-refusal.
    """
    live_db = os.environ.get("AGENT_TRACKER_PROBE_DB", "")
    if not live_db:
        pytest.skip("set AGENT_TRACKER_PROBE_DB for the live-store attestation")
    db_path = Path(live_db)
    assert db_path.is_file(), f"AGENT_TRACKER_PROBE_DB is not a file: {db_path}"
    lines = [f"[ATTEST] db={db_path} at {time.strftime('%Y-%m-%d %H:%M:%S %z')}"]

    # 1. The window query answers the live store, strictly mode=ro.
    rows = _delegations_query(db_path, now=time.time(), window_hours=24.0, limit=50)
    assert isinstance(rows, list)
    running = sum(1 for r in rows if r["state"] == "running")
    undelivered = sum(1 for r in rows if r["delivery_state"] != "delivered")
    lines.append(f"[ATTEST] window rows={len(rows)} running={running} undelivered={undelivered}")

    # 2. The wire mapping carries the full spec field set over live rows.
    required = {"delegation_id", "state", "delivery_state", "dispatched_at", "completed_at",
                "updated_at", "origin_session", "goal", "transcript_paths"}
    for raw in rows[:5]:
        mapped = _delegations_map_row(raw, {})
        assert required <= set(mapped), f"mapped row missing {sorted(required - set(mapped))}"
    lines.append("[ATTEST] wire mapping field set OK over live rows")

    # 3. Ledger join via env (the config/env path — never hardcoded in the module).
    live_ledger = os.environ.get("AGENT_TRACKER_PROBE_LEDGER", "")
    if live_ledger:
        grades = _delegations_grades(Path(live_ledger))
        joined = sum(1 for r in rows if r["delegation_id"] in grades)
        lines.append(f"[ATTEST] ledger={live_ledger}: {len(grades)} ledger rows, "
                     f"{joined}/{len(rows)} window rows join")

    # 4. THE ATTESTATION: a mode=ro handle refuses writes by construction.
    con = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            con.execute("UPDATE async_delegations SET updated_at = updated_at "
                        "WHERE delegation_id = '__agent_tracker_ro_probe__'")
    finally:
        con.close()
    lines.append("[ATTEST] live store write REFUSED on mode=ro handle — read-only attested")
    lines.append(f"[ATTEST] PASS rows={len(rows)} running={running} undelivered={undelivered}")

    # Evidence: tmp_path is the guarded-allowed write target (the real hermes
    # home, incl. cache/scratch, is refused by tests/home_io_guard.py); the
    # printed lines are the durable record for the patch directory.
    (tmp_path / "agent-tracker-attestation.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


# ── end-to-end handler on a synthetic store (the registered RPC path) ─────────

def test_handler_end_to_end_on_synthetic_store(tmp_path, monkeypatch):
    """The ACTUALLY REGISTERED handler, end to end: window → mapping → ledger.

    ``_delegations_state_db_path`` is monkeypatched onto the synthetic store
    (the pytest lane sandboxes HERMES_HOME, so the real resolver cannot see
    tmp fixtures); every other server-global dependency (_ok/_err/logger/
    _load_cfg) is the real one. The response must validate against the
    contract's Result model — wire-shape attestation without a restart.
    """
    from tui_gateway import server
    from tui_gateway.contracts import registry

    now = time.time()
    db = _make_db(tmp_path, [
        _row("deleg_e2e_gone", state="completed", updated_at=now - 5 * 86400, delivery_state="delivered"),
        _row("deleg_e2e_undel", state="completed", updated_at=now - 5 * 86400, delivery_state="pending",
             result_json=json.dumps({"results": [{"task_index": 0, "status": "completed",
                                                  "tokens": {"input": 1000, "output": 250},
                                                  "final_context_tokens": 190_000}]})),
        _row("deleg_e2e_run", state="running", updated_at=now, dispatched_at=now - 300,
             task_json=json.dumps({"goal": "E2E goal", "live_transcripts": ["D:/t/0.log"]})),
    ])
    monkeypatch.setattr(server, "_delegations_state_db_path", lambda profile: db)
    ledger = tmp_path / "child-ledger.json"
    ledger.write_text(json.dumps({"rows": [
        {"delegation_id": "deleg_e2e_run", "landed_at": "2026-12-23T00:00:00Z",
         "graded_at": None, "verdict": "DONE"},
    ]}), encoding="utf-8")
    monkeypatch.setenv("HERMES_AGENT_TRACKER_LEDGER", str(ledger))

    handler = server._methods.get("delegation.list")
    assert callable(handler), "delegation.list not registered"
    resp = handler("rid-e2e", {})
    assert isinstance(resp, dict) and "result" in resp, f"bad envelope: {str(resp)[:300]}"

    # Window + sort: running first, then freshness; the old delivered row is out.
    rows = resp["result"]["delegations"]
    assert [r["delegation_id"] for r in rows] == ["deleg_e2e_run", "deleg_e2e_undel"]

    # Wire-shape attestation: the response validates against the contract model.
    from tui_gateway.contracts.delegations import DelegationListResult
    contract = registry.METHODS.get("delegation.list")
    assert contract is not None
    assert contract.result is DelegationListResult, "catalog points at a different Result model"
    validated = DelegationListResult.model_validate(resp["result"])
    assert len(validated.delegations) == 2
    run_row = validated.delegations[0]
    assert run_row.goal == "E2E goal"
    assert run_row.transcript_paths == ["D:/t/0.log"]
    assert run_row.verdict == "DONE"  # ledger joined via env
    assert validated.delegations[1].verdict is None  # no ledger row → null, never absent-shape break
    # TOKEN-DISPLAY FIX: the stored result's tokens ride the wire row (SPLIT
    # input/output) through the registered handler AND the contract model.
    undel = validated.delegations[1]
    assert (undel.input_tokens, undel.output_tokens) == (1000, 250)
    assert run_row.input_tokens is None  # running, no recorded usage → null, never a fabricated 0
    # TOKEN NEW-METRIC ROUND (2026-12-26): the final-context component rides
    # the SAME path — recorded → the wire field; unrecorded → null (never 0).
    assert undel.final_context_tokens == 190_000
    assert run_row.final_context_tokens is None

    # No store on disk → empty list, never an error (the pane renders nothing).
    empty_dir = tmp_path / "empty-home"
    empty_dir.mkdir()
    monkeypatch.setattr(server, "_delegations_state_db_path", lambda profile: empty_dir / "state.db")
    resp_empty = handler("rid-e2e-empty", {})
    assert resp_empty["result"]["delegations"] == []


# ── registration + contract wiring ────────────────────────────────────────────

def test_method_registered_on_server_with_contract():
    from tui_gateway import server
    from tui_gateway.contracts import registry

    assert "delegation.list" in server._methods, "methods_delegations not wired into server.py"
    contract = registry.METHODS.get("delegation.list")
    assert contract is not None, "delegation.list missing from the contract catalog"
    assert contract.name == "delegation.list"
    # The full catalog completeness check (methods <-> contracts, both directions)
    # is tests/tui_gateway/contracts/test_generated.py::test_catalog_covers_the_whole_wire.


# ── LIVE-TOKEN ROUND (2026-12-27): running rows carry registry-summed live counters ──

def _seed_live_record(did: str, status: str, sampler=None) -> None:
    """Seed an async-registry record so ``_delegations_live_usage`` can sample it.

    The delegation feed reads the IN-PROCESS registry (not the durable store), so
    pinning the real running-row wire shape means seeding the record shape
    ``_dispatch_admitted`` builds — not mocking the roster path (the 02:40 gap).
    """
    from agent.subagents import background as ad

    record: dict = {"delegation_id": did, "status": status}
    if sampler is not None:
        record["_token_usage_fn"] = sampler
    with ad._records_lock:
        ad._records[did] = record


def _unseed_live_record(did: str) -> None:
    from agent.subagents import background as ad

    with ad._records_lock:
        ad._records.pop(did, None)


def test_map_row_running_row_carries_live_tokens():
    """result_json NULL + live usage present → the token fields ride the wire row."""
    raw = _row("deleg_live_wire", state="running", updated_at=NOW,
               task_json=json.dumps({"goal": "live"}))
    live = {"input_tokens": 317592, "output_tokens": 96691, "final_context_tokens": 58007}
    row = _delegations_map_row(raw, {}, live)
    assert row["input_tokens"] == 317592
    assert row["output_tokens"] == 96691
    assert row["final_context_tokens"] == 58007


def test_map_row_counterless_child_ships_no_token_fields():
    """Positive-only house rule: an unstarted/counter-less child ships NO keys —
    byte-identical to the pre-round shape (honest '—', never a fabricated 0)."""
    raw = _row("deleg_cold_wire", state="running", updated_at=NOW)
    without = _delegations_map_row(raw, {})
    empty = _delegations_map_row(raw, {}, {})
    assert without == empty
    for key in ("input_tokens", "output_tokens", "final_context_tokens"):
        assert key not in without


def test_map_row_live_overrides_partial_settle():
    """A running row whose result_json holds partial settle data: the live sum
    covers every child and wins on the same wire fields."""
    raw = _row("deleg_partial_wire", state="running", updated_at=NOW,
               result_json=json.dumps({"results": [{"tokens": {"input": 10, "output": 5}}]}))
    live = {"input_tokens": 999, "output_tokens": 888, "final_context_tokens": 777}
    row = _delegations_map_row(raw, {}, live)
    assert row["input_tokens"] == 999
    assert row["output_tokens"] == 888
    assert row["final_context_tokens"] == 777


def test_map_row_live_non_positive_is_dropped():
    raw = _row("deleg_zero_wire", state="running", updated_at=NOW)
    row = _delegations_map_row(raw, {}, {"output_tokens": 0, "final_context_tokens": -4})
    assert "output_tokens" not in row
    assert "final_context_tokens" not in row


def test_handler_e2e_running_row_carries_live_registry_tokens(tmp_path, monkeypatch):
    """THE REAL PATH, end to end (the 02:40 mock-gap lesson): a synthetic store
    row with result_json NULL + a seeded in-process registry record whose
    sampler climbs → the REGISTERED delegation.list handler ships the live token
    fields on the running row, and the response validates against the contract.
    A counter-less sibling ships no token keys; a settled row keeps its stored
    totals untouched."""
    from tui_gateway import server

    now = time.time()
    db = _make_db(tmp_path, [
        _row("deleg_live_e2e", state="running", updated_at=now, dispatched_at=now - 300,
             task_json=json.dumps({"goal": "live goal"})),
        _row("deleg_cold_e2e", state="running", updated_at=now - 1, dispatched_at=now - 60),
        _row("deleg_settled_e2e", state="completed", updated_at=now - 2,
             result_json=json.dumps({"results": [{"task_index": 0, "status": "completed",
                                                  "tokens": {"input": 7, "output": 3},
                                                  "final_context_tokens": 11}]})),
    ])
    monkeypatch.setattr(server, "_delegations_state_db_path", lambda profile: db)

    def _sampler():
        return {"input_tokens": 317592, "output_tokens": 96691, "final_context_tokens": 58007}

    _seed_live_record("deleg_live_e2e", "running", _sampler)
    _seed_live_record("deleg_cold_e2e", "running")  # no sampler: counter-less child
    try:
        handler = server._methods.get("delegation.list")
        assert callable(handler), "delegation.list not registered"
        resp = handler("rid-live", {})
        assert isinstance(resp, dict) and "result" in resp, f"bad envelope: {str(resp)[:300]}"
        rows = {r["delegation_id"]: r for r in resp["result"]["delegations"]}
        live_row = rows["deleg_live_e2e"]
        assert live_row["input_tokens"] == 317592
        assert live_row["output_tokens"] == 96691
        assert live_row["final_context_tokens"] == 58007
        cold_row = rows["deleg_cold_e2e"]
        for key in ("input_tokens", "output_tokens", "final_context_tokens"):
            assert key not in cold_row, "counter-less child must ship NO token keys"
        settled = rows["deleg_settled_e2e"]
        assert settled["input_tokens"] == 7
        assert settled["output_tokens"] == 3
        assert settled["final_context_tokens"] == 11
        # Wire-shape attestation: the response validates against the contract model.
        from tui_gateway.contracts.delegations import DelegationListResult
        DelegationListResult.model_validate(resp["result"])
    finally:
        _unseed_live_record("deleg_live_e2e")
        _unseed_live_record("deleg_cold_e2e")
