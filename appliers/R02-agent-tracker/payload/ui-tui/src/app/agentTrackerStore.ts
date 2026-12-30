// LOCAL PATCH (agent-tracker, 2026-12-23): cross-session live agent tracker.
//
// The owner asked (GO ~01:00 ET 2026-12-23) for a live view of ALL agents — every
// session's delegations — rendered above the TUI footer, regardless of which
// coordinator dispatched the work. Spec: the-internal-agent-tracker-spec.md
// (Option B: the feed is the new read-only `delegation.list` RPC over state.db
// `async_delegations`, strictly mode=ro on the gateway side).
//
// Design:
// - Store: engineTpsStore.ts pattern (nanostores atom + get/reset helpers).
// - Poller: pinFollow.ts pattern VERBATIM — gate constant checked first, immediate
//   first poll (a TUI restart lands with live rows, not a 5s gap), `isCurrent`
//   liveness guard after every async gap (a stale reply is discarded whole), silent
//   catch (transport error → this tick is inert; the next poll retries).
// - Stale-running rule (spec default): a RUNNING row dims when its `updated_at`
//   age exceeds AGENT_TRACKER_STALE_AFTER_MS AND its live-log mtimes are idle (or
//   absent) — the store says stale and the transcripts agree. "stale?" marker.
// - One poller per process (the TUI has one transcript), like pinFollowWatch and
//   the overlay stores: ensureAgentTrackerPolling() is idempotent and the pane's
//   mount effect calls it, so the dual mount starts exactly one.
// - Contract tests: src/__tests__/agentTracker.test.ts (poller) and
//   src/__tests__/agentTrackerPane.test.tsx (render + gates).
//
// One-word revert: flip AGENT_TRACKER_ENABLED below to false and rebuild
// (`cd ui-tui && node ../scripts/build/tui.mjs`). The identifier survives the
// non-minified bundle for grep verification — same lever as PIN_FOLLOW_FRONT_DOOR.

import { stat } from 'node:fs/promises'

import { atom } from 'nanostores'

import type { GatewayClient } from '../gatewayClient.js'
import { agentTrackerPhasePercent } from '../lib/agentTrackerRow.js'
import { asRpcResult } from '../lib/rpc.js'
import { buildSubagentTree } from '../lib/subagentTree.js'
// Addendum #2 (row-granularity parity): the roster's row shape, normalized into
// the tracker's ONE row model. Type-only — the store keeps zero runtime coupling
// to the roster system; the pane feeds it via useAgentRoster().
import type { SubagentNode, SubagentProgress } from '../types.js'

import type { CrossRosterChild } from './agentRoster.js'

// The gate. false = the pane renders nothing AND the poller never starts (no
// interval, no RPCs). Named constant so the revert is one word and the identifier
// survives the non-minified bundle for grep verification.
export const AGENT_TRACKER_ENABLED = true

// Poll cadence: the same conservative 5s as pin-follow (the spec's "5s poller").
export const AGENT_TRACKER_POLL_MS = 5000

// Stale-running window (spec default, owner-adjustable): a running row whose
// `updated_at` is older than this AND whose live logs are idle gets dimmed with a
// "stale?" marker.
export const AGENT_TRACKER_STALE_AFTER_MS = 10 * 60 * 1000

// Old-section age cap (agent-old-cap, owner GO ~21:35 ET 2026-12-23): settled
// rows older than this are EXCLUDED from the 'old' section — DISPLAY-ONLY. The
// owner watched 48 old accumulate with no cap ("lets do option 1, but instead
// of 3 days lets do 2"). NOT the stale rule above: STALE_AFTER_MS dims RUNNING
// rows (a liveness signal); this caps the settled backlog. DB rows, wire data
// and the 48h resumable TTL (delegation.resumable_ttl_hours) are untouched —
// a capped row re-enters the section the moment its age falls back under the
// cap (clock correction, cap change). Same constant pattern, different job.
export const AGENT_TRACKER_OLD_MAX_AGE_MS = 2 * 24 * 3600 * 1000

// Rows visible in the tracker viewport before the list scrolls. The RPC caps the
// window at 50 rows (running first); the pane pages through them (agent-viewer-
// fixes: the old "+N more" header cut is replaced by scroll + position indicator).
// OWNER ADDENDUM (agent-tracker-expand-fix, ~11:07 ET 2026-12-23): the expanded
// stack shows at most 6 rows — "Current stack shows 12 rows. Lets change that
// to 6 in the next pass." Single named constant: the viewport default and every
// window slice derive from it.
export const AGENT_TRACKER_MAX_ROWS = 6

// agent-viewer-fixes (2026-12-23): auto-follow is the DEFAULT collapse behavior —
// collapse when zero active rows, expand when one arrives — until the owner's
// first manual toggle, which becomes a session-level override (no disk
// persistence, per spec). Named constant so the bundle grep can see it.
export const AGENT_TRACKER_AUTO_FOLLOW = true

// agent-viewer-fixes item 7: hide the stock LiveAgentsPanel while the custom
// tracker is enabled (the /agents overlay keeps serving from the session-scoped
// roster — LiveAgentsPanel/agentRoster.ts are NOT rewired). Full revert: flip
// AGENT_TRACKER_ENABLED to false and the stock panel returns (fallback intact).
export const AGENT_TRACKER_HIDE_DEFAULT_VIEWER = true

// agent-viewer-fixes item 4: the live elapsed timer is a LOCAL 1s tick (a store
// atom the pane subscribes to) — zero extra RPC load, zero per-second gateway
// traffic. Settled rows keep their frozen final elapsed regardless.
export const AGENT_TRACKER_TICK_MS = 1000

// Section vocabulary (agent-viewer-fixes items 3+5). The delegation runtime does
// NOT represent queuing today (persistence/authority/coordination.py
// DelegationState: running/stalling/completed/error/failed/failure/timeout/
// interrupted/stalled/unknown — no queued state; dispatch is rejected, never
// queued), so the QUEUED section is forward-compatible: it renders only if a
// queued-ish state ever appears. `stalling` counts as active (the runtime's own
// _ACTIVE_STATES treats it as live).
export const AGENT_TRACKER_QUEUED_STATES: ReadonlySet<string> = new Set(['queued', 'pending', 'waiting'])
export const AGENT_TRACKER_ACTIVE_STATES: ReadonlySet<string> = new Set(['running', 'stalling'])

export type AgentTrackerSection = 'queued' | 'active' | 'old'

// Wire shape as it arrives from `delegation.list` (contract:
// tui_gateway/contracts/delegations.py). Ledger fields are optional: absent when
// no ledger path is configured (env HERMES_AGENT_TRACKER_LEDGER or config
// agent_tracker.ledger_path — never hardcoded gateway-side). TOKEN-DISPLAY FIX
// (2026-12-26): the token fields follow the SAME conditional pattern — absent
// when the stored result recorded no usage.
//
// INDIVIDUAL-ROWS ROUND (2026-12-28, owner directive — fire #17): `tools` (the
// PCT-FIX dead-row phase signal, read via cast until now) is declared here, and
// `children` carries the fan-out unit's per-child records — a row with 2+
// children NEVER renders as one grouped row: mergeAgentTrackerRows expands it
// into one individual row per child, each named by its actual goal (R1/R2).
export interface AgentTrackerWireChild {
  /** The call-level task index (indexes the WHOLE call's goals — the durable
   *  ledger's indexing convention; split units carry a slice). */
  task_index: number
  /** The child's ACTUAL goal — the individual row's name (R2). */
  goal: string
  /** The child's own terminal state from its stored result entry; absent while
   *  unsettled (the merge falls back to the unit's state). */
  status?: string | null
  // The child's OWN recorded counters — never the unit's batch totals (they
  // belong to no single child). Absent = the honest '—' (positive-only rule).
  input_tokens?: number | null
  output_tokens?: number | null
  final_context_tokens?: number | null
  /** The child's own tool_trace names — the dead branch's per-child phase band. */
  tools?: readonly string[] | null
}

export interface AgentTrackerWireRow {
  delegation_id: string
  state: string
  delivery_state: string
  dispatched_at: number
  completed_at: number | null
  updated_at: number
  origin_session: string
  goal: string
  transcript_paths: string[]
  landed_at?: string | null
  graded_at?: string | null
  verdict?: string | null
  // TOKEN-DISPLAY FIX (2026-12-26): the token totals the stored result recorded
  // at settle — SPLIT input/output on the wire (the pane's cell sums them for
  // the single-width column). Absent when no usage is recorded (honest '—',
  // never a fabricated 0).
  input_tokens?: number | null
  output_tokens?: number | null
  // TOKEN NEW-METRIC ROUND (2026-12-26, owner GO): the child's FINAL context
  // size at settle — its LAST API-call prompt (turn_usage's
  // _last_prompt_size_tokens, persisted positive-only by child_run). The
  // metric's second component; ABSENT on rows settled before the round (the
  // cell then renders the honest '—', never an invented value).
  final_context_tokens?: number | null
  // PCT-FIX ROUND (2026-12-27): the distinct tool names the settled result's
  // tool_trace recorded (read via cast in delegationPercent until the
  // INDIVIDUAL-ROWS round declared it). The DEAD branch phase-bands it.
  tools?: readonly string[] | null
  // INDIVIDUAL-ROWS ROUND (2026-12-28, owner directive): the fan-out unit's
  // per-child records. 2+ children → the merge expands the row into individual
  // per-child rows (never one grouped row — R1). Absent for single-task
  // delegations and rows whose record carries no goals list.
  children?: AgentTrackerWireChild[] | null
}

// Client-side row: the wire shape plus the newest transcript-log mtime (ms epoch;
// null = absent/unstat-able) the stale rule reads. Filled by the poller, never by
// the wire.
//
// LOCAL PATCH (agent-tracker-expand-fix, addendum #2, 2026-12-23): `kind`
// discriminates the TWO row sources of the ONE row model — 'delegation' (the
// default; a `delegation.list` wire row, absent on older fixtures) vs
// 'subagent' (an individual live roster child, normalized by
// agentTrackerRowFromSubagent). The pane renders BOTH kinds through the same
// sections/viewport/layout machinery; only the stale rule and the dlv cell
// behave differently (a roster row is live by construction and carries no
// delivery tracking).
export interface AgentTrackerRow extends AgentTrackerWireRow {
  kind?: 'delegation' | 'subagent'
  log_mtime_ms: number | null
  /** TOKEN NEW-METRIC ROUND (2026-12-26, owner GO): the agent's "new tokens"
   *  metric — total OUTPUT + the final context size (agentTrackerNewTokensMetric
   *  over a settled wire row; agentTrackerLiveTokensMetric over a live roster
   *  child — LIVE-TOKEN ROUND 2026-12-27), stamped by mergeAgentTrackerRows.
   *  The re-send-inflated billing total is NOT what this cell renders anymore.
   *  ABSENT (or null) = no metric source (a row settled before the round; a
   *  live child whose snapshot recorded no positive window yet) — the pane
   *  renders the honest '—', never an invented value. Optional so the
   *  wire-row poller path and existing fixtures stay valid. */
  tokens?: number | null
  /** Ask #6 (owner, 2026-12-26): the percent-complete estimate — phase bands
   *  on live roster rows (agentTrackerPhasePercent over the child's tool
   *  window), 0 on queued rows, 100 on COMPLETED delegation rows; a DEAD
   *  settled row (failed/killed/cancelled/…) carries its last real phase
   *  band — or the IN-SESSION FREEZE (termination-time round, 2026-12-27:
   *  the last real band its live child reached before it died) — or stays
   *  ABSENT; never 100 (dead-percent fix, 2026-12-27).
   *  ABSENT = no honest signal (the pane renders '—'). Stamped by
   *  mergeAgentTrackerRows; optional so the wire-row poller path and
   *  existing fixtures stay valid. */
  percent?: number
  /** WORK-METRIC RECALIBRATION ROUND (owner 2026-12-29): the MONOTONIC
   *  highest real phase band this row's live child reached — recorded per
   *  CHILD id across polls (the inSessionPctFreeze pattern, keyed by child
   *  instead of delegation so orphan rows ratchet too). The pane's Work cell
   *  reads it as the ratchet under agentTrackerWorkPercent; ABSENT until the
   *  child's first real band (queued children record nothing). */
  workRatchet?: number
  /** INDIVIDUAL-ROWS ROUND (2026-12-28, owner directive): set on an EXPANDED
   *  fan-out row — the unit's delegation id when the row's own `delegation_id`
   *  is a synthesized per-child key (`<unit>#<position>`). The in-session
   *  machinery keyed by the UNIT's id (the pct freeze — the live children
   *  recorded it under the unit id — and the arrival stamps) reads back
   *  through this pointer, so a watched-then-settled fan-out keeps the numbers
   *  the owner watched climb. ABSENT on every other row (the lookups fall back
   *  to the row's own id — unchanged behavior). */
  unit_delegation_id?: string
}

