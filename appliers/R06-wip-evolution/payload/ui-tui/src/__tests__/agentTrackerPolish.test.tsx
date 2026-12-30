// LOCAL PATCH (agent-tracker-pane-polish, 2026-12-26): RED-first pins for the
// owner's asks on the AgentTrackerPane overlay (the list the owner sees above
// the footer). One file per ask-cluster, modelled on the agentTrackerPane /
// agentTrackerWireTokens harnesses (fake non-canonical gateway, store-seeded
// rows, ink instances registry for clickables):
//
//  #1  a column-title header row labels each metric ('Goal', 'Elapsed', 'Sess',
//      'Toks', 'Work', 'ETA' — owner 2026-12-27 caps pass) and ALIGNS to the
//      same fixed-column layout the rows use (layoutAgentTrackerRow) — proven
//      by separator-column parity.
//  #2  RUNNING rows show live token totals: a usage-only subagent.progress
//      frame (tokens, no text) reaches the roster, and the merge stamps the
//      roster row's recorded totals. '—' stays honest for unknown usage.
//  #3  the token cell moves LEFT — the value starts right after the separator
//      (the field shrank 11 → 7 and left-aligned; no right-aligned dead space).
//  #4  the row-menu key legend ('esc close · click select') is REMOVED (owner
//      order); the option set stays exactly ['view','kill'].
//  #5  the row menu's 'view' JUMPS STRAIGHT to the row's agent transcript:
//      P1 (view-transcript-jump, 2026-12-27) opens the DEDICATED overlay on
//      the child directly; rows resolving no LOCAL target keep the ask #5
//      /agents deep-link fallback (agentsTailTarget).
//  #6  a percent-complete column: phase-based bands (grounding 10 → building
//      35 → testing 60 → verifying 80 → reporting 95) on live rows, 100 on
//      settled rows, 0 on queued, '—' when there is no honest signal.
//
// Specs: the-internal-agent-tracker-pane-polish-2026-12-26.md.

import { PassThrough } from 'stream'

import { renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import instances from '../../packages/hermes-ink/src/ink/instances.js'
import { renderSync as renderSyncSource } from '../../packages/hermes-ink/src/ink/root.js'
import { applyAgentSnapshot, resetCrossSessionSnapshots } from '../app/agentRoster.js'
import {
  $agentTracker,
  $agentTrackerView,
  _resetAgentTrackerPolling,
  type AgentTrackerRow,
  mergeAgentTrackerRows,
  resetAgentTracker,
  resetAgentTrackerView
} from '../app/agentTrackerStore.js'
import { createGatewayEventHandler } from '../app/createGatewayEventHandler.js'
import { GatewayProvider } from '../app/gatewayContext.js'
import type { GatewayServices } from '../app/interfaces.js'
import { getOverlayState, resetOverlayState } from '../app/overlayStore.js'
import { getTurnState, patchTurnState, resetTurnState } from '../app/turnStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { AgentsOverlay } from '../components/agentsOverlay.js'
import { agentTrackerActiveSegmentSpan, AgentTrackerPane } from '../components/AgentTrackerPane.js'
import type { GatewayClient } from '../gatewayClient.js'
import {
  AGENT_PCT_FIELD,
  AGENT_TOKENS_FIELD,
  agentTrackerHeaderRow,
  agentTrackerPhasePercent,
  agentTrackerRowLayout,
  agentTrackerUnifiedHeaderLabels,
  agentTrackerWorkPercent,
  layoutAgentTrackerRow
} from '../lib/agentTrackerRow.js'
import { DEFAULT_THEME } from '../theme.js'
import type { SubagentProgress } from '../types.js'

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

const progress = (over: Partial<SubagentProgress> = {}): SubagentProgress => ({
  depth: 0,
  goal: 'Live child',
  id: 'sa-0-aaa',
  index: 0,
  notes: [],
  parentId: null,
  status: 'running',
  taskCount: 1,
  thinking: [],
  toolCount: 0,
  tools: [],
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

type Mounted = {
  getOutput: () => string
  resetOutput: () => void
  instance: { unmount: () => void; cleanup: () => void }
  stdin: PassThrough
  stdout: PassThrough
}

const mountPane = (props: { at: 'bottom' | 'top'; cols?: number } = { at: 'top' }): Mounted => {
  const stdout = new PassThrough()
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  const stderr = new PassThrough()
  let output = ''

  Object.assign(stdout, { columns: props.cols ?? 80, isTTY: false, rows: 24 })
  Object.assign(stderr, { isTTY: false })
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const instance = renderSyncSource(
    React.createElement(GatewayProvider, {
      value: services,
      children: React.createElement(AgentTrackerPane, { at: props.at, cols: props.cols ?? 80, nativeMode: false })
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
    resetOutput: () => {
      output = ''
    },
    instance: instance as unknown as Mounted['instance'],
    stdin,
    stdout
  }
}

const findClickables = (stdout: PassThrough): Array<{ _eventHandlers: { onClick?: (event: unknown) => void } }> => {
  const ink = instances.get(stdout as never) as { rootNode?: { childNodes?: unknown[] } } | undefined
  const clickables: Array<{ _eventHandlers: { onClick?: (event: unknown) => void } }> = []
  const walk = (node: unknown): void => {
    const dom = node as { _eventHandlers?: { onClick?: (event: unknown) => void }; childNodes?: unknown[] } | null
    if (dom?._eventHandlers?.onClick) {
      clickables.push(dom as { _eventHandlers: { onClick?: (event: unknown) => void } })
    }
    for (const child of dom?.childNodes ?? []) {
      walk(child)
    }
  }
  walk(ink?.rootNode)

  return clickables
}

/** Positions of every ' · ' cell separator in a rendered line — the alignment
 *  proof for the header row: the labels sit at the SAME columns as the row
 *  cells (both lines are built from one layout object). */
const sepPositions = (s: string): number[] => {
  const out: number[] = []

  for (let i = 0; i + 3 <= s.length; i++) {
    if (s.startsWith(' · ', i)) {
      out.push(i)
    }
  }

  return out
}

beforeEach(() => {
  resetUiState()
  resetOverlayState()
  resetTurnState()
  resetAgentTracker()
  resetAgentTrackerView()
  resetCrossSessionSnapshots()
  applyAgentSnapshot(null)
  _resetAgentTrackerPolling()
})

afterEach(() => {
  _resetAgentTrackerPolling()
  resetAgentTracker()
  resetAgentTrackerView()
  resetTurnState()
  resetUiState()
  resetOverlayState()
  resetCrossSessionSnapshots()
  applyAgentSnapshot(null)
})

// ---------------------------------------------------------------------------
// Ask #1: the column-title header row.
// ---------------------------------------------------------------------------

describe('ask #1: column-title header row (agentTrackerHeaderRow)', () => {
  it('labels every fixed column, at the SAME columns the row cells paint', () => {
    const layout = agentTrackerRowLayout(120) // FULL tier
    const header = agentTrackerHeaderRow(layout)

    expect(header.startsWith('  Goal')).toBe(true) // glyph gap + title label
    expect(header).toContain('Elapsed')
    expect(header).toContain('Sess') // the origin chip is a SESSION tail, not a commit hash
    expect(header).toContain('Toks') // owner 2026-12-27: 'tokens' → 'toks' → 'Toks' (caps pass)
    expect(header).toContain('Work') // owner 2026-12-27: 'pct' → 'Work'

    // ALIGNMENT PROOF: a data row laid out against the SAME layout with empty
    // cell values has its ' · ' separators at exactly the header's columns —
    // the labels sit over their columns by construction (one layout object,
    // one cell-width ladder).
    const parts = layoutAgentTrackerRow(
      { title: 'T', chip: '', elapsed: '', tokens: '', pct: '', dlv: '', verdict: null, stale: false },
      layout
    )
    const rowLine = `  ${parts.title}${parts.suffix}`

    expect(sepPositions(header)).toEqual(sepPositions(rowLine))
  })

  it('drops the labels for cells the tier drops (the header follows the layout)', () => {
    const layout = agentTrackerRowLayout(48) // NO_CHIP tier: elapsed only (+ reserved dlv)
    const header = agentTrackerHeaderRow(layout)

    expect(header).toContain('Goal')
    expect(header).toContain('Elapsed')
    expect(header).not.toContain('Sess')
    expect(header).not.toContain('Toks')
    expect(header).not.toContain('Work')
  })

  it('renders nothing on a degraded pane (no fixed columns to label)', () => {
    expect(agentTrackerHeaderRow(agentTrackerRowLayout(20))).toBe('')
  })

  // The unified-row variant (owner correction 2026-12-27): same segment, same
  // column offsets, no 'Goal' label — the header text takes the title slot.
  // NOTE: the function returns ONLY the label part (alignment pad + segment) —
  // the caller (the pane) prepends the header text. Positions inside `out`
  // are therefore pad-relative; the line-absolute alignment proof lives in
  // the pane-level tests below (separator parity against the rendered row).
  it('unified labels sit over their columns, after the header text — goal yields', () => {
    const layout = agentTrackerRowLayout(120) // FULL tier: titleWidth 48 → slot ends at col 50
    const header = '▾ ⚑ agents · 3 active · 2 old' // width 29 — ▾/⚑/· are all width 1
    const slotEnd = 2 + layout.titleWidth // 50 — the rows' first cell separator column
    const pad = slotEnd - header.length // the alignment pad the pane adds after the header
    const out = agentTrackerUnifiedHeaderLabels(layout, header)
    // The pad lands the FIRST metric separator exactly at the slot column on
    // the rendered line (header width + pad = slotEnd).
    expect(out.startsWith(' '.repeat(pad) + ' · ')).toBe(true)
    // Parity with the standalone column-title row: the segment bytes AFTER
    // the pad are IDENTICAL to agentTrackerHeaderRow's segment after its
    // title slot (modulo the trimmed trailing field pad — no label moves) —
    // same layout object, same cell-width ladder.
    expect(out.slice(pad)).toBe(agentTrackerHeaderRow(layout).slice(slotEnd).trimEnd())
    // The 'Goal' label yields to the header text — it is absent.
    expect(out).not.toContain('Goal')
    expect(out).toContain('Elapsed')
    expect(out).toContain('Sess')
    expect(out).toContain('Toks')
    expect(out).toContain('Work')
    expect(out).toContain('ETA')
  })

  it('unified labels: an exact-fit header gets zero pad and stays on-column', () => {
    const layout = agentTrackerRowLayout(120)
    // A header exactly as wide as the slot: zero pad — the segment starts
    // immediately, and on the rendered line the first separator still lands
    // at the slot column (header width + 0).
    const out = agentTrackerUnifiedHeaderLabels(layout, 'x'.repeat(2 + layout.titleWidth))
    expect(out.startsWith(' · ')).toBe(true)
    expect(out).toBe(agentTrackerHeaderRow(layout).slice(2 + layout.titleWidth).trimEnd())
  })

  it('unified labels follow the tier: dropped cells drop their labels', () => {
    const layout = agentTrackerRowLayout(48) // NO_CHIP tier: elapsed only
    const header = '▾ x' // width 3
    const slotEnd = 2 + layout.titleWidth // 13
    const out = agentTrackerUnifiedHeaderLabels(layout, header)
    expect(out).toContain('Elapsed')
    expect(out).not.toContain('Sess')
    expect(out).not.toContain('Toks')
    expect(out).not.toContain('Work')
    // The pad lands the elapsed separator at the slot column (13 - 3 = 10).
    expect(out.startsWith(' '.repeat(slotEnd - header.length) + ' · ')).toBe(true)
  })

  it('unified labels degrade to header-only when the header overflows the slot', () => {
    // cols=80: the slot ends at ≤ col 21; the 29-char header overflows it —
    // on-column labels are geometrically impossible → '' (header alone).
    expect(agentTrackerUnifiedHeaderLabels(agentTrackerRowLayout(80), '▾ ⚑ agents · 3 active · 2 old')).toBe('')
  })

  it('unified labels render nothing on a degraded pane', () => {
    expect(agentTrackerUnifiedHeaderLabels(agentTrackerRowLayout(20), '▾ x')).toBe('')
  })

  // ---------------------------------------------------------------------
  // OWNER CORRECTION (2026-12-27): the earlier same-day change misread the
  // 'unify the header with the metric column titles' order — it deleted the
  // column-title row AND pushed the header down a blank line. The owner's
  // verbatim choice: 'Header on the left (▾ agents · 3 active · 2 old),
  // metric labels aligned over their columns to the right on the SAME line —
  // the goal label yields to the header text.' ONE unified title row, and
  // the header sits flush at the pane top again (no marginTop blank line).
  // ---------------------------------------------------------------------

  it('renders ONE unified title row — header + metric labels on the SAME line, goal yields', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Unify the agent-tracker header with the metric column titles' })], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top', cols: 120 })
    await flushEffects()
    const lines = getOutput().split('\n')

    // The header AND the metric labels share ONE line — the labels are NOT a
    // separate row any more, and the 'Goal' label YIELDS to the header text.
    const title = lines.find(l => l.includes('agents ·'))
    expect(title).toBeDefined()
    expect(title!.includes('▾ ⚑ agents · 1 active · 0 old')).toBe(true)
    expect(title!.includes('Elapsed')).toBe(true)
    expect(title!.includes('Sess')).toBe(true)
    expect(title!.includes('Toks')).toBe(true)
    expect(title!.includes('Work')).toBe(true)
    expect(title!.includes('Goal')).toBe(false)
    // Exactly ONE line carries the labels — no separate column-title row.
    expect(lines.filter(l => l.includes('Elapsed')).length).toBe(1)

    // ALIGNMENT: past the header's own two ' · 's, the title line's
    // separators land at the SAME columns as the data row's cell separators
    // (one layout object, one cell-width ladder — the ask #1 proof, extended).
    const dataRow = lines.find(l => l.includes('●'))
    expect(dataRow).toBeDefined()
    const headerEnd = title!.indexOf('old') + 'old'.length
    const tailSeps = sepPositions(title!.slice(headerEnd)).map(p => p + headerEnd)
    expect(tailSeps.length).toBeGreaterThan(0)
    expect(tailSeps).toEqual(sepPositions(dataRow!))

    instance.unmount()
    instance.cleanup()
  })

  it('clamps the metric block to the header field edge — labels render at cols=80', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Header probe' })], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top', cols: 80 })
    await flushEffects()
    const lines = getOutput().split('\n')
    const title = lines.find(l => l.includes('agents ·'))
    expect(title).toBeDefined()
    expect(title!.includes('▾ ⚑ agents · 1 active · 0 old')).toBe(true)
    // OWNER CLAMP (2026-12-29, tracker-metrics-clamp-spec.md): this state used
    // to drop ALL labels — the 12-char title snugged the slot to col 14, the
    // 29-char header overflowed it, and the degrade rule fired. The clamp now
    // lifts the title column out to the header's right edge (slotEnd = 29,
    // zero pad), so the labels render over their columns and the row still
    // fits the pane (2 + 27 + 35 = 64 ≤ 80).
    expect(title!.includes('Elapsed')).toBe(true)
    expect(title!.includes('Sess')).toBe(true)
    instance.unmount()
    instance.cleanup()
  })

  it('still degrades to header-only when the pane is too narrow to honor the clamp', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Header probe' })], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top', cols: 50 })
    await flushEffects()
    const lines = getOutput().split('\n')
    const title = lines.find(l => l.includes('agents ·'))
    expect(title).toBeDefined()
    // cols=50: NO_CHIP tier; the stale-marker ceiling caps the push at 21 —
    // the slot still ends left of the 29-char header → degrade-don't-break:
    // header alone, never a collision.
    expect(title!.includes('Elapsed')).toBe(false)
    expect(title!.includes('Sess')).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('the right-side labels never shift the N-active hit-test span', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Unify the agent-tracker header with the metric column titles' })], fetchedAt: Date.now() })
    const { getOutput, instance, stdout } = mountPane({ at: 'top', cols: 120 })
    await flushEffects()
    // The unified row IS live at this width (labels over their columns).
    const title = getOutput().split('\n').find(l => l.includes('agents ·'))
    expect(title!.includes('Elapsed')).toBe(true)
    // The span measures from the LEFT (glyph + header + count prefix) —
    // right-side labels cannot move it.
    const seg = agentTrackerActiveSegmentSpan('▾', 1)
    findClickables(stdout)[0]!._eventHandlers.onClick!({ localCol: seg.start })
    await vi.waitFor(() => expect($agentTrackerView.get().activeOnly).toBe(true))
    // A click ON the labels is the 'elsewhere' path — it exits active-only
    // (it does not toggle collapse, and it is not inside the span).
    findClickables(stdout)[0]!._eventHandlers.onClick!({ localCol: 60 })
    await vi.waitFor(() => expect($agentTrackerView.get().activeOnly).toBe(false))
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// OWNER ROUND 2 (2026-12-27): CONTENT-DRIVEN METRIC COLUMNS at pane level —
// "shrink this column to remove deadspace. should be dynamic to stretch to
// the biggest row if needed" + "same dynamic logic should apply to all metric
// columns tbh." The pane feeds the shown rows' formatted metric strings into
// agentTrackerContentRowLayout; the columns fit the content (floored at the
// header label) instead of the old fixed fields (8/4/7/4/16). The unified
// header's labels ride the SAME widths (parity is proven by the unified-row
// test above — it must keep passing with the dynamic widths live).
// ---------------------------------------------------------------------------

describe('content-driven metric columns (owner round 2, 2026-12-27)', () => {
  it('renders the metric columns at content width — the dead space is gone', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Build the thing' })], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top', cols: 120 })
    await flushEffects()
    const out = getOutput()
    // Fixture row: chip '8765', tokens '—', pct '—', eta '?'. Dynamic widths
    // (label floors): 7 / 4 / 4 / 4 / 3 — the OLD fixed fields were 8 / 4 / 7
    // / 4 / 16. The pct floor is 'Work' (4) since the owner's 2026-12-27 caps
    // pass (was 'pct' = 3). Both the tokens→pct and pct→eta junctions carry 4
    // spaces ('—' + 3 field pad + separator); the old 7-wide tokens field left
    // 7 — dead space, gone.
    expect(out).toContain('8765 · —    · —    · ?')
    expect(out).not.toContain('8765 · —       · —    · ?')
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// Ask #2: live token counts on running rows. TOKEN NEW-METRIC ROUND
// (2026-12-26): the live path's billing totals no longer feed the cell — the
// metric is output + the final-context window. LIVE-TOKEN ROUND (2026-12-27,
// owner GO): the subagent.list snapshot now carries the child's RUNNING
// counters, so a live row's cell climbs MID-EXECUTION (output + window)
// instead of waiting for settle; until a positive window is recorded the row
// still renders the honest '—' (never an invented number). The event-handler
// pins below (usage frames reaching upsertSubagent) are unchanged — the
// roster still carries the billing counters for the overlay.
// ---------------------------------------------------------------------------

describe('ask #2: live token counts (the live path)', () => {
  // The handler ctx (createGatewayEventHandler.test.ts pattern) — the minimal
  // surface the subagent cases touch. The trailing comma in <T,> disambiguates
  // the generic from JSX in a .tsx file.
  const ref = <T,>(current: T) => ({ current })
  const buildCtx = () =>
    ({
      composer: { dequeue: () => undefined, queueEditRef: ref<null | number>(null), sendQueued: vi.fn(), setInput: vi.fn() },
      gateway: { gw: { request: vi.fn(async () => null) }, rpc: vi.fn(async () => null) },
      session: { STARTUP_RESUME_ID: '', colsRef: ref(80), newSession: vi.fn(), resetSession: vi.fn(), resumeById: vi.fn(), setCatalog: vi.fn() },
      submission: { submitRef: { current: vi.fn() } },
      system: { bellOnComplete: false, bellOnPrompt: false, stdout: undefined, sys: vi.fn() },
      transcript: { appendMessage: vi.fn(), panel: vi.fn(), setHistoryItems: vi.fn() },
      voice: { setProcessing: vi.fn(), setRecording: vi.fn(), setVoiceEnabled: vi.fn() }
    }) as any

  it('routes a usage-only subagent.progress frame (tokens, NO text) to the roster', () => {
    // THE GAP: the handler dropped every text-less progress frame whole, so a
    // usage update (input_tokens/output_tokens without narration) never reached
    // upsertSubagent — a live row could not learn its totals until completion.
    const ctx = buildCtx()
    const onEvent = createGatewayEventHandler(ctx)

    onEvent({ type: 'subagent.start', session_id: 's1', payload: { goal: 'g', subagent_id: 'sa-live-01', task_index: 0 } } as any)
    onEvent({
      type: 'subagent.progress',
      session_id: 's1',
      payload: { subagent_id: 'sa-live-01', task_index: 0, input_tokens: 1200, output_tokens: 340 }
    } as any)

    const s = getTurnState().subagents.find(x => x.id === 'sa-live-01')
    expect(s?.inputTokens).toBe(1200)
    expect(s?.outputTokens).toBe(340)
    // A usage-only frame must NOT inject an empty note.
    expect(s?.notes).toEqual([])
  })

  it('still drops a text-less progress frame that carries no usage', () => {
    const ctx = buildCtx()
    const onEvent = createGatewayEventHandler(ctx)

    onEvent({ type: 'subagent.start', session_id: 's1', payload: { goal: 'g', subagent_id: 'sa-live-02', task_index: 0 } } as any)
    onEvent({ type: 'subagent.progress', session_id: 's1', payload: { subagent_id: 'sa-live-02', task_index: 0 } } as any)

    const s = getTurnState().subagents.find(x => x.id === 'sa-live-02')
    expect(s?.notes).toEqual([])
    expect(s?.inputTokens).toBeUndefined()
  })

  it('keeps a live roster row metric-less while its snapshot recorded no window', () => {
    // Synthetic live roster rows exactly as the progress/complete events leave
    // them after upsertSubagent: inputTokens/outputTokens on a running child,
    // NO final-context window. TOKEN NEW-METRIC ROUND (2026-12-26): the cell's
    // metric (output + final context) needs the window component. LIVE-TOKEN
    // ROUND (2026-12-27, owner GO): the snapshot's RUNNING counters can now
    // supply it mid-execution (pinned in agentTracker.test.ts and the pane
    // test below) — until one lands (this row; an older gateway), the honest
    // '—' remains (never an invented number).
    const roster = [progress({ id: 'sa-live-03', inputTokens: 1200, outputTokens: 340 })]
    const merged = mergeAgentTrackerRows([], roster, [], 'sid-a')

    expect(merged[0]?.tokens).toBeUndefined()
  })

  it('keeps the honest unknown for a roster row with no recorded usage', () => {
    const roster = [progress({ id: 'sa-live-04' })]
    const merged = mergeAgentTrackerRows([], roster, [], 'sid-a')

    expect(merged[0]?.tokens).toBeUndefined()
  })

  it('renders the honest — on a running row whose snapshot recorded no window', async () => {
    patchUiState({ statusBar: 'top' })
    // Production shape: the delegation feed carries the batch row AND the
    // roster carries the live child (the progress events' shape after
    // upsertSubagent). The live child covers the batch row, so the merged
    // list renders the child row.
    // TOKEN NEW-METRIC ROUND (2026-12-26): the running row's billing totals
    // (1,540) are NOT the cell's metric anymore — the metric needs the
    // final-context window. LIVE-TOKEN ROUND (2026-12-27, owner GO): this
    // row's snapshot recorded no window yet, so the cell renders the honest
    // '—' (the next test pins the live climb once one lands). The old '1.5k'
    // billing render is gone (round report).
    patchTurnState({
      subagents: [progress({ id: 'sa-live-05', delegationId: 'deleg_live', inputTokens: 1200, outputTokens: 340 })]
    })
    $agentTracker.set({ rows: [row({ delegation_id: 'deleg_live', goal: 'Live job' })], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top', cols: 80 })
    await flushEffects()

    const out = getOutput()
    expect(out).toContain('—') // the running row's token cell: honest unknown
    expect(out).not.toContain('1.5k') // the billing total never renders again
    instance.unmount()
    instance.cleanup()
  })

  it('renders the LIVE climbing count on a running row once the snapshot carries the window', async () => {
    patchUiState({ statusBar: 'top' })
    // LIVE-TOKEN ROUND (2026-12-27): the subagent.list snapshot now carries the
    // child's RUNNING counters. output 340 + the child's current final-context
    // window 50,000 = 50,340 → the cell climbs to '50k' (fmtTokens(50_340))
    // mid-execution instead of rendering '—' until the delegation settles.
    patchTurnState({
      subagents: [progress({ id: 'sa-live-06', delegationId: 'deleg_live', outputTokens: 340, finalContextTokens: 50_000 })]
    })
    $agentTracker.set({ rows: [row({ delegation_id: 'deleg_live', goal: 'Live job' })], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top', cols: 80 })
    await flushEffects()

    const out = getOutput()
    expect(out).toContain('50k') // the live climb: 340 + 50,000 = 50,340
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// Ask #3: the token cell shifts LEFT (no dead gap before it).
// ---------------------------------------------------------------------------

describe('ask #3: token cell shifted left', () => {
  it('left-aligns the token value — it starts right after the separator', () => {
    const layout = agentTrackerRowLayout(120)
    const parts = layoutAgentTrackerRow(
      { title: 'T', chip: 'a1b2', elapsed: '5m', tokens: '8.4k', pct: '—', dlv: '✓', verdict: null, stale: false },
      layout
    )

    // The value begins immediately after ' · ' (the OLD build right-aligned in
    // an 11-wide field, leaving a 7-space gap before the value).
    expect(parts.suffix).toContain(' · 8.4k')
    expect(parts.suffix).not.toContain('·        8.4k')
  })

  it('shrinks the token field to fit real totals and adds the pct field', () => {
    // '70587k' (the largest observed total) + 'stale?' fit 7; 11 was dead space.
    expect(AGENT_TOKENS_FIELD).toBe(7)
    expect(AGENT_PCT_FIELD).toBe(4)
  })
})

// ---------------------------------------------------------------------------
// Ask #4: the row-menu key legend is REMOVED (owner order).
// ---------------------------------------------------------------------------

describe('ask #4: row-menu key legend removed', () => {
  it('renders the menu with BOTH options and NO legend line', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ delegation_id: 'deleg_menu01' })], fetchedAt: Date.now() })
    const { getOutput, instance, stdout } = mountPane({ at: 'top' })
    await flushEffects()

    findClickables(stdout)[1]!._eventHandlers.onClick!({}) // open the row menu
    await flushEffects()
    const out = getOutput()

    // The option set is UNCHANGED: view + kill, nothing added, nothing removed.
    expect(out).toContain('View transcript')
    expect(out).toContain('Kill agent')
    expect(out.indexOf('View transcript')).toBeLessThan(out.indexOf('Kill agent'))

    // The legend is GONE (owner order 2026-12-26: "remove the key at the
    // bottom. the esc close . click select. just want view transcript and
    // kill agent"). Esc still closes/disarms; clicks still confirm — the menu
    // just stops spelling it out.
    expect(out).not.toContain('esc close')
    expect(out).not.toContain('click select')
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// Ask #5 (P1 view-transcript-jump rewire, 2026-12-27): 'view' JUMPS STRAIGHT
// to the child's live transcript in the DEDICATED overlay; the /agents deep
// link is now the FALLBACK for the one honest remainder (an active/queued
// batch whose children have not reported yet) and stays for /agents-internal
// navigation (decision D1). P2 (view-transcript-jump): cross-session rows
// jump to the dispatching session, and settled/dead batches with no child
// left open the honest unavailable state — never fabricated content.
// ---------------------------------------------------------------------------

describe('ask #5: view transcript deep-links to the agent tail', () => {
  const openMenuAndView = async (stdout: PassThrough): Promise<void> => {
    findClickables(stdout)[1]!._eventHandlers.onClick!({}) // open the row menu
    await flushEffects()
    const clickables = findClickables(stdout)
    expect(clickables).toHaveLength(4) // header, row, view, kill
    clickables[2]!._eventHandlers.onClick!({}) // View transcript
    await flushEffects()
  }

  it('a roster row jumps straight to the dedicated overlay (P1)', async () => {
    patchUiState({ statusBar: 'top', sid: 'view-sid-1' })
    $agentTracker.set({
      rows: [row({ delegation_id: 'sa-view-01', kind: 'subagent', origin_session: '' })],
      fetchedAt: Date.now()
    })
    const { instance, stdout } = mountPane({ at: 'top' })
    await flushEffects()
    await openMenuAndView(stdout)

    const overlay = getOverlayState()
    // P1: the dedicated overlay opens on the child — NO /agents detour.
    // origin_session '' falls back to the attached session's sid.
    expect(overlay.agentTranscript).toEqual({ goal: 'Build the thing', sid: 'view-sid-1', subagentId: 'sa-view-01' })
    expect(overlay.agents).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('a delegation row jumps to its live child transcript (P1)', async () => {
    const SID = 'view-sid'
    patchUiState({ statusBar: 'top', sid: SID })
    // A settled child still in the roster: the delegation row renders (the
    // child is not IN_FLIGHT, so it does not cover the batch) and 'view'
    // resolves to it — the overlay can show its final transcript.
    patchTurnState({ subagents: [progress({ id: 'sa-child-01', delegationId: 'deleg_view', status: 'completed' })] })
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_view', kind: 'delegation', goal: 'Batch job' })],
      fetchedAt: Date.now()
    })
    const { instance, stdout } = mountPane({ at: 'top' })
    await flushEffects()
    await openMenuAndView(stdout)

    const overlay = getOverlayState()
    // P1: the batch's roster child resolves to a LOCAL target — the dedicated
    // overlay opens on it (settled children included: the tail serves the
    // child's final log), no /agents detour.
    expect(overlay.agentTranscript).toEqual({ goal: 'Batch job', sid: SID, subagentId: 'sa-child-01' })
    expect(overlay.agents).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('a delegation row with no roster child falls back to the /agents list', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_lonely', kind: 'delegation', goal: 'Lonely batch' })],
      fetchedAt: Date.now()
    })
    const { instance, stdout } = mountPane({ at: 'top' })
    await flushEffects()
    await openMenuAndView(stdout)

    const overlay = getOverlayState()
    // P1/P2: an ACTIVE batch with no child yet keeps the ask #5 /agents
    // fallback — the children may still report, so claiming 'unavailable'
    // now would be the dishonest direction (settled rows are the P2
    // unavailable pins below).
    expect(overlay.agentTranscript).toBe(null)
    expect(overlay.agents).toBe(true)
    expect(overlay.agentsTailTarget).toBe(null)
    instance.unmount()
    instance.cleanup()
  })

  it('a CROSS-session roster row jumps to the dispatching session (P2)', async () => {
    patchUiState({ statusBar: 'top', sid: 'my-sid' })
    $agentTracker.set({
      rows: [row({ delegation_id: 'sa-cross-01', kind: 'subagent', origin_session: 'other-sid', goal: 'Cross-session' })],
      fetchedAt: Date.now()
    })
    const { instance, stdout } = mountPane({ at: 'top' })
    await flushEffects()
    await openMenuAndView(stdout)

    const overlay = getOverlayState()
    // P2: the cross row JUMPS — the tail targets the ORIGIN session (the
    // dispatching session F1 stamped as the row's origin; it hosts the
    // child's live writer, the same session the cross roster poll reads).
    // A gateway refusal lands in the overlay's honest unavailable /
    // refresh-failed states — never the /agents detour.
    expect(overlay.agentTranscript).toEqual({ goal: 'Cross-session', sid: 'other-sid', subagentId: 'sa-cross-01' })
    expect(overlay.agents).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('a SETTLED delegation row with no roster child opens the honest unavailable overlay (P2)', async () => {
    patchUiState({ statusBar: 'top', sid: 'settled-sid' })
    // 0 active rows + auto-follow = the collapsed idle pane; expand so the
    // settled row renders and its menu can open (the manual override beats
    // the idle auto-collapse — resolveAgentTrackerCollapsed finding #1).
    $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 })
    // The registry forgets ended children with the record — a long-settled
    // batch has no child to name anywhere on the client (no roster entry,
    // no cross snapshot, no backfill source).
    $agentTracker.set({
      rows: [
        row({
          delegation_id: 'deleg_gone',
          kind: 'delegation',
          goal: 'Finished batch',
          state: 'completed',
          completed_at: Date.now() / 1000
        })
      ],
      fetchedAt: Date.now()
    })
    const { instance, stdout } = mountPane({ at: 'top' })
    await flushEffects()
    await openMenuAndView(stdout)

    const overlay = getOverlayState()
    // P2: NO /agents detour, NO fabricated content — the dedicated overlay
    // opens on the honest unavailable state (unavailable: true): the
    // overlay renders the message without mounting the tail at all, so a
    // settled row can never show invented transcript content.
    expect(overlay.agentTranscript).toEqual({
      goal: 'Finished batch',
      sid: 'settled-sid',
      subagentId: 'deleg_gone',
      unavailable: true
    })
    expect(overlay.agents).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('a DEAD (killed) delegation row resolves the same honest state (P2)', async () => {
    patchUiState({ statusBar: 'top', sid: 'dead-sid' })
    // Expand the idle-collapsed pane (0 active rows) — see the settled test.
    $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 })
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_dead', kind: 'delegation', goal: 'Killed batch', state: 'killed' })],
      fetchedAt: Date.now()
    })
    const { instance, stdout } = mountPane({ at: 'top' })
    await flushEffects()
    await openMenuAndView(stdout)

    const overlay = getOverlayState()
    // P2: dead is settled — the honest unavailable state, never the /agents
    // detour and never fabricated content.
    expect(overlay.agentTranscript).toEqual({
      goal: 'Killed batch',
      sid: 'dead-sid',
      subagentId: 'deleg_dead',
      unavailable: true
    })
    expect(overlay.agents).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('the overlay seeds tail mode on the targeted agent (deep-link consumed)', async () => {
    const SID = 'tail-sid'
    patchUiState({ sid: SID })
    applyAgentSnapshot(SID, {
      subagents: [
        {
          depth: 0,
          delegation_id: 'deleg_t',
          goal: 'Tail me',
          started_at: Date.now() / 1000,
          status: 'running',
          subagent_id: 'sa-tail-01',
          tool_count: 0
        }
      ],
      delegations: []
    })

    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: false })
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    let output = ''
    stdout.on('data', chunk => {
      output += chunk.toString()
    })
    const request = vi.fn(async (method: string) => {
      if (method === 'delegation.status') {
        return { paused: false, max_spawn_depth: 4 }
      }
      if (method === 'subagent.tail') {
        return { available: true, text: 'live line', truncated: false }
      }
      return null
    })

    const view = renderSync(
      React.createElement(AgentsOverlay, {
        gw: { request } as unknown as GatewayClient,
        initialTailTarget: 'sa-tail-01',
        onClose: () => {},
        t: DEFAULT_THEME
      }),
      {
        patchConsole: false,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream
      }
    )

    try {
      await vi.waitFor(() => expect(stripAnsi(output)).toContain('Live transcript'), { timeout: 2000 })
      // The tail actually polls and renders the child's transcript.
      await vi.waitFor(() => expect(stripAnsi(output)).toContain('live line'), { timeout: 2000 })
    } finally {
      view.unmount()
      view.cleanup()
    }
  })

  it('opens on the LIST without a deep link (control)', async () => {
    const SID = 'tail-sid-2'
    patchUiState({ sid: SID })
    applyAgentSnapshot(SID, {
      subagents: [
        {
          depth: 0,
          delegation_id: 'deleg_t2',
          goal: 'List me',
          started_at: Date.now() / 1000,
          status: 'running',
          subagent_id: 'sa-tail-02',
          tool_count: 0
        }
      ],
      delegations: []
    })

    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: false })
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    let output = ''
    stdout.on('data', chunk => {
      output += chunk.toString()
    })
    const request = vi.fn(async (method: string) => (method === 'delegation.status' ? { paused: false, max_spawn_depth: 4 } : null))

    const view = renderSync(
      React.createElement(AgentsOverlay, {
        gw: { request } as unknown as GatewayClient,
        onClose: () => {},
        t: DEFAULT_THEME
      }),
      {
        patchConsole: false,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream
      }
    )

    try {
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(stripAnsi(output)).not.toContain('Live transcript')
    } finally {
      view.unmount()
      view.cleanup()
    }
  })
})

// ---------------------------------------------------------------------------
// Ask #6: the percent-complete column (phase-based bands, honest unknowns).
// ---------------------------------------------------------------------------

describe('ask #6: percent-complete column', () => {
  describe('agentTrackerPhasePercent (the phase classifier)', () => {
    it('maps grounding tools to 10', () => {
      expect(agentTrackerPhasePercent(['Read File("a.ts")'])).toBe(10)
      expect(agentTrackerPhasePercent(['Search Files("x")'])).toBe(10)
      expect(agentTrackerPhasePercent(['read_file'])).toBe(10) // cross-session raw form
      expect(agentTrackerPhasePercent(['Terminal("git status")'])).toBe(10) // generic exec, no signal
    })

    it('maps building tools to 35', () => {
      expect(agentTrackerPhasePercent(['Write File("src/a.ts")'])).toBe(35)
      expect(agentTrackerPhasePercent(['Terminal("npm run build")'])).toBe(35)
      expect(agentTrackerPhasePercent(['Terminal("node ../scripts/build/tui.mjs")'])).toBe(35)
    })

    it('maps test runs to 60', () => {
      expect(agentTrackerPhasePercent(['Terminal("npx vitest run src")'])).toBe(60)
      expect(agentTrackerPhasePercent(['Terminal("pytest -q")'])).toBe(60)
      expect(agentTrackerPhasePercent(['Terminal("npm test")'])).toBe(60)
    })

    it('maps browser/evidence verification to 80', () => {
      expect(agentTrackerPhasePercent(['Browser Navigate("http://x")'])).toBe(80)
      expect(agentTrackerPhasePercent(['vision_analyze'])).toBe(80)
    })

    it('maps report writing to 95', () => {
      expect(agentTrackerPhasePercent(['Write File("the-internal-report.md")'])).toBe(95)
    })

    it('takes the MAX band across the tool window', () => {
      expect(
        agentTrackerPhasePercent(['Read File("a")', 'Write File("b.ts")', 'Terminal("npx vitest run")'])
      ).toBe(60)
    })

    it('stays unknown with no tools or no signal (never fakes precision)', () => {
      expect(agentTrackerPhasePercent([])).toBeUndefined()
      expect(agentTrackerPhasePercent(['Todo Write("x")'])).toBeUndefined()
    })
  })

  describe('merge stamping', () => {
    it('estimates a live roster row from its tool window', () => {
      const roster = [progress({ id: 'sa-p1', tools: ['Read File("a.ts")', 'Write File("b.ts")', 'Terminal("npx vitest run")'] })]
      const merged = mergeAgentTrackerRows([], roster, [], 'sid-a')

      expect(merged[0]?.percent).toBe(60) // testing band wins the max
    })

    it('reads 0% on a queued roster row', () => {
      const roster = [progress({ id: 'sa-p2', status: 'queued' })]
      const merged = mergeAgentTrackerRows([], roster, [], 'sid-a')

      expect(merged[0]?.percent).toBe(0)
    })

    it('leaves a running roster row unknown when its window has no phase signal', () => {
      const roster = [progress({ id: 'sa-p3' })]
      const merged = mergeAgentTrackerRows([], roster, [], 'sid-a')

      expect(merged[0]?.percent).toBeUndefined()
    })

    it('reads 100% on settled delegation rows', () => {
      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_done', state: 'completed' })], [], [], '')

      expect(merged[0]?.percent).toBe(100)
    })

    it('reads 0% on queued delegation rows', () => {
      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_q', state: 'queued' })], [], [], '')

      expect(merged[0]?.percent).toBe(0)
    })

    it('leaves an active delegation row without a live-child signal unknown', () => {
      // An uncovered ACTIVE delegation has no live children (they would
      // suppress it) — the honest estimate is '—', never a fabricated number.
      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_a', state: 'running' })], [], [], '')

      expect(merged[0]?.percent).toBeUndefined()
    })

    // Dead-percent fix (owner field report, 2026-12-27): the old trailing
    // `: 100` caught EVERY non-queued, non-active state — completed AND
    // failed/killed/cancelled/error/stopped/interrupted alike — so a dead
    // agent printed '100%'. PCT-FIX ROUND (owner q1, 2026-12-27, verbatim
    // "0% if 10% is not completed"): completed stays 100; a dead settled
    // state now shows the HIGHER of its real phase signals (the wire tool
    // window the gateway joins from the durable tool_trace, or the in-session
    // freeze), floored at 0 — a young death with no signal reads the 0%
    // young-death floor, never '—' and never 100.
    it('reads 0% (the young-death floor, never — or 100%) on dead settled rows: failed/killed/cancelled/error/stopped/interrupted', () => {
      const states = ['failed', 'killed', 'cancelled', 'error', 'stopped', 'interrupted']
      const percents = states.map(
        state => mergeAgentTrackerRows([row({ delegation_id: 'deleg_dead', state })], [], [], '')[0]?.percent
      )

      expect(percents).toEqual(states.map(() => 0))
    })

    it('still reads 100% on a completed row — the dead fix spares completed', () => {
      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_done_z', state: 'completed' })], [], [], '')

      expect(merged[0]?.percent).toBe(100)
    })

    it('phase-bands a dead row that carries a tool window (the seam) — never 100', () => {
      // PCT-FIX ROUND: the wire NOW carries a tool window (DelegationRow.tools,
      // joined from the durable tool_trace) — this seam is the live path. The
      // relayed preview form classifies to its last real band (capped under
      // 100 by construction) instead of '—'.
      const dead = {
        ...row({ delegation_id: 'deleg_dead_t', state: 'killed' }),
        tools: ['Read File("a.ts")', 'Write File("b.ts")']
      }
      const merged = mergeAgentTrackerRows([dead], [], [], '')

      expect(merged[0]?.percent).toBe(35) // building band — never 100 for a dead agent
    })

    it('phase-bands a dead row carrying the GATEWAY tool window (bare tool names, the PCT-FIX join)', () => {
      // The gateway joins the durable tool_trace's DISTINCT tool names onto
      // dead feed rows (DelegationRow.tools) — raw names, the cross-session
      // form the classifier reads (underscores normalize to spaces). read_file
      // → grounding, write_file → building; the MAX (35) is the peak reached.
      const dead = {
        ...row({ delegation_id: 'deleg_dead_gw', state: 'error' }),
        tools: ['read_file', 'write_file']
      }
      const merged = mergeAgentTrackerRows([dead], [], [], '')

      expect(merged[0]?.percent).toBe(35)
    })

    it('reads the 0% young-death floor for a dead row with no tools and no freeze (the owner 30s case)', () => {
      // Owner's screenshot: a 30s death before the first tool — no phase ever
      // existed, no freeze. q1: "0% if 10% is not completed" → 0%, never '—'.
      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_young', state: 'error' })], [], [], '')

      expect(merged[0]?.percent).toBe(0)
    })
  })

  // TERMINATION-TIME ROUND (owner ask 2026-12-27 ~03:38 ET: "the failed/
  // terminated agent doesnt have its termination time or percent sho[w]") —
  // the PCT half. The in-session freeze: while a delegated child is LIVE its
  // real phase band is recorded per delegation (MONOTONIC — the 02:40
  // mergeMonotonicTokens pattern extended to the percent column); when the
  // child dies the roster drops it and the dead feed row reads the freeze
  // back instead of dropping to the honest '—'. IN-SESSION-ONLY: a delegation
  // that died before this session ever watched it climb freezes NOTHING —
  // no backfill source, never an invented number.
  describe('termination-time round: the in-session pct freeze', () => {
    it('reads the frozen band back on a dead row the session watched climb', () => {
      // The child climbs to the testing band while live...
      const live = [progress({ id: 'sa-f1', delegationId: 'deleg_f1', tools: ['Read File("a.ts")', 'Write File("b.ts")', 'Terminal("npx vitest run")'] })]
      mergeAgentTrackerRows([], live, [], 'sid-a')
      // ...then dies: the roster drops it, the feed row goes dead.
      const merged = mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_f1', state: 'error', completed_at: Date.now() / 1000 })],
        [], [], 'sid-a')

      expect(merged[0]?.percent).toBe(60) // the frozen testing band — never '—', never 100
    })

    it('never rolls the frozen percent back (monotonic — the 02:40 pattern)', () => {
      const high = [progress({ id: 'sa-f2', delegationId: 'deleg_f2', tools: ['Terminal("npx vitest run")'] })]
      mergeAgentTrackerRows([], high, [], 'sid-a') // testing: 60
      const low = [progress({ id: 'sa-f2', delegationId: 'deleg_f2', tools: ['Read File("a.ts")'] })]
      mergeAgentTrackerRows([], low, [], 'sid-a') // window slid: grounding 10 — must NOT roll back

      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_f2', state: 'killed' })], [], [], 'sid-a')

      expect(merged[0]?.percent).toBe(60)
    })

    it('freezes the queued 0% when a queued delegation is cancelled before running', () => {
      const queued = [progress({ id: 'sa-f3', delegationId: 'deleg_f3', status: 'queued' })]
      mergeAgentTrackerRows([], queued, [], 'sid-a') // queued rows read 0%

      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_f3', state: 'cancelled' })], [], [], 'sid-a')

      expect(merged[0]?.percent).toBe(0) // its last real value — honest, not fabricated
    })

    it('shows the 0% floor for a delegation never observed live (no backfill, no invented number)', () => {
      // A child WITHOUT a delegation id cannot correlate to a feed row — it
      // feeds the freeze nothing. The dead row then reads the 0% young-death
      // floor (owner q1: "0% if 10% is not completed") — never '—', never an
      // invented climb.
      const orphan = [progress({ id: 'sa-f4', tools: ['Terminal("npx vitest run")'] })]
      mergeAgentTrackerRows([], orphan, [], 'sid-a')

      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_f4', state: 'error' })], [], [], 'sid-a')

      expect(merged[0]?.percent).toBe(0)
    })

    it('freezes cross-session children too (the cross feed rides the same freeze)', () => {
      const cross = [{ sid: 'sid-b', progress: progress({ id: 'sa-f5', delegationId: 'deleg_f5', tools: ['Write File("b.ts")'] }) }]
      mergeAgentTrackerRows([], [], cross, 'sid-a')

      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_f5', state: 'interrupted' })], [], [], 'sid-a')

      expect(merged[0]?.percent).toBe(35) // building band
    })

    it('clears the freeze on reset (a reset must never resurrect a dead number)', () => {
      const live = [progress({ id: 'sa-f6', delegationId: 'deleg_f6', tools: ['Terminal("npx vitest run")'] })]
      mergeAgentTrackerRows([], live, [], 'sid-a')
      resetAgentTracker()

      const merged = mergeAgentTrackerRows([row({ delegation_id: 'deleg_f6', state: 'error' })], [], [], 'sid-a')

      expect(merged[0]?.percent).toBe(0) // the frozen 60 is gone — the 0% floor, not a resurrected number
    })
  })

  // WORK-METRIC RECALIBRATION ROUND (owner 2026-12-29, verbatim: "Agent
  // viewer Work metric needs to be re-evaluated, because currently the work
  // tends to spend most of its time in the 10% section while advancing through
  // the other sections quickly."). The re-evaluation measured the plateau in
  // real transcripts (58 runs replayed): 52% of pooled wall-time displays the
  // grounding band and 71% of calls classify to it. The fix: a monotonic
  // per-child ratchet (store) + an exploration-budget ramp over the plateau
  // (pane) — constants and provenance in lib/agentTrackerRow.ts.
  describe('work-metric recalibration (owner 2026-12-29)', () => {
    it('ramps the grounding plateau over the exploration budget (10 -> 34)', () => {
      expect(agentTrackerWorkPercent({ state: 'running', band: 10, elapsedSec: 0 })).toBe(10)
      expect(agentTrackerWorkPercent({ state: 'running', band: 10, elapsedSec: 90 })).toBe(16)
      expect(agentTrackerWorkPercent({ state: 'running', band: 10, elapsedSec: 180 })).toBe(22)
      expect(agentTrackerWorkPercent({ state: 'running', band: 10, elapsedSec: 360 })).toBe(34)
      // Capped: the ramp never outruns the building milestone (35).
      expect(agentTrackerWorkPercent({ state: 'running', band: 10, elapsedSec: 9999 })).toBe(34)
    })

    it('the ratchet wins: a slid window never rolls the Work cell back', () => {
      // The child reached testing (60); the current window is all grounding.
      expect(agentTrackerWorkPercent({ state: 'running', band: 10, ratchet: 60, elapsedSec: 999 })).toBe(60)
    })

    it('passes real milestones and the 0 floor through untouched', () => {
      expect(agentTrackerWorkPercent({ state: 'running', band: 35, elapsedSec: 9999 })).toBe(35)
      expect(agentTrackerWorkPercent({ state: 'running', band: 95, elapsedSec: 5 })).toBe(95)
      expect(agentTrackerWorkPercent({ state: 'queued', band: 0, elapsedSec: 9999 })).toBe(0)
    })

    it('stays the honest undefined with no signal at all', () => {
      expect(agentTrackerWorkPercent({ state: 'running', band: undefined })).toBeUndefined()
    })

    it('never ramps a DEAD row (a frozen band is history) or a missing elapsed', () => {
      expect(agentTrackerWorkPercent({ state: 'killed', band: 10, elapsedSec: 9999 })).toBe(10)
      expect(agentTrackerWorkPercent({ state: 'running', band: 10 })).toBe(10)
    })

    it('the merge stamps the monotonic per-child ratchet on live rows', () => {
      const high = [progress({ id: 'sa-w1', tools: ['Terminal("npx vitest run")'] })]
      const m1 = mergeAgentTrackerRows([], high, [], 'sid-a')
      expect(m1[0]?.workRatchet).toBe(60)
      // The window slides to grounding: the band reads 10, the ratchet holds 60.
      const low = [progress({ id: 'sa-w1', tools: ['Read File("a.ts")'] })]
      const m2 = mergeAgentTrackerRows([], low, [], 'sid-a')
      expect(m2[0]?.percent).toBe(10)
      expect(m2[0]?.workRatchet).toBe(60)
    })

    it('records nothing for a queued child and clears on reset', () => {
      const q = [progress({ id: 'sa-w2', status: 'queued' })]
      const mq = mergeAgentTrackerRows([], q, [], 'sid-a')
      expect(mq[0]?.workRatchet).toBeUndefined()

      const live = [progress({ id: 'sa-w3', tools: ['Terminal("npx vitest run")'] })]
      mergeAgentTrackerRows([], live, [], 'sid-a') // ratchet 60
      resetAgentTracker()
      const after = [progress({ id: 'sa-w3', tools: ['Read File("a.ts")'] })]
      const ma = mergeAgentTrackerRows([], after, [], 'sid-a')
      expect(ma[0]?.workRatchet).toBe(10) // the 60 is gone — re-recorded from the current band
    })
  })

  describe('pane rendering', () => {
    it('renders the estimate on a live row and 100% on a settled row', async () => {
      patchUiState({ statusBar: 'top' })
      patchTurnState({
        subagents: [progress({ id: 'sa-p4', goal: 'Phase probe', tools: ['Read File("a.ts")'] })]
      })
      $agentTracker.set({
        rows: [row({ delegation_id: 'deleg_p5', state: 'completed', delivery_state: 'delivered', goal: 'Done probe' })],
        fetchedAt: Date.now()
      })
      const { getOutput, instance } = mountPane({ at: 'top', cols: 80 })
      await flushEffects()
      const out = getOutput()

      expect(out).toContain('10%') // the live row's grounding estimate
      expect(out).toContain('100%') // the settled row
      instance.unmount()
      instance.cleanup()
    })

    it('ramps the grounding plateau on a live row (owner 2026-12-29)', async () => {
      patchUiState({ statusBar: 'top' })
      $agentTracker.set({
        rows: [row({ delegation_id: 'deleg_ramp', state: 'running', percent: 10, dispatched_at: (Date.now() - 3 * MIN) / 1000, goal: 'Ramp probe' })],
        fetchedAt: Date.now()
      })
      const { getOutput, instance } = mountPane({ at: 'top', cols: 80 })
      await flushEffects()

      // 3 minutes into the grounding plateau (budget 360s): the Work cell
      // reads 10 + 24 x (180/360) = 22% — the plateau MOVES.
      expect(getOutput()).toContain('22%')
      instance.unmount()
      instance.cleanup()
    })

    it('renders — on a row with no honest estimate', async () => {
      patchUiState({ statusBar: 'top' })
      $agentTracker.set({
        rows: [row({ delegation_id: 'deleg_p6', state: 'running', goal: 'No signal probe' })],
        fetchedAt: Date.now()
      })
      const { getOutput, instance } = mountPane({ at: 'top', cols: 80 })
      await flushEffects()

      // The pct cell exists (FULL tier) but carries the honest em-dash.
      expect(getOutput()).toContain('—')
      instance.unmount()
      instance.cleanup()
    })

    it('renders 0% not 100% on a dead row (owner symptom: killed agents printed 100%)', async () => {
      patchUiState({ statusBar: 'top' })
      $agentTracker.set({
        rows: [
          row({ delegation_id: 'deleg_live_r', state: 'running', goal: 'Keep the pane open' }),
          row({ delegation_id: 'deleg_dead_r', state: 'killed', goal: 'Dead probe' })
        ],
        fetchedAt: Date.now()
      })
      $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 0 })
      const { getOutput, instance } = mountPane({ at: 'top', cols: 80 })
      await flushEffects()
      const out = getOutput()

      // The dead row renders (the live row keeps the pane expanded) and its
      // pct cell carries the 0% young-death floor (owner q1) — never '100%'
      // for an agent that died before finishing.
      expect(out).toContain('Dead probe')
      expect(out).toContain('0%')
      expect(out).not.toContain('100%')
      instance.unmount()
      instance.cleanup()
    })

    it('paints the TERMINATION clock on a dead row carrying its stamp (owner ask)', async () => {
      // TERMINATION-TIME ROUND (owner ask 2026-12-27 ~03:38 ET): a dead row's
      // wire completed_at IS its termination stamp (the settle write stamps
      // every terminal state) — the eta slot paints it in the SAME 12-hour
      // format completed rows use for arrival. No stamp → blank (no invented
      // time); that half is pinned in agentTrackerEta.test.tsx.
      patchUiState({ statusBar: 'top' })
      const d = new Date()
      d.setHours(21, 47, 0, 0) // 9:47 PM local — the owner's verbatim example
      $agentTracker.set({
        rows: [
          row({ delegation_id: 'deleg_live_t', state: 'running', goal: 'Keep the pane open' }),
          row({ delegation_id: 'deleg_dead_t2', state: 'error', goal: 'Terminated probe', completed_at: d.getTime() / 1000 })
        ],
        fetchedAt: Date.now()
      })
      $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 0 })
      const { getOutput, instance } = mountPane({ at: 'top', cols: 80 })
      await flushEffects()
      const out = getOutput()

      expect(out).toContain('Terminated probe')
      expect(out).toContain('9:47 PM') // the termination clock rides the eta slot
      instance.unmount()
      instance.cleanup()
    })
  })
})