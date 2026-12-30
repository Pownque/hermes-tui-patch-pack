// LOCAL PATCH (agent-tracker, 2026-12-23): the tracker pane itself — live
// cross-session delegation rows rendered ABOVE the footer, at whichever statusBar
// position the owner runs. Spec: the-internal-agent-tracker-spec.md.
//
// LOCAL PATCH (agent-viewer-fixes, 2026-12-23): the owner's 7-item refinement
// batch. Spec: the-internal-agent-viewer-fixes-spec.md.
// LOCAL PATCH (agent-tracker-expand-fix, 2026-12-23): the owner's field-test
// findings #1-#3 + owner addenda #1-#3. Spec:
// the-internal-agent-tracker-expand-fix-spec.md.
//   Addendum #1: the expanded stack shows at most AGENT_TRACKER_MAX_ROWS = 6
//      rows (was 12) — one named constant, every window derives from it.
//   Addendum #2 (row-granularity parity with the official agents page): the
//      pane renders ONE row model over TWO sources — the delegation feed and
//      the official roster (useAgentRoster, the same source the /agents overlay
//      reads). A fan-out delegation renders N INDIVIDUAL sub-agent rows (the
//      covered batch row is suppressed while its children report and returns
//      once they clear — mergeAgentTrackerRows, dropCoveredBatches parity);
//      running rows lead, so the active section tops the expanded stack; the
//      header counts follow the merged set (individual agents, official
//      convention).
//   Addendum #3 (collapsed-state gap): the black row between the collapsed
//      agents header and the footer's running field was StatusRulePane's stock
//      marginTop (a7cc903bf5). StatusRulePane now drops it whenever this pane
//      renders above it (agentTrackerPaneVisible — one predicate, two
//      components), and this pane carries the gap itself expanded-only, so the
//      collapsed header sits DIRECTLY above the running field and the expanded
//      layout is unchanged.
// LOCAL PATCH (agent-tracker-active-only, 2026-12-23): the ACTIVE-ONLY viewer
// mode (owner request). Click the header's 'N active' SEGMENT (hit-tested
// against the segment's rendered column span via the click event's localCol —
// no hermes-ink change needed) → the pane shows header + ACTIVE rows only (no
// old rows, no mixed six-tall stack; height = 1 + active count, capped by
// AGENT_TRACKER_MAX_ROWS like every mode); click ANYWHERE ELSE on the
// header/bar → exit active-only and show the FULL list; a second segment click
// returns to the previous collapsed/expanded mode; the collapse toggle keeps
// its meaning and clears the mode; the header COUNTS ('N active · M old')
// never change with the mode; the wheel range in the mode excludes old rows.
// The mode lives in the per-session view atom ($agentTrackerView.activeOnly) —
// it survives manual compaction (store: toggleAgentTrackerActiveOnly /
// exitAgentTrackerActiveOnly; spec 5).
//   1. Collapsible: interactive header (▾/▸) with counts; MOUSE CLICK toggles
//      (accordion.tsx Box onClick precedent — ambient widgets get no keys).
//      Auto-follow DEFAULT: collapse at zero active rows, expand when one
//      arrives; the first manual toggle is a session-level override (store:
//      $agentTrackerView.manualCollapsed), never persisted to disk.
//      Finding #1: the override is checked FIRST in the resolve, so a manual
//      EXPAND at 0 active opens the old-agent list and it STAYS open (idle
//      browsing); the >0→0 completion edge resets the override so auto-follow
//      re-arms for the next active→0.
//   2. Scrollable: mouse wheel scrolls the row list when expanded and content
//      exceeds the viewport; a position indicator (1-6/48) rides the header.
//      Wheel routing is hit-test based (agent-viewer-fixes item 1): SGR wheel
//      codes carry the pointer's col/row, the framework dispatches the notch
//      ONLY to the pane under the pointer (Box onWheel ← Ink.dispatchWheel),
//      and a consumed notch never reaches the global transcript handler — one
//      gesture, one surface. Finding #2 (boundary lock): on the SGR hit-test
//      channel the pane OWNS the wheel while the pointer is over it — boundary
//      notches are consumed (clamped), not released to the transcript; the
//      legacy coordinate-less channel keeps consume-on-move. New active rows
//      snap the viewport back to the top (store poller).
//   3. Sections: [queued] → [active] → [old]. Default view (offset 0) shows the
//      active section only; old agents (settled, with completion status) are
//      reached by scrolling down.
//   4. Live timer: elapsed reads the 1s ticker atom ($agentTrackerNow), NOT
//      Date.now() at render — running rows tick every second with zero extra RPC
//      load; settled rows keep their frozen final elapsed. (Fixes the unit bug
//      that made the old counter read a constant 0s.)
//   5. Queued on top: forward-compatible sectioning. The delegation runtime does
//      NOT represent queuing today (no queued DelegationState), so the section
//      renders only if a queued-ish state ever appears — never fabricated.
//   6. IDs → useful info: the 64-hex origin-session id is DROPPED; a muted 4-char
//      chip (last 4 of delegation_id) replaces it. The truncated goal stays the
//      leading element.
//   7. Finding #3 + addendum: rows render against a fixed-column layout
//      (agentTrackerRowLayout — fixed title column, chip/elapsed/state/dlv cells
//      at fixed positions, verdict in the remaining span; wholesale from cols),
//      titles keep their informative words (AGENT_TITLE_FLOOR), and the
//      expanded stack shows at most AGENT_TRACKER_MAX_ROWS = 6 rows.
//
// Mount: appLayout.tsx dual-mounts this pane directly above BOTH StatusRulePane
// slots, using the same visibility gate StatusRulePane uses (appLayout.tsx :667
// pattern), so the tracker shows exactly where the status rule shows. Empty rule:
// agentsPanel.tsx :90-92 pattern — the pane returns null when the store is empty,
// so a quiet system pays zero rows.
//
// The poller is a process singleton started from the mount effect
// (ensureAgentTrackerPolling); hooks run before every early return so the gates
// never skip a hook.
//
// One-word revert: AGENT_TRACKER_ENABLED in app/agentTrackerStore.ts.

import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Box, stringWidth, Text, useInput, type WheelEvent } from '@hermes/ink'
import { useStore } from '@nanostores/react'
import { Fragment, useEffect, useMemo, useRef } from 'react'

import { useAgentRoster, useCrossSessionRoster } from '../app/agentRoster.js'
import {
  $agentTracker,
  $agentTrackerMenu,
  $agentTrackerNow,
  $agentTrackerView,
  AGENT_ROW_MENU_OPTIONS,
  AGENT_TRACKER_ENABLED,
  AGENT_TRACKER_PROMPT_COLLAPSE,
  AGENT_TRACKER_ROSTER_IN_FLIGHT,
  agentTrackerChip,
  agentTrackerElapsedSeconds,
  agentTrackerMenuOption,
  agentTrackerPaneVisible,
  type AgentTrackerRow,
  agentTrackerRowIsFromAttachedSession,
  agentTrackerSectionOf,
  agentTrackerSections,
  agentTrackerSettledStampSec,
  agentTrackerViewport,
  armAgentTrackerMenuKill,
  closeAgentTrackerMenu,
  disarmAgentTrackerMenuKill,
  ensureAgentTrackerPolling,
  exitAgentTrackerActiveOnly,
  getAgentTrackerActiveCount,
  getInSessionArrivalStamp,
  isStaleAgentRow,
  mergeAgentTrackerRows,
  moveAgentTrackerMenu,
  openAgentTrackerMenu,
  resolveAgentTrackerCollapsed,
  scrollAgentTracker,
  selectAgentTrackerMenuOption,
  toggleAgentTrackerActiveOnly,
  toggleAgentTrackerCollapsed
} from '../app/agentTrackerStore.js'
import { $delegationState } from '../app/delegationStore.js'
import { useGateway } from '../app/gatewayContext.js'
import type { AgentTranscriptTarget } from '../app/interfaces.js'
import { $isBlocked, patchOverlayState } from '../app/overlayStore.js'
import { useTurnSelector } from '../app/turnStore.js'
import { $uiState } from '../app/uiStore.js'
import { agentTrackerClampMetricSlide, agentTrackerContentRowLayout, agentTrackerEtaText, agentTrackerGlyphColorKey, type AgentTrackerRowInput, agentTrackerRowLayout, agentTrackerUnifiedHeaderLabels, agentTrackerWorkPercent, condenseAgentTitle, layoutAgentTrackerRow } from '../lib/agentTrackerRow.js'
import { grayOf } from '../lib/color.js'
import { statusGlyph } from '../lib/subagentGlyph.js'
import { fmtDuration, fmtTokens, spawnBadgeModel } from '../lib/subagentTree.js'

