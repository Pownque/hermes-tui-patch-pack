// TOKEN NEW-METRIC ROUND (2026-12-26, owner GO): render-level proof for the
// token column under its NEW meaning — the owner's "new tokens" metric =
// total OUTPUT + the final context size (the child's LAST API-call prompt,
// persisted at settle as `final_context_tokens`). The cell no longer renders
// the re-send-inflated billing total (input+output summed): the billing input
// is what made the old number look 10-100x inflated. Rows settled BEFORE the
// metric round (billing totals only, no final-context component) carry no
// metric source and render the honest '—' — the value is never invented.
// Harness pattern: agentTrackerWireTokens.test.tsx lineage (fake
// non-canonical gateway, store-driven rows — the merge runs with an EMPTY
// roster, exactly the "roster forgot it" settled/cross-session case).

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
  delegation_id: 'deleg_wireproof',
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

// A settled row recorded POST-metric-round: the wire carries the billing
// totals (kept for provenance, never rendered) AND the final-context
// component. Magnitudes are real (live store, deleg_655b9ea0): output
// 23,572,840 + final context 190,000 = 23,762,840 → fmtTokens → '23763k'.
// The OLD cell summed input+output here and rendered '70587k' — the
// re-send-inflated number the owner flagged. That number must never return.
const settledWireRow = (over: Partial<AgentTrackerRow> = {}): AgentTrackerRow =>
  row({
    delegation_id: 'deleg_settled_wire',
    goal: 'Finished with recorded usage',
    state: 'completed',
    delivery_state: 'delivered',
    dispatched_at: (Date.now() - 30 * MIN) / 1000,
    completed_at: (Date.now() - 25 * MIN) / 1000,
    updated_at: (Date.now() - 25 * MIN) / 1000,
    input_tokens: 47_013_782,
    output_tokens: 23_572_840,
    final_context_tokens: 190_000,
    ...over
  })

// The fake gateway is deliberately NON-canonical: the pane's mount effect
// starts the singleton poller, and a legacy transport keeps it inert — the
// test fully controls the store contents (agentTrackerPane.test.tsx pattern).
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

// Two rows: one running (keeps the pane expanded — auto-follow collapses at
// zero active rows) and one settled. Scrolling to offset 1 brings the settled
// row into the window (viewport math: total 2, active 1 → maxOffset 1).
const seedRows = (running: AgentTrackerRow, settled: AgentTrackerRow) => {
  $agentTracker.set({
    rows: [running, settled],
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

describe('agent-tracker token column (TOKEN NEW-METRIC ROUND, 2026-12-26)', () => {
  it('renders the new-tokens metric on a settled row — the billing total never resurfaces', async () => {
    patchUiState({ statusBar: 'top' })
    seedRows(row({ goal: 'Keep the pane open' }), settledWireRow())
    const { getOutput, instance } = mountPane(80)
    await flushEffects()
    const out = getOutput()

    // output 23,572,840 + final context 190,000 = 23,762,840 → '23763k'.
    // The OLD cell summed input+output and rendered '70587k' (47M of re-send
    // volume) — the inflated number the owner flagged. It must NOT render.
    expect(out).toContain('23763k')
    expect(out).not.toContain('70587k')
    instance.unmount()
    instance.cleanup()
  })

  it('renders the metric on a recorded running row while an OLD row (billing only) keeps the honest —', async () => {
    patchUiState({ statusBar: 'top' })
    // A running batch whose settled children already persisted via
    // record_unit_child: the wire row carries output 1,000 + final context
    // 1,000 = 2,000 → '2.0k' (the billing input 1,000,000 stays OUT). The
    // settled sibling settled BEFORE the metric round — billing totals only,
    // no final-context component → NO metric, honest '—' (never invented).
    // With the running row stamping a number, the '—' in the output can ONLY
    // come from the old row's token cell.
    seedRows(
      row({ goal: 'Keep the pane open', input_tokens: 1_000_000, output_tokens: 1000, final_context_tokens: 1000 }),
      settledWireRow({ delegation_id: 'deleg_settled_old', final_context_tokens: undefined })
    )
    const { getOutput, instance } = mountPane(80)
    await flushEffects()
    const out = getOutput()

    expect(out).toContain('2.0k') // the running row's metric (output + final context)
    expect(out).toContain('—') // the pre-metric-round settled row: honest unknown
    expect(out).not.toContain('70587k') // the old row's billing total never resurrects
    instance.unmount()
    instance.cleanup()
  })
})