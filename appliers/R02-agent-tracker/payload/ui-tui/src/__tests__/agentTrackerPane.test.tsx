import { PassThrough } from 'stream'

import { renderSync, useInput } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import instances from '../../packages/hermes-ink/src/ink/instances.js'
import { renderSync as renderSyncSource } from '../../packages/hermes-ink/src/ink/root.js'
import { applyAgentSnapshot, applyCrossSessionSnapshot, resetCrossSessionSnapshots } from '../app/agentRoster.js'
import {
  $agentTracker,
  $agentTrackerMenu,
  $agentTrackerNow,
  $agentTrackerView,
  _resetAgentTrackerPolling,
  type AgentTrackerRow,
  armAgentTrackerMenuKill,
  buildAgentTrackerLaunchViewState,
  getAgentTrackerView,
  openAgentTrackerMenu,
  resetAgentTracker,
  resetAgentTrackerView,
  selectAgentTrackerMenuOption,
  toggleAgentTrackerCollapsed
} from '../app/agentTrackerStore.js'
import { patchDelegationState, resetDelegationState } from '../app/delegationStore.js'
import { GatewayProvider } from '../app/gatewayContext.js'
import type { GatewayServices } from '../app/interfaces.js'
import { $overlayState, patchOverlayState, resetOverlayState } from '../app/overlayStore.js'
import { patchTurnState, resetTurnState } from '../app/turnStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { agentTrackerActiveSegmentSpan, AgentTrackerPane } from '../components/AgentTrackerPane.js'
import type { SubagentProgress } from '../types.js'

// Local patch contract (2026-12-23, agent-tracker + agent-viewer-fixes): the pane
// renders above the footer at BOTH statusBar positions, returns null when the
// store is empty or the bar is off, dims stale running rows with a "stale?"
// marker — and (agent-viewer-fixes) collapses/expands with counts, scrolls with
// the mouse wheel (consuming the notch so the transcript never scrolls
// underneath), sections rows [queued] → [active] → [old] with the ACTIVE view as
// the default, ticks elapsed off the local 1s atom, and carries a 4-char chip
// instead of the long origin-session id. Fails on stock code: the component does
// not exist upstream. Specs: the-internal-agent-tracker-spec.md and
// the-internal-agent-viewer-fixes-spec.md (quality gate 5).
//
// LOCAL PATCH (agent-tracker-expand-fix, 2026-12-23): findings #1/#2 contracts
// (manual expand stays open at 0 active; the SGR wheel channel LOCKS at the
// list boundaries), addendum #1's 6-row stack, and addendum #2's row-granularity
// parity — the roster (useAgentRoster, the official agents page's source) merges
// into the ONE row model: fan-out children render individually, the covered
// batch row is suppressed and returns once the children clear, running rows
// lead, and the merged count drives the collapse resolve.

const MIN = 60_000

// SGR mouse wheel sequences (parse-keypress: wheel up = 64, wheel down = 65).
// agent-viewer-fixes item 1 (scroll surface-priority): the notch now carries
// the pointer's 1-indexed col;row and the framework hit-tests it against the
// rendered tree, so a wheel test scrolls the pane ONLY when the pointer is
// over it. These sequences aim at col 5, row 1 — inside the pane's header row
// in every fixture below (the pane always renders at the top of the test
// viewport, and its header is the widest row).
const WHEEL_DOWN = '\x1b[<65;5;1M'
const WHEEL_UP = '\x1b[<64;5;1M'
// Pointer NOT over the pane (row 10 — the pane is only a couple of rows tall
// in these fixtures): the routed dispatch misses it, the notch stays
// unconsumed and falls through to the coordinate-less broadcast. The pane must
// NOT scroll — one gesture, one surface (the original double-scroll bug,
// inverted).
const WHEEL_REMOTE_DOWN = '\x1b[<65;10;10M'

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

const completedRow = (id: string, goal: string, over: Partial<AgentTrackerRow> = {}): AgentTrackerRow =>
  row({
    delegation_id: id,
    goal,
    state: 'completed',
    delivery_state: 'delivered',
    dispatched_at: (Date.now() - 30 * MIN) / 1000,
    completed_at: (Date.now() - 25 * MIN) / 1000,
    updated_at: (Date.now() - 25 * MIN) / 1000,
    ...over
  })

// The fake gateway is deliberately NON-canonical: the pane's mount effect starts
// the singleton poller, and a legacy transport keeps it from spending RPCs or
// touching the store — the test fully controls the store contents.
const services = {
  gw: { isCanonical: false, request: async () => null },
  rpc: async () => null
} as unknown as GatewayServices

const flushEffects = async () => {
  // Same wait as toolTrailCollapsedDefault.test.tsx: passive effects + the
  // re-render they trigger need a few macrotask turns before the next frame.
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

// A second useInput listener mounted AFTER the pane. The pane's listener
// registers first (tree order), so anything the pane CONSUMES via
// stopImmediatePropagation never reaches this spy — that is the item-2
// "non-conflicting" guarantee, observed directly through the ink emitter.
const spySeen: string[] = []
function WheelSpy() {
  useInput((_ch, key) => {
    if (key.wheelUp) {
      spySeen.push('up')
    }
    if (key.wheelDown) {
      spySeen.push('down')
    }
  })
  return null
}

// Backlog item 3(b): a useInput listener mounted AFTER the pane that records
// EVERY keypress it receives (the WheelSpy pattern, widened). In the real app
// the composer's TextInput registers downstream of the pane (tree order:
// pane-top → TextInput → pane-bottom → global handler) and the prompt input is
// focused whenever the popup is open — so a key the pane does NOT consume
// reaches the prompt input. The spy observes exactly that channel: a spy-seen
// key means the prompt received it.
const keySeen: string[] = []
function KeySpy() {
  useInput((ch, key) => {
    if (key.downArrow) {
      keySeen.push('down')
    } else if (key.upArrow) {
      keySeen.push('up')
    } else if (key.return) {
      keySeen.push('enter')
    } else if (ch) {
      keySeen.push(ch)
    }
  })
  return null
}

type Mounted = {
  getOutput: () => string
  resetOutput: () => void
  instance: { unmount: () => void; cleanup: () => void }
  stdin: PassThrough
  stdout: PassThrough
}

const mountPane = (props: {
  at: 'bottom' | 'top'
  cols?: number
  nativeMode?: boolean
  sourceSide?: boolean
  withSpy?: boolean
  // Backlog item 3(b): mount the KeySpy after the pane (the prompt-channel
  // observer — see the KeySpy comment above).
  withKeySpy?: boolean
  // Item 1 (pass-3): the terminate-popup tests capture the gateway RPCs the
  // Kill option fires — an optional recording transport replaces the inert fake.
  services?: GatewayServices
}): Mounted => {
  const stdout = new PassThrough()
  // isTTY + stubs are REQUIRED now: the pane calls useInput, whose layout
  // effect calls setRawMode(true) — App.handleSetRawMode THROWS on a non-TTY
  // stdin (canonicalPickerDelete.test.tsx pattern).
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  const stderr = new PassThrough()
  let output = ''

  Object.assign(stdout, { columns: 80, isTTY: false, rows: 24 })
  Object.assign(stderr, { isTTY: false })
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const pane = React.createElement(AgentTrackerPane, {
    at: props.at,
    cols: props.cols ?? 80,
    nativeMode: props.nativeMode ?? false
  })
  const children = props.withSpy
    ? React.createElement(React.Fragment, null, pane, React.createElement(WheelSpy))
    : props.withKeySpy
      ? React.createElement(React.Fragment, null, pane, React.createElement(KeySpy))
      : pane

  const render = props.sourceSide ? renderSyncSource : renderSync
  const instance = render(
    React.createElement(GatewayProvider, { value: props.services ?? services, children }),
    {
      patchConsole: false,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    }
  )

  return {
    getOutput: () => stripAnsi(output),
    // Ink writes frame DIFFS: clear the buffer before asserting on what a
    // state change ADDS or REMOVES (canonicalPickerDelete does out.text = '').
    resetOutput: () => {
      output = ''
    },
    instance: instance as unknown as Mounted['instance'],
    stdin,
    stdout
  }
}

// Find the pane's clickable header Boxes through the ink instances registry
// (toolTrailCollapsedDefault pattern — the bundle's module map does not export
// `instances`, hence the source-side import).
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

beforeEach(() => {
  resetUiState()
  resetOverlayState()
  resetAgentTrackerView()
  spySeen.length = 0
  keySeen.length = 0
  _resetAgentTrackerPolling()
})

afterEach(() => {
  _resetAgentTrackerPolling()
  resetAgentTracker()
  resetUiState()
  resetOverlayState()
})

describe('agent-tracker pane', () => {
  it('renders nothing when the store is empty (agentsPanel :90-92 rule)', async () => {
    patchUiState({ statusBar: 'top' })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    expect(getOutput()).not.toContain('agents')
    instance.unmount()
    instance.cleanup()
  })

  it('renders rows above the footer at statusBar=top', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [row({ goal: 'Alpha mission', delivery_state: 'delivered' })],
      fetchedAt: Date.now()
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // Item 1 header: glyph + counts.
    expect(out).toContain('▾ ⚑ agents · 1 active · 0 old')
    expect(out).toContain('Alpha mission')
    // Item 6 (pane3): the chip is the origin-session short id tail.
    expect(out).toContain('8765')
    expect(out).not.toContain('64f5')
    expect(out).not.toContain('dlv:') // F3: the dlv cell is removed (no delivery token renders)
    expect(out).not.toContain('stale?')
    instance.unmount()
    instance.cleanup()
  })

  it('renders at statusBar=bottom for the bottom slot only', async () => {
    patchUiState({ statusBar: 'bottom' })
    $agentTracker.set({ rows: [row({ goal: 'Beta mission' })], fetchedAt: Date.now() })

    const top = mountPane({ at: 'top' })
    await flushEffects()
    expect(top.getOutput()).not.toContain('agents') // wrong slot for this bar position
    top.instance.unmount()
    top.instance.cleanup()

    const bottom = mountPane({ at: 'bottom' })
    await flushEffects()
    expect(bottom.getOutput()).toContain('Beta mission')
    expect(bottom.getOutput()).not.toContain('dlv:') // F3: the dlv cell is removed
    bottom.instance.unmount()
    bottom.instance.cleanup()
  })

  it('stays hidden when the owner turns the status bar off', async () => {
    patchUiState({ statusBar: 'off' })
    $agentTracker.set({ rows: [row()], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    expect(getOutput()).not.toContain('agents')
    instance.unmount()
    instance.cleanup()
  })

  it('marks a stale running row and pages past the cap with a position indicator', async () => {
    patchUiState({ statusBar: 'top' })
    const stale = row({
      delegation_id: 'deleg_stale',
      goal: 'Zombie worker',
      updated_at: (Date.now() - 11 * MIN) / 1000,
      transcript_paths: ['D:/nowhere.log'],
      log_mtime_ms: Date.now() - 11 * MIN
    })
    const many = Array.from({ length: 14 }, (_, i) =>
      row({ delegation_id: `deleg_m${i}`, goal: `Mission ${i}` })
    )
    $agentTracker.set({ rows: [stale, ...many], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    expect(out).toContain('stale?')
    expect(out).toContain('Zombie worker')
    // agent-viewer-fixes item 2 + expand-fix addendum #1: the old "(+3 more)"
    // cut is replaced by scroll + position indicator. 15 active rows → the
    // expanded stack shows at most AGENT_TRACKER_MAX_ROWS (6), the rest behind
    // the scroll.
    expect(out).toContain('1-6/15')
    expect(out).not.toContain('(+3 more)')
    instance.unmount()
    instance.cleanup()
  })

  it('survives native mode: only the top slot renders', async () => {
    patchUiState({ statusBar: 'bottom' }) // native mode ignores the bar position
    $agentTracker.set({ rows: [row({ goal: 'Gamma mission' })], fetchedAt: Date.now() })

    const top = mountPane({ at: 'top', nativeMode: true })
    await flushEffects()
    expect(top.getOutput()).toContain('Gamma mission')
    top.instance.unmount()
    top.instance.cleanup()

    const bottom = mountPane({ at: 'bottom', nativeMode: true })
    await flushEffects()
    expect(bottom.getOutput()).not.toContain('agents')
    bottom.instance.unmount()
    bottom.instance.cleanup()
  })
})

describe('agent-viewer-fixes pane: collapse + counts (item 1)', () => {
  it('auto-collapses at zero active rows, auto-expands when one arrives', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [completedRow('deleg_old01', 'Old work')], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // Collapsed header still shows the counts; rows are hidden.
    expect(out).toContain('▸ ⚑ agents · 0 active · 1 old')
    expect(out).not.toContain('Old work')

    // A running row arrives → auto-follow expands (no manual override yet).
    $agentTracker.set({
      rows: [row({ goal: 'Running work' }), completedRow('deleg_old01', 'Old work')],
      fetchedAt: Date.now()
    })
    await flushEffects()
    await vi.waitFor(() => expect(getOutput()).toContain('▾ ⚑ agents · 1 active · 1 old'))
    expect(getOutput()).toContain('Running work')
    instance.unmount()
    instance.cleanup()
  })

  it('the manual override wins over auto-follow for the session', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTrackerView.set({ manualCollapsed: true, scrollOffset: 0 })
    $agentTracker.set({ rows: [row({ goal: 'Build the thing' })], fetchedAt: Date.now() })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // One active row exists, but the owner manually collapsed: ▸ wins, rows hidden.
    expect(out).toContain('▸ ⚑ agents · 1 active · 0 old')
    expect(out).not.toContain('Build the thing')
    instance.unmount()
    instance.cleanup()
  })

  it('finding #1: a manual expand STAYS open at zero active (the override is checked first)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [row({ goal: 'Running work' }), completedRow('deleg_old01', 'Old work')],
      fetchedAt: Date.now()
    })
    const { getOutput, resetOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    expect(getOutput()).toContain('▾ ⚑ agents · 1 active · 1 old')

    // Collapse, then re-expand by hand — the session override is now a manual
    // EXPAND while agents are still active.
    let clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({})
    await vi.waitFor(() => expect(getOutput()).toContain('▸ ⚑ agents'))
    resetOutput()
    clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({})
    await vi.waitFor(() => expect(getOutput()).toContain('▾ ⚑ agents'))
    expect(getAgentTrackerView().manualCollapsed).toBe(false)

    // The last agent settles → the active count hits 0. Finding #1: the
    // override is checked BEFORE the idle rule — the manual expand STAYS and
    // the old-agent list becomes reachable at idle ("when no agents are live i
    // cannot expand the agents list to see old agents" is FIXED). The
    // >0→0 re-arm edge (poller row-sync) re-arms auto-follow for the NEXT
    // active→0 — pinned store-side in agentTracker.test.ts; this test drives
    // the store directly, so it pins the RESOLVE precedence.
    resetOutput()
    $agentTracker.set({ rows: [completedRow('deleg_old01', 'Old work')], fetchedAt: Date.now() })
    await flushEffects()
    await vi.waitFor(() => expect(getOutput()).toContain('▾ ⚑ agents · 0 active · 1 old'))
    // Expanded at 0 active: the settled row is now VISIBLE (idle browsing).
    expect(getOutput()).toContain('Old work')
    expect(getOutput()).not.toContain('Running work')
    instance.unmount()
    instance.cleanup()
  })

  it('mouse click on the header toggles collapse and becomes the session override', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Build the thing' })], fetchedAt: Date.now() })
    // Source-side render: the `instances` registry (how the test reaches the
    // rendered DOM's _eventHandlers) is not exported by the bundle.
    const { getOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    expect(getOutput()).toContain('▾ ⚑ agents · 1 active · 0 old')

    let clickables = findClickables(stdout)
    // Item 1 (pass-3): the header Box AND one Box per rendered row carry onClick
    // (the row click opens the terminate popup). The header leads the walk order.
    expect(clickables).toHaveLength(2) // header + the single row
    clickables[0]!._eventHandlers.onClick!({})
    await vi.waitFor(() => expect(getOutput()).toContain('▸ ⚑ agents'))
    expect(getAgentTrackerView().manualCollapsed).toBe(true)

    // Click again → expands; the override flips back.
    clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({})
    await vi.waitFor(() => expect(getOutput()).toContain('▾ ⚑ agents'))
    expect(getAgentTrackerView().manualCollapsed).toBe(false)
    instance.unmount()
    instance.cleanup()
  })
})

