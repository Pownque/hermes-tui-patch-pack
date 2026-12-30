// LOCAL PATCH (viewer-polish, 2026-12-23): the agent-tracker row's two text
// shaping helpers, extracted from AgentTrackerPane.tsx so they are unit-testable
// without mounting the pane.
//
// LOCAL PATCH (agent-tracker-expand-fix, finding #3, 2026-12-23): the owner's
// field test — "titles are shorter but some are too short and/or cutting off
// important words. Additionally the metrics are not uniform, creating a
// disorganized look." Both halves are fixed here:
//
// condenseAgentTitle: the row title is the delegation GOAL, a full paragraph.
// The first clause is still the preferred head, but a clause head under
// AGENT_TITLE_FLOOR that discarded real content now falls back to the
// word-boundary cap (AGENT_TITLE_MAX) applied to the WHOLE string — the cut
// and the cap cooperate instead of a 19-char label silently winning.
//
// agentTrackerRowLayout / layoutAgentTrackerRow: the right-side metadata is a
// UNIFORM-COLUMN layout computed wholesale from the pane's cols — fixed-width
// title column, elapsed right-aligned (8), chip (4), token-usage cell (11,
// item 2 pass-3: '—' when no usage is recorded), dlv (fixed), verdict in the
// remaining span. Narrow panes drop
// tokens in the old ladder's order, but the tier is a property of the PANE,
// never of a row's content, so every row's fields line up.
//
// Spec: the-internal-viewer-polish and
// the-internal-agent-tracker-expand-fix-spec.md. The pane's wheel/scroll/
// collapse logic is owned by a different build — nothing here touches it.

import { stringWidth } from '@hermes/ink'

import { compactPreview, DESCRIPTION_HEAD_FLOOR, refineDescription } from './text.js'

// ---------------------------------------------------------------------------
// Item 1: the concise row title.
// ---------------------------------------------------------------------------

/** Max length of the condensed title. 48 sits in the owner's ~40-50 target:
 *  long enough for a real first clause, short enough to read as a title. The
 *  refined title never exceeds it — and never ends with an ellipsis marker
 *  (owner promise, 2026-12-28: refinement replaces truncation). */
export const AGENT_TITLE_MAX = 48

// LOCAL PATCH (agent-tracker-expand-fix, finding #3a — TITLE FLOOR): a clause
// cut can leave a head far below the cap ('Patch-record survey' = 19 chars),
// and the owner's field test flagged those as "too short … cutting off
// important words". When the clause head is under this floor AND the goal had
// more content after the cut, the clause cut is DISCARDED in favor of the
// word-boundary cap applied to the WHOLE string — the cap and the clause cut
// now cooperate instead of the cut silently winning. The ladder AND this floor
// now live in lib/text.ts (refineDescription / DESCRIPTION_HEAD_FLOOR) — the
// agent-descriptions round (owner, 2026-12-28) shares ONE refinement
// implementation across the tracker title and the overlay/panel previews.
export const AGENT_TITLE_FLOOR = DESCRIPTION_HEAD_FLOOR

/**
 * Condense a delegation goal into a concise row title.
 *
 * The ladder lives in lib/text.ts (refineDescription) and is SHARED with the
 * overlay goal preview and the panel row preview — one refinement
 * implementation across every description surface:
 *
 * 1. Dispatch-boilerplate strip (owner, 2026-12-26): a goal opening with an
 *    approval/dispatch marker ("Owner-approved build round: ...") loses the
 *    marker BEFORE the clause cut, so the first DESCRIPTIVE clause becomes the
 *    title (two live rounds rendered the identical marker as their title —
 *    "the agent description are undescriptive and bad").
 * 2. First clause: cut at the first ':' ';' or '(' — whichever comes first; if
 *    none of those appear, cut at the first '. ' sentence break; if there is no
 *    break at all, keep the whole (whitespace-normalized) string.
 * 3. Title floor (finding #3a): if the clause head is shorter than the floor
 *    AND the goal had more content after the cut, discard the clause cut and
 *    use the WHOLE string — a label-style goal then keeps its informative tail
 *    instead of rendering the bare 19-char label.
 * 4. If still longer than AGENT_TITLE_MAX, refine on a WORD boundary (the last
 *    space at or before the cap; a single over-long word is hard-cut as a last
 *    resort) and peel any dangling trailing fragment (F4) — the title never
 *    exceeds AGENT_TITLE_MAX characters and NEVER ends with an ellipsis marker
 *    (owner promise, 2026-12-28: "Agent viewer agent descriptions should never
 *    have ... at the end anymore").
 *
 * Whitespace is normalized to single spaces first, so a multi-line goal yields
 * a single-line title (the row is one line by construction).
 */
export function condenseAgentTitle(goal: string): string {
  return refineDescription(goal, AGENT_TITLE_MAX)
}

// ---------------------------------------------------------------------------
// Finding #3b: the UNIFORM-COLUMN row layout.
//
// LOCAL PATCH (agent-tracker-expand-fix, 2026-12-23): the old suffix was a
// 7-tier degradation ladder chosen per row by the row's OWN content length
// (verdict presence, state-token width, stale flag), so chip/elapsed/state/
// dlv/verdict started at a DIFFERENT column on every row — the owner's
// field test: "the metrics are not uniform, creating a disorganized look."
//
// The layout is now computed WHOLESALE from the pane's cols alone:
//   - a fixed-width title column (every title padded/truncated to the same
//     width, so the suffix starts at the same column on every row), and
//   - fixed-position suffix cells: elapsed RIGHT-ALIGNED in an 8-wide field,
//     chip (4), token-usage cell in an 11-wide field (item 2 pass-3: the row's
//     TOTAL TOKEN USAGE, '—' when none is recorded — the cell used to carry
//     the settled state token, redundant with the left status glyphs),
//     dlv ('dlv:' + a 1-char token), and the verdict in the remaining span.
//     pane3 (owner 2026-12-23): elapsed LEADS the suffix — the time column
//     sits before the id chip.
//
// Narrow-pane degradation keeps the old ladder's DROP ORDER (tokens → chip →
// dlv → elapsed, verdict last standing) but is chosen from cols, never from a
// row's content: a row is either full-layout or reduced-layout like every
// other row in the same pane. The stale marker rides the token cell (it only
// ever occurs on running rows) when the token cell exists; on reduced tiers
// it is reserved out of the verdict span.
// ---------------------------------------------------------------------------

// LOCAL PATCH (agent-viewer-pass-3, items 2+3, 2026-12-24):
//
// Item 2 (TOKEN-USAGE COLUMN, STATE.md): the status-text cell was redundant
// with the left status glyphs (a settled row carried '✓' AND its state text).
// The cell now carries the agent's TOTAL TOKEN USAGE (fmtTokens of
// input+output, child roll-ups included; '—' when no usage is recorded). The
// FIELD WIDTH stays 11 and the cell keeps its slot in the tier ladder, so
// every column position is byte-identical to the previous build — only the
// cell's CONTENT changed. The stale marker keeps its priority in the cell.
//
// Item 3 (DYNAMIC METRICS PLACEMENT, STATE.md) — SUPERSEDED by the pass-3
// follow-up (owner ~02:15 ET, spec §3): "can we also dynamically move the
// metrics closer to the end of the agent titles" is now solved ONCE for the
// whole pane — the stats column sits snug against the END of the longest title
// among the rendered rows (agentTrackerContentRowLayout). No per-row gap
// threshold, no dynamic-vs-fixed branch; every row's suffix starts at the same
// column (the owner's red vertical line).

