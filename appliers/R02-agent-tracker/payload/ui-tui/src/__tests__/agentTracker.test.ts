import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CrossRosterChild } from '../app/agentRoster.js'
import {
  $agentTracker,
  $agentTrackerMenu,
  $agentTrackerNow,
  $agentTrackerView,
  _resetAgentTrackerPolling,
  AGENT_MENU_ARM_TIMEOUT_MS,
  AGENT_ROW_MENU_OPTIONS,
  AGENT_TRACKER_AUTO_FOLLOW,
  AGENT_TRACKER_ENABLED,
  AGENT_TRACKER_HIDE_DEFAULT_VIEWER,
  AGENT_TRACKER_LAUNCH_ACTIVE_ONLY,
  AGENT_TRACKER_MAX_ROWS,
  AGENT_TRACKER_OLD_MAX_AGE_MS,
  AGENT_TRACKER_POLL_MS,
  AGENT_TRACKER_ROSTER_IN_FLIGHT,
  AGENT_TRACKER_STALE_AFTER_MS,
  AGENT_TRACKER_TICK_MS,
  agentTrackerChip,
  agentTrackerDelegationTotals,
  agentTrackerElapsedSeconds,
  agentTrackerLiveTokensMetric,
  agentTrackerMenuOption,
  agentTrackerNewTokensMetric,
  agentTrackerPaneVisible,
  type AgentTrackerRow,
  agentTrackerRowFromSubagent,
  agentTrackerRowIsFromAttachedSession,
  agentTrackerSectionOf,
  agentTrackerSections,
  agentTrackerSettledAgeMs,
  agentTrackerSettledStampSec,
  agentTrackerTokenTotals,
  agentTrackerViewport,
  armAgentTrackerMenuKill,
  buildAgentTrackerLaunchViewState,
  closeAgentTrackerMenu,
  disarmAgentTrackerMenuKill,
  ensureAgentTrackerPolling,
  exitAgentTrackerActiveOnly,
  getAgentTracker,
  getAgentTrackerActiveCount,
  getAgentTrackerOldCount,
  isStaleAgentRow,
  mergeAgentTrackerRows,
  moveAgentTrackerMenu,
  openAgentTrackerMenu,
  resetAgentTracker,
  resetAgentTrackerView,
  resolveAgentTrackerCollapsed,
  scrollAgentTracker,
  selectAgentTrackerMenuOption,
  shortSessionId,
  shouldHideDefaultAgentsPanel,
  startAgentTrackerPoll,
  toggleAgentTrackerActiveOnly,
  toggleAgentTrackerCollapsed
} from '../app/agentTrackerStore.js'
import type { SubagentProgress } from '../types.js'

// Local patch contract (2026-12-23, agent-tracker): the 5s poller follows the
// pinFollow.ts pattern VERBATIM — gate constant first, immediate first poll,
// isCurrent liveness guard, silent catch — and the stale-running rule dims on the
// spec default (updated_at age > 10min AND live-log idle). Fails on stock code:
// src/app/agentTrackerStore.ts does not exist upstream.
// Spec: the-internal-agent-tracker-spec.md (quality gate 1 + gate 4).

const MIN = 60_000
const NOW = 1_800_000_000_000 // fixed synthetic clock (ms epoch)

const row = (over: Partial<AgentTrackerRow> = {}): AgentTrackerRow => ({
  delegation_id: 'deleg_x',
  state: 'running',
  delivery_state: 'pending',
  dispatched_at: (NOW - 5 * MIN) / 1000,
  completed_at: null,
  updated_at: NOW / 1000,
  origin_session: 'agent:main:local:dm:local-abcd1234',
  goal: 'Build the thing',
  transcript_paths: [],
  log_mtime_ms: null,
  ...over
})

const gwWith = (request: ReturnType<typeof vi.fn>, isCanonical = true) =>
  ({ isCanonical, request }) as never

describe('agent-tracker: gate + constants', () => {
  it('ships with the gate open and the spec cadence', () => {
    expect(AGENT_TRACKER_ENABLED).toBe(true)
    expect(AGENT_TRACKER_POLL_MS).toBe(5000)
    expect(AGENT_TRACKER_STALE_AFTER_MS).toBe(10 * MIN)
    expect(AGENT_TRACKER_MAX_ROWS).toBeGreaterThan(0)
  })

  it('one-word revert: the poller never starts when the gate is off', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.fn(async () => ({ delegations: [] }))
      const stop = startAgentTrackerPoll({ enabled: false, gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS * 3)
      expect(request).not.toHaveBeenCalled()
      stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('agent-tracker: poller (pinFollow pattern verbatim)', () => {
  it('polls immediately, then on the interval, and stops on dispose', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.fn(async () => ({ delegations: [row()] }))
      resetAgentTracker()
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0) // immediate first poll — no 5s dead wait
      expect(request).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledWith('delegation.list', {})
      expect(getAgentTracker().rows).toHaveLength(1)
      expect(getAgentTracker().fetchedAt).not.toBeNull()
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect(request).toHaveBeenCalledTimes(2)
      stop()
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS * 3)
      expect(request).toHaveBeenCalledTimes(2) // disposed: the interval is gone
    } finally {
      vi.useRealTimers()
      resetAgentTracker()
    }
  })

  it('stays inert on a legacy/sidecar transport (no RPC spent)', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.fn(async () => ({ delegations: [] }))
      const stop = startAgentTrackerPoll({ gw: gwWith(request, false) })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS * 2)
      expect(request).not.toHaveBeenCalled()
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('swallows transport errors silently — the next tick retries', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.fn(async () => {
        throw new Error('gateway restarting')
      })
      resetAgentTracker()
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0)
      expect(getAgentTracker().rows).toHaveLength(0) // store untouched, nothing escaped
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect(request).toHaveBeenCalledTimes(2) // retried on the next tick
      stop()
    } finally {
      vi.useRealTimers()
      resetAgentTracker()
    }
  })

  it('discards a stale reply whole when the liveness gate closes mid-flight', async () => {
    vi.useFakeTimers()
    try {
      // Holder object (not a captured `let`): TS control-flow narrowing on a
      // closure-assigned variable would type the call site `never`.
      const reply: { resolve?: (value: unknown) => void } = {}
      const request = vi.fn(
        () =>
          new Promise(resolve => {
            reply.resolve = resolve as (value: unknown) => void
          })
      )
      let current = true
      resetAgentTracker()
      const stop = startAgentTrackerPoll({ gw: gwWith(request), isCurrent: () => current })
      await vi.advanceTimersByTimeAsync(0) // poll in flight, parked on the promise
      current = false // pane/store gone before the reply lands
      reply.resolve?.({ delegations: [row()] })
      await vi.advanceTimersByTimeAsync(0)
      expect(getAgentTracker().rows).toHaveLength(0) // discarded whole (pinFollow pattern)
      stop()
    } finally {
      vi.useRealTimers()
      resetAgentTracker()
    }
  })

  it('stats only running rows transcripts and keeps the newest mtime', async () => {
    vi.useFakeTimers()
    try {
      const rows = [
        row({ delegation_id: 'd_run', transcript_paths: ['D:/a.log', 'D:/b.log'] }),
        row({
          delegation_id: 'd_done',
          state: 'completed',
          completed_at: NOW / 1000,
          transcript_paths: ['D:/c.log']
        })
      ]
      const request = vi.fn(async () => ({ delegations: rows }))
      const statPath = vi.fn(async (path: string) => (path === 'D:/b.log' ? 777 : 111))
      resetAgentTracker()
      const stop = startAgentTrackerPoll({ gw: gwWith(request), statPath })
      await vi.advanceTimersByTimeAsync(0)
      const stored = getAgentTracker().rows
      expect(stored.find(r => r.delegation_id === 'd_run')?.log_mtime_ms).toBe(777)
      expect(stored.find(r => r.delegation_id === 'd_done')?.log_mtime_ms).toBeNull()
      expect(statPath).toHaveBeenCalledWith('D:/a.log')
      expect(statPath).toHaveBeenCalledWith('D:/b.log')
      expect(statPath).not.toHaveBeenCalledWith('D:/c.log') // settled rows never pay for a stat
      stop()
    } finally {
      vi.useRealTimers()
      resetAgentTracker()
    }
  })

  it('ensureAgentTrackerPolling starts exactly one poller for the dual mount', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.fn(async () => ({ delegations: [] }))
      const gw = gwWith(request)
      _resetAgentTrackerPolling()
      ensureAgentTrackerPolling(gw)
      ensureAgentTrackerPolling(gw) // second mount slot: no-op
      await vi.advanceTimersByTimeAsync(0)
      expect(request).toHaveBeenCalledTimes(1) // immediate poll, ONE poller
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect(request).toHaveBeenCalledTimes(2) // one interval tick, not two
      _resetAgentTrackerPolling()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })
})

describe('agent-tracker: stale-running rule (spec default)', () => {
  it('dims a running row when updated_at is old AND the live log is idle', () => {
    const stale = row({
      updated_at: (NOW - 11 * MIN) / 1000,
      transcript_paths: ['D:/a.log'],
      log_mtime_ms: NOW - 11 * MIN
    })
    expect(isStaleAgentRow(stale, NOW)).toBe(true)
  })

  it('spares a running row whose log is still moving even when updated_at is old', () => {
    const working = row({
      updated_at: (NOW - 11 * MIN) / 1000,
      transcript_paths: ['D:/a.log'],
      log_mtime_ms: NOW - MIN
    })
    expect(isStaleAgentRow(working, NOW)).toBe(false)
  })

  it('spares a running row inside the updated_at window regardless of its logs', () => {
    const fresh = row({
      updated_at: (NOW - 5 * MIN) / 1000,
      transcript_paths: ['D:/a.log'],
      log_mtime_ms: NOW - 30 * MIN
    })
    expect(isStaleAgentRow(fresh, NOW)).toBe(false)
  })

  it('dims a running row with no transcripts to prove liveness', () => {
    const silent = row({ updated_at: (NOW - 11 * MIN) / 1000, transcript_paths: [] })
    expect(isStaleAgentRow(silent, NOW)).toBe(true)
  })

  it('treats an unstat-able log as idle (conservative dim)', () => {
    const unknown = row({
      updated_at: (NOW - 11 * MIN) / 1000,
      transcript_paths: ['D:/a.log'],
      log_mtime_ms: null
    })
    expect(isStaleAgentRow(unknown, NOW)).toBe(true)
  })

  it('never dims a settled row — its elapsed is history, not a liveness claim', () => {
    const done = row({
      state: 'completed',
      updated_at: (NOW - 99 * 60 * MIN) / 1000,
      completed_at: (NOW - 99 * 60 * MIN) / 1000
    })
    expect(isStaleAgentRow(done, NOW)).toBe(false)
  })

  it('boundary: exactly the window is not yet stale (strictly greater)', () => {
    const edge = row({
      updated_at: (NOW - 10 * MIN) / 1000,
      transcript_paths: ['D:/a.log'],
      log_mtime_ms: NOW - 10 * MIN
    })
    expect(isStaleAgentRow(edge, NOW)).toBe(false)
  })
})

describe('agent-tracker: row math', () => {
  it('elapsed ticks against now for running rows and freezes at completion', () => {
    const running = row({ dispatched_at: (NOW - 5 * MIN) / 1000 })
    expect(agentTrackerElapsedSeconds(running, NOW)).toBe(300)
    const done = row({
      state: 'completed',
      dispatched_at: (NOW - 10 * MIN) / 1000,
      completed_at: (NOW - 4 * MIN) / 1000
    })
    expect(agentTrackerElapsedSeconds(done, NOW)).toBe(360) // frozen at completion, not now
  })

  it('freezes a TERMINAL row with NULL completed_at at updated_at (dead-row timer fix)', () => {
    // Owner screenshot 2026-12-28: two fire-settled 'interrupted' rows ticked
    // 32m+ at 0%. The fire's CAS settle flip left completed_at NULL, and the
    // old endMs logic ticked ANY completed_at==null row against now forever.
    // A TERMINAL row (the 'old' section) with no completed_at must freeze at
    // updated_at — the fallback this function's docstring always promised.
    const dead = row({
      state: 'interrupted',
      dispatched_at: (NOW - 10 * MIN) / 1000, // dispatched 10 min before NOW
      completed_at: null, // the settle flip never stamped it
      updated_at: (NOW - 9 * MIN) / 1000 // the settle stamp, 1 min later
    })
    // elapsed = updated_at - dispatched_at = 60s, STATIC across any nowMs.
    expect(agentTrackerElapsedSeconds(dead, NOW)).toBe(60)
    expect(agentTrackerElapsedSeconds(dead, NOW + 60_000)).toBe(60)
    expect(agentTrackerElapsedSeconds(dead, NOW + 32 * MIN)).toBe(60) // owner's 32m
    // A LIVE row still ticks (regression guard for the fix's other half).
    const live = row({ state: 'running', dispatched_at: (NOW - 5 * MIN) / 1000 })
    expect(agentTrackerElapsedSeconds(live, NOW)).toBe(300)
    expect(agentTrackerElapsedSeconds(live, NOW + 1000)).toBe(301)
  })

  it('shortSessionId keeps the last segment and strips the local- prefix', () => {
    expect(shortSessionId('agent:main:local:dm:local-abcd1234')).toBe('abcd1234')
    expect(shortSessionId('D:/sessions/20261223-xyz')).toBe('20261223-xyz')
    expect(shortSessionId('')).toBe('')
  })
})

// ---------------------------------------------------------------------------
// agent-viewer-fixes (2026-12-23): sections, chip, viewport, collapse state,
// ticker, scroll, default-viewer gate. Spec:
// the-internal-agent-viewer-fixes-spec.md (quality gate 1).
// ---------------------------------------------------------------------------