describe('agent-viewer-fixes pane: wheel scroll (item 2)', () => {
  const scrollableRows = (): AgentTrackerRow[] => [
    row({ goal: 'Alpha mission' }),
    ...Array.from({ length: 14 }, (_, i) =>
      completedRow(`deleg_old${i}`, `Old work ${i}`)
    )
  ]

  it('wheel down scrolls the row list and moves the position indicator', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: scrollableRows(), fetchedAt: Date.now() })
    const { getOutput, instance, stdin } = mountPane({ at: 'top', withSpy: true })
    await flushEffects()
    // pane2 window model: offset-0 shows the FULL stack with actives leading —
    // 1 active + 14 old, window = 6 → "1-6/15", leading old rows visible.
    expect(getOutput()).toContain('1-6/15')
    expect(getOutput()).toContain('Old work 0')

    stdin.write(WHEEL_DOWN)
    await vi.waitFor(() => expect(getAgentTrackerView().scrollOffset).toBe(1))
    await flushEffects()
    // offset 1 → window of MAX_ROWS (6) from row 2 → "2-7/15", old rows visible.
    await vi.waitFor(() => expect(getOutput()).toContain('2-7/15'))
    expect(getOutput()).toContain('Old work 1')
    instance.unmount()
    instance.cleanup()
  })

  it('item 1: a wheel notch outside the pane never scrolls it; it falls through', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: scrollableRows(), fetchedAt: Date.now() })
    const { instance, stdin } = mountPane({ at: 'top', withSpy: true })
    await flushEffects()

    // Pointer over the transcript area (row 10), NOT over the pane: the
    // hit-test misses the pane, the notch stays unconsumed, the broadcast
    // reaches the spy — and the pane's scrollOffset stays put. Under the old
    // broadcast-everywhere model this gesture scrolled BOTH surfaces.
    stdin.write(WHEEL_REMOTE_DOWN)
    await vi.waitFor(() => expect(spySeen).toEqual(['down']))
    expect(getAgentTrackerView().scrollOffset).toBe(0)

    // The same gesture aimed AT the pane scrolls it: surface-priority works
    // both ways — only the pane under the pointer scrolls.
    stdin.write(WHEEL_DOWN)
    await vi.waitFor(() => expect(getAgentTrackerView().scrollOffset).toBe(1))
    expect(spySeen).toEqual(['down']) // the consumed notch was never broadcast
    instance.unmount()
    instance.cleanup()
  })

  it('a consumed notch never reaches later listeners; boundaries LOCK (finding #2)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: scrollableRows(), fetchedAt: Date.now() })
    const { instance, stdin } = mountPane({ at: 'top', withSpy: true })
    await flushEffects()

    // Consumed notches (offset moved): the spy sees NOTHING — the transcript
    // scroll handler downstream would behave the same way.
    stdin.write(WHEEL_DOWN)
    await vi.waitFor(() => expect(getAgentTrackerView().scrollOffset).toBe(1))
    stdin.write(WHEEL_UP)
    await vi.waitFor(() => expect(getAgentTrackerView().scrollOffset).toBe(0))
    await flushEffects()
    expect(spySeen).toEqual([])

    // Finding #2 (WHEEL BOUNDARY LOCK): at the TOP boundary the offset does not
    // move — but on the SGR hit-test channel the pane OWNS the wheel while the
    // pointer is over it: the boundary notch is CONSUMED (clamped no-op), NOT
    // released to the transcript. The list LOCKS at that end ("lock the list
    // at the newest/oldest end instead"). The legacy coordinate-less channel
    // keeps consume-on-move (pinned by the useInput path's own tests).
    stdin.write(WHEEL_UP)
    await flushEffects()
    expect(spySeen).toEqual([]) // the boundary notch was consumed, not broadcast
    expect(getAgentTrackerView().scrollOffset).toBe(0) // clamped at the top

    // The same lock at the BOTTOM boundary: park at maxOffset (15 rows, window
    // of 6 → maxOffset 9), then keep wheeling down — the list stays at the end,
    // the transcript never moves.
    $agentTrackerView.set({ ...getAgentTrackerView(), scrollOffset: 9 })
    stdin.write(WHEEL_DOWN)
    await flushEffects()
    expect(spySeen).toEqual([]) // bottom boundary: consumed
    expect(getAgentTrackerView().scrollOffset).toBe(9) // clamped at the bottom
    instance.unmount()
    instance.cleanup()
  })

  it('a collapsed pane ignores the wheel and lets it fall through', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [completedRow('deleg_old01', 'Old work')], fetchedAt: Date.now() })
    const { instance, stdin } = mountPane({ at: 'top', withSpy: true })
    await flushEffects()

    stdin.write(WHEEL_DOWN)
    await flushEffects()
    expect(getAgentTrackerView().scrollOffset).toBe(0) // no scroll while collapsed
    expect(spySeen).toEqual(['down']) // fell through to the transcript
    instance.unmount()
    instance.cleanup()
  })

  it('a blocking overlay owns the wheel while open ($isBlocked guard)', async () => {
    patchUiState({ statusBar: 'top' })
    patchOverlayState({ agents: true })
    $agentTracker.set({ rows: scrollableRows(), fetchedAt: Date.now() })
    const { instance, stdin } = mountPane({ at: 'top', withSpy: true })
    await flushEffects()

    stdin.write(WHEEL_DOWN)
    await flushEffects()
    expect(getAgentTrackerView().scrollOffset).toBe(0) // the pane yielded
    expect(spySeen).toEqual(['down']) // the overlay's handlers keep the event
    instance.unmount()
    instance.cleanup()
  })
})