/** Fixed cell field widths (finding #3b). All single-width characters. */
export const AGENT_CHIP_FIELD = 4 // last 4 of the origin-session short id (pane3)
export const AGENT_ELAPSED_FIELD = 8 // fmtDuration output, RIGHT-aligned
// Ask #3 (owner, 2026-12-26): "shift the token usage left to remove the large
// gap" — the cell was RIGHT-aligned in an 11-wide field, so the value ('8.4k')
// floated far right with a 7-space dead gap after the chip separator. The
// field now fits the REAL totals ('70587k' = 6, 'stale?' = 6, '—' = 1) and
// LEFT-aligns: the value starts right after the separator. The field stays
// FIXED-width (that is the point of the layout) — only the dead space is gone.
export const AGENT_TOKENS_FIELD = 7
// Ask #6 (owner, 2026-12-26): the percent-complete column — '100%' (4), '60%'
// (3), '—'. Fixed 4-wide, LEFT-aligned like the token cell.
export const AGENT_PCT_FIELD = 4
// ETA round (owner follow-up 2026-12-26: "with the progress tracker. What about
// an ETA?"): the eta COMPANION cell. Values (agentTrackerEtaText): a running
// PREDICTED ARRIVAL clock ('2:31 AM' — predicted-arrival round, owner
// 2026-12-29: "change from a (~range) estimate, to an actual time prediction"),
// a queued PREDICTED ARRIVAL clock (queued-actual-time round, owner
// 2026-12-29: "We want this to be an actual time. This seems to be for
// queued agents only."), a completed
// arrival '9:47 PM' (bare clock; owner 2026-12-27 dropped the 'arrived' prefix and the 'left' suffix), or '?' /
// '' (blank for failed/cancelled). Fixed 16-wide, LEFT-aligned like the pct
// cell. It RIDES the reserved-but-unpainted dlv+verdict tail (24 chars dead at
// the FULL tier: dlv 8 + verdict 16), so the tier ladder, thresholds and
// titleWidth are UNCHANGED — asks #1-6 ship untouched.
export const AGENT_ETA_FIELD = 16
// OWNER ROUND 2 (2026-12-27): CONTENT-DRIVEN METRIC WIDTHS — "shrink this
// column to remove deadspace. should be dynamic to stretch to the biggest row
// if needed" + "same dynamic logic should apply to all metric columns tbh."
// The AGENT_*_FIELD constants above stay as the WHOLESALE default (the tier
// ladder derives from them — tier boundaries NEVER move with content); the
// content pass (agentTrackerContentRowLayout with metrics) recomputes the
// widths per pane from the shown rows' values: each column = max(longest
// rendered value, its header-label length). The label floor keeps the
// unified-row labels fitting over their columns.
/** The metric column LABELS — single source for metricLabelSegment (the
 *  labels) and the dynamic-width floor (their lengths). */
const METRIC_LABELS: Record<'elapsed' | 'chip' | 'tokens' | 'pct' | 'eta', string> = {
  // OWNER ROUND 2026-12-27 (~22:20 ET): every metric title starts with a caps
  // letter; 'pct' → 'Work' and 'eta' → 'ETA' are the owner's renames. The
  // internal metric KEYS stay as-is; only the display strings moved. The
  // dynamic-width floors read THESE lengths — 'Work' (4) is +1 vs 'pct' (3).
  elapsed: 'Elapsed',
  chip: 'Sess',
  // Owner 2026-12-27 (earlier round): 'tokens' → 'toks' — the 6-char label was
  // the dynamic width FLOOR, soft-locking the column wider than its values
  // ('653k'-class) need. Now 'Toks' (caps first letter, same 4 chars).
  tokens: 'Toks',
  pct: 'Work',
  eta: 'ETA'
}
/** Per-column metric field widths (owner round 2). ONE source: the layout
 *  carries them, and BOTH the cell painter (layoutAgentTrackerRow) and the
 *  label segment (metricLabelSegment) read THESE — labels and cells stay
 *  column-parity by construction. */
export interface AgentTrackerFieldWidths {
  elapsed: number
  chip: number
  tokens: number
  pct: number
  eta: number
}
/** The WHOLESALE default widths — the AGENT_*_FIELD constants. */
const DEFAULT_FIELD_WIDTHS: AgentTrackerFieldWidths = {
  elapsed: AGENT_ELAPSED_FIELD,
  chip: AGENT_CHIP_FIELD,
  tokens: AGENT_TOKENS_FIELD,
  pct: AGENT_PCT_FIELD,
  eta: AGENT_ETA_FIELD
}
/** 'dlv:' prefix + the 1-char delivery token (✓/…/✗/?). */
const DLV_PREFIX = 'dlv:'
const CELL_SEP = ' · '
/** The status glyph plus its trailing space. */
const GLYPH_GAP = 2
/** Smallest usable title column. */
const MIN_TITLE_W = 8
/** Smallest usable verdict span. F3 (2026-12-23): the verdict is no longer
 *  RENDERED, but the tier calc still RESERVES this span so every row's column
 *  positions stay identical — the reserved width simply paints nothing. */
const MIN_VERDICT_W = 16
/** The stale marker as the TOKENS CELL paints it (owner round 2: the
 *  content-driven width pass measures the SAME string the cell paints). */
const STALE_MARKER = 'stale?'
const STALE_TOK = CELL_SEP + STALE_MARKER

// ---------------------------------------------------------------------------
// ETA round (owner follow-up 2026-12-26: "with the progress tracker. What about
// an ETA?"). The honest per-row estimate / arrival-time computation behind the
// eta companion cell. Spec:
// the-internal-progress-column-round-brief-2026-12-26.md.
//
// BUILD-TIME CALIBRATION ONLY: the total-duration constants below were mined
// from the-internal-child-ledger.json (dispatched_at -> landed_at; 9 clock-skew
// / sub-30s instantiation drops out) by the-internal-eta_calib.py.
// They are HARDCODED static constants — the pane reads NO ledger at runtime (it
// stays a gateway client; the spec forbids new runtime data sources). Runtime =
// elapsed / phase-fraction arithmetic + these constants. NO gateway/daemon-side
// ETA computation (the spec's STOP-and-report rule): everything here is
// client-side.
// ---------------------------------------------------------------------------

/** Ledger-mined total-duration percentiles (seconds). Re-mine: eta_calib.py /
 *  eta-score.py duration_remine. RE-CALIBRATED 2026-12-29 (owner GO ~04:15 ET:
 *  "let's lean into the thirty three percent ... we're in the data collection
 *  phase and we can always readjust") from the eta-score.py re-mine (n=194 real
 *  spans): the prior calibration overstated durations ~15-33%. PROVISIONAL
 *  calibrations — the scorer re-mines repeatably as data accumulates. */
export const AGENT_ETA_CALIB_P25_S = 273 // ~4.5m
export const AGENT_ETA_CALIB_P50_S = 737 // ~12m (median)
export const AGENT_ETA_CALIB_P75_S = 1422 // ~24m
export const AGENT_ETA_CALIB_P90_S = 2723 // ~45m

// Queued-actual-time round (owner 2026-12-29 ~03:30 ET, report verbatim: "The
// ETA still shows the old method of predicting time. We want this to be an
// actual time. This seems to be for queued agents only."): the STATED
// slot-wait default a queued row's predicted arrival adds on top of the
// ledger-median run. NOT a measurement — no queued→started history exists in
// ANY source (verified 2026-12-29: child-ledger.json carries dispatched_at /
// landed_at only, async_delegations has no queue-start column, delegation
// manifests stamp `started` at dispatch — delta ≈ 0, and the ETA-logging
// sibling's scorer grades run durations only). Rationale: half the ledger
// median run — with the owner's bounded pool (config max_concurrent_children:
// 2), a queued child waits for the first of the running pair to finish, and
// half a median run is the round central estimate of that wait. Refinement
// path: position-scaled or history-mined wait once queued→started deltas are
// ever logged. DECISION POINT flagged for the owner in the round report.
// Derived from p50 so a re-mine (eta_calib.py) keeps it in sync — a
// build-time constant like the percentiles; the pane reads NO ledger.
export const AGENT_ETA_QUEUE_WAIT_S = Math.round(AGENT_ETA_CALIB_P50_S / 2) // 369s ≈ 6m

