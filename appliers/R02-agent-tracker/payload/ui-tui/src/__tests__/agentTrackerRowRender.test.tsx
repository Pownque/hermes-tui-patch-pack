// LOCAL PATCH (viewer-polish, 2026-12-23): render-level contract for the two row
// changes, asserted through the REAL pane (same harness pattern as
// agentTrackerPane.test.tsx — fake non-canonical gateway, store-driven rows):
//
// Item 1: the row title is the CONDENSED first clause of the goal, not the
//         verbose paragraph.
// Item 2: a settled row with a verdict shows the verdict token on a typical
//         pane — and on a NARROW pane the suffix degrades to a compact form but
//         the verdict STILL shows (the old fixed-length suffix clipped its tail
//         there, which is the owner-reported bug this build fixes).
//
// LOCAL PATCH (agent-tracker-expand-fix, finding #3, 2026-12-23): the suffix is
// now a WHOLESALE uniform-column layout (agentTrackerRowLayout — tier + field
// widths from the pane's cols alone), so the narrow-pane expectations below are
// TIER expectations (tokens → chip give way in the old ladder's order), not
// per-row content ladders. Finding #3a's title floor applies here too: a
// settled goal whose clause head is under 20 chars keeps its informative tail.
//
// The wheel/scroll/collapse logic is owned by a different build; these tests
// only read rendered output and set the view atom directly.

import { PassThrough } from 'stream'

import { renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  $agentTracker,
  $agentTrackerView,
  _resetAgentTrackerPolling,
  type AgentTrackerRow,
  resetAgentTracker,
  resetAgentTrackerView
} from '../app/agentTrackerStore.js'
import { GatewayProvider } from '../app/gatewayContext.js'
import type { GatewayServices } from '../app/interfaces.js'
import { resetOverlayState } from '../app/overlayStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { AgentTrackerPane } from '../components/AgentTrackerPane.js'

const MIN = 60_000

const row = (over: Partial<AgentTrackerRow> = {}): AgentTrackerRow => ({
  delegation_id: 'deleg_745664f5',
  state: 'running',
  delivery_state: 'pending',
  dispatched_at: (Date.now() - 5 * MIN) / 1000,
  completed_at: null,
  updated_at: Date.now() / 1000,
  origin_session: 'agent:main:local:dm:local-abc98765',
  goal: 'Build the thing',
  transcript_paths: [],
  log_mtime_ms: null,
  ...over
})

// A settled row carrying every metadata token: elapsed '5m' LEADING (pane3),
// chip '8765' (origin-session tail), frozen elapsed '5m'
// (30min dispatch → 25min completion), TOTAL TOKEN USAGE '8.4k' (item 2,
// pass-3 — the cell that used to carry the redundant status text), dlv '✓',
// and a verdict. Settled rows never go stale (store rule), so 'stale?' stays out.
// The goal's clause head ('Implement the fix now', 21 chars) sits ABOVE the
// title floor (20), so the clause cut wins — the floor cases are pinned in
// agentTrackerRow.test.ts.
const settledRow = (over: Partial<AgentTrackerRow> = {}): AgentTrackerRow =>
  row({
    goal: 'Implement the fix now: run the full suite and report back',
    state: 'completed',
    delivery_state: 'delivered',
    dispatched_at: (Date.now() - 30 * MIN) / 1000,
    completed_at: (Date.now() - 25 * MIN) / 1000,
    updated_at: (Date.now() - 25 * MIN) / 1000,
    tokens: 8421,
    verdict: 'All tests pass',
    ...over
  })

// The fake gateway is deliberately NON-canonical: the pane's mount effect starts
// the singleton poller, and a legacy transport keeps it inert — the test fully
// controls the store contents (agentTrackerPane.test.tsx pattern).
const services = {
  gw: { isCanonical: false, request: async () => null },
  rpc: async () => null
} as unknown as GatewayServices

