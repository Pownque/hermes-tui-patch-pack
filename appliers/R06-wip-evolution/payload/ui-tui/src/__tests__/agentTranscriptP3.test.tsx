// P3 (view-transcript-jump) regression pins — focus semantics, Esc/back
// chain consistency, steer-form coexistence with the transcript tail, and
// wheel scroll handoff. Acceptance (plan P3): "typing in the main composer
// while the overlay is open behaves as before; Esc/back chain consistent."
//
// Harness patterns: agentTranscriptOverlay.test.tsx (BUNDLE-side renderSync +
// PassThrough streams + fake gw — the pane suite's rule: the source-side
// render wires clicks but not the key channel) and agentTrackerPane.test.tsx
// (KeySpy/WheelSpy downstream listeners + the flushKeys lone-ESC watchdog).
// Every semantic pinned here SHIPPED in P1/P2 — these tests are the P3
// regression sweep, not new behavior.

import { PassThrough } from 'stream'

import { renderSync, useInput } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  $agentTracker,
  $agentTrackerMenu,
  _resetAgentTrackerPolling,
  type AgentTrackerRow,
  getAgentTrackerView,
  openAgentTrackerMenu,
  resetAgentTracker,
  resetAgentTrackerView
} from '../app/agentTrackerStore.js'
import { GatewayProvider } from '../app/gatewayContext.js'
import type { GatewayServices } from '../app/interfaces.js'
import {
  $isBlocked,
  $overlayState,
  patchOverlayState,
  resetFlowOverlays,
  resetOverlayState
} from '../app/overlayStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { AgentLiveTail, AgentSteerForm } from '../components/agentControls.js'
import { AgentTrackerPane } from '../components/AgentTrackerPane.js'
import { AgentTranscriptOverlay } from '../components/agentTranscriptOverlay.js'
import type { GatewayClient } from '../gatewayClient.js'
import { DEFAULT_THEME } from '../theme.js'

const MIN = 60_000
const KEY_ESC = '\x1b'
const F9 = '\x1b[20~'
// SGR mouse wheel sequences (parse-keypress: wheel up = 64, wheel down = 65),
// aimed at col 5, row 1 — the pane-test convention.
const WHEEL_UP = '\x1b[<64;5;1M'
const WHEEL_DOWN = '\x1b[<65;5;1M'

const flushEffects = async () => {
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const flushKeys = async () => {
  // A lone ESC resolves only when the tokenizer's watchdog flushes it — wait
  // the watchdog out (the agentTrackerPane flushKeys pattern), then settle.
  await new Promise(resolve => setTimeout(resolve, 200))
  await flushEffects()
}

// The fake gateway is deliberately NON-canonical for the pane mounts: the
// pane's mount effect starts the singleton poller, and a legacy transport
// keeps it from spending RPCs or touching the store (pane-test pattern).
const services = {
  gw: { isCanonical: false, request: async () => null },
  rpc: async () => null
} as unknown as GatewayServices

// Downstream listeners mounted AFTER the pane (tree order) — a key the pane
// does NOT consume reaches them; that is the prompt channel (the composer's
// TextInput registers downstream of the pane in the real app).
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

type Mounted = {
  getOutput: () => string
  resetOutput: () => void
  instance: { unmount: () => void; cleanup: () => void }
  stdin: PassThrough
}

const mountPane = (props: { at?: 'top' | 'bottom'; withSpy?: boolean; withKeySpy?: boolean }): Mounted => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })
  // isTTY + stubs are REQUIRED: the pane calls useInput, whose layout effect
  // calls setRawMode(true) — App.handleSetRawMode THROWS on a non-TTY stdin.
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  let output = ''
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const pane = React.createElement(AgentTrackerPane, { at: props.at ?? 'top', cols: 80, nativeMode: false })
  const children = props.withSpy
    ? React.createElement(React.Fragment, null, pane, React.createElement(WheelSpy))
    : props.withKeySpy
      ? React.createElement(React.Fragment, null, pane, React.createElement(KeySpy))
      : pane

  const instance = renderSync(React.createElement(GatewayProvider, { value: services, children }), {
    patchConsole: false,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream
  })

  return {
    getOutput: () => stripAnsi(output),
    resetOutput: () => {
      output = ''
    },
    instance: instance as unknown as Mounted['instance'],
    stdin
  }
}