// Mirror the store's AGENT_TRACKER_QUEUED_STATES / AGENT_TRACKER_ACTIVE_STATES.
// The row lib cannot import from the store (the store imports from here — a
// cycle), so these are intentionally duplicated; keep them in sync.
const ETA_QUEUED_STATES = new Set(['queued', 'pending', 'waiting'])
const ETA_ACTIVE_STATES = new Set(['running', 'stalling'])

/** The owner-confirmed arrival clock (2026-12-26 ~22:08 ET, "standard time with
 *  AM PM"): a 12-hour clock with AM/PM in LOCAL time (the owner's machine is ET).
 *  '9:47 PM', '12:05 AM', '12:30 PM'. */
export function formatArrivalClock(epochMs: number): string {
  const d = new Date(epochMs)
  let hours = d.getHours()
  const minutes = d.getMinutes()
  const ampm = hours >= 12 ? 'PM' : 'AM'

  hours = hours % 12
  if (hours === 0) {
    hours = 12
  }

  return `${hours}:${String(minutes).padStart(2, '0')} ${ampm}`
}

/** The predicted arrival for a RUNNING row: elapsed / phase-fraction
 *  arithmetic, painted as the PREDICTED ARRIVAL CLOCK (owner directive
 *  2026-12-29, verbatim: "Agent viewer ETA metric on active running agents
 *  should be change from a (~range) estimate, to an actual time prediction.").
 *  total = elapsed / f (f = percent/100); remaining = total - elapsed; the
 *  prediction = now + remaining in the SAME 12-hour AM/PM format completed
 *  rows use for their ACTUAL arrival — the ETA column reads predicted-then-
 *  actual down its length. The over-optimistic guard stays, as a FLOOR: an
 *  arithmetic total below the ledger p25 (the round projecting FASTER than
 *  real rounds run) floors at p25. The old range form ('~Nm–Nm' / '~<2m',
 *  the "no false precision" band) is RETIRED by the owner directive — the
 *  specific prediction is what he asked for. */
function runningEtaText(percent: number | undefined, elapsedSec: number, nowSec: number): string {
  // No phase signal at all: honest '?', never a fabricated estimate.
  if (percent == null || percent <= 0) {
    return '?'
  }

  const f = percent / 100
  // Calibration floor: never project completion faster than the ledger p25.
  const totalSec = Math.max(elapsedSec / f, AGENT_ETA_CALIB_P25_S)
  const remainingSec = Math.max(0, totalSec - elapsedSec)

  return formatArrivalClock((nowSec + remainingSec) * 1000)
}

/** The eta companion cell's input (the pane resolves these from the row + the
 *  in-session arrival stamp; see agentTrackerStore.recordInSessionArrivals).
 *  completedAtSec is read for completed (arrival) AND dead (termination) rows
 *  — running/queued callers may omit it. */
export interface AgentTrackerEtaInput {
  state: string
  percent: number | undefined
  elapsedSec: number
  /** Wire completed_at (epoch seconds) or the in-session stamp (seconds), or
   *  null/undefined when neither exists (NO invented backfill). */
  completedAtSec?: number | null
  /** "Now" in epoch seconds — the running AND queued rows' predicted arrivals
   *  anchor to it (the pane passes its ticker's nowMs/1000; default
   *  Date.now()/1000). Predicted-arrival round, owner 2026-12-29. */
  nowSec?: number
}

/** The eta companion cell's text for one row. Per the owner's refinements
 *  (~22:00 + ~22:05 ET, the latter SUPERSEDING the blank-completed rule) and
 *  the predicted-arrival round (owner directive 2026-12-29, verbatim:
 *  "Agent viewer ETA metric on active running agents should be change from a
 *  (~range) estimate, to an actual time prediction."):
 *   - RUNNING   -> the PREDICTED ARRIVAL CLOCK (now + the phase-fraction
 *     remaining, ledger p25 floor — the same 12-hour format completed rows
 *     use for their ACTUAL arrival), or '?' with no phase signal. The range
 *     form ('~Nm–Nm' / '~<2m') is retired.
 *   - QUEUED    -> the PREDICTED ARRIVAL CLOCK (queued-actual-time round,
 *     owner 2026-12-29: "We want this to be an actual time"): now + the
 *     stated slot-wait default (AGENT_ETA_QUEUE_WAIT_S) + the ledger-median
 *     run (p50), through the SAME formatArrivalClock. The band form
 *     ('~5m–33m+wait') is retired — no queue-start history exists in any
 *     source, so the wait is a documented default, not a measurement.
 *   - COMPLETED -> the ACTUAL ARRIVAL TIME (12-hour AM/PM local clock,
 *     '9:47 PM'); blank when no arrival timestamp exists (in-session
 *     stamp fallback only — no backfill for pre-session completions).
 *   - FAILED / TERMINATED -> the TERMINATION clock (the SAME 12-hour AM/PM
 *     format as arrival — on a dead row the wire's completed_at IS the
 *     termination stamp; the settle write stamps every terminal state);
 *     blank only when no stamp exists (owner ask 2026-12-27 ~03:38 ET).
 *  The percent column is untouched by the ETA round (completed rows still read
 *  100%); the dead-row pct freeze is the store's job (see agentTrackerStore). */
export function agentTrackerEtaText(input: AgentTrackerEtaInput): string {
  const { state, percent, elapsedSec, completedAtSec } = input

  if (ETA_QUEUED_STATES.has(state)) {
    // Queued-actual-time round (owner 2026-12-29 ~03:30 ET, report verbatim:
    // "The ETA still shows the old method of predicting time. We want this to
    // be an actual time. This seems to be for queued agents only."): the
    // PREDICTED ARRIVAL CLOCK — now + the stated slot-wait default + the
    // ledger-median run — through the SAME formatArrivalClock the
    // running/completed rows use. Anchored to the pane's ticker (nowSec):
    // one render pass, one "now". FLAT formula (decision point): elapsedSec
    // does not discount the wait {EM} queue age is not a slot-open signal.
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
    return formatArrivalClock((nowSec + AGENT_ETA_QUEUE_WAIT_S + AGENT_ETA_CALIB_P50_S) * 1000)
  }

  if (ETA_ACTIVE_STATES.has(state)) {
    return runningEtaText(percent, elapsedSec, input.nowSec ?? Math.floor(Date.now() / 1000))
  }

  if (state === 'completed') {
    // The arrival timestamp: the wire's completed_at or the in-session stamp
    // (the pane resolves either into completedAtSec). Blank when neither exists
    // — NO invented backfill for pre-session completions.
    if (completedAtSec == null) {
      return ''
    }

    return formatArrivalClock(completedAtSec * 1000)
  }

  // TERMINATION-TIME ROUND (owner ask 2026-12-27 ~03:38 ET: "the failed/
  // terminated agent doesnt have its termination time or percent sho[w]"):
  // dead rows are NOT blank — they paint the TERMINATION clock in the same
  // slot and the SAME 12-hour AM/PM format completed rows use for arrival.
  // Source: on a dead row the wire's completed_at IS the termination stamp —
  // record_delegation_completion stamps it for normal terminal writes, but
  // fire-settled rows (the queued→interrupted CAS flip in
  // coordinator-transition.py) historically did NOT (11 NULL rows, verified
  // 2026-12-28); the store's settled-stamp fallback (agentTrackerSettledStampSec:
  // completed_at → arrival → updated_at) covers them, and the source-fix round
  // (2026-12-29) stamps future fire-settles at the writer itself. Blank ONLY
  // when no stamp exists anywhere: no backfill, never an invented time.
  if (completedAtSec == null) {
    return ''
  }

  return formatArrivalClock(completedAtSec * 1000)
}