export const AGENT_TRACKER_HEADER = '⚑ agents'

// Item 1 (agent-terminate-spec.md): the popup's option labels. The option IDS
// live in the store (AGENT_ROW_MENU_OPTIONS) so the keyboard/menu logic never
// depends on presentation; the owner approves the full set at review (spec
// §3.2 — the child proposes, the default set is Kill + Open/View).
// Pass-3 follow-up (owner ~02:15 ET, spec §1): the render ORDER is now
// ['view', 'kill'] — View LEFT, Kill rightmost (misclick protection).
const AGENT_ROW_MENU_LABELS = {
  kill: 'Kill agent',
  view: 'View transcript'
} as const

// Pass-3 follow-up (owner ~02:15 ET, spec §2 — two-press Kill): while the Kill
// option is ARMED (the first confirm pressed on it), its label flips to this
// 'Confirm' prompt; the second confirm fires the stop. The spec's quoted word
// is 'confirm' — capitalized to match the menu's title-case labels (one-word
// change if the owner prefers otherwise). View stays one-press.
const AGENT_ROW_MENU_ARMED_LABEL = 'Confirm'

/**
 * Spec 2 (active-only hit-test, owner request 2026-12-23): the column span
 * [start, end) of the header's 'N active' segment, measured with stringWidth —
 * the SAME width function the ink renderer uses for truncate-end layout — so
 * the span matches the laid-out header exactly at any terminal width, count or
 * glyph. The header Box's onClick hit-tests the event's localCol (Ink
 * recomputes it relative to EACH handler's Box from the nodeCache rects, so no
 * framework change is needed) against this span: inside → toggle active-only;
 * outside → the legacy header behavior. `glyph` must be the glyph the header
 * ACTUALLY renders ('▾' rows-shown, '▸' collapsed) — a different glyph would
 * drift the span by the glyph width. Exported for the contract tests (they
 * click at the span boundaries).
 */
export function agentTrackerActiveSegmentSpan(glyph: string, activeCount: number): {
  start: number
  end: number
} {
  const start = stringWidth(`${glyph} ${AGENT_TRACKER_HEADER} · `)

  return { start, end: start + stringWidth(`${activeCount} active`) }
}

// pane2 (spec directive 3): env-gated per-notch wheel diagnostics — the next
// field recording is self-explanatory. HERMES_TUI_AGENT_TRACKER_WHEEL_DEBUG=1
// logs to a temp-dir default; any other value is treated as a file path.
const WHEEL_DEBUG_PATH = (() => {
  const v = process.env.HERMES_TUI_AGENT_TRACKER_WHEEL_DEBUG
  if (!v) {
    return ''
  }
  return v === '1' ? join(tmpdir(), 'hermes-tui-wheel-debug.log') : v
})()

function wheelLog(channel: string, detail: Record<string, unknown>): void {
  if (!WHEEL_DEBUG_PATH) {
    return
  }
  try {
    appendFileSync(WHEEL_DEBUG_PATH, `${new Date().toISOString()} ${channel} ${JSON.stringify(detail)}\n`)
  } catch {
    // diagnostics never break the pane
  }
}

// Item 1 (pass-3): consume a keypress for the terminate popup. The runtime
// InputEvent extends the ink Event class (which carries stopImmediatePropagation);
// the repo's structural InputEvent shim in src/types/hermes-ink.d.ts omits it,
// so reach it the same structural way the wheel path does (:377 precedent).
// Optional chaining = zero risk if a future emitter drops the flag.
function consumeTrackerKey(event: unknown): void {
  const ev = event as { stopImmediatePropagation?: () => void }

  ev.stopImmediatePropagation?.()
}

/** Owner round 2 (2026-12-27): the row's metric strings, formatted from the
 *  row + the ticker atom. SINGLE SOURCE for the per-row metric values — the
 *  content-driven width pass (agentTrackerContentRowLayout's metrics) AND
 *  the row painter (layoutAgentTrackerRow) read the SAME strings, so the
 *  column widths are computed from exactly what gets painted (no drift
 *  between the width pass and the render pass). The formatters carry their
 *  round-by-round attribution below. */