describe('agent-viewer-fixes: sectioning (items 3+5)', () => {
  it('classifies states: queued-ish on top, running/stalling active, settled old', () => {
    expect(agentTrackerSectionOf(row({ state: 'queued' }))).toBe('queued')
    expect(agentTrackerSectionOf(row({ state: 'pending' }))).toBe('queued')
    expect(agentTrackerSectionOf(row({ state: 'waiting' }))).toBe('queued')
    expect(agentTrackerSectionOf(row({ state: 'running' }))).toBe('active')
    expect(agentTrackerSectionOf(row({ state: 'stalling' }))).toBe('active')
    expect(agentTrackerSectionOf(row({ state: 'completed' }))).toBe('old')
    expect(agentTrackerSectionOf(row({ state: 'error' }))).toBe('old')
    expect(agentTrackerSectionOf(row({ state: 'failed' }))).toBe('old')
    expect(agentTrackerSectionOf(row({ state: 'timeout' }))).toBe('old')
    expect(agentTrackerSectionOf(row({ state: 'interrupted' }))).toBe('old')
  })

  it('unknown/future states fall to old — never fabricate a queue feed', () => {
    // The runtime has NO queued DelegationState today (coordination.py enum);
    // a state we don't know must not invent a queue row.
    expect(agentTrackerSectionOf(row({ state: 'brand_new_state' }))).toBe('old')
    expect(agentTrackerSectionOf(row({ state: '' }))).toBe('old')
  })

  it('partitions into [queued] → [active] → [old], preserving RPC order inside each', () => {
    const rows = [
      row({ delegation_id: 'd_run1', state: 'running' }),
      row({ delegation_id: 'd_done1', state: 'completed' }),
      row({ delegation_id: 'd_queued1', state: 'queued' }),
      row({ delegation_id: 'd_run2', state: 'stalling' }),
      row({ delegation_id: 'd_done2', state: 'error' }),
      row({ delegation_id: 'd_queued2', state: 'waiting' })
    ]
    const { queued, active, old } = agentTrackerSections(rows)
    expect(queued.map(r => r.delegation_id)).toEqual(['d_queued1', 'd_queued2'])
    expect(active.map(r => r.delegation_id)).toEqual(['d_run1', 'd_run2'])
    expect(old.map(r => r.delegation_id)).toEqual(['d_done1', 'd_done2'])
    expect(getAgentTrackerActiveCount(rows)).toBe(4) // queued + active count as active
    expect(getAgentTrackerOldCount(rows)).toBe(2)
  })

  it('an empty row set partitions into three empty sections', () => {
    const { queued, active, old } = agentTrackerSections([])
    expect(queued).toHaveLength(0)
    expect(active).toHaveLength(0)
    expect(old).toHaveLength(0)
    expect(getAgentTrackerActiveCount([])).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// ACTIVE-ROW ORDER ROUND (owner 2026-12-27 ~22:25 ET: "agents should always
// append to the top of the stack when dispatched"): the wire orders active rows
// by activity freshness, NOT dispatch time — an older-dispatched but busier
// child used to stack ABOVE a newer one. agentTrackerSections now sorts the
// ACTIVE section newest-dispatched-first (dispatched_at DESC); queued/old keep
// RPC order; ties and signal-less rows never reshuffle and are never dropped.
// ---------------------------------------------------------------------------

describe('active-row order (owner 2026-12-27): newest dispatch first', () => {
  it('orders the active section newest-dispatched-first regardless of activity freshness', () => {
    // The owner's field case, in wire order (freshness): the older, busier
    // child leads. The section re-sorts on dispatched_at DESC — freshness and
    // token counts do not participate.
    const rows = [
      row({ delegation_id: 'd_older_busy', state: 'running', dispatched_at: (NOW - 90 * MIN) / 1000, updated_at: NOW / 1000 }),
      row({ delegation_id: 'd_newer_quiet', state: 'running', dispatched_at: (NOW - 10 * MIN) / 1000, updated_at: (NOW - 60 * MIN) / 1000 })
    ]
    const { active } = agentTrackerSections(rows)
    expect(active.map(r => r.delegation_id)).toEqual(['d_newer_quiet', 'd_older_busy'])
  })

  it('keeps RPC order for equal started_at (stable — never reshuffles ties)', () => {
    const rows = [
      row({ delegation_id: 'd_first', state: 'running', dispatched_at: (NOW - 30 * MIN) / 1000 }),
      row({ delegation_id: 'd_second', state: 'running', dispatched_at: (NOW - 30 * MIN) / 1000 }),
      row({ delegation_id: 'd_third', state: 'running', dispatched_at: (NOW - 30 * MIN) / 1000 })
    ]
    const { active } = agentTrackerSections(rows)
    expect(active.map(r => r.delegation_id)).toEqual(['d_first', 'd_second', 'd_third'])
  })

  it('keeps a missing/zero started_at row at its RPC slot — never dropped', () => {
    // Signal-less rows (missing/zero/NaN) take NO part in the sort: they pin to
    // the slot RPC gave them and are never dropped from the section. The
    // RPC order here CONTRADICTS dispatch order (older first, wire freshness
    // order) — the stamped rows still re-sort around the pinned ones.
    const rows = [
      row({ delegation_id: 'd_older', state: 'running', dispatched_at: (NOW - 90 * MIN) / 1000 }),
      row({ delegation_id: 'd_zero', state: 'running', dispatched_at: 0 }),
      row({ delegation_id: 'd_newer', state: 'running', dispatched_at: (NOW - 10 * MIN) / 1000 }),
      row({ delegation_id: 'd_missing', state: 'running', dispatched_at: undefined as unknown as number })
    ]
    const { active } = agentTrackerSections(rows)
    expect(active).toHaveLength(4) // never dropped
    // d_zero keeps RPC slot 1, d_missing keeps RPC slot 3; the stamped rows
    // (slots 0+2) re-sort newest-first around them.
    expect(active.map(r => r.delegation_id)).toEqual(['d_newer', 'd_zero', 'd_older', 'd_missing'])
  })

  it('scopes the sort to ACTIVE — queued/old keep their RPC order', () => {
    const rows = [
      row({ delegation_id: 'd_q_old', state: 'queued', dispatched_at: (NOW - 90 * MIN) / 1000 }),
      row({ delegation_id: 'd_q_new', state: 'queued', dispatched_at: (NOW - 10 * MIN) / 1000 }),
      row({ delegation_id: 'd_a_old', state: 'running', dispatched_at: (NOW - 90 * MIN) / 1000 }),
      row({ delegation_id: 'd_a_new', state: 'running', dispatched_at: (NOW - 10 * MIN) / 1000 }),
      row({ delegation_id: 'd_o_old', state: 'completed', completed_at: (NOW - 90 * MIN) / 1000 }),
      row({ delegation_id: 'd_o_new', state: 'completed', completed_at: (NOW - 10 * MIN) / 1000 })
    ]
    const { queued, active, old } = agentTrackerSections(rows)
    expect(queued.map(r => r.delegation_id)).toEqual(['d_q_old', 'd_q_new'])
    expect(active.map(r => r.delegation_id)).toEqual(['d_a_new', 'd_a_old'])
    expect(old.map(r => r.delegation_id)).toEqual(['d_o_old', 'd_o_new'])
  })
})

describe('agent-viewer-fixes: chip (item 6, pane3: origin session)', () => {
  it('takes the last 4 chars of the ORIGIN session short id', () => {
    expect(agentTrackerChip('agent:main:local:dm:local-abc98765', 'deleg_745664f5')).toBe('8765')
    expect(agentTrackerChip('local-10271046f3c615686879cc5b077a93938b48beb493b6abca9516443cec770577', 'deleg_x')).toBe('0577')
  })

  it('falls back to the delegation tail when the row carries no origin (roster rows)', () => {
    expect(agentTrackerChip('', 'deleg_745664f5')).toBe('64f5')
    expect(agentTrackerChip('   ', 'deleg_abcd1234')).toBe('1234')
  })

  it('is never longer than 4 chars — no row carries an ID > 6 chars from the chip', () => {
    expect(agentTrackerChip('agent:main:local:dm:local-abc98765', 'deleg_745664f5').length).toBeLessThanOrEqual(4)
    expect(agentTrackerChip('x', 'y').length).toBeLessThanOrEqual(4)
    expect(agentTrackerChip('', '').length).toBeLessThanOrEqual(4)
  })
})

describe('agent-viewer-fixes: viewport math (items 2+3)', () => {
  it('default view (offset 0) shows the FULL MAX_ROWS stack with actives leading (pane2)', () => {
    // 48 rows: 1 active + 47 old (the owner's field-test census).
    const vp = agentTrackerViewport(48, 1, 0)
    expect(vp.offset).toBe(0)
    expect(vp.count).toBe(AGENT_TRACKER_MAX_ROWS) // active + leading old share the window
    expect(vp.maxOffset).toBe(48 - AGENT_TRACKER_MAX_ROWS)
  })

  it('active rows never shrink the default window (pane2 — live rows stay visible)', () => {
    const vp = agentTrackerViewport(20, 5, 0)
    expect(vp.count).toBe(AGENT_TRACKER_MAX_ROWS)
    const vp2 = agentTrackerViewport(40, 30, 0)
    expect(vp2.count).toBe(AGENT_TRACKER_MAX_ROWS)
    // 2 live + 41 old (the owner's two-agent field-test census): both live rows
    // and four old rows share the offset-0 window — no live row hidden.
    const vp3 = agentTrackerViewport(43, 2, 0)
    expect(vp3.count).toBe(AGENT_TRACKER_MAX_ROWS)
    expect(vp3.maxOffset).toBe(43 - AGENT_TRACKER_MAX_ROWS)
  })

  it('all-old row set falls back to the first MAX_ROWS (no active section to show)', () => {
    const vp = agentTrackerViewport(47, 0, 0)
    expect(vp.count).toBe(Math.min(AGENT_TRACKER_MAX_ROWS, 47))
    expect(vp.maxOffset).toBe(47 - Math.min(AGENT_TRACKER_MAX_ROWS, 47))
  })

  it('scrolling past the top pages MAX_ROWS at a time and clamps at both ends', () => {
    const vp = agentTrackerViewport(48, 1, 5)
    expect(vp.offset).toBe(5)
    expect(vp.count).toBe(Math.min(AGENT_TRACKER_MAX_ROWS, 48 - 5))
    const clampedHigh = agentTrackerViewport(48, 1, 999)
    expect(clampedHigh.offset).toBe(clampedHigh.maxOffset)
    const clampedLow = agentTrackerViewport(48, 1, -3)
    expect(clampedLow.offset).toBe(0)
  })

  it('a single-row set has nothing to scroll', () => {
    const vp = agentTrackerViewport(1, 1, 0)
    expect(vp.count).toBe(1)
    expect(vp.maxOffset).toBe(0)
  })
})

describe('agent-viewer-fixes: collapse state machine (item 1)', () => {
  it('auto-follow is the shipped default', () => {
    expect(AGENT_TRACKER_AUTO_FOLLOW).toBe(true)
  })

  it('zero active rows collapse; one active row expands (no manual override yet)', () => {
    const view = { manualCollapsed: null, scrollOffset: 0 }
    expect(resolveAgentTrackerCollapsed(view, 0)).toBe(true)
    expect(resolveAgentTrackerCollapsed(view, 1)).toBe(false)
    expect(resolveAgentTrackerCollapsed(view, 12)).toBe(false)
  })

  it('the manual override is checked FIRST — expand at idle stays open (finding #1)', () => {
    // Owner collapsed while agents were active: stays collapsed even with rows.
    const forcedCollapsed = { manualCollapsed: true, scrollOffset: 0 }
    expect(resolveAgentTrackerCollapsed(forcedCollapsed, 5)).toBe(true)
    // Owner expanded while agents were active: stays expanded.
    const forcedOpen = { manualCollapsed: false, scrollOffset: 0 }
    expect(resolveAgentTrackerCollapsed(forcedOpen, 5)).toBe(false)
    // agent-tracker-expand-fix finding #1: the override is checked BEFORE the
    // idle rule — a manual EXPAND at 0 active opens the old-agent list and it
    // STAYS open (the owner: "when no agents are live i cannot expand the
    // agents list to see old agents"). The idle auto-collapse remains the
    // DEFAULT below the override, not a hard rule above it.
    expect(resolveAgentTrackerCollapsed(forcedOpen, 0)).toBe(false)
    // A manual COLLAPSE at 0 active also holds (the override is symmetric).
    expect(resolveAgentTrackerCollapsed(forcedCollapsed, 0)).toBe(true)
    // No override: the idle rule is still the auto-follow default.
    const noOverride = { manualCollapsed: null, scrollOffset: 0 }
    expect(resolveAgentTrackerCollapsed(noOverride, 0)).toBe(true)
    expect(resolveAgentTrackerCollapsed(noOverride, 1)).toBe(false)
    // A manual COLLAPSE made while agents were active still survives a new
    // arrival — no force-expand when one activates (preserve old behavior).
    expect(resolveAgentTrackerCollapsed(forcedCollapsed, 1)).toBe(true)
    expect(resolveAgentTrackerCollapsed(forcedOpen, 1)).toBe(false)
  })

  it('toggleAgentTrackerCollapsed works at zero active — finding #1', () => {
    resetAgentTracker()
    $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 0 })
    // Auto state at zero active: collapsed. The toggle records a manual expand…
    $agentTracker.set({ rows: [], fetchedAt: NOW })
    toggleAgentTrackerCollapsed()
    expect($agentTrackerView.get().manualCollapsed).toBe(false)
    // …and finding #1: the manual expand STAYS — the override is checked
    // first, so the old-agent list is reachable at idle (no hard collapse).
    expect(resolveAgentTrackerCollapsed($agentTrackerView.get(), 0)).toBe(false)
    // Now with an active row the auto state would be expanded; the manual
    // expand still says expanded, and the next toggle collapses against it.
    $agentTracker.set({ rows: [row()], fetchedAt: NOW })
    expect(resolveAgentTrackerCollapsed($agentTrackerView.get(), 1)).toBe(false)
    toggleAgentTrackerCollapsed()
    expect($agentTrackerView.get().manualCollapsed).toBe(true)
    // The override survives an active-row arrival (it is a session choice).
    expect(resolveAgentTrackerCollapsed($agentTrackerView.get(), 1)).toBe(true)
    $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 0 })
  })

  it('toggleAgentTrackerCollapsed takes the rendered active count (addendum #2)', () => {
    // The pane passes the MERGED count (roster children included) so the
    // toggle inverts the exact resolve the owner is looking at.
    resetAgentTracker()
    $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 0 })
    // Delegation store is idle (count 0) but the RENDERED count is 2: the
    // toggle must collapse against 2, not against the empty store.
    toggleAgentTrackerCollapsed(2)
    expect(resolveAgentTrackerCollapsed($agentTrackerView.get(), 2)).toBe(true)
    toggleAgentTrackerCollapsed(2)
    expect(resolveAgentTrackerCollapsed($agentTrackerView.get(), 2)).toBe(false)
    $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 0 })
  })

  it('scroll offset is session state only — reset clears it (no disk persistence)', () => {
    $agentTrackerView.set({ manualCollapsed: true, scrollOffset: 7 })
    expect($agentTrackerView.get().scrollOffset).toBe(7)
    _resetAgentTrackerPolling()
    expect($agentTrackerView.get()).toEqual({ manualCollapsed: null, scrollOffset: 0 })
  })
})

describe('agent-viewer-fixes: scroll + snap-to-top (item 2)', () => {
  it('scrollAgentTracker moves one row at a time and clamps', () => {
    _resetAgentTrackerPolling()
    const rows = Array.from({ length: 48 }, (_, i) =>
      row({ delegation_id: `d_${i}`, state: i === 0 ? 'running' : 'completed' })
    )
    $agentTracker.set({ rows, fetchedAt: NOW })
    // Addendum #2: the clamp runs over the RENDERED row set — the caller passes
    // it explicitly so the pane's merged roster+delegation list and the clamp
    // can never disagree.
    expect($agentTrackerView.get().scrollOffset).toBe(0)
    expect(scrollAgentTracker(rows, 1)).toBe(1)
    expect(scrollAgentTracker(rows, 1)).toBe(2)
    expect(scrollAgentTracker(rows, -1)).toBe(1)
    expect(scrollAgentTracker(rows, -5)).toBe(0) // clamped at the top
    expect(scrollAgentTracker(rows, 9999)).toBe(agentTrackerViewport(48, 1, 0).maxOffset) // clamped at the bottom
    _resetAgentTrackerPolling()
  })

  it('a newly arrived active row snaps the viewport back to the top', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      // First poll: one old row only; owner scrolls down.
      const request = vi
        .fn()
        .mockResolvedValueOnce({ delegations: [row({ delegation_id: 'd_old', state: 'completed' })] })
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0)
      $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 6 })
      // Second poll: a running row arrives.
      request.mockResolvedValue({
        delegations: [row({ delegation_id: 'd_new', state: 'running' }), row({ delegation_id: 'd_old', state: 'completed' })]
      })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect(getAgentTracker().rows.some(r => r.delegation_id === 'd_new')).toBe(true)
      expect($agentTrackerView.get().scrollOffset).toBe(0) // snapped to the active section
      stop()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })

  it('a poll with no NEW active row does not snap (owner keeps their place)', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      const rows = [row({ delegation_id: 'd_run', state: 'running' }), row({ delegation_id: 'd_old', state: 'completed' })]
      const request = vi.fn(async () => ({ delegations: rows }))
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0)
      $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 3 })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS) // same rows again
      expect($agentTrackerView.get().scrollOffset).toBe(3) // untouched
      stop()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })
})

describe('agent-viewer-fixes: live 1s ticker (item 4)', () => {
  it('ships a 1000ms tick constant', () => {
    expect(AGENT_TRACKER_TICK_MS).toBe(1000)
  })

  it('the ticker atom advances on the interval — elapsed reads it, zero RPCs', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      // LAZY ticker (appChromeBlockedTimers invariant): the 1s interval arms
      // only while queued/running rows exist — a poll delivering a running row
      // syncs and arms it; zero-active polls leave the app's only 1s clock
      // (the status rule's) untouched.
      const request = vi.fn(async () => ({ delegations: [row()] }))
      const gw = gwWith(request)
      const start = $agentTrackerNow.get()
      ensureAgentTrackerPolling(gw)
      await vi.advanceTimersByTimeAsync(0)
      expect(request).toHaveBeenCalledTimes(1) // the RPC side ran once…
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_TICK_MS * 3)
      expect($agentTrackerNow.get()).toBeGreaterThan(start) // …and the clock ticked 3×
      expect($agentTrackerNow.get() - start).toBeGreaterThanOrEqual(AGENT_TRACKER_TICK_MS * 3)
      expect(request).toHaveBeenCalledTimes(1) // ticking costs ZERO extra RPCs
      // Last active row settles → the ticker disarms (lazy arming).
      request.mockResolvedValue({ delegations: [row({ state: 'completed', completed_at: NOW / 1000 })] })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      const held = $agentTrackerNow.get()
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_TICK_MS * 5)
      expect($agentTrackerNow.get()).toBe(held) // disarmed: the atom holds still
      _resetAgentTrackerPolling()
      // After reset the ticker is stopped: the atom holds still.
      const held2 = $agentTrackerNow.get()
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_TICK_MS * 5)
      expect($agentTrackerNow.get()).toBe(held2)
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })

  it('lazy ticker: a settled-only poll never arms the 1s interval', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      const request = vi.fn(async () => ({
        delegations: [row({ state: 'completed', completed_at: NOW / 1000 })]
      }))
      const start = $agentTrackerNow.get()
      ensureAgentTrackerPolling(gwWith(request))
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_TICK_MS * 5)
      expect(request).toHaveBeenCalled() // the RPC side polls…
      expect($agentTrackerNow.get()).toBe(start) // …but NOTHING ticks: no active rows
      _resetAgentTrackerPolling()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })

  it('gate-off revert: no poller, no RPCs (the ticker rides the same gate)', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      // ensureAgentTrackerPolling checks AGENT_TRACKER_ENABLED before starting
      // EITHER the poller or the ticker, so the one-word revert kills both; the
      // deps seam here proves the poller half (no interval, no RPCs).
      const request = vi.fn(async () => ({ delegations: [] }))
      const stop = startAgentTrackerPoll({ enabled: false, gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS * 2)
      expect(request).not.toHaveBeenCalled()
      stop()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })

  it('elapsed for a running row tracks the ticker atom (the unit-bug regression)', () => {
    // The OLD pane passed nowMs/1000 (seconds) to a function expecting ms, so
    // every running row rendered a constant 0s. The contract: ms in, seconds out.
    const running = row({ dispatched_at: (NOW - 5 * MIN) / 1000 })
    expect(agentTrackerElapsedSeconds(running, NOW)).toBe(300)
    expect(agentTrackerElapsedSeconds(running, NOW + 1000)).toBe(301) // +1 tick
    const settled = row({
      state: 'completed',
      dispatched_at: (NOW - 10 * MIN) / 1000,
      completed_at: (NOW - 4 * MIN) / 1000
    })
    expect(agentTrackerElapsedSeconds(settled, NOW)).toBe(360) // frozen
    expect(agentTrackerElapsedSeconds(settled, NOW + 60_000)).toBe(360) // stays frozen
  })
})

