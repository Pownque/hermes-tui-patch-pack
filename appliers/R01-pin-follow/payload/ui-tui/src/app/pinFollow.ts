// LOCAL PATCH (pin-follow, 2026-12-22): front-door pin follower.
//
// When the coordinator-transition guard (or a manual `hermes sessions pin`) moves the
// front-door pin, this module makes the open TUI window follow the new front door
// automatically — no Ctrl+X hop. It is Phase A of coordinator-system V3 (owner-approved
// 2026-12-22), spec: the-internal-phase-a-pin-follow-spec.md.
//
// Design (grounded in the verified anchors of master-channel-research-tui.md Q1–Q5):
// - The pin is read from the SAME source the transition script writes: the store's pinned
//   flag, which rides the canonical `session.list` wire behind `picker: true`
//   (gateway/session_picker_fields.py fills `pinned` per row in one batched read).
//   Nothing is cached: every poll re-reads the feed, so two transitions inside one poll
//   resolve to one hop to the latest pin.
// - The hop goes through the guarded `appActions.resumeById` entry (busy guard + native
//   resumeById — the same path Ctrl+X uses). The watcher NEVER touches
//   session.activate/close/delete: it cannot steal the owner's transport.
// - A separate ~1s picker poller keeps the hot 1.5s roster poller untouched — no `picker`
//   param on an always-mounted poller. (Was the 5s conservative option, plan §9; owner
//   directive 2026-12-29: "move instantaneously as soon as the command issued" — the
//   window follows within ~1s of the pin move, busy turn or not.)
// - Trigger rule: fire ONLY while pinned != current. A hop fires on an observed handoff
//   (pin moved AND the window still stands at the old front door) or on mount-time
//   resolve (first sighting of the front door while the window is elsewhere). A pin move
//   observed while the owner is browsing elsewhere never yanks them back.
// - Busy-turn deferral (relaxed 2026-12-29, owner GO): the hop defers ONLY while the
//   window's OWN session is still pinned — the owner stands on the live front door
//   mid-turn. A session that lost the pin is the retiring side; its in-flight turn is
//   orphaned-by-contract at a transition (freezer precedent), so the hop fires immediately
//   instead of stranding the window on a retired door for the turn's duration.
//
// One-word revert: flip PIN_FOLLOW_FRONT_DOOR below to false and rebuild
// (`cd ui-tui && node ../scripts/build/tui.mjs`). The identifier is greppable in the
// non-minified bundle, which is how the revert is verified.
//
// Pattern source: src/app/backgroundSessionNotices.ts (per-poll roster watcher, one
// instance per process). Contract tests: src/__tests__/pinFollow.test.ts.

import type { GatewayClient } from '../gatewayClient.js'
import { asRpcResult } from '../lib/rpc.js'

// The gate. false = the watcher never starts (the poller effect in useMainApp.ts and the
// driver below both check this first). Named constant so the revert is one word and the
// identifier survives the non-minified bundle for grep verification.
export const PIN_FOLLOW_FRONT_DOOR = true

// Detection cadence ~1s: the window follows within ~1s of the pin move (owner directive
// 2026-12-29: instant follow feel; was the 5s conservative option, plan §9). One batched
// picker read per tick on the canonical transport.
export const PIN_FOLLOW_POLL_MS = 1000

// A resume hop that has not landed after this many polls (~20s wall time at the 1s
// cadence) is treated as failed (RPC died / guard race) so the next poll retries from
// the old door instead of the window stranding on a retired front door.
export const PIN_FOLLOW_HOP_TIMEOUT_TICKS = 20

// Rows as they arrive from `session.list` with `picker: true`. Every field is optional on
// purpose: a legacy/sidecar transport never carries `pinned`, and the watcher must stay
// inert (degrade to stock) rather than act on a missing field.
export interface PinFollowRow {
  id?: string
  session_id?: string
  title?: string
  pinned?: boolean
}

export interface PinFollowPinned {
  sessionId: string
  title: string
}

export type PinFollowDecision =
  | { kind: 'none' }
  | { kind: 'hop'; sessionId: string; title: string }
  | { kind: 'defer'; sessionId: string; title: string; shouldNotify: boolean }
  | { kind: 'landed'; sessionId: string; title: string }

