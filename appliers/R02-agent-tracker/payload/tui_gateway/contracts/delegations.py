"""Contract for the read-only agent-tracker feed (``delegation.list``).

``methods_delegations.py`` serves the TUI's AgentTrackerPane: an app-wide,
strictly read-only (``mode=ro``) view of the durable async-delegation store.
Window: ``state='running'`` OR anything updated within ``window_hours``
(default 24) OR any undelivered result — undelivered rows are the
left-behind signal. Optional child-ledger enrichment (``landed_at`` /
``graded_at`` / ``verdict``) joins when a ledger path is configured via
env/config (never hardcoded); the fields are absent otherwise.
"""

from __future__ import annotations

from pydantic import Field

from .base import Params, Result
from .registry import method


class DelegationListParams(Params):
    """``delegation.list`` params — all optional; the pane polls with ``{}``."""

    profile: str | None = None
    window_hours: float = 24.0
    limit: int = 50


class DelegationChildRow(Result):
    """One child task of a fan-out delegation — the INDIVIDUAL-ROWS round
    (owner directives 2026-12-28 ~23:55 ET, fire #17; authority:
    ``the-internal-agent-row-individual-display-brief-2026-12-28.md`` R2/R4: every
    delegated agent renders as its OWN row named by its actual goal; the
    "{n} parallel subagents: " grouping is removed from the naming scheme
    entirely). The unit's per-child goals are the record's durable ``goals``
    carry sliced by ``task_indexes`` (the same indexing ``failed_delegations_for_
    session`` reads): ``task_index`` indexes the WHOLE call's goals, and the
    wire ships one entry per unit task in unit order. The conditional fields
    (status/tokens/tools) follow the row-level pattern — absent when the
    stored result recorded none (an unsettled child ships goal + task_index
    only; the pane falls back to the unit's state, honest '—' for the rest)."""

    task_index: int
    goal: str = ""
    # The child's own terminal state from the stored result's entry (indexed by
    # task_index): completed/failed/interrupted/timeout/... Absent while the
    # child has not settled (a running unit's unfinished children, a queued
    # unit) — the pane then renders the unit's state.
    status: str | None = None
    # The child's OWN recorded counters (per-child ``tokens``/
    # ``final_context_tokens``/``tool_trace`` from its result entry) — never
    # the unit's batch totals, which belong to no single child. Positive-only
    # house rule: an entry without the field ships no key (honest '—').
    # EXCEPTION (NEVER-RAN RECORD ROUND, 2026-12-29): a ``never_ran`` entry
    # ships its MEASURED zero (its session proved zero usage).
    input_tokens: int | None = None
    output_tokens: int | None = None
    final_context_tokens: int | None = None
    # The child's own tool_trace names (distinct, order preserved) — the dead
    # branch's per-child phase band. Absent when the child recorded no trace.
    tools: list[str] | None = None


class DelegationRow(Result):
    """One async delegation inside the tracker window."""

    delegation_id: str
    state: str
    delivery_state: str
    dispatched_at: float
    completed_at: float | None = None
    updated_at: float
    origin_session: str
    goal: str = ""
    transcript_paths: list[str] = Field(default_factory=list)
    # Optional child-ledger enrichment — absent when no ledger path is configured.
    landed_at: str | None = None
    graded_at: str | None = None
    verdict: str | None = None
    # Token usage the settled result recorded, summed over the batch's children
    # (a single result's own counters) — SPLIT input/output; the pane's cell
    # used to sum them for the single-width column. Absent when no usage is
    # recorded (honest '—', never a fabricated 0), the same conditional pattern
    # as the ledger fields. EXCEPTION (NEVER-RAN RECORD ROUND, 2026-12-29): a
    # PURE measured never-ran record ships (0, 0) — a measured zero is fact,
    # not a fabrication (the recorded session proved zero usage).
    input_tokens: int | None = None
    output_tokens: int | None = None
    # TOKEN NEW-METRIC ROUND (2026-12-26): the FINAL context size the settled
    # result recorded (the full prompt of each child's LAST API call, summed
    # over the batch) — the cell renders the owner's "new tokens" metric
    # (output + this) instead of the billing total. Absent when the stored
    # result recorded none (old rows: honest '—', never a fabricated 0).
    # EXCEPTION (NEVER-RAN RECORD ROUND, 2026-12-29): a PURE measured
    # never-ran record ships the measured 0.
    final_context_tokens: int | None = None
    # PCT-FIX ROUND (2026-12-27): the distinct tool names the settled result's
    # tool_trace recorded (raw tool names — the cross-session form the tracker's
    # phase classifier reads). The pane's DEAD branch phase-bands this window
    # (the peak phase the delegation reached) instead of rendering '—'; a young
    # death (no trace) ships no field → the pane's 0% young-death floor (owner
    # q1: "0% if 10% is not completed"). Absent when the stored result recorded
    # no tool trace — the same conditional pattern as the ledger/token fields.
    tools: list[str] | None = None
    # INDIVIDUAL-ROWS ROUND (2026-12-28, owner directive — see DelegationChildRow):
    # the fan-out unit's per-child records. The pane NEVER renders a grouped
    # batch row while these are present: a fan-out unit (2+ children) expands
    # into one individual row per child, each named by its actual goal (R1/R2).
    # Absent for single-task delegations (their ``goal`` IS the child's goal —
    # the n==1 path is unchanged) and for rows whose record carries no goals
    # list; a 1-child fan-out ships a single entry and renders unchanged.
    children: list[DelegationChildRow] | None = None


class DelegationListResult(Result):
    delegations: list[DelegationRow] = Field(default_factory=list)


method("delegation.list", params=DelegationListParams, result=DelegationListResult,
       doc="App-wide read-only delegation feed for the agent-tracker pane: running delegations, "
           "anything updated within the window (default 24h), and any undelivered result. "
           "Needs no attached session; state.db is opened strictly read-only (mode=ro).")