export interface AgentTrackerState {
  rows: AgentTrackerRow[]
  fetchedAt: number | null
}

const buildState = (): AgentTrackerState => ({ rows: [], fetchedAt: null })

export const $agentTracker = atom<AgentTrackerState>(buildState())

export const getAgentTracker = (): AgentTrackerState => $agentTracker.get()

export const resetAgentTracker = (): void => {
  // ETA round: the in-session arrival stamps live outside the atom; clear them
  // with the rows so a reset is a true blank slate (test isolation + revert).
  // TERMINATION-TIME ROUND: the pct freeze is in-session memory too — it
  // clears with the rows (a reset must never resurrect a dead row's number).
  inSessionArrivalStamps.clear()
  inSessionPctFreeze.clear()
  // WORK-METRIC RECALIBRATION ROUND: the Work ratchet is in-session memory
  // too — a reset must never resurrect a climbed band.
  inSessionWorkRatchet.clear()
  // FAILED-METRICS ROUND: the token freeze is in-session memory too — a
  // reset must never resurrect a dead row's frozen metric.
  inSessionTokensFreeze.clear()
  $agentTracker.set(buildState())
}

/** Origin session → compact id: last `:`/`/` segment, `local-` prefix stripped
 *  (the roster's short-id dialect). Empty origin → empty string. */
export function shortSessionId(origin: string): string {
  const trimmed = origin.trim()
  if (!trimmed) {
    return ''
  }

  const parts = trimmed.split(/[:/]/).filter(Boolean)
  const last = parts[parts.length - 1] ?? trimmed

  return last.startsWith('local-') ? last.slice('local-'.length) : last
}

/** Backlog item 1 (owner ~01:42 ET, agent-viewer-backlog.md): does this row's
 *  agent originate from the session the viewer is ATTACHED to? Both sides go
 *  through shortSessionId, so the delegation feed's wire-format origin
 *  ('agent:main:local:dm:local-<hex>') and the attached session's id ('local-
 *  <hex>' or the full wire form) normalize to the same tail — the same
 *  dialect-agnostic matching the F1 origin chip already relies on. Inert
 *  without an attached sid (no identity to compare) or without an origin on
 *  the row: the dot keeps its state color. */
export function agentTrackerRowIsFromAttachedSession(
  row: AgentTrackerRow,
  attachedSid: string | null | undefined
): boolean {
  const attached = shortSessionId(attachedSid ?? '')

  if (attached === '') {
    return false
  }

  return shortSessionId(row.origin_session) === attached
}

/** Seconds since dispatch: live rows (active/queued vocabulary) tick against
 *  now; terminal rows (the 'old' section) freeze. A terminal row with no
 *  `completed_at` — e.g. a fire-settled 'interrupted' row whose CAS settle flip
 *  left the stamp NULL (dead-row timer fix, 2026-12-28) — freezes at
 *  `updated_at` instead of ticking forever against now. */
export function agentTrackerElapsedSeconds(row: AgentTrackerRow, nowMs: number): number {
  const startMs = row.dispatched_at * 1000
  if (!startMs) {
    return 0
  }

  const live = AGENT_TRACKER_ACTIVE_STATES.has(row.state)
    || AGENT_TRACKER_QUEUED_STATES.has(row.state)
  const settledMs = row.completed_at != null ? row.completed_at : row.updated_at
  const endMs = live ? nowMs : settledMs * 1000

  return Math.max(0, Math.round((endMs - startMs) / 1000))
}

/** The row's SETTLE stamp in seconds — the wall-clock moment the row reached
 *  its settled state — which the pane's arrival / termination clock resolves
 *  through (agentTrackerEtaText reads it as completedAtSec). FAILED-METRICS
 *  ROUND (owner directive 2026-12-29 ~04:20 ET, verbatim: "I want no metric
 *  fields to be empty and I want them to truly reflect the token usage before
 *  failure, the actual percent stage it failed at and the actual time that it
 *  failed at."): the resolution order —
 *  (1) the wire's completed_at when positive — the settle write
 *      (record_delegation_completion) stamps it for every terminal state it
 *      owns;
 *  (2) the in-session arrival stamp (ms -> s) — a completion observed flipping
 *      this session (the ETA round's fallback);
 *  (3) the wire's updated_at for a SETTLED DELEGATION-FEED row whose
 *      completed_at is NULL — GROUNDED 2026-12-29 against state.db (mode=ro):
 *      ALL 11 'interrupted' rows carry completed_at NULL (the queue-handoff
 *      fire-settle CAS flip settles them — NOT record_delegation_completion),
 *      and their updated_at IS that flip's stamp (the child ledger's verdict
 *      corroborates: the owner screenshot pair's "CAS queued-to-interrupted
 *      cas=1 20:25:40" = their updated_at 1798507540.4). This is the SAME
 *      convention agentTrackerElapsedSeconds and agentTrackerSettledAgeMs
 *      already use for settled rows — the elapsed cell and the termination
 *      clock can no longer disagree about WHEN a dead row died. The kind
 *      guard: a ROSTER row's updated_at is the client-side merge-time stamp
 *      (agentTrackerRowFromSubagent stamps Date.now()), NOT a settle moment —
 *      the fallback must never fabricate "now" as a completion time for one.
 *  CAVEAT (documented, the same trade the elapsed column already made): a
 *  later delivery-lifecycle write ('delivered'/'dropped') re-stamps
 *  updated_at, so a settled row's stamp can drift toward its delivery moment;
 *  the elapsed and termination cells drift TOGETHER (one stamp, two readers).
 *  Null when no stamp exists anywhere — never an invented time. */
export function agentTrackerSettledStampSec(
  row: AgentTrackerRow,
  arrivalStampMs: number | undefined
): number | null {
  if (row.completed_at != null && row.completed_at > 0) {
    return row.completed_at
  }

  if (arrivalStampMs != null) {
    return arrivalStampMs / 1000
  }

  const settled =
    !AGENT_TRACKER_QUEUED_STATES.has(row.state) && !AGENT_TRACKER_ACTIVE_STATES.has(row.state)

  return settled && row.kind !== 'subagent' && row.updated_at > 0 ? row.updated_at : null
}

/** Stale-running rule (spec default): dim a RUNNING row when the store's
 *  `updated_at` age exceeds the window AND the live logs agree (newest transcript
 *  mtime idle, or no logs to prove liveness). Settled rows never dim — their
 *  elapsed is history, not a liveness claim.
 *
 *  Addendum #2: a ROSTER row (kind 'subagent') is never stale — the roster is
 *  live by construction (it forgets ended children and streams their progress
 *  events), and the official agents page paints no stale marker on roster rows.
 *  Parity: the stale rule is a delegation-feed concept (log mtimes), so it
 *  skips roster rows wholesale. */
export function isStaleAgentRow(row: AgentTrackerRow, nowMs: number): boolean {
  if (row.kind === 'subagent') {
    return false
  }
  if (row.state !== 'running') {
    return false
  }
  if (nowMs - row.updated_at * 1000 <= AGENT_TRACKER_STALE_AFTER_MS) {
    return false
  }
  if (row.transcript_paths.length === 0) {
    return true
  }
  if (row.log_mtime_ms === null) {
    return true
  }

  return nowMs - row.log_mtime_ms > AGENT_TRACKER_STALE_AFTER_MS
}

// ---------------------------------------------------------------------------
// agent-viewer-fixes (2026-12-23): sections, chip, viewport, ticker.
// ---------------------------------------------------------------------------

/** Section of a row: queued states on top, then active (running/stalling), then
 *  everything settled (completed/error/cancelled/stopped/…). Forward-compatible:
 *  unknown states fall to `old` (never fabricate a queue feed). */
export function agentTrackerSectionOf(row: AgentTrackerWireRow): AgentTrackerSection {
  if (AGENT_TRACKER_QUEUED_STATES.has(row.state)) {
    return 'queued'
  }
  if (AGENT_TRACKER_ACTIVE_STATES.has(row.state)) {
    return 'active'
  }

  return 'old'
}

// ---------------------------------------------------------------------------
// ETA round (owner follow-up 2026-12-26: "with the progress tracker. What about
// an ETA?"). The in-session arrival-stamp machinery behind the eta companion
// cell. Spec: the-internal-progress-column-round-brief-2026-12-26.md.
//
// The eta TEXT computation (calibration constants, band/arrival formatting)
// lives in lib/agentTrackerRow.ts (agentTrackerEtaText) — the pane stays a
// gateway client (no new runtime data sources) and there is NO gateway/daemon-
// side ETA computation (the spec's STOP-and-report rule). This store section
// only records the in-session arrival stamps the pane reads as the completed-
// row fallback.
// ---------------------------------------------------------------------------

/** In-session arrival stamps: delegation_id -> Date.now() (ms) recorded when a
 *  row is OBSERVED flipping to completed with no wire completed_at. Works ONLY
 *  for in-session transitions — there is NO backfill source for completions that
 *  happened before this TUI session started (the spec: don't invent one). */
const inSessionArrivalStamps = new Map<string, number>()

/** Read the in-session arrival stamp for a delegation (ms epoch), if any. */
export function getInSessionArrivalStamp(delegationId: string): number | undefined {
  return inSessionArrivalStamps.get(delegationId)
}

/** The minimal row shape the flip detection needs (see recordInSessionArrivals).
 *  The poller's full AgentTrackerRow values are structurally assignable. */
type ArrivalFlipRow = { delegation_id: string; state: string; completed_at?: number | null }

/** Stamp completions OBSERVED this session: a row present-and-not-completed last
 *  tick that is completed now (with no wire completed_at) earns a Date.now()
 *  stamp. A row that was already completed, or that merely APPEARED completed
 *  (never observed live), earns NOTHING — no backfill, ever. */
export function recordInSessionArrivals(
  prevRows: readonly ArrivalFlipRow[],
  nextRows: readonly ArrivalFlipRow[]
): void {
  const prevStateById = new Map(prevRows.map(r => [r.delegation_id, r.state]))
  const nowMs = Date.now()

  for (const row of nextRows) {
    if (row.state !== 'completed' || row.completed_at != null) {
      continue
    }

    const prev = prevStateById.get(row.delegation_id)

    if (prev !== undefined && prev !== 'completed') {
      inSessionArrivalStamps.set(row.delegation_id, nowMs)
    }
  }
}