describe('agent-viewer-fixes: default-viewer gate (item 7)', () => {
  it('hides the stock LiveAgentsPanel while the tracker is enabled', () => {
    expect(AGENT_TRACKER_HIDE_DEFAULT_VIEWER).toBe(true)
    expect(shouldHideDefaultAgentsPanel()).toBe(true) // module defaults: enabled + hide
  })

  it('flipping the tracker gate off brings the stock panel back (fallback intact)', () => {
    expect(shouldHideDefaultAgentsPanel(false, true)).toBe(false)
    // And the hide flag itself can be turned off independently.
    expect(shouldHideDefaultAgentsPanel(true, false)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// agent-tracker-expand-fix (2026-12-23): finding #1's re-arm edge (the
// poller's >0→0 completion edge resets the manual override), addendum #2's
// row-granularity merge (roster children into the ONE row model), and
// addendum #3's pane-visibility predicate. Spec:
// the-internal-agent-tracker-expand-fix-spec.md.
// ---------------------------------------------------------------------------

describe('agent-tracker-expand-fix finding #1: the >0→0 re-arm edge', () => {
  it('the completion edge resets the manual override so auto-follow re-arms', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      // Poll 1: one active row — the owner's idle-browsing expand is on record.
      const request = vi
        .fn()
        .mockResolvedValue({ delegations: [row({ delegation_id: 'd_run', state: 'running' })] })
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0)
      $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 })
      // Poll 2: the last active row settles — the >0→0 EDGE. The override
      // resets to null: auto-follow re-arms for the next active→0.
      request.mockResolvedValue({
        delegations: [row({ delegation_id: 'd_done', state: 'completed', completed_at: NOW / 1000 })]
      })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect($agentTrackerView.get().manualCollapsed).toBe(null) // re-armed
      // …so the idle auto-collapse fires again at the new 0-active state.
      expect(resolveAgentTrackerCollapsed($agentTrackerView.get(), 0)).toBe(true)
      stop()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })

  it('0→N arrivals do NOT clear the override (idle browsing survives an arrival)', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      // Poll 1: nothing active — the owner expands at idle (finding #1).
      const request = vi.fn().mockResolvedValue({ delegations: [] })
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0)
      $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0 })
      // Poll 2: an active row arrives (0→1 — NOT the completion edge).
      request.mockResolvedValue({ delegations: [row({ delegation_id: 'd_new', state: 'running' })] })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect($agentTrackerView.get().manualCollapsed).toBe(false) // override intact
      stop()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })

  it('a manual collapse made while active is not touched by the edge logic', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      const request = vi
        .fn()
        .mockResolvedValue({ delegations: [row({ delegation_id: 'd_a', state: 'running' })] })
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0)
      $agentTrackerView.set({ manualCollapsed: true, scrollOffset: 0 })
      // Poll 2: still one active row — no edge, override untouched.
      request.mockResolvedValue({
        delegations: [row({ delegation_id: 'd_a', state: 'running' }), row({ delegation_id: 'd_b', state: 'running' })]
      })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect($agentTrackerView.get().manualCollapsed).toBe(true) // a collapse stays a collapse
      stop()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })
})

describe('agent-tracker-expand-fix addendum #2: row-granularity parity (roster merge)', () => {
  const child = (over: Partial<SubagentProgress> = {}): SubagentProgress => ({
    depth: 0,
    goal: 'Fix the compaction hooks',
    id: 'sa-0-aaa',
    index: 0,
    notes: [],
    parentId: null,
    status: 'running',
    taskCount: 1,
    thinking: [],
    toolCount: 0,
    tools: [],
    startedAt: NOW - 5 * MIN,
    ...over
  })

  it('mirrors the official panel IN_FLIGHT set', () => {
    expect(AGENT_TRACKER_ROSTER_IN_FLIGHT.has('dispatched')).toBe(true)
    expect(AGENT_TRACKER_ROSTER_IN_FLIGHT.has('finalizing')).toBe(true)
    expect(AGENT_TRACKER_ROSTER_IN_FLIGHT.has('queued')).toBe(true)
    expect(AGENT_TRACKER_ROSTER_IN_FLIGHT.has('running')).toBe(true)
    expect(AGENT_TRACKER_ROSTER_IN_FLIGHT.has('completed')).toBe(false)
  })

  it('a fan-out of N children renders N individual rows — the batch row is suppressed', () => {
    // The owner's field case: one "2 parallel subagents: …" delegation with two
    // live children. Official parity: TWO rows (one per child), never three.
    const delegations = [
      row({ delegation_id: 'deleg_fan', state: 'running', goal: '2 parallel subagents: A and B' }),
      row({ delegation_id: 'deleg_other', state: 'completed' })
    ]
    const roster = [
      child({ id: 'sa-0-aaa', delegationId: 'deleg_fan', goal: 'Fix the compaction hooks' }),
      child({ id: 'sa-1-bbb', delegationId: 'deleg_fan', goal: 'Implement the tracker fixes' })
    ]
    const merged = mergeAgentTrackerRows(delegations, roster)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-aaa', 'sa-1-bbb', 'deleg_other'])
    expect(merged.some(r => r.delegation_id === 'deleg_fan')).toBe(false) // covered batch suppressed
    expect(merged.some(r => r.goal.includes('parallel subagents'))).toBe(false) // combined row gone
  })

  it('settled children are not rendered — the batch row RETURNS once they clear', () => {
    // The official panel paints in-flight children only; when they clear, the
    // delegation feed's settled row is the record (frozen elapsed, state token).
    const delegations = [row({ delegation_id: 'deleg_fan', state: 'completed', completed_at: NOW / 1000 })]
    const settledRoster = [child({ id: 'sa-0-aaa', delegationId: 'deleg_fan', status: 'completed' })]
    const merged = mergeAgentTrackerRows(delegations, settledRoster)
    expect(merged.map(r => r.delegation_id)).toEqual(['deleg_fan'])
  })

  it('roster rows lead the merged list; sections keep active above old (running at top)', () => {
    const delegations = [
      row({ delegation_id: 'd_old', state: 'completed' }),
      row({ delegation_id: 'd_run', state: 'running' })
    ]
    // No delegationId on the child: it cannot cover any batch row. The merge
    // keeps the delegation feed's own order for uncovered rows (roster rows
    // lead); the RUNNING-AT-TOP guarantee is the section partition's job.
    const merged = mergeAgentTrackerRows(delegations, [child({ id: 'sa-0-aaa' })])
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-aaa', 'd_old', 'd_run'])
    const { active, old } = agentTrackerSections(merged)
    expect(active.map(r => r.delegation_id)).toEqual(['sa-0-aaa', 'd_run']) // roster leads active
    expect(old.map(r => r.delegation_id)).toEqual(['d_old'])
    expect(getAgentTrackerActiveCount(merged)).toBe(2)
    expect(getAgentTrackerOldCount(merged)).toBe(1)
  })

  it('the normalizer maps the roster shape into the ONE row model', () => {
    const r = agentTrackerRowFromSubagent(child({ id: 'sa-1-ccc', startedAt: NOW - 5 * MIN, status: 'running' }))
    expect(r.kind).toBe('subagent')
    expect(r.delegation_id).toBe('sa-1-ccc') // the row key IS the subagent id
    expect(r.state).toBe('running')
    expect(r.dispatched_at).toBe((NOW - 5 * MIN) / 1000) // ms → seconds
    expect(r.delivery_state).toBe('') // roster children carry no delivery tracking
    expect(r.log_mtime_ms).toBeNull()
  })

  it('dispatched/finalizing roster statuses normalize to running (active section)', () => {
    // The roster's typed vocabulary stops at queued/running, but the official
    // IN_FLIGHT set also accepts the delegation-side words — the normalizer
    // maps them defensively (a wider gateway vocabulary must not crash the row).
    const asStatus = (s: string): SubagentProgress['status'] => s as SubagentProgress['status']
    expect(agentTrackerRowFromSubagent(child({ status: asStatus('dispatched') })).state).toBe('running')
    expect(agentTrackerRowFromSubagent(child({ status: asStatus('finalizing') })).state).toBe('running')
    expect(agentTrackerRowFromSubagent(child({ status: 'queued' })).state).toBe('queued')
    expect(agentTrackerSectionOf(agentTrackerRowFromSubagent(child({ status: asStatus('dispatched') })))).toBe('active')
  })

  it('roster rows are never stale — the stale rule is a delegation-feed concept', () => {
    // A roster child idle for hours is still live by construction (the roster
    // forgets ended children and streams progress); the official page paints
    // no stale marker on roster rows.
    const r = agentTrackerRowFromSubagent(child({ startedAt: NOW - 99 * MIN }))
    r.updated_at = (NOW - 99 * MIN) / 1000
    expect(isStaleAgentRow(r, NOW)).toBe(false)
  })

  it('an empty roster is a pass-through (the delegation feed renders unchanged)', () => {
    const delegations = [row({ delegation_id: 'd_a' }), row({ delegation_id: 'd_b', state: 'completed' })]
    // Ask #6 (owner, 2026-12-26): the pass-through now ALSO stamps the percent
    // estimate — settled rows read 100%; the active row has no live-child
    // signal, so it stays unknown (no key — the pane renders '—', never a
    // fabricated number). The feed rows themselves render unchanged.
    expect(mergeAgentTrackerRows(delegations, [])).toEqual([delegations[0], { ...delegations[1], percent: 100 }])
  })

  // ---------------------------------------------------------------------------
  // Double-display fix (owner field test 2026-12-26, video 02:46 ET): a
  // spawn_requested event creates a roster entry BEFORE delegate_task stamps
  // the delegation id on the child (progress.py: "the relay is built before
  // delegate_task stamps _delegation_id on the child"), so a freshly QUEUED
  // child's ghost entry carries no delegationId — `covered` misses its
  // durable feed row and BOTH render: a byte-identical double until the turn
  // flush (message.complete) drops the ghost. The merge correlates the ghost
  // to its feed row by goal (both carry the dispatch goal verbatim) and
  // suppresses the feed row; the ghost renders until the flush, then the feed
  // row takes over seamlessly. Launched children are unaffected: subagent.start
  // (and every later event) carries the delegation id once stamped.
  // ---------------------------------------------------------------------------

  it('a queued ghost without delegationId does not double its feed row', () => {
    const goal = 'Queue double-display field dummy'
    const delegations = [row({ delegation_id: 'deleg_q', state: 'queued', goal })]
    // The spawn_requested ghost: same goal, queued, NO delegationId.
    const roster = [child({ id: 'sa-0-ghost', status: 'queued', goal })]
    const merged = mergeAgentTrackerRows(delegations, roster)
    // ONE row — the ghost renders (it is the roster's live entry); the feed
    // row is suppressed until the ghost clears (turn flush), then returns.
    expect(merged).toHaveLength(1)
    expect(merged[0]?.delegation_id).toBe('sa-0-ghost')
    expect(merged[0]?.state).toBe('queued')
  })

  it('an in-turn queued child (no feed row) still renders — the correlation never eats it', () => {
    // In-turn subagents queue in the ThreadPoolExecutor, not the delegation
    // store: no feed row exists to correlate with, so the ghost must render.
    const merged = mergeAgentTrackerRows([], [child({ id: 'sa-0-turn', status: 'queued', goal: 'In-turn task' })])
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-turn'])
  })

  it('an ambiguous goal (two queued feed rows) index-pairs the ghost — no duplicate', () => {
    // Owner decision 2026-12-28 (fire #15 field report): the 2026-12-26
    // skip-on-ambiguous behavior double-rendered same-goal queued
    // delegations (ghost + feed row both paint). Index pairing now covers:
    // the ghost pairs with the FIRST queued feed row (feed order); the
    // surplus feed row renders as before.
    const delegations = [
      row({ delegation_id: 'd_amb1', state: 'queued', goal: 'Same goal' }),
      row({ delegation_id: 'd_amb2', state: 'queued', goal: 'Same goal' })
    ]
    const roster = [child({ id: 'sa-0-amb', status: 'queued', goal: 'Same goal' })]
    const merged = mergeAgentTrackerRows(delegations, roster)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-amb', 'd_amb2'])
  })

  it('a cross-session queued ghost correlates by goal too', () => {
    const goal = 'Cross-session queued mission'
    const delegations = [row({ delegation_id: 'deleg_x', state: 'queued', goal })]
    const cross = [{ sid: 'sess-B', progress: child({ id: 'sa-0-cross', status: 'queued', goal }) }]
    const merged = mergeAgentTrackerRows(delegations, [], cross)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-cross'])
  })

  // ---------------------------------------------------------------------------
  // Double-render fix (owner field report 2026-12-28, fire #15): TWO queued
  // delegations with verbatim-identical goal briefs rendered as FOUR rows
  // during a session-transition window — the 2026-12-26 goal-correlation
  // skips ambiguous goals (2+ queued feed rows), so each id-less ghost
  // rendered alongside its feed row. Index pairing covers the group: the
  // i-th id-less queued ghost suppresses the i-th queued feed row of the
  // same goal; surplus ghosts and surplus feed rows render as before.
  // ---------------------------------------------------------------------------

  it('two same-goal queued ghosts pair 1:1 with two queued feed rows', () => {
    const goal = 'Duplicate goal brief — fire #15 field dummy'
    const delegations = [
      row({ delegation_id: 'deleg_dup1', state: 'queued', goal }),
      row({ delegation_id: 'deleg_dup2', state: 'queued', goal })
    ]
    // Two spawn_requested ghosts: same goal, queued, NO delegationId.
    const roster = [
      child({ id: 'sa-0-ghost-a', status: 'queued', goal }),
      child({ id: 'sa-1-ghost-b', status: 'queued', goal })
    ]
    const merged = mergeAgentTrackerRows(delegations, roster)
    // TWO rows — each ghost suppresses exactly one feed row (index pairing);
    // before the fix this rendered FOUR (ghosts + both feed rows).
    expect(merged).toHaveLength(2)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-ghost-a', 'sa-1-ghost-b'])
  })

  it('attached + cross ghosts of one goal pair across the two feed rows', () => {
    // Deterministic pair order: the attached roster leads, cross follows —
    // the first ghost takes the first feed row, the second takes the second.
    const goal = 'Cross+attached same-goal mission'
    const delegations = [
      row({ delegation_id: 'deleg_x1', state: 'queued', goal }),
      row({ delegation_id: 'deleg_x2', state: 'queued', goal })
    ]
    const roster = [child({ id: 'sa-0-att', status: 'queued', goal })]
    const cross = [{ sid: 'sess-B', progress: child({ id: 'sa-0-cross', status: 'queued', goal }) }]
    const merged = mergeAgentTrackerRows(delegations, roster, cross)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-att', 'sa-0-cross'])
  })

  it('surplus same-goal ghosts render — pairing never over-suppresses', () => {
    // Invariant 2: ghosts outnumber the same-goal queued feed rows — the
    // first ghost pairs; the surplus ghosts render as before.
    const goal = 'Surplus ghosts goal'
    const delegations = [row({ delegation_id: 'deleg_one', state: 'queued', goal })]
    const roster = [
      child({ id: 'sa-0-g1', status: 'queued', goal }),
      child({ id: 'sa-1-g2', status: 'queued', goal }),
      child({ id: 'sa-2-g3', status: 'queued', goal })
    ]
    const merged = mergeAgentTrackerRows(delegations, roster)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-g1', 'sa-1-g2', 'sa-2-g3'])
  })

  it('non-queued statuses/states and mixed goals stay untouched', () => {
    // Invariant 7: only QUEUED ghosts pair — a running feed row of the same
    // goal is never suppressed, and running roster children never pair.
    const goal = 'Non-queued same goal'
    const ghosts = [
      child({ id: 'sa-0-g1', status: 'queued', goal }),
      child({ id: 'sa-1-g2', status: 'queued', goal })
    ]
    const runningFeed = [row({ delegation_id: 'deleg_nr', state: 'running', goal })]
    expect(mergeAgentTrackerRows(runningFeed, ghosts).map(r => r.delegation_id))
      .toEqual(['sa-0-g1', 'sa-1-g2', 'deleg_nr'])
    const runningGhosts = [
      child({ id: 'sa-2-r1', status: 'running', goal }),
      child({ id: 'sa-3-r2', status: 'running', goal })
    ]
    const queuedFeed = [
      row({ delegation_id: 'deleg_q1', state: 'queued', goal }),
      row({ delegation_id: 'deleg_q2', state: 'queued', goal })
    ]
    expect(mergeAgentTrackerRows(queuedFeed, runningGhosts)).toHaveLength(4)
    // Invariant 6: mixed goals pair independently (each goal is a singleton
    // here — the 2026-12-26 correlateQueuedGhost path, unchanged).
    const mixedFeed = [
      row({ delegation_id: 'deleg_a', state: 'queued', goal: 'Goal A' }),
      row({ delegation_id: 'deleg_b', state: 'queued', goal: 'Goal B' })
    ]
    const mixedRoster = [
      child({ id: 'sa-4-a', status: 'queued', goal: 'Goal A' }),
      child({ id: 'sa-5-b', status: 'queued', goal: 'Goal B' })
    ]
    expect(mergeAgentTrackerRows(mixedFeed, mixedRoster).map(r => r.delegation_id))
      .toEqual(['sa-4-a', 'sa-5-b'])
  })
})