describe('agent-viewer-fixes pane: sections + default view (items 3+5)', () => {
  it('default view shows the full stack with queued/active leading (pane2)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [
        completedRow('deleg_old01', 'Old work'),
        row({ delegation_id: 'deleg_run01', goal: 'Running work' }),
        // Synthetic queued-ish state: the delegation runtime has NO queued state
        // today (DelegationState enum), so this pins the forward-compatible
        // sectioning only — no queue feed is fabricated (item 5 finding).
        row({ delegation_id: 'deleg_que01', goal: 'Queued work', state: 'queued' })
      ],
      fetchedAt: Date.now()
    })
    const { getOutput, instance } = mountPane({ at: 'top', withSpy: true })
    await flushEffects()
    const out = getOutput()
    // Header counts: queued+active = 2 "active" (the live section), 1 old.
    expect(out).toContain('▾ ⚑ agents · 2 active · 1 old')
    // pane2 window model: a 3-row set fits the offset-0 window whole — queued
    // FIRST, active second, old third, all visible without scrolling.
    expect(out).toContain('Queued work')
    expect(out).toContain('Running work')
    expect(out).toContain('Old work')
    expect(out.indexOf('Queued work')).toBeLessThan(out.indexOf('Running work'))
    expect(out.indexOf('Running work')).toBeLessThan(out.indexOf('Old work'))
    // Item 2 (pass-3, TOKEN-USAGE COLUMN): the settled row's cell carries its
    // TOTAL token usage — '—' when none is recorded. The redundant status-text
    // token is GONE (it duplicated the left status glyphs).
    expect(out).toContain('—')
    expect(out).not.toContain('completed')
    instance.unmount()
    instance.cleanup()
  })
})

describe('agent-viewer-fixes pane: live elapsed (item 4)', () => {
  it('ticks running rows off the 1s atom; settled rows keep their frozen value', async () => {
    patchUiState({ statusBar: 'top' })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    // Kill the poller singleton so $agentTrackerNow is DETERMINISTIC. The
    // ticker arms LAZILY (only via a poll syncing active rows); this pane's
    // non-canonical gw never syncs, so nothing was ever armed — the reset is
    // belt-and-braces and the atom below is driven by hand.
    _resetAgentTrackerPolling()

    const NOW = Date.now()
    $agentTracker.set({
      rows: [
        row({ delegation_id: 'deleg_tick01', goal: 'Ticking row', dispatched_at: (NOW - 5 * MIN) / 1000 }),
        row({ delegation_id: 'deleg_tick02', goal: 'Second row', dispatched_at: (NOW - 2 * MIN) / 1000 }),
        // Settled: dispatched 13m ago, completed 5m ago → FROZEN at 8m. The 8m
        // value is unreachable for the ticking rows (5m/2m, or 6m/3m after the
        // tick below), so "8m present" can only ever mean the frozen row.
        completedRow('deleg_froz01', 'Frozen row', {
          dispatched_at: (NOW - 13 * MIN) / 1000,
          completed_at: (NOW - 5 * MIN) / 1000,
          // Item 2 (pass-3): the frozen row carries a token total — the cell
          // renders '8.4k' (fmtTokens), proving per-row usage at pane level.
          tokens: 8421
        })
      ],
      fetchedAt: NOW
    })
    $agentTrackerNow.set(NOW)
    await flushEffects()
    // pane2 window model: a 3-row set fits the offset-0 window whole — the
    // settled row shares the window with the ticking rows; its frozen 8m is
    // visible from the start (no scroll needed to reach it).
    expect(getOutput()).toContain('5m')
    expect(getOutput()).toContain('2m')
    expect(getOutput()).not.toContain('· 0s')
    expect(getOutput()).toContain('8m')
    // Item 2 (pass-3): the settled row's cell carries its token total ('8.4k');
    // the running rows carry no recorded usage ('—'). The status text is gone.
    expect(getOutput()).toContain('8.4k')
    expect(getOutput()).not.toContain('completed')

    // A minute passes ON THE ATOM: the running rows tick (2m → 3m) — proving
    // the pane re-renders off $agentTrackerNow with zero RPCs; the settled row
    // keeps its frozen 8m (history, not a clock).
    $agentTrackerNow.set(NOW + 60_000)
    await flushEffects()
    await vi.waitFor(() => expect(getOutput()).toContain('3m'))
    expect(getOutput()).toContain('8m')
    instance.unmount()
    instance.cleanup()
  })
})

