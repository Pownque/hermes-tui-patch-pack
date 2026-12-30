// LOCAL PATCH (agent-tracker-eta, 2026-12-26): RED-first pins for the owner's
// ETA follow-up ("with the progress tracker. What about an ETA?") and the
// owner refinements (~22:00 + ~22:05 ET, the later SUPERSEDING the earlier):
//
//  - RUNNING rows (SUPERSEDED 2026-12-29 — predicted-arrival round; owner
//    directive verbatim: "Agent viewer ETA metric on active running agents
//    should be change from a (~range) estimate, to an actual time prediction."):
//    the PREDICTED ARRIVAL CLOCK — now + the phase-fraction remaining, in the
//    same 12-hour AM/PM format completed rows use for their ACTUAL arrival.
//    The old range form ('~9m–45m' wide bands / '~<2m') is retired.
//    Calibration constants are build-time mines of
//    the-internal-child-ledger.json (re-mined 2026-12-29, n=194 real runs —
//    p25 ~273s, median ~737s, p75 ~1422s; see AGENT_ETA_CALIB_* in
//    lib/agentTrackerRow.ts) — the pane stays a gateway client (no new runtime
//    data sources).
//  - QUEUED rows (SUPERSEDED 2026-12-29 — queued-actual-time round; owner
//    report verbatim: "The ETA still shows the old method of predicting time.
//    We want this to be an actual time. This seems to be for queued agents
//    only."): the PREDICTED ARRIVAL CLOCK — now + the stated slot-wait
//    default + the ledger-median run, through the SAME formatArrivalClock the
//    running/completed rows use. The old band ('~5m–33m+wait') is retired:
//    no queued→started history exists in any source (verified 2026-12-29:
//    child-ledger.json / async_delegations / delegation manifests carry no
//    queue-start stamp), so the wait is a DOCUMENTED default constant
//    (AGENT_ETA_QUEUE_WAIT_S), not a measurement. The roster payload DOES
//    expose queued children (SubagentStatus 'queued' is in
//    AGENT_TRACKER_ROSTER_IN_FLIGHT and renders through the merge), so the
//    row is grounded, not invented.
//  - COMPLETED rows: the estimate CONVERTS to the ACTUAL ARRIVAL TIME —
//    owner-confirmed ~22:08 ET: standard 12-hour clock with AM/PM, local
//    time (e.g. '9:47 PM'). Source: the wire's completed_at (the
//    gateway stamps it at settle); client-side fallback stamps Date.now()
//    when a row is OBSERVED flipping to completed in-session (store poller) —
//    that works only for in-session transitions; a row already completed at
//    TUI start with no completed_at shows nothing (reported limit, no
//    invented backfill).
//  - FAILED/TERMINATED rows (owner 2026-12-27 ~03:38 ET): the TERMINATION
//    clock in the same slot/format as the completed arrival clock — the
//    wire's completed_at IS the termination stamp on dead rows (the settle
//    write stamps every terminal state); blank only when no stamp exists.
//  - PERCENT column UNCHANGED (completed rows still show 100%) — the shipped
//    ask #6 column is VALIDATED here against the brief's bands, not rebuilt.
//
// Layout: the ETA is a COMPANION cell riding the reserved-but-unpainted tail
// (the F3 dlv reservation + the verdict span). It costs the title column
// NOTHING (still 19 at cols=80) and shifts no tier threshold — the ladder is
// untouched. The header row labels it ('ETA' — owner 2026-12-27 caps pass)
// when the tail has room.
//
// Spec: the-internal-progress-column-round-brief.md (ETA section).

import { beforeEach, describe, expect, it } from 'vitest'

import { getInSessionArrivalStamp, recordInSessionArrivals, resetAgentTracker } from '../app/agentTrackerStore.js'
import {
  AGENT_ETA_CALIB_P50_S,
  AGENT_ETA_QUEUE_WAIT_S,
  agentTrackerEtaText,
  agentTrackerHeaderRow,
  agentTrackerRowLayout,
  layoutAgentTrackerRow
} from '../lib/agentTrackerRow.js'

// ---------------------------------------------------------------------------
// The ETA text itself (pure): running / queued / completed / failed.
// ---------------------------------------------------------------------------