// ---------------------------------------------------------------------------
// TERMINATION-TIME ROUND (owner ask 2026-12-27 ~03:38 ET: "the failed/
// terminated agent doesnt have its termination time or percent sho[w]"): the
// in-session pct freeze. mergeAgentTrackerRows records the last REAL percent
// per delegation while its child is live; the dead branch of delegationPercent
// reads it back so a dead row keeps the number the owner watched it climb to
// instead of dropping to the honest '—' the moment the child dies.
// ---------------------------------------------------------------------------

/** In-session pct freeze: delegation_id -> the last REAL percent the
 *  delegation's live child reached. MONOTONIC — the 02:40 mergeMonotonicTokens
 *  pattern extended to the percent column: a stale lower read never rolls a
 *  climbed phase back. Same in-session-only rule as the arrival stamps: a
 *  delegation that died before this session started freezes NOTHING — the
 *  honest '—' remains (no backfill source, never an invented number). */
const inSessionPctFreeze = new Map<string, number>()

/** Record a live child's REAL percent into the in-session freeze (MONOTONIC
 *  max — the 02:40 mergeMonotonicTokens pattern extended to the percent
 *  column: a stale lower read never rolls a climbed phase back). An undefined
 *  percent (no phase signal yet) records NOTHING; a child without a
 *  delegation id cannot correlate to a feed row, so it records nothing
 *  either. Called from the merge's live-child loops. */
function recordPctFreeze(delegationId: string | undefined, percent: number | undefined): void {
  if (delegationId == null || percent == null) {
    return
  }

  const prev = inSessionPctFreeze.get(delegationId)

  inSessionPctFreeze.set(delegationId, prev != null && prev > percent ? prev : percent)
}

// ---------------------------------------------------------------------------
// FAILED-METRICS ROUND (owner directive 2026-12-29 ~04:20 ET, verbatim: "I
// want no metric fields to be empty and I want them to truly reflect the token
// usage before failure, the actual percent stage it failed at and the actual
// time that it failed at."): the in-session TOKEN freeze — delegation_id ->
// the last REAL "new tokens" metric (agentTrackerLiveTokensMetric: output +
// final context window) the delegation's live child reached. The dead branch
// of stampDelegation reads it back so a dead row whose settle recorded no
// usage keeps the number the owner watched the cell climb to instead of
// dropping to the honest '—' the moment the child dies — the TERMINATION-
// TIME round's death retention extended from the percent column to the
// tokens column.
//
// LAST-SEEN, NOT monotonic (a deliberate divergence from the pct freeze
// above): the metric's output component is monotonic-merged at the roster
// level (mergeMonotonicTokens, LIVE-TOKEN ROUND), but the context window is
// last-wins by design — compaction shrinks the child's prompt — so a drop
// near death is REAL history, not a stale read. The freeze must show what
// the owner's cell displayed at the last poll before death, never a peak the
// cell never showed at the moment of death.
//
// Same in-session-only rule as the pct freeze: a delegation that died before
// this session started freezes NOTHING — the honest '—' remains (no backfill
// source, never an invented number).
// ---------------------------------------------------------------------------

const inSessionTokensFreeze = new Map<string, number>()

/** Record a live child's REAL token metric into the in-session freeze
 *  (LAST-SEEN — the divergence documented above). An undefined or non-
 *  positive metric (no window recorded yet) records NOTHING; a child without
 *  a delegation id cannot correlate to a feed row, so it records nothing
 *  either. Called from the merge's live-child loops. */
function recordTokensFreeze(delegationId: string | undefined, metric: number | undefined): void {
  if (delegationId == null || metric == null || !(metric > 0)) {
    return
  }

  inSessionTokensFreeze.set(delegationId, metric)
}

// WORK-METRIC RECALIBRATION ROUND (owner 2026-12-29): the live Work ratchet —
// child id -> the MONOTONIC highest real phase band the child reached. Same
// pattern as the pct freeze, keyed by CHILD id (every live row ratchets,
// orphans included) and skipping the non-phase values (undefined: no signal;
// 0: queued). Cleared with the reset.
const inSessionWorkRatchet = new Map<string, number>()

function recordWorkRatchet(childId: string, band: number | undefined): void {
  if (band == null || band <= 0) {
    return
  }

  const prev = inSessionWorkRatchet.get(childId)

  inSessionWorkRatchet.set(childId, prev != null && prev > band ? prev : band)
}

const stampWorkRatchet = (row: AgentTrackerRow, childId: string): AgentTrackerRow => {
  const r = inSessionWorkRatchet.get(childId)

  return r != null ? { ...row, workRatchet: r } : row
}

/** A settled row's AGE at nowMs (ms): its last-activity moment is `completed_at`
 *  when present, else `updated_at` (the gateway's row-update stamp — the same
 *  fallback agentTrackerElapsedSeconds documents for settled rows).
 *
 *  GROUNDED (why not log_mtime_ms): the poller stats transcript mtimes ONLY for
 *  running rows (startAgentTrackerPoll), so a settled row carries log_mtime_ms
 *  null by construction — it cannot be the settled age field. Returns null when
 *  the row carries no usable settle stamp (malformed/zero): an unageable row is
 *  NEVER hidden — a display-only filter must not eat a row it cannot measure. */
export function agentTrackerSettledAgeMs(row: AgentTrackerRow, nowMs: number): number | null {
  const settledMs =
    row.completed_at != null && row.completed_at > 0 ? row.completed_at * 1000 : row.updated_at * 1000
  if (!(settledMs > 0)) {
    return null
  }

  return Math.max(0, nowMs - settledMs)
}

/** Stable partition into the display order [queued] → [active] → [old].
 *  ACTIVE-ROW ORDER (owner 2026-12-27 ~22:25 ET: "agents should always append
 *  to the top of the stack when dispatched"): the ACTIVE section is re-ordered
 *  newest-dispatch-first (dispatched_at DESC) — the wire orders active rows by
 *  activity freshness, NOT dispatch time, so an older-dispatched but busier
 *  child used to stack ABOVE a newer one. The re-order is signal-gated and
 *  stable: equal stamps keep RPC order, and a row with no usable dispatch
 *  stamp (missing/zero/NaN) is NEVER dropped — it pins to the slot RPC gave
 *  it. QUEUED and OLD keep their RPC order (the wire's order: running-first,
 *  freshness second).
 *
 *  agent-old-cap (2026-12-23, DISPLAY-ONLY): settled rows older than
 *  AGENT_TRACKER_OLD_MAX_AGE_MS leave the `old` section and are counted in
 *  `hiddenOld` — the owner watched 48 old accumulate with no cap. Queued/active
 *  are NEVER age-capped (the cap is an old-section backlog filter, not a
 *  liveness rule — see isStaleAgentRow for that). `hiddenOld` rows are not
 *  deleted: DB rows and wire data are untouched, and a row re-enters the
 *  section the moment its age falls back under the cap. `nowMs` defaults to
 *  wall-clock at call time — the pane's ticker atom arms lazily (active rows
 *  only) and can go stale settled-only, so it is NOT the cap's clock. */
export function agentTrackerSections(
  rows: readonly AgentTrackerRow[],
  nowMs: number = Date.now()
): { queued: AgentTrackerRow[]; active: AgentTrackerRow[]; old: AgentTrackerRow[]; hiddenOld: number } {
  const queued: AgentTrackerRow[] = []
  const active: AgentTrackerRow[] = []
  const old: AgentTrackerRow[] = []
  let hiddenOld = 0
  for (const row of rows) {
    const section = agentTrackerSectionOf(row)
    if (section === 'queued') {
      queued.push(row)
    } else if (section === 'active') {
      active.push(row)
    } else {
      const age = agentTrackerSettledAgeMs(row, nowMs)
      if (age !== null && age > AGENT_TRACKER_OLD_MAX_AGE_MS) {
        hiddenOld++
      } else {
        old.push(row)
      }
    }
  }

  // ACTIVE-ROW ORDER (owner 2026-12-27 ~22:25 ET): the wire orders active rows
  // by activity freshness, NOT dispatch time, so an older-dispatched but busier
  // child stacked ABOVE a newer one. Re-order the ACTIVE section
  // newest-dispatch-first (dispatched_at DESC). SIGNAL-GATED + STABLE: a row
  // with no usable dispatch stamp (missing/zero/NaN) takes NO part in the sort
  // — it pins to the slot RPC gave it and is NEVER dropped; equal stamps keep
  // RPC order (stable sort). Queued/old are untouched.
  const stampedSlots: number[] = []
  for (let i = 0; i < active.length; i++) {
    const stamp = active[i].dispatched_at
    if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0) {
      stampedSlots.push(i)
    }
  }
  if (stampedSlots.length > 1) {
    const newestFirst = stampedSlots.map(slot => active[slot]).sort((a, b) => b.dispatched_at - a.dispatched_at)
    stampedSlots.forEach((slot, k) => {
      active[slot] = newestFirst[k]
    })
  }

  return { queued, active, old, hiddenOld }
}

/** Short chip (item 6, pane3 owner request 2026-12-23): last 4 chars of the
 *  ORIGIN session short id (shortSessionId dialect) — the session the row came
 *  from, not the internal delegation/task id. Rows with no origin (roster
 *  children) fall back to the delegation id tail so the cell is never blank.
 *  Never longer than 4 chars, so no row carries an ID > 6 chars. */
export function agentTrackerChip(originSession: string, delegationId: string): string {
  const session = shortSessionId(originSession)

  return (session || delegationId.trim()).slice(-4)
}

export interface AgentTrackerViewport {
  /** First visible row index (0 = top / active section). */
  offset: number
  /** Rows visible in the current window. */
  count: number
  /** Largest legal offset for the current row set. */
  maxOffset: number
}

/** Viewport math (item 2), pane2 model (owner field test 2026-12-23): the
 *  offset-0 window is the FULL MAX_ROWS stack with the ACTIVE section leading —
 *  live rows and old rows share one window, so a live row is never one
 *  scroll-step out of sight (the pass-1 model sized the offset-0 window to the
 *  active count, which hid the old rows and slid leading active rows out of
 *  every scrolled window). Past the top, the window is the usual MAX_ROWS
 *  slice. `activeRows` is accepted for call-site compatibility and ignored. */
export function agentTrackerViewport(
  totalRows: number,
  activeRows: number,
  offset: number,
  maxRows: number = AGENT_TRACKER_MAX_ROWS
): AgentTrackerViewport {
  void activeRows
  const defaultCount = Math.min(maxRows, totalRows)
  const maxOffset = Math.max(0, totalRows - defaultCount)
  const clamped = Math.min(Math.max(0, offset), maxOffset)
  const count = clamped === 0 ? defaultCount : Math.min(maxRows, totalRows - clamped)

  return { offset: clamped, count, maxOffset }
}

/** Item 4: the local 1s clock the elapsed timer reads. A pure store atom — the
 *  poller never touches it, so ticking costs zero RPCs. */
export const $agentTrackerNow = atom<number>(Date.now())

let tickerStop: (() => void) | null = null

/** Start the 1s ticker (idempotent — one per process, like the poller). Returns
 *  the stop function. Arming/disarming is owned by `syncAgentTrackerTicker`
 *  (called from the poller's row sync); gate off = never armed. */