describe('agent-tracker-expand-fix addendum #3: the pane-visibility predicate', () => {
  it('visible only in the slot where the footer rule renders, with rows, enabled', () => {
    expect(agentTrackerPaneVisible('top', 'top', false, 3)).toBe(true)
    expect(agentTrackerPaneVisible('top', 'bottom', false, 3)).toBe(false)
    expect(agentTrackerPaneVisible('bottom', 'bottom', false, 3)).toBe(true)
    expect(agentTrackerPaneVisible('bottom', 'top', false, 3)).toBe(false)
    expect(agentTrackerPaneVisible('off', 'top', false, 3)).toBe(false)
    expect(agentTrackerPaneVisible('top', 'top', false, 0)).toBe(false) // no rows → nothing above
    expect(agentTrackerPaneVisible('top', 'top', false, 3, false)).toBe(false) // gate off → stock fallback
  })

  it('native mode rides the top slot regardless of the bar position', () => {
    expect(agentTrackerPaneVisible('bottom', 'top', true, 3)).toBe(true)
    expect(agentTrackerPaneVisible('bottom', 'bottom', true, 3)).toBe(false)
    expect(agentTrackerPaneVisible('top', 'top', true, 3)).toBe(true)
    expect(agentTrackerPaneVisible('off', 'top', true, 3)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// LOCAL PATCH (agent-tracker-individual-rows, 2026-12-23): cross-session roster
// merge. Owner decision: parallel/fan-out sub-agents ALWAYS render as
// individual rows in the agents pane — regardless of which session dispatched
// them. The pane feeds useCrossSessionRoster()'s children (dispatching sid +
// normalized progress) into mergeAgentTrackerRows as the third argument; the
// merge stamps the sid as the row's origin_session (the chip), suppresses
// covered batches CROSS-session, and dedupes by subagent id defensively.
// ---------------------------------------------------------------------------

describe('agent-tracker-individual-rows: cross-session roster merge', () => {
  const child = (over: Partial<SubagentProgress> = {}): SubagentProgress => ({
    depth: 0,
    goal: 'Fix the compaction hooks',
    id: 'sa-0-aaa',
    index: 0,
    notes: [],
    parentId: null,
    status: 'running',
    taskCount: 1,
    thinking: [],
    toolCount: 0,
    tools: [],
    startedAt: NOW - 5 * MIN,
    ...over
  })

  const crossChild = (sid: string, over: Partial<SubagentProgress> = {}): CrossRosterChild => ({
    sid,
    progress: child(over)
  })

  it('(a) rows from a NON-attached session merge as individual LEADING rows', () => {
    // The owner's field case: session B (not attached) fanned out two children.
    // The pane attached to session A sees the delegation feed's batch row for
    // B's fan-out — the cross roster replaces it with the two individual rows.
    const delegations = [
      row({ delegation_id: 'deleg_fan', state: 'running', goal: '2 parallel subagents: A and B' }),
      row({ delegation_id: 'deleg_other', state: 'completed' })
    ]
    const cross = [
      crossChild('sess-B', { id: 'sa-0-aaa', delegationId: 'deleg_fan', goal: 'Fix the compaction hooks' }),
      crossChild('sess-B', { id: 'sa-1-bbb', delegationId: 'deleg_fan', goal: 'Implement the tracker fixes' })
    ]
    const merged = mergeAgentTrackerRows(delegations, [], cross)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-aaa', 'sa-1-bbb', 'deleg_other'])
    // Individual rows LEAD the merged list (running-at-top is the section's job).
    const { active, old } = agentTrackerSections(merged)
    expect(active.map(r => r.delegation_id)).toEqual(['sa-0-aaa', 'sa-1-bbb'])
    expect(old.map(r => r.delegation_id)).toEqual(['deleg_other'])
  })

  it('(b) covered-batch suppression works CROSS-session — while ANY child reports live', () => {
    // The batch row lives in the delegation feed (it is global state); the
    // children live in another session's roster. The batch suppresses anyway:
    // N individual rows, never N+1.
    const delegations = [row({ delegation_id: 'deleg_fan', state: 'running', goal: 'Batch mission' })]
    const cross = [crossChild('sess-B', { id: 'sa-0-aaa', delegationId: 'deleg_fan' })]
    const merged = mergeAgentTrackerRows(delegations, [], cross)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-aaa'])
    expect(merged.some(r => r.goal.includes('Batch mission'))).toBe(false)

    // The attached roster's children suppress too — one rule, both sources.
    const roster = [child({ id: 'sa-9-zzz', delegationId: 'deleg_fan' })]
    expect(mergeAgentTrackerRows(delegations, roster).map(r => r.delegation_id)).toEqual(['sa-9-zzz'])

    // Once the cross children CLEAR, the batch row RETURNS through the feed —
    // the settled record (frozen elapsed) is the history, exactly as today.
    const settled = [crossChild('sess-B', { id: 'sa-0-aaa', delegationId: 'deleg_fan', status: 'completed' })]
    expect(mergeAgentTrackerRows(delegations, [], settled).map(r => r.delegation_id)).toEqual(['deleg_fan'])
  })

  it('(c) dedupes by subagent id — a child never renders twice across sources/polls', () => {
    const delegations = [row({ delegation_id: 'deleg_fan', state: 'running' })]
    // Same child reported by BOTH the attached roster and a cross snapshot
    // (e.g. the session just became attached between polls): ONE row, and the
    // attached roster's copy wins (its progress may carry turn events).
    const attached = child({ id: 'sa-dup', delegationId: 'deleg_fan', goal: 'attached copy' })
    const cross = [crossChild('sess-B', { id: 'sa-dup', delegationId: 'deleg_fan', goal: 'cross copy' })]
    const merged = mergeAgentTrackerRows(delegations, [attached], cross)
    expect(merged.filter(r => r.delegation_id === 'sa-dup')).toHaveLength(1)
    expect(merged.find(r => r.delegation_id === 'sa-dup')?.goal).toBe('attached copy')

    // Repeat polls of the SAME cross session (the 1.5s refresh re-polling) —
    // the snapshot store change-detects, but the merge dedupes defensively:
    // even a duplicated cross list renders one row per child.
    const dupCross = [
      crossChild('sess-B', { id: 'sa-0-aaa', delegationId: 'deleg_fan' }),
      crossChild('sess-B', { id: 'sa-0-aaa', delegationId: 'deleg_fan' })
    ]
    expect(mergeAgentTrackerRows([], [], dupCross).map(r => r.delegation_id)).toEqual(['sa-0-aaa'])
  })

  it('(d) empty/failed cross roster is a pass-through — the batch row renders exactly as today', () => {
    // The fallback contract: a session whose poll failed (4001, transport) or
    // returned nothing contributes NO children — the delegation feed's batch
    // row renders unchanged (no regression, per the owner's requirement).
    const delegations = [row({ delegation_id: 'deleg_fan', state: 'running', goal: 'Batch mission' })]
    expect(mergeAgentTrackerRows(delegations, [], [])).toEqual(delegations)
    // And the 2-arg call (no cross argument at all) keeps working:
    expect(mergeAgentTrackerRows(delegations, [])).toEqual(delegations)
  })

  it('(e) cross rows carry the dispatching session as origin — the chip shows the SESSION, not the subagent tail', () => {
    const cross = [crossChild('agent:main:local:dm:local-feedface1234', { id: 'sa-0-aaa', delegationId: 'deleg_fan' })]
    const [r] = mergeAgentTrackerRows([], [], cross)
    expect(r?.origin_session).toBe('agent:main:local:dm:local-feedface1234')
    // The chip is the origin-session short-id tail ('1234'), NOT the
    // subagent-id tail ('0-aaa') the empty-origin fallback would render.
    expect(agentTrackerChip(r!.origin_session, r!.delegation_id)).toBe('1234')

    // The direct normalizer stamps the origin too:
    expect(agentTrackerRowFromSubagent(child({ id: 'sa-0-aaa' }), 'sess-B').origin_session).toBe('sess-B')

    // Empty origin keeps the EXISTING fallback (delegation-id tail) — the
    // attached roster's rows and any origin-less row are unchanged:
    const noOrigin = agentTrackerRowFromSubagent(child({ id: 'sa-0-aaa' }))
    expect(noOrigin.origin_session).toBe('')
    expect(agentTrackerChip(noOrigin.origin_session, noOrigin.delegation_id)).toBe('-aaa')
  })

  it('(f) F1: attached-roster rows are stamped with the ATTACHED session sid — the chip is the dispatching tail in every window', () => {
    // The attached roster IS the attached session's children.  mergeAgentTrackerRows
    // stamps them with the attached session's own sid (attachedSid) so the origin
    // chip shows the DISPATCHING session's tail here exactly as it shows it in
    // every other window (the cross loop above).  Before F1 these rows fell back
    // to the row's own subagent-id tail, so the same agent's chip differed per window.
    const attached = child({ id: 'sa-0-aaa', delegationId: 'deleg_fan' })
    const [r] = mergeAgentTrackerRows([], [attached], [], 'agent:main:local:dm:local-feedface1234')
    expect(r?.origin_session).toBe('agent:main:local:dm:local-feedface1234')
    // The chip is the origin-session short-id tail ('1234') — the dispatching
    // session's tail — NOT the subagent-id tail ('0-aaa') the old fallback used.
    expect(agentTrackerChip(r!.origin_session, r!.delegation_id)).toBe('1234')

    // Empty attachedSid (the caller has no sid) keeps the old fallback — the
    // origin stays empty and the chip falls back to the delegation-id tail.
    const [noSid] = mergeAgentTrackerRows([], [attached], [], '')
    expect(noSid.origin_session).toBe('')
  })

  it('cross rows lead in poll order (sid-sorted) and keep their own goals/elapsed', () => {
    const cross = [
      crossChild('sess-B', { id: 'sa-0-aaa', goal: 'Fix the compaction hooks', startedAt: NOW - 5 * MIN }),
      crossChild('sess-A', { id: 'sa-1-bbb', goal: 'Implement the tracker fixes', startedAt: NOW - 2 * MIN })
    ]
    const merged = mergeAgentTrackerRows([], [], cross)
    // The pane's transform sorts by sid; the merge preserves the order it is
    // given (attached roster first, then cross in the given order).
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-aaa', 'sa-1-bbb'])
    expect(merged[0]?.goal).toBe('Fix the compaction hooks')
    expect(merged[0]?.dispatched_at).toBe((NOW - 5 * MIN) / 1000)
    expect(merged[0]?.kind).toBe('subagent')
  })
})

// ---------------------------------------------------------------------------
// LOCAL PATCH (agent-tracker-active-only, owner request 2026-12-23): the
// ACTIVE-ONLY viewer mode. Click the header's 'N active' segment → the pane
// shows header + ACTIVE rows only; click elsewhere on the header → back to the
// FULL list; the collapse toggle keeps its collapsed<->expanded meaning and
// clears the mode; the mode lives in the per-session view atom and survives
// the poller's reset edges (spec 5). The RENDER side (segment hit-test, row
// sets, wheel range, header counts) is pinned in agentTrackerPane.test.tsx's
// active-only describe.
// ---------------------------------------------------------------------------

describe('agent-tracker-active-only: view mode (owner request 2026-12-23)', () => {
  it('the segment toggle flips the mode and leaves the collapse state on record (spec 2)', () => {
    _resetAgentTrackerPolling()
    // The previous mode: manually collapsed. The segment toggles the MODE only.
    $agentTrackerView.set({ manualCollapsed: true, scrollOffset: 0 })
    toggleAgentTrackerActiveOnly()
    expect($agentTrackerView.get().activeOnly).toBe(true)
    expect($agentTrackerView.get().manualCollapsed).toBe(true) // untouched
    // A second click returns to the PREVIOUS mode (spec 2: "clicking the same
    // segment again returns to the previous mode").
    toggleAgentTrackerActiveOnly()
    expect($agentTrackerView.get().activeOnly).toBe(false)
    expect($agentTrackerView.get().manualCollapsed).toBe(true) // still on record
  })

  it('the collapse toggle CLEARS active-only and keeps its collapsed<->expanded meaning (spec 4)', () => {
    _resetAgentTrackerPolling()
    $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0, activeOnly: true })
    // 2 active rows: the resolve says expanded → the toggle collapses…
    toggleAgentTrackerCollapsed(2)
    expect($agentTrackerView.get().activeOnly).toBe(false) // …and clears the mode
    expect($agentTrackerView.get().manualCollapsed).toBe(true)
    // …and keeps inverting for the rest of the session (current meaning).
    toggleAgentTrackerCollapsed(2)
    expect($agentTrackerView.get().manualCollapsed).toBe(false)
    expect($agentTrackerView.get().activeOnly).toBe(false)
  })

  it('exitAgentTrackerActiveOnly shows the FULL list — a collapsed pane expands (spec 3)', () => {
    _resetAgentTrackerPolling()
    $agentTrackerView.set({ manualCollapsed: true, scrollOffset: 0, activeOnly: true })
    exitAgentTrackerActiveOnly()
    expect($agentTrackerView.get().activeOnly).toBe(false)
    expect($agentTrackerView.get().manualCollapsed).toBe(false) // "if collapsed, expands"
  })

  it('the >0→0 completion edge PRESERVES active-only (spec 5 — the mode does not reset)', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      // Poll 1: one active row — the owner is in active-only mode.
      const request = vi
        .fn()
        .mockResolvedValue({ delegations: [row({ delegation_id: 'd_run', state: 'running' })] })
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0)
      $agentTrackerView.set({ manualCollapsed: false, scrollOffset: 0, activeOnly: true })
      // Poll 2: the last active row settles — the >0→0 EDGE re-arms auto-follow
      // (the ONE production reset path: it clears manualCollapsed)…
      request.mockResolvedValue({
        delegations: [row({ delegation_id: 'd_done', state: 'completed', completed_at: NOW / 1000 })]
      })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect($agentTrackerView.get().manualCollapsed).toBe(null) // …re-armed…
      expect($agentTrackerView.get().activeOnly).toBe(true) // …but the MODE survives (spec 5)
      stop()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })

  it('an active-row arrival does NOT clear the mode either (the snap edge is a spread)', async () => {
    vi.useFakeTimers()
    try {
      _resetAgentTrackerPolling()
      const request = vi
        .fn()
        .mockResolvedValue({ delegations: [row({ delegation_id: 'd_old', state: 'completed' })] })
      const stop = startAgentTrackerPoll({ gw: gwWith(request) })
      await vi.advanceTimersByTimeAsync(0)
      $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 0, activeOnly: true })
      // Poll 2: an active row arrives (0→N — the snap-to-top edge runs).
      request.mockResolvedValue({
        delegations: [
          row({ delegation_id: 'd_new', state: 'running' }),
          row({ delegation_id: 'd_old', state: 'completed' })
        ]
      })
      await vi.advanceTimersByTimeAsync(AGENT_TRACKER_POLL_MS)
      expect($agentTrackerView.get().activeOnly).toBe(true) // the mode survives the edge
      stop()
    } finally {
      vi.useRealTimers()
      _resetAgentTrackerPolling()
    }
  })

  it('the test-isolation reset clears the mode (absent = off)', () => {
    _resetAgentTrackerPolling()
    $agentTrackerView.set({ manualCollapsed: null, scrollOffset: 0, activeOnly: true })
    expect($agentTrackerView.get().activeOnly).toBe(true)
    resetAgentTrackerView()
    expect($agentTrackerView.get().activeOnly).toBeUndefined() // absent = off after reset
  })
})