describe('agentTrackerEtaText: running rows (predicted-arrival round, owner 2026-12-29)', () => {
  // Owner directive verbatim: "Agent viewer ETA metric on active running
  // agents should be change from a (~range) estimate, to an actual time
  // prediction." The running rows paint a PREDICTED ARRIVAL CLOCK — now + the
  // phase-fraction remaining (elapsed / phase band, ledger p25 floor) — in
  // the same 12-hour AM/PM format completed rows use for their ACTUAL
  // arrival. Fixed-epoch pins: the anchor is 2:00 PM local, every expected
  // clock hand-computed (formatArrivalClock floors to the minute).
  const anchorNow = (): number => {
    const d = new Date()
    d.setHours(14, 0, 0, 0)
    return Math.floor(d.getTime() / 1000)
  }

  it('paints a predicted arrival CLOCK instead of a range', () => {
    // 5m elapsed at grounding (10%): arithmetic total 3000s (>= p25) ->
    // remaining 2700s = 45m -> arrival 2:45 PM.
    const text = agentTrackerEtaText({ state: 'running', percent: 10, elapsedSec: 300, nowSec: anchorNow() })
    expect(text).toBe('2:45 PM')
  })

  it('tightens as phase evidence accumulates (same elapsed, higher phase -> earlier clock)', () => {
    const nowSec = anchorNow()
    // building (35%): total 600/0.35 = 1714.3s -> remaining 1114.3s = 18m34s
    //   -> 2:18 PM.  testing (60%): total 1000s -> remaining 400s = 6m40s
    //   -> 2:06 PM. The prediction moves EARLIER as the phase band rises.
    expect(agentTrackerEtaText({ state: 'running', percent: 35, elapsedSec: 600, nowSec })).toBe('2:18 PM')
    expect(agentTrackerEtaText({ state: 'running', percent: 60, elapsedSec: 600, nowSec })).toBe('2:06 PM')
  })

  it('paints a specific clock even under two minutes remaining (the ~<2m form is retired)', () => {
    // 10m elapsed at reporting (95%): remaining ~31.6s -> arrival 2:00 PM —
    // a specific prediction, not the retired '~<2m'.
    const text = agentTrackerEtaText({ state: 'running', percent: 95, elapsedSec: 600, nowSec: anchorNow() })
    expect(text).toBe('2:00 PM')
  })

  it('shows "?" when there is no honest phase signal', () => {
    const nowSec = anchorNow()
    expect(agentTrackerEtaText({ state: 'running', percent: undefined, elapsedSec: 300, nowSec })).toBe('?')
    expect(agentTrackerEtaText({ state: 'running', percent: 0, elapsedSec: 300, nowSec })).toBe('?')
  })

  it('floors at the ledger p25 when the arithmetic is over-optimistic', () => {
    // 20s elapsed at grounding: arithmetic total 200s < p25 (273s, the
    // 2026-12-29 re-mine) -> the floor lifts the total to p25 -> remaining
    // 253s = 4m13s -> 2:04 PM.
    const text = agentTrackerEtaText({ state: 'running', percent: 10, elapsedSec: 20, nowSec: anchorNow() })
    expect(text).toBe('2:04 PM')
  })

  it('ticks later with elapsed at the same phase band', () => {
    const nowSec = anchorNow()
    // early (120s @ 60%): total 200s < p25 -> floored to 273 -> remaining
    //   153s = 2m33s -> 2:02 PM.  late (900s @ 60%): total 1500s -> remaining
    //   600s = 10m -> 2:10 PM.
    expect(agentTrackerEtaText({ state: 'running', percent: 60, elapsedSec: 120, nowSec })).toBe('2:02 PM')
    expect(agentTrackerEtaText({ state: 'running', percent: 60, elapsedSec: 900, nowSec })).toBe('2:10 PM')
  })
})