export function startAgentTrackerTicker(): () => void {
  if (!(AGENT_TRACKER_ENABLED) || tickerStop) {
    return tickerStop ?? (() => undefined)
  }
  $agentTrackerNow.set(Date.now())
  const timer = setInterval(() => {
    $agentTrackerNow.set(Date.now())
  }, AGENT_TRACKER_TICK_MS)
  tickerStop = () => {
    clearInterval(timer)
    tickerStop = null
  }

  return tickerStop
}

export function stopAgentTrackerTicker(): void {
  tickerStop?.()
  tickerStop = null
}

/** Lazy arming (spec item 4 + the appChromeBlockedTimers invariant): the 1s
 *  interval exists ONLY to tick elapsed on queued/running rows — settled rows
 *  freeze their elapsed (completed_at − dispatched_at), so a clock with nothing
 *  active to tick would be a dead interval. Arm while active rows exist, disarm
 *  when the last one settles: a zero-active tracker then arms ZERO extra 1s
 *  intervals and the status rule's clock stays the app's only one. */
export function syncAgentTrackerTicker(rows: readonly AgentTrackerRow[]): void {
  if (!AGENT_TRACKER_ENABLED) {
    stopAgentTrackerTicker()
    return
  }
  const { queued, active } = agentTrackerSections(rows)
  if (queued.length + active.length > 0) {
    startAgentTrackerTicker()
  } else {
    stopAgentTrackerTicker()
  }
}

// ---------------------------------------------------------------------------
// View state (items 1+2 + active-only): collapse, auto-follow override, scroll
// offset, active-only mode. Session-level only — NO disk persistence (spec).
// ---------------------------------------------------------------------------

export interface AgentTrackerViewState {
  /** null = no manual override yet (auto-follow decides); boolean = owner's
   *  manual choice, which wins for the rest of the session. */
  manualCollapsed: boolean | null
  scrollOffset: number
  /**
   * ACTIVE-ONLY viewer mode (owner request, 2026-12-23): the pane shows the
   * header + ACTIVE rows only — no old rows, no mixed stack. Entered/left by
   * clicking the header's 'N active' segment (toggleAgentTrackerActiveOnly);
   * a click elsewhere on the header exits it to the full list
   * (exitAgentTrackerActiveOnly); the collapse toggle clears it (spec 4).
   * OPTIONAL — absent = off: the reset default (buildViewState) and every
   * pre-existing view literal stay valid. Session-level like manualCollapsed:
   * never persisted to disk, and the poller's view writes are spreads, so the
   * >0→0 re-arm edge re-arms auto-follow WITHOUT resetting this mode (spec 5:
   * it survives manual compaction).
   */
  activeOnly?: boolean
}

const buildViewState = (): AgentTrackerViewState => ({ manualCollapsed: null, scrollOffset: 0 })

// Backlog item 2 (owner ~02:42 ET, agent-viewer-backlog.md): the viewer OPENS
// in the ACTIVE-only view — the 'N active' segment mode — not the expanded
// stack with its '1-6/50' range indicator. The LAUNCH state seeds the view
// atom ONCE at module init (TUI launch); resetAgentTrackerView() keeps the
// classic buildViewState() default (activeOnly absent = off), so test
// isolation and the 'absent = off after reset' pin stay intact. Named
// constant: one-word revert, and the identifier survives the non-minified
// bundle so the rebuild grep proves the behavior shipped.
export const AGENT_TRACKER_LAUNCH_ACTIVE_ONLY = true

export const buildAgentTrackerLaunchViewState = (): AgentTrackerViewState =>
  AGENT_TRACKER_LAUNCH_ACTIVE_ONLY ? { ...buildViewState(), activeOnly: true } : buildViewState()

export const $agentTrackerView = atom<AgentTrackerViewState>(buildAgentTrackerLaunchViewState())

export const getAgentTrackerView = (): AgentTrackerViewState => $agentTrackerView.get()

// ---------------------------------------------------------------------------
// Item 1 (agent-terminate-spec.md, 2026-12-24): the row-click TERMINATE popup.
// Clicking an agent row opens a small menu anchored to it (the pane renders it
// in the column flow right below the row — this ink fork's Box has no border
// primitives, and an in-flow popup is flicker-free by construction). The menu
// owns Esc while open (disarm an armed Kill, else close). Backlog item 3(b)
// (owner ~03:07 ET field test, agent-viewer-backlog.md §3): the bottom prompt
// input is focused whenever the popup is open, so typing/arrows/Enter belong
// to the prompt + STT pipeline — the pane's useInput YIELDS them (the legacy
// pass-3 modal capture survives behind the flag below), and a send from the
// prompt field closes the popup (the seam lives in useSubmission.submit). The
// option set is the spec's default proposal — Kill + View — and the owner
// approves the full set at review.
// ---------------------------------------------------------------------------

/** Backlog item 3(b) (agent-viewer-backlog.md §3): AUTO-COLLAPSE ON PROMPT
 *  SEND + key yield — ONE lever for the pair. ON (shipping): (1) while the
 *  popup is open the pane consumes NOTHING beyond Esc — typing/arrows/Enter
 *  reach the prompt input + STT pipeline untouched; (2) a send from the prompt
 *  field closes the popup (useSubmission.submit). OFF: restores the pass-3
 *  modal popup (arrows/k/j navigate, Enter confirms — keys stolen from the
 *  prompt). */
export const AGENT_TRACKER_PROMPT_COLLAPSE = true

/** The popup's options, in render order. Pass-3 follow-up (owner ~02:15 ET,
 *  tui-pass3-design-feedback-spec.md §1): VIEW FIRST, Kill LAST — the safe
 * action (View transcript) comes first and the destructive one (Kill) sits
 * farthest from it (misclick protection; pairs with the two-press Kill
 * confirm below). 'kill' routes to the gateway stop path (subagent.interrupt
 * — the same registry stop the tool-side delegate_task(action='stop')
 * reaches); 'view' jumps STRAIGHT to the child's live transcript in the
 * DEDICATED overlay (P1 view-transcript-jump, owner 2026-12-27 — decision
 * D1: no /agents detour). P2 widened the jump to EVERY row: cross-session
 * rows tail their child on the dispatching session, and settled/dead
 * batches with no child left open the honest unavailable state (never
 * fabricated content). The ask #5 /agents deep link stays the fallback only
 * for active/queued batches whose children have not reported yet. */
export const AGENT_ROW_MENU_OPTIONS = ['view', 'kill'] as const

export type AgentTrackerMenuOption = (typeof AGENT_ROW_MENU_OPTIONS)[number]

export interface AgentTrackerMenuState {
  /** The row the menu is anchored to (the row's delegation_id). */
  rowId: string
  /** Index into AGENT_ROW_MENU_OPTIONS of the selected option. */
  index: number
  /** Pass-3 follow-up (two-press Kill, spec §2): true between the FIRST
   *  confirm on 'kill' (arms — the pane flips the label to 'Confirm') and the
   *  SECOND (fires the stop + closes). Three disarm paths: Esc (the pane
   *  disarms instead of closing while armed), navigation (any move disarms),
   *  and the timeout below. View stays one-press (non-destructive). */
  armed: boolean
}

export const $agentTrackerMenu = atom<AgentTrackerMenuState | null>(null)

// Pass-3 follow-up (two-press Kill): the arm machinery. The FIRST confirm on
// 'kill' arms — the pane flips the option label to 'Confirm', the menu stays
// open. The SECOND confirm fires the stop. The timeout is the third disarm
// path (besides Esc and navigation); the spec fixed the behavior, not the
// duration — 5s matches the tracker's tuning cadence and is long enough to
// read the flipped label. PROPOSAL — the owner tunes from field tests.
export const AGENT_MENU_ARM_TIMEOUT_MS = 5000

let menuArmTimer: ReturnType<typeof setTimeout> | null = null

function clearMenuArmTimer(): void {
  if (menuArmTimer !== null) {
    clearTimeout(menuArmTimer)
    menuArmTimer = null
  }
}

/** Disarm the open menu's pending Kill confirm (the label reverts to
 *  'Kill agent'; the menu stays open). No-op when nothing is armed. Clears
 *  the timeout disarm. */
export function disarmAgentTrackerMenuKill(): void {
  const current = $agentTrackerMenu.get()

  if (current === null || !current.armed) {
    return
  }
  clearMenuArmTimer()
  $agentTrackerMenu.set({ ...current, armed: false })
}

/** Arm the open menu's Kill option (the label flips to 'Confirm'). No-op
 *  while the menu is closed or the selection is not on 'kill' (the pane
 *  gates the option; this is the store-side guard). Schedules the timeout
 *  disarm. */
export function armAgentTrackerMenuKill(): void {
  const current = $agentTrackerMenu.get()

  if (current === null || agentTrackerMenuOption(current) !== 'kill') {
    return
  }
  clearMenuArmTimer()
  $agentTrackerMenu.set({ ...current, armed: true })
  menuArmTimer = setTimeout(() => {
    menuArmTimer = null
    disarmAgentTrackerMenuKill()
  }, AGENT_MENU_ARM_TIMEOUT_MS)
}

/** Open the menu on `rowId`; clicking the SAME row again closes it (toggle),
 *  clicking another row moves the menu there. */
export function openAgentTrackerMenu(rowId: string): void {
  const current = $agentTrackerMenu.get()

  if (current?.rowId === rowId) {
    clearMenuArmTimer()
    $agentTrackerMenu.set(null)
    return
  }
  clearMenuArmTimer()
  $agentTrackerMenu.set({ rowId, index: 0, armed: false })
}

export function closeAgentTrackerMenu(): void {
  clearMenuArmTimer()
  $agentTrackerMenu.set(null)
}

/** Move the selection (wraps both ways). No-op when the menu is closed.
 *  Pass-3 follow-up: ANY navigation disarms a pending Kill confirm (the label
 *  reverts to 'Kill agent') — nav-away is one of the three disarm paths. */
export function moveAgentTrackerMenu(delta: number): void {
  const current = $agentTrackerMenu.get()

  if (current === null) {
    return
  }
  const count = AGENT_ROW_MENU_OPTIONS.length
  const index = (((current.index + delta) % count) + count) % count

  clearMenuArmTimer()
  $agentTrackerMenu.set({ ...current, index, armed: false })
}

/** Backlog item 3(a) (owner ~03:07 ET field test, agent-viewer-backlog.md):
 *  land the menu selection on `index` for a CLICK on that option. The arm
 *  logic stays OUT of the view: a selection CHANGE disarms (the navigation
 *  rule moveAgentTrackerMenu owns), while clicking the ALREADY-selected
 *  option keeps the arm state — so the second click on an armed 'Confirm'
 *  FIRES instead of re-arming. The pane routes every option click through
 *  this + confirmAgentTrackerMenu; no arm logic is duplicated in the view.
 *  No-op when the menu is closed or the index is out of range. */
export function selectAgentTrackerMenuOption(index: number): void {
  const current = $agentTrackerMenu.get()

  if (current === null || current.index === index) {
    return
  }
  if (index < 0 || index >= AGENT_ROW_MENU_OPTIONS.length) {
    return
  }
  clearMenuArmTimer()
  $agentTrackerMenu.set({ ...current, index, armed: false })
}

/** The option a confirm would fire for the current selection. */
export function agentTrackerMenuOption(menu: AgentTrackerMenuState): AgentTrackerMenuOption {
  return AGENT_ROW_MENU_OPTIONS[menu.index % AGENT_ROW_MENU_OPTIONS.length]
}

export function resetAgentTrackerView(): void {
  $agentTrackerView.set(buildViewState())
  // The terminate popup is view state too — a reset never leaves a menu open.
  clearMenuArmTimer()
  $agentTrackerMenu.set(null)
}

