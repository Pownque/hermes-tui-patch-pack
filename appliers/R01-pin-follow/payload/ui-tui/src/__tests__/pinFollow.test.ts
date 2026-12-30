import { describe, expect, it, vi } from 'vitest'

import {
  createPinFollowWatch,
  PIN_FOLLOW_FRONT_DOOR,
  PIN_FOLLOW_HOP_TIMEOUT_TICKS,
  PIN_FOLLOW_POLL_MS,
  pinFollowDeferNotice,
  pinFollowLandedNotice,
  type PinFollowRow,
  type PinFollowWatch,
  startPinFollowPoll
} from '../app/pinFollow.js'

// Local patch contract (2026-12-22, pin-follow / coordinator-system V3 Phase A): when the
// front-door pin moves, the open TUI window follows it automatically — no Ctrl+X hop.
// Fails on stock code: src/app/pinFollow.ts does not exist upstream.
// Spec: the-internal-phase-a-pin-follow-spec.md (§8.2 gate 1).
// Amended 2026-12-29 (owner GO "move instantaneously as soon as the command issued"):
// ~1s cadence + busy-deferral ONLY while the window's own session is still pinned.

const row = (id: string, pinned: boolean, title?: string): PinFollowRow => ({
  id,
  session_id: id,
  title,
  pinned
})

const door = (id: string, title = `door-${id}`): PinFollowRow[] => [row(id, true, title), row('other', false, 'elsewhere')]

const flush = async (): Promise<void> => {
  // Let the driver's immediate poll + any chained microtasks settle.
  await vi.advanceTimersByTimeAsync(0)
}