describe('agentTrackerEtaText: queued rows (queued-actual-time round, owner 2026-12-29)', () => {
  // Owner report verbatim: "The ETA still shows the old method of predicting
  // time. We want this to be an actual time. This seems to be for queued
  // agents only." The queued row paints a PREDICTED ARRIVAL CLOCK — now +
  // AGENT_ETA_QUEUE_WAIT_S (stated default = p50/2 = 369s) + AGENT_ETA_CALIB_P50_S
  // (737s ledger median) = +1106s = 18m26s — through the SAME
  // formatArrivalClock the running/completed rows use. The old band
  // ('~5m–33m+wait') is retired. Fixed-epoch pins: anchor 2:00 PM local;
  // 2:00:00 + 18m26s = 2:18:26 -> formatArrivalClock floors minutes ->
  // '2:18 PM'.
  const anchorNow = (): number => {
    const d = new Date()
    d.setHours(14, 0, 0, 0)
    return Math.floor(d.getTime() / 1000)
  }

  it('paints a predicted arrival CLOCK instead of the retired band', () => {
    const text = agentTrackerEtaText({ state: 'queued', percent: 0, elapsedSec: 0, nowSec: anchorNow() })
    expect(text).toBe('2:18 PM')
    expect(text).not.toContain('+wait')
    expect(text).not.toContain('m–')
  })

  it('ticks later with the pane clock, like the running rows', () => {
    // +10m on the ticker -> 2:28:26 -> '2:28 PM'. The prediction anchors to
    // nowSec (the pane's ticker atom): one render pass, one "now".
    const text = agentTrackerEtaText({ state: 'queued', percent: 0, elapsedSec: 0, nowSec: anchorNow() + 600 })
    expect(text).toBe('2:28 PM')
  })

  it('keeps the same prediction regardless of how long the row has been queued', () => {
    // FLAT formula (decision point): elapsedSec does NOT discount the wait —
    // now + stated-default wait + median-run, whatever the queue age.
    const nowSec = anchorNow()
    const fresh = agentTrackerEtaText({ state: 'queued', percent: 0, elapsedSec: 0, nowSec })
    const long = agentTrackerEtaText({ state: 'queued', percent: 0, elapsedSec: 3600, nowSec })
    expect(long).toBe(fresh)
    expect(fresh).toBe('2:18 PM')
  })

  it('derives the stated wait default from the ledger median (p50/2)', () => {
    // Relationship pin (not a value pin): re-mining p50 moves the wait with it.
    expect(AGENT_ETA_QUEUE_WAIT_S).toBe(Math.round(AGENT_ETA_CALIB_P50_S / 2))
  })
})

describe('agentTrackerEtaText: completed rows (the owner-confirmed conversion)', () => {
  it('converts the estimate to the ACTUAL ARRIVAL in 12-hour AM/PM local time', () => {
    const d = new Date()
    d.setHours(21, 47, 0, 0) // 9:47 PM local — the owner's verbatim example
    const text = agentTrackerEtaText({
      state: 'completed',
      percent: 100,
      elapsedSec: 900,
      completedAtSec: d.getTime() / 1000
    })
    expect(text).toBe('9:47 PM')
  })

  it('renders midnight and noon on the 12-hour clock', () => {
    const midnight = new Date()
    midnight.setHours(0, 5, 0, 0)
    expect(
      agentTrackerEtaText({ state: 'completed', percent: 100, elapsedSec: 60, completedAtSec: midnight.getTime() / 1000 })
    ).toBe('12:05 AM')
    const noon = new Date()
    noon.setHours(12, 30, 0, 0)
    expect(
      agentTrackerEtaText({ state: 'completed', percent: 100, elapsedSec: 60, completedAtSec: noon.getTime() / 1000 })
    ).toBe('12:30 PM')
  })

  it('shows nothing when a completed row carries no arrival timestamp', () => {
    // The client-stamp fallback covers in-session flips only; a row completed
    // before the TUI started with no completed_at gets NO invented time.
    expect(agentTrackerEtaText({ state: 'completed', percent: 100, elapsedSec: 60, completedAtSec: null })).toBe('')
  })
})

// TERMINATION-TIME ROUND (owner ask 2026-12-27 ~03:38 ET: "the failed/
// terminated agent doesnt have its termination time or percent sho[w]"):
// dead rows are NOT blank anymore — they paint the TERMINATION clock in the
// same slot and the same 12-hour AM/PM format completed rows use for their
// arrival clock. Source: the wire's completed_at IS the termination stamp on
// dead rows — the settle write (record_delegation_completion) stamps it for
// EVERY terminal state (error/interrupted/timeout/unknown), grounded against
// the live store (all error rows carried it). Blank ONLY when no stamp
// exists: no backfill, never an invented time.
describe('agentTrackerEtaText: failed / terminated rows (termination-time round)', () => {
  const DEAD_STATES = ['error', 'failed', 'failure', 'timeout', 'interrupted', 'cancelled', 'stopped']

  it('paints the TERMINATION clock for every dead settled state — same format as the completed arrival clock', () => {
    const d = new Date()
    d.setHours(21, 47, 0, 0) // 9:47 PM local — the owner's verbatim example
    const completedAtSec = d.getTime() / 1000
    for (const state of DEAD_STATES) {
      expect(agentTrackerEtaText({ state, percent: undefined, elapsedSec: 60, completedAtSec })).toBe('9:47 PM')
    }
  })

  it('stays blank for dead states with NO termination stamp (no backfill, never an invented time)', () => {
    for (const state of DEAD_STATES) {
      expect(agentTrackerEtaText({ state, percent: undefined, elapsedSec: 60, completedAtSec: null })).toBe('')
    }
  })

  it('renders midnight and noon on the 12-hour clock for dead rows too', () => {
    const midnight = new Date()
    midnight.setHours(0, 5, 0, 0)
    expect(
      agentTrackerEtaText({ state: 'error', percent: undefined, elapsedSec: 60, completedAtSec: midnight.getTime() / 1000 })
    ).toBe('12:05 AM')
    const noon = new Date()
    noon.setHours(12, 30, 0, 0)
    expect(
      agentTrackerEtaText({ state: 'killed', percent: undefined, elapsedSec: 60, completedAtSec: noon.getTime() / 1000 })
    ).toBe('12:30 PM')
  })
})