/** Effective collapse state. agent-tracker-expand-fix (finding #1): the manual
 *  override is checked FIRST — an explicit expand opens the list and STAYS open
 *  at 0 active (old agents browsable at idle). The idle auto-collapse is the
 *  DEFAULT below the override: at 0 active with auto-follow the pane minimizes
 *  UNLESS the owner manually expanded. The >0→0 transition edge (tracked by
 *  `prevActiveCount` in the poller) resets the override so auto-follow re-arms
 *  for the next completion. A manual COLLAPSE made while agents are active
 *  still survives a later arrival (no force-expand when a new agent activates).
 *  With auto-follow off the knob keeps its old meaning: the override (or
 *  expansion) decides. */
export function resolveAgentTrackerCollapsed(
  view: AgentTrackerViewState,
  activeCount: number
): boolean {
  // agent-tracker-expand-fix finding #1: manual choice beats the hard collapse
  // while set — an expand at 0 active opens the list and stays open.
  if (view.manualCollapsed !== null) {
    return view.manualCollapsed
  }
  // Default below the override: idle auto-collapse (auto-follow) fires when
  // the active count reaches 0.
  if (activeCount === 0 && AGENT_TRACKER_AUTO_FOLLOW) {
    return true
  }
  if (!AGENT_TRACKER_AUTO_FOLLOW) {
    return false
  }

  return activeCount === 0
}

/** Manual toggle (mouse click / keyboard): becomes the session override for
 *  the rest of the session — auto-follow is off until the next >0→0 completion
 *  edge (which re-arms it; no disk persistence). agent-tracker-expand-fix
 *  finding #1: the toggle works at 0 active — resolve checks the override
 *  first, so expanding at idle opens the old-agent list and it STAYS open.
 *
 *  Addendum #2: `activeCount` is the count the PANE rendered with (the merged
 *  roster+delegation count — the toggle must invert the exact resolve the
 *  owner is looking at, roster children included). Absent → the delegation
 *  store's own count (test/legacy callers). */
export function toggleAgentTrackerCollapsed(activeCount?: number): void {
  const view = $agentTrackerView.get()
  const count = activeCount ?? getAgentTrackerActiveCount($agentTracker.get().rows)
  $agentTrackerView.set({
    ...view,
    manualCollapsed: !resolveAgentTrackerCollapsed(view, count),
    // Spec 4 (active-only, owner request 2026-12-23): the collapse toggle
    // keeps its collapsed<->expanded meaning and CLEARS active-only — the two
    // view modes are exclusive (the keyboard/legacy channel's contract).
    activeOnly: false
  })
}

/**
 * ACTIVE-ONLY toggle (owner request, 2026-12-23, spec 2): the header's
 * 'N active' segment click flips the mode — the pane then shows header +
 * ACTIVE rows only (no old rows, no mixed stack). The collapse state
 * (manualCollapsed) is UNTOUCHED: the mode is a view overlay on top of the
 * collapsed/expanded axis, so clicking the same segment again returns the pane
 * to the PREVIOUS mode ("clicking the same segment again returns to the
 * previous mode"). Session-level override, never persisted to disk (spec 5).
 */
export function toggleAgentTrackerActiveOnly(): void {
  const view = $agentTrackerView.get()
  $agentTrackerView.set({ ...view, activeOnly: view.activeOnly !== true })
}

/**
 * Spec 3 (active-only): a click ANYWHERE ELSE on the header/bar exits
 * active-only and shows the FULL list — the expanded stack as today, and a
 * collapsed pane expands ("if collapsed, expands as today"). Called by the
 * pane only while the mode is actually on; the collapse toggle's own click
 * path (spec 4) keeps the legacy toggle meaning otherwise.
 */
export function exitAgentTrackerActiveOnly(): void {
  const view = $agentTrackerView.get()
  $agentTrackerView.set({ ...view, activeOnly: false, manualCollapsed: false })
}

export function getAgentTrackerActiveCount(rows: readonly AgentTrackerRow[]): number {
  const { queued, active } = agentTrackerSections(rows)

  return queued.length + active.length
}

/** The DISPLAYED old count — capped (agent-old-cap): rows hidden by the 2-day
 *  cap do not count. The hidden count rides agentTrackerSections().hiddenOld
 *  (the pane renders it in the header); this stays the visible 'N old'. */
export function getAgentTrackerOldCount(rows: readonly AgentTrackerRow[]): number {
  return agentTrackerSections(rows).old.length
}

// ---------------------------------------------------------------------------
// Addendum #2 (OWNER, ~11:10 ET 2026-12-23): row-granularity + ordering parity
// with the official agents page. "Full parity: individual sub-agent rows,
// running ones at the top of the expanded stack."
//
// The tracker's delegation feed is one row per DELEGATION — a fan-out
// ("2 parallel subagents: …") lands as ONE combined row, while the official
// page (useAgentRoster → subagent.list/turn events, the same source both the
// /agents overlay and the stock dock panel read) lists each sub-agent
// individually. The fix is NOT a second feed bolted on: the roster rows are
// normalized into this store's ONE row model (AgentTrackerRow) and merged over
// the delegation rows, so sections/viewport/counts/layout all keep working on
// a single list. The covered-batch rule mirrors lib/agentRows.ts
// dropCoveredBatches VERBATIM in spirit: a batch delegation is suppressed
// while its children report live (the children are the better rows — per-child
// goal, elapsed, individually steerable) and RETURNS once they clear.
//
// INDIVIDUAL-ROWS ROUND (owner directives 2026-12-28 ~23:55 ET, fire #17;
// authority: the-internal-agent-row-individual-display-brief-2026-12-28.md
// R1-R4): the "RETURNS" above no longer means ONE combined row. The combined
// row is gone entirely — the '{n} parallel subagents: ' formula was removed
// from the record itself (agent/subagents/background.py) and the feed now
// carries the unit's per-child records (DelegationRow.children). An uncovered
// fan-out feed row EXPANDS into one individual row per child, each named by
// the child's actual goal — while running (children not yet reporting) AND
// after completion (the field case: the children clear the roster, and the
// owner still sees every agent individually, never two identical "2 parallel
// subagents" rows). Single-task delegations render unchanged (n==1 path).
// ---------------------------------------------------------------------------

/** The roster statuses that mean "this child is still going" — the official
 *  panel's IN_FLIGHT set (lib/agentRows.ts), mirrored so the two surfaces agree
 *  on what counts as a live row. `dispatched`/`finalizing` normalize to the
 *  tracker's own `running` vocabulary on the way in. */
export const AGENT_TRACKER_ROSTER_IN_FLIGHT: ReadonlySet<string> = new Set(['dispatched', 'finalizing', 'queued', 'running'])

const ROSTER_STATUS_MAP: Readonly<Record<string, string>> = { dispatched: 'running', finalizing: 'running' }

/** One live roster child → the tracker's row model. Field mapping: the roster
 *  speaks ms epochs + `subagent_id` + `status`; the tracker speaks seconds +
 *  `delegation_id` (the row KEY — subagent ids are unique and never collide
 *  with `deleg_*` ids) + the delegation state vocabulary. `delivery_state` is
 *  '' (roster children carry no delivery tracking — the dlv cell stays
 *  reserved but blank); `updated_at` is the normalization instant (unused for
 *  roster rows: the stale rule skips them).
 *
 *  `originSession` (agent-tracker-individual-rows + F1 owner-approved
 *  2026-12-23): the dispatching session id stamped into `origin_session` so the
 *  pane's origin chip shows the session each child came from instead of falling
 *  back to the subagent-id tail.  CROSS-session children carry their dispatching
 *  session's sid; ATTACHED-session children now carry the attached session's OWN
 *  sid (mergeAgentTrackerRows' `attachedSid`) so the chip is the dispatching
 *  session's tail in EVERY window, not just cross ones.  Empty (the default)
 *  keeps the subagent-id-tail chip fallback. */
export function agentTrackerRowFromSubagent(s: SubagentProgress, originSession = ''): AgentTrackerRow {
  const startedAt = s.startedAt ?? null

  return {
    delegation_id: s.id,
    kind: 'subagent',
    state: ROSTER_STATUS_MAP[s.status] ?? s.status,
    delivery_state: '',
    dispatched_at: startedAt != null ? startedAt / 1000 : 0,
    completed_at: startedAt != null && s.durationSeconds != null ? startedAt / 1000 + s.durationSeconds : null,
    updated_at: Date.now() / 1000,
    origin_session: originSession,
    goal: s.goal,
    transcript_paths: [],
    log_mtime_ms: null
  }
}

// ---------------------------------------------------------------------------
// Item 2 (pass-3, TOKEN-USAGE COLUMN): per-agent token totals.
//
// TOKEN NEW-METRIC ROUND (2026-12-26, owner GO): the cell's MEANING changed —
// it renders the owner's "new tokens" metric = total OUTPUT + the final
// context size (the child's LAST API-call prompt), NOT the re-send-inflated
// billing total (input+output summed — the billing input is re-send volume,
// what made the old cell look 10-100x inflated).
//
// LIVE-TOKEN ROUND (2026-12-27, owner GO): the metric now climbs MID-
// EXECUTION. Settle-time rows take agentTrackerNewTokensMetric (the wire
// row's recorded final_context_tokens, persisted at settle); live roster
// and cross rows take agentTrackerLiveTokensMetric — the SAME formula off
// the subagent.list snapshot's RUNNING counters (live output + the child's
// current window). A row with no positive window recorded (settled before
// the round; a child that has not completed an API call yet; an older
// gateway) has no source and renders the honest '—' — the value is never
// invented.
//
// The billing fields (`input_tokens`/`output_tokens`) stay on the wire,
// persisted unchanged — this round adds a field and changes the DISPLAY only.
// The roster roll-up helpers below (agentTrackerTokenTotals /
// agentTrackerDelegationTotals) stay as exported utilities, but the merge no
// longer feeds them to the cell.
// ---------------------------------------------------------------------------

/** Per-subagent token totals from the attached roster tree: id → input+output
 *  aggregate (a parent's total includes its children's — roll-up parity with
 *  the /agents overlay). Only positive totals are present. */
export function agentTrackerTokenTotals(roster: readonly SubagentProgress[]): Map<string, number> {
  const totals = new Map<string, number>()
  const walk = (nodes: readonly SubagentNode[]): void => {
    for (const node of nodes) {
      const total = node.aggregate.inputTokens + node.aggregate.outputTokens

      if (total > 0) {
        totals.set(node.item.id, total)
      }
      walk(node.children)
    }
  }

  walk(buildSubagentTree(roster))

  return totals
}

/** Per-delegation token totals: the sum of the TOP-MOST children's aggregates
 *  per delegation id. A child's aggregate already includes its own subtree, so
 *  nodes whose parent carries the SAME delegation id are skipped — nested
 *  fan-out children are never double counted. Delegation-feed rows render this;
 *  a delegation whose children recorded no usage is absent ('—'). */
export function agentTrackerDelegationTotals(roster: readonly SubagentProgress[]): Map<string, number> {
  const totals = new Map<string, number>()
  const walk = (nodes: readonly SubagentNode[], parentDelegation: null | string): void => {
    for (const node of nodes) {
      const delegation = node.item.delegationId ?? null

      if (delegation !== null && delegation !== parentDelegation) {
        const total = node.aggregate.inputTokens + node.aggregate.outputTokens

        if (total > 0) {
          totals.set(delegation, (totals.get(delegation) ?? 0) + total)
        }
      }
      walk(node.children, delegation)
    }
  }

  walk(buildSubagentTree(roster), null)

  return totals
}