// Pass-3 follow-up (owner ~02:15 ET, spec §3): the former AGENT_METRICS_GAP_
// THRESHOLD (=12) is GONE. The owner's annotated screenshot marked the desired
// alignment point with a red vertical line — the END of the longest title —
// and asked for ALL rows' stats in ONE column at that point. That is now
// agentTrackerContentRowLayout (below): the title column is shrunk to the
// longest title among the rendered rows, so the longest-title row's stats sit
// immediately after its title and every shorter row aligns to the same column.
// A per-row dynamic-vs-fixed branch can no longer exist: the column is one
// value for the whole pane.

interface AgentTrackerCellSet {
  chip: boolean
  elapsed: boolean
  pct: boolean
  tokens: boolean
  dlv: boolean
}

// Ask #6 (owner, 2026-12-26): the pct cell joins the ladder. Drop order:
// pct first (the newest column), then the old ladder's tokens → chip → dlv →
// elapsed (verdict last standing).
const CELLS_FULL: AgentTrackerCellSet = { chip: true, elapsed: true, pct: true, tokens: true, dlv: true }
const CELLS_NO_PCT: AgentTrackerCellSet = { chip: true, elapsed: true, pct: false, tokens: true, dlv: true }
const CELLS_NO_TOKENS: AgentTrackerCellSet = { chip: true, elapsed: true, pct: false, tokens: false, dlv: true }
const CELLS_NO_CHIP: AgentTrackerCellSet = { chip: false, elapsed: true, pct: false, tokens: false, dlv: true }
const CELLS_NO_DLV: AgentTrackerCellSet = { chip: false, elapsed: true, pct: false, tokens: false, dlv: false }
const CELLS_VERDICT_ONLY: AgentTrackerCellSet = { chip: false, elapsed: false, pct: false, tokens: false, dlv: false }

/** Richest → poorest. Drop order = pct, then the old ladder's (tokens, chip,
 *  dlv, elapsed), verdict last standing. */
const TIER_CELLS: readonly AgentTrackerCellSet[] = [
  CELLS_FULL,
  CELLS_NO_PCT,
  CELLS_NO_TOKENS,
  CELLS_NO_CHIP,
  CELLS_NO_DLV,
  CELLS_VERDICT_ONLY
]

/** The cell-width ladder at EXPLICIT widths (owner round 2): the wholesale
 *  ladder reads the AGENT_*_FIELD constants; the content pass reads the
 *  layout's dynamic widths. Same shape — one ladder, two width sources. */
const cellWidthWith = (cells: AgentTrackerCellSet, widths: AgentTrackerFieldWidths): number =>
  (cells.chip ? CELL_SEP.length + widths.chip : 0) +
  (cells.elapsed ? CELL_SEP.length + widths.elapsed : 0) +
  (cells.tokens ? CELL_SEP.length + widths.tokens : 0) +
  (cells.pct ? CELL_SEP.length + widths.pct : 0) +
  (cells.dlv ? CELL_SEP.length + DLV_PREFIX.length + 1 : 0)

const cellWidth = (cells: AgentTrackerCellSet): number => cellWidthWith(cells, DEFAULT_FIELD_WIDTHS)

export interface AgentTrackerRowLayout {
  /** False = the pane is too narrow for ANY fixed layout: the row renders
   *  glyph + title only (wholesale — every row degrades identically). */
  fixed: boolean
  /** Fixed title column width: every row's title is padded/truncated to it. */
  titleWidth: number
  /** Which suffix cells this pane width renders (same for every row). */
  cells: AgentTrackerCellSet
  /** Per-column metric field widths (owner round 2, 2026-12-27). The
   *  wholesale layout carries the AGENT_*_FIELD constants; the content pass
   *  recomputes them from the shown rows' values (label-length floor). */
  widths: AgentTrackerFieldWidths
  /** Remaining span for the verdict cell (≥ MIN_VERDICT_W when fixed). */
  verdictWidth: number
}

/**
 * Compute the row layout for a pane width. WHOLESALE: the tier and every
 * field width derive from `cols` alone — never from a row's content — so all
 * rows in a pane share identical column positions.
 *
 * A tier qualifies when the pane can hold glyph + its cells + the minimum
 * title + the minimum verdict span; the title column then takes the slack up
 * to AGENT_TITLE_MAX (titles never exceed it) and the verdict keeps the rest.
 */
export function agentTrackerRowLayout(cols: number): AgentTrackerRowLayout {
  for (const cells of TIER_CELLS) {
    const cw = cellWidth(cells)
    if (cols >= GLYPH_GAP + cw + MIN_TITLE_W + MIN_VERDICT_W) {
      const titleWidth = Math.min(AGENT_TITLE_MAX, cols - GLYPH_GAP - cw - MIN_VERDICT_W)

      return {
        fixed: true,
        titleWidth,
        cells,
        widths: DEFAULT_FIELD_WIDTHS,
        verdictWidth: cols - GLYPH_GAP - titleWidth - cw
      }
    }
  }

  return { fixed: false, titleWidth: Math.max(MIN_TITLE_W, cols - GLYPH_GAP), cells: CELLS_VERDICT_ONLY, widths: DEFAULT_FIELD_WIDTHS, verdictWidth: 0 }
}

/**
 * Owner round 2 (2026-12-27): the per-column widths from the SHOWN rows'
 * formatted metric values — max(longest rendered value, header-label length).
 * The label floor keeps the unified-row labels fitting over their columns; a
 * bigger value stretches the column past its old constant ("should be dynamic
 * to stretch to the biggest row if needed" — and never truncates: the width
 * IS the content, so compactPreview is a no-op by construction). A stale row's
 * tokens cell paints the stale marker — it competes for the width like any
 * other value. PANE-BOUNDED: the caller passes the shown rows ONCE per pane,
 * so every row shares the same widths (the wholesale invariant).
 */
function dynamicFieldWidths(metrics: readonly AgentTrackerRowInput[]): AgentTrackerFieldWidths {
  let elapsed = 0
  let chip = 0
  let tokens = 0
  let pct = 0
  let eta = 0

  for (const m of metrics) {
    elapsed = Math.max(elapsed, stringWidth(m.elapsed))
    chip = Math.max(chip, stringWidth(m.chip))
    tokens = Math.max(tokens, stringWidth(m.stale ? STALE_MARKER : m.tokens))
    pct = Math.max(pct, stringWidth(m.pct))
    eta = Math.max(eta, stringWidth(m.eta ?? ''))
  }

  return {
    elapsed: Math.max(elapsed, METRIC_LABELS.elapsed.length),
    chip: Math.max(chip, METRIC_LABELS.chip.length),
    tokens: Math.max(tokens, METRIC_LABELS.tokens.length),
    pct: Math.max(pct, METRIC_LABELS.pct.length),
    eta: Math.max(eta, METRIC_LABELS.eta.length)
  }
}