const mountOverlay = (
  request: (method: string, params?: unknown) => Promise<unknown>,
  onClose = () => {},
  unavailable = false
): Mounted => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  let output = ''
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const instance = renderSync(
    React.createElement(AgentTranscriptOverlay, {
      goal: 'Jump straight here',
      gw: { request } as unknown as GatewayClient,
      onClose,
      sid: 'ov-sid',
      subagentId: 'sa-ov-01',
      t: DEFAULT_THEME,
      unavailable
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
    stdin
  }
}

const mountControls = (element: React.ReactElement): Mounted => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  let output = ''
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const instance = renderSync(element, {
    patchConsole: false,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream
  })

  return {
    getOutput: () => stripAnsi(output),
    resetOutput: () => {
      output = ''
    },
    instance: instance as unknown as Mounted['instance'],
    stdin
  }
}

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

const completedRow = (id: string, goal: string): AgentTrackerRow =>
  row({
    delegation_id: id,
    goal,
    state: 'completed',
    delivery_state: 'delivered',
    dispatched_at: (Date.now() - 30 * MIN) / 1000,
    completed_at: (Date.now() - 25 * MIN) / 1000,
    updated_at: (Date.now() - 25 * MIN) / 1000
  })

// Enough rows that the pane is scrollable (window of 6 → maxOffset 9).
const scrollableRows = (): AgentTrackerRow[] => [
  row({ goal: 'Alpha mission' }),
  ...Array.from({ length: 14 }, (_, i) => completedRow(`deleg_old${i}`, `Old work ${i}`))
]

const TRANSCRIPT_TARGET = { goal: 'Jump straight here', sid: 'ov-sid', subagentId: 'sa-ov-01' }

beforeEach(() => {
  resetUiState()
  resetOverlayState()
  resetAgentTrackerView()
  keySeen.length = 0
  spySeen.length = 0
  _resetAgentTrackerPolling()
})

afterEach(() => {
  _resetAgentTrackerPolling()
  resetAgentTracker()
  resetUiState()
  resetOverlayState()
})