/** TOKEN NEW-METRIC ROUND (2026-12-26, owner GO): the "new tokens" metric a
 *  delegation-feed wire row recorded at settle — total OUTPUT + the final
 *  context size (`final_context_tokens`, the child's LAST API-call prompt).
 *  The billing INPUT never enters the metric (re-send volume is what inflated
 *  the old cell). Undefined when no positive final-context component was
 *  recorded (a row settled before the round): the cell then renders the honest
 *  '—' — the value is never invented. A missing/zero output counts as zero:
 *  the final window alone is still an honest number.
 *  NEVER-RAN RECORD ROUND (2026-12-29, owner GO): the ONE exception to the
 *  positive-only rule — a wire row whose settle recorded a MEASURED never-ran
 *  entry (the gateway ships the proven zero as explicit 0 fields: output 0 +
 *  final 0) yields the measured 0. That zero is fact (the child provably
 *  never ran; its reserved session's counters are zero), not a fabricated
 *  value — the dead row's cell then reads an honest 0 instead of '—'. */
// The parameter is the wire's token fields (the metric reads output + final
// context; the billing INPUT may be passed — the tests pin that it never
// enters the formula — pre-existing WIP type debt: widened so `pnpm run
// typecheck` stays green; full wire rows remain assignable).
export function agentTrackerNewTokensMetric(
  row: Partial<Pick<AgentTrackerWireRow, 'input_tokens' | 'output_tokens' | 'final_context_tokens'>>
): number | undefined {
  const finalContext = row.final_context_tokens
  const output = row.output_tokens

  // Measured never-ran: the settle PROVED zero usage — explicit zeros on
  // BOTH fields (the gateway ships this pair only for a never-ran record).
  if (finalContext === 0 && output === 0) {
    return 0
  }

  if (finalContext == null || !(finalContext > 0)) {
    return undefined
  }

  const total = (output ?? 0) + finalContext

  return total > 0 ? total : undefined
}

/** LIVE-TOKEN ROUND (2026-12-27, owner GO): the SAME "new tokens" metric as
 *  agentTrackerNewTokensMetric, read off a LIVE roster child instead of a
 *  settled wire row — total OUTPUT so far + the child's current final-context
 *  window (its LAST API-call prompt, carried on the 1.5s subagent.list poll).
 *  The cell climbs mid-execution. Undefined without a positive window (a child
 *  that has not completed an API call yet, or an older gateway): the honest
 *  '—' — the value is never invented. A missing/zero output counts as zero:
 *  the window alone is still an honest number (parity with settle). */
export function agentTrackerLiveTokensMetric(s: SubagentProgress): number | undefined {
  const finalContext = s.finalContextTokens

  if (finalContext == null || !(finalContext > 0)) {
    return undefined
  }

  const total = (s.outputTokens ?? 0) + finalContext

  return total > 0 ? total : undefined
}

/** R4 (uniqueness, owner directive 2026-12-28): two children with the IDENTICAL
 *  goal render distinguishably — the deterministic disambiguator is a 1-based
 *  occurrence suffix ` #<n>` appended to the colliding goal. The count spans
 *  ALL rendered rows sharing the goal (a collision with a unit-level row still
 *  disambiguates the child), but only CHILD rows are suffixed — live roster
 *  children (kind 'subagent') and expanded fan-out rows (unit_delegation_id
 *  set): the individually-named agents. Unit-level delegation rows keep their
 *  verbatim goal (a single-task delegation's record IS its child). Members are
 *  numbered in INPUT order (the merged list's order): roster children lead
 *  (attached roster first, then cross), then the feed's expansions in feed
 *  order — deterministic for a given row set (R6: completed rows never
 *  reshuffle on later polls) and natural for fan-outs (the feed ships children
 *  in task order, so #1 is the first child — a lexicographic id sort would
 *  misnumber 10+ child units, '#10' landing between '#1' and '#2'). A row
 *  whose goal is unique (the field case's distinct child goals) renders
 *  verbatim. */
function uniquifyChildGoals(rows: AgentTrackerRow[]): AgentTrackerRow[] {
  const isChildRow = (row: AgentTrackerRow): boolean =>
    row.kind === 'subagent' || row.unit_delegation_id != null
  const goalCounts = new Map<string, number>()

  for (const row of rows) {
    if (row.goal) {
      goalCounts.set(row.goal, (goalCounts.get(row.goal) ?? 0) + 1)
    }
  }
  const colliding = new Map<string, AgentTrackerRow[]>()

  for (const row of rows) {
    if (row.goal && (goalCounts.get(row.goal) ?? 0) > 1 && isChildRow(row)) {
      const group = colliding.get(row.goal)

      if (group) {
        group.push(row)
      } else {
        colliding.set(row.goal, [row])
      }
    }
  }
  if (colliding.size === 0) {
    return rows
  }
  const suffixById = new Map<string, string>()

  for (const group of colliding.values()) {
    // Input order (the groups are built while iterating `rows`): roster
    // children first, then the feed's expansions in feed (task) order.
    group.forEach((row, i) => {
      suffixById.set(row.delegation_id, ` #${i + 1}`)
    })
  }

  return rows.map(row => {
    const suffix = suffixById.get(row.delegation_id)

    return suffix != null ? { ...row, goal: `${row.goal}${suffix}` } : row
  })
}

/**
 * Merge the roster's individual rows OVER the delegation rows into ONE ordered
 * list (the tracker's render input):
 *
 * 1. Every IN_FLIGHT roster child becomes its own row (individual granularity,
 *    official parity) — a fan-out of N children renders N rows, not one
 *    combined batch row. Settled roster children are NOT rendered (the
 *    official panel paints in-flight children only; the batch row comes back
 *    for them).
 * 2. A delegation whose `delegation_id` matches a live child's batch id is
 *    SUPPRESSED while the children report (dropCoveredBatches parity) — that
 *    is the N-rows-not-N+1 guarantee. Once the children clear, the delegation
 *    row reappears through the delegation feed (old section, frozen elapsed) —
 *    and a FAN-OUT row reappears EXPANDED: one individual row per child, each
 *    named by the child's actual goal (INDIVIDUAL-ROWS ROUND, 2026-12-28 —
 *    the combined row never returns; R1).
 * 3. Order: roster rows lead (running ones at the TOP of the expanded stack),
 *    then the uncovered delegations. The section partition ([queued] → [active]
 *    → [old]) then puts every active row above every old one — running at top.
 *
 * agent-tracker-individual-rows: `cross` carries the children of OTHER live
 * sessions (the dispatching session id rides along as the row's origin). They
 * merge under the SAME rules — individual rows, covered-batch suppression that
 * works cross-session (while ANY child of a batch reports live, the batch row
 * suppresses), rows leading — and are deduped by subagent id defensively: the
 * attached roster's copy wins (its progress may carry turn events the snapshot
 * lacks), then cross copies in poll order, so a child can never render twice
 * even if a session just became or stopped being attached between polls, or
 * two snapshots ever report the same child.
 *
 * F1 (owner-approved, 2026-12-23): `attachedSid` is the session the TUI is
 * attached to.  Attached-roster rows are stamped with it as their origin so the
 * origin chip is the DISPATCHING session's tail in EVERY window.  Previously the
 * attached rows fell back to the row's own subagent-id tail, so the same agent
 * showed a different chip depending on which window viewed it.  Empty when the
 * caller has no sid — the chip then falls back to the delegation-id tail, exactly
 * as before (never blank, never longer than 4 chars).
 */