/**
 * Pass-3 follow-up (owner ~02:15 ET, spec §3): the CONTENT-DRIVEN stats
 * column. The wholesale pane layout (agentTrackerRowLayout) fixes the tier and
 * every cell width from `cols`; THIS shrinks the title column to the owner's
 * alignment point — snug against the END of the LONGEST title among `titles`
 * (the condensed titles of the rows the pane is about to render):
 *
 *  - the longest-title row's stats sit immediately after its title (its title
 *    needs no padding — the column IS its end), and
 *  - every shorter row pads to that same column, so ALL rows' stats line up
 *    in ONE column (the middle dots ' · ' land at it — "thats where the dots
 *    would be").
 *
 * OWNER ROUND 2 (2026-12-27): `metrics` adds CONTENT-DRIVEN METRIC WIDTHS —
 * "shrink this column to remove deadspace. should be dynamic to stretch to the
 * biggest row if needed" + "same dynamic logic should apply to all metric
 * columns tbh." Each column's width = max(longest rendered value across the
 * SHOWN rows, its header-label length); the title slot is the shock absorber
 * (freed width lands there — capped at AGENT_TITLE_MAX — or in the verdict
 * span; a growing column takes it from the title). WITHOUT metrics the
 * wholesale constants stand and the layout is byte-identical to pass 3.
 *
 * The column is content-driven but PANE-BOUNDED: it is capped at the tier's
 * title capacity (a title wider than the pane still truncates — the cells
 * must fit), so this can only ever move the column LEFT (snugger), never off
 * the pane. A degraded pane (fixed:false) has no stats column at all and an
 * empty title list has nothing to align to — both return `base` untouched.
 * The slack the title column gives back lands in the verdict span (reserved-
 * but-unpainted since F3), so every row's total width stays cols-wide.
 */
export function agentTrackerContentRowLayout(
  base: AgentTrackerRowLayout,
  titles: readonly string[],
  metrics?: readonly AgentTrackerRowInput[]
): AgentTrackerRowLayout {
  if (!base.fixed || titles.length === 0) {
    return base
  }

  let longest = 0

  for (const title of titles) {
    const w = stringWidth(title)

    if (w > longest) {
      longest = w
    }
  }

  // Owner round 2: the per-column widths from the shown rows' values — or the
  // wholesale constants when the caller has no metrics (legacy path).
  const widths = metrics && metrics.length > 0 ? dynamicFieldWidths(metrics) : base.widths
  // The width delta the dynamic columns introduce WITHIN the settled tier —
  // the tier itself (which cells exist) never changes here.
  const dcw = cellWidthWith(base.cells, widths) - cellWidth(base.cells)

  // The title slot absorbs: it grows into freed width (capped at
  // AGENT_TITLE_MAX — titles never exceed it) and shrinks when a column
  // grows (floored at 0). The snug-longest-title rule is UNCHANGED.
  const capacity = Math.min(AGENT_TITLE_MAX, Math.max(0, base.titleWidth - dcw))
  const titleWidth = Math.min(longest, capacity)

  if (titleWidth === base.titleWidth && dcw === 0) {
    return base
  }

  return {
    ...base,
    titleWidth,
    widths,
    // Conservation: cols = GLYPH_GAP + titleWidth + cell widths + verdict.
    verdictWidth: base.verdictWidth + (base.titleWidth - titleWidth) - dcw
  }
}

/**
 * OWNER CLAMP (2026-12-29, tracker-metrics-clamp-spec.md): "Just make the
 * maximum distance it can slide left, be on the right edge of [the]
 * agent-number field." THE BUG: the snug-longest-title rule shrinks the title
 * column with short titles — the metric block (cells + unified labels) slides
 * LEFT with it — and once the header's left cluster overflows the slot
 * (stringWidth(headerLeft) > GLYPH_GAP + titleWidth),
 * agentTrackerUnifiedHeaderLabels degrades to '' and ALL metric titles
 * vanish at once (the owner's screenshot).
 *
 * The clamp lifts the title column back out until the block's left edge
 * (slotEnd = GLYPH_GAP + titleWidth) sits ON the header's right edge — the
 * owner's maximum leftward slide — so the labels render with zero pad instead
 * of disappearing. The pane applies it ONCE per render and paints the labels
 * AND every row against the returned layout, so the block and its titles
 * stay column-locked at ANY title length.
 *
 * Two ceilings keep the clamp honest (degrade-don't-break):
 *  - PANE FIT: the PAINTED row (glyph gap + title + the cells the row
 *    actually paints — dlv is reserved-but-unpainted since F3, eta rides the
 *    pct branch) must stay within cols; truncate-end would clip the tail.
 *  - STALE MARKER: on tiers WITHOUT a token cell the ' · stale?' marker
 *    rides the verdict span (layoutAgentTrackerRow) — the clamp never eats
 *    below its width, so a stale row's marker never overflows.
 * When a ceiling binds, the column stops as far out as is safe and the
 * existing degrade rule stays the fallback (header alone, never a
 * collision). The width comes out of the reserved-but-unpainted verdict
 * span (dead space since F3) — every row stays cols-wide (conservation).
 * Returns the SAME layout when the column already clears the field edge,
 * the header is empty, or the pane is degraded — no drift, no allocation.
 */
export function agentTrackerClampMetricSlide(
  layout: AgentTrackerRowLayout,
  headerLeft: string,
  cols: number
): AgentTrackerRowLayout {
  if (!layout.fixed) {
    return layout
  }
  // The owner's clamp point: the block's left edge must never land LEFT of
  // the header's right edge (the position field's end).
  const floor = stringWidth(headerLeft) - GLYPH_GAP

  if (layout.titleWidth >= floor) {
    return layout
  }

  // Ceiling 1 — pane fit: glyph gap + title + the painted suffix within cols.
  const cwDyn = cellWidthWith(layout.cells, layout.widths)
  const dlvW = layout.cells.dlv ? CELL_SEP.length + DLV_PREFIX.length + 1 : 0
  const etaW = layout.cells.pct ? CELL_SEP.length + layout.widths.eta : 0
  let ceiling = cols - GLYPH_GAP - (cwDyn - dlvW + etaW)

  // Ceiling 2 — the stale marker on token-less tiers: it rides the verdict
  // span and needs its own width (the pane-level layout cannot know which
  // row is stale — reserve for the worst case).
  if (!layout.cells.tokens) {
    ceiling = Math.min(ceiling, layout.titleWidth + layout.verdictWidth - stringWidth(STALE_TOK))
  }

  // Never below the current column (a pane too narrow to honor the clamp
  // pushes as far as safe; the degrade rule stays the fallback), never past
  // the owner's clamp point when the ceilings allow it.
  const titleWidth = Math.max(layout.titleWidth, Math.min(floor, ceiling))

  if (titleWidth === layout.titleWidth) {
    return layout
  }

  return {
    ...layout,
    titleWidth,
    // Conservation: the width the title column takes back comes out of the
    // reserved-but-unpainted verdict span — every row stays cols-wide.
    verdictWidth: layout.verdictWidth - (titleWidth - layout.titleWidth)
  }
}

