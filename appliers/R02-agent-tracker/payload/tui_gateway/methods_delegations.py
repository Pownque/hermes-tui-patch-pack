"""Read-only agent-tracker feed: ``delegation.list``.

Cross-session live view of the durable async-delegation store (state.db
``async_delegations``), rendered by the TUI's AgentTrackerPane above the
footer (owner-approved 2026-12-23, spec:
``the-internal-agent-tracker-spec.md``).

STRICTLY read-only: the store is opened through a ``mode=ro`` SQLite URI on
every call and closed immediately after. No activate/close/delete path exists
here and nothing in this module writes to state.db — the house rule per
``the-internal-child_ledger.py``'s header (state.db is mode=ro for every
consumer; the ledger JSON is the only writable store in that lane).

Optional ledger enrichment joins the coordinator's child ledger
(``child-ledger.json`` by convention) on ``delegation_id``, adding
``{landed_at, graded_at, verdict}``. The ledger path comes from config/env —
NEVER hardcoded: env ``HERMES_AGENT_TRACKER_LEDGER`` wins, then config key
``agent_tracker.ledger_path``; unset → rows ship without ledger fields.

Token usage totals (``input_tokens``/``output_tokens``, summed over a batch's
children) ship when the stored result recorded them — the same conditional
pattern as the ledger fields; rows without recorded usage omit them and the
pane renders '—' (honest unknown, never a fabricated 0). Since the TOKEN
NEW-METRIC round (2026-12-26) the stored result may also carry each child's
final context size (``final_context_tokens``) — the cell's "new tokens"
metric (output + final context) sums it with the output total. Since the
LIVE-TOKEN round (2026-12-27) a RUNNING row's counters are also sampled off
the in-process async registry (``agent.subagents.background.live_token_usage``)
and ride the same wire fields, so the cell climbs mid-execution; a
counter-less child still ships no keys.

Window (spec "Open questions" defaults in force): ``state='running'`` OR
``updated_at`` within the last ``window_hours`` (default 24) OR
``delivery_state != 'delivered'`` — undelivered results are the left-behind
signal ("no agent left behind"). Rows sort running-first, then by freshness.

Contract: ``tui_gateway/contracts/delegations.py`` (the catalog test fails on
a registered method without one). The RPC stays inert in a running gateway
until the owner fires the field-test restart.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import time
from pathlib import Path

from .method_ctx import HandlerRegistry, bind_module

_registry = HandlerRegistry()
method = _registry.method

# Standalone-import fallback: inside the gateway, bind_module rebinds every
# function onto server.py's namespace (``logger`` is plumbing — skipped), so
# this module's logger only serves direct unit-test imports.
logger = logging.getLogger(__name__)

# Window/scale defaults (spec defaults; both clamp-safe at the handler).
_DELEGATIONS_WINDOW_HOURS_DEFAULT = 24.0
_DELEGATIONS_WINDOW_HOURS_MAX = 24.0 * 30.0
_DELEGATIONS_LIMIT_DEFAULT = 50
_DELEGATIONS_LIMIT_CAP = 200

_ROW_COLUMNS = (
    "delegation_id", "state", "delivery_state", "dispatched_at", "completed_at",
    "updated_at", "origin_session", "origin_session_id", "task_json", "result_json",
)

_LEDGER_GRADE_FIELDS = ("landed_at", "graded_at", "verdict")


def _delegations_state_db_path(profile: str | None) -> Path | None:
    """Canonical state.db path for the requested profile (``None`` = launch profile's home).

    Resolution mirrors ``server._profile_db``'s read-only branch through
    ``persistence_assembly`` — never a hardcoded home/state.db join. A named
    profile that does not exist raises ``ProfileUnavailableError``, which the
    dispatcher turns into 4064 like every other profile-scoped method.
    """
    from persistence_assembly import profile_scope, store_location

    home = _profile_home(profile)  # None for the launch profile (server global)
    scope = profile_scope(home=home if home is not None else Path(_hermes_home))
    return store_location(scope)


def _delegations_ledger_path() -> Path | None:
    """Child-ledger JSON path from config/env — never hardcoded.

    Env ``HERMES_AGENT_TRACKER_LEDGER`` wins; then config key
    ``agent_tracker.ledger_path``. Neither set → ``None`` (rows ship without
    ledger enrichment; the pane simply renders no verdicts).
    """
    import os

    raw = str(os.environ.get("HERMES_AGENT_TRACKER_LEDGER") or "").strip()
    if raw:
        return Path(raw)
    try:
        cfg = _load_cfg()
    except Exception:  # health: config may be absent mid-restart; enrichment is optional
        cfg = {}
    section = cfg.get("agent_tracker") if isinstance(cfg, dict) else None
    if isinstance(section, dict):
        raw = str(section.get("ledger_path") or "").strip()
        if raw:
            return Path(raw)
    return None


def _delegations_grades(ledger_path: Path | None) -> dict[str, dict]:
    """``delegation_id`` → ``{landed_at, graded_at, verdict}`` from the ledger.

    Absent or corrupt ledger → ``{}`` (fail open: enrichment is optional and
    the tracker must never die on a malformed side document). Rows key on
    ``delegation_id`` with ``child_id`` as the ledger's own fallback.
    """
    if ledger_path is None:
        return {}
    try:
        data = json.loads(ledger_path.read_text(encoding="utf-8"))
    except Exception as exc:
        logger.debug("agent-tracker ledger unreadable at %s: %s", ledger_path, exc)
        return {}
    rows = data.get("rows") if isinstance(data, dict) else None
    grades: dict[str, dict] = {}
    if isinstance(rows, list):
        for row in rows:
            if not isinstance(row, dict):
                continue
            key = str(row.get("delegation_id") or row.get("child_id") or "").strip()
            if key:
                grades[key] = {field: row.get(field) for field in _LEDGER_GRADE_FIELDS}
    return grades


def _delegations_task_fields(task_json: str | None) -> tuple[str, list[str]]:
    """``(goal, transcript_paths)`` from a row's task_json; malformed → ``('', [])``.

    ``goal`` is the dispatch goal verbatim (the pane truncates); falls back to
    the first entry of the ``goals`` list. Transcript paths merge the per-task
    ``task_transcripts`` map with ``live_transcripts``, deduplicated in order —
    the Phase-2 drill-down will tail exactly these.
    """
    if not task_json:
        return "", []
    try:
        task = json.loads(task_json)
    except Exception:
        return "", []
    if not isinstance(task, dict):
        return "", []
    goal = str(task.get("goal") or "").strip()
    if not goal:
        goals = task.get("goals")
        if isinstance(goals, list) and goals:
            goal = str(goals[0] or "").strip()
    paths: list[str] = []
    transcripts = task.get("task_transcripts")
    if isinstance(transcripts, dict):
        paths.extend(str(v) for v in transcripts.values() if v)
    live = task.get("live_transcripts")
    if isinstance(live, list):
        paths.extend(str(v) for v in live if v)
    seen: set[str] = set()
    ordered = [p for p in paths if not (p in seen or seen.add(p))]
    return goal, ordered


def _delegations_token_count(value: object) -> int:
    """One stored token counter as a non-negative int; anything else reads as 0."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    return max(int(value), 0)


def _delegations_pure_never_ran(data: dict) -> bool:
    """True iff a stored result is a PURE measured never-ran record.

    NEVER-RAN RECORD ROUND (2026-12-29, owner GO): the fire-settle CAS
    writer (``coordinator-transition._queue_migrate``) and the one-time
    historical backfill (``failed_agents_backfill``) record a zero-usage
    entry — marked ``never_ran: true`` — for a delegation child that
    PROVABLY never ran (its reserved session's counters prove zero
    usage). That zero is MEASURED FACT, not a fabricated one: the house
    rule (``child_run._fabricated_entry``) forbids shipping unmeasured
    values, and a measured zero is exactly what the dead row's token cell
    should show. MIXED records (a never-ran child beside a real one) keep
    the positive-only rule — the real child's usage sums as before, and
    the never-ran child contributes its honest zero to that sum.
    """
    results = data.get("results")
    entries = results if isinstance(results, list) else [data]
    dicts = [e for e in entries if isinstance(e, dict)]
    return bool(dicts) and all(e.get("never_ran") is True for e in dicts)


def _delegations_token_usage(result_json: str | None) -> tuple[int, int] | None:
    """``(input, output)`` token totals a delegation's stored result recorded, else ``None``.

    The settle paths already persist usage durably: a batch result carries
    per-child ``tokens: {input, output}`` (``child_run._build_result_entry``, and
    since the token-display fix the interrupt/timeout/error fabrication entries
    too), a single result carries them at the top level, and a still-running
    batch's ``result_json`` accumulates its finished children via
    ``record_unit_child``. Entries without a ``tokens`` dict (a pre-fix
    fabrication, an ``unknown`` recovery entry) contribute zero. Absent,
    malformed or zero-usage results return ``None`` — the wire then ships no
    token fields and the pane renders '—' (honest unknown, never a fabricated 0).
    EXCEPTION (NEVER-RAN RECORD ROUND, 2026-12-29): a PURE measured
    never-ran record (every entry carries ``never_ran: true``; the recorded
    session proved zero usage) ships the honest ``(0, 0)`` pair instead of
    collapsing — a measured zero is fact, not a fabrication. Mixed records
    keep the positive-only rule.
    """
    if not result_json:
        return None
    try:
        data = json.loads(result_json)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    results = data.get("results")
    entries = results if isinstance(results, list) else [data]
    total_in = 0
    total_out = 0
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        tokens = entry.get("tokens")
        if not isinstance(tokens, dict):
            continue
        total_in += _delegations_token_count(tokens.get("input"))
        total_out += _delegations_token_count(tokens.get("output"))
    if total_in + total_out <= 0:
        if _delegations_pure_never_ran(data):
            return 0, 0  # measured never-ran: the session PROVED zero usage
        return None
    return total_in, total_out


def _delegations_final_context(result_json: str | None) -> int | None:
    """``final_context_tokens`` a delegation's stored result recorded, else ``None``.

    TOKEN NEW-METRIC ROUND (2026-12-26) counterpart of ``_delegations_token_usage``:
    the settle paths persist each child's FINAL context size — the full prompt of
    its LAST API call (``child_run._build_result_entry`` / ``_fabricated_entry``,
    positive-only) — and the tracker's cell renders the owner's "new tokens"
    metric (total output + final context) instead of the re-send-inflated
    billing total. Same entry walk: a batch sums the recorded children (an entry
    without the field — a pre-fix settle — contributes zero), a single result
    carries it at the top level. Absent, malformed or non-positive → ``None`` —
    the wire ships no field and the pane renders '—' (honest unknown; old rows
    never fabricate). EXCEPTION (NEVER-RAN RECORD ROUND, 2026-12-29): a PURE
    measured never-ran record ships the measured ``0`` — the pane then renders
    an honest 0 instead of '—' (mixed records keep the positive-only rule).
    """
    if not result_json:
        return None
    try:
        data = json.loads(result_json)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    results = data.get("results")
    entries = results if isinstance(results, list) else [data]
    total = 0
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        total += _delegations_token_count(entry.get("final_context_tokens"))
    if total <= 0:
        if _delegations_pure_never_ran(data):
            return 0  # measured never-ran: the session PROVED zero usage
        return None
    return total


def _delegations_tool_window(result_json: str | None) -> list[str] | None:
    """Distinct tool names the delegation's stored result recorded, else ``None``.

    PCT-FIX ROUND (2026-12-27): the dead-row percent signal. Owner verbatim:
    "need failed/terminated agents to show what percentage they failed on"
    (q1: "0% if 10% is not completed"). The registry does NOT retain
    ``last_tool`` for dead children (``registry._unregister_subagent`` keeps
    attribution only), so the durable tool signal is the stored result's
    ``tool_trace`` (``child_run._build_tool_trace`` → ``_build_result_entry``).
    The pane's dead branch (``agentTrackerStore.delegationPercent``) phase-bands
    this window — its MAX band is the peak phase the delegation reached — and a
    tool-less young death ships no field, so the pane shows its 0% young-death
    floor instead of '—'. Same entry walk as the token helpers: a batch's
    per-child traces concatenate in order, a single result carries its own.
    DISTINCT names, order preserved (the pane takes the max, so duplicates add
    nothing but wire bytes). Absent, malformed or tool-less → ``None`` — the
    wire ships no field and the pane renders the 0% floor, never a fabrication.
    """
    if not result_json:
        return None
    try:
        data = json.loads(result_json)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    results = data.get("results")
    entries = results if isinstance(results, list) else [data]
    names: list[str] = []
    seen: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        trace = entry.get("tool_trace")
        if not isinstance(trace, list):
            continue
        for item in trace:
            if not isinstance(item, dict):
                continue
            name = str(item.get("tool") or "").strip()
            if name and name not in seen:
                seen.add(name)
                names.append(name)
    return names or None


def _delegations_children_fields(task_json: str | None, result_json: str | None) -> list[dict] | None:
    """Per-child records for a fan-out delegation; ``None`` for every other row.

    INDIVIDUAL-ROWS ROUND (2026-12-28, owner directive — authority:
    ``the-internal-agent-row-individual-display-brief-2026-12-28.md`` R1/R2/R4):
    the tracker must never render a grouped batch row, so the feed ships the
    unit's per-child goals plus whatever its stored result recorded for each
    child. The source is the record's DURABLE carry — ``task_json``'s ``goals``
    (the whole call's list; a single dispatch never carries the key) sliced by
    ``task_indexes`` (None = the unit runs all of them), the same indexing
    ``agent.subagents.background.failed_delegations_for_session`` reads — and
    the stored result's per-child entries (indexed by ``task_index``) for the
    conditional fields. A row whose record carries no goals list (a single
    delegation; a row without the carry) ships ``None``: its ``goal`` IS the
    child's goal and the pane renders it unchanged (the n==1 path).
    """
    if not task_json:
        return None
    try:
        task = json.loads(task_json)
    except Exception:
        return None
    if not isinstance(task, dict):
        return None
    goals = task.get("goals")
    if not isinstance(goals, list) or not goals:
        return None
    # The unit's slice of the call: task_indexes (validated) or ALL of the call.
    indexes = task.get("task_indexes")
    if isinstance(indexes, list) and indexes and all(
            isinstance(i, int) and not isinstance(i, bool) for i in indexes):
        call_indexes: list[int] = list(indexes)
    else:
        call_indexes = list(range(len(goals)))
    # The stored result's per-child entries, indexed by the call-level task index.
    entries_by_index: dict[int, dict] = {}
    if result_json:
        try:
            data = json.loads(result_json)
        except Exception:
            data = None
        if isinstance(data, dict):
            results = data.get("results")
            entries = results if isinstance(results, list) else [data]
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                ti = entry.get("task_index")
                if isinstance(ti, int) and not isinstance(ti, bool):
                    entries_by_index[ti] = entry
    children: list[dict] = []
    for call_index in call_indexes:
        if not 0 <= call_index < len(goals):
            continue  # a malformed carry must not crash the feed; the row ships without it
        child: dict = {"task_index": call_index, "goal": str(goals[call_index] or "").strip()}
        entry = entries_by_index.get(call_index)
        if entry is not None:
            status = entry.get("status")
            if isinstance(status, str) and status:
                child["status"] = status
            # The child's OWN counters — never the unit's batch totals (they
            # belong to no single child). Positive-only house rule: an entry
            # without the field ships no key (the pane renders '—'). EXCEPTION
            # (NEVER-RAN RECORD ROUND, 2026-12-29): an entry marked
            # ``never_ran`` ships its MEASURED zero (its session proved zero
            # usage) so an expanded fan-out row's child cell reads an honest 0.
            never_ran = entry.get("never_ran") is True
            tokens = entry.get("tokens")
            if isinstance(tokens, dict):
                for key in ("input", "output"):
                    value = _delegations_token_count(tokens.get(key))
                    if value > 0:
                        child[f"{key}_tokens"] = value
                    elif never_ran:
                        child[f"{key}_tokens"] = 0
            final_context = _delegations_token_count(entry.get("final_context_tokens"))
            if final_context > 0:
                child["final_context_tokens"] = final_context
            elif never_ran:
                child["final_context_tokens"] = 0
            # The child's own tool_trace names (distinct, order preserved) — the
            # dead branch's per-child phase band, same walk as the row-level
            # ``_delegations_tool_window`` but scoped to this child's entry.
            trace = entry.get("tool_trace")
            if isinstance(trace, list):
                names: list[str] = []
                seen: set[str] = set()
                for item in trace:
                    if not isinstance(item, dict):
                        continue
                    name = str(item.get("tool") or "").strip()
                    if name and name not in seen:
                        seen.add(name)
                        names.append(name)
                if names:
                    child["tools"] = names
        children.append(child)
    return children or None


def _delegations_live_usage(raw: dict) -> dict[str, int]:
    """LIVE-TOKEN ROUND (2026-12-27): the in-process async registry's summed live token
    counters for a raw store row's delegation, read through ``agent.subagents.background.
    live_token_usage`` (its dispatch-injected sampler sums the unit's children's RUNNING
    counters — the same positive-only trio ``methods_subagents._live_token_usage`` puts on
    roster rows). ``{}`` for everything the registry cannot sample live: a settled, pruned
    or unknown id; a row this gateway process never dispatched; a child that has not
    completed an API call yet. Positive-only house rule: an unstarted/counter-less child
    ships NO keys (honest '—', never a fabricated 0). The import is in-body — bind_module
    re-creates this function against server.py's namespace, which has no agent.subagents
    global, exactly like the sqlite3 import in the handler — and a failed read degrades to
    no fields, never a feed error."""
    delegation_id = str(raw.get("delegation_id") or "")
    if not delegation_id:
        return {}
    try:
        from agent.subagents.background import live_token_usage  # bind_module seam

        return live_token_usage(delegation_id)
    except Exception:  # health: allow BLE001 -- the feed never dies on a registry read
        return {}


def _delegations_query(db_path: Path, *, now: float, window_hours: float, limit: int) -> list[dict]:
    """The window query over ``async_delegations`` — STRICTLY ``mode=ro``.

    Window: ``state='running'`` OR ``updated_at >= now - window_hours`` OR
    ``delivery_state <> 'delivered'``. Sort: running first, then freshness, so
    the live rows survive any limit cut. Returns raw row dicts; mapping to the
    wire shape is ``_delegations_map_row``.

    ``sqlite3`` is imported in-body: bind_module re-creates this function
    against server.py's namespace (which has no sqlite3 global), exactly like
    the in-body persistence_assembly import in ``_delegations_state_db_path``.
    """
    import sqlite3

    cutoff = now - window_hours * 3600.0
    uri = f"file:{db_path.as_posix()}?mode=ro"
    con = sqlite3.connect(uri, uri=True)
    try:
        con.row_factory = sqlite3.Row
        cur = con.cursor()
        cur.execute(
            f"SELECT {', '.join(_ROW_COLUMNS)} FROM async_delegations"
            " WHERE state = 'running' OR updated_at >= ? OR delivery_state <> 'delivered'"
            " ORDER BY (state = 'running') DESC, updated_at DESC LIMIT ?",
            (cutoff, limit),
        )
        return [dict(row) for row in cur.fetchall()]
    finally:
        con.close()


def _delegations_map_row(raw: dict, grades: dict[str, dict],
                         live: dict[str, int] | None = None) -> dict:
    """One raw store row → the contract's wire dict (the declared fields plus the
    three CONDITIONAL enrichment groups).

    Ledger fields (``landed_at``/``graded_at``/``verdict``) are added ONLY when
    the delegation has a ledger row, and token fields (``input_tokens``/
    ``output_tokens``) ONLY when the stored result recorded usage — the contract
    model's optional fields then default to null client-side, and an install
    without either ships the identical shape minus those keys. LIVE-TOKEN ROUND
    (2026-12-27): ``live`` — the registry's summed counters for the unit — rides
    the SAME wire fields on running rows (see the overlay below).
    """
    goal, paths = _delegations_task_fields(raw.get("task_json"))
    completed = raw.get("completed_at")
    row = {
        "delegation_id": str(raw.get("delegation_id") or ""),
        "state": str(raw.get("state") or ""),
        "delivery_state": str(raw.get("delivery_state") or ""),
        "dispatched_at": float(raw.get("dispatched_at") or 0.0),
        "completed_at": float(completed) if completed is not None else None,
        "updated_at": float(raw.get("updated_at") or 0.0),
        "origin_session": str(raw.get("origin_session") or raw.get("origin_session_id") or ""),
        "goal": goal,
        "transcript_paths": paths,
    }
    grade = grades.get(row["delegation_id"])
    if grade:
        row.update(grade)
    usage = _delegations_token_usage(raw.get("result_json"))
    if usage is not None:
        row["input_tokens"], row["output_tokens"] = usage
    # TOKEN NEW-METRIC ROUND (2026-12-26): the final-context component the
    # settle recorded (the client sums it with output_tokens for the cell's
    # "new tokens" metric) — the same conditional pattern: absent when the
    # stored result recorded none (old rows render '—', never a fabricated 0).
    final_context = _delegations_final_context(raw.get("result_json"))
    if final_context is not None:
        row["final_context_tokens"] = final_context
    # PCT-FIX ROUND (2026-12-27): the dead-row percent signal — the distinct
    # tool names the stored result's tool_trace recorded. The pane's dead branch
    # phase-bands this window (the peak phase reached) instead of '—'; a young
    # death (no trace) ships no field → the pane's 0% young-death floor (owner
    # q1: "0% if 10% is not completed"). Same conditional pattern: absent when
    # the stored result recorded no tool trace (old rows / young deaths).
    tools = _delegations_tool_window(raw.get("result_json"))
    if tools is not None:
        row["tools"] = tools
    # INDIVIDUAL-ROWS ROUND (2026-12-28, owner directive): the fan-out unit's
    # per-child records — the pane expands them into individual rows and NEVER
    # renders the grouped batch row (R1/R2). Same conditional pattern as the
    # groups above: a row whose record carries no goals list ships no field (its
    # goal IS the child's goal — the n==1 path renders unchanged).
    children = _delegations_children_fields(raw.get("task_json"), raw.get("result_json"))
    if children is not None:
        row["children"] = children
    # LIVE-TOKEN ROUND (2026-12-27): a still-RUNNING row has no recorded result
    # yet, so the settle-derived fields above are absent and the pane's toks cell
    # renders '—' mid-execution. ``live`` — counters the in-process registry sums
    # off the unit's running children — rides the SAME wire fields, and wins over
    # partial settle data (the live sum covers every child, finished or not).
    # Positive-only: a counter-less child contributes nothing and the row keeps
    # its '—'. The client's agentTrackerNewTokensMetric reads output_tokens +
    # final_context_tokens straight off the wire row, so the cell climbs with no
    # client change. The registry reader gates by unit state, so settled rows
    # always arrive with ``live`` empty.
    if live:
        for key in ("input_tokens", "output_tokens", "final_context_tokens"):
            value = _delegations_token_count(live.get(key))
            if value > 0:
                row[key] = value
    return row


@method("delegation.list")
def _(rid, params):
    """App-wide read-only delegation feed for the agent-tracker pane.

    Needs no attached session (like ``subagent.roster``). Params (all optional):
    ``profile`` (named-profile store), ``window_hours`` (default 24, clamped
    0.1..720), ``limit`` (default 50, clamped 1..200). No store → empty list,
    never an error: the pane simply renders nothing.
    """
    scope = params if isinstance(params, dict) else {}
    import sqlite3  # bind_module seam: server.py's namespace has no sqlite3 global

    profile = str(scope.get("profile") or "").strip() or None
    try:
        window_hours = float(scope.get("window_hours") or _DELEGATIONS_WINDOW_HOURS_DEFAULT)
    except (TypeError, ValueError):
        window_hours = _DELEGATIONS_WINDOW_HOURS_DEFAULT
    window_hours = min(max(window_hours, 0.1), _DELEGATIONS_WINDOW_HOURS_MAX)
    try:
        limit = int(scope.get("limit") or _DELEGATIONS_LIMIT_DEFAULT)
    except (TypeError, ValueError):
        limit = _DELEGATIONS_LIMIT_DEFAULT
    limit = min(max(limit, 1), _DELEGATIONS_LIMIT_CAP)

    db_path = _delegations_state_db_path(profile)
    if db_path is None or not Path(db_path).is_file():
        return _ok(rid, {"delegations": []})
    try:
        raw_rows = _delegations_query(
            Path(db_path), now=time.time(), window_hours=window_hours, limit=limit)
    except sqlite3.Error as exc:
        logger.warning("agent-tracker delegation.list read failed: %s", exc)
        return _err(rid, 4001, f"delegation store unavailable: {exc}")
    grades = _delegations_grades(_delegations_ledger_path())
    rows = []
    for raw in raw_rows:
        rows.append(_delegations_map_row(raw, grades, _delegations_live_usage(raw)))
    return _ok(rid, {"delegations": rows})


def register(server) -> None:
    bind_module(globals(), server, skip=("_",))