const flushEffects = async () => {
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const mountPane = (cols: number) => {
  const stdout = new PassThrough()
  // isTTY + stubs are REQUIRED: the pane calls useInput (canonicalPickerDelete
  // pattern — App.handleSetRawMode throws on a non-TTY stdin).
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {}
  })
  const stderr = new PassThrough()
  let output = ''

  Object.assign(stdout, { columns: cols, isTTY: false, rows: 24 })
  Object.assign(stderr, { isTTY: false })
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const instance = renderSync(
    React.createElement(GatewayProvider, {
      value: services,
      children: React.createElement(AgentTrackerPane, { at: 'top', cols, nativeMode: false })
    }),
    {
      patchConsole: false,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    }
  )

  return {
    getOutput: () => stripAnsi(output),
    instance: instance as unknown as { unmount: () => void; cleanup: () => void }
  }
}

// Two rows: one running (keeps the pane expanded — auto-follow collapses at zero
// active rows) and one settled. The default view shows ACTIVE only; scrolling to
// offset 1 brings the settled row into the window (viewport math: total 2,
// active 1 → maxOffset 1).
const seedRows = () => {
  $agentTracker.set({
    rows: [row({ goal: 'Keep the pane open' }), settledRow()],
    fetchedAt: Date.now()
  })
  $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 1 })
}

beforeEach(() => {
  resetUiState()
  resetOverlayState()
  resetAgentTrackerView()
  _resetAgentTrackerPolling()
})

afterEach(() => {
  _resetAgentTrackerPolling()
  resetAgentTracker()
  resetUiState()
  resetOverlayState()
})