export interface AgentTrackerRowInput {
  /** Condensed title (condenseAgentTitle output, ≤ AGENT_TITLE_MAX). */
  title: string
  /** 4-char delegation chip. */
  chip: string
  /** fmtDuration output for the row's elapsed time. */
  elapsed: string
  /** Item 2 (pass-3): the row's TOTAL TOKEN USAGE, pre-formatted (fmtTokens:
   *  '1.2k', '542') or '—' when no usage is recorded. Replaces the old
   *  status-text token (redundant with the left status glyphs); same cell,
   *  same width, same tier slot. Ask #3 (owner, 2026-12-26): the cell LEFT-
   *  aligns in the (now 7-wide) field — the value starts right after the
   *  separator instead of floating far right with a dead gap. */
  tokens: string
  /** Ask #6 (owner, 2026-12-26): the row's percent-complete estimate,
   *  pre-formatted ('60%', '100%') or '—' when there is no honest signal
   *  (no phase band, queued rows read '0%', settled rows read '100%'). */
  pct: string
  /** ETA round (owner follow-up 2026-12-26): the row's estimated-time-remaining
   *  COMPANION cell, pre-formatted by agentTrackerEtaText — the PREDICTED
   *  ARRIVAL clock on running rows (predicted-arrival round, owner 2026-12-29),
   *  a wide band on queued rows, the 12-hour arrival
   *  clock ('9:47 PM') on completed rows, and the TERMINATION clock in the
   *  SAME format on dead rows (termination-time round, owner 2026-12-27 —
   *  the wire's completed_at IS the termination stamp there), '' (blank) only
   *  when no stamp exists. The
   *  cell is ALWAYS painted at the pct tier (blank-padded when empty) so the
   *  ask #1 header/row separator parity holds. Optional: fixtures predate it. */
  eta?: string
  /** 1-char delivery token. F3 (2026-12-23): NO LONGER RENDERED — the trailing
   *  dlv cell was removed as redundant with the left status glyph. The pane
   *  still maps delivery_state onto this token and the tier calc still reserves
   *  the cell's width; the layout simply paints nothing. */
  dlv: string
  /** Verdict text, or null when the row has none. F3 (2026-12-23): NO LONGER
   *  RENDERED — the trailing verdict was removed as redundant with the left
   *  status glyph. The store still carries verdicts; the layout ignores this. */
  verdict: string | null
  /** Whether the row carries the stale-running marker. */
  stale: boolean
}

export interface AgentTrackerRowParts {
  /** Title padded/truncated to the layout's fixed width (the suffix column
   *  starts at the same place on every row). */
  title: string
  /** The fixed-layout suffix ('' when the pane is too narrow). */
  suffix: string
}

/** Fit a title into the fixed title column: REFINE on a word boundary when
 *  longer — never an ellipsis marker (owner promise, 2026-12-28) — pad with
 *  spaces when shorter; the column is NEVER variable-width. */
function fitTitle(title: string, width: number): string {
  const w = stringWidth(title)

  if (w > width) {
    if (width < 2) {
      return ''
    }

    const refined = refineDescription(title, width)

    return refined + ' '.repeat(Math.max(0, width - stringWidth(refined)))
  }

  return title + ' '.repeat(width - w)
}

/**
 * Lay out ONE row against a pane-level layout (agentTrackerRowLayout, or its
 * content-driven refinement agentTrackerContentRowLayout). Pure and total:
 * every field lands at its fixed cell and the stale marker rides the token
 * cell (fixed column) or the tail on reduced tiers. F3 (2026-12-23): the
 * trailing dlv cell and verdict are NO LONGER RENDERED (redundant with the left
 * status glyph) — their width is still reserved by the tier calc so column
 * positions never shift.
 *
 * Pass-3 follow-up (owner ~02:15 ET, spec §3): the title ALWAYS fits the
 * layout's title column — the column itself is content-driven (the END of the
 * longest title, via agentTrackerContentRowLayout), so every row's suffix
 * starts at the same column: snug against the longest title's end. The old
 * per-row AGENT_METRICS_GAP_THRESHOLD dynamic-vs-fixed branch is GONE.
 */
export function layoutAgentTrackerRow(row: AgentTrackerRowInput, layout: AgentTrackerRowLayout): AgentTrackerRowParts {
  const title = fitTitle(row.title, layout.titleWidth)

  if (!layout.fixed) {
    return { title, suffix: '' }
  }

  const cells = layout.cells
  const parts: string[] = []

  // pane3 (owner 2026-12-23): the time column LEADS the suffix — elapsed
  // first, then the id chip. Drop order (narrow panes) is unchanged.
  // Owner round 2 (2026-12-27): the fields are CONTENT-DRIVEN
  // (layout.widths) — the old compaction of over-long durations only fired
  // above the fixed 8; at content width the field IS the longest value, so
  // nothing truncates ("stretch to the biggest row if needed").
  if (cells.elapsed) {
    // RIGHT-aligned: '13s' and '92m 13s' end at the same column.
    const w = layout.widths.elapsed
    parts.push(CELL_SEP + compactPreview(row.elapsed, w).padStart(w))
  }
  if (cells.chip) {
    const w = layout.widths.chip
    parts.push(CELL_SEP + compactPreview(row.chip, w).padEnd(w))
  }
  // Item 2 (pass-3, TOKEN-USAGE COLUMN): the cell carries the row's TOTAL
  // TOKEN USAGE. Ask #3 (owner, 2026-12-26): LEFT-aligned — the value starts
  // right after the separator (' · 8.4k'), the old right-aligned 11-wide
  // field left a dead gap before the number. A stale row's marker keeps
  // priority here (the liveness signal outranks the usage figure); owner
  // round 2: the field fits the content (floor = the 'tokens' label).
  if (cells.tokens) {
    const w = layout.widths.tokens
    const tokenTok = row.stale ? STALE_MARKER : row.tokens
    parts.push(CELL_SEP + compactPreview(tokenTok, w).padEnd(w))
  }
  // Ask #6 (owner, 2026-12-26): the percent-complete cell — LEFT-aligned like
  // the token cell (the value starts right after the separator). Sits after
  // the token cell; the (reserved, unpainted) dlv span stays last, so every
  // column position remains a function of the pane. Owner round 2: the field
  // fits the content (floor = the pct-column label — 'Work' since the owner's
  // 2026-12-27 caps rename, 4 chars).
  if (cells.pct) {
    const wp = layout.widths.pct
    parts.push(CELL_SEP + compactPreview(row.pct, wp).padEnd(wp))
    // ETA round (owner follow-up 2026-12-26): the eta COMPANION cell rides the
    // reserved-but-unpainted dlv+verdict tail, so the ladder, thresholds and
    // every column position are UNCHANGED. ALWAYS painted (blank-padded when
    // the row has no eta) so the ask #1 header label and every row's
    // separators stay column-aligned. Dead rows read the TERMINATION clock
    // (termination-time round, owner 2026-12-27); a row with no stamp reads
    // '' — the cell is still reserved, it just paints spaces. Owner round 2: the
    // field fits the content (floor = the eta-column label — 'ETA' since the
    // owner's 2026-12-27 caps rename; the old 16 was dead space for every value
    // the ETA formats produce).
    const we = layout.widths.eta
    parts.push(CELL_SEP + compactPreview(row.eta ?? '', we).padEnd(we))
  }
  // F3 (owner-approved, 2026-12-23): the trailing dlv cell AND the verdict are
  // REMOVED — a deliberate deletion, not a redesign. Both trailing checks were
  // redundant with the left status glyph (a settled row carried '✓' on the left
  // AND 'dlv:✓' AND a '· ✓' verdict prefix) and were clipped/invisible at the
  // owner's screen widths. The left glyph, title, elapsed, chip and state cells
  // are untouched, and the tier ladder + column positions are unchanged, so
  // nothing else shifts — the dlv/verdict WIDTH is still reserved by the tier
  // calc, it just paints nothing. The `dlv`/`verdict` fields stay on the input
  // (the pane still maps delivery_state; the store still carries verdicts).
  //
  // The stale marker still rides the tail on reduced tiers (no token cell); with
  // the verdict gone it only needs its own width out of the (now unpainted)
  // verdict span.
  if (row.stale && !cells.tokens && layout.verdictWidth >= stringWidth(STALE_TOK)) {
    parts.push(STALE_TOK)
  }

  return { title, suffix: parts.join('') }
}