// ---------------------------------------------------------------------------
// agent-old-cap (2026-12-23, owner GO ~21:35 ET): the 'old' section's 2-day
// age cap — DISPLAY-ONLY viewer filter ("lets do option 1, but instead of 3
// days lets do 2"). Spec: the-internal-agent-old-cap-spec.md (items 1, 2, 5).
// The cap must not touch DB rows, wire data, or the 48h resumable TTL.
// ---------------------------------------------------------------------------

describe('agent-old-cap: 2-day cap on the old section', () => {
  const DAY = 24 * 60 * MIN

  it('ships the 2-day constant, distinct from the stale-running window', () => {
    expect(AGENT_TRACKER_OLD_MAX_AGE_MS).toBe(2 * DAY)
    // Different job, different constant: STALE_AFTER_MS dims RUNNING rows
    // (liveness); the cap filters the settled backlog. Never reuse one for the other.
    expect(AGENT_TRACKER_OLD_MAX_AGE_MS).not.toBe(AGENT_TRACKER_STALE_AFTER_MS)
  })

  it('settled age reads completed_at, falling back to updated_at', () => {
    const r = row({
      state: 'completed',
      completed_at: (NOW - 90 * MIN) / 1000,
      updated_at: (NOW - 30 * MIN) / 1000
    })
    expect(agentTrackerSettledAgeMs(r, NOW)).toBe(90 * MIN) // completed_at wins
    // Settles WITHOUT a completion stamp (error/timeout/…) → updated_at.
    // GROUNDED: log_mtime_ms can NEVER be the settled age — the poller stats
    // transcript mtimes only for running rows, so settled rows carry null there.
    const r2 = row({ state: 'error', completed_at: null, updated_at: (NOW - 3 * DAY) / 1000 })
    expect(agentTrackerSettledAgeMs(r2, NOW)).toBe(3 * DAY)
  })

  it('an unageable row (no usable settle stamp) is kept — never hidden', () => {
    // A display-only filter must not eat a row it cannot measure.
    const unageable = row({ delegation_id: 'd_unageable', state: 'completed', completed_at: null, updated_at: 0 })
    expect(agentTrackerSettledAgeMs(unageable, NOW)).toBeNull()
    const { old, hiddenOld } = agentTrackerSections([unageable], NOW)
    expect(old.map(r => r.delegation_id)).toEqual(['d_unageable'])
    expect(hiddenOld).toBe(0)
  })

  it('settled rows past 2 days leave the old section; the boundary is > 2d', () => {
    const rows = [
      row({ delegation_id: 'd_just_under', state: 'completed', completed_at: (NOW - 2 * DAY + 1) / 1000 }),
      row({ delegation_id: 'd_exactly_2d', state: 'completed', completed_at: (NOW - 2 * DAY) / 1000 }),
      row({ delegation_id: 'd_just_over', state: 'completed', completed_at: (NOW - 2 * DAY - 1) / 1000 }),
      row({ delegation_id: 'd_fresh', state: 'completed', completed_at: (NOW - 60 * MIN) / 1000 })
    ]
    const { old, hiddenOld } = agentTrackerSections(rows, NOW)
    // ≤ 2d stays (boundary INCLUSIVE — "rows ≤ 2 days stay"); only > 2d caps.
    // RPC order inside the kept set is preserved (the cap never reshuffles).
    expect(old.map(r => r.delegation_id)).toEqual(['d_just_under', 'd_exactly_2d', 'd_fresh'])
    expect(hiddenOld).toBe(1)
  })

  it('the cap filters ONLY old — queued/active rows are never age-capped', () => {
    const ancient = { completed_at: null, updated_at: (NOW - 30 * DAY) / 1000 }
    const rows = [
      row({ delegation_id: 'd_run', state: 'running', ...ancient }),
      row({ delegation_id: 'd_stall', state: 'stalling', ...ancient }),
      row({ delegation_id: 'd_queued', state: 'queued', ...ancient })
    ]
    const { queued, active, old, hiddenOld } = agentTrackerSections(rows, NOW)
    expect(queued.map(r => r.delegation_id)).toEqual(['d_queued'])
    expect(active.map(r => r.delegation_id)).toEqual(['d_run', 'd_stall'])
    expect(old).toHaveLength(0)
    expect(hiddenOld).toBe(0)
  })

  it('the hidden count is old-section-only; kept rows keep RPC order', () => {
    const rows = [
      row({ delegation_id: 'd_capped1', state: 'completed', completed_at: (NOW - 3 * DAY) / 1000 }),
      row({ delegation_id: 'd_run', state: 'running' }),
      row({
        delegation_id: 'd_error_fallback',
        state: 'error',
        completed_at: null,
        updated_at: (NOW - 10 * MIN) / 1000
      }),
      row({ delegation_id: 'd_capped2', state: 'stopped', completed_at: (NOW - 5 * DAY) / 1000 })
    ]
    const { old, hiddenOld } = agentTrackerSections(rows, NOW)
    expect(old.map(r => r.delegation_id)).toEqual(['d_error_fallback'])
    expect(hiddenOld).toBe(2)
  })

  it('a settled roster row that somehow reaches old follows the SAME rule', () => {
    // mergeAgentTrackerRows only feeds IN_FLIGHT children, so this cannot happen
    // through the pane — but the cap must not special-case row kinds.
    const fresh = row({ delegation_id: 'sa_fresh', kind: 'subagent', state: 'completed', completed_at: (NOW - 60 * MIN) / 1000 })
    const ancient = row({ delegation_id: 'sa_ancient', kind: 'subagent', state: 'completed', completed_at: (NOW - 9 * DAY) / 1000 })
    const { old, hiddenOld } = agentTrackerSections([fresh, ancient], NOW)
    expect(old.map(r => r.delegation_id)).toEqual(['sa_fresh'])
    expect(hiddenOld).toBe(1)
  })

  it('defaults to wall-clock now — the pane never passes a clock', () => {
    // The pane calls agentTrackerSections(merged) with no nowMs: the ticker atom
    // arms lazily (active rows only) and would go stale settled-only, so the cap
    // reads wall-clock at call time. Pin the default against real timestamps
    // (the synthetic NOW fixture sits AHEAD of real now — negative age — so this
    // uses real-time rows).
    const realNow = Date.now()
    const rows = [
      row({ delegation_id: 'd_real_old', state: 'completed', completed_at: (realNow - 3 * DAY) / 1000 }),
      row({ delegation_id: 'd_real_fresh', state: 'completed', completed_at: (realNow - 60 * MIN) / 1000 })
    ]
    const { old, hiddenOld } = agentTrackerSections(rows) // no nowMs — the default
    expect(old.map(r => r.delegation_id)).toEqual(['d_real_fresh'])
    expect(hiddenOld).toBe(1)
    // The displayed old count (getAgentTrackerOldCount) is the CAPPED one.
    expect(getAgentTrackerOldCount(rows)).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Item 2 (agent-viewer-pass-3, TOKEN-USAGE COLUMN): per-agent token usage.
// TOKEN-DISPLAY FIX (2026-12-26): the cell stopped showing the fabricated '—'
// for settled rows — the delegation feed carries the totals the durable store
// recorded at settle.
// TOKEN NEW-METRIC ROUND (2026-12-26, owner GO): the cell's MEANING changed —
// it now renders the owner's "new tokens" metric = total OUTPUT + the final
// context size (the child's LAST API-call prompt), NOT the re-send-inflated
// billing total. The metric stamps ONLY when a final-context component was
// recorded. LIVE-TOKEN ROUND (2026-12-27, owner GO): live roster/cross rows
// take the SAME formula off the subagent.list snapshot's RUNNING counters
// (agentTrackerLiveTokensMetric), so the cell climbs mid-execution; a row
// with no positive window recorded (old settle rows; a child that has not
// completed an API call yet; an older gateway) carries no source and renders
// the honest '—'. The roster roll-up helpers stay as exported utilities, but
// the merge no longer feeds them to the cell.
// ---------------------------------------------------------------------------

describe('agent-viewer-pass-3 item 2: per-agent token totals (TOKEN-USAGE COLUMN)', () => {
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
    startedAt: NOW - 5 * MIN,
    ...over
  })

  it('agentTrackerTokenTotals rolls children into parents (id → input+output)', () => {
    const roster = [
      child({ id: 'sa-parent', inputTokens: 100, outputTokens: 50 }),
      child({ id: 'sa-child-a', parentId: 'sa-parent', inputTokens: 10, outputTokens: 5 }),
      child({ id: 'sa-child-b', parentId: 'sa-parent', inputTokens: 7, outputTokens: 3 })
    ]
    const totals = agentTrackerTokenTotals(roster)
    // The parent's aggregate includes its whole subtree: 100+50 + (10+5) + (7+3).
    expect(totals.get('sa-parent')).toBe(175)
    expect(totals.get('sa-child-a')).toBe(15)
    expect(totals.get('sa-child-b')).toBe(10)
  })

  it('only POSITIVE totals are present — no usage means no key (honest unknown)', () => {
    const roster = [
      child({ id: 'sa-used', inputTokens: 5, outputTokens: 0 }),
      child({ id: 'sa-fresh' }) // no usage recorded at all
    ]
    const totals = agentTrackerTokenTotals(roster)
    expect(totals.get('sa-used')).toBe(5)
    expect(totals.has('sa-fresh')).toBe(false)
  })

  it('agentTrackerDelegationTotals sums a batch TOP-LEVEL children only — nested fan-out never double counts', () => {
    const roster = [
      // Top-level child of deleg_fan, WITH its own nested child.
      child({ id: 'sa-top', delegationId: 'deleg_fan', parentId: null, inputTokens: 100, outputTokens: 50 }),
      child({ id: 'sa-nested', delegationId: 'deleg_fan', parentId: 'sa-top', inputTokens: 10, outputTokens: 5 }),
      // A second top-level child of the same batch.
      child({ id: 'sa-other', delegationId: 'deleg_fan', parentId: null, inputTokens: 1, outputTokens: 1 }),
      // A different batch.
      child({ id: 'sa-loose', delegationId: 'deleg_other', parentId: null, inputTokens: 2, outputTokens: 2 })
    ]
    const totals = agentTrackerDelegationTotals(roster)
    // sa-top's AGGREGATE (165 = its own 150 + its child's 15 — aggregate()
    // rolls the whole subtree) already includes sa-nested's usage — the skip
    // prevents counting sa-nested's 15 a SECOND time (which would land 182).
    // sa-other adds 2 → 167.
    expect(totals.get('deleg_fan')).toBe(167)
    expect(totals.get('deleg_other')).toBe(4)
  })

  it('the merge stamps a wire row with the new-tokens metric ONLY when the settle recorded the final-context component', () => {
    const delegations = [
      // Recorded post-metric-round: the wire carries final_context_tokens →
      // the cell stamps output + final context (the owner's metric).
      row({ delegation_id: 'deleg_metric', state: 'completed', input_tokens: 100, output_tokens: 50, final_context_tokens: 190_000 }),
      // Settled BEFORE the metric round: billing totals only, no final-context
      // component → NO metric (the honest '—'), even with roster billing around.
      row({ delegation_id: 'deleg_fan', state: 'completed', input_tokens: 100, output_tokens: 50 }),
      // A batch with nothing recorded at all: NO key.
      row({ delegation_id: 'deleg_quiet', state: 'completed' })
    ]
    const roster = [
      // A settled child of deleg_fan: NOT a roster row (settled children don't
      // render individually — the batch row comes back for them). Its billing
      // roll-up NEVER feeds the metric cell (billing input/output never enter
      // the metric; only a recorded final-context window does).
      child({ id: 'sa-top', delegationId: 'deleg_fan', status: 'completed', inputTokens: 100, outputTokens: 50 }),
      // A live roster row whose snapshot recorded NO window yet (billing only):
      // no metric source → honest '—' (LIVE-TOKEN ROUND 2026-12-27 stamps the
      // live metric the moment a positive window lands — pinned below).
      child({ id: 'sa-live', inputTokens: 3, outputTokens: 4 })
    ]
    const merged = mergeAgentTrackerRows(delegations, roster)
    expect(merged.find(r => r.delegation_id === 'deleg_metric')?.tokens).toBe(190_050) // 50 + 190_000
    expect(merged.find(r => r.delegation_id === 'deleg_fan')?.tokens).toBeUndefined()
    expect(merged.find(r => r.delegation_id === 'deleg_quiet')?.tokens).toBeUndefined()
    expect(merged.find(r => r.delegation_id === 'sa-live')?.tokens).toBeUndefined()
  })

  it('the merge stamps a MEASURED never-ran zero onto the dead row (never-ran record round)', () => {
    // NEVER-RAN RECORD ROUND (2026-12-29, owner GO): the fire-settle writer +
    // the historical backfill record a zero-usage entry for a child that
    // provably never ran; the gateway ships explicit 0 fields. The dead row's
    // cell stamps the honest measured 0 — '—' stays reserved for UNMEASURED
    // rows (no token fields on the wire at all).
    const delegations = [
      row({ delegation_id: 'deleg_never_ran', state: 'interrupted', input_tokens: 0, output_tokens: 0, final_context_tokens: 0 }),
      // An unmeasured dead row (no recorded usage): the honest '—' persists.
      row({ delegation_id: 'deleg_unmeasured', state: 'interrupted' })
    ]
    const merged = mergeAgentTrackerRows(delegations, [])
    expect(merged.find(r => r.delegation_id === 'deleg_never_ran')?.tokens).toBe(0)
    expect(merged.find(r => r.delegation_id === 'deleg_unmeasured')?.tokens).toBeUndefined()
  })

  it('a roster-less merge is a byte-identical pass-through (existing fixtures stay valid)', () => {
    const delegations = [row({ delegation_id: 'd_a' }), row({ delegation_id: 'd_b', state: 'completed' })]
    // Ask #6 (owner, 2026-12-26): byte-identical EXCEPT the percent stamp the
    // merge now adds — settled rows read 100%, active rows without a live-
    // child signal stay unknown (no key → '—' in the pane).
    expect(mergeAgentTrackerRows(delegations, [])).toEqual([delegations[0], { ...delegations[1], percent: 100 }])
  })

  // TOKEN NEW-METRIC ROUND (2026-12-26): agentTrackerNewTokensMetric is the
  // cell's single source — total OUTPUT + the final context size. The billing
  // INPUT never enters the metric (re-send volume is what inflated the old
  // cell 10-100x). These pin the formula + the honest-unknown edges.
  it('agentTrackerNewTokensMetric sums output + final context — never the billing input', () => {
    expect(agentTrackerNewTokensMetric({ output_tokens: 23_572_840, final_context_tokens: 190_000 })).toBe(23_762_840)
    // The billing input (47M in the old inflated cell) stays OUT of the metric.
    expect(agentTrackerNewTokensMetric({ input_tokens: 47_013_782, output_tokens: 5, final_context_tokens: 100 })).toBe(105)
  })

  it('agentTrackerNewTokensMetric is undefined without a recorded final-context component (old rows)', () => {
    // The old-round shape: billing totals only — no metric source, honest —.
    expect(agentTrackerNewTokensMetric({ input_tokens: 47_013_782, output_tokens: 23_572_840 })).toBeUndefined()
    expect(agentTrackerNewTokensMetric({})).toBeUndefined()
    // A zero/negative component is NOT a metric (never a fabricated number).
    expect(agentTrackerNewTokensMetric({ output_tokens: 10, final_context_tokens: 0 })).toBeUndefined()
    expect(agentTrackerNewTokensMetric({ output_tokens: 10, final_context_tokens: -5 })).toBeUndefined()
  })

  it('agentTrackerNewTokensMetric counts a missing output as zero — the window alone is still honest', () => {
    // Recorded output 0 (fully-cached window, empty response): metric = window.
    expect(agentTrackerNewTokensMetric({ output_tokens: 0, final_context_tokens: 12_345 })).toBe(12_345)
    expect(agentTrackerNewTokensMetric({ final_context_tokens: 12_345 })).toBe(12_345)
  })

  // NEVER-RAN RECORD ROUND (2026-12-29, owner GO): the fire-settle writer +
  // the historical backfill record a MEASURED never-ran entry for a child
  // that provably never ran; the gateway ships it as explicit 0 fields. The
  // metric returns the measured 0 (fact — not a fabricated value), so the
  // dead row's cell reads an honest 0 instead of '—'.
  it('agentTrackerNewTokensMetric returns the MEASURED zero for a never-ran record', () => {
    expect(agentTrackerNewTokensMetric({ output_tokens: 0, final_context_tokens: 0 })).toBe(0)
    // The billing input still never enters the formula.
    expect(agentTrackerNewTokensMetric({ input_tokens: 999, output_tokens: 0, final_context_tokens: 0 })).toBe(0)
    // HALF-zeros are NOT the measured pair — the positive-only rule holds.
    expect(agentTrackerNewTokensMetric({ final_context_tokens: 0 })).toBeUndefined()
    expect(agentTrackerNewTokensMetric({ output_tokens: 0 })).toBeUndefined()
    expect(agentTrackerNewTokensMetric({ output_tokens: 10, final_context_tokens: 0 })).toBeUndefined()
  })

  // LIVE-TOKEN ROUND (2026-12-27, owner GO): agentTrackerLiveTokensMetric is the
  // LIVE sibling of agentTrackerNewTokensMetric — the SAME "new tokens" formula
  // (output + final-context window) read off a RUNNING roster child instead of
  // a settled wire row. The cell climbs mid-execution off the subagent.list
  // snapshot's live counters. These pin formula parity + the honest-unknown
  // edges (no window yet → '—', never an invented number).
  it('agentTrackerLiveTokensMetric sums live output + the live window — the SAME formula as settle', () => {
    expect(agentTrackerLiveTokensMetric(child({ outputTokens: 23_572_840, finalContextTokens: 190_000 }))).toBe(23_762_840)
    // The billing input stays OUT of the metric (parity with the settle row).
    expect(agentTrackerLiveTokensMetric(child({ inputTokens: 47_013_782, outputTokens: 5, finalContextTokens: 100 }))).toBe(105)
  })

  it('agentTrackerLiveTokensMetric is undefined without a positive live window (honest —)', () => {
    // A child that has not completed an API call yet: no window → no metric.
    expect(agentTrackerLiveTokensMetric(child({ inputTokens: 1200, outputTokens: 340 }))).toBeUndefined()
    expect(agentTrackerLiveTokensMetric(child({}))).toBeUndefined()
    // A zero/negative window is NOT a metric (never a fabricated number).
    expect(agentTrackerLiveTokensMetric(child({ outputTokens: 10, finalContextTokens: 0 }))).toBeUndefined()
    expect(agentTrackerLiveTokensMetric(child({ outputTokens: 10, finalContextTokens: -5 }))).toBeUndefined()
  })

  it('agentTrackerLiveTokensMetric counts a missing live output as zero — the window alone is still honest', () => {
    expect(agentTrackerLiveTokensMetric(child({ finalContextTokens: 12_345 }))).toBe(12_345)
  })

  it('the merge stamps the LIVE metric on a running roster row once the snapshot carries the window', () => {
    const roster = [
      // A live child whose 1.5s snapshot delivered output 340 + window 50,000:
      // the cell climbs to 50,340 mid-execution (the owner's metric, live).
      child({ id: 'sa-live-metric', outputTokens: 340, finalContextTokens: 50_000 }),
      // A live child with billing but NO window yet: honest '—' (the window has
      // not been stamped — the child has not completed an API call, or the
      // gateway is older). The climb starts the moment the window lands.
      child({ id: 'sa-live-quiet', inputTokens: 1200, outputTokens: 340 })
    ]
    const merged = mergeAgentTrackerRows([], roster)
    expect(merged.find(r => r.delegation_id === 'sa-live-metric')?.tokens).toBe(50_340)
    expect(merged.find(r => r.delegation_id === 'sa-live-quiet')?.tokens).toBeUndefined()
  })

  it('cross-session roster rows carry the SAME live metric (the snapshot feeds them too)', () => {
    const cross = [{ sid: 'sess-b', progress: child({ id: 'sa-x', outputTokens: 100, finalContextTokens: 900 }) }]
    const merged = mergeAgentTrackerRows([], [], cross)
    expect(merged.find(r => r.delegation_id === 'sa-x')?.tokens).toBe(1000)
  })

  it('keeps a zero/null-usage wire row token-less — the pane renders the honest —', () => {
    const wire = row({ delegation_id: 'deleg_quiet', state: 'completed', input_tokens: 0, output_tokens: null })
    const merged = mergeAgentTrackerRows([wire], [])
    expect(merged[0]?.tokens).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Item 1 (agent-terminate-spec.md, agent-viewer-pass-3): the terminate-popup
// store helpers. The menu is a nanostores atom (not component state) because
// the pane mounts twice (sourceSide + nativeMode) and shares ONE menu; the
// helpers stay unit-testable without a mount. The option set is the spec's
// default proposal — the OWNER approves the full set at review.
// ---------------------------------------------------------------------------

describe('agent-viewer-pass-3 item 1: terminate-popup store helpers', () => {
  afterEach(() => {
    closeAgentTrackerMenu()
    resetAgentTrackerView()
  })

  it('the option set is VIEW-then-KILL (pass-3 follow-up: safe action first, Kill rightmost)', () => {
    // Owner pass-3 follow-up (~02:15 ET, spec §1): misclick protection — the
    // safe action (View transcript) renders LEFT, the destructive one (Kill)
    // sits farthest from it. The two-press confirm (next describe) is the
    // second layer of the same protection.
    expect(AGENT_ROW_MENU_OPTIONS).toEqual(['view', 'kill'])
  })

  it('openAgentTrackerMenu opens on a row; the SAME row toggles it closed', () => {
    openAgentTrackerMenu('deleg_a')
    expect($agentTrackerMenu.get()).toMatchObject({ rowId: 'deleg_a', index: 0 })
    // Clicking ANOTHER row MOVES the menu (one menu at a time).
    openAgentTrackerMenu('deleg_b')
    expect($agentTrackerMenu.get()?.rowId).toBe('deleg_b')
    // Clicking the SAME row again closes it.
    openAgentTrackerMenu('deleg_b')
    expect($agentTrackerMenu.get()).toBeNull()
  })

  it('moveAgentTrackerMenu wraps both ways and no-ops while closed', () => {
    moveAgentTrackerMenu(1) // closed → no-op
    expect($agentTrackerMenu.get()).toBeNull()
    openAgentTrackerMenu('deleg_a')
    moveAgentTrackerMenu(1)
    expect($agentTrackerMenu.get()?.index).toBe(1)
    moveAgentTrackerMenu(1) // wraps to the FIRST option
    expect($agentTrackerMenu.get()?.index).toBe(0)
    moveAgentTrackerMenu(-1) // wraps to the LAST option
    expect($agentTrackerMenu.get()?.index).toBe(AGENT_ROW_MENU_OPTIONS.length - 1)
  })

  it('agentTrackerMenuOption resolves the selection (view leads, kill last)', () => {
    openAgentTrackerMenu('deleg_a')
    expect(agentTrackerMenuOption($agentTrackerMenu.get()!)).toBe('view')
    moveAgentTrackerMenu(1)
    expect(agentTrackerMenuOption($agentTrackerMenu.get()!)).toBe('kill')
  })

  it('the view reset closes the popup deterministically', () => {
    openAgentTrackerMenu('deleg_a')
    resetAgentTrackerView()
    expect($agentTrackerMenu.get()).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Pass-3 follow-up (owner ~02:15 ET, spec §2): TWO-PRESS KILL. The FIRST
// confirm on 'kill' ARMS it (the pane flips the option label to 'Confirm',
// the menu stays open — nothing fires); the SECOND confirm FIRES the stop and
// closes. Three disarm paths: Esc (the pane disarms instead of closing while
// armed), navigation (any move disarms), and the timeout. View stays
// one-press (non-destructive). The pane-level key flow (Enter→arm→Enter→fire,
// Esc disarm, label flip) is pinned in agentTrackerPane.test.tsx.
// ---------------------------------------------------------------------------

describe('pass-3 follow-up: two-press Kill (arm-then-confirm) store helpers', () => {
  afterEach(() => {
    closeAgentTrackerMenu()
    resetAgentTrackerView()
  })

  it('arming flips the menu state; the menu STAYS open (armed ≠ fired)', () => {
    openAgentTrackerMenu('deleg_a')
    moveAgentTrackerMenu(1) // index 1 = 'kill'
    armAgentTrackerMenuKill()
    expect($agentTrackerMenu.get()).toMatchObject({ rowId: 'deleg_a', index: 1, armed: true })
  })

  it('disarming reverts armed; the menu stays open (the label reverts to Kill agent)', () => {
    openAgentTrackerMenu('deleg_a')
    moveAgentTrackerMenu(1)
    armAgentTrackerMenuKill()
    disarmAgentTrackerMenuKill()
    expect($agentTrackerMenu.get()?.armed).toBe(false)
    expect($agentTrackerMenu.get()).not.toBeNull()
  })

  it('arming is a no-op while the menu is closed or the selection is not on kill', () => {
    armAgentTrackerMenuKill() // closed → no-op
    expect($agentTrackerMenu.get()).toBeNull()
    openAgentTrackerMenu('deleg_a') // index 0 = 'view' — View never arms
    armAgentTrackerMenuKill()
    expect($agentTrackerMenu.get()?.armed).toBe(false)
  })

  it('NAVIGATION disarms (nav-away is a disarm path)', () => {
    openAgentTrackerMenu('deleg_a')
    moveAgentTrackerMenu(1)
    armAgentTrackerMenuKill()
    moveAgentTrackerMenu(-1)
    expect($agentTrackerMenu.get()?.armed).toBe(false)
    expect($agentTrackerMenu.get()?.index).toBe(0)
  })

  it('CLOSING disarms; a reopen starts unarmed', () => {
    openAgentTrackerMenu('deleg_a')
    moveAgentTrackerMenu(1)
    armAgentTrackerMenuKill()
    closeAgentTrackerMenu()
    openAgentTrackerMenu('deleg_a')
    expect($agentTrackerMenu.get()?.armed).toBe(false)
  })

  it('moving the menu to ANOTHER row starts unarmed', () => {
    openAgentTrackerMenu('deleg_a')
    moveAgentTrackerMenu(1)
    armAgentTrackerMenuKill()
    openAgentTrackerMenu('deleg_b')
    expect($agentTrackerMenu.get()).toMatchObject({ rowId: 'deleg_b', index: 0, armed: false })
  })

  it('the TIMEOUT disarms (the menu stays open) — the third disarm path', () => {
    vi.useFakeTimers()
    try {
      openAgentTrackerMenu('deleg_a')
      moveAgentTrackerMenu(1)
      armAgentTrackerMenuKill()
      vi.advanceTimersByTime(AGENT_MENU_ARM_TIMEOUT_MS - 1)
      expect($agentTrackerMenu.get()?.armed).toBe(true) // not yet
      vi.advanceTimersByTime(1)
      expect($agentTrackerMenu.get()?.armed).toBe(false) // timed out…
      expect($agentTrackerMenu.get()).not.toBeNull() // …but the menu stays open
    } finally {
      vi.useRealTimers()
    }
  })

  it('the view reset clears a pending arm with the menu', () => {
    openAgentTrackerMenu('deleg_a')
    moveAgentTrackerMenu(1)
    armAgentTrackerMenuKill()
    resetAgentTrackerView()
    expect($agentTrackerMenu.get()).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// agent-viewer-backlog (owner field tests 2026-12-24): items 1+2+3(a).
// ---------------------------------------------------------------------------

describe('agent-viewer-backlog item 1: origin-session dot coloring', () => {
  it('matches the attached session across both id dialects', () => {
    // Wire-format origin vs. the attached BARE sid (the sessions.id form).
    expect(
      agentTrackerRowIsFromAttachedSession(row({ origin_session: 'agent:main:local:dm:local-61f22a90e64b' }), 'local-61f22a90e64b')
    ).toBe(true)
    // Wire-format origin vs. the attached FULL wire form.
    expect(
      agentTrackerRowIsFromAttachedSession(
        row({ origin_session: 'agent:main:local:dm:local-61f22a90e64b' }),
        'agent:main:local:dm:local-61f22a90e64b'
      )
    ).toBe(true)
    // Bare vs. bare (roster rows are stamped with the attached sid itself).
    expect(agentTrackerRowIsFromAttachedSession(row({ origin_session: 'local-abc98765' }), 'abc98765')).toBe(true)
  })

  it('does not match a different session', () => {
    expect(
      agentTrackerRowIsFromAttachedSession(row({ origin_session: 'agent:main:local:dm:local-feedface4321' }), 'local-abc98765')
    ).toBe(false)
  })

  it('is inert without an attached sid or without an origin', () => {
    expect(agentTrackerRowIsFromAttachedSession(row(), null)).toBe(false)
    expect(agentTrackerRowIsFromAttachedSession(row(), undefined)).toBe(false)
    expect(agentTrackerRowIsFromAttachedSession(row(), '')).toBe(false)
    expect(agentTrackerRowIsFromAttachedSession(row({ origin_session: '' }), 'local-abc98765')).toBe(false)
  })
})

describe('agent-viewer-backlog item 2: the launch open-state is ACTIVE-only', () => {
  it('ships the launch constant and seeds the launch view state', () => {
    expect(AGENT_TRACKER_LAUNCH_ACTIVE_ONLY).toBe(true)
    const launch = buildAgentTrackerLaunchViewState()
    expect(launch.activeOnly).toBe(true)
    expect(launch.manualCollapsed).toBeNull()
    expect(launch.scrollOffset).toBe(0)
  })

  it('the view atom LAUNCHES with activeOnly seeded (the production open-state)', async () => {
    // A fresh module registry proves the ATOM's module-init value — the one
    // production sees at TUI launch. The static imports above hold the old
    // instance; this reads a pristine copy (no side effects at module load —
    // the poller starts from the pane's effect, never at import).
    vi.resetModules()
    const fresh = await import('../app/agentTrackerStore.js')
    expect(fresh.$agentTrackerView.get().activeOnly).toBe(true)
  })

  it('the test-isolation reset stays classic (absent = off) — the seed is one-shot', () => {
    _resetAgentTrackerPolling()
    expect($agentTrackerView.get().activeOnly).toBeUndefined()
  })
})

describe('agent-viewer-backlog item 3(a): clickable menu options — selection semantics', () => {
  it('a same-option click keeps the arm (click-to-confirm); a move disarms', () => {
    _resetAgentTrackerPolling()
    openAgentTrackerMenu('deleg_sel01')
    moveAgentTrackerMenu(1) // index 1 = kill
    armAgentTrackerMenuKill()
    expect($agentTrackerMenu.get()?.armed).toBe(true)
    selectAgentTrackerMenuOption(1) // same option: arm KEPT (second click fires)
    expect($agentTrackerMenu.get()?.armed).toBe(true)
    expect($agentTrackerMenu.get()?.index).toBe(1)
    selectAgentTrackerMenuOption(0) // move: disarm (the navigation rule)
    expect($agentTrackerMenu.get()?.armed).toBe(false)
    expect($agentTrackerMenu.get()?.index).toBe(0)
    closeAgentTrackerMenu()
  })

  it('is a no-op while the menu is closed or the index is out of range', () => {
    closeAgentTrackerMenu()
    selectAgentTrackerMenuOption(1)
    expect($agentTrackerMenu.get()).toBeNull()
    openAgentTrackerMenu('deleg_sel02')
    selectAgentTrackerMenuOption(99)
    expect($agentTrackerMenu.get()?.index).toBe(0)
    closeAgentTrackerMenu()
  })
})

// ---------------------------------------------------------------------------
// Race-attribution fix (brief the-internal-race-attribution-fix-brief-2026-12-28.md,
// item 1c; owner GO 2026-12-28 ~22:48 ET): a coordinator transition RE-POINTS a
// delegation's durable registration (async_delegations.origin_session) to the
// successor — but the roster/cross stamps are dispatch-time proxies (the
// attached sid / the polled session id). The cycle-7 field case: after the hop
// every chip still read the retired tail ('e7ba') because the feed row carrying
// the corrected origin was suppressed under the live child row. The merge must
// let the durable feed refresh the attribution chip when the registration has
// MOVED. Rows whose tails already match (the normal case), empty stamps (the
// delegation-id-tail fallback) and rows with no feed match (ghosts) stay
// byte-identical.
// ---------------------------------------------------------------------------
describe('race-attribution fix (2026-12-28): the chip tracks the MOVED registration', () => {
  const child = (over: Partial<SubagentProgress> = {}): SubagentProgress => ({
    depth: 0, goal: 'Fix the compaction hooks', id: 'sa-0-aaa', index: 0,
    notes: [], parentId: null, status: 'running', taskCount: 1,
    thinking: [], toolCount: 0, tools: [], startedAt: NOW - 5 * MIN, ...over
  })
  const RETIRED = 'local-f3f881aedb2f06e9cf5e62ce906095d01d1a8d38a4ea43ab3cb8f9da8609e7ba'
  const SUCCESSOR = 'local-509cd820e03a4a7e8585534b8d721abca45e0578627c8518238f8f0c70455488'

  it('a roster row whose delegation re-pointed to the successor renders the successor short-id', () => {
    const delegations = [row({
      delegation_id: 'deleg_q', state: 'running',
      origin_session: `agent:main:local:dm:${SUCCESSOR}`
    })]
    const roster = [child({ id: 'sa-0-aaa', delegationId: 'deleg_q' })]
    const merged = mergeAgentTrackerRows(delegations, roster, [], RETIRED)
    // The roster row leads; the feed row is covered by the live child.
    expect(merged).toHaveLength(1)
    // PRE-FIX: the chip carries the dispatch-time stamp (RETIRED tail) — the
    // cycle-7 field failure. POST-FIX: the durable feed's moved registration wins.
    // (shortSessionId strips the 'local-' prefix — the dialect the pane chips
    // render; compare tail-to-tail, the same matching agentTrackerRowIsFromAttachedSession uses.)
    expect(shortSessionId(merged[0]?.origin_session ?? '')).toBe(shortSessionId(SUCCESSOR))
  })

  it('cross rows track the moved registration too', () => {
    const delegations = [row({
      delegation_id: 'deleg_q', state: 'running',
      origin_session: `agent:main:local:dm:${SUCCESSOR}`
    })]
    const cross: CrossRosterChild[] = [
      { sid: RETIRED, progress: child({ id: 'sa-0-aaa', delegationId: 'deleg_q' }) }
    ]
    const merged = mergeAgentTrackerRows(delegations, [], cross, '')
    expect(merged).toHaveLength(1)
    expect(shortSessionId(merged[0]?.origin_session ?? '')).toBe(shortSessionId(SUCCESSOR))
  })

  it('the normal case is unchanged: matching tails keep the stamp byte-identical', () => {
    const delegations = [row({
      delegation_id: 'deleg_q', state: 'running',
      origin_session: 'agent:main:local:dm:local-abcd1234'
    })]
    const roster = [child({ id: 'sa-0-aaa', delegationId: 'deleg_q' })]
    const merged = mergeAgentTrackerRows(delegations, roster, [], 'local-abcd1234')
    expect(merged).toHaveLength(1)
    // Same tail either way — the row keeps the dispatch-time stamp EXACTLY.
    expect(merged[0]?.origin_session).toBe('local-abcd1234')
  })

  it('an empty stamp keeps the delegation-id-tail fallback (no feed override)', () => {
    const delegations = [row({
      delegation_id: 'deleg_q', state: 'running',
      origin_session: `agent:main:local:dm:${SUCCESSOR}`
    })]
    const roster = [child({ id: 'sa-0-aaa', delegationId: 'deleg_q' })]
    const merged = mergeAgentTrackerRows(delegations, roster, [], '')
    expect(merged).toHaveLength(1)
    expect(merged[0]?.origin_session).toBe('')
  })

  it('a row with no feed match keeps the dispatch-time stamp (ghost safety)', () => {
    const roster = [child({ id: 'sa-0-ghost', status: 'queued', goal: 'Queue double-display field dummy' })]
    const merged = mergeAgentTrackerRows([], roster, [], RETIRED)
    expect(merged).toHaveLength(1)
    expect(merged[0]?.origin_session).toBe(RETIRED)
  })
})

// ---------------------------------------------------------------------------
// INDIVIDUAL-ROWS ROUND (owner directives 2026-12-28 ~23:55 ET, fire #17;
// authority: the-internal-agent-row-individual-display-brief-2026-12-28.md
// R1-R4): a fan-out delegation NEVER renders as one grouped row — while
// running OR after completion. The '{n} parallel subagents: ' formula was
// removed from the record itself (agent/subagents/background.py); the feed
// carries the unit's per-child records (`children`) and the merge expands an
// uncovered fan-out row into one individual row per child, each named by the
// child's ACTUAL goal (R2), with the feed-override chip semantics surviving
// for per-child rows.
// ---------------------------------------------------------------------------

describe('agent-tracker individual-rows round: fan-out expansion (merge)', () => {
  const child = (over: Partial<SubagentProgress> = {}): SubagentProgress => ({
    depth: 0,
    goal: 'Fix the compaction hooks',
    id: 'sa-0-aaa',
    index: 0,
    notes: [],
    parentId: null,
    status: 'running',
    taskCount: 1,
    thinking: [],
    toolCount: 0,
    tools: [],
    startedAt: NOW - 5 * MIN,
    ...over
  })

  // A settled 2-child fan-out unit as the post-change feed ships it: the record
  // goal is the FIRST child's goal (background.py, n==1 path unchanged) and
  // `children` carries the per-child records.
  const fan = (over: Partial<AgentTrackerRow> = {}): AgentTrackerRow =>
    row({
      delegation_id: 'deleg_fan',
      state: 'completed',
      completed_at: NOW / 1000,
      delivery_state: 'delivered',
      goal: 'Review the PR',
      children: [
        { task_index: 0, goal: 'Review the PR', status: 'completed' },
        { task_index: 1, goal: 'Compare approach A', status: 'completed' }
      ],
      ...over
    })

  it('R2: completed fan-out children persist as individual rows — no combined row (the fire #17 field case)', () => {
    // The owner's field case: TWO 2-child batches completed under one
    // coordinator. Before this round the roster dropped the children and the
    // feed's combined row returned TWICE — both reading identically after
    // truncation. Now each unit expands into its children's individual rows.
    const delegations = [
      fan({
        delegation_id: 'deleg_a',
        children: [
          { task_index: 0, goal: 'Review the PR', status: 'completed' },
          { task_index: 1, goal: 'Compare approach A', status: 'completed' }
        ]
      }),
      fan({
        delegation_id: 'deleg_b', goal: 'Draft the release notes',
        children: [
          { task_index: 0, goal: 'Draft the release notes', status: 'completed' },
          { task_index: 1, goal: 'Verify the changelog links', status: 'completed' }
        ]
      })
    ]
    const merged = mergeAgentTrackerRows(delegations, [])
    expect(merged.map(r => r.goal)).toEqual([
      'Review the PR', 'Compare approach A', 'Draft the release notes', 'Verify the changelog links'
    ])
    // Synthesized per-child row keys — unique by construction; the UNIT's id
    // is never a row key (the combined row never renders).
    expect(merged.map(r => r.delegation_id)).toEqual(['deleg_a#0', 'deleg_a#1', 'deleg_b#0', 'deleg_b#1'])
    expect(merged.some(r => r.delegation_id === 'deleg_a' || r.delegation_id === 'deleg_b')).toBe(false)
    expect(merged.some(r => r.goal.includes('parallel subagents'))).toBe(false)
    // Every expanded row points at its unit — the pct-freeze + arrival-stamp
    // lookups read back through it.
    expect(merged.map(r => r.unit_delegation_id)).toEqual(['deleg_a', 'deleg_a', 'deleg_b', 'deleg_b'])
    // Completed children read 100% (the state-based stamp, per child).
    expect(merged.every(r => r.percent === 100)).toBe(true)
  })

  it('R1: a RUNNING fan-out with no live children yet expands too — never one grouped row', () => {
    // The children have not reported yet (the unit just dispatched, or the
    // runner is aggregating): the unit's state rides the unsettled children,
    // but the row count is still per-child — no combined row, ever.
    const merged = mergeAgentTrackerRows([fan({
      state: 'running', completed_at: null, delivery_state: 'pending',
      children: [
        { task_index: 0, goal: 'Review the PR' },
        { task_index: 1, goal: 'Compare approach A' }
      ]
    })], [])
    expect(merged.map(r => r.goal)).toEqual(['Review the PR', 'Compare approach A'])
    expect(merged.every(r => r.state === 'running')).toBe(true)
    expect(merged.every(r => r.unit_delegation_id === 'deleg_fan')).toBe(true)
  })

  it('covered suppression is unchanged: live children render, the feed row stays suppressed', () => {
    // While the children report live, the covered rule owns the rows — the
    // expansion never fires for a covered unit (the child rows ARE the rows).
    const delegations = [fan({
      state: 'running', completed_at: null, delivery_state: 'pending',
      children: [
        { task_index: 0, goal: 'Review the PR' },
        { task_index: 1, goal: 'Compare approach A' }
      ]
    })]
    const roster = [
      child({ id: 'sa-0-aaa', delegationId: 'deleg_fan', goal: 'Review the PR' }),
      child({ id: 'sa-1-bbb', delegationId: 'deleg_fan', goal: 'Compare approach A' })
    ]
    const merged = mergeAgentTrackerRows(delegations, roster)
    expect(merged.map(r => r.delegation_id)).toEqual(['sa-0-aaa', 'sa-1-bbb'])
    expect(merged.some(r => r.delegation_id.startsWith('deleg_fan#'))).toBe(false)
  })

  it('R4: identical child goals render distinguishably — deterministic occurrence suffix', () => {
    const kids = [
      { task_index: 0, goal: 'Summarize the Q3 report', status: 'completed' },
      { task_index: 1, goal: 'Summarize the Q3 report', status: 'completed' }
    ]
    const merged = mergeAgentTrackerRows([fan({ children: kids })], [])
    expect(merged.map(r => r.goal)).toEqual(['Summarize the Q3 report #1', 'Summarize the Q3 report #2'])
    // Deterministic: the same row set renders the same suffixes.
    expect(mergeAgentTrackerRows([fan({ children: kids })], []).map(r => r.goal)).toEqual(merged.map(r => r.goal))
    // Only CHILD rows are suffixed: a unit-level row sharing the goal keeps
    // its verbatim goal (the count still disambiguates the children).
    const mixed = mergeAgentTrackerRows([
      fan({ delegation_id: 'deleg_c', children: kids }),
      row({ delegation_id: 'deleg_single', state: 'completed', goal: 'Summarize the Q3 report' })
    ], [])
    expect(mixed.map(r => r.goal)).toEqual([
      'Summarize the Q3 report #1', 'Summarize the Q3 report #2', 'Summarize the Q3 report'
    ])
    // Distinct goals (the field case) render verbatim — no suffix noise.
    const distinct = mergeAgentTrackerRows([fan({ children: [
      { task_index: 0, goal: 'Review the PR', status: 'completed' },
      { task_index: 1, goal: 'Compare approach A', status: 'completed' }
    ] })], [])
    expect(distinct.map(r => r.goal)).toEqual(['Review the PR', 'Compare approach A'])
  })

  it('R2: per-child state — the child\'s own terminal state wins; unsettled children inherit the unit\'s', () => {
    const merged = mergeAgentTrackerRows([fan({
      children: [
        { task_index: 0, goal: 'Review the PR', status: 'failed' },
        { task_index: 1, goal: 'Compare approach A' } // unsettled → the unit's state
      ]
    })], [])
    expect(merged.map(r => r.state)).toEqual(['failed', 'completed'])
  })

  it('R2: per-child tokens — the child\'s OWN counters, never the unit\'s batch totals', () => {
    const merged = mergeAgentTrackerRows([fan({
      // The unit's batch totals must NOT leak onto the child rows.
      input_tokens: 99_999, output_tokens: 88_888, final_context_tokens: 77_777,
      children: [
        { task_index: 0, goal: 'Review the PR', status: 'completed',
          input_tokens: 100, output_tokens: 500, final_context_tokens: 1_000 },
        { task_index: 1, goal: 'Compare approach A', status: 'completed' } // no counters → honest '—'
      ]
    })], [])
    expect(merged[0]?.tokens).toBe(1_500) // the child's own metric: 500 + 1000
    expect(merged[0]?.output_tokens).toBe(500)
    expect(merged[0]?.final_context_tokens).toBe(1_000)
    expect(merged[1]?.tokens).toBeUndefined() // never the batch sum
    expect(merged[1]?.output_tokens).toBeNull()
    expect(merged[1]?.final_context_tokens).toBeNull()
  })

  it('a 1-child fan-out (or no children on the wire) renders the record verbatim — the n==1 path', () => {
    // The brief pins it: the single-task path uses unit_goals[0] and is kept.
    const one = mergeAgentTrackerRows([fan({
      delegation_id: 'deleg_one', goal: 'Solo task',
      children: [{ task_index: 0, goal: 'Solo task', status: 'completed' }]
    })], [])
    expect(one).toHaveLength(1)
    expect(one[0]?.delegation_id).toBe('deleg_one') // NOT expanded, NOT suffixed
    expect(one[0]?.goal).toBe('Solo task')
    const none = mergeAgentTrackerRows([row({ delegation_id: 'deleg_plain', goal: 'Plain single task' })], [])
    expect(none).toHaveLength(1)
    expect(none[0]?.delegation_id).toBe('deleg_plain')
    expect(none[0]?.goal).toBe('Plain single task')
  })

  it('R2: chip attribution — expanded rows carry the feed\'s origin (the CURRENT registration)', () => {
    // The race-attribution fix's feed-wins semantics survive for per-child
    // rows: the feed row IS the override — every expanded child row renders
    // the feed's origin tail, never the attached-session stamp's.
    const merged = mergeAgentTrackerRows([fan({
      origin_session: 'agent:main:local:dm:local-successor99',
      children: [
        { task_index: 0, goal: 'Review the PR', status: 'completed' },
        { task_index: 1, goal: 'Compare approach A', status: 'completed' }
      ]
    })], [], [], 'local-retired11')
    expect(merged.map(r => r.origin_session)).toEqual([
      'agent:main:local:dm:local-successor99', 'agent:main:local:dm:local-successor99'
    ])
    expect(merged.map(r => agentTrackerChip(r.origin_session, r.delegation_id))).toEqual(['or99', 'or99'])
  })

  it('the TERMINATION-TIME pct freeze reads back through unit_delegation_id', () => {
    resetAgentTracker() // isolate the in-session freeze from earlier cases
    try {
      // Tick 1: the unit's child is live with a verify-family tool window —
      // the merge records the band under the UNIT's id (the live loop).
      const live = mergeAgentTrackerRows([fan({
        delegation_id: 'deleg_freezr', state: 'running', completed_at: null, delivery_state: 'pending',
        children: [
          { task_index: 0, goal: 'Review the PR' },
          { task_index: 1, goal: 'Compare approach A' }
        ]
      })], [child({ id: 'sa-0-aaa', delegationId: 'deleg_freezr', tools: ['browser_navigate'] })])
      expect(live).toHaveLength(1) // the live child covers the unit
      // Tick 2: the unit died mid-flight and the children cleared — the
      // expanded dead rows read the freeze recorded under the UNIT's id
      // (young-death floor 0, then the freeze wins).
      const dead = mergeAgentTrackerRows([fan({
        delegation_id: 'deleg_freezr', state: 'interrupted', completed_at: NOW / 1000,
        delivery_state: 'dropped',
        children: [
          { task_index: 0, goal: 'Review the PR' },
          { task_index: 1, goal: 'Compare approach A' }
        ]
      })], [])
      expect(dead.map(r => r.percent)).toEqual([80, 80]) // VERIFYING band, never 100
      // A unit that never climbed (no freeze) shows the honest 0% young-death
      // floor on its dead expanded rows.
      const young = mergeAgentTrackerRows([fan({
        delegation_id: 'deleg_youngd', state: 'interrupted', completed_at: NOW / 1000,
        delivery_state: 'dropped',
        children: [
          { task_index: 0, goal: 'Review the PR' },
          { task_index: 1, goal: 'Compare approach A' }
        ]
      })], [])
      expect(young.map(r => r.percent)).toEqual([0, 0])
    } finally {
      resetAgentTracker()
    }
  })
})

// ---------------------------------------------------------------------------
// R6 REAL-TIME SYNCED SEQUENCING (owner decision 2026-12-28, option B —
// movement; authority: the-internal-agent-row-individual-display-brief-2026-12-28.md
// R6): a row's session attribution/grouping FOLLOWS the current durable
// registration (async_delegations.origin_session + child lineage), poll-synced
// (one delegation-feed poll cycle, never instant). A transfer (fire-time
// repoint + re-parent) MOVES the row to the destination's group: clean single
// transition — no duplicate row mid-move, no stale ghost in the old group,
// chip and position never contradicting. QUEUED + repointed rows show the
// DESTINATION with QUEUED lifecycle state (the registration IS the
// destination; drain timing is lifecycle, not location). A registration that
// never moved (freezer/settled rows — the handoff only re-points QUEUED
// records) STAYS in its original group: accurate, not stale.
// ---------------------------------------------------------------------------

describe('agent-tracker R6 real-time synced sequencing (merge)', () => {
  const RETIRED_ORIGIN = 'agent:main:local:dm:local-retired11'
  const SUCCESSOR_ORIGIN = 'agent:main:local:dm:local-successor99'
  const kid = (i: number, goal: string) => ({ task_index: i, goal })

  const queuedFan = (origin: string): AgentTrackerRow =>
    row({
      delegation_id: 'deleg_handoff',
      state: 'queued',
      delivery_state: 'pending',
      origin_session: origin,
      goal: 'Review the PR',
      children: [kid(0, 'Review the PR'), kid(1, 'Compare approach A')]
    })

  const child = (over: Partial<SubagentProgress> = {}): SubagentProgress => ({
    depth: 0,
    goal: 'Fix the compaction hooks',
    id: 'sa-0-aaa',
    index: 0,
    notes: [],
    parentId: null,
    status: 'running',
    taskCount: 1,
    thinking: [],
    toolCount: 0,
    tools: [],
    startedAt: NOW - 5 * MIN,
    ...over
  })

  it('queued-shows-destination: a repointed queued fan-out renders the DESTINATION with QUEUED state', () => {
    // The fire-time handoff re-pointed the durable registration to the
    // successor BEFORE the drain launched anything: the registration IS the
    // destination ("where it's going"); drain timing is lifecycle, not
    // location. Every expanded child row shows the destination + QUEUED.
    const merged = mergeAgentTrackerRows([queuedFan(SUCCESSOR_ORIGIN)], [])
    expect(merged.map(r => r.origin_session)).toEqual([SUCCESSOR_ORIGIN, SUCCESSOR_ORIGIN])
    expect(merged.map(r => r.delegation_id)).toEqual(['deleg_handoff#0', 'deleg_handoff#1'])
    expect(merged.every(r => r.state === 'queued')).toBe(true)
    // Chip and position never contradict: the chip is the destination's tail,
    // the section the QUEUED lifecycle state.
    expect(merged.map(r => agentTrackerChip(r.origin_session, r.delegation_id))).toEqual(['or99', 'or99'])
    const { queued } = agentTrackerSections(merged)
    expect(queued).toHaveLength(2)
  })

  it('transition-move: the row MOVES to the destination group on the next poll — no stale ghost in the old group', () => {
    // Poll 1 (pre-transfer): the fan-out is queued under the retiring session.
    const before = mergeAgentTrackerRows([queuedFan(RETIRED_ORIGIN)], [])
    expect(before.map(r => r.origin_session)).toEqual([RETIRED_ORIGIN, RETIRED_ORIGIN])
    // The fire: the handoff re-points the durable registration to the
    // successor (one guarded write). Poll 2 reads the CURRENT registration —
    // the merge is stateless, so the rows' attribution FOLLOWS it
    // (poll-synced: the honest bound is one poll cycle, never instant).
    const after = mergeAgentTrackerRows([queuedFan(SUCCESSOR_ORIGIN)], [])
    expect(after.map(r => r.origin_session)).toEqual([SUCCESSOR_ORIGIN, SUCCESSOR_ORIGIN])
    // No stale ghost left in the old group: no row carries the retired tail.
    expect(after.some(r => r.origin_session.includes('retired11'))).toBe(false)
    // Row identity is stable across the move (same synthesized keys — React
    // keys / menu anchors don't churn): a clean single transition.
    expect(after.map(r => r.delegation_id)).toEqual(before.map(r => r.delegation_id))
  })

  it('no-duplicate-during-transition: exactly one row per child through the move', () => {
    // The feed ships ONE row per delegation and the rendered set is replaced
    // wholesale each poll — the move can never paint both groups at once, and
    // no combined/unit-level row ever joins the stack.
    const a = mergeAgentTrackerRows([queuedFan(RETIRED_ORIGIN)], [])
    const b = mergeAgentTrackerRows([queuedFan(SUCCESSOR_ORIGIN)], [])
    for (const merged of [a, b]) {
      expect(merged).toHaveLength(2) // one row per child — never 3, never 4
      expect(new Set(merged.map(r => r.delegation_id)).size).toBe(2) // unique keys
      expect(merged.every(r => r.unit_delegation_id === 'deleg_handoff')).toBe(true)
    }
    // The live-child path keeps the same guarantee: while roster children
    // report, the feed row stays suppressed — no duplicate during the handoff.
    const roster = [child({ id: 'sa-0-aaa', delegationId: 'deleg_handoff', goal: 'Review the PR' })]
    const live = mergeAgentTrackerRows([queuedFan(RETIRED_ORIGIN)], roster)
    expect(live.map(r => r.delegation_id)).toEqual(['sa-0-aaa'])
  })

  it('freezer-stays: a settled row whose registration never moved stays in its original group', () => {
    resetAgentTracker() // isolate the in-session freeze from earlier cases
    try {
      const dead = (): AgentTrackerRow => row({
        delegation_id: 'deleg_freezer',
        state: 'interrupted',
        delivery_state: 'dropped',
        completed_at: NOW / 1000,
        updated_at: NOW / 1000,
        origin_session: RETIRED_ORIGIN,
        goal: 'Review the PR',
        children: [kid(0, 'Review the PR'), kid(1, 'Compare approach A')]
      })
      // Tick 1: a live child recorded the pct freeze under the UNIT's id.
      mergeAgentTrackerRows([row({
        delegation_id: 'deleg_freezer',
        state: 'running',
        delivery_state: 'pending',
        origin_session: RETIRED_ORIGIN,
        goal: 'Review the PR',
        children: [kid(0, 'Review the PR'), kid(1, 'Compare approach A')]
      })], [child({ id: 'sa-0-aaa', delegationId: 'deleg_freezer', tools: ['browser_navigate'] })])
      // Consecutive polls after the death: the registration never moved (the
      // handoff only re-points QUEUED records), so the frozen rows STAY in
      // their original group — accurate, not stale; do not "move" them.
      const p1 = mergeAgentTrackerRows([dead()], [])
      const p2 = mergeAgentTrackerRows([dead()], [])
      expect(p1.map(r => r.origin_session)).toEqual([RETIRED_ORIGIN, RETIRED_ORIGIN])
      expect(p2.map(r => r.origin_session)).toEqual(p1.map(r => r.origin_session))
      // The freeze reads back through unit_delegation_id — and never reshuffles.
      expect(p1.map(r => r.percent)).toEqual([80, 80])
      expect(p2.map(r => r.percent)).toEqual([80, 80])
      expect(p1.map(r => r.goal)).toEqual(['Review the PR', 'Compare approach A'])
      expect(p2.map(r => r.goal)).toEqual(p1.map(r => r.goal))
    } finally {
      resetAgentTracker()
    }
  })
})

// ---------------------------------------------------------------------------
// FAILED-METRICS ROUND (owner directive 2026-12-29 ~04:20 ET, verbatim: "I
// want no metric fields to be empty and I want them to truly reflect the token
// usage before failure, the actual percent stage it failed at and the actual
// time that it failed at."): the death-row backfill — the in-session token
// freeze + the settle-stamp resolution. GROUNDED against state.db (mode=ro)
// 2026-12-29: the owner's screenshot pair (deleg_20f82eb1 / deleg_01091804)
// are fire-settled 'interrupted' rows — completed_at NULL on ALL 11
// interrupted rows (the queue-handoff fire-settle CAS flip, NOT
// record_delegation_completion), updated_at = the CAS flip's stamp, child
// sessions recorded ZERO usage (never ran: no API call ever completed, so no
// positive window exists to freeze — the honest '—' is the floor for them).
// ---------------------------------------------------------------------------

describe('FAILED-METRICS ROUND: death-row backfill (token freeze + settle stamp)', () => {
  const child = (over: Partial<SubagentProgress> = {}): SubagentProgress => ({
    depth: 0,
    goal: 'Fix the compaction hooks',
    id: 'sa-0-aaa',
    index: 0,
    notes: [],
    parentId: null,
    status: 'running',
    taskCount: 1,
    thinking: [],
    toolCount: 0,
    tools: [],
    startedAt: NOW - 5 * MIN,
    ...over
  })

  it('a dead row whose live child was watched reads the frozen token metric back', () => {
    resetAgentTracker() // isolate the in-session freeze from earlier cases
    try {
      // Tick 1: the child is live with a recorded window — the merge stamps its
      // live metric AND records it under the delegation id (the freeze).
      const live = mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_dead', state: 'running', completed_at: null })],
        [child({ id: 'sa-0-x', delegationId: 'deleg_dead', outputTokens: 1200, finalContextTokens: 48000 })]
      )
      expect(live).toHaveLength(1) // the live child covers the feed row
      expect(live[0]?.tokens).toBe(49200) // output 1200 + window 48000 — the climb the owner watched
      // Tick 2: the child dies; the feed row returns settled with NO recorded
      // usage (the fire-settle shape: result_json NULL) — the freeze reads back
      // instead of the honest '—'.
      const dead = mergeAgentTrackerRows(
        [row({
          delegation_id: 'deleg_dead', state: 'interrupted', completed_at: null,
          input_tokens: null, output_tokens: null, final_context_tokens: null
        })],
        []
      )
      expect(dead).toHaveLength(1)
      expect(dead[0]?.tokens).toBe(49200) // the pre-failure metric, not empty
    } finally {
      resetAgentTracker()
    }
  })

  it("the wire's recorded usage always wins over the freeze", () => {
    resetAgentTracker()
    try {
      mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_wire', state: 'running' })],
        [child({ id: 'sa-0-w', delegationId: 'deleg_wire', outputTokens: 100, finalContextTokens: 40000 })]
      )
      const dead = mergeAgentTrackerRows(
        [row({
          delegation_id: 'deleg_wire', state: 'interrupted', completed_at: NOW / 1000,
          output_tokens: 1000, final_context_tokens: 30000
        })],
        []
      )
      expect(dead[0]?.tokens).toBe(31000) // 1000 + 30000 — the durable settle, not the 40100 freeze
    } finally {
      resetAgentTracker()
    }
  })

  it('no freeze, no backfill: a row that died before the session keeps the honest —', () => {
    resetAgentTracker()
    try {
      const dead = mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_pre', state: 'interrupted', completed_at: null })],
        []
      )
      expect(dead[0]?.tokens).toBeUndefined()
    } finally {
      resetAgentTracker()
    }
  })

  it('expanded fan-out child rows never read the unit freeze (misattribution guard)', () => {
    resetAgentTracker()
    try {
      // Tick 1: the unit's child is live — the freeze records under the UNIT's id.
      const live = mergeAgentTrackerRows(
        [row({
          delegation_id: 'deleg_unit', state: 'running',
          children: [{ task_index: 0, goal: 'A' }, { task_index: 1, goal: 'B' }]
        })],
        [child({ id: 'sa-0-a', delegationId: 'deleg_unit', outputTokens: 500, finalContextTokens: 20000 })]
      )
      expect(live[0]?.tokens).toBe(20500)
      // Tick 2: the unit dies with its children still on the wire — the
      // expanded dead rows keep their OWN counters only: the unit-keyed
      // freeze belongs to no single child.
      const dead = mergeAgentTrackerRows(
        [row({
          delegation_id: 'deleg_unit', state: 'interrupted', completed_at: null,
          children: [
            { task_index: 0, goal: 'A', status: 'interrupted' },
            { task_index: 1, goal: 'B', status: 'interrupted' }
          ]
        })],
        []
      )
      expect(dead).toHaveLength(2)
      expect(dead.every(r => r.tokens === undefined)).toBe(true)
    } finally {
      resetAgentTracker()
    }
  })

  it('last-seen, not peak: a compaction drop near death is retained as-is', () => {
    resetAgentTracker()
    try {
      const liveRow = row({ delegation_id: 'deleg_compact', state: 'running' })
      mergeAgentTrackerRows(
        [liveRow],
        [child({ id: 'sa-0-c', delegationId: 'deleg_compact', outputTokens: 1200, finalContextTokens: 48000 })]
      )
      // The window shrinks (compaction) — the live cell drops to 21200; the
      // freeze is LAST-SEEN (what the owner's cell displayed at the last poll
      // before death), never a peak the cell never showed at the moment of death.
      mergeAgentTrackerRows(
        [liveRow],
        [child({ id: 'sa-0-c', delegationId: 'deleg_compact', outputTokens: 1200, finalContextTokens: 20000 })]
      )
      const dead = mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_compact', state: 'interrupted', completed_at: null })],
        []
      )
      expect(dead[0]?.tokens).toBe(21200)
    } finally {
      resetAgentTracker()
    }
  })

  it('resetAgentTracker clears the token freeze (a reset resurrects nothing)', () => {
    try {
      mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_reset', state: 'running' })],
        [child({ id: 'sa-0-r', delegationId: 'deleg_reset', outputTokens: 10, finalContextTokens: 1000 })]
      )
      resetAgentTracker()
      const dead = mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_reset', state: 'interrupted', completed_at: null })],
        []
      )
      expect(dead[0]?.tokens).toBeUndefined()
    } finally {
      resetAgentTracker()
    }
  })

  it('a child without a positive window records nothing into the freeze', () => {
    resetAgentTracker()
    try {
      // The screenshot pair's exact shape: the children never ran (no API call
      // completed) — billing-only counters, no window. The freeze records
      // NOTHING, and the dead rows keep the honest floor.
      mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_quiet', state: 'running' })],
        [child({ id: 'sa-0-q', delegationId: 'deleg_quiet', inputTokens: 1200, outputTokens: 340 })]
      )
      const dead = mergeAgentTrackerRows(
        [row({ delegation_id: 'deleg_quiet', state: 'interrupted', completed_at: null })],
        []
      )
      expect(dead[0]?.tokens).toBeUndefined()
    } finally {
      resetAgentTracker()
    }
  })
})

describe('FAILED-METRICS ROUND: agentTrackerSettledStampSec (the settle stamp resolution)', () => {
  it('the wire completed_at wins when positive', () => {
    expect(
      agentTrackerSettledStampSec(row({ state: 'completed', completed_at: 1000, updated_at: 2000 }), undefined)
    ).toBe(1000)
  })

  it('the in-session arrival stamp is second (the ETA round fallback stays intact)', () => {
    expect(
      agentTrackerSettledStampSec(row({ state: 'completed', completed_at: null, updated_at: 2000 }), 5000)
    ).toBe(5)
  })

  it('a SETTLED row with NULL completed_at falls back to updated_at (the fire-settle CAS case)', () => {
    // The screenshot pair's shape: 'interrupted', completed_at NULL, updated_at
    // = the CAS flip's stamp. The elapsed cell already freezes here; the
    // termination clock must paint the SAME moment, not blank.
    const dead = row({
      delegation_id: 'deleg_20f82eb1', state: 'interrupted', completed_at: null, updated_at: 1798507540
    })
    expect(agentTrackerSettledStampSec(dead, undefined)).toBe(1798507540)
    // Every settled state that can carry a NULL stamp improves the same way.
    expect(agentTrackerSettledStampSec(row({ state: 'error', completed_at: null, updated_at: 42 }), undefined)).toBe(42)
    expect(agentTrackerSettledStampSec(row({ state: 'completed', completed_at: null, updated_at: 42 }), undefined)).toBe(42)
  })

  it('live rows (queued/active) carry NO settle stamp — their eta branches never read one', () => {
    expect(agentTrackerSettledStampSec(row({ state: 'running', completed_at: null, updated_at: 2000 }), undefined)).toBeNull()
    expect(agentTrackerSettledStampSec(row({ state: 'stalling', completed_at: null, updated_at: 2000 }), undefined)).toBeNull()
    expect(agentTrackerSettledStampSec(row({ state: 'queued', completed_at: null, updated_at: 2000 }), undefined)).toBeNull()
  })

  it('a roster row never falls back to its merge-time updated_at (that stamp is not a settle moment)', () => {
    // agentTrackerRowFromSubagent stamps updated_at = Date.now() at MERGE time —
    // falling back to it would fabricate "now" as a completion time. (The
    // shape itself never renders — settled children are not roster rows — but
    // the guard must hold if one ever does.)
    const rosterDead = row({
      kind: 'subagent', state: 'interrupted', completed_at: null, updated_at: 1798507540
    })
    expect(agentTrackerSettledStampSec(rosterDead, undefined)).toBeNull()
  })

  it('no stamp anywhere is null — never an invented time', () => {
    expect(
      agentTrackerSettledStampSec(row({ state: 'interrupted', completed_at: null, updated_at: 0 }), undefined)
    ).toBeNull()
  })
})