export interface PinFollowWatchState {
  // The front-door pin as of the last resolved observation. Only advances when the window
  // LANDS on the pin (or adopts it silently while the owner browses elsewhere), so a
  // deferred or failed hop is still detected as a move on the next poll.
  lastPinnedId: null | string
  // False until the front door has been seen at least once with the window accounted for.
  mounted: boolean
  // A hop toward this pin was issued and has not landed yet (resumeById is in flight).
  hopTarget: null | PinFollowPinned
  hopTicks: number
  // Pin id of the last defer notice written (one-shot per pin episode).
  deferNotified: null | string
}

export interface PinFollowWatch {
  readonly state: PinFollowWatchState
  observe(rows: PinFollowRow[], currentSid: null | string, busy: boolean): PinFollowDecision
}

const findPinned = (rows: PinFollowRow[]): PinFollowPinned | null => {
  for (const row of rows) {
    if (row.pinned !== true) {
      continue
    }
    // `id` is the identifier the switcher resumes with (activeSessionSwitcher.tsx passes
    // `items[i].id` to onSelect); `session_id` is a legacy alias kept as a fallback.
    const sessionId = row.id ?? row.session_id
    if (!sessionId) {
      continue
    }
    return { sessionId, title: row.title?.trim() || sessionId.slice(0, 8) }
  }
  return null
}

export function createPinFollowWatch(initial: Partial<PinFollowWatchState> = {}): PinFollowWatch {
  const state: PinFollowWatchState = {
    lastPinnedId: null,
    mounted: false,
    hopTarget: null,
    hopTicks: 0,
    deferNotified: null,
    ...initial
  }
  return {
    state,
    observe(rows, currentSid, busy) {
      const pinned = findPinned(rows)
      if (!pinned) {
        // No front door in the feed: unpinned store, transient gap, or a legacy transport
        // whose rows never carry `pinned`. The watcher is inert. `lastPinnedId` is kept so
        // a re-pin of the SAME door is not mistaken for a new handoff.
        state.hopTarget = null
        state.hopTicks = 0
        state.deferNotified = null
        return { kind: 'none' }
      }
      // 1. The window stands at the front door: sync the reference. If this closes an
      //    issued hop, report the landing so the driver can write the confirmation line.
      if (currentSid === pinned.sessionId) {
        const landed = state.hopTarget !== null && state.hopTarget.sessionId === pinned.sessionId
        state.hopTarget = null
        state.hopTicks = 0
        state.deferNotified = null
        state.lastPinnedId = pinned.sessionId
        state.mounted = true
        return landed ? { kind: 'landed', ...pinned } : { kind: 'none' }
      }
      // 2. A hop toward THIS pin is in flight: wait for it to land instead of re-issuing
      //    (a re-issue would be safe — resumeById bumps attachmentFlight and stale replies
      //    are discarded — but it would flicker the transcript). The timeout bounds the
      //    wait if the resume RPC died silently.
      if (state.hopTarget !== null && state.hopTarget.sessionId === pinned.sessionId) {
        state.hopTicks += 1
        if (state.hopTicks < PIN_FOLLOW_HOP_TIMEOUT_TICKS) {
          return { kind: 'none' }
        }
        state.hopTarget = null
        state.hopTicks = 0
        // Fall through: retry the hop from the old door.
      }
      // 3. First sighting of the front door, or an observed handoff (the pin moved AND the
      //    window still stands at the old door). Busy-turn deferral (relaxed 2026-12-29):
      //    defer ONLY while the window's OWN session is still pinned — the owner stands on
      //    the live front door mid-turn; the move stays unresolved (lastPinnedId is NOT
      //    advanced), re-evaluated next poll, notice one-shot per pin episode. Once the
      //    window's session lost the pin it is the retiring side (its in-flight turn is
      //    orphaned-by-contract at a transition), so the hop fires immediately.
      const firstSighting = !state.mounted || state.lastPinnedId === null
      const atOldDoor = !firstSighting && currentSid === state.lastPinnedId
      if (firstSighting || atOldDoor) {
        const currentRow = rows.find(r => (r.id ?? r.session_id) === currentSid)
        const currentStillPinned = currentRow?.pinned === true
        if (busy && currentStillPinned) {
          const shouldNotify = state.deferNotified !== pinned.sessionId
          state.deferNotified = pinned.sessionId
          return { kind: 'defer', ...pinned, shouldNotify }
        }
        state.hopTarget = { sessionId: pinned.sessionId, title: pinned.title }
        state.hopTicks = 0
        return { kind: 'hop', ...pinned }
      }
      // 4. The pin moved while the owner is browsing elsewhere: never yank (the trigger is
      //    immune to manual browsing — research Q1 failure table). Adopt the new pin as the
      //    reference point so a later handoff is still detected against it.
      state.lastPinnedId = pinned.sessionId
      state.deferNotified = null
      return { kind: 'none' }
    }
  }
}