describe('agent-viewer-fixes pane: chip (item 6)', () => {
  it('renders the 4-char chip, drops the origin id, keeps the goal leading', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_745664f5', goal: 'Build the thing' })],
      fetchedAt: Date.now()
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    expect(out).toContain('8765') // the chip (origin-session tail)
    expect(out).not.toContain('745664f5') // the full delegation id is gone
    expect(out).not.toContain('abc98765') // the origin-session short id is gone
    // The truncated goal stays the LEADING element: glyph, goal, then metrics.
    expect(out.indexOf('Build the thing')).toBeGreaterThan(-1)
    expect(out.indexOf('Build the thing')).toBeLessThan(out.indexOf('8765'))
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// agent-tracker-expand-fix addendum #2 (row-granularity parity): the roster —
// the SAME source the official agents page reads (useAgentRoster →
// subagent.list/turn events) — merges into the tracker's ONE row model. A
// fan-out delegation renders N individual child rows (the covered batch row is
// suppressed), the batch row RETURNS once the children clear, running rows
// lead, and the merged count drives the collapse resolve.
// ---------------------------------------------------------------------------

describe('agent-tracker-expand-fix addendum #2: roster row-granularity parity', () => {
  const SID = 'roster-sid'

  const childSnapshot = (over: {
    delegation_id?: string
    goal?: string
    started_at?: number
    subagent_id?: string
  } = {}) => ({
    depth: 0,
    delegation_id: over.delegation_id,
    goal: over.goal ?? 'Fix the compaction hooks',
    last_tool: undefined,
    model: undefined,
    parent_id: null,
    started_at: over.started_at ?? Math.floor(Date.now() / 1000) - 300,
    status: 'running' as const,
    subagent_id: over.subagent_id ?? 'sa-0-aaa',
    tool_count: 0
  })

  beforeEach(() => {
    patchUiState({ statusBar: 'top', sid: SID })
  })

  afterEach(() => {
    // The roster atom outlives the test (module singleton): clear it so a
    // stale sid can never leak into the next file's fixtures.
    applyAgentSnapshot(null, { subagents: [], delegations: [] })
  })

  it('a fan-out renders N individual rows — the covered batch row is suppressed', async () => {
    // The owner's field case: one "2 parallel subagents: …" delegation with two
    // live children in the roster. Official parity: TWO rows (one per child),
    // never three — and the header counts the individuals.
    $agentTracker.set({
      rows: [
        row({ delegation_id: 'deleg_fan', state: 'running', goal: '2 parallel subagents: A and B' }),
        completedRow('deleg_old01', 'Old work')
      ],
      fetchedAt: Date.now()
    })
    applyAgentSnapshot(SID, {
      subagents: [
        childSnapshot({ subagent_id: 'sa-0-aaa', delegation_id: 'deleg_fan', goal: 'Fix the compaction hooks' }),
        childSnapshot({ subagent_id: 'sa-1-bbb', delegation_id: 'deleg_fan', goal: 'Implement the tracker fixes' })
      ],
      delegations: []
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // Header counts the MERGED set: 2 individual children active, 1 old.
    expect(out).toContain('▾ ⚑ agents · 2 active · 1 old')
    // The children's goals render individually — truncated to the pane's fixed
    // title column (19 at cols=80 since ask #6's pct cell joined the ladder),
    // so assert the column-respecting prefixes.
    expect(out).toContain('Fix the compaction')
    expect(out).toContain('Implement the trac')
    // The combined batch row is gone (its children ARE the rows now).
    expect(out).not.toContain('parallel subagents')
    instance.unmount()
    instance.cleanup()
  })

  it('the batch row RETURNS once the children clear (settled record, frozen elapsed)', async () => {
    $agentTracker.set({
      rows: [
        row({ delegation_id: 'deleg_fan', state: 'running', goal: 'Batch mission' }),
        completedRow('deleg_old01', 'Old work')
      ],
      fetchedAt: Date.now()
    })
    applyAgentSnapshot(SID, {
      subagents: [childSnapshot({ subagent_id: 'sa-0-aaa', delegation_id: 'deleg_fan' })],
      delegations: []
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    expect(getOutput()).toContain('▾ ⚑ agents · 1 active · 1 old')
    expect(getOutput()).not.toContain('Batch mission') // covered by the live child

    // The roster forgets ended children (the official panel's behavior): the
    // delegation feed's row reappears through the merge.
    applyAgentSnapshot(SID, { subagents: [], delegations: [] })
    await flushEffects()
    await vi.waitFor(() => expect(getOutput()).toContain('Batch mission'))
    expect(getOutput()).toContain('▾ ⚑ agents · 1 active · 1 old')
    instance.unmount()
    instance.cleanup()
  })

  it('roster children drive the collapse resolve — the merged count keeps the pane expanded', async () => {
    // The delegation feed is idle (0 active → auto-follow would collapse), but
    // a live roster child exists: the MERGED count keeps the pane expanded and
    // the child's row tops the stack (running at top — ordering itself is
    // pinned store-side in agentTracker.test.ts's merge tests).
    $agentTracker.set({ rows: [completedRow('deleg_old01', 'Old work')], fetchedAt: Date.now() })
    applyAgentSnapshot(SID, {
      subagents: [childSnapshot({ subagent_id: 'sa-0-live', goal: 'Live roster child' })],
      delegations: []
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // Expanded off the MERGED count (1 roster child active). pane2 window
    // model: the 2-row set fits the offset-0 window whole — the live child
    // leads and the old row shares the window (running-at-top ordering).
    expect(out).toContain('▾ ⚑ agents · 1 active · 1 old')
    expect(out).toContain('Live roster child')
    expect(out).toContain('Old work')
    expect(out.indexOf('Live roster child')).toBeLessThan(out.indexOf('Old work'))
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// LOCAL PATCH (agent-tracker-individual-rows, 2026-12-23): cross-session roster
// in the pane. Owner decision: parallel/fan-out sub-agents ALWAYS render as
// individual rows — regardless of which session dispatched them or which
// session the TUI is attached to. The cross snapshots (keyed by dispatching
// session id) feed useCrossSessionRoster → mergeAgentTrackerRows: individual
// rows lead, covered batches suppress CROSS-session, the origin chip shows the
// dispatching session, and an empty/failed poll leaves the delegation feed's
// batch row rendering exactly as today (fallback).
// ---------------------------------------------------------------------------

describe('agent-tracker-individual-rows: cross-session roster (pane)', () => {
  const SID = 'attached-sid'
  // A realistic dispatching-session id: the chip must render its tail ('4321'),
  // not the subagent-id tail the empty-origin fallback would use.
  const OTHER = 'agent:main:local:dm:local-feedface4321'

  const childSnapshot = (over: {
    delegation_id?: string
    goal?: string
    started_at?: number
    subagent_id?: string
  } = {}) => ({
    depth: 0,
    delegation_id: over.delegation_id,
    goal: over.goal ?? 'Fix the compaction hooks',
    last_tool: undefined,
    model: undefined,
    parent_id: null,
    started_at: over.started_at ?? Math.floor(Date.now() / 1000) - 300,
    status: 'running' as const,
    subagent_id: over.subagent_id ?? 'sa-0-aaa',
    tool_count: 0
  })

  beforeEach(() => {
    patchUiState({ statusBar: 'top', sid: SID })
  })

  afterEach(() => {
    // Both roster atoms are module singletons: clear them so state can never
    // leak into the next test/file.
    applyAgentSnapshot(null, { subagents: [], delegations: [] })
    resetCrossSessionSnapshots()
  })

  it('(a)+(b) children of a NON-attached session render individually — the covered batch row suppresses cross-session', async () => {
    // The owner's field case: session OTHER fanned out two children. The TUI is
    // attached to SID. The delegation feed carries the batch row for OTHER's
    // fan-out — it must give way to the two individual rows.
    $agentTracker.set({
      rows: [
        row({ delegation_id: 'deleg_fan', state: 'running', goal: '2 parallel subagents: A and B' }),
        completedRow('deleg_old01', 'Old work')
      ],
      fetchedAt: Date.now()
    })
    applyCrossSessionSnapshot(OTHER, {
      subagents: [
        childSnapshot({ subagent_id: 'sa-0-aaa', delegation_id: 'deleg_fan', goal: 'Fix the compaction hooks' }),
        childSnapshot({ subagent_id: 'sa-1-bbb', delegation_id: 'deleg_fan', goal: 'Implement the tracker fixes' })
      ],
      delegations: []
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // Header counts the MERGED set: 2 individual children active, 1 old.
    expect(out).toContain('▾ ⚑ agents · 2 active · 1 old')
    // The children's goals render individually (19-char title column at
    // cols=80 since ask #6's pct cell joined the ladder).
    expect(out).toContain('Fix the compaction')
    expect(out).toContain('Implement the trac')
    // The combined batch row is gone — suppression works across sessions.
    expect(out).not.toContain('parallel subagents')
    instance.unmount()
    instance.cleanup()
  })

  it('(c) a repeated identical cross poll does not duplicate rows', async () => {
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_fan', state: 'running', goal: 'Batch mission' })],
      fetchedAt: Date.now()
    })
    const snap = {
      subagents: [
        childSnapshot({ subagent_id: 'sa-0-aaa', delegation_id: 'deleg_fan', goal: 'Fix the compaction hooks' }),
        childSnapshot({ subagent_id: 'sa-1-bbb', delegation_id: 'deleg_fan', goal: 'Implement the tracker fixes' })
      ],
      delegations: []
    }
    applyCrossSessionSnapshot(OTHER, snap)
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    expect(getOutput()).toContain('▾ ⚑ agents · 2 active · 0 old')

    // The 1.5s refresh re-polls the same session with unchanged data: the
    // snapshot store change-detects (no atom write), and the merge dedupes by
    // subagent id — the count stays 2, never 4.
    applyCrossSessionSnapshot(OTHER, structuredClone(snap))
    await flushEffects()
    const out = getOutput()
    expect(out).toContain('▾ ⚑ agents · 2 active · 0 old')
    expect(out).not.toContain('4 active')
    instance.unmount()
    instance.cleanup()
  })

  it('(d) with no cross roster the batch row renders EXACTLY as today (fallback)', async () => {
    // A session whose poll failed (4001 / transport) or returned nothing
    // contributes no children — the delegation feed's batch row is the record.
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_fan', state: 'running', goal: 'Batch mission' })],
      fetchedAt: Date.now()
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    expect(out).toContain('▾ ⚑ agents · 1 active · 0 old')
    expect(out).toContain('Batch mission')
    instance.unmount()
    instance.cleanup()
  })

  it('(e) the origin chip shows the DISPATCHING session, not the subagent-id tail', async () => {
    // Race-attribution fix (brief race-attribution-fix-brief-2026-12-28.md item 1c):
    // the merge now lets the durable feed refresh the chip when the registration
    // has MOVED (feed tail != stamp tail -> feed wins; pinned in
    // agentTracker.test.ts 'race-attribution fix'). This pane test pins the
    // CONSISTENT case: the feed row's origin IS the dispatching session OTHER,
    // so the tails match and the stamp survives byte-identical. (Pre-fix the
    // fixture left the feed row on the default origin — internally inconsistent
    // with the cross snapshot's source session.)
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_fan', state: 'running', goal: 'Batch mission', origin_session: OTHER })],
      fetchedAt: Date.now()
    })
    applyCrossSessionSnapshot(OTHER, {
      subagents: [childSnapshot({ subagent_id: 'sa-0-aaa', delegation_id: 'deleg_fan', goal: 'Fix the compaction hooks' })],
      delegations: []
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // The row came from session OTHER: the chip is the origin-session tail.
    expect(out).toContain('4321')
    // The covered batch row is suppressed; the child row leads.
    expect(out).not.toContain('Batch mission')
    expect(out).toContain('Fix the compaction')
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// LOCAL PATCH (agent-tracker-active-only, owner request 2026-12-23): the
// ACTIVE-ONLY viewer mode. Click the header's 'N active' SEGMENT → the pane
// shows header + ACTIVE rows only (no old rows); click ANYWHERE ELSE on the
// header → exit to the FULL list; a second segment click returns to the
// previous collapsed/expanded mode; the header COUNTS never change with the
// mode (spec 6); the wheel range in the mode excludes old rows (spec 7).
// The store-side pins (mode lifecycle, toggle clears, poller-edge survival)
// live in agentTracker.test.ts's active-only describe.
//
// Frame-diff note: the harness renders with stdout.isTTY=false, so LogUpdate
// writes the FULL frame on every render — after resetOutput + a state change,
// the buffer holds the current complete frame, making "the old rows are GONE"
// and "the header is UNCHANGED" directly assertable.
// ---------------------------------------------------------------------------

describe('agent-tracker-active-only: segment clicks + mode rendering (owner request 2026-12-23)', () => {
  // 2 active + 2 old = 4 rows: under the 6-row cap in EVERY mode, so the
  // position indicator is absent in both and the header is byte-identical
  // across modes (spec 6's pin).
  const mixedRows = (): AgentTrackerRow[] => [
    row({ delegation_id: 'deleg_a1', goal: 'Active mission one' }),
    row({ delegation_id: 'deleg_a2', goal: 'Active mission two' }),
    completedRow('deleg_o1', 'Old work one'),
    completedRow('deleg_o2', 'Old work two')
  ]

  // The roster atoms are module singletons — clear them so no stale sid leaks
  // into (or out of) these fixtures (the roster describes' pattern).
  beforeEach(() => {
    applyAgentSnapshot(null, { subagents: [], delegations: [] })
    resetCrossSessionSnapshots()
  })

  afterEach(() => {
    applyAgentSnapshot(null, { subagents: [], delegations: [] })
    resetCrossSessionSnapshots()
  })

  it('(a) clicking the N-active segment renders header + ACTIVE rows only (spec 1)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: mixedRows(), fetchedAt: Date.now() })
    const { getOutput, resetOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    // Baseline (full frame): counts + both sections visible.
    expect(getOutput()).toContain('▾ ⚑ agents · 2 active · 2 old')
    expect(getOutput()).toContain('Active mission one')
    expect(getOutput()).toContain('Old work one')

    // The span comes from the pane's OWN header render layout — the exported
    // helper measures it with the renderer's width function (stringWidth), and
    // the click lands INSIDE [start, end).
    const seg = agentTrackerActiveSegmentSpan('▾', 2)
    const clickables = findClickables(stdout)
    // Item 1 (pass-3): the header Box + one Box per rendered row (4 rows here)
    // carry onClick. The header leads the walk order — the segment click below
    // targets it via localCol exactly as before; the badges (item 4) ride AFTER
    // the 'N old' count and cannot shift the measured span.
    expect(clickables).toHaveLength(5) // header + 4 rows
    resetOutput()
    clickables[0]!._eventHandlers.onClick!({ localCol: seg.start })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(true))
    await flushEffects()
    await vi.waitFor(() => {
      const out = getOutput()
      // Spec 1: the old rows are GONE — the frame no longer contains them.
      expect(out).toContain('Active mission one')
      expect(out).not.toContain('Old work one')
      expect(out).not.toContain('Old work two')
      // Spec 6: the header is UNCHANGED by the mode — same counts, same glyph.
      expect(out).toContain('▾ ⚑ agents · 2 active · 2 old')
    })
    // The store agrees: the mode is on, the collapse state untouched.
    expect(getAgentTrackerView().manualCollapsed).toBe(null)
    instance.unmount()
    instance.cleanup()
  })

  it('(b) clicking elsewhere on the header exits active-only and shows the FULL list (spec 3)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: mixedRows(), fetchedAt: Date.now() })
    const { getOutput, resetOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()

    // Enter active-only via the segment.
    const seg = agentTrackerActiveSegmentSpan('▾', 2)
    let clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({ localCol: seg.start })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(true))
    await flushEffects()

    // Click the header's GLYPH column (localCol 0 — 'elsewhere'): exit to the
    // full list.
    resetOutput()
    clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({ localCol: 0 })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(false))
    await flushEffects()
    await vi.waitFor(() => {
      const out = getOutput()
      // The FULL list is back — old rows visible again.
      expect(out).toContain('Old work one')
      expect(out).toContain('Old work two')
      expect(out).toContain('Active mission one')
      expect(out).toContain('▾ ⚑ agents · 2 active · 2 old')
    })
    // "if collapsed, expands as today" — the exit lands on expanded.
    expect(getAgentTrackerView().manualCollapsed).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('(c) a second click on the segment returns to the PREVIOUS mode (spec 2)', async () => {
    patchUiState({ statusBar: 'top' })
    // The previous mode: manually COLLAPSED — toggling the segment off must
    // return HERE, not to expanded.
    $agentTrackerView.set({ manualCollapsed: true, scrollOffset: 0 })
    $agentTracker.set({ rows: mixedRows(), fetchedAt: Date.now() })
    const { getOutput, resetOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    // Collapsed baseline: header only, no rows.
    expect(getOutput()).toContain('▸ ⚑ agents · 2 active · 2 old')
    expect(getOutput()).not.toContain('Active mission one')

    // The segment span is measured from the RENDERED glyph ('▸' collapsed).
    const segCollapsed = agentTrackerActiveSegmentSpan('▸', 2)
    let clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({ localCol: segCollapsed.start })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(true))
    await flushEffects()
    // Active-only overrides the collapse: the active rows render (the mode
    // shows rows), and manualCollapsed stays on record.
    await vi.waitFor(() => {
      const out = getOutput()
      expect(out).toContain('Active mission one')
      expect(out).not.toContain('Old work one')
    })
    expect(getAgentTrackerView().manualCollapsed).toBe(true)

    // Second click → back to the previous (collapsed) mode.
    const segOpen = agentTrackerActiveSegmentSpan('▾', 2)
    resetOutput()
    clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({ localCol: segOpen.start })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(false))
    await flushEffects()
    await vi.waitFor(() => {
      const out = getOutput()
      expect(out).toContain('▸ ⚑ agents · 2 active · 2 old')
      expect(out).not.toContain('Active mission one')
    })
    // The previous mode, on record — the segment never touched it.
    expect(getAgentTrackerView().manualCollapsed).toBe(true)
    instance.unmount()
    instance.cleanup()
  })

  it('(d) the collapse toggle clears active-only — the pane returns to the full list (spec 4)', async () => {
    patchUiState({ statusBar: 'top' })
    // Previous mode collapsed + mode on: the pane shows the active rows.
    $agentTrackerView.set({ manualCollapsed: true, scrollOffset: 0, activeOnly: true })
    $agentTracker.set({ rows: mixedRows(), fetchedAt: Date.now() })
    const { getOutput, resetOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    expect(getOutput()).toContain('Active mission one') // active-only: rows shown
    expect(getOutput()).not.toContain('Old work one') // old rows hidden

    // The toggle (the store function the keyboard path would call) keeps its
    // collapsed<->expanded meaning AND clears the mode: the override was a
    // manual COLLAPSE → the toggle expands → the FULL list renders.
    resetOutput()
    toggleAgentTrackerCollapsed(2)
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(false))
    await flushEffects()
    await vi.waitFor(() => expect(getOutput()).toContain('Old work one'))
    expect(getAgentTrackerView().manualCollapsed).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('(f) the wheel range in active-only excludes old rows (spec 7)', async () => {
    patchUiState({ statusBar: 'top' })
    // 8 active + 5 old = 13 rows: normal maxOffset 13-6 = 7; active-only
    // maxOffset 8-6 = 2 — the two ranges differ, so the clamp proves the range.
    const manyActive = Array.from({ length: 8 }, (_, i) =>
      row({ delegation_id: `deleg_a${i}`, goal: `Active mission ${i}` })
    )
    const oldRows = Array.from({ length: 5 }, (_, i) => completedRow(`deleg_o${i}`, `Old work ${i}`))
    $agentTracker.set({ rows: [...manyActive, ...oldRows], fetchedAt: Date.now() })
    const { getOutput, instance, stdin } = mountPane({ at: 'top', withSpy: true })
    await flushEffects()
    // Normal mode: the indicator rides the MERGED total ('1-6/13').
    expect(getOutput()).toContain('1-6/13')

    // Enter active-only (the same atom the segment click writes — the click
    // path itself is pinned by (a)/(c)).
    $agentTrackerView.set({ ...getAgentTrackerView(), activeOnly: true })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(true))
    await flushEffects()
    // The mode's indicator rides the ACTIVE total ('1-6/8') — old rows are
    // outside the scrolled set entirely.
    await vi.waitFor(() => expect(getOutput()).toContain('1-6/8'))

    // Wheel down to the active-only bottom: maxOffset 2 (NOT 7).
    stdin.write(WHEEL_DOWN)
    await vi.waitFor(() => expect(getAgentTrackerView().scrollOffset).toBe(1))
    stdin.write(WHEEL_DOWN)
    await vi.waitFor(() => expect(getAgentTrackerView().scrollOffset).toBe(2))
    stdin.write(WHEEL_DOWN) // clamped — the old rows are NOT in the range
    await flushEffects()
    expect(getAgentTrackerView().scrollOffset).toBe(2) // normal mode would sit at 3+
    await vi.waitFor(() => expect(getOutput()).toContain('3-8/8'))
    // Boundary lock: every notch over the pane was consumed (finding #2).
    expect(spySeen).toEqual([])
    instance.unmount()
    instance.cleanup()
  })

  it('(g) the header count text is unchanged in ALL modes (spec 6)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: mixedRows(), fetchedAt: Date.now() })
    const { getOutput, resetOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    // Mode 1 — expanded full list.
    expect(getOutput()).toContain('▾ ⚑ agents · 2 active · 2 old')

    // Mode 2 — active-only: the counts do NOT change. The frame holds the same
    // header text (full-frame render), proving the mode left it byte-identical.
    const seg = agentTrackerActiveSegmentSpan('▾', 2)
    resetOutput()
    const clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({ localCol: seg.start })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(true))
    await flushEffects()
    await vi.waitFor(() => expect(getOutput()).toContain('▾ ⚑ agents · 2 active · 2 old'))

    // Mode 3 — collapsed (the toggle): the counts ride the header here too.
    resetOutput()
    toggleAgentTrackerCollapsed(2)
    await vi.waitFor(() => expect(getOutput()).toContain('▸ ⚑ agents · 2 active · 2 old'))
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// agent-old-cap (2026-12-23, owner GO ~21:35 ET): the 'old' section's 2-day
// age cap — DISPLAY-ONLY. Spec: the-internal-agent-old-cap-spec.md (item 4:
// the hidden-count indicator). Capped rows leave the rendered stack AND the
// 'N old' count; the header says how many are hidden so the shrinking count
// never confuses. With nothing hidden the header is byte-identical.
// ---------------------------------------------------------------------------

describe('agent-old-cap pane: header hidden-count indicator', () => {
  const DAY = 24 * 60 * MIN

  const agedRow = (id: string, goal: string, daysAgo: number): AgentTrackerRow => {
    const at = (Date.now() - daysAgo * DAY) / 1000
    return completedRow(id, goal, {
      dispatched_at: at - 5 * MIN / 1000,
      completed_at: at,
      updated_at: at
    })
  }

  it('capped rows leave the stack and the header shows NO hidden count', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [
        row({ goal: 'Live mission' }),
        completedRow('deleg_fresh', 'Fresh work'),
        agedRow('deleg_cap1', 'Capped one', 3),
        agedRow('deleg_cap2', 'Capped two', 9)
      ],
      fetchedAt: Date.now()
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // 1 active + 1 old within the cap + 2 hidden by the 2d cap — the header shows NO
    // hidden count (owner decision 2026-12-23: hide them, no number in the title).
    expect(out).toContain('▾ ⚑ agents · 1 active · 1 old')
    expect(out).not.toContain('hidden (2d cap)')
    expect(out).toContain('Fresh work')
    // Capped rows are display-hidden — they never render …
    expect(out).not.toContain('Capped one')
    expect(out).not.toContain('Capped two')
    // … but the store still holds them (DISPLAY-ONLY: no data removal).
    expect($agentTracker.get().rows).toHaveLength(4)
    instance.unmount()
    instance.cleanup()
  })

  it('nothing hidden → the header carries NO cap noise (byte-identical)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [row({ goal: 'Live mission' }), completedRow('deleg_fresh', 'Fresh work')],
      fetchedAt: Date.now()
    })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    expect(out).toContain('▾ ⚑ agents · 1 active · 1 old')
    expect(out).not.toContain('hidden')
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// Item 1 (agent-terminate-spec.md, agent-viewer-pass-3): the row-click
// TERMINATE popup. Clicking an agent row opens a popup menu (VIEW + KILL,
// pass-3 order — the safe action first, Kill rightmost) anchored to it.
// Backlog item 3(b): the popup is NO LONGER key-modal — Esc closes/disarms
// and the options are clicked (3(a)); typing/arrows/Enter belong to the
// bottom prompt input + STT pipeline, and a send from it collapses the popup.
// Keyboard parity: F9 (verified unbound in the TUI) opens the menu on the
// topmost row. Kill is TWO-PRESS (pass-3 follow-up, spec §2): the FIRST
// confirm ARMS it (the label flips to 'Confirm', the menu stays open), the
// SECOND fires the gateway stop path (subagent.interrupt — the same registry
// stop delegate_task(action='stop') reaches). Esc disarms an armed menu (a
// second Esc closes); navigation disarms; the arm times out. View opens the
// /agents viewer (the Ctrl+T surface) in ONE press. The store-side helpers
// (toggle/move/option resolution/reset/arm/disarm) are pinned in
// agentTracker.test.ts.
//
// Key sequences: F9 = '\x1b[20~' (parses as keypress name 'f9'); down =
// '\x1b[B'; Enter = '\r'; a LONE ESC is HELD by the keypress tokenizer until
// the App's watchdog flushes it (the backtrackQueueEditEsc pattern — wait the
// watchdog out, then assert).
// ---------------------------------------------------------------------------

const F9 = '\x1b[20~'
const KEY_DOWN = '\x1b[B'
const KEY_UP = '\x1b[A'
const KEY_ENTER = '\r'
const KEY_ESC = '\x1b'

const flushKeys = async () => {
  // A lone ESC resolves only when the App's watchdog flushes the tokenizer —
  // wait the watchdog out (the backtrackQueueEditEsc pattern), then settle.
  await new Promise(resolve => setTimeout(resolve, 200))
  await flushEffects()
}

describe('agent-viewer-pass-3 item 1: row-click terminate popup', () => {
  it('a row click opens the popup with the option set (no key legend — ask #4)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ delegation_id: 'deleg_menu01', goal: 'Build the thing' })], fetchedAt: Date.now() })
    const { getOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    expect(getOutput()).not.toContain('Kill agent')

    // clickables[0] = the header Box; [1] = the single row (item 1).
    const clickables = findClickables(stdout)
    expect(clickables).toHaveLength(2)
    clickables[1]!._eventHandlers.onClick!({})
    await flushEffects()
    const out = getOutput()
    expect(out).toContain('Kill agent')
    expect(out).toContain('View transcript')
    // Pass-3 follow-up (spec §1): VIEW leads — the safe action starts selected
    // and Kill sits farthest from it (misclick protection).
    expect(out).toContain('❯ View transcript')
    expect(out.indexOf('View transcript')).toBeLessThan(out.indexOf('Kill agent'))
    // Ask #4 (owner order, 2026-12-26): the key legend is REMOVED — the menu
    // shows OPTIONS ONLY ("remove the key at the bottom. the esc close . click
    // select. just want view transcript and kill agent"). Esc still closes/
    // disarms; clicks still confirm — the menu just stops spelling it out.
    // (The former Backlog item 3(b) pins inverted 2026-12-26.)
    expect(out).not.toContain('esc close')
    expect(out).not.toContain('click select')
    expect(out).not.toContain('↑↓ move')
    expect($agentTrackerMenu.get()).toMatchObject({ rowId: 'deleg_menu01', index: 0 })
    instance.unmount()
    instance.cleanup()
  })

  it('clicking the SAME row again closes it; clicking another row moves it', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_m1', goal: 'First row' }), row({ delegation_id: 'deleg_m2', goal: 'Second row' })],
      fetchedAt: Date.now()
    })
    const { getOutput, resetOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    const clickables = findClickables(stdout)
    expect(clickables).toHaveLength(3) // header + 2 rows
    clickables[1]!._eventHandlers.onClick!({})
    await flushEffects()
    expect($agentTrackerMenu.get()?.rowId).toBe('deleg_m1')
    // Clicking another row MOVES the menu (one menu at a time).
    clickables[2]!._eventHandlers.onClick!({})
    await flushEffects()
    expect($agentTrackerMenu.get()?.rowId).toBe('deleg_m2')
    // Clicking the SAME row again closes it (toggle).
    clickables[2]!._eventHandlers.onClick!({})
    await flushEffects()
    expect($agentTrackerMenu.get()).toBeNull()
    // The popup's frames are already in the stream — reset before the negative
    // assertion so it pins the FINAL frame only.
    resetOutput()
    expect(getOutput()).not.toContain('Kill agent')
    instance.unmount()
    instance.cleanup()
  })

  it('F9 opens the popup on the topmost row (keyboard parity)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_top01', goal: 'Top row' }), row({ delegation_id: 'deleg_top02', goal: 'Bottom row' })],
      fetchedAt: Date.now()
    })
    const { instance, stdin } = mountPane({ at: 'top' })
    await flushEffects()
    stdin.write(F9)
    await flushEffects()
    expect($agentTrackerMenu.get()).toMatchObject({ rowId: 'deleg_top01', index: 0 })
    instance.unmount()
    instance.cleanup()
  })

  // The keyboard two-press test (Enter confirms, arrows navigate the popup) is
  // SUPERSEDED by backlog item 3(b): those keys now belong to the bottom prompt
  // input + STT pipeline. The click channel pins the two-press semantics in the
  // item 3(a) describe below, and the item 3(b) describe pins that
  // typing/arrows/Enter fall through to the prompt channel untouched.

  it('Esc closes the popup (keyboard parity, spec §3.4)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ delegation_id: 'deleg_esc01', goal: 'Esc row' })], fetchedAt: Date.now() })
    const { getOutput, resetOutput, instance, stdin } = mountPane({ at: 'top' })
    await flushEffects()
    stdin.write(F9)
    await flushEffects()
    expect($agentTrackerMenu.get()?.rowId).toBe('deleg_esc01')
    // The open frame is in the stream — reset so the post-close assertion pins
    // the FINAL frame only.
    resetOutput()
    stdin.write(KEY_ESC)
    await flushKeys()
    expect($agentTrackerMenu.get()).toBeNull()
    expect(getOutput()).not.toContain('Kill agent')
    instance.unmount()
    instance.cleanup()
  })

  it('Esc disarms the armed Kill (menu stays open); a second Esc closes (spec §2)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ delegation_id: 'deleg_arm01', goal: 'Arm row' })], fetchedAt: Date.now() })
    const { getOutput, resetOutput, instance, stdin } = mountPane({ at: 'top' })
    await flushEffects()
    // Backlog item 3(b): the keyboard confirm channel is GONE (Enter belongs
    // to the prompt) — the ARM rides the click channel, which the 3(a)
    // describe pins end-to-end. This test pins the ESC disarm itself, armed
    // through the SAME store helpers the option-click confirm routes through
    // (select + arm). The bundle-side render is required: the source-side
    // render wires clicks but not the key channel — one mount cannot pin both.
    openAgentTrackerMenu('deleg_arm01')
    selectAgentTrackerMenuOption(1) // 'kill' — the armable option
    armAgentTrackerMenuKill()
    await flushEffects()
    expect($agentTrackerMenu.get()?.armed).toBe(true)
    // Esc #1 DISARMS: the menu stays open, the label reverts to 'Kill agent'.
    resetOutput()
    stdin.write(KEY_ESC)
    await flushKeys()
    expect($agentTrackerMenu.get()).not.toBeNull()
    expect($agentTrackerMenu.get()?.armed).toBe(false)
    await vi.waitFor(() => expect(getOutput()).toContain('Kill agent'))
    // Esc #2 closes the unarmed menu (spec §3.4 parity preserved).
    resetOutput()
    stdin.write(KEY_ESC)
    await flushKeys()
    expect($agentTrackerMenu.get()).toBeNull()
    instance.unmount()
    instance.cleanup()
  })

  it('nav-away disarms the armed Kill — clicking another row moves the menu (spec §2)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({
      rows: [row({ delegation_id: 'deleg_nav01', goal: 'Nav row' }), row({ delegation_id: 'deleg_nav02', goal: 'Other row' })],
      fetchedAt: Date.now()
    })
    const { instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    // Backlog item 3(b): arrow navigation is GONE from the popup — the
    // nav-away DISARM rides the surviving channel: clicking ANOTHER row moves
    // the menu there, disarmed and still open. The store pins the mechanism
    // (agentTracker.test.ts); this pins the CLICK channel.
    let clickables = findClickables(stdout)
    clickables[1]!._eventHandlers.onClick!({}) // row 1 → popup opens
    await flushEffects()
    // Walk order with the popup on row 1: [header, row1, view, kill, row2].
    clickables = findClickables(stdout)
    clickables[clickables.length - 2]!._eventHandlers.onClick!({}) // Kill → ARM
    await flushEffects()
    expect($agentTrackerMenu.get()?.armed).toBe(true)
    clickables = findClickables(stdout)
    clickables[clickables.length - 1]!._eventHandlers.onClick!({}) // row 2 → nav-away
    await flushEffects()
    expect($agentTrackerMenu.get()).not.toBeNull() // moved, not closed
    expect($agentTrackerMenu.get()?.rowId).toBe('deleg_nav02')
    expect($agentTrackerMenu.get()?.armed).toBe(false)
    instance.unmount()
    instance.cleanup()
  })

  it('a header click closes the popup (the mode changes underneath it)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ delegation_id: 'deleg_hdr01', goal: 'Header row' })], fetchedAt: Date.now() })
    const { instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    const clickables = findClickables(stdout)
    clickables[1]!._eventHandlers.onClick!({})
    await flushEffects()
    expect($agentTrackerMenu.get()?.rowId).toBe('deleg_hdr01')
    // The header click (collapse toggle) closes the popup FIRST.
    clickables[0]!._eventHandlers.onClick!({})
    await flushEffects()
    expect($agentTrackerMenu.get()).toBeNull()
    expect(getAgentTrackerView().manualCollapsed).toBe(true)
    instance.unmount()
    instance.cleanup()
  })

  it('the popup closes when its row scrolls out of the rendered window', async () => {
    patchUiState({ statusBar: 'top' })
    // 12 rows: the offset-0 window shows rows 0-5 ('1-6/12'); maxOffset 6.
    $agentTracker.set({
      rows: Array.from({ length: 12 }, (_, i) => row({ delegation_id: `deleg_r${i}`, goal: `Row ${i}` })),
      fetchedAt: Date.now()
    })
    const { getOutput, resetOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    // Open the menu on row 5 — the LAST visible row (clickables[6]).
    const clickables = findClickables(stdout)
    clickables[6]!._eventHandlers.onClick!({})
    await flushEffects()
    expect($agentTrackerMenu.get()?.rowId).toBe('deleg_r5')
    // The open frame is in the stream — reset so the post-scroll assertion
    // pins the FINAL frame only.
    resetOutput()
    // Scroll past it: the row leaves the window → the popup closes instead of
    // lingering invisible while still consuming keys.
    $agentTrackerView.set({ ...getAgentTrackerView(), scrollOffset: 6 })
    await flushEffects()
    expect($agentTrackerMenu.get()).toBeNull()
    expect(getOutput()).not.toContain('Kill agent')
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// Item 4 (agent-viewer-pass-3): the spawn HUD badges (depth d{depth}/{maxDepth}
// + concurrency ⚡{widest}/{maxConc}{+extra}) MOVED from the appChrome footer
// into the pane title bar (owner decision ~18:38: "both badges move, nothing
// removed"). The ⚡ active>0 render condition and the warn/atCap escalation
// live on inside spawnBadgeModel.
// OWNER (~23:45 ET, token-new-metric round): the badge cluster moved AGAIN —
// from immediately-after-'· M old' to the FAR RIGHT of the header line
// ("i would prefer if these symbols appeared to the right of the agent count"
// → "Far right of the header line — right-aligned, away from the count text").
// HARD constraints, unchanged: the 'N active' segment hit-test is a PREFIX
// measurement (the alignment pad only moves what follows it), and the padded
// space is the 'elsewhere' click path. Narrow width: the badges degrade to
// adjacent-after-count — they never silently disappear.
// ---------------------------------------------------------------------------

describe('agent-viewer-pass-3 item 4: spawn badges in the title bar', () => {
  const child = (over: Partial<SubagentProgress> = {}): SubagentProgress => ({
    depth: 0,
    goal: 'Child mission',
    id: 'sa-child',
    index: 0,
    notes: [],
    parentId: null,
    status: 'running',
    taskCount: 1,
    thinking: [],
    toolCount: 0,
    tools: [],
    startedAt: Date.now() - 5 * MIN,
    ...over
  })

  afterEach(() => {
    resetDelegationState()
    resetTurnState()
  })

  it('renders the depth + concurrency badges at the FAR RIGHT of the header line', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Fan out mission' })], fetchedAt: Date.now() })
    // Two siblings + one grandchild: the tree reaches depth 2 (treeTotals adds
    // the root hop), widest level 2, 3 active (2 widest + 1 extra). The caps
    // sit far enough out that the tone stays muted (no ⚠ prefix).
    patchTurnState({
      subagents: [
        child({ id: 'sa-a', goal: 'Alpha child' }),
        child({ id: 'sa-b', goal: 'Beta child', index: 1 }),
        child({ id: 'sa-g', goal: 'Grand child', depth: 1, parentId: 'sa-a' })
      ]
    })
    patchDelegationState({ maxSpawnDepth: 4, maxConcurrentChildren: 4 })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    // OWNER (~23:45 ET, token-new-metric round): the badge cluster rides the
    // FAR RIGHT of the header line, right-aligned away from the count text.
    // The left cluster (glyph + title + counts + scroll-position) stays
    // contiguous and the hit-tested 'N active' prefix is byte-identical — the
    // segment span is a PREFIX measurement, so the alignment pad only moves
    // what follows it. NOTE: the roster IS turnState.subagents (useAgentRoster)
    // — the three patched children ALSO merge as roster rows, so the header
    // counts 3 + the tracker row = 4. CLAMP UPDATE (2026-12-29): the metric
    // labels now RENDER between the count and the badges (the vanish was the
    // bug the clamp fixed), so the far-right pin anchors on the LAST painted
    // label + the alignment pad — '0 old' adjacency is gone by design.
    const out = getOutput()
    expect(out).toContain('▾ ⚑ agents · 4 active · 0 old')
    expect(out).toContain('d2/4 ⚡2/4+1')
    // Far right: the badges trail the painted metric labels with the alignment
    // pad (gap = cols − labels − badgeWidth = 2 spaces at this width).
    expect(out).toMatch(/ETA {1,}d2\/4 ⚡2\/4\+1/)
    instance.unmount()
    instance.cleanup()
  })

  it('atCap escalates the badge set with the ⚠ prefix', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Fan out mission' })], fetchedAt: Date.now() })
    patchTurnState({
      subagents: [
        child({ id: 'sa-a', goal: 'Alpha child' }),
        child({ id: 'sa-b', goal: 'Beta child', index: 1 }),
        child({ id: 'sa-g', goal: 'Grand child', depth: 1, parentId: 'sa-a' })
      ]
    })
    // The tree's depth (2) hits the depth cap AND the widest level (2) hits
    // the concurrency cap → atCap → the ⚠ prefix, error tone.
    patchDelegationState({ maxSpawnDepth: 2, maxConcurrentChildren: 2 })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    expect(getOutput()).toContain('⚠ d2/2 ⚡2/2+1')
    // Badge-fit reconciliation (2026-12-29): at cols=80 the painted labels +
    // the atCap badge cannot share the line (66 + 1 + 14 = 81 > 80) — the
    // labels yield (degrade to '') so the badge is NEVER truncate-end-chopped
    // (pre-fix its last glyphs were clipped; the far-right pad had collapsed
    // to the single-space fallback at gap=0).
    expect(getOutput()).not.toContain('Elapsed')
    instance.unmount()
    instance.cleanup()
  })

  it('the ⚡ label keeps its active>0 render condition', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Fan out mission' })], fetchedAt: Date.now() })
    // The tree exists but NOTHING is active: the depth badge stays, the ⚡
    // label does not render (the condition the owner chose to KEEP).
    patchTurnState({
      subagents: [
        child({ id: 'sa-a', goal: 'Alpha child', status: 'completed' }),
        child({ id: 'sa-b', goal: 'Beta child', index: 1, status: 'completed' })
      ]
    })
    patchDelegationState({ maxSpawnDepth: 4, maxConcurrentChildren: 4 })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // Two leaves: the tree sits at depth 1 (the root hop).
    expect(out).toContain('d1/4')
    expect(out).not.toContain('⚡')
    instance.unmount()
    instance.cleanup()
  })

  it('the badges never shift the N-active segment hit-test', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ delegation_id: 'deleg_b1', goal: 'Badge row' })], fetchedAt: Date.now() })
    patchTurnState({ subagents: [child({ id: 'sa-a', goal: 'Alpha child' })] })
    // A single leaf: depth 1 of 2 (the root hop), widest 1 hits the cap 1 →
    // atCap → the ⚠ prefix renders alongside.
    patchDelegationState({ maxSpawnDepth: 2, maxConcurrentChildren: 1 })
    const { getOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true })
    await flushEffects()
    expect(getOutput()).toContain('⚠ d1/2 ⚡1/1')
    // The segment click still lands INSIDE the measured span with the badges
    // rendered: the hit-test is untouched. The span is measured against the
    // RENDERED active count — the patched child also merges as a roster row
    // (useAgentRoster reads turnState.subagents), so 1 roster + 1 tracker row.
    const seg = agentTrackerActiveSegmentSpan('▾', 2)
    const clickables = findClickables(stdout)
    clickables[0]!._eventHandlers.onClick!({ localCol: seg.start })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(true))
    // The padded space right of the count is the 'elsewhere' click path: while
    // active-only, a click there EXITS the mode. The pad belongs to no measured
    // segment — the badges moved to the far right without touching the span.
    clickables[0]!._eventHandlers.onClick!({ localCol: 50 })
    await vi.waitFor(() => expect(getAgentTrackerView().activeOnly).toBe(false))
    instance.unmount()
    instance.cleanup()
  })

  it('narrow width: the badges degrade to adjacent-after-count — never silently disappear', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row({ goal: 'Fan out mission' })], fetchedAt: Date.now() })
    patchTurnState({
      subagents: [
        child({ id: 'sa-a', goal: 'Alpha child' }),
        child({ id: 'sa-b', goal: 'Beta child', index: 1 }),
        child({ id: 'sa-g', goal: 'Grand child', depth: 1, parentId: 'sa-a' })
      ]
    })
    patchDelegationState({ maxSpawnDepth: 4, maxConcurrentChildren: 4 })
    // cols=40: the left cluster + the badge set + a gap space cannot
    // right-align (the pad would go negative) → the graceful degradation: the
    // badges drop back to ADJACENT-AFTER-COUNT (the pre-far-right layout)
    // instead of a negative pad or a dropped cluster. They stay rendered — a
    // degraded POSITION, never a silent disappearance (owner constraint).
    const { getOutput, instance } = mountPane({ at: 'top', cols: 40 })
    await flushEffects()
    const out = getOutput()
    // Adjacent: a SINGLE space between the count and the badges (the wide
    // test's 2+-space pad regex does not match at this width).
    expect(out).toMatch(/0 old d2\/4/)
    expect(out).toContain('d2/4') // the badges are still there — not dropped
    instance.unmount()
    instance.cleanup()
  })
})