describe('agent-tracker row polish (viewer-polish)', () => {
  it('renders the condensed title and the fixed metadata for a settled row (typical pane)', async () => {
    patchUiState({ statusBar: 'top' })
    seedRows()
    const { getOutput, instance } = mountPane(80)
    await flushEffects()
    const out = getOutput()

    // Item 1: the title is the first clause — the rest of the goal never renders.
    // (cols=80 → the title column is 19 since ask #6's pct cell joined the
    // ladder, so the 21-char clause head refines to 'Implement the fix' on the
    // word boundary — no marker, owner promise 2026-12-28; the clause-cut
    // contract itself is pinned in agentTrackerRow.test.ts.)
    expect(out).toContain('Implement the fix')
    expect(out).not.toContain('run the full suite')

    // Finding #3b: on a typical pane (cols=80 → FULL tier) the fixed cells
    // elapsed (right-aligned) · chip · tokens render. Item 2 (pass-3): the
    // token cell carries the row's TOTAL token usage — the redundant
    // status-text token is GONE. F3 (owner-approved, 2026-12-23): the trailing
    // dlv/verdict cells are GONE (redundant with the left status glyph), so no
    // delivery token or verdict preview renders.
    expect(out).toContain('8765') // chip
    expect(out).toContain('5m') // frozen elapsed
    expect(out).toContain('8.4k') // the token total (item 2, pass-3)
    expect(out).toContain('100%') // ask #6: settled rows read 100%
    expect(out).not.toContain('completed') // the status text is gone (item 2)
    expect(out).not.toContain('dlv:') // F3: the dlv cell is removed
    expect(out).not.toContain('All tests') // F3: the verdict is removed
    instance.unmount()
    instance.cleanup()
  })

  it('keeps the elapsed cell on a narrow pane via the wholesale tier', async () => {
    patchUiState({ statusBar: 'top' })
    seedRows()
    // cols=48 → the NO_CHIP tier (tokens and chip give way first — the tier is
    // chosen from the PANE's cols, never from the row's content): elapsed
    // survives at a fixed position. F3 (owner-approved, 2026-12-23): the
    // trailing dlv/verdict cells are GONE at every width, so the narrow-pane
    // suffix is just the elapsed cell (the old verdict-clipping bug is moot —
    // there is no verdict left to clip).
    const { getOutput, instance } = mountPane(48)
    await flushEffects()
    const out = getOutput()

    expect(out).toContain('5m') // elapsed survives
    expect(out).not.toContain('8765') // the chip gave way at this width
    expect(out).not.toContain('8.4k') // the token cell gave way first (item 2)
    expect(out).not.toContain('dlv:') // F3: the dlv cell is removed
    expect(out).not.toContain('All tests') // F3: the verdict is removed
    instance.unmount()
    instance.cleanup()
  })

  it('condenses a verbose running-row title in the rendered output', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [
        row({
          goal:
            'Implement two fixes in the Hermes TUI agent-viewer as one focused build: (1) scroll surface-priority routing and (2) auto-collapse settled rows'
        })
      ],
      fetchedAt: Date.now()
    })
    const { getOutput, instance } = mountPane(120)
    await flushEffects()
    const out = getOutput()

    // The first clause, word-boundary-refined — never the paragraph, never a
    // marker (owner promise, 2026-12-28).
    expect(out).toContain('Implement two fixes in the Hermes TUI')
    expect(out).not.toContain('Hermes TUI…')
    expect(out).not.toContain('auto-collapse settled rows')
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// FAILED-METRICS ROUND (owner directive 2026-12-29 ~04:20 ET, verbatim: "I
// want no metric fields to be empty and I want them to truly reflect … the
// actual time that it failed at."): render-level pins for the death-row
// settle-stamp fallback — a fire-settled dead row (completed_at NULL;
// GROUNDED: ALL 11 'interrupted' rows in state.db) paints its termination
// clock from the wire's updated_at (the CAS flip's stamp) instead of blanking,
// and a dead row with no stamp ANYWHERE still renders no clock (never an
// invented time).
// ---------------------------------------------------------------------------

describe('FAILED-METRICS ROUND: death-row termination clock (render)', () => {
  const deadRow = (over: Partial<AgentTrackerRow> = {}): AgentTrackerRow =>
    row({
      goal: 'Overnight suite cycle 4 - queued Q',
      state: 'interrupted',
      delivery_state: 'pending',
      completed_at: null,
      ...over
    })

  it('a fire-settled dead row (completed_at NULL) renders the termination clock from updated_at', async () => {
    patchUiState({ statusBar: 'top' })
    // 8:25 PM local, built in local time so the assertion is TZ-independent
    // (the eta tests' established pattern). The row's own elapsed freezes at
    // the SAME stamp (dead-row timer fix) — one stamp, two readers.
    const settle = new Date()
    settle.setHours(20, 25, 0, 0)
    $agentTracker.set({
      rows: [
        deadRow({
          delegation_id: 'deleg_20f82eb1',
          dispatched_at: (settle.getTime() - 60_000) / 1000, // dispatched 1 min before the flip
          updated_at: settle.getTime() / 1000
        })
      ],
      fetchedAt: Date.now()
    })
    // Zero active rows: the manual expand holds the pane open (finding #1).
    $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 })
    const { getOutput, instance } = mountPane(80)
    await flushEffects()
    const out = getOutput()

    expect(out).toContain('8:25 PM') // the termination clock paints — no longer blank
    instance.unmount()
    instance.cleanup()
  })

  it('a dead row with no stamp anywhere renders NO clock — never an invented time', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [deadRow({ delegation_id: 'deleg_nostamp', dispatched_at: 0, updated_at: 0 })],
      fetchedAt: Date.now()
    })
    $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 })
    const { getOutput, instance } = mountPane(80)
    await flushEffects()
    const out = getOutput()

    expect(out).toContain('Overnight suite') // the row itself renders (never dropped)
    expect(out).not.toMatch(/\d{1,2}:\d{2}\s?(AM|PM)/) // …but no clock exists to invent
    instance.unmount()
    instance.cleanup()
  })
})