export function mergeAgentTrackerRows(
  delegations: readonly AgentTrackerRow[],
  roster: readonly SubagentProgress[],
  cross: readonly CrossRosterChild[] = [],
  attachedSid: string = ''
): AgentTrackerRow[] {
  // TOKEN NEW-METRIC ROUND (2026-12-26, owner GO): stamp the per-row "new
  // tokens" metric — delegation-feed rows take the wire row's recorded metric
  // (agentTrackerNewTokensMetric: output + final context). LIVE-TOKEN ROUND
  // (2026-12-27, owner GO): roster/cross rows take the SAME formula off the
  // snapshot's live counters (agentTrackerLiveTokensMetric: live output + the
  // child's current final-context window), so the cell climbs mid-execution
  // instead of waiting for settle. Both paths stay positive-only: stampTokens
  // adds the `tokens` key ONLY for a positive metric, so rows without a source
  // (no window recorded yet; older gateway) stay byte-identical (the pane
  // renders '—' for them) — the value is never invented.
  // NEVER-RAN RECORD ROUND (2026-12-29, owner GO): the ONE exception — a
  // MEASURED zero (total === 0) stamps too: a settle that PROVED the child
  // never ran ships the gateway's measured 0, and the dead row's cell must
  // read an honest 0 instead of '—'. Fact, not invention; the live/cross
  // metrics can never be 0 (they require a positive final-context window),
  // so only the wire path reaches this branch.
  const stampTokens = (row: AgentTrackerRow, total: number | undefined): AgentTrackerRow =>
    total != null && (total > 0 || total === 0) ? { ...row, tokens: total } : row

  // Ask #6 (owner, 2026-12-26): the percent-complete stamp — phase bands on
  // live roster rows (the child's tool window via agentTrackerPhasePercent),
  // 0 on queued rows, 100 on COMPLETED delegation rows. An ACTIVE delegation
  // row that renders has no live children (they would suppress it), so its
  // estimate is unknown — '—', never a fabricated number. Dead-percent fix
  // (2026-12-27): a DEAD settled row (failed/killed/cancelled/…) shows its
  // last real phase band, the in-session freeze, or the 0% young-death floor
  // (PCT-FIX ROUND, owner q1) — never 100, never '—'.
  const stampPercent = (row: AgentTrackerRow, percent: number | undefined): AgentTrackerRow =>
    percent != null ? { ...row, percent } : row
  const rosterPercent = (s: SubagentProgress): number | undefined =>
    AGENT_TRACKER_QUEUED_STATES.has(s.status) ? 0 : agentTrackerPhasePercent(s.tools)
  const delegationPercent = (row: AgentTrackerRow): number | undefined => {
    if (AGENT_TRACKER_QUEUED_STATES.has(row.state)) {
      return 0
    }
    if (AGENT_TRACKER_ACTIVE_STATES.has(row.state)) {
      return undefined
    }
    if (row.state === 'completed') {
      return 100
    }
    // Dead-percent fix (owner field report, 2026-12-27): the old trailing
    // `: 100` caught EVERY non-queued, non-active state — completed AND
    // failed/killed/cancelled/error/stopped/interrupted alike — so a dead
    // agent printed '100%'. NEVER 100 for a dead agent (the max phase band is
    // 95 by construction). PCT-FIX ROUND (owner q1, 2026-12-27, verbatim
    // "0% if 10% is not completed"): a dead row now reads the HIGHER of its
    // two real phase signals, floored at 0 — never the honest '—' the
    // dead-percent fix left. (1) The WIRE tool window: since this round the
    // gateway joins the durable tool_trace's DISTINCT tool names onto dead
    // feed rows (DelegationRow.tools), so a dead agent that ran tools
    // phase-bands here — the MAX band is the peak phase it reached. (2) The
    // IN-SESSION FREEZE (TERMINATION-TIME ROUND, owner ask ~03:38 ET): the
    // highest band this delegation's live child reached before it died,
    // recorded by the merge's live-child loops (monotonic). MAX of the two:
    // the freeze carries the relayed PREVIEW bands (richer for terminal
    // commands the bare-name wire trace cannot classify) and the wire band
    // carries the durable trace's peak — a watched-then-killed agent must not
    // roll back to the grounding floor. NO signal at all (a young death: no
    // trace, no freeze — the owner's 30s screenshot) → the 0% young-death
    // floor. The cast keeps the seam the wire now fills.
    const tools = (row as AgentTrackerRow & { tools?: readonly string[] }).tools
    const banded = agentTrackerPhasePercent(tools ?? []) ?? 0

    // INDIVIDUAL-ROWS ROUND (2026-12-28): an EXPANDED fan-out row reads the
    // UNIT's freeze — the live children recorded it under the unit's delegation
    // id — through `unit_delegation_id`; a plain row reads its own id
    // (unchanged behavior).
    return Math.max(banded, inSessionPctFreeze.get(row.unit_delegation_id ?? row.delegation_id) ?? 0)
  }
  const stampDelegation = (row: AgentTrackerRow): AgentTrackerRow => {
    // FAILED-METRICS ROUND (owner directive 2026-12-29): a DEAD settled row
    // whose settle recorded no usage reads the in-session TOKEN freeze back —
    // the last real metric the owner watched the live cell reach — instead of
    // dropping to the honest '—' the moment the child dies (the TERMINATION-
    // TIME round's death retention extended to the tokens column). PLAIN
    // rows only: an EXPANDED fan-out child row keeps its OWN recorded
    // counters or the honest '—' — the unit-keyed freeze belongs to no single
    // child (the INDIVIDUAL-ROWS rule), so reading it back onto a child row
    // would misattribute a sibling's usage. The wire's recorded usage always
    // wins when present (the durable truth); the freeze fills the gap only.
    const wireMetric = agentTrackerNewTokensMetric(row)
    const dead =
      !AGENT_TRACKER_QUEUED_STATES.has(row.state) &&
      !AGENT_TRACKER_ACTIVE_STATES.has(row.state) &&
      row.state !== 'completed'
    const frozen =
      dead && wireMetric == null && row.unit_delegation_id == null
        ? inSessionTokensFreeze.get(row.delegation_id)
        : undefined

    return stampPercent(stampTokens(row, wireMetric ?? frozen), delegationPercent(row))
  }

  // INDIVIDUAL-ROWS ROUND (owner directives 2026-12-28 ~23:55 ET, fire #17;
  // authority: the-internal-agent-row-individual-display-brief-2026-12-28.md
  // R1-R4): a fan-out feed row (2+ children on the wire) NEVER renders as one
  // grouped row — while running (children not yet reporting) AND after
  // completion (the field case: the children clear the roster and the owner
  // still sees every agent individually, never two identical combined rows).
  // Each child becomes its own row: named by the child's ACTUAL goal (R2),
  // carrying the child's own recorded state (the unit's state while the child
  // is unsettled) and the child's OWN counters — the unit's batch token totals
  // belong to no single child (absent → the honest '—', never the batch sum).
  // The row key is synthesized per child (`<unit>#<position>` — unique by
  // construction: menu anchors and React keys stay distinct); the unit id
  // stays reachable via `unit_delegation_id` so the in-session freeze +
  // arrival stamps — recorded under the UNIT's id — read back for the expanded
  // rows. The origin rides the feed row's (the CURRENT registration — the
  // race-attribution fix's feed-wins semantics by construction: the feed row
  // IS the override). A 1-child fan-out (or no children on the wire) renders
  // the record verbatim (the n==1 path — unchanged).
  //
  // R6 REAL-TIME SYNCED SEQUENCING (owner decision 2026-12-28, option B —
  // movement; authority: the brief's R6): a row's session attribution/grouping
  // FOLLOWS the current durable registration — the feed row's `origin_session`
  // IS the registration (async_delegations, re-pointed at fire time by the
  // coordinator handoff), and the merge is STATELESS per poll, so when a
  // transfer re-points a QUEUED fan-out the expanded rows simply render under
  // the destination on the next poll: a clean single transition — the feed
  // ships ONE row per delegation and the rendered set is replaced wholesale,
  // so no duplicate row can paint mid-move and no stale ghost can survive in
  // the old group (queued units have no roster children to anchor one). Chip
  // and position never contradict: the chip is the registration's tail, the
  // section the lifecycle state (QUEUED + repointed rows show the DESTINATION
  // with QUEUED — the registration IS the destination; drain timing is
  // lifecycle, not location). A registration that never moved (settled/freezer
  // rows — the handoff only re-points QUEUED records) stays in its original
  // group: accurate, not stale. Poll-synced, never instant — the honest bound
  // is one delegation-feed poll cycle (AGENT_TRACKER_POLL_MS; the 1.5s roster
  // poll carries no queued units).
  const expandFeedRow = (d: AgentTrackerRow): AgentTrackerRow[] => {
    const kids = d.children

    if (!Array.isArray(kids) || kids.length < 2) {
      return [stampDelegation(d)]
    }

    return kids.map((kid, pos) => {
      const childRow: AgentTrackerRow = {
        ...d,
        delegation_id: `${d.delegation_id}#${pos}`,
        unit_delegation_id: d.delegation_id,
        goal: kid.goal,
        state: kid.status ?? d.state,
        input_tokens: kid.input_tokens ?? null,
        output_tokens: kid.output_tokens ?? null,
        final_context_tokens: kid.final_context_tokens ?? null,
        tools: kid.tools ?? null,
        // The stamps below restamp from the CHILD's own fields — the unit's
        // stamped metric/percent (inherited via the spread) must not leak.
        tokens: undefined,
        percent: undefined
      }

      return stampPercent(
        stampTokens(childRow, agentTrackerNewTokensMetric(childRow)),
        delegationPercent(childRow))
    })
  }

  // RACE-ATTRIBUTION FIX (brief race-attribution-fix-brief-2026-12-28.md item
  // 1c, owner GO 2026-12-28): the durable delegation feed carries the CURRENT
  // registration — after a coordinator transition re-points a delegation, the
  // feed's origin_session reads the SUCCESSOR while the roster/cross stamps are
  // dispatch-time proxies (the attached sid / the polled session id). The
  // cycle-7 field case: every chip kept the retired tail after the hop because
  // the corrected feed row was suppressed under the live child row. When the
  // feed's tail for the row's delegation DIFFERS from the stamp's tail, the
  // feed wins: the chip tracks the registration that actually owns the agent.
  // Rows whose tails already match (the normal case), empty stamps (the
  // delegation-id-tail fallback) and rows with no feed match (ghosts, feed
  // rows outside the window) stay byte-identical.
  const feedOriginByDelegation = new Map<string, string>()
  for (const d of delegations) {
    if (d.delegation_id && d.origin_session) {
      feedOriginByDelegation.set(d.delegation_id, d.origin_session)
    }
  }
  const originForRegistration = (stamp: string, delegationId: string | undefined): string => {
    if (!stamp || !delegationId) {
      return stamp
    }
    const feed = feedOriginByDelegation.get(delegationId)
    return feed && shortSessionId(feed) !== shortSessionId(stamp) ? feed : stamp
  }

  const live = roster.filter(s => AGENT_TRACKER_ROSTER_IN_FLIGHT.has(s.status))
  const liveCross = cross.filter(c => AGENT_TRACKER_ROSTER_IN_FLIGHT.has(c.progress.status))
  if (live.length === 0 && liveCross.length === 0) {
    return uniquifyChildGoals(delegations.flatMap(expandFeedRow))
  }

  // Defensive dedupe by subagent id, attached roster first.
  const seen = new Set<string>()
  const rosterRows: AgentTrackerRow[] = []
  for (const s of live) {
    if (seen.has(s.id)) {
      continue
    }
    seen.add(s.id)
    // F1 (owner-approved, 2026-12-23): the attached roster IS the attached
    // session's children, so stamp it with the attached session's own sid as the
    // origin — the chip then shows the DISPATCHING session's tail here exactly as
    // it shows the dispatching session's tail in every other window (the cross
    // loop below).  Empty `attachedSid` keeps the old delegation-id-tail fallback.
    // Ask #6: the percent stamp rides the same row (phase band from the tool
    // window, 0 while queued, unknown while the window has no signal).
    // LIVE-TOKEN ROUND (2026-12-27, owner GO): the token stamp rides it too —
    // the snapshot's live counters (output + the child's current final-context
    // window) make the cell climb mid-execution; without a positive window the
    // honest '—' remains (never an invented number).
    // TERMINATION-TIME ROUND (owner ask 2026-12-27): the live percent feeds
    // the in-session freeze keyed by the DELEGATION id — when this child dies
    // the roster drops it and the feed row reads the freeze back instead of
    // dropping to the honest '—'.
    // FAILED-METRICS ROUND (owner 2026-12-29): the live token metric feeds
    // the in-session freeze the SAME way (LAST-SEEN, keyed by the delegation
    // id) — the death retention extended from the percent column to the
    // tokens column.
    const pct = rosterPercent(s)
    const liveMetric = agentTrackerLiveTokensMetric(s)

    recordPctFreeze(s.delegationId, pct)
    recordTokensFreeze(s.delegationId, liveMetric)
    // WORK-METRIC RECALIBRATION ROUND (owner 2026-12-29): the child-id
    // ratchet rides the same loop — the Work cell's monotonic floor (the pane
    // ramps the grounding plateau over the exploration budget on top of it).
    recordWorkRatchet(s.id, pct)
    rosterRows.push(stampWorkRatchet(
      stampPercent(
        stampTokens(agentTrackerRowFromSubagent(s, originForRegistration(attachedSid, s.delegationId)), liveMetric),
        pct),
      s.id))
  }
  for (const c of liveCross) {
    if (seen.has(c.progress.id)) {
      continue
    }
    seen.add(c.progress.id)
    // Cross children are snapshot-only — and since the LIVE-TOKEN ROUND
    // (2026-12-27) subagent.list carries their RUNNING counters too, so the
    // SAME live metric stamps these rows (the climb works cross-session); the
    // honest '—' remains until the snapshot records a positive window. Ask #6:
    // the percent stamp uses the same rule — the snapshot carries at most one
    // tool (last_tool), so cross rows are coarse or unknown, never fabricated.
    // TERMINATION-TIME ROUND: the same freeze feed as the attached loop.
    // FAILED-METRICS ROUND: the token freeze rides the same feed too.
    const crossPct = rosterPercent(c.progress)
    const crossMetric = agentTrackerLiveTokensMetric(c.progress)

    recordPctFreeze(c.progress.delegationId, crossPct)
    recordTokensFreeze(c.progress.delegationId, crossMetric)
    // WORK-METRIC RECALIBRATION ROUND: the cross feed rides the same ratchet.
    recordWorkRatchet(c.progress.id, crossPct)
    rosterRows.push(stampWorkRatchet(
      stampPercent(
        stampTokens(agentTrackerRowFromSubagent(c.progress, originForRegistration(c.sid, c.progress.delegationId)), crossMetric),
        crossPct),
      c.progress.id))
  }

  const covered = new Set(
    [...live.map(s => s.delegationId), ...liveCross.map(c => c.progress.delegationId)].filter(
      (id): id is string => Boolean(id)
    )
  )

  // Double-display fix (owner field test 2026-12-26): spawn_requested creates
  // the roster entry BEFORE delegate_task stamps the delegation id on the child
  // (progress.py: the relay is built before the stamp), so a freshly QUEUED
  // child's ghost entry has no delegationId — `covered` misses its durable feed
  // row and BOTH render (byte-identical) until the turn flush drops the ghost.
  // Correlate the ghost to its feed row by goal (both carry the dispatch goal
  // verbatim) and suppress the feed row: the ghost renders until the flush (or
  // the start event stamps the id), then the feed row takes over seamlessly.
  // Index pairing (owner decision 2026-12-28, fire #15 field report): the
  // 2026-12-26 correlation skipped ambiguous goals (2+ queued feed rows), so
  // verbatim-identical queued goal briefs double-rendered — the id-less ghost
  // AND its feed row both painted. Pair within each goal group by dispatch
  // order instead: the i-th id-less queued ghost — roster iteration order,
  // attached roster first, then cross — suppresses the i-th QUEUED feed row
  // for that goal in feed order. Each ghost suppresses exactly ONE row;
  // surplus ghosts (more ghosts than feed rows) and surplus feed rows (more
  // feed rows than ghosts) render as before. Singleton goals fall out of the
  // same path (the only ghost pairs with the only row) — behavior identical
  // to the 2026-12-26 correlateQueuedGhost. In-turn queued children (no feed
  // row for the goal) render as before.
  const queuedFeedIdsByGoal = new Map<string, string[]>()
  for (const d of delegations) {
    if (AGENT_TRACKER_QUEUED_STATES.has(d.state) && d.goal && d.delegation_id) {
      const ids = queuedFeedIdsByGoal.get(d.goal)
      if (ids) {
        ids.push(d.delegation_id)
      } else {
        queuedFeedIdsByGoal.set(d.goal, [d.delegation_id])
      }
    }
  }
  // Per-goal cursor: how many ghosts of this goal are already paired.
  // Deterministic by construction — the ghost loops run attached-first,
  // cross-second, and the feed ids are in feed order.
  const queuedGhostPairCursor = new Map<string, number>()
  const correlateQueuedGhost = (s: SubagentProgress): void => {
    if (s.delegationId || !s.goal || !AGENT_TRACKER_QUEUED_STATES.has(s.status)) {
      return
    }
    const ids = queuedFeedIdsByGoal.get(s.goal)
    if (!ids) {
      return // no queued feed row for this goal: the ghost renders as before
    }
    const cursor = queuedGhostPairCursor.get(s.goal) ?? 0
    if (cursor < ids.length) {
      const pairedId = ids[cursor]
      if (pairedId) {
        covered.add(pairedId)
        queuedGhostPairCursor.set(s.goal, cursor + 1)
      }
    }
    // cursor >= ids.length: surplus ghost — renders as before; pairing never
    // over-suppresses (the surplus feed rows render untouched).
  }
  for (const s of live) {
    correlateQueuedGhost(s)
  }
  for (const c of liveCross) {
    correlateQueuedGhost(c.progress)
  }

  return uniquifyChildGoals([
    ...rosterRows,
    ...delegations.filter(d => !covered.has(d.delegation_id)).flatMap(expandFeedRow)
  ])
}