const agentTrackerRowInputFor = (row: AgentTrackerRow, nowMs: number): AgentTrackerRowInput => {
  const stale = isStaleAgentRow(row, nowMs)
  // Item 4: elapsed reads the ticker atom (nowMs, ms epoch) — the old
  // code passed nowMs/1000 to a function that expects ms, clamping every
  // running row to a constant 0s. Settled rows freeze at completion.
  const elapsedSec = agentTrackerElapsedSeconds(row, nowMs)
  // Item 6 (pane3): the chip is the ORIGIN session short id tail — the
  // session the row came from; roster rows (no origin) fall back to the
  // delegation id tail.
  const chip = agentTrackerChip(row.origin_session, row.delegation_id)
  // Item 2 (pass-3, TOKEN-USAGE COLUMN): the cell that used to carry the
  // settled state text (redundant with the left status glyphs) now carries
  // the agent's TOTAL token usage — '—' when no usage is recorded (honest
  // unknown; the store stamps positive totals only).
  const tokens = row.tokens != null ? fmtTokens(row.tokens) : '—'
  // Ask #6 (owner, 2026-12-26): the percent-complete cell ('Work' since the
  // 2026-12-27 caps pass) — the stamped estimate, or the honest em-dash when
  // there is no signal. WORK-METRIC RECALIBRATION ROUND (owner 2026-12-29,
  // verbatim: "Agent viewer Work metric needs to be re-evaluated, because
  // currently the work tends to spend most of its time in the 10% section
  // while advancing through the other sections quickly."): the cell renders
  // agentTrackerWorkPercent — the raw band ratcheted (monotonic per child)
  // and the grounding plateau ramped over the exploration budget — while the
  // ETA cell below keeps reading the RAW band (row.percent): the phase-
  // fraction arithmetic is calibrated on band semantics, not the ramp.
  const workPct = agentTrackerWorkPercent({
    state: row.state,
    band: row.percent,
    ratchet: row.workRatchet,
    elapsedSec
  })
  const pct = workPct != null ? `${workPct}%` : '—'
  // ETA round (owner follow-up 2026-12-26): the eta COMPANION cell — a live
  // estimate on running rows, a PREDICTED ARRIVAL CLOCK on queued rows
  // (queued-actual-time round, owner 2026-12-29: "We want this to be an
  // actual time"), the 12-hour
  // arrival clock on completed rows. TERMINATION-TIME ROUND (owner ask
  // 2026-12-27 ~03:38 ET): dead rows paint the TERMINATION clock in the same
  // slot/format. FAILED-METRICS ROUND (owner directive 2026-12-29 ~04:20 ET:
  // "no metric fields … empty … the actual time that it failed at."): the
  // stamp resolution moved into the store (agentTrackerSettledStampSec) — a
  // fire-settled dead row (completed_at NULL; GROUNDED: ALL 11 'interrupted'
  // rows in state.db carry NULL — the queue-handoff CAS flip settles them,
  // NOT record_delegation_completion) now falls back to the wire's
  // updated_at, the SAME settle stamp the elapsed cell already freezes at
  // (dead-row timer fix), so the termination clock paints for every dead row
  // carrying ANY settle stamp. Blank remains the honest floor: no stamp
  // anywhere -> '' (never an invented time). Derived from
  // the row's own state + the phase stamp + build-time calibration constants;
  // NO new runtime data source (the pane stays a gateway client). The percent
  // column above is untouched.
  // INDIVIDUAL-ROWS ROUND (owner directive 2026-12-28): an EXPANDED fan-out row
  // reads the UNIT's in-session arrival stamp — recorded under the unit's
  // delegation id — through `unit_delegation_id`; every other row reads its own
  // id (unchanged behavior).
  const arrivalStampMs = getInSessionArrivalStamp(row.unit_delegation_id ?? row.delegation_id)
  const completedAtSec = agentTrackerSettledStampSec(row, arrivalStampMs)
  const eta = agentTrackerEtaText({
    state: row.state,
    percent: row.percent,
    elapsedSec,
    completedAtSec,
    // Predicted-arrival round (owner 2026-12-29): the running rows' clock
    // prediction anchors to the pane's ticker atom (nowMs), not a fresh
    // Date.now() — one render pass, one "now".
    nowSec: nowMs / 1000
  })
  // Delivery state as a 1-char token: the undelivered ones are the
  // left-behind signal the owner asked the tracker to surface. 'dropped'
  // maps to '✗' and anything unknown to '?' so the dlv cell is always
  // fixed-width (finding #3b). Roster rows carry delivery_state '' (no
  // delivery tracking) — the cell stays reserved but renders blank
  // (addendum #2; the layout owns the blank).
  const dlv =
    row.delivery_state === 'delivered'
      ? '✓'
      : row.delivery_state === 'pending'
        ? '…'
        : row.delivery_state === 'dropped'
          ? '✗'
          : row.delivery_state === ''
            ? ''
            : '?'

  return {
    title: condenseAgentTitle(row.goal),
    chip,
    elapsed: fmtDuration(elapsedSec),
    tokens,
    pct,
    eta,
    dlv,
    verdict: row.verdict ? String(row.verdict) : null,
    stale
  }
}