// ---------------------------------------------------------------------------
// agent-viewer-backlog (owner field tests 2026-12-24): items 2 + 3(a).
// The roster/turn atoms are module singletons — the appended describes clear
// them so no stale sid or patched child leaks into (or out of) these fixtures
// (the active-only describe's pattern, extended with resetTurnState because
// these run AFTER the badge tests that patch turnState.subagents).
// ---------------------------------------------------------------------------
describe('agent-viewer-backlog', () => {
  beforeEach(() => {
    resetTurnState()
    applyAgentSnapshot(null, { subagents: [], delegations: [] })
    resetCrossSessionSnapshots()
  })

  afterEach(() => {
    resetTurnState()
    applyAgentSnapshot(null, { subagents: [], delegations: [] })
    resetCrossSessionSnapshots()
  })

  describe('item 2: the viewer OPENS in the ACTIVE-only view', () => {
    it('the launch state renders header + ACTIVE rows only — no range indicator', async () => {
      patchUiState({ statusBar: 'top' })
      // The LAUNCH open-state (backlog item 2): what the TUI seeds at module
      // init. The global beforeEach reset the view to the classic default —
      // this test re-seeds the launch state to pin the rendering it produces.
      $agentTrackerView.set(buildAgentTrackerLaunchViewState())
      $agentTracker.set({
        rows: [row({ delegation_id: 'deleg_launch01', goal: 'Active one' }), completedRow('deleg_old01', 'Old work one')],
        fetchedAt: Date.now()
      })
      const { getOutput, instance } = mountPane({ at: 'top', sourceSide: true })
      await flushEffects()
      const out = getOutput()
      // The ACTIVE-only header (the owner's wanted-open ref): counts + active
      // rows; the old row is GONE and the '1-6/50' range indicator never shows.
      expect(out).toContain('▾ ⚑ agents · 1 active · 1 old')
      expect(out).toContain('Active one')
      expect(out).not.toContain('Old work one')
      expect(out).not.toMatch(/\d+-\d+\/\d+/)
      instance.unmount()
      instance.cleanup()
    })
  })

  describe('item 3(a): clickable menu options (owner ~03:07 ET field test)', () => {
    it('clicking View transcript JUMPS to the dedicated overlay in ONE click and closes the menu', async () => {
      // P1 (view-transcript-jump): a LOCAL roster row resolves to the
      // dedicated transcript overlay — no /agents detour.
      patchUiState({ statusBar: 'top', sid: 'agent:main:local:dm:sess-clk01' })
      $agentTracker.set({
        rows: [
          row({
            delegation_id: 'sa-clk-view',
            kind: 'subagent',
            origin_session: 'agent:main:local:dm:sess-clk01',
            goal: 'Click view'
          })
        ],
        fetchedAt: Date.now()
      })
      const { instance, stdout } = mountPane({ at: 'top', sourceSide: true })
      await flushEffects()
      // clickables[0] = the header Box; [1] = the single row (the popup suite's
      // convention). The row click opens the menu.
      let clickables = findClickables(stdout)
      expect(clickables).toHaveLength(2)
      clickables[1]!._eventHandlers.onClick!({})
      await flushEffects()
      expect($agentTrackerMenu.get()).toMatchObject({ rowId: 'sa-clk-view', index: 0 })
      // The option Boxes join the walk AFTER the row: [header, row, view, kill].
      clickables = findClickables(stdout)
      expect(clickables).toHaveLength(4)
      clickables[2]!._eventHandlers.onClick!({}) // 'View transcript'
      await flushEffects()
      expect($overlayState.get().agentTranscript).toEqual({
        goal: 'Click view',
        sid: 'agent:main:local:dm:sess-clk01',
        subagentId: 'sa-clk-view'
      })
      expect($overlayState.get().agents).toBe(false)
      expect($agentTrackerMenu.get()).toBeNull()
      instance.unmount()
      instance.cleanup()
    })

    it('clicking Kill ARMS (label flips to Confirm, nothing fires); clicking Confirm FIRES + closes', async () => {
      patchUiState({ statusBar: 'top' })
      // A recording transport (the two-press test's pattern): the test captures
      // the exact RPC the armed Confirm fires.
      const requests: Array<{ method: string; params: unknown }> = []
      const killServices = {
        gw: {
          isCanonical: false,
          request: async (method: string, params: unknown) => {
            requests.push({ method, params })
            return null
          }
        },
        rpc: async () => null
      } as unknown as GatewayServices
      // A roster-style row (kind 'subagent'): the stop target IS the row's
      // child, dispatched by its origin session.
      $agentTracker.set({
        rows: [
          row({
            delegation_id: 'sa-clk-01',
            kind: 'subagent',
            origin_session: 'agent:main:local:dm:sess-clk01',
            goal: 'Kill me'
          })
        ],
        fetchedAt: Date.now()
      })
      const { getOutput, resetOutput, instance, stdout } = mountPane({ at: 'top', sourceSide: true, services: killServices })
      await flushEffects()
      let clickables = findClickables(stdout)
      clickables[1]!._eventHandlers.onClick!({}) // row click opens the popup
      await flushEffects()
      clickables = findClickables(stdout)
      // Kill renders LAST (misclick protection): [header, row, view, kill].
      const killOption = clickables[clickables.length - 1]!
      resetOutput()
      killOption._eventHandlers.onClick!({}) // FIRST click: ARM
      await flushEffects()
      expect($agentTrackerMenu.get()?.armed).toBe(true)
      expect($agentTrackerMenu.get()).not.toBeNull() // armed ≠ fired: menu open
      expect(requests).toHaveLength(0) // arming fires NOTHING
      await vi.waitFor(() => expect(getOutput()).toContain('Confirm'))
      expect(getOutput()).not.toContain('Kill agent') // the label flipped
      // SECOND click on the same (now 'Confirm') option: FIRE the stop + close.
      clickables = findClickables(stdout)
      const confirmOption = clickables[clickables.length - 1]!
      confirmOption._eventHandlers.onClick!({})
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      expect(requests[0]!.method).toBe('subagent.interrupt')
      expect(requests[0]!.params).toEqual({ session_id: 'agent:main:local:dm:sess-clk01', subagent_id: 'sa-clk-01' })
      expect($agentTrackerMenu.get()).toBeNull()
      instance.unmount()
      instance.cleanup()
    })

    it('clicking a different option disarms the armed Kill and fires that option', async () => {
      // P1 (view-transcript-jump): a LOCAL roster row — 'view' fires the
      // dedicated overlay (the disarm semantics are what this test pins).
      patchUiState({ statusBar: 'top', sid: 'agent:main:local:dm:sess-clk02' })
      $agentTracker.set({
        rows: [
          row({
            delegation_id: 'sa-clk-nav',
            kind: 'subagent',
            origin_session: 'agent:main:local:dm:sess-clk02',
            goal: 'Nav by click'
          })
        ],
        fetchedAt: Date.now()
      })
      const { instance, stdout } = mountPane({ at: 'top', sourceSide: true })
      await flushEffects()
      let clickables = findClickables(stdout)
      clickables[1]!._eventHandlers.onClick!({}) // row click opens the popup
      await flushEffects()
      clickables = findClickables(stdout)
      clickables[clickables.length - 1]!._eventHandlers.onClick!({}) // Kill → ARM
      await flushEffects()
      expect($agentTrackerMenu.get()?.armed).toBe(true)
      clickables = findClickables(stdout)
      clickables[2]!._eventHandlers.onClick!({}) // View → disarm + fire
      await flushEffects()
      expect($overlayState.get().agentTranscript).toEqual({
        goal: 'Nav by click',
        sid: 'agent:main:local:dm:sess-clk02',
        subagentId: 'sa-clk-nav'
      })
      expect($agentTrackerMenu.get()).toBeNull()
      instance.unmount()
      instance.cleanup()
    })
  })

  // Backlog item 3(b) (owner ~03:07 ET field test, agent-viewer-backlog.md
  // §3): AUTO-COLLAPSE ON PROMPT SEND + key yield. The popup is no longer
  // key-modal: while it is open the bottom prompt input is focused, so
  // typing/arrows/Enter belong to the prompt + STT pipeline (the pane consumes
  // NOTHING beyond Esc), and a send from the prompt field collapses the popup.
  // The send seam needs the useSubmission harness — it is pinned in
  // agentTrackerPromptCollapse.test.tsx.
  describe('item 3(b): the prompt owns the keys while the popup is open', () => {
    it('typing, arrows and Enter reach the prompt channel — the popup captures nothing beyond Esc', async () => {
      patchUiState({ statusBar: 'top' })
      // A recording transport (the two-press test's pattern): if the popup
      // still CONFIRMED on Enter, the Kill RPC or the overlay would show up.
      const requests: Array<{ method: string; params: unknown }> = []
      const killServices = {
        gw: {
          isCanonical: false,
          request: async (method: string, params: unknown) => {
            requests.push({ method, params })
            return null
          }
        },
        rpc: async () => null
      } as unknown as GatewayServices
      $agentTracker.set({
        rows: [
          row({
            delegation_id: 'sa-3b-01',
            kind: 'subagent',
            origin_session: 'agent:main:local:dm:sess-3b01',
            goal: 'Prompt-owned keys'
          })
        ],
        fetchedAt: Date.now()
      })
      const { instance, stdin } = mountPane({ at: 'top', services: killServices, withKeySpy: true })
      await flushEffects()
      // Open the popup (F9 — the keyboard OPEN path survives 3(b)).
      stdin.write(F9)
      await flushEffects()
      expect($agentTrackerMenu.get()?.rowId).toBe('sa-3b-01')

      // Every prompt-bound key falls through to the downstream channel (the
      // spy sits at the prompt input's listener position) — the popup consumes
      // NOTHING and its state never moves.
      stdin.write('x')
      await flushEffects()
      stdin.write(KEY_DOWN)
      await flushEffects()
      stdin.write(KEY_UP)
      await flushEffects()
      stdin.write(KEY_ENTER)
      await flushEffects()
      expect(keySeen).toEqual(['x', 'down', 'up', 'enter'])
      // The menu is untouched: no selection move, no arm, no confirm, no RPC.
      expect($agentTrackerMenu.get()).toMatchObject({ rowId: 'sa-3b-01', index: 0, armed: false })
      expect($overlayState.get().agents).toBe(false) // Enter did NOT confirm 'view'
      expect(requests).toHaveLength(0) // Enter did NOT arm/fire 'kill'
      instance.unmount()
      instance.cleanup()
    })

    it("Esc remains the popup's own key while the prompt owns everything else", async () => {
      patchUiState({ statusBar: 'top' })
      $agentTracker.set({ rows: [row({ delegation_id: 'deleg_3b02', goal: 'Esc coexist' })], fetchedAt: Date.now() })
      const { instance, stdin } = mountPane({ at: 'top', withKeySpy: true })
      await flushEffects()
      stdin.write(F9)
      await flushEffects()
      expect($agentTrackerMenu.get()).not.toBeNull()
      stdin.write(KEY_ESC)
      await flushKeys()
      expect($agentTrackerMenu.get()).toBeNull()
      // Esc was CONSUMED by the popup (the preserved auto-close path) — the
      // prompt channel never saw it.
      expect(keySeen).toEqual([])
      instance.unmount()
      instance.cleanup()
    })
  })
})