/** Scroll the row list (item 2): wheel up/down moves one row; the caller (pane)
 *  clamps against the viewport's maxOffset. Returns the new offset.
 *
 *  Addendum #2: the clamp runs over the RENDERED row set (the merged
 *  roster+delegation list), not the delegation store — the pane passes its
 *  merged rows so the offset clamp and the position indicator agree on the
 *  same total. */
export function scrollAgentTracker(rows: readonly AgentTrackerRow[], delta: number): number {
  const { queued, active } = agentTrackerSections(rows)
  const view = $agentTrackerView.get()
  const vp = agentTrackerViewport(rows.length, queued.length + active.length, view.scrollOffset + delta)
  if (vp.offset === view.scrollOffset) {
    return view.scrollOffset
  }
  $agentTrackerView.set({ ...view, scrollOffset: vp.offset })

  return vp.offset
}

/**
 * The pane's RENDER gate as one pure predicate (addendum #3, ~11:25 ET): the
 * pane returns null when this is false, and StatusRulePane reads it to decide
 * whether the breathing-room margin above the status rule still applies — when
 * the tracker renders above the rule, its header must sit DIRECTLY above the
 * footer's running field (the owner: "Bump the agents down to be directly on
 * top of the running field in the footer"). Single source of truth so the pane
 * and the footer can never disagree about whether the pane is there.
 */
export function agentTrackerPaneVisible(
  statusBar: string,
  at: 'bottom' | 'top',
  nativeMode: boolean,
  rowCount: number,
  enabled: boolean = AGENT_TRACKER_ENABLED
): boolean {
  if (!enabled || rowCount === 0 || statusBar === 'off') {
    return false
  }

  return nativeMode ? at === 'top' : statusBar === at
}

/** Item 7 gate: hide the stock LiveAgentsPanel while the custom tracker is on.
 *  Parameterized for tests (the module constants are `true` literals); the layout
 *  calls it with no arguments. */
export function shouldHideDefaultAgentsPanel(
  enabled: boolean = AGENT_TRACKER_ENABLED,
  hide: boolean = AGENT_TRACKER_HIDE_DEFAULT_VIEWER
): boolean {
  return enabled && hide
}

export interface AgentTrackerPollDeps {
  // Defaults to the module constant; the one-word revert flows through here too.
  enabled?: boolean
  gw: Pick<GatewayClient, 'isCanonical' | 'request'>
  // Liveness gate checked after every async gap: a reply that lands after the
  // pane/store is gone is discarded whole (pinFollow pattern).
  isCurrent?: () => boolean
  pollMs?: number
  // Transcript stat seam (default: node:fs/promises stat). Tests inject.
  statPath?: (path: string) => Promise<number | null>
}

export function startAgentTrackerPoll(deps: AgentTrackerPollDeps): () => void {
  // One-word revert: when the gate is off, nothing starts — no interval, no RPCs.
  if (!(deps.enabled ?? AGENT_TRACKER_ENABLED)) {
    return () => undefined
  }

  let stopped = false
  const alive = (): boolean => !stopped && (deps.isCurrent === undefined || deps.isCurrent())
  const statOne =
    deps.statPath ??
    ((path: string): Promise<number | null> =>
      stat(path)
        .then(stats => stats.mtimeMs)
        .catch(() => null))

  const poll = async (): Promise<void> => {
    if (!alive()) {
      return
    }
    // Legacy/sidecar transport: nothing canonical to answer `delegation.list` —
    // do not spend the RPC. The TUI degrades to stock (no tracker rows).
    if (!deps.gw.isCanonical) {
      return
    }
    try {
      const raw = await deps.gw.request<{ delegations?: AgentTrackerWireRow[] }>('delegation.list', {})
      if (!alive()) {
        return
      }
      const result = asRpcResult<{ delegations?: AgentTrackerWireRow[] }>(raw)
      const rows: AgentTrackerRow[] = (result?.delegations ?? []).map(row => ({ ...row, log_mtime_ms: null }))
      // Transcript mtimes only feed the stale rule, so only running rows pay for a
      // stat pass; the newest mtime across a row's transcripts is the liveness vote.
      await Promise.all(
        rows.map(async row => {
          if (row.state !== 'running' || row.transcript_paths.length === 0) {
            return
          }

          let newest: number | null = null
          for (const path of row.transcript_paths) {
            const mtime = await statOne(path)
            if (mtime !== null && (newest === null || mtime > newest)) {
              newest = mtime
            }
          }
          row.log_mtime_ms = newest
        })
      )
      if (!alive()) {
        return
      }
      // agent-viewer-fixes item 2: arrival of NEW active rows snaps the viewport
      // back to the top (the active section) — a freshly dispatched agent must be
      // visible without the owner scrolling up.
      const prevRows = $agentTracker.get().rows
      const isActiveState = (r: AgentTrackerWireRow): boolean =>
        AGENT_TRACKER_ACTIVE_STATES.has(r.state) || AGENT_TRACKER_QUEUED_STATES.has(r.state)
      const prevActiveIds = new Set(prevRows.filter(isActiveState).map(r => r.delegation_id))
      const arrivedActive = rows.some(r => isActiveState(r) && !prevActiveIds.has(r.delegation_id))
      // agent-tracker-expand-fix finding #1: track the active count across the
      // sync so the >0→0 completion EDGE is detectable (prev rows vs new rows —
      // no persistent counter to drift).
      const prevActiveCount = getAgentTrackerActiveCount(prevRows)
      const nextActiveCount = getAgentTrackerActiveCount(rows)
      // ETA round: stamp completions OBSERVED this session (a row live last tick
      // that is completed now with no wire completed_at) so the eta cell can show
      // an in-session arrival time. NO backfill for pre-session completions (the
      // spec: don't invent a source) — those read '?' until the wire stamps them.
      recordInSessionArrivals(prevRows, rows)
      $agentTracker.set({ rows, fetchedAt: Date.now() })
      // Item 4 ticker lifecycle: arm/disarm off the SYNCED rows (lazy — a
      // settled-only or empty tracker never holds the 1s interval open).
      syncAgentTrackerTicker(rows)
      // agent-tracker-expand-fix finding #1: on the >0→0 completion edge the
      // manual override is RESET so auto-follow re-arms — the idle auto-collapse
      // fires again on the next active→0. 0→N arrivals do NOT clear the
      // override (the owner's idle browsing survives an arrival). The reset is
      // scoped to auto-follow: with auto-follow off there is nothing to re-arm
      // and the manual choice keeps its old "rest of the session" meaning.
      if (AGENT_TRACKER_AUTO_FOLLOW && prevActiveCount > 0 && nextActiveCount === 0) {
        const view = $agentTrackerView.get()
        if (view.manualCollapsed !== null) {
          $agentTrackerView.set({ ...view, manualCollapsed: null })
        }
      }
      if (arrivedActive) {
        const view = $agentTrackerView.get()
        if (view.scrollOffset !== 0) {
          $agentTrackerView.set({ ...view, scrollOffset: 0 })
        }
      }
    } catch {
      // Transport error: this tick is inert; the next poll retries. The tracker
      // never touches the store's write side — the RPC is mode=ro by contract.
    }
  }

  // First poll runs immediately: a TUI restart lands with live rows, not a 5s gap
  // (pinFollow mount-time resolve).
  void poll()
  const timer = setInterval(() => {
    void poll()
  }, deps.pollMs ?? AGENT_TRACKER_POLL_MS)

  return () => {
    stopped = true
    clearInterval(timer)
  }
}

// One poller per process, like pinFollowWatch and the overlay stores: the TUI has
// one transcript. The pane's mount effect calls ensureAgentTrackerPolling(); the
// guard makes the dual mount (top + bottom slots) start exactly one.
let pollStop: (() => void) | null = null
let pollerActive = false

export function ensureAgentTrackerPolling(gw: Pick<GatewayClient, 'isCanonical' | 'request'>): void {
  if (pollerActive || !AGENT_TRACKER_ENABLED) {
    return
  }
  pollerActive = true
  pollStop = startAgentTrackerPoll({ gw })
  // agent-viewer-fixes item 4: the 1s elapsed ticker rides the poller's
  // lifecycle but arms LAZILY — syncAgentTrackerTicker (called from the
  // poller's row sync) starts it only while queued/running rows exist, so a
  // settled-only tracker holds no interval open and the gate-off revert still
  // kills the poller before any sync can run.
}

/** Test hook: stop the process poller and reset the store between cases. */
export function _resetAgentTrackerPolling(): void {
  pollStop?.()
  pollStop = null
  pollerActive = false
  tickerStop?.()
  tickerStop = null
  resetAgentTracker()
  resetAgentTrackerView()
  $agentTrackerNow.set(Date.now())
}