// ---------------------------------------------------------------------------
// Layout: the ETA rides the reserved tail — zero title-column cost.
// ---------------------------------------------------------------------------

describe('ETA layout: the companion cell rides the reserved tail', () => {
  const base = {
    title: 'A title long enough to keep the fixed column',
    chip: '64f5',
    elapsed: '5m',
    tokens: '1.2k',
    pct: '60%',
    dlv: '✓',
    verdict: null as string | null,
    stale: false
  }

  it('paints the eta after the pct cell when the tail has room', () => {
    const layout = agentTrackerRowLayout(80)
    const { suffix } = layoutAgentTrackerRow({ ...base, eta: '~<2m' }, layout)
    expect(suffix).toContain(' · ~<2m')
    // The eta sits AFTER the pct cell (companion column), not before it.
    expect(suffix.indexOf('60%')).toBeLessThan(suffix.indexOf('~<2m'))
  })

  it('costs the title column NOTHING: still 19 wide at cols=80 (sanity check)', () => {
    const layout = agentTrackerRowLayout(80)
    expect(layout.titleWidth).toBe(19)
    expect(layout.cells.pct).toBe(true) // FULL tier survives — no ladder ripple
  })

  it('drops the eta when the tail cannot hold it (narrow pane)', () => {
    // cols=40 is below the FULL tier's cell budget; the tail is verdict-only
    // and a long arrival string must not shift any column — it is omitted.
    const layout = agentTrackerRowLayout(40)
    const { suffix } = layoutAgentTrackerRow({ ...base, eta: '12:47 PM' }, layout)
    expect(suffix).not.toContain('12:47 PM')
  })

  it('fits the arrival string in the eta field (no truncation)', () => {
    // Owner 2026-12-27: completed rows show the BARE clock ('12:47 PM'), not
    // 'arrived 12:47 PM'. The 16-wide AGENT_ETA_FIELD reservation is unchanged;
    // the arrival still renders IN FULL on a roomy
    // pane. The eta is the pct column's COMPANION — it rides the reserved tail
    // and drops together with pct on narrow panes (the test above).
    const layout = agentTrackerRowLayout(80)
    const { suffix } = layoutAgentTrackerRow({ ...base, eta: '12:47 PM' }, layout)
    expect(suffix).toContain(' · 12:47 PM')
  })

  it('omits the eta on a stale row whose tail is owned by the stale marker', () => {
    // Reduced tier (no token cell): the stale marker rides the verdict span;
    // the liveness signal outranks the estimate — no collision, no drift.
    const layout = agentTrackerRowLayout(55) // NO_TOKENS tier: cells.chip+elapsed+dlv
    expect(layout.cells.tokens).toBe(false)
    const { suffix } = layoutAgentTrackerRow({ ...base, stale: true, eta: '~<2m' }, layout)
    expect(suffix).toContain('stale?')
    expect(suffix).not.toContain('~<2m')
  })

  it('renders nothing extra for an empty eta (a dead row with no stamp stays byte-identical)', () => {
    // TERMINATION-TIME ROUND re-pin: dead rows now paint their termination
    // clock WHEN a stamp exists; the empty-eta path is what a dead row with
    // NO stamp rides (no backfill, never an invented time) — and it must add
    // zero bytes to the line, exactly as before.
    const layout = agentTrackerRowLayout(80)
    const withEta = layoutAgentTrackerRow({ ...base, eta: '' }, layout)
    const without = layoutAgentTrackerRow({ ...base }, layout)
    expect(withEta.suffix).toBe(without.suffix)
  })
})