describe('pin-follow: gate + constants', () => {
  it('ships with the gate open and the instant-follow cadence', () => {
    expect(PIN_FOLLOW_FRONT_DOOR).toBe(true)
    expect(PIN_FOLLOW_POLL_MS).toBe(1000) // owner directive 2026-12-29: follow ~instantly
    expect(PIN_FOLLOW_HOP_TIMEOUT_TICKS).toBe(20) // ~20s wall time at the 1s cadence
  })

  it('one-word revert: the driver never starts when the gate is off', async () => {
    vi.useFakeTimers()
    try {
      const request = vi.fn(async () => ({ sessions: [] }))
      const resume = vi.fn()
      const watch = createPinFollowWatch()
      const stop = startPinFollowPoll({
        enabled: false,
        gw: { isCanonical: true, request } as never,
        sys: vi.fn(),
        resume,
        getSid: () => 'window',
        isBusy: () => false,
        watch
      })
      await vi.advanceTimersByTimeAsync(PIN_FOLLOW_POLL_MS * 3)
      expect(request).not.toHaveBeenCalled()
      expect(resume).not.toHaveBeenCalled()
      stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('pin-follow: trigger rule (fire ONLY while pinned != current)', () => {
  it('never fires while the window is already at the pinned front door', () => {
    const watch = createPinFollowWatch()
    // Mount with the window on the door: sync, no hop.
    expect(watch.observe(door('P'), 'P', false)).toEqual({ kind: 'none' })
    // Steady state: pin unchanged, window on the door.
    expect(watch.observe(door('P'), 'P', false)).toEqual({ kind: 'none' })
  })

  it('fires once when the pin moves and the window stands at the old door', () => {
    const watch = createPinFollowWatch()
    watch.observe(door('A', 'old door'), 'A', false) // mount sync at old door
    const decision = watch.observe(door('B', 'new door'), 'A', false)
    expect(decision).toEqual({ kind: 'hop', sessionId: 'B', title: 'new door' })
    // In flight: no re-fire while the hop is pending.
    expect(watch.observe(door('B', 'new door'), 'A', false).kind).toBe('none')
    // Landed: confirmation, then quiet.
    expect(watch.observe(door('B', 'new door'), 'B', false)).toEqual({ kind: 'landed', sessionId: 'B', title: 'new door' })
    expect(watch.observe(door('B', 'new door'), 'B', false).kind).toBe('none')
  })

  it('never yanks the owner who browsed elsewhere when the pin moves', () => {
    const watch = createPinFollowWatch()
    watch.observe(door('A', 'old door'), 'A', false) // mount sync at door A
    // Owner Ctrl+X's to session X (watcher has not polled yet), then the pin moves A->B.
    const decision = watch.observe(door('B', 'new door'), 'X', false)
    expect(decision.kind).toBe('none') // no yank: the view is not standing at the old door
    // The new pin is adopted as the reference: a handoff FROM B is still detected.
    watch.observe(door('B', 'new door'), 'X', false)
    expect(watch.observe(door('C', 'newer door'), 'B', false)).toEqual({ kind: 'hop', sessionId: 'C', title: 'newer door' })
  })

  it('is inert when no row is pinned (unpinned store or legacy transport)', () => {
    const watch = createPinFollowWatch()
    const legacy = [{ id: 'A', title: 'no pinned field' }] // legacy rows never carry `pinned`
    expect(watch.observe(legacy, 'A', false).kind).toBe('none')
    expect(watch.observe([row('A', false)], 'A', false).kind).toBe('none')
    expect(watch.observe([], 'A', false).kind).toBe('none')
  })
})

describe('pin-follow: defer rule (busy defers ONLY while the window session is still pinned)', () => {
  it('hops immediately through a busy turn once the window session lost the pin (retiring side)', () => {
    const watch = createPinFollowWatch()
    watch.observe(door('A', 'old door'), 'A', false) // mount sync at door A
    // Pin moves A->B while the window is mid-turn at A. The feed carries only B as
    // pinned — A lost the pin, so the busy turn does NOT defer the hop (owner
    // directive 2026-12-29: the retiring side's turn is orphaned at a transition).
    expect(watch.observe(door('B', 'new door'), 'A', true)).toEqual({ kind: 'hop', sessionId: 'B', title: 'new door' })
  })

  it('still defers when the window session is pinned and busy (multi-pin edge)', () => {
    const watch = createPinFollowWatch()
    watch.observe(door('A', 'old door'), 'A', false) // mount sync at door A
    // Multi-pin feed: B pinned first, A (the window's session) still pinned -> defer.
    const feed = [row('B', true, 'new door'), row('A', true, 'old door')]
    const first = watch.observe(feed, 'A', true)
    expect(first).toEqual({ kind: 'defer', sessionId: 'B', title: 'new door', shouldNotify: true })
    // Still busy: silent defer (no notice spam), and the move is NOT resolved...
    const second = watch.observe(feed, 'A', true)
    expect(second).toMatchObject({ kind: 'defer', shouldNotify: false })
    // ...so once the turn settles, the deferred hop fires.
    expect(watch.observe(feed, 'A', false)).toEqual({ kind: 'hop', sessionId: 'B', title: 'new door' })
  })

  it('resolves the mount-time hop immediately even on a busy resumed session', () => {
    const watch = createPinFollowWatch()
    // TUI restarted onto a busy unpinned session while the front door is pinned.
    expect(watch.observe(door('P', 'front door'), 'fresh', true)).toEqual({ kind: 'hop', sessionId: 'P', title: 'front door' })
  })
})

describe('pin-follow: idempotent rapid transitions', () => {
  it('two transitions inside one poll = one hop to the latest pin', () => {
    const watch = createPinFollowWatch()
    watch.observe(door('A', 'old door'), 'A', false) // mount sync at door A
    // A->B and B->C both happen before the next poll: the feed only shows C.
    const decision = watch.observe(door('C', 'latest door'), 'A', false)
    expect(decision).toEqual({ kind: 'hop', sessionId: 'C', title: 'latest door' })
  })

  it('a pin move while a hop is in flight re-targets to the latest pin', () => {
    const watch = createPinFollowWatch()
    watch.observe(door('A', 'old door'), 'A', false)
    watch.observe(door('B', 'mid door'), 'A', false) // hop to B issued
    // Pin moves again before B lands: the window still stands at A (the old door), so the
    // watcher re-targets. (In the live app the in-flight B resume is superseded by
    // attachmentFlight — stale replies are discarded — so this is one effective hop.)
    const decision = watch.observe(door('C', 'latest door'), 'A', false)
    expect(decision).toEqual({ kind: 'hop', sessionId: 'C', title: 'latest door' })
  })

  it('does not re-fire after the hop lands', () => {
    const watch = createPinFollowWatch()
    watch.observe(door('A', 'old door'), 'A', false)
    watch.observe(door('B', 'new door'), 'A', false) // hop to B
    watch.observe(door('B', 'new door'), 'B', false) // landed
    expect(watch.observe(door('B', 'new door'), 'B', false).kind).toBe('none')
    expect(watch.observe(door('B', 'new door'), 'B', false).kind).toBe('none')
  })

  it('retries a hop that never landed instead of stranding the window', () => {
    const watch = createPinFollowWatch()
    watch.observe(door('A', 'old door'), 'A', false)
    watch.observe(door('B', 'new door'), 'A', false) // hop to B issued; resume RPC dies
    // Window never lands on B. After the timeout the watcher retries from the old door.
    for (let i = 1; i < PIN_FOLLOW_HOP_TIMEOUT_TICKS; i += 1) {
      expect(watch.observe(door('B', 'new door'), 'A', false).kind).toBe('none')
    }
    expect(watch.observe(door('B', 'new door'), 'A', false)).toEqual({ kind: 'hop', sessionId: 'B', title: 'new door' })
  })
})

describe('pin-follow: mount-time resolve', () => {
  it('lands a fresh window on the front door at first sighting', () => {
    const watch = createPinFollowWatch()
    // TUI restart: fresh session 'fresh', front door is 'P'.
    expect(watch.observe(door('P', 'front door'), 'fresh', false)).toEqual({ kind: 'hop', sessionId: 'P', title: 'front door' })
    // Resume in flight: no double-fire.
    expect(watch.observe(door('P', 'front door'), 'fresh', false).kind).toBe('none')
    // Landed: the restart ended on the front door.
    expect(watch.observe(door('P', 'front door'), 'P', false)).toEqual({ kind: 'landed', sessionId: 'P', title: 'front door' })
  })

  it('does not hop at mount when the window is already on the front door', () => {
    const watch = createPinFollowWatch()
    expect(watch.observe(door('P', 'front door'), 'P', false)).toEqual({ kind: 'none' })
  })
})

describe('pin-follow: driver (poller wiring)', () => {
  const mockGw = (sessions: PinFollowRow[][]) => {
    let i = 0
    return {
      isCanonical: true,
      request: vi.fn(async () => ({ sessions: sessions[Math.min(i++, sessions.length - 1)] ?? [] }))
    }
  }

  it('polls session.list with the picker fields on the canonical transport', async () => {
    vi.useFakeTimers()
    try {
      const gw = mockGw([door('P', 'front door')])
      const stop = startPinFollowPoll({
        gw: gw as never,
        sys: vi.fn(),
        resume: vi.fn(),
        getSid: () => 'P',
        isBusy: () => false,
        watch: createPinFollowWatch()
      })
      await flush()
      expect(gw.request).toHaveBeenCalledWith('session.list', { limit: 200, picker: true })
      await vi.advanceTimersByTimeAsync(PIN_FOLLOW_POLL_MS)
      expect(gw.request).toHaveBeenCalledTimes(2) // immediate poll + one interval tick
      stop()
      await vi.advanceTimersByTimeAsync(PIN_FOLLOW_POLL_MS * 2)
      expect(gw.request).toHaveBeenCalledTimes(2) // stopped: no further polls
    } finally {
      vi.useRealTimers()
    }
  })

  it('is inert on legacy transport (rows never carry pinned; no RPC spent)', async () => {
    vi.useFakeTimers()
    try {
      const gw = { isCanonical: false, request: vi.fn() }
      const stop = startPinFollowPoll({
        gw: gw as never,
        sys: vi.fn(),
        resume: vi.fn(),
        getSid: () => 'P',
        isBusy: () => false,
        watch: createPinFollowWatch()
      })
      await flush()
      expect(gw.request).not.toHaveBeenCalled()
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('hops through the guarded resume entry and confirms the landing in the transcript', async () => {
    vi.useFakeTimers()
    try {
      // Feed 1: window at 'A' (old door). Feed 2+: pin moved to 'B'. Then the window lands.
      let sid = 'A'
      let busy = false
      const gw = {
        isCanonical: true,
        request: vi.fn(async () => ({ sessions: door('B', 'new door') }))
      }
      const resume = vi.fn((id: string) => {
        sid = id // the guarded resume lands: the window now stands on the new pin
      })
      const sys = vi.fn()
      const stop = startPinFollowPoll({
        gw: gw as never,
        sys,
        resume,
        getSid: () => sid,
        isBusy: () => busy,
        watch: createPinFollowWatch({ lastPinnedId: 'A', mounted: true })
      })
      await flush()
      expect(resume).toHaveBeenCalledWith('B') // the hop: guarded appActions.resumeById
      expect(sys).not.toHaveBeenCalled() // no notice before the landing
      // Next poll: the resume landed -> confirmation line in the NEW transcript.
      await vi.advanceTimersByTimeAsync(PIN_FOLLOW_POLL_MS)
      expect(sys).toHaveBeenCalledWith(pinFollowLandedNotice('new door'))
      expect(resume).toHaveBeenCalledTimes(1) // no re-fire after landing
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('hops through a busy turn when the window session lost the pin (no defer, no notice)', async () => {
    vi.useFakeTimers()
    try {
      const gw = { isCanonical: true, request: vi.fn(async () => ({ sessions: door('B', 'new door') })) }
      const resume = vi.fn()
      const sys = vi.fn()
      const stop = startPinFollowPoll({
        gw: gw as never,
        sys,
        resume,
        getSid: () => 'A',
        isBusy: () => true, // window mid-turn on the RETIRING side (A lost the pin)
        watch: createPinFollowWatch({ lastPinnedId: 'A', mounted: true })
      })
      await flush()
      expect(resume).toHaveBeenCalledWith('B') // immediate hop — busy no longer defers
      expect(sys).not.toHaveBeenCalled() // no defer notice on the retiring side
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still defers with the one-shot notice when the window session is pinned and busy', async () => {
    vi.useFakeTimers()
    try {
      let busy = true
      // Multi-pin feed: B pinned first, A (the window's session) still pinned.
      const gw = { isCanonical: true, request: vi.fn(async () => ({ sessions: [row('B', true, 'new door'), row('A', true, 'old door')] })) }
      const resume = vi.fn()
      const sys = vi.fn()
      const stop = startPinFollowPoll({
        gw: gw as never,
        sys,
        resume,
        getSid: () => 'A',
        isBusy: () => busy,
        watch: createPinFollowWatch({ lastPinnedId: 'A', mounted: true })
      })
      await flush()
      expect(resume).not.toHaveBeenCalled()
      expect(sys).toHaveBeenCalledTimes(1)
      expect(sys).toHaveBeenCalledWith(pinFollowDeferNotice('new door'))
      // Still busy after a full tick: no second notice (one-shot per pin episode).
      await vi.advanceTimersByTimeAsync(PIN_FOLLOW_POLL_MS)
      expect(sys).toHaveBeenCalledTimes(1)
      expect(resume).not.toHaveBeenCalled()
      // Turn settles: the deferred hop fires, no further notices.
      busy = false
      await vi.advanceTimersByTimeAsync(PIN_FOLLOW_POLL_MS)
      expect(resume).toHaveBeenCalledWith('B')
      expect(sys).toHaveBeenCalledTimes(1)
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards a reply that lands after the view moved on (liveness gate)', async () => {
    vi.useFakeTimers()
    try {
      let resolveRequest: ((value: { sessions: PinFollowRow[] }) => void) | undefined
      const gw = {
        isCanonical: true,
        request: vi.fn(
          () =>
            new Promise<{ sessions: PinFollowRow[] }>(resolve => {
              resolveRequest = resolve
            })
        )
      }
      const resume = vi.fn()
      const watch: PinFollowWatch = createPinFollowWatch({ lastPinnedId: 'A', mounted: true })
      let stopped = false
      const stop = startPinFollowPoll({
        gw: gw as never,
        sys: vi.fn(),
        resume,
        getSid: () => 'A',
        isBusy: () => false,
        watch,
        isCurrent: () => !stopped
      })
      await flush() // the immediate poll is now parked inside request()
      stopped = true // effect torn down (session switched / gate flipped)
      resolveRequest?.({ sessions: door('B', 'new door') })
      await flush()
      expect(resume).not.toHaveBeenCalled() // stale reply discarded whole
      stop()
    } finally {
      vi.useRealTimers()
    }
  })
})