export function AgentTrackerPane({
  at,
  cols,
  nativeMode
}: {
  at: 'bottom' | 'top'
  cols: number
  nativeMode: boolean
}) {
  const ui = useStore($uiState)
  const tracker = useStore($agentTracker)
  const view = useStore($agentTrackerView)
  // Item 4: the live clock. Subscribing to the 1s ticker atom is what makes
  // running rows re-render every second — no RPC, no gateway traffic.
  const nowMs = useStore($agentTrackerNow)
  const { gw } = useGateway()
  // Item 1 (agent-terminate-spec, pass-3): the row-click TERMINATE popup.
  // Store atom (not component state): the dual mount shares ONE menu, the
  // store helpers stay unit-testable without a mount, and the reset hooks
  // (resetAgentTrackerView) close it deterministically.
  const menu = useStore($agentTrackerMenu)
  // Item 4 (pass-3): the spawn HUD badges (depth + concurrency) MOVED from the
  // appChrome footer into THIS title bar (owner decision ~18:38: both badges
  // move, nothing removed). One shared pure model (spawnBadgeModel) feeds the
  // header; the footer keeps the paused piece off the same model.
  const delegation = useStore($delegationState)
  const subagents = useTurnSelector(s => s.subagents)
  const badge = useMemo(() => spawnBadgeModel(subagents, delegation), [subagents, delegation])

  // The poller is a process singleton (ensureAgentTrackerPolling guards); the
  // dual mount starts exactly one. A non-canonical transport keeps it inert.
  useEffect(() => {
    ensureAgentTrackerPolling(gw)
  }, [gw])

  // --- derived render state (plain consts; every hook above has run) ---
  // Addendum #2 (row-granularity parity): the pane renders ONE row model over
  // TWO sources — the delegation feed (the store's poller) and the official
  // roster (useAgentRoster — the SAME source the /agents overlay and the stock
  // dock panel read). Roster children are individual rows; a fan-out batch
  // delegation is suppressed while its children report and returns once they
  // clear (mergeAgentTrackerRows). Running rows lead the merged list, and the
  // section partition puts every active row above every old one.
  // agent-tracker-individual-rows: useCrossSessionRoster adds the children of
  // EVERY OTHER live session (owner decision: parallel/fan-out sub-agents
  // ALWAYS render as individual rows, never bundled into one batch row, no
  // matter which session dispatched them). Each cross child's row carries its
  // dispatching session id as origin_session, so the origin chip shows the
  // session each child came from; covered-batch suppression and the subagent-id
  // dedupe both work cross-session. Empty/failed polls simply contribute
  // nothing — the delegation feed's batch row renders exactly as before.
  const roster = useAgentRoster()
  const cross = useCrossSessionRoster()
  // F1 (owner-approved, 2026-12-23): pass the ATTACHED session's own sid so the
  // attached roster rows carry it as their origin — the origin chip is then the
  // dispatching session's tail in this window exactly as it is in every other
  // window (previously attached rows fell back to the subagent-id tail).  `ui.sid`
  // is null only before the first snapshot; '' keeps the old chip fallback then.
  const merged = mergeAgentTrackerRows(tracker.rows, roster, cross, ui.sid ?? '')
  // The wheel handlers below read the store FRESH (a fast burst must never act
  // on a stale state) — the row set they clamp against rides a ref so they
  // clamp against the same total the pane rendered with, without a store write
  // per render. In ACTIVE-ONLY mode that set is the ACTIVE rows alone (spec 7:
  // the wheel range excludes old rows) — repointed to the rendered set per
  // render below.
  const scrollRowsRef = useRef(merged)
  const slotVisible = agentTrackerPaneVisible(ui.statusBar, at, nativeMode, tracker.rows.length)
  const { queued, active, old } = agentTrackerSections(merged)
  const activeCount = queued.length + active.length
  // ACTIVE-ONLY viewer mode (owner request, 2026-12-23): the 'N active' header
  // segment toggles it; the pane then shows header + ACTIVE rows only — no old
  // rows, no mixed six-tall stack (height = 1 + active count, capped by
  // AGENT_TRACKER_MAX_ROWS like every mode). The mode is a VIEW OVERLAY: the
  // collapse flag (manualCollapsed) is untouched, so toggling the segment off
  // returns to the previous mode; the per-session atom survives manual
  // compaction (the poller's view writes are spreads).
  const activeOnly = view.activeOnly === true
  const collapsed = resolveAgentTrackerCollapsed(view, activeCount)
  // What the owner SEES: active-only renders rows regardless of the collapse
  // flag; every other mode renders rows exactly when expanded. The glyph, the
  // row list and the gap all follow THIS, not `collapsed`.
  const showingRows = activeOnly || !collapsed
  const ordered = activeOnly ? [...queued, ...active] : [...queued, ...active, ...old]
  const vp = agentTrackerViewport(ordered.length, activeCount, view.scrollOffset)
  const shown = ordered.slice(vp.offset, vp.offset + vp.count)
  const scrollable = vp.maxOffset > 0
  // The wheel handlers clamp against the set the pane just rendered.
  scrollRowsRef.current = ordered
  // agent-tracker-expand-fix finding #3b: the fixed-column row layout, computed
  // WHOLESALE from the pane width ONCE per render (never per row, never from a
  // row's content) — every row in the pane shares identical column positions.
  // Pass-3 follow-up (owner ~02:15 ET, spec §3): the stats column is then
  // CONTENT-DRIVEN — ALL rows' stats (elapsed · chip · tokens) line up in ONE
  // column positioned snug against the END of the LONGEST title among the
  // SHOWN rows (the owner's red line). The longest-title row's stats sit
  // immediately after its title; shorter rows align to that same column. This
  // REPLACES the AGENT_METRICS_GAP_THRESHOLD per-row dynamic-vs-fixed logic.
  // Owner round 2 (2026-12-27): the same call also hands over the shown rows'
  // FORMATTED metric strings — per-column widths are content-driven per pane
  // ("shrink this column to remove deadspace. should be dynamic to stretch to
  // the biggest row if needed" + "same dynamic logic should apply to all
  // metric columns tbh"). rowInputs is the SINGLE SOURCE: the widths are
  // computed from exactly what the rows paint. The tier ladder is UNCHANGED —
  // the content pass only adjusts widths WITHIN the settled tier.
  const rowInputs = shown.map(r => agentTrackerRowInputFor(r, nowMs))
  const rowLayout = agentTrackerContentRowLayout(agentTrackerRowLayout(cols), rowInputs.map(r => r.title), rowInputs)

  // Item 1 (pass-3): the popup FOLLOWS ITS ROW — when the anchored row leaves
  // the rendered window (scroll, section change, collapse), the menu closes
  // instead of lingering invisible while still consuming keys.
  const menuRowVisible = menu !== null && shown.some(r => r.delegation_id === menu.rowId)

  useEffect(() => {
    if (menu !== null && !menuRowVisible) {
      closeAgentTrackerMenu()
    }
  }, [menu, menuRowVisible])

  // Item 2 + agent-viewer-fixes item 1: shared wheel GATES for BOTH wheel
  // channels — the hit-test-routed onWheel below and the legacy
  // coordinate-less useInput broadcast. Returns true when the pane may act on
  // a wheel notch at all (enabled, slot visible, no blocking overlay, rows
  // exist, pane expanded). Reads the store fresh (not the render snapshot) so
  // a fast wheel burst never acts on a stale state.
  const trackerWantsWheel = (): boolean => {
    if (!AGENT_TRACKER_ENABLED) {
      return false
    }
    const s = $uiState.get()
    if (s.statusBar === 'off' || !(nativeMode ? at === 'top' : s.statusBar === at)) {
      return false
    }
    // A blocking overlay (agents overlay, pager, prompts…) owns the wheel while
    // it is open — the overlay's own useInput handlers must keep scrolling.
    if ($isBlocked.get()) {
      return false
    }
    const rows = $agentTracker.get().rows
    if (rows.length === 0) {
      return false
    }
    const v = $agentTrackerView.get()

    // ACTIVE-ONLY mode renders rows regardless of the collapse flag — the pane
    // owns the wheel while in that mode (spec 7: the wheel scrolls the active
    // rows). Every other mode keeps the legacy rule: the pane acts only when
    // expanded.
    return v.activeOnly === true || !resolveAgentTrackerCollapsed(v, getAgentTrackerActiveCount(rows))
  }

  // Legacy channel helper (agent-tracker-expand-fix finding #2): consume only
  // when the scroll offset ACTUALLY moved — at either boundary the notch falls
  // through to the transcript. The coordinate-less channel has no pointer
  // position, so it cannot know the pointer is over the pane; its
  // consume-on-move behavior is unchanged by design.
  const tryScrollTracker = (delta: number): boolean => {
    if (!trackerWantsWheel()) {
      return false
    }
    const before = $agentTrackerView.get().scrollOffset
    scrollAgentTracker(scrollRowsRef.current, delta)

    return $agentTrackerView.get().scrollOffset !== before
  }

  // Item 1 (agent-terminate-spec §3.3): the KILL wiring — the gateway stop
  // path. `subagent.interrupt` is the TUI-reachable stop RPC: the SAME registry
  // stop the tool-side delegate_task(action='stop') reaches (registry.py
  // _CONTROL_ACTIONS stop → interrupt_subagent), already proven by the /agents
  // overlay's kill. Roster rows interrupt their own child (origin_session is
  // the dispatching session — F1 stamped it). DELEGATION-feed rows interrupt
  // every live child of the batch (attached roster + cross snapshots, deduped):
  // there is no delegation-level stop RPC (delegation.list/pause/status only),
  // and stopping the batch MEANS stopping its children. A settled batch with no
  // live children is an honest no-op — there is nothing left to stop, and the
  // runtime already emitted its final state (the row would be in `old`).
  const killAgentRow = async (row: AgentTrackerRow): Promise<void> => {
    const targets: Array<{ session_id: string; subagent_id: string }> = []
    const seenTargets = new Set<string>()
    const addTarget = (sessionId: string, subagentId: string): void => {
      if (seenTargets.has(subagentId)) {
        return
      }
      seenTargets.add(subagentId)
      targets.push({ session_id: sessionId, subagent_id: subagentId })
    }

    if (row.kind === 'subagent') {
      addTarget(row.origin_session || ui.sid || '', row.delegation_id)
    } else {
      for (const s of roster) {
        if (s.delegationId === row.delegation_id) {
          addTarget(ui.sid ?? '', s.id)
        }
      }
      for (const c of cross) {
        if (c.progress.delegationId === row.delegation_id) {
          addTarget(c.sid, c.progress.id)
        }
      }
    }

    for (const target of targets) {
      try {
        await gw.request('subagent.interrupt', { session_id: target.session_id, subagent_id: target.subagent_id })
      } catch {
        // Transport error: the row updates via the roster/poller if the stop
        // landed; the menu is already closed and there is nothing else to do.
      }
    }
  }

  // Ask #5 (owner, 2026-12-26): the row → subagent-id resolver for the 'view'
  // deep link. P1 (view-transcript-jump) demotes it to the FALLBACK: rows
  // that resolve no transcript target (resolveAgentTranscriptTarget, below)
  // still deep-link /agents; the field itself stays for /agents-
  // internal navigation (decision D1). P2 shrank the fallback to the one
  // honest remainder (an active/queued batch whose children have not
  // reported yet) — cross-session rows and settled/dead batches resolve in
  // the DEDICATED overlay now. The /agents overlay shows the
  // ATTACHED session's roster: a
  // roster row targets its own child (a CROSS-session child is not in this
  // window's roster → null, the honest fallback); a delegation row targets its
  // first roster child — settled children included (the overlay can show their
  // final transcript). Null = the overlay opens on its list, never on a wrong
  // target. Mirrors killAgentRow's target resolution (same roster, same
  // delegation-id match) so 'view' and 'kill' always mean the same agent.
  const resolveAgentTrackerViewTarget = (row: AgentTrackerRow): string | null => {
    if (row.kind === 'subagent') {
      if (row.origin_session && ui.sid && row.origin_session !== ui.sid) {
        return null
      }
      return row.delegation_id
    }
    for (const s of roster) {
      if (s.delegationId === row.delegation_id) {
        return s.id
      }
    }
    return null
  }

  // P1 (view-transcript-jump, owner 2026-12-27 02:49:55 "view transcript in
  // agent viewer still doesnt show the human readable agent log. it just
  // goes to the /agents page." + option-B 02:52:45 "I want to click the
  // button in my viewer and then for it to jump directly to the transcript."):
  // the row → DEDICATED-overlay target resolver. P2 widens the happy path to
  // EVERY row the tracker renders — cross-session children and settled/dead
  // batches included; the P1 fallback shrinks to the one honest remainder (an
  // active/queued batch whose children have not reported yet):
  // - Roster row: the child's writer lives on its ORIGIN session — F1
  //   stamped attached rows with the attached sid and cross rows with the
  //   dispatching session's sid (mergeAgentTrackerRows), so the tail targets
  //   THAT session ('' falls back to the attached one). The gateway's
  //   subagent.tail authority is the SAME check the cross-session roster
  //   poll already passes (subagent.list on the dispatching sid), so a live
  //   cross child tails for real; any refusal lands in the tail's honest
  //   unavailable / refresh-failed states — never the /agents detour.
  // - Delegation row: the SAME match killAgentRow uses (attached roster
  //   first, then cross snapshots — 'view' and 'kill' always mean the same
  //   agent), settled children included (the tail serves the final log while
  //   the record lingers; once the registry forgets it, the tail's
  //   available:false IS the honest state).
  // - Settled/dead batch with NO child anywhere: nothing left to name — the
  //   overlay opens on the honest unavailable state (unavailable: true)
  //   instead of the /agents detour. It can NEVER fabricate: the overlay
  //   renders the message without mounting the tail at all.
  // - Active/queued batch with no child yet: the children may still report —
  //   null keeps the ask #5 /agents fallback.
  const resolveAgentTranscriptTarget = (row: AgentTrackerRow): AgentTranscriptTarget | null => {
    if (row.kind === 'subagent') {
      const sid = row.origin_session || ui.sid || ''
      if (!sid) {
        return null
      }
      return { goal: row.goal, sid, subagentId: row.delegation_id }
    }
    for (const s of roster) {
      if (s.delegationId === row.delegation_id) {
        const sid = ui.sid ?? ''
        if (!sid) {
          return null
        }
        return { goal: row.goal, sid, subagentId: s.id }
      }
    }
    for (const c of cross) {
      if (c.progress.delegationId === row.delegation_id) {
        return { goal: row.goal, sid: c.sid, subagentId: c.progress.id }
      }
    }
    if (agentTrackerSectionOf(row) === 'old') {
      return { goal: row.goal, sid: ui.sid ?? '', subagentId: row.delegation_id, unavailable: true }
    }
    return null
  }

  // Item 1 + pass-3 follow-up (owner ~02:15 ET, spec §2): confirm on the
  // popup. Backlog item 3(b): the confirm channel is now the CLICK (the option
  // Boxes route through here — the keyboard Enter path is gone, Enter belongs
  // to the prompt + STT pipeline); the arm/fire semantics are unchanged.
  // 'view' is ONE-PRESS (non-destructive): CLOSE FIRST — confirming is
  // fire-and-forget (the row updates when the runtime emits the stop, spec
  // §3.3) and 'view' must not leave a modal open underneath the overlay.
  // 'kill' is TWO-PRESS: the FIRST confirm ARMS it (the label flips to
  // 'Confirm', the menu stays open, nothing fires — misclick protection), the
  // SECOND confirm FIRES the stop and closes. Esc disarms an armed menu (a
  // second Esc closes); navigation disarms (store); the arm times out (store).
  const confirmAgentTrackerMenu = (): void => {
    const current = $agentTrackerMenu.get()

    if (current === null) {
      return
    }
    const option = agentTrackerMenuOption(current)
    if (option === 'kill' && !current.armed) {
      armAgentTrackerMenuKill()
      return
    }
    const row = merged.find(r => r.delegation_id === current.rowId)

    closeAgentTrackerMenu()
    if (row === undefined) {
      return
    }
    if (option === 'kill') {
      void killAgentRow(row)
    } else {
      // 'view' — P1 (view-transcript-jump, owner 2026-12-27): JUMP STRAIGHT
      // to the row's child live transcript in the DEDICATED overlay (the
      // owner's 02:49:55 complaint was exactly the /agents detour; option-B
      // 02:52:45: "I want to click the button in my viewer and then for it
      // to jump directly to the transcript."). P2: cross-session rows and
      // settled/dead batches resolve HERE too (the honest unavailable state
      // for the latter — never fabricated content); the ask #5 deep link
      // stays the FALLBACK only for active/queued batches whose children
      // have not reported yet, and for /agents-internal navigation
      // (decision D1).
      const target = resolveAgentTranscriptTarget(row)
      if (target !== null) {
        patchOverlayState({ agentTranscript: target })
      } else {
        patchOverlayState({
          agents: true,
          agentsInitialHistoryIndex: 0,
          agentsTailTarget: resolveAgentTrackerViewTarget(row)
        })
      }
    }
  }

  // Item 1 (scroll surface-priority): SGR wheel notches carry the pointer's
  // col/row; the framework hit-tests them against the rendered tree and
  // dispatches a WheelEvent up the ancestor chain (Ink.dispatchWheel), so
  // ONLY the pane under the pointer scrolls. Consuming the notch
  // (stopImmediatePropagation) makes App skip the coordinate-less broadcast
  // entirely — the global transcript handler can no longer double-scroll.
  //
  // LOCAL PATCH (agent-tracker-expand-fix, finding #2 — WHEEL BOUNDARY LOCK):
  // when the pointer hit-tests INTO the expanded pane, the pane OWNS the
  // wheel: the notch is consumed even at the list boundaries. The store's
  // viewport clamp makes a boundary notch a no-op (offset unchanged) instead
  // of a fall-through, so scrolling past the top/bottom LOCKS the list at
  // that end instead of releasing the wheel to the transcript (the owner's
  // field-test request: "lock the list"). Trade-off: with the lock, a wheel
  // over the pane never scrolls the transcript — move the pointer off the
  // pane to scroll the transcript (standard scroll containment).
  const handleWheel = (event: WheelEvent): void => {
    const gate = trackerWantsWheel()
    const before = $agentTrackerView.get().scrollOffset
    if (!gate) {
      const s = $uiState.get()
      wheelLog('onWheel-gate', {
        enabled: AGENT_TRACKER_ENABLED,
        statusBar: s.statusBar,
        at,
        nativeMode,
        blocked: $isBlocked.get(),
        rows: $agentTracker.get().rows.length
      })
      return
    }
    scrollAgentTracker(scrollRowsRef.current, event.delta > 0 ? 1 : -1)
    wheelLog('onWheel', {
      gate,
      delta: event.delta,
      before,
      after: $agentTrackerView.get().scrollOffset,
      consumed: true,
      total: scrollRowsRef.current.length,
      active: getAgentTrackerActiveCount(scrollRowsRef.current)
    })
    event.stopImmediatePropagation()
  }

  // Legacy channel — coordinate-less wheel only (an encoding that carries no
  // pointer position). The pane is a DESCENDANT of the app's global input
  // handler (useMainApp), so React registers this listener FIRST — child
  // effects commit before parent effects. When the SGR coordinates ARE
  // present the hit-test path above already decided the outcome: consumed
  // notches are not broadcast at all, and broadcast ones mean the pointer is
  // NOT over this pane — so this channel serves coordinate-less events only
  // and can never double-scroll.
  useInput((ch, key, event) => {
    // Backlog item 3(b) (owner ~03:07 ET field test, agent-viewer-backlog.md
    // §3): the popup is NO LONGER key-modal. The bottom prompt input is
    // focused whenever the popup is open, so typing/arrows/Enter belong to the
    // prompt + STT pipeline — while the menu is open the pane consumes NOTHING
    // beyond Esc. The send seam (useSubmission.submit) closes the popup when
    // a message leaves the prompt field. Esc remains the popup's own key
    // (disarm an armed Kill, else close — spec §3.4 parity). A blocking overlay
    // takes precedence: close the menu and yield to the overlay's handlers.
    // The legacy pass-3 modal capture (↑/↓ + k/j navigate, Enter confirm)
    // survives behind AGENT_TRACKER_PROMPT_COLLAPSE as the one-word revert.
    const openMenu = $agentTrackerMenu.get()

    if (openMenu !== null) {
      if ($isBlocked.get()) {
        closeAgentTrackerMenu()
        return
      }
      if (key.escape) {
        // Pass-3 follow-up (spec §2): while the Kill option is ARMED, Esc
        // DISARMS it (the label reverts to 'Kill agent', the menu stays open);
        // unarmed, Esc closes the menu as before (spec §3.4 parity).
        if (openMenu.armed) {
          disarmAgentTrackerMenuKill()
        } else {
          closeAgentTrackerMenu()
        }
        consumeTrackerKey(event)
        return
      }
      if (AGENT_TRACKER_PROMPT_COLLAPSE) {
        // Item 3(b): every other key — typing, arrows, k/j, Enter — falls
        // through to the prompt + STT pipeline untouched (the prompt's
        // TextInput listener sits downstream of this one in tree order).
        return
      }
      // LEGACY (revert lever OFF): the pass-3 modal capture.
      const plain = !key.ctrl && !key.meta && !key.shift
      if (plain && (key.upArrow || ch === 'k')) {
        moveAgentTrackerMenu(-1)
        consumeTrackerKey(event)
        return
      }
      if (plain && (key.downArrow || ch === 'j')) {
        moveAgentTrackerMenu(1)
        consumeTrackerKey(event)
        return
      }
      if (key.return) {
        confirmAgentTrackerMenu()
        consumeTrackerKey(event)
        return
      }
      return
    }
    // Item 1 (keyboard parity — the menu must be REACHABLE by keys): F9 opens
    // the popup on the topmost shown row (the keyboard path to the row click;
    // F9 is verified unbound anywhere in the TUI and parses as keypress name
    // 'f9'). The gate is the wheel gate verbatim — the pane may only take keys
    // for the popup when it is actually showing rows.
    if (event.keypress.name === 'f9' && !key.ctrl && !key.meta && !key.shift) {
      if (!trackerWantsWheel()) {
        return
      }
      const topRow = shown[0]

      if (topRow === undefined) {
        return
      }
      openAgentTrackerMenu(topRow.delegation_id)
      consumeTrackerKey(event)
      return
    }
    if (!key.wheelUp && !key.wheelDown) {
      return
    }
    // LOCAL PATCH (agent-viewer-fixes, item 1): coordinate-gate — notches
    // WITH a pointer position belong to the hit-test path (handleWheel);
    // acting on them here too would double-scroll (the original bug).
    if (event.keypress.col !== undefined || event.keypress.row !== undefined) {
      return
    }
    const before = $agentTrackerView.get().scrollOffset
    const moved = tryScrollTracker(key.wheelDown ? 1 : -1)
    wheelLog('useInput', {
      before,
      after: $agentTrackerView.get().scrollOffset,
      moved,
      dir: key.wheelDown ? 1 : -1
    })
    if (moved) {
      // The runtime InputEvent extends the ink Event class (which carries
      // stopImmediatePropagation); the repo's structural InputEvent shim in
      // src/types/hermes-ink.d.ts omits it, so reach it the same structural way
      // activeSessionSwitcher.tsx :567 does. Optional chaining = zero risk if a
      // future emitter drops the flag.
      const ev = event as unknown as { stopImmediatePropagation?: () => void }
      ev.stopImmediatePropagation?.()
    }
  })

  // Feature gate, then the StatusRulePane visibility gate (appLayout.tsx :667
  // pattern) so the tracker rides above the footer exactly where the footer rule
  // renders, then the empty rule (agentsPanel.tsx :90-92).
  if (!AGENT_TRACKER_ENABLED) {
    return null
  }
  if (!slotVisible) {
    return null
  }
  if (tracker.rows.length === 0) {
    return null
  }

  const t = ui.theme
  // Scroll-position indicator (item 2): only while rows are SHOWN and the
  // CURRENT mode's row set is scrollable. The denominator is the set the
  // viewport actually clamps against — the merged roster+delegation set in the
  // normal modes, the ACTIVE rows alone in active-only (spec 7) — so it never
  // lies about where the scroll ends. The COUNTS ('N active · M old') come
  // from the full merged set in EVERY mode (spec 6): active-only hides old
  // rows, it never un-counts them — with ≤ MAX_ROWS rows the header is
  // byte-identical across modes (the indicator is the only mode-sensitive
  // part, and it must reflect the set being scrolled).
  const position =
    showingRows && scrollable ? ` · ${vp.offset + 1}-${vp.offset + vp.count}/${ordered.length}` : ''
  // The glyph follows what the owner SEES (active-only shows rows like an
  // expansion), and the 'N active' segment span is measured from the SAME
  // glyph + count the header renders — the click hit-test below uses
  // stringWidth, the renderer's own width function, so the span matches the
  // laid-out text exactly.
  const headerGlyph = showingRows ? '▾' : '▸'
  // agent-old-cap (display-only): capped rows are hidden from the 'old' section
  // WITHOUT any count in the header (owner decision 2026-12-23 ~23:30 ET: "I don't
  // want hidden agents to have a number in the title at all ... no need for me to
  // know how many are hidden"). The count still exists store-side (hiddenOld from
  // agentTrackerSections) for tests/debug; the header stays byte-identical to the
  // uncapped build. The active-segment hit-test span measures only the glyph +
  // 'N active' prefix, so nothing here can shift the click targets.
  //
  // Item 4 (pass-3) + OWNER (~23:45 ET, token-new-metric round): the spawn HUD
  // badges MOVED here from the appChrome footer (owner decision ~18:38: "both
  // badges move, nothing removed"), then from immediately-after-'· M old' to
  // the FAR RIGHT of the header line ("i would prefer if these symbols appeared
  // to the right of the agent count" → right-aligned, away from the count
  // text). The ⚡ active>0 render condition and the warn/atCap escalation live
  // in spawnBadgeModel (the SAME model the footer's paused piece reads). The
  // 'N active' segment span measures ONLY the glyph + count prefix — the
  // alignment pad moves only what follows it, so the click hit-test and the
  // ▾/▸ toggle cannot shift. NARROW-WIDTH degradation: when the line cannot
  // fit left cluster + badges + a gap space, the badges drop back to
  // adjacent-after-count (the pre-far-right layout) — never a negative pad,
  // never a silently dropped cluster.
  const headerBase = `${headerGlyph} ${AGENT_TRACKER_HEADER} · ${activeCount} active · ${old.length} old`
  const badgePieces: string[] = []

  if (badge.atCap) {
    badgePieces.push('⚠')
  }
  if (badge.depthLabel !== null) {
    badgePieces.push(badge.depthLabel)
  }
  if (badge.concLabel !== null) {
    badgePieces.push(badge.concLabel)
  }
  const badgeText = badgePieces.join(' ')
  const badgeColor = badge.tone === 'error' ? t.color.error : badge.tone === 'warn' ? t.color.warn : t.color.muted
  const activeSegment = agentTrackerActiveSegmentSpan(headerGlyph, activeCount)
  // Far-right badge alignment (owner ~23:45 ET, token-new-metric round): the
  // left cluster is the glyph + title + counts + scroll-position; the badge
  // cluster right-aligns against the pane width. stringWidth is the renderer's
  // own width function (the same one the hit-test span uses), so the pad lands
  // the badges' last column at the line's right edge. The pad is the
  // 'elsewhere' click path — it belongs to no measured segment.
  const headerLeft = `${headerBase}${position}`
  // OWNER CLAMP (2026-12-29, tracker-metrics-clamp-spec.md): "Just make the
  // maximum distance it can slide left, be on the right edge of [the]
  // agent-number field." The snug-longest-title rule lets the metric block
  // slide LEFT with short titles — once the header overflows the slot
  // (agentTrackerUnifiedHeaderLabels' degrade rule), ALL metric titles
  // vanish at once (the owner's bug screenshot). The clamp lifts the title
  // column back out to the header's right edge — the block's maximum
  // leftward slide — pane-fit and stale-marker ceilings permitting; the
  // labels AND every row below paint against THIS ONE layout, so the block
  // and its titles stay column-locked at any title length.
  const metricLayout = agentTrackerClampMetricSlide(rowLayout, headerLeft, cols)
  // OWNER CORRECTION (2026-12-27): ONE unified title row — the metric labels
  // ride the SAME line as the header, over their columns; the 'goal' label
  // yields to the header text. The labels come from the SAME pane-level layout
  // object the rows use (metricLayout — rowLayout with the owner's clamp
  // applied), so their column offsets match the cells by construction
  // (agentTrackerUnifiedHeaderLabels — no hand-rolled column math here). They
  // render ONLY while rows render (the columns they label are the rows'), and
  // degrade to '' when the header overflows the title slot even at the clamp
  // or the pane has no fixed columns — header alone, never a collision.
  const headerLabelsFull =
    showingRows && shown.length > 0 ? agentTrackerUnifiedHeaderLabels(metricLayout, headerLeft) : ''
  const badgeWidth = badgeText === '' ? 0 : stringWidth(badgeText)
  // Badge-fit reconciliation (2026-12-29, post-clamp): painted labels AND the
  // badge must share the line — with gap < 1 the far-right pad collapses to
  // the single-space fallback and the line runs past cols, so wrap=truncate-end
  // chops the badge's last glyphs (the atCap badge is the widest case:
  // labels 66 + 1 + badge 14 = 81 > 80). The established yield rule ("never
  // a silently dropped cluster") applies in reverse: the LABELS degrade to ''
  // when the badge cannot fit beside them, keeping the owner's far-right
  // badges ("both badges move, nothing removed") whole. Fires ONLY when a
  // badge is present — no-badge renders stay byte-identical to pre-fix; at
  // owner-width panes (~92) with the normal badge, labels still render.
  const headerLabels =
    badgeWidth > 0 && stringWidth(`${headerLeft}${headerLabelsFull}`) + badgeWidth + 1 > cols
      ? ''
      : headerLabelsFull
  // The badge anchor is the FULL left content — header + labels — so the
  // far-right pad never eats into (or pushes past) the label columns. With no
  // labels rendered this is byte-identical to the pre-unification anchor.
  const badgeGap = cols - stringWidth(`${headerLeft}${headerLabels}`) - badgeWidth
  const badgeFarRight = badgeWidth > 0 && badgeGap >= 1

  // Spec 2+3 (active-only, owner request 2026-12-23): segment-aware header
  // clicks. Ink recomputes ClickEvent.localCol relative to EACH handler's Box
  // from the nodeCache rects (dispatchClick), so the hit-test needs no
  // framework change — the event already carries the click's column within
  // THIS Box:
  //   - inside the 'N active' segment span → toggle ACTIVE-ONLY (spec 2; a
  //     second click returns to the previous mode — the segment never touches
  //     manualCollapsed);
  //   - elsewhere on the header/bar → while active-only: exit and show the
  //     FULL list (spec 3); otherwise the click keeps its existing meaning —
  //     toggle collapsed<->expanded (spec 4, pinned by the header-click
  //     test). Events without coordinates ({} — the pinned-test invocation, or
  //     a future emitter that drops localCol) take the "elsewhere" path.
  const handleHeaderClick = (event: { localCol?: number } | undefined): void => {
    // Item 1 (pass-3): ANY header action closes the popup — the mode/section
    // changes underneath it are exactly when a lingering menu would mislead.
    closeAgentTrackerMenu()
    const col = event?.localCol
    if (typeof col === 'number' && col >= activeSegment.start && col < activeSegment.end) {
      toggleAgentTrackerActiveOnly()
      return
    }
    if ($agentTrackerView.get().activeOnly === true) {
      exitAgentTrackerActiveOnly()
      return
    }
    toggleAgentTrackerCollapsed(activeCount)
  }

  return (
    // Item 1 (scroll surface-priority): onWheel is the hit-test-routed channel —
    // the framework fires it ONLY for notches whose pointer position hit-tests
    // into this Box's rendered rect.
    //
    // OWNER ADDENDUM #3 (~11:25 ET): the gap between the pane and the footer's
    // status rule used to be the StatusRulePane's stock marginTop (a7cc903bf5,
    // "breathing room above the composer cluster"). The owner wants the
    // COLLAPSED header to sit DIRECTLY above the running field — so StatusRule-
    // Pane now drops that margin whenever the tracker renders above it
    // (agentTrackerPaneVisible, the same predicate this pane gates on), and
    // THIS pane carries the gap itself, expanded-only and top-slot-only: the
    // expanded layout (header + list + breathing room + footer) stays exactly
    // as it was, the collapsed header loses the black row, and when the tracker
    // is not there at all the stock margin is untouched.
    // Active-only (2026-12-23): the gap follows SHOWN rows (showingRows &&
    // shown.length > 0) — identical to the expanded rule in every other mode
    // (the rendered set is never empty there), and an active-only view with
    // zero active rows sits directly above the running field like collapsed.
    <Box
      flexDirection="column"
      flexShrink={0}
      marginBottom={showingRows && shown.length > 0 && at === 'top' ? 1 : 0}
      onWheel={handleWheel}
      width={cols}
    >
      {/* Item 1: mouse-click toggle (accordion.tsx precedent — mouse works in
          ambient widgets, which receive no keys). The first click becomes the
          session override of auto-follow; never persisted (store). Addendum #2:
          the toggle inverts the resolve for the MERGED active count — the count
          the owner is actually looking at, roster children included.
          Active-only (owner request 2026-12-23): the SAME Box is now
          segment-aware — handleHeaderClick hit-tests the event's localCol
          against the 'N active' span (agentTrackerActiveSegmentSpan) to toggle
          the mode; elsewhere keeps the toggle meaning. */}
      {/* Owner correction 2026-12-27: ONE unified title row — the header text
          on the left, the metric labels (elapsed · sess · toks · pct · eta)
          over their columns on the SAME line, the 'goal' label yielding to the
          header. The earlier same-day change misread the 'unify' order (it
          deleted the column-title row and pushed the header down a blank
          line); the header sits flush at the pane top again — no marginTop.
          The hit-tested 'N active' span measures the header TEXT from the
          LEFT, so the right-side labels/badges shift no click target. */}
      <Box onClick={handleHeaderClick}>
        <Text bold color={t.color.accent} wrap="truncate-end">
          {/* Far-right layout (owner ~23:45 ET): the left cluster stays
              contiguous (counts + scroll-position), then the unified-row
              metric labels (over their columns, muted like the old title
              row), then the alignment pad, then the badge cluster ending at
              the line's right edge. Narrow width: the badges drop back to
              adjacent-after-count (the pre-far-right layout) — degraded
              position, never a silent disappearance. The badge span keeps
              its HUD tone (a nested span overrides the accent color);
              everything else (bold, truncate-end, the hit-tested prefix) is
              untouched. */}
          {headerBase}
          {position}
          {headerLabels !== '' ? <Text color={t.color.muted}>{headerLabels}</Text> : null}
          {badgeText !== '' ? (
            <Text color={badgeColor}>
              {badgeFarRight ? ' '.repeat(badgeGap) : ' '}
              {badgeText}
            </Text>
          ) : null}
        </Text>
      </Box>
      {showingRows &&
        shown.map((row, rowIdx) => {
          // Owner round 2 (2026-12-27): the row's metric strings were
          // formatted ONCE above (rowInputs) — the width pass and this
          // painter read the SAME input, so no drift between the computed
          // column widths and the painted cells.
          const rowInput = rowInputs[rowIdx]!
          const stale = rowInput.stale
          const glyph = statusGlyph(row.state, t)
          // Backlog item 1 (owner ~01:42 ET, agent-viewer-backlog.md): agents
          // dispatched FROM the session this viewer is attached to get the
          // statusGood GREEN dot — the SAME theme token the context bar and
          // the cache-hit readout paint with (appChrome.tsx); never a
          // hardcoded hex. Every other agent keeps its state color (the
          // golden accent ● for running). Stale rows keep the muted dim —
          // the liveness signal outranks the origin cue (the 'stale?' marker
          // still identifies them). Owner 2026-12-26: SETTLED/TERMINAL states
          // outrank the origin cue too — "a killed agent should have a red
          // triangle regardless of where it originates", so the green marks
          // LIVE rows only (agentTrackerGlyphColorKey, unit-tested).
          const fromAttached = agentTrackerRowIsFromAttachedSession(row, ui.sid)
          const colorKey = agentTrackerGlyphColorKey(row.state, { stale, fromAttached, liveStates: AGENT_TRACKER_ROSTER_IN_FLIGHT })
          const glyphColor = colorKey === 'muted' ? t.color.muted : colorKey === 'statusGood' ? t.color.statusGood : glyph.color
          const section = agentTrackerSectionOf(row)
          // pane3 (owner 2026-12-23): active/queued rows carry a slightly
          // brighter metric column than settled ones — one theme step above
          // muted (intermediate), never full text strength.
          // Queued-gray experiment (owner 2026-12-29 ~03:33 ET, verbatim:
          // "Let's experiment with changing the metric colors for the queued
          // agents only. I would like them to be a gray color so they are
          // subtle, But distinguishable from the others."): the QUEUED
          // section's metric column renders the intermediate tone's own
          // luminance gray — grayOf (lib/color.ts), DERIVED, never a
          // hardcoded hex. In the gilded skin that resolves to #bcbcbc:
          // neutral against the running rows' gold/green/cream, clearly
          // distinct from the muted olive (#8f8462) the old/disabled rows
          // keep. Queued rows are never stale (isStaleAgentRow requires
          // state 'running'), so the old/stale arm cannot swallow them.
          // RUNNING / OLD / stale / headers are UNTOUCHED.
          const suffixColor =
            section === 'old' || stale
              ? t.color.muted
              : section === 'queued'
                ? grayOf(t.color.intermediate)
                : t.color.intermediate
          // agent-tracker-expand-fix finding #3: lay the row out against the
          // PANE-LEVEL fixed-column layout — fixed-width title column (the
          // suffix starts at the same column on every row) + fixed-position
          // suffix cells + verdict in the remaining span. Owner round 2: the
          // suffix cells are CONTENT-DRIVEN within the settled tier
          // (rowLayout.widths) — every row still shares the pane's columns.
          const { title, suffix } = layoutAgentTrackerRow(rowInput, metricLayout)

          // Item 1 (agent-terminate-spec): the row CLICK opens the popup. The
          // click channel is the ambient-widget precedent (accordion.tsx:46,
          // agentsOverlay.tsx:308) — hit-tested onClick on the row's Box. The
          // store toggle makes clicking the SAME row again close the menu;
          // clicking another row moves it.
          return (
            <Fragment key={row.delegation_id}>
              <Box onClick={() => openAgentTrackerMenu(row.delegation_id)}>
                <Text wrap="truncate-end">
                  <Text color={glyphColor}>{glyph.glyph} </Text>
                  {/* Finding #3a: condensed title with the short-head floor — a
                      label-style goal keeps its informative tail instead of a bare
                      19-char stub; padded/truncated to the fixed column width. */}
                  <Text color={stale ? t.color.muted : t.color.text}>{title}</Text>
                  <Text color={suffixColor}>{suffix}</Text>
                </Text>
              </Box>
              {/* Item 1: the popup renders IN THE COLUMN FLOW right below its
                  row (this ink fork's Box has no border primitives; an in-flow
                  popup is flicker-free by construction and cannot obscure the
                  rows above it). Indented under the row's glyph, one line per
                  option + a key legend. The menu closes itself when its row
                  leaves the rendered window (menuRowVisible effect). */}
              {menu !== null && menuRowVisible && menu.rowId === row.delegation_id && (
                <Box flexDirection="column" paddingLeft={2}>
                  {AGENT_ROW_MENU_OPTIONS.map((option, i) => (
                    // Backlog item 3(a) (owner ~03:07 ET field test): the
                    // options are CLICKABLE — the owner's mental model is
                    // buttons ("first it says 'kill' then switches to
                    // 'confirm'"). The click lands the option's index
                    // (selectAgentTrackerMenuOption: a selection change
                    // disarms per the navigation rule; a same-option click
                    // keeps the arm so the second click on an armed
                    // 'Confirm' FIRES) and then routes through the ONE
                    // confirm path — no arm logic is duplicated here. The
                    // option Box is a SIBLING of the row Box (same
                    // Fragment), so an option click cannot bubble into the
                    // row's open/close toggle (accordion.tsx:46 precedent).
                    <Box key={option} onClick={() => { selectAgentTrackerMenuOption(i); confirmAgentTrackerMenu() }}>
                      <Text bold={menu.index === i} color={menu.index === i ? t.color.accent : t.color.muted}>
                        {menu.index === i ? '❯ ' : '  '}
                        {/* Pass-3 follow-up (spec §2): while ARMED, the Kill
                            option's label flips to the 'Confirm' prompt — the
                            second confirm fires the stop. View never arms. */}
                        {option === 'kill' && menu.armed ? AGENT_ROW_MENU_ARMED_LABEL : AGENT_ROW_MENU_LABELS[option]}
                      </Text>
                    </Box>
                  ))}
                  {/* NO KEY LEGEND (owner order, 2026-12-26): "remove the key
                      at the bottom. the esc close . click select. just want
                      view transcript and kill agent" — the menu shows OPTIONS
                      ONLY (the former Backlog item 3(b) legend line is
                      deleted). Esc still closes/disarms and clicks still
                      confirm; the menu just stops spelling it out. */}
                </Box>
              )}
            </Fragment>
          )
        })}
    </Box>
  )
}