// ---------------------------------------------------------------------------
// INDIVIDUAL-ROWS ROUND (owner directives 2026-12-28 ~23:55 ET, fire #17;
// authority: the-internal-agent-row-individual-display-brief-2026-12-28.md
// R1-R4): the pane NEVER renders a grouped fan-out row — post-completion, the
// feed's fan-out row expands into individual per-child rows (each named by
// the child's actual goal), identical goals disambiguate, and the chips carry
// the feed's origin (the CURRENT registration — race-attribution semantics).
// ---------------------------------------------------------------------------

describe('agent-tracker individual-rows round (pane)', () => {
  const SID = 'individual-sid'

  beforeEach(() => {
    patchUiState({ statusBar: 'top', sid: SID })
  })

  afterEach(() => {
    // The roster atom outlives the test (module singleton): clear it so a
    // stale sid can never leak into the next file's fixtures.
    applyAgentSnapshot(null, { subagents: [], delegations: [] })
  })

  // A settled 2-child fan-out unit as the post-change feed ships it (record
  // goal = first child's goal; `children` carries the per-child records).
  const settledFan = (over: Partial<AgentTrackerRow> = {}): AgentTrackerRow =>
    row({
      delegation_id: 'deleg_fan',
      state: 'completed',
      delivery_state: 'delivered',
      dispatched_at: (Date.now() - 30 * MIN) / 1000,
      completed_at: (Date.now() - 25 * MIN) / 1000,
      updated_at: (Date.now() - 25 * MIN) / 1000,
      goal: 'Review the PR',
      children: [
        { task_index: 0, goal: 'Review the PR', status: 'completed' },
        { task_index: 1, goal: 'Compare approach A', status: 'completed' }
      ],
      ...over
    })

  it('a completed fan-out renders individual per-child rows — never a combined row', async () => {
    // The fire #17 field case, rendered: two agents completed under one unit;
    // the owner sees BOTH individually, named by what they actually did.
    // (Goals stay within the 19-char title column at cols=80 so the pins see
    // the full names — truncation is the layout's job, pinned elsewhere.)
    $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 }) // old-only set: manual EXPAND (auto-follow would collapse it)
    $agentTracker.set({
      rows: [
        settledFan(),
        settledFan({ delegation_id: 'deleg_b', goal: 'Draft the notes', children: [
          { task_index: 0, goal: 'Draft the notes', status: 'completed' },
          { task_index: 1, goal: 'Verify links', status: 'completed' }
        ] })
      ],
      fetchedAt: Date.now()
    })
    applyAgentSnapshot(SID, { subagents: [], delegations: [] })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    // Every child renders individually, named by its actual goal.
    expect(out).toContain('Review the PR')
    expect(out).toContain('Compare approach A')
    expect(out).toContain('Draft the notes')
    expect(out).toContain('Verify links')
    // The combined row is gone — the formula never renders, and the header
    // counts FOUR agents, not two units.
    expect(out).not.toContain('parallel subagents')
    expect(out).toContain('▾ ⚑ agents · 0 active · 4 old')
    instance.unmount()
    instance.cleanup()
  })

  it('identical child goals render distinguishably (the R4 disambiguator)', async () => {
    $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 }) // manual EXPAND (old-only set)
    $agentTracker.set({
      rows: [settledFan({ children: [
        { task_index: 0, goal: 'Audit logs', status: 'completed' },
        { task_index: 1, goal: 'Audit logs', status: 'completed' }
      ] })],
      fetchedAt: Date.now()
    })
    applyAgentSnapshot(SID, { subagents: [], delegations: [] })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    const out = getOutput()
    expect(out).toContain('Audit logs #1')
    expect(out).toContain('Audit logs #2')
    instance.unmount()
    instance.cleanup()
  })

  it('post-completion child rows carry the feed origin chip (race-attribution survives)', async () => {
    // The registration that owns the agent — the feed's CURRENT origin — is
    // the chip on every expanded child row (the feed row IS the override).
    $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 }) // manual EXPAND (old-only set)
    $agentTracker.set({
      rows: [settledFan({ origin_session: 'agent:main:local:dm:local-feedface4321' })],
      fetchedAt: Date.now()
    })
    applyAgentSnapshot(SID, { subagents: [], delegations: [] })
    const { getOutput, instance } = mountPane({ at: 'top' })
    await flushEffects()
    expect(getOutput()).toContain('4321')
    instance.unmount()
    instance.cleanup()
  })
})