describe('ETA header: the column gets a label', () => {
  it('labels "ETA" over the tail column on roomy panes', () => {
    const layout = agentTrackerRowLayout(80)
    const header = agentTrackerHeaderRow(layout)
    expect(header).toContain('ETA')
    expect(header.indexOf('Work')).toBeLessThan(header.indexOf('ETA'))
  })

  it('keeps separator-column parity with a row that paints its eta', () => {
    const layout = agentTrackerRowLayout(80)
    const header = agentTrackerHeaderRow(layout)
    const { title, suffix } = layoutAgentTrackerRow({ ...baseForParity(), eta: '~<2m' }, layout)
    // The header carries the leading glyph gap ('  goal' + gap-padded title),
    // so the row line must carry the SAME '  ' prefix for column parity — the
    // landed ask #1 convention (`  ${title}${suffix}`).
    const line = `  ${title}${suffix}`
    const seps = (s: string): number[] => {
      const out: number[] = []
      for (let i = s.indexOf(' · '); i >= 0; i = s.indexOf(' · ', i + 3)) {
        out.push(i)
      }
      return out
    }
    expect(seps(header)).toEqual(seps(line))
  })
})

const baseForParity = (): Parameters<typeof layoutAgentTrackerRow>[0] => ({
  title: 'A title long enough to keep the fixed column',
  chip: '64f5',
  elapsed: '5m',
  tokens: '1.2k',
  pct: '60%',
  dlv: '✓',
  verdict: null,
  stale: false
})

// ---------------------------------------------------------------------------
// VALIDATION (not a rebuild): the shipped ask #6 percent column still matches
// the brief's bands. Divergences would be reported, never silently rebuilt.
// ---------------------------------------------------------------------------

describe('pct column validation (shipped ask #6 — bands unchanged)', () => {
  it('validates the phase bands against the brief: 10/35/60/80/95', async () => {
    const { agentTrackerPhasePercent } = await import('../lib/agentTrackerRow.js')
    // grounding (read family) -> 10
    expect(agentTrackerPhasePercent(['read_file("x.ts")'])).toBe(10)
    // building (source write) -> 35
    expect(agentTrackerPhasePercent(['write_file("src/a.ts", …)'])).toBe(35)
    // testing (test command) -> 60
    expect(agentTrackerPhasePercent(['terminal("npx vitest run")'])).toBe(60)
    // verifying (browser/evidence) -> 80
    expect(agentTrackerPhasePercent(['browser_snapshot()'])).toBe(80)
    // reporting (report-context write) -> 95
    expect(agentTrackerPhasePercent(['write_file("the-internal-report.md", …)'])).toBe(95)
    // the row's estimate is the MAX band across the window
    expect(agentTrackerPhasePercent(['read_file("a")', 'terminal("npm test")', 'write_file("report.md", …)'])).toBe(95)
    // no signal -> undefined (the pane renders the honest em-dash)
    expect(agentTrackerPhasePercent([])).toBe(undefined)
  })
})

// ---------------------------------------------------------------------------
// In-session arrival stamps (store): the completed-row fallback. A row observed
// flipping to completed WITHIN this TUI session earns a Date.now() stamp; a row
// already completed at start — or that merely APPEARS completed — earns NOTHING
// (the spec's limit: reported, never backfilled).
// ---------------------------------------------------------------------------

describe('in-session arrival stamps (store fallback)', () => {
  beforeEach(() => {
    resetAgentTracker()
  })

  it('stamps a row observed flipping to completed this session', () => {
    recordInSessionArrivals(
      [{ delegation_id: 'd1', state: 'running' }],
      [{ delegation_id: 'd1', state: 'completed', completed_at: null }]
    )
    expect(getInSessionArrivalStamp('d1')).toBeTypeOf('number')
  })

  it('does NOT backfill a row already completed, or that merely appears completed', () => {
    // Already completed last tick -> no flip -> no stamp.
    recordInSessionArrivals(
      [{ delegation_id: 'd2', state: 'completed', completed_at: null }],
      [{ delegation_id: 'd2', state: 'completed', completed_at: null }]
    )
    expect(getInSessionArrivalStamp('d2')).toBeUndefined()
    // Appeared completed (never observed live) -> no stamp.
    recordInSessionArrivals([], [{ delegation_id: 'd3', state: 'completed', completed_at: null }])
    expect(getInSessionArrivalStamp('d3')).toBeUndefined()
  })

  it('does not stamp a row the wire already stamped (wire wins)', () => {
    recordInSessionArrivals(
      [{ delegation_id: 'd4', state: 'running' }],
      [{ delegation_id: 'd4', state: 'completed', completed_at: 12345 }]
    )
    expect(getInSessionArrivalStamp('d4')).toBeUndefined()
  })
})