// i18n-free transcript lines (research Q5 scope): the owner sees WHAT happened in the
// transcript, in the window that followed. The defer line lands in the busy (old) session's
// transcript; the landed line lands in the new front door's transcript after the swap.
export const pinFollowDeferNotice = (title: string): string =>
  `⟲ pin-follow: front door moved to "${title}" — deferring until the current turn settles`

export const pinFollowLandedNotice = (title: string): string =>
  `⟲ pin-follow: this window followed the front-door pin to "${title}"`

export interface PinFollowPollDeps {
  // Defaults to the module constant; the one-word revert flows through here too.
  enabled?: boolean
  gw: Pick<GatewayClient, 'isCanonical' | 'request'>
  // System-message sink (the `sys` callback from useMainApp) for the notice lines.
  sys: (text: string) => void
  // The guarded resume entry (appActions.resumeById). Called ONLY on a 'hop' decision.
  resume: (sessionId: string) => void
  getSid: () => null | string
  isBusy: () => boolean
  watch: PinFollowWatch
  // Liveness gate checked after every async gap: a reply that lands after the view moved
  // on (effect torn down, session switched) is discarded whole.
  isCurrent?: () => boolean
  pollMs?: number
}

export function startPinFollowPoll(deps: PinFollowPollDeps): () => void {
  // One-word revert: when the gate is off, nothing starts — no interval, no RPCs, no hops.
  if (!(deps.enabled ?? PIN_FOLLOW_FRONT_DOOR)) {
    return () => undefined
  }
  let stopped = false
  const alive = (): boolean => !stopped && (deps.isCurrent === undefined || deps.isCurrent())
  const poll = async (): Promise<void> => {
    if (!alive()) {
      return
    }
    // Legacy/sidecar transport: rows never carry `pinned`, so the watcher would be inert
    // anyway — do not spend the RPC. The TUI degrades to stock behavior.
    if (!deps.gw.isCanonical) {
      return
    }
    try {
      const raw = await deps.gw.request<{ sessions?: PinFollowRow[] }>('session.list', {
        limit: 200,
        picker: true
      })
      if (!alive()) {
        return
      }
      const result = asRpcResult<{ sessions?: PinFollowRow[] }>(raw)
      if (!result?.sessions) {
        return
      }
      const decision = deps.watch.observe(result.sessions, deps.getSid(), deps.isBusy())
      if (decision.kind === 'hop') {
        deps.resume(decision.sessionId)
      } else if (decision.kind === 'defer') {
        if (decision.shouldNotify) {
          deps.sys(pinFollowDeferNotice(decision.title))
        }
      } else if (decision.kind === 'landed') {
        deps.sys(pinFollowLandedNotice(decision.title))
      }
    } catch {
      // Transport error: this tick is inert; the next poll retries. The watcher never
      // touches session.activate/close/delete — it cannot steal the owner's transport.
    }
  }
  // First poll runs immediately: a TUI restart lands on the front door without waiting a
  // full interval (mount-time resolve).
  void poll()
  const timer = setInterval(() => {
    void poll()
  }, deps.pollMs ?? PIN_FOLLOW_POLL_MS)
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

// One watcher per process, like the overlay and server-request stores: the TUI has one
// transcript. Contract tests inject a fresh watch via createPinFollowWatch().
export const pinFollowWatch = createPinFollowWatch()