// ---------------------------------------------------------------------------
// Ask #1 (owner, 2026-12-26): "can we add a title to show what each metric is
// above the metric" — the column-title header row. The labels name each fixed
// cell: the title column ('Goal'), elapsed time, the origin chip — 'Sess',
// because the 4-char chip is an origin-SESSION/delegation id TAIL (the owner
// misread '298f' as a commit hash) — the token total ('Toks'), the Work
// percent estimate, and the ETA column. Owner round 2026-12-27 (~22:20 ET):
// every title starts with a caps letter; 'pct' → 'Work', 'eta' → 'ETA'. Built
// from the SAME layout object the rows use (one cell-width ladder), so a label
// sits over its column by construction; the tests prove it with
// separator-column parity. Degraded panes (fixed:false) have no columns to
// label → ''. The dlv cell is never painted (F3) and gets no label. The labels
// are hardcoded like every other string in the pane (the pane reads NO i18n
// catalog — AGENT_TRACKER_HEADER and the menu labels are hardcoded constants
// too; file convention wins).
// ---------------------------------------------------------------------------

/** The metric-label segment (Elapsed · Sess · Toks · Work · ETA) — the CELL
 *  portion of the column-title line. Shared by agentTrackerHeaderRow (standalone
 *  line) and agentTrackerUnifiedHeaderLabels (unified line) so BOTH keep the
 *  same column offsets BY CONSTRUCTION: one cell-width ladder, one layout
 *  object, labels painted at the same fields the data cells paint. */
function metricLabelSegment(layout: AgentTrackerRowLayout): string {
  const cells = layout.cells
  const widths = layout.widths
  const parts: string[] = []

  // NOTE (2026-12-27, owner round 2): a stray leading CELL_SEP ('shift all
  // metrics right one — breathing room') had been inserted here; it pushed
  // EVERY label 3 columns off its cell and broke the separator-parity
  // contract (the ask#1 test + the unified-row test went red). Removed: the
  // alignment pad in agentTrackerUnifiedHeaderLabels already provides the
  // gap between the header text and the first label — an extra separator
  // inside the SHARED segment can only misalign, never breathe.
  if (cells.elapsed) {
    // RIGHT-aligned like the elapsed data cell (padStart). Owner round 2:
    // the field is CONTENT-DRIVEN (layout.widths) — labels ride the same
    // widths the cells paint.
    parts.push(CELL_SEP + METRIC_LABELS.elapsed.padStart(widths.elapsed))
  }
  if (cells.chip) {
    parts.push(CELL_SEP + METRIC_LABELS.chip.padEnd(widths.chip))
  }
  if (cells.tokens) {
    parts.push(CELL_SEP + METRIC_LABELS.tokens.padEnd(widths.tokens))
  }
  if (cells.pct) {
    parts.push(CELL_SEP + METRIC_LABELS.pct.padEnd(widths.pct))
    // ETA round (owner follow-up 2026-12-26): the companion column's label, at
    // the SAME column the row's eta cell paints (one layout object, one
    // cell-width ladder) — the ask #1 separator-parity proof extends to eta.
    parts.push(CELL_SEP + METRIC_LABELS.eta.padEnd(widths.eta))
  }

  return parts.join('')
}

/** The column-title header line for a pane-level layout ('' on degraded panes
 *  — no fixed columns to label). */
export function agentTrackerHeaderRow(layout: AgentTrackerRowLayout): string {
  if (!layout.fixed) {
    return ''
  }

  // The glyph gap ('● ') the rows paint precedes the title column. Owner
  // round 2026-12-27: title-case pass — 'goal' → 'Goal' like every metric title.
  return ' '.repeat(GLYPH_GAP) + 'Goal'.padEnd(layout.titleWidth) + metricLabelSegment(layout)
}

// ---------------------------------------------------------------------------
// OWNER CORRECTION (2026-12-27): ONE unified title row — the pane header on
// the LEFT, the metric labels over their columns on the SAME line, and the
// 'goal' label YIELDS to the header text ('Header on the left (▾ agents ·
// 3 active · 2 old), metric labels aligned over their columns to the right
// on the SAME line — the goal label yields to the header text.'). This is
// the agentTrackerHeaderRow variant that skips the goal/title label: the
// remaining labels keep their column offsets BY CONSTRUCTION (the segment IS
// agentTrackerHeaderRow's cell portion — same layout object, same ladder).
//
// The header text takes the place of 'goal' in the title slot. Two degrade
// rules keep the line honest (the pane's degrade-don't-break philosophy):
//  - degraded pane (fixed:false) → '' (no fixed columns to label);
//  - the header is WIDER than the title slot (GLYPH_GAP + titleWidth) → '' —
//    on-column labels are geometrically impossible without the header eating
//    into the first metric column, so the caller renders the header alone.
//    Measured: the 29-char header overflows at cols=80 (slot ends ≤ col 21)
//    and for every short-title layout (the content-driven ladder moves the
//    slot left); from cols≈88 with full-length titles the labels sit exactly
//    over their columns.
// The trailing field pad (eta's padEnd) is trimmed: it carries no label and
// would only steal alignment room from the far-right badges. Trimming moves
// NO label — every separator stays at its column.
// ---------------------------------------------------------------------------

/** The unified title row's label part: alignment pad + the metric-label
 *  segment, to be placed AFTER the header's left cluster (header text +
 *  position indicator). '' when no labels can sit over their columns (see
 *  the degrade rules above) — the caller then renders the header alone. */
export function agentTrackerUnifiedHeaderLabels(layout: AgentTrackerRowLayout, headerLeft: string): string {
  if (!layout.fixed) {
    return ''
  }
  const segment = metricLabelSegment(layout).trimEnd()
  if (segment === '') {
    return ''
  }
  // The column where the rows' FIRST cell separator lands (' · ' before the
  // elapsed field): glyph gap + the title slot the header text must fit.
  const slotEnd = GLYPH_GAP + layout.titleWidth
  const headerWidth = stringWidth(headerLeft)
  if (headerWidth > slotEnd) {
    return ''
  }
  return ' '.repeat(slotEnd - headerWidth) + segment
}

// ---------------------------------------------------------------------------
// Ask #6 (owner, 2026-12-26): "is it possible to show a percent completed
// column … live estimated percentage". Chosen shape (owner GO): phase-based
// bands — honest, never fake-precise. The signal is the child's RECENT tool
// window (SubagentProgress.tools — the last 8 formatted tool calls the
// gateway relays, 'Label("preview")' on the attached path, the raw tool name
// on cross-session snapshots): reads/greps = grounding, writes = building,
// test runs = testing, browser/evidence tools = verifying, report writing =
// reporting. The row's estimate is the MAX band across the window (the phase
// the agent has reached).
//
// LIMITATIONS (documented per the honesty rule — never fake precision):
//  - The window holds the LAST 8 tool calls (pushUnique(8)) and collapses
//    consecutive duplicates — a phase that scrolled out of the window is
//    invisible; an agent mid-phase shows the band of what it last did.
//  - Cross-session children carry at most ONE tool (the snapshot's last_tool,
//    raw form) — their estimate is coarse or unknown.
//  - 'Terminal'/'execute_code' lines with no test/build pattern fall to the
//    grounding floor (10): the agent is executing something, the phase is not
//    identifiable — the floor, never a fabricated higher number.
//  - A write whose preview looks like report output ('.md', 'experience',
//    'report', 'readme', 'changelog') maps to reporting (95); a write to a
//    normal source path maps to building (35). Heuristic, by design.
// ---------------------------------------------------------------------------

export const AGENT_PHASE_GROUNDING = 10
export const AGENT_PHASE_BUILDING = 35
export const AGENT_PHASE_TESTING = 60
export const AGENT_PHASE_VERIFYING = 80
export const AGENT_PHASE_REPORTING = 95