describe('P3 focus semantics: the transcript overlay owns the keyboard while open', () => {
  it('agentTranscript blocks the composer path ($isBlocked) and survives turn-settlement reset', () => {
    // appLayout renders the composer input line behind `!isBlocked` — with the
    // transcript overlay open, $isBlocked is true exactly like every other
    // blocking overlay, so "typing in the main composer" keeps behaving as
    // before: the field is not on screen, and keys belong to the overlay.
    expect($isBlocked.get()).toBe(false)
    patchOverlayState({ agentTranscript: TRANSCRIPT_TARGET })
    expect($isBlocked.get()).toBe(true)
    // A turn ending must not yank the owner off the transcript they clicked
    // into (the resetFlowOverlays preserve-list).
    resetFlowOverlays()
    expect($overlayState.get().agentTranscript).toEqual(TRANSCRIPT_TARGET)
    patchOverlayState({ agentTranscript: null })
    expect($isBlocked.get()).toBe(false)
  })

  it('the row menu YIELDS while the overlay is open: any key closes it and falls through', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row()], fetchedAt: Date.now() })
    patchOverlayState({ agentTranscript: TRANSCRIPT_TARGET })
    openAgentTrackerMenu('deleg_745664f5')
    const { instance, stdin } = mountPane({ at: 'top', withKeySpy: true })
    await flushEffects()
    expect($agentTrackerMenu.get()).not.toBeNull()

    // A blocking overlay takes precedence: the menu closes on the NEXT key and
    // the pane consumes NOTHING — the key reaches the prompt channel untouched
    // (the blocked branch returns before any consumeTrackerKey).
    stdin.write('x')
    await flushEffects()
    expect($agentTrackerMenu.get()).toBeNull()
    expect(keySeen).toEqual(['x'])
    instance.unmount()
    instance.cleanup()
  })

  it('Esc closes the menu while the overlay is open (blocked branch precedes the disarm path)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: [row()], fetchedAt: Date.now() })
    patchOverlayState({ agentTranscript: TRANSCRIPT_TARGET })
    openAgentTrackerMenu('deleg_745664f5')
    const { instance, stdin } = mountPane({ at: 'top', withKeySpy: true })
    await flushEffects()

    stdin.write(KEY_ESC)
    await flushKeys()
    // The menu is gone on the first Esc even though the overlay's own Esc
    // handler also gets the yielded key in the real app (the pane does not
    // consume in the blocked branch) — one surface per keypress, no stuck menu.
    expect($agentTrackerMenu.get()).toBeNull()
    instance.unmount()
    instance.cleanup()
  })

  it('F9 is inert while the overlay is open (the wheel gate guards the popup too)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: scrollableRows(), fetchedAt: Date.now() })
    patchOverlayState({ agentTranscript: TRANSCRIPT_TARGET })
    const { instance, stdin } = mountPane({ at: 'top' })
    await flushEffects()

    stdin.write(F9)
    await flushEffects()
    // trackerWantsWheel() is false while $isBlocked — the keyboard path to the
    // popup cannot steal keys from the open overlay.
    expect($agentTrackerMenu.get()).toBeNull()
    instance.unmount()
    instance.cleanup()
  })

  it('the pane yields the wheel to the transcript overlay (one gesture, one surface)', async () => {
    patchUiState({ statusBar: 'top' })
    $agentTracker.set({ rows: scrollableRows(), fetchedAt: Date.now() })
    patchOverlayState({ agentTranscript: TRANSCRIPT_TARGET })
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

describe('P3 scroll behavior: the overlay tail scrolls on wheel notches', () => {
  it('wheel up reveals earlier transcript lines; wheel down returns to the live bottom', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `12:00:${String(i).padStart(2, '0')} assistant| line-${String(i).padStart(2, '0')}`)
    const onClose = vi.fn()
    const { getOutput, resetOutput, instance, stdin } = mountOverlay(
      async (method: string) =>
        method === 'subagent.tail' ? { available: true, text: lines.join('\n'), truncated: false } : null,
      onClose
    )

    try {
      // Sticky bottom: the live tail is in view. (The accumulated output also
      // holds pre-scroll frames, so absence checks ride on resetOutput below —
      // the pane suite's frame-diff rule.)
      await vi.waitFor(() => expect(getOutput()).toContain('line-29'), { timeout: 2000 })

      // Wheel up (3 rows per notch — TAIL_WHEEL_STEP) past the top clamp: the
      // first lines of the log scroll into view.
      resetOutput()
      for (let i = 0; i < 6; i++) {
        stdin.write(WHEEL_UP)
        await flushEffects()
      }
      expect(getOutput()).toContain('line-00')

      // Wheel down past the bottom clamp: the live tail is back in view. (No
      // absence check here: the frame diffs of a scroll-back can transiently
      // re-emit rows as they move out of the window — the pane suite's
      // diff-granularity caveat. Containment of the bottom line is the
      // behavior that matters.)
      resetOutput()
      for (let i = 0; i < 8; i++) {
        stdin.write(WHEEL_DOWN)
        await flushEffects()
      }
      expect(getOutput()).toContain('line-29')
      // Scrolling never closes the overlay.
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it("the tail's 'r' raw-view toggle coexists with the overlay's Esc binding", async () => {
    const onClose = vi.fn()
    const { getOutput, instance, stdin } = mountOverlay(
      async (method: string) =>
        method === 'subagent.tail'
          ? { available: true, text: '12:00:00 assistant| hello from the child', truncated: false }
          : null,
      onClose
    )

    try {
      await vi.waitFor(() => expect(getOutput()).toContain('hello from the child'), { timeout: 2000 })
      // Pretty view is the default: the hint offers the raw toggle.
      expect(getOutput()).toContain('r raw view')

      stdin.write('r')
      await flushEffects()
      // The toggle fired INSIDE the overlay without closing it, and the hint
      // flipped — 'r' belongs to the tail, Esc belongs to the overlay, and
      // neither fights the other (the /agents steer-form precedent).
      expect(getOutput()).toContain('r pretty view')
      expect(onClose).not.toHaveBeenCalled()

      stdin.write(KEY_ESC)
      await flushKeys()
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})

describe('P3 steer-form coexistence: AgentSteerForm back chain + typing', () => {
  const steerGw = { request: async () => ({ status: 'queued' }) } as unknown as GatewayClient

  it('Esc is BACK (onClose), typing is safe — the form never closes itself on a keypress', async () => {
    const onClose = vi.fn()
    const { getOutput, instance, stdin } = mountControls(
      React.createElement(AgentSteerForm, {
        gw: steerGw,
        sid: 'ov-sid',
        id: 'sa-ov-01',
        t: DEFAULT_THEME,
        cols: 80,
        onClose
      })
    )

    try {
      await vi.waitFor(() => expect(getOutput()).toContain('Steer sa-ov-01'), { timeout: 2000 })
      // The hint states the contract: Enter queues, Esc goes BACK (to the
      // detail view in /agents — onClose there is setMode('detail'), NOT an
      // overlay close), and the main composer draft is preserved.
      expect(getOutput()).toContain('Esc back')

      // Typing 'r' must not close the form — the focused TextInput owns
      // printable keys (the tail's raw-view toggle is a different mode).
      stdin.write('r')
      await flushEffects()
      expect(onClose).not.toHaveBeenCalled()

      // Esc is the back chain: exactly one onClose per press.
      stdin.write(KEY_ESC)
      await flushKeys()
      expect(onClose).toHaveBeenCalledTimes(1)
      stdin.write(KEY_ESC)
      await flushKeys()
      expect(onClose).toHaveBeenCalledTimes(2)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('the standalone tail toggles raw view on r and stays open (binding parity inside the overlay)', async () => {
    const { getOutput, instance, stdin } = mountControls(
      React.createElement(AgentLiveTail, {
        gw: {
          request: async (method: string) =>
            method === 'subagent.tail'
              ? { available: true, text: '12:00:00 assistant| tail line', truncated: false }
              : null
        } as unknown as GatewayClient,
        sid: 'ov-sid',
        id: 'sa-ov-01',
        t: DEFAULT_THEME
      })
    )

    try {
      await vi.waitFor(() => expect(getOutput()).toContain('tail line'), { timeout: 2000 })
      expect(getOutput()).toContain('r raw view')
      stdin.write('r')
      await flushEffects()
      expect(getOutput()).toContain('r pretty view')
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})

describe('P3 i18n polish: the dedicated-overlay unavailable copy is honest', () => {
  it('renders the reworded message with no "remain below" promise (nothing is below in a dedicated overlay)', async () => {
    const { getOutput, instance } = mountOverlay(async () => null, () => {}, true)

    try {
      await flushEffects()
      expect(getOutput()).toContain('Live transcript unavailable')
      // P2 reused the /agents tail string verbatim; its "Progress and output
      // remain below." clause is misleading HERE (the message IS the whole
      // surface). P3 reworded the catalog entry — pin the promise is gone.
      expect(getOutput()).not.toContain('remain below')
      expect(getOutput()).toContain('Jump straight here')
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})