/** Test-runner commands (the preview carries the command). Bare 'test' never
 *  matches — reading a '.test.ts' file is not a test run. */
const TEST_CMD_RE = /\b(?:vitest|jest|pytest|mocha|unittest)\b|\bnpm (?:run )?test\b/
/** Build/compile commands. */
const BUILD_CMD_RE = /\b(?:re)?build\b|\bcompile\b|\bbundle\b|\btsc\b|\bvite\b|npm (?:run )?build/
/** Write-family tool labels. */
const WRITE_FAMILY_RE = /\b(?:write|patch|edit|create|delete|apply)\b/
/** Read/search-family tool labels. */
const READ_FAMILY_RE = /\b(?:read|search|glob|grep|list|view|fetch|web|skill|note|memory|session|catalog|inspect)\b/
/** Browser/evidence tool labels. */
const VERIFY_FAMILY_RE = /\b(?:browser|vision|screenshot|computer|screen|image)\b/
/** Generic executors — the phase is not identifiable from the tool alone. */
const EXEC_FAMILY_RE = /\b(?:terminal|execute|shell|bash|command|process)\b/
/** Report-output context in a write's preview. */
const REPORT_CONTEXT_RE = /\.md\b|experience|report|readme|changelog/

/** Classify ONE tool line (the pushTool form 'Label("preview")' or the raw
 *  cross-session form 'read_file' — underscores normalize to spaces so the
 *  word-boundary families match both). Returns the phase band, or undefined
 *  when there is no honest signal (unknown tools, todo bookkeeping). */
function classifyToolLine(line: string): number | undefined {
  const open = line.indexOf('("')
  const label = (open >= 0 ? line.slice(0, open) : line).toLowerCase().replace(/_/g, ' ')
  const lower = line.toLowerCase()

  if (label.includes('todo')) {
    return undefined // task bookkeeping is not a phase signal
  }
  if (EXEC_FAMILY_RE.test(label)) {
    // A command-bearing tool: the phase is in the COMMAND (the preview).
    if (TEST_CMD_RE.test(lower)) {
      return AGENT_PHASE_TESTING
    }
    if (BUILD_CMD_RE.test(lower)) {
      return AGENT_PHASE_BUILDING
    }
    return AGENT_PHASE_GROUNDING // generic execution — the floor
  }
  if (WRITE_FAMILY_RE.test(label)) {
    return REPORT_CONTEXT_RE.test(lower) ? AGENT_PHASE_REPORTING : AGENT_PHASE_BUILDING
  }
  if (VERIFY_FAMILY_RE.test(label)) {
    return AGENT_PHASE_VERIFYING
  }
  if (READ_FAMILY_RE.test(label)) {
    return AGENT_PHASE_GROUNDING
  }

  return undefined // unknown tool — no honest signal
}

/** The row's percent-complete estimate: the MAX phase band across the tool
 *  window, or undefined when there is no signal (the pane renders '—'). */
export function agentTrackerPhasePercent(tools: readonly string[]): number | undefined {
  let best: number | undefined

  for (const line of tools) {
    const band = classifyToolLine(line)

    if (band !== undefined && (best === undefined || band > best)) {
      best = band
    }
  }

  return best
}

// WORK-METRIC RECALIBRATION ROUND (owner 2026-12-29, verbatim: "Agent viewer
// Work metric needs to be re-evaluated, because currently the work tends to
// spend most of its time in the 10% section while advancing through the other
// sections quickly."). The re-evaluation (transcript replay, 58 real runs,
// 2026-12-29 — the-internal-work-metric-recalibration-brief-2026-12-29.md):
// 71% of child tool calls phase-classify to the GROUNDING band (read families
// + the generic-exec floor), so 52% of pooled wall-time DISPLAYS 10% (per-run
// median 48%, p75 68%) while the upper bands are brief bursts (35: 13%, 60:
// 16%, 80: 18%, 95: 2%). The plateau is real agent behaviour, so the fix
// gives it a PROGRESSION SIGNAL instead of faking milestones:
//   - RATCHET: the highest band the row's child reached (store-recorded,
//     monotonic, keyed by child id) — a window that slid past a write/test
//     never rolls the Work cell back.
//   - RAMP: while the reached band is still the grounding floor (10), the
//     cell advances 10 -> 34 over the EXPLORATION BUDGET (360s — the p75 of
//     time-to-first-build-milestone, 367s, rounded; the same calibration
//     family as the ETA constants), capped just under the building milestone
//     so a ramped cell never outruns a real achievement. Time-based by
//     necessity: the wire carries only the LAST-8 tool window, no cumulative
//     counts (the pane stays a gateway client).
//   - Passthrough: 0 (queued / young-death floor), any real milestone (>= 35,
//     ratcheted), and DEAD rows (a frozen band is history, never a live
//     ramp). No signal at all stays the honest undefined ('—').
// The ETA column keeps reading the RAW band (row.percent) — the phase-
// fraction arithmetic is calibrated on band semantics, not the ramp.
export const AGENT_WORK_GROUND_BUDGET_S = 360
export const AGENT_WORK_GROUND_CEIL = 34

export function agentTrackerWorkPercent(input: {
  state: string
  band: number | undefined
  ratchet?: number
  elapsedSec?: number
}): number | undefined {
  const reached = Math.max(input.band ?? -1, input.ratchet ?? -1)

  if (reached < 0) {
    return undefined // no honest signal at all — the pane's '—'
  }
  if (reached === 0) {
    return 0 // queued / young-death floor passthrough
  }
  if (reached > AGENT_WORK_GROUND_CEIL) {
    return reached // a real milestone (or the ratchet above it)
  }
  // The grounding plateau (reached === 10 — the only band at or below the
  // ceiling): ramp on the exploration budget. Live rows only; a dead row's
  // frozen 10 is history, and a missing elapsed (fixtures, older gateways)
  // stays the flat 10.
  if (!ETA_ACTIVE_STATES.has(input.state) || input.elapsedSec == null) {
    return reached
  }

  const frac = Math.min(1, input.elapsedSec / AGENT_WORK_GROUND_BUDGET_S)

  return Math.round(10 + (AGENT_WORK_GROUND_CEIL - 10) * frac)
}

// ---------------------------------------------------------------------------
// Glyph COLOUR precedence (owner, 2026-12-26): "a killed agent should have a
// red triangle regardless of where it originates."
//
// The pane paints three signals onto the row glyph and they can conflict:
//   - stale (the liveness signal) → the muted dim,
//   - fromAttached (the origin cue, backlog item 1) → statusGood green,
//   - the row's STATE colour (the glyph table's own signal).
// The old inline precedence let the origin green repaint EVERY non-stale row —
// including killed ones — so an agent killed FROM the attached session showed
// a GREEN triangle while the same kill from another session showed red. The
// owner's rule: a settled/terminal state keeps its OWN colour; the origin green
// is a cue for LIVE rows only ("mine, still going", against the golden accent
// ●). Extracted here — pure, no pane mount — same pattern as the layout
// helpers above.
// ---------------------------------------------------------------------------

export type AgentGlyphColorKey = 'muted' | 'statusGood' | 'state'

/** Which theme signal paints the row's status glyph. `liveStates` is the
 *  store's AGENT_TRACKER_ROSTER_IN_FLIGHT set (passed in — no import cycle,
 *  no duplicated vocabulary). */
export function agentTrackerGlyphColorKey(
  state: string,
  opts: { stale: boolean; fromAttached: boolean; liveStates: ReadonlySet<string> }
): AgentGlyphColorKey {
  if (opts.stale) {
    return 'muted'
  }

  if (opts.fromAttached && opts.liveStates.has(state)) {
    return 'statusGood'
  }

  return 'state'
}
