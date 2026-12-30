// LOCAL PATCH (viewer-polish, 2026-12-23): unit contract for the two row-shaping
// helpers, extracted from AgentTrackerPane.tsx so they are unit-testable without
// mounting the pane.
//
// LOCAL PATCH (agent-tracker-expand-fix, finding #3, 2026-12-23): the owner's
// field test — "titles are shorter but some are too short and/or cutting off
// important words. Additionally the metrics are not uniform, creating a
// disorganized look." This file now pins BOTH fixes:
//   #3a: the TITLE FLOOR — a clause head under AGENT_TITLE_FLOOR that discarded
//        real content falls back to the word-boundary cap on the whole string.
//   #3b: the UNIFORM-COLUMN layout — agentTrackerRowLayout(cols) computes the
//        tier + field widths WHOLESALE from the pane width (never from row
//        content), layoutAgentTrackerRow lands every field at its fixed cell.
//        The old per-row 7-tier suffix ladder (buildAgentTrackerSuffix) is GONE:
//        its content-driven tiers are exactly what made the columns ragged.
//
// Spec: the-internal-viewer-polish and
// the-internal-agent-tracker-expand-fix-spec.md.

import { describe, expect, it } from 'vitest'

import {
  AGENT_CHIP_FIELD,
  AGENT_ELAPSED_FIELD,
  AGENT_ETA_FIELD,
  AGENT_PCT_FIELD,
  AGENT_TITLE_FLOOR,
  AGENT_TITLE_MAX,
  AGENT_TOKENS_FIELD,
  agentTrackerClampMetricSlide,
  agentTrackerContentRowLayout,
  agentTrackerGlyphColorKey,
  agentTrackerHeaderRow,
  type AgentTrackerRowInput,
  agentTrackerRowLayout,
  agentTrackerUnifiedHeaderLabels,
  condenseAgentTitle,
  layoutAgentTrackerRow
} from '../lib/agentTrackerRow.js'

// ---------------------------------------------------------------------------
// Finding #3a: condenseAgentTitle — clause cut, title floor, word-boundary cap.
// ---------------------------------------------------------------------------

describe('condenseAgentTitle (finding #3a: title floor + word-boundary cap)', () => {
  it('keeps a long clause head intact (the floor only fires on SHORT heads)', () => {
    // Head is 69 chars — well above the floor — so the clause cut wins, capped
    // on a word boundary: 'Implement two fixes in the Hermes TUI' (no marker —
    // owner promise, 2026-12-28).
    expect(
      condenseAgentTitle('Implement two fixes in the Hermes TUI agent-viewer as one focused build: (1) scroll and (2) collapse')
    ).toBe('Implement two fixes in the Hermes TUI')
  })

  it('caps the whole string on a WORD boundary when the clause cut is discarded', () => {
    // Head 'Implement two fixes' (19 < 20) discarded '(1)…(2)…' → floor fires →
    // whole string (61) capped at 48 on the last space: ends at '(2)' (47 chars,
    // no marker — owner promise, 2026-12-28).
    expect(condenseAgentTitle('Implement two fixes: (1) scroll routing and (2) auto-collapse')).toBe(
      'Implement two fixes: (1) scroll routing and (2)'
    )
  })

  it('a short head that discarded content keeps its informative tail (the owner case)', () => {
    // The owner's field-test example: the bare 19-char label used to win.
    expect(
      condenseAgentTitle(
        'Patch-record survey: inventory the patch dir — the harness build-record system needs an apply script plus a REPORT.md.'
      )
    ).toBe('Patch-record survey: inventory the patch dir —')
    // A short goal with a short tail now renders WHOLE (no content was lost).
    expect(condenseAgentTitle('Fix the viewer; then ship it')).toBe('Fix the viewer; then ship it')
  })

  it('a head of exactly the floor length keeps the clause cut (floor is strict <)', () => {
    // 'Refactor the tracker' = 20 chars = AGENT_TITLE_FLOOR → NOT < the floor.
    expect(AGENT_TITLE_FLOOR).toBe(20)
    expect(condenseAgentTitle('Refactor the tracker (carefully) now')).toBe('Refactor the tracker')
  })

  it('a cut with NOTHING after it does not fire the floor (nothing was discarded)', () => {
    expect(condenseAgentTitle('Fix the viewer:')).toBe('Fix the viewer')
  })

  it('the empty-head fallback is not a cut — the floor never fires on it', () => {
    expect(condenseAgentTitle('(1) do stuff (urgent)')).toBe('(1) do stuff (urgent)')
  })

  it('sentence-break cuts participate in the floor too', () => {
    expect(condenseAgentTitle('Scroll the list. Then collapse it.')).toBe('Scroll the list. Then collapse it')
    expect(condenseAgentTitle('Version 2.0 is out. Ship it.')).toBe('Version 2.0 is out. Ship it')
    // No break at all → the whole string is the head; no cut, no floor.
    expect(condenseAgentTitle('Do the thing.')).toBe('Do the thing')
  })

  it('normalizes whitespace before cutting (a multi-line goal yields one line)', () => {
    expect(condenseAgentTitle('Fix\n  the   thing:\n  details')).toBe('Fix the thing: details')
  })

  it('caps over-long titles on a word boundary — never a marker (owner promise)', () => {
    expect(AGENT_TITLE_MAX).toBe(48)
    const capped = condenseAgentTitle('word '.repeat(15).trim())
    expect(capped).toBe('word '.repeat(9).trim())
    expect(capped.length).toBeLessThanOrEqual(AGENT_TITLE_MAX)
    // A single over-long word is hard-cut (last resort), still within the cap.
    const hard = condenseAgentTitle('x'.repeat(60))
    expect(hard).toBe('x'.repeat(AGENT_TITLE_MAX))
    expect(hard.length).toBe(AGENT_TITLE_MAX)
  })

  it('peels dangling trailing fragments off a word-boundary cap (F4)', () => {
    // F4 (owner-approved, 2026-12-23): the word-boundary cap can leave a
    // dangling fragment — a lone ' - ', a ' - A' tail, or a pure connective
    // word — that adds no information. The cap peels them so the title ends
    // cleanly, with NO marker after it (owner promise, 2026-12-28). (An
    // em-dash tail is meaningful content and is NOT peeled — see the
    // 'informative tail' test above.)
    // A lone trailing hyphen: the ' -' fragment is peeled.
    expect(condenseAgentTitle('AGENT 1 - ' + 'X'.repeat(40) + ' trailing')).toBe('AGENT 1')
    // A hyphen plus a short tail word: the ' - A' fragment is peeled.
    expect(condenseAgentTitle('AGENT 1 - A ' + 'B'.repeat(40) + ' more')).toBe('AGENT 1')
    // A pure connective word: the trailing 'and' is peeled.
    expect(condenseAgentTitle('Review the settings and ' + 'B'.repeat(40) + ' more')).toBe('Review the settings')
  })

  it('passes short goals through untouched and maps empty to empty', () => {
    expect(condenseAgentTitle('Build the thing')).toBe('Build the thing')
    expect(condenseAgentTitle('')).toBe('')
    expect(condenseAgentTitle('   ')).toBe('')
  })
})

// ---------------------------------------------------------------------------
// Finding #3b: the wholesale uniform-column layout.
// ---------------------------------------------------------------------------

describe('agentTrackerRowLayout (finding #3b: wholesale from cols)', () => {
  it('tier widths: FULL ≥ 69, NO_PCT ≥ 62, NO_TOKENS ≥ 52, NO_CHIP ≥ 45, NO_DLV ≥ 37, VERDICT_ONLY ≥ 26', () => {
    // glyph(2) + cells + title(8) + verdict(16): FULL cells = 43 → 69.
    // Ask #3 (owner, 2026-12-26) shrank the token field 11 → 7 (left-aligned,
    // no dead gap) and ask #6 added the pct cell (4) — the thresholds moved
    // with the ladder: 66 → 69 (FULL), a new NO_PCT tier at 62, the rest
    // unchanged (52/45/37/26).
    const full = agentTrackerRowLayout(69)
    expect(full.fixed).toBe(true)
    expect(full.cells).toEqual({ chip: true, elapsed: true, pct: true, tokens: true, dlv: true })
    expect(full.titleWidth).toBe(8) // the slack goes to the title up to the cap
    expect(full.verdictWidth).toBe(16)

    const noPct = agentTrackerRowLayout(62) // cells 36 → 62
    expect(noPct.cells).toEqual({ chip: true, elapsed: true, pct: false, tokens: true, dlv: true })
    const noTokens = agentTrackerRowLayout(52) // cells 26 → 52
    expect(noTokens.cells).toEqual({ chip: true, elapsed: true, pct: false, tokens: false, dlv: true })
    const noChip = agentTrackerRowLayout(45) // cells 19 → 45
    expect(noChip.cells).toEqual({ chip: false, elapsed: true, pct: false, tokens: false, dlv: true })
    const noDlv = agentTrackerRowLayout(37) // cells 11 → 37
    expect(noDlv.cells).toEqual({ chip: false, elapsed: true, pct: false, tokens: false, dlv: false })
    const verdictOnly = agentTrackerRowLayout(26) // cells 0 → 26
    expect(verdictOnly.cells).toEqual({ chip: false, elapsed: false, pct: false, tokens: false, dlv: false })
    expect(verdictOnly.fixed).toBe(true)

    // One below each threshold drops to the next tier.
    expect(agentTrackerRowLayout(68).cells.pct).toBe(false)
    expect(agentTrackerRowLayout(61).cells.tokens).toBe(false)
    expect(agentTrackerRowLayout(51).cells.chip).toBe(false)
    expect(agentTrackerRowLayout(44).cells.dlv).toBe(false)
    expect(agentTrackerRowLayout(25).fixed).toBe(false) // nothing fits: wholesale degrade
  })

  it('the title column takes the slack up to the cap; the verdict keeps the rest', () => {
    const wide = agentTrackerRowLayout(120)
    expect(wide.cells.chip).toBe(true)
    expect(wide.titleWidth).toBe(AGENT_TITLE_MAX) // 120 − 2 − 43 − 16 = 59 → capped at 48
    expect(wide.verdictWidth).toBe(120 - 2 - AGENT_TITLE_MAX - 43) // 27

    const typical = agentTrackerRowLayout(80)
    expect(typical.cells.chip).toBe(true)
    expect(typical.titleWidth).toBe(80 - 2 - 43 - 16) // 19
    expect(typical.verdictWidth).toBe(80 - 2 - 19 - 43) // 16
  })

  it('a pane too narrow for ANY fixed layout degrades wholesale (glyph + title only)', () => {
    const narrow = agentTrackerRowLayout(20)
    expect(narrow.fixed).toBe(false)
    expect(narrow.verdictWidth).toBe(0)
    expect(narrow.titleWidth).toBe(18) // cols − glyph gap
  })

  it('the tier is a property of the PANE — every row in a pane shares it', () => {
    // Two rows laid out against one cols=80 pane (title column 19): both titles
    // keep the fixed column and identical column positions (the old ladder's
    // raggedness is structurally impossible now). The pass-3 follow-up's
    // content-driven alignment column is pinned in its own describe below.
    const layout = agentTrackerRowLayout(80)
    const a = layoutAgentTrackerRow(
      { title: 'x'.repeat(15), chip: 'a1b2', elapsed: '1s', tokens: '—', pct: '—', dlv: '✓', verdict: 'v', stale: false },
      layout
    )
    const b = layoutAgentTrackerRow(
      { title: 'y'.repeat(200), chip: 'c3d4', elapsed: '92m 13s', tokens: '1.2k', pct: '60%', dlv: '…', verdict: null, stale: true },
      layout
    )
    expect(a.title.length).toBe(layout.titleWidth)
    expect(b.title.length).toBe(layout.titleWidth)
    // Both suffixes start at the same column: glyph(2) + title column — the
    // column position is a function of the pane, never of the row's content.
    expect(a.suffix.startsWith(' · ')).toBe(true)
    expect(b.suffix.startsWith(' · ')).toBe(true)
    expect(2 + layout.titleWidth).toBe(21) // cols=80 → title column 19 → column 21
  })
})

describe('layoutAgentTrackerRow (finding #3b: fixed-position cells)', () => {
  // The fixture title (44 chars) FITS the cols=120 title column (48) — these
  // tests pin the layout against the bare pane layout; the pass-3 follow-up's
  // content-driven alignment column has its own describe below.
  const base = {
    title: 'A title long enough to keep the fixed column',
    chip: '64f5',
    elapsed: '5m',
    tokens: '1.2k',
    pct: '—',
    dlv: '✓',
    verdict: null as string | null,
    stale: false
  }
  const wide = agentTrackerRowLayout(120) // title 48, cells 43, verdict 27

  it('pads/truncates the title to the FIXED column — the suffix never shifts', () => {
    const short = layoutAgentTrackerRow(base, wide)
    const long = layoutAgentTrackerRow({ ...base, title: 'x'.repeat(200) }, wide)
    expect(short.title.length).toBe(AGENT_TITLE_MAX)
    expect(long.title.length).toBe(AGENT_TITLE_MAX)
    // The over-wide title hard-cuts cleanly at the column — no marker (owner
    // promise, 2026-12-28).
    expect(long.title).toBe('x'.repeat(AGENT_TITLE_MAX))
    // Every row's suffix starts at column 2 + titleWidth.
    expect(short.suffix.startsWith(' · ')).toBe(true)
  })

  it('right-aligns elapsed in its 8-wide field — short and long durations end together', () => {
    const short = layoutAgentTrackerRow({ ...base, elapsed: '13s' }, wide)
    const long = layoutAgentTrackerRow({ ...base, elapsed: '92m 13s' }, wide)
    // '13s'.padStart(8) = 5 spaces + '13s'; '92m 13s'.padStart(8) = 1 space + 7.
    expect(short.suffix).toContain(' · ' + '     13s')
    expect(long.suffix).toContain(' · ' + ' 92m 13s')
    // An over-long duration is compacted into the field, never overflows it.
    const huge = layoutAgentTrackerRow({ ...base, elapsed: '999h 999m 999s' }, wide)
    const elapsedCell = huge.suffix.split(' · ')[1]!
    expect(elapsedCell.trim().length).toBeLessThanOrEqual(AGENT_ELAPSED_FIELD)
    expect(elapsedCell.trim().endsWith('…')).toBe(true)
  })

  it('renders the token total in its cell — the column never shifts (item 2)', () => {
    // Item 2 (pass-3, TOKEN-USAGE COLUMN): the cell carries the row's TOTAL
    // token usage. A row with no recorded usage gets the honest '—' (never a
    // fabricated 0) — same cell, same width, same column position. The old
    // status-text token is GONE (it duplicated the left status glyphs).
    const withUsage = layoutAgentTrackerRow({ ...base, tokens: '8.4k' }, wide)
    const noUsage = layoutAgentTrackerRow({ ...base, tokens: '—' }, wide)
    expect(withUsage.suffix).toContain('8.4k')
    expect(noUsage.suffix).toContain('—')
    // Same suffix width: the cell is a fixed column, content-independent.
    expect(withUsage.suffix.length).toBe(noUsage.suffix.length)
    // F3 (owner-approved, 2026-12-23): the trailing dlv/verdict cells are GONE
    // (redundant with the left status glyph), and item 2 removed the status
    // TEXT — no row renders a delivery token or a state word anymore.
    expect(withUsage.suffix).not.toContain('dlv:')
    expect(withUsage.suffix).not.toContain('completed')
  })

  it('renders no delivery token for roster rows (no delivery tracking)', () => {
    // F3 (owner-approved, 2026-12-23): the trailing dlv/verdict cells are GONE.
    // Roster (subagent) rows carry dlv '' and tracked rows carry a token —
    // NEITHER renders a delivery cell now, so both lay out identically and no
    // fake '?' can appear (addendum #2's concern is subsumed).
    const roster = layoutAgentTrackerRow({ ...base, dlv: '' }, wide)
    const tracked = layoutAgentTrackerRow({ ...base, dlv: '✓' }, wide)
    expect(roster.suffix).not.toContain('dlv:')
    expect(roster.suffix).not.toContain('?')
    expect(tracked.suffix).not.toContain('dlv:')
    expect(roster.suffix).toBe(tracked.suffix) // dlv is ignored — same layout
  })

  it('ignores a malformed dlv token (F3: the dlv cell is no longer rendered)', () => {
    // F3 (owner-approved, 2026-12-23): the dlv cell is GONE, so a malformed
    // token can neither overflow a cell nor shift the verdict — it is simply
    // ignored, and the layout is identical to a well-formed token.
    const bad = layoutAgentTrackerRow({ ...base, dlv: 'yes' }, wide)
    const good = layoutAgentTrackerRow({ ...base, dlv: '✓' }, wide)
    expect(bad.suffix).not.toContain('dlv:')
    expect(bad.suffix).toBe(good.suffix)
  })

  it('ignores the verdict (F3: the verdict cell is no longer rendered)', () => {
    // F3 (owner-approved, 2026-12-23): the verdict is GONE (redundant with the
    // left status glyph). A row with a verdict lays out identically to one
    // without — the verdict span is still reserved by the tier calc but paints
    // nothing, at any pane width.
    const withVerdict = layoutAgentTrackerRow({ ...base, verdict: 'All tests pass' }, wide)
    const without = layoutAgentTrackerRow({ ...base, verdict: null }, wide)
    expect(withVerdict.suffix).not.toContain('All tests')
    expect(withVerdict.suffix).toBe(without.suffix)
  })

  it('rides the stale marker on the token cell (fixed column, zero waste)', () => {
    // Item 2 (pass-3): the cell carries the token total; a stale row's marker
    // keeps PRIORITY in the same cell (the liveness signal outranks the usage
    // figure) — fixed column either way, so nothing shifts.
    const stale = layoutAgentTrackerRow({ ...base, stale: true }, wide)
    expect(stale.suffix).toContain('stale?')
    // F3 (owner-approved, 2026-12-23): the dlv cell is gone; the marker rides
    // the token cell (a fixed column) and the suffix width is unchanged.
    const fresh = layoutAgentTrackerRow(base, wide)
    expect(stale.suffix).not.toContain('dlv:')
    expect(stale.suffix.length).toBe(fresh.suffix.length)
  })

  it('reserves the stale marker out of the verdict span on tiers without a token cell', () => {
    const layout = agentTrackerRowLayout(48) // NO_CHIP tier: no token cell
    expect(layout.cells.tokens).toBe(false)
    const stale = layoutAgentTrackerRow({ ...base, stale: true, verdict: null }, layout)
    expect(stale.suffix).toContain('stale?')
    // F3 (owner-approved, 2026-12-23): the dlv/verdict cells are gone; the
    // marker rides the tail of the (now unpainted) verdict span.
    expect(stale.suffix).not.toContain('dlv:')
    expect(stale.suffix.endsWith('stale?')).toBe(true)
  })

  it('renders glyph + title only when the pane is too narrow for any fixed layout', () => {
    const layout = agentTrackerRowLayout(20)
    expect(layout.fixed).toBe(false)
    const parts = layoutAgentTrackerRow({ ...base, verdict: 'v', tokens: '1.2k' }, layout)
    expect(parts.suffix).toBe('') // wholesale: every row degrades identically
    expect(parts.title.length).toBe(18)
  })

  it('cell field widths are the documented fixed constants', () => {
    expect(AGENT_CHIP_FIELD).toBe(4)
    expect(AGENT_ELAPSED_FIELD).toBe(8)
    // Ask #3 (owner, 2026-12-26): the token field shrank 11 → 7 and LEFT-
    // aligns (the value starts right after the separator — the old right-
    // aligned 11-wide field left a dead gap before the number); ask #6 added
    // the pct field (4).
    expect(AGENT_TOKENS_FIELD).toBe(7)
    expect(AGENT_PCT_FIELD).toBe(4)
  })
})

// ---------------------------------------------------------------------------
// Pass-3 follow-up (owner ~02:15 ET, tui-pass3-design-feedback-spec.md §3):
// CONTENT-DRIVEN stats alignment. The owner's annotated screenshot marked the
// alignment point with a red vertical line — the END of the longest title —
// and asked for ALL rows' stats in ONE column at that point. The former
// AGENT_METRICS_GAP_THRESHOLD (=12) and its per-row dynamic-vs-fixed branch
// are GONE: agentTrackerContentRowLayout shrinks the pane's title column to
// the longest title among the rendered rows, so every suffix starts at the
// same column (snug against the longest title's end).
// ---------------------------------------------------------------------------

describe('layoutAgentTrackerRow (pass-3 follow-up: content-driven stats column)', () => {
  const base = {
    title: 'Hi',
    chip: '64f5',
    elapsed: '5m',
    tokens: '—',
    pct: '—',
    dlv: '✓',
    verdict: null as string | null,
    stale: false
  }

  it('ships NO per-row metrics-gap threshold (the pass-3 follow-up removed it)', async () => {
    const module = await import('../lib/agentTrackerRow.js')
    expect('AGENT_METRICS_GAP_THRESHOLD' in module).toBe(false)
  })

  it('aligns every row to the END of the longest title — one column, snug', () => {
    // cols=120 → title capacity 48; the longest title (43) sets the column —
    // the spec's own example ('Cap the agent tracker old section at 2 days').
    const longest = 'Cap the agent tracker old section at 2 days'
    expect(longest.length).toBe(43)
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(120), ['Hi', longest])
    expect(layout.titleWidth).toBe(43)
    // The slack moves to the reserved (unpainted since F3) verdict span, so
    // every row's total width stays cols-wide. (cols=120 → pane verdict 27;
    // the column shrinks 48 → 43, so the verdict span takes the 5 back.)
    expect(layout.verdictWidth).toBe(27 + (48 - 43))

    const longRow = layoutAgentTrackerRow({ ...base, title: longest }, layout)
    const shortRow = layoutAgentTrackerRow(base, layout)
    // The longest-title row: stats sit IMMEDIATELY after its title…
    expect(longRow.title).toBe(longest)
    // …and every shorter row pads to that SAME column — one alignment point.
    expect(shortRow.title.length).toBe(43)
    // Both suffixes start at the same column (' · ' = the middle-dot anchor —
    // "thats where the dots would be", the owner's red vertical line).
    expect(longRow.suffix.startsWith(' · ')).toBe(true)
    expect(shortRow.suffix.startsWith(' · ')).toBe(true)
  })

  it('stays capped at the pane capacity — an over-wide title still refines', () => {
    // cols=80 → capacity 19 (ask #6's pct cell + ask #3's token shrink moved
    // the ladder); a 30-char title cannot move the column off-pane.
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(80), ['x'.repeat(30)])
    expect(layout.titleWidth).toBe(19)
    const parts = layoutAgentTrackerRow({ ...base, title: 'x'.repeat(30) }, layout)
    expect(parts.title.length).toBe(19)
    // Hard-cut cleanly at the column — no marker (owner promise, 2026-12-28).
    expect(parts.title).toBe('x'.repeat(19))
  })

  it('is a no-op on a degraded pane and on an empty title list', () => {
    const narrow = agentTrackerRowLayout(20) // fixed:false — no stats column
    expect(agentTrackerContentRowLayout(narrow, ['Hi', 'a much longer title here'])).toBe(narrow)
    const wide = agentTrackerRowLayout(120)
    expect(agentTrackerContentRowLayout(wide, [])).toBe(wide)
  })

  it('keeps the column when the longest title already fills the capacity', () => {
    const layout = agentTrackerRowLayout(120) // capacity 48
    expect(agentTrackerContentRowLayout(layout, ['x'.repeat(200)])).toBe(layout)
  })

  it('a stale row still rides the token cell under the content column', () => {
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(80), ['Hi'])
    const parts = layoutAgentTrackerRow({ ...base, stale: true }, layout)
    expect(parts.title.length).toBe(2) // snug: the column IS the title end
    expect(parts.suffix).toContain('stale?')
  })
})

// ---------------------------------------------------------------------------
// Glyph colour precedence (owner 2026-12-26): "a killed agent should have a
// red triangle regardless of where it originates." The origin green (backlog
// item 1) marks LIVE rows from the attached session; every settled/terminal
// state keeps its own colour, and stale keeps the muted dim.
// ---------------------------------------------------------------------------

describe('agentTrackerGlyphColorKey (owner 2026-12-26: killed rows keep their colour)', () => {
  const live = new Set(['dispatched', 'finalizing', 'queued', 'running'])

  it('stale outranks everything (the liveness signal)', () => {
    expect(agentTrackerGlyphColorKey('running', { stale: true, fromAttached: true, liveStates: live })).toBe('muted')
    expect(agentTrackerGlyphColorKey('interrupted', { stale: true, fromAttached: false, liveStates: live })).toBe('muted')
  })

  it('the origin green applies to LIVE rows from the attached session only', () => {
    expect(agentTrackerGlyphColorKey('running', { stale: false, fromAttached: true, liveStates: live })).toBe('statusGood')
    expect(agentTrackerGlyphColorKey('queued', { stale: false, fromAttached: true, liveStates: live })).toBe('statusGood')
    // Not from the attached session → the state colour (golden accent ● etc.).
    expect(agentTrackerGlyphColorKey('running', { stale: false, fromAttached: false, liveStates: live })).toBe('state')
  })

  it('KILLED states keep the state colour even from the attached session (the owner rule)', () => {
    // The old inline precedence repainted these green — the killed row in the
    // owner's screenshot. Every kill vocabulary now reads its state colour
    // (the red ▲) regardless of which session dispatched the agent.
    for (const killed of ['interrupted', 'stopped', 'error']) {
      expect(agentTrackerGlyphColorKey(killed, { stale: false, fromAttached: true, liveStates: live })).toBe('state')
    }
  })

  it('other terminal states keep the state colour too (completed already paints green)', () => {
    for (const terminal of ['completed', 'cancelled', 'failed', 'timeout', 'rejected']) {
      expect(agentTrackerGlyphColorKey(terminal, { stale: false, fromAttached: true, liveStates: live })).toBe('state')
    }
  })

  it('an unknown status keeps the state colour (the table\'s muted fallback)', () => {
    expect(agentTrackerGlyphColorKey('not-a-real-status', { stale: false, fromAttached: true, liveStates: live })).toBe('state')
  })
})

// ---------------------------------------------------------------------------
// Dispatch-boilerplate strip (owner 2026-12-26): "the agent description are
// undescriptive and bad" — BOTH live rounds rendered the identical title
// "Owner-approved build round" because their goals OPEN with that approval
// marker and the clause cut lands there. The marker is now stripped before the
// cut, so the first DESCRIPTIVE clause wins. Dispatcher convention going
// forward: description FIRST, approval marker after.
// ---------------------------------------------------------------------------

describe('condenseAgentTitle strips dispatch boilerplate (owner 2026-12-26)', () => {
  it('an "Owner-approved build round:" goal titles by its description, not the marker', () => {
    const t = condenseAgentTitle('Owner-approved build round: footer pager redesign + native cross-document View Transitions side-transition on project detail pages. Owner decisions: implement directly.')
    expect(t).toContain('footer pager redesign')
    expect(t.toLowerCase()).not.toContain('owner-approved')
  })

  it('the jump-to-bottom goal titles by its description', () => {
    const t = condenseAgentTitle('Owner-approved build round: a JUMP-TO-BOTTOM button for the transcript scrollbar in the Hermes TUI.')
    expect(t).toContain('JUMP-TO-BOTTOM')
    expect(t.toLowerCase()).not.toContain('owner-approved')
  })

  it('the bare "Owner-approved:" marker strips too', () => {
    expect(condenseAgentTitle('Owner-approved: keep the CTA glow')).toBe('keep the CTA glow')
  })

  it('dash-delimited markers strip as well', () => {
    expect(condenseAgentTitle('Owner-approved build round — pager arrows')).toBe('pager arrows')
    expect(condenseAgentTitle('Coordinator dispatch: scrollbar button')).toBe('scrollbar button')
  })

  it('an all-boilerplate goal falls back to the original (the title is never empty)', () => {
    const t = condenseAgentTitle('Owner-approved build round.')
    expect(t.length).toBeGreaterThan(0)
  })

  it('a goal legitimately starting with those words is untouched (no delimiter)', () => {
    // No delimiter after the marker words → not boilerplate → the title keeps
    // the original opening (capped as always).
    const t = condenseAgentTitle('Owner-approved build round for the glow moments')
    expect(t).toContain('Owner-approved')
  })
})

// ---------------------------------------------------------------------------
// OWNER ROUND 2 (2026-12-27): CONTENT-DRIVEN METRIC WIDTHS — "shrink this
// column to remove deadspace. should be dynamic to stretch to the biggest
// row if needed" + "same dynamic logic should apply to all metric columns
// tbh." Each column's width = max(longest rendered value across the SHOWN
// rows, its header-label length — the floor keeps the unified-row labels
// fitting over their columns). The title slot is the shock absorber: freed
// width lands there (snug-longest-title rule unchanged) or in the verdict
// span; a growing column takes it from the title. The tier ladder is
// UNCHANGED — the content pass only adjusts widths WITHIN a settled tier.
// ---------------------------------------------------------------------------

const metricRow = (over: Partial<AgentTrackerRowInput> = {}): AgentTrackerRowInput => ({
  title: 'T',
  chip: 'a1b2',
  elapsed: '5m',
  tokens: '—',
  pct: '—',
  eta: '',
  dlv: '',
  verdict: null,
  stale: false,
  ...over
})

/** Positions of every ' · ' cell separator (the parity scanner). */
const seps = (s: string): number[] => {
  const out: number[] = []
  for (let i = s.indexOf(' · '); i >= 0; i = s.indexOf(' · ', i + 3)) {
    out.push(i)
  }
  return out
}

describe('content-driven metric widths (owner round 2, 2026-12-27)', () => {
  it('shrinks each column to its content, floored at the header label — dead space gone', () => {
    const base = agentTrackerRowLayout(120)
    const layout = agentTrackerContentRowLayout(base, ['T'], [
      metricRow({ elapsed: '5m', chip: 'a1b2', tokens: '542', pct: '60%', eta: '~<2m' })
    ])

    // OLD fixed fields: 8 / 4 / 7 / 4 / 16. NEW: max(longest value, label):
    // '542' (3) and '60%' (3) pull tokens/pct down to their label floors —
    // 'Toks' (4) and 'Work' (4; owner 2026-12-27 caps pass renamed 'pct' →
    // 'Work', +1 char); the 16-wide eta field collapses to the value (4,
    // floor 'ETA' = 3).
    expect(layout.widths).toEqual({ elapsed: 7, chip: 4, tokens: 4, pct: 4, eta: 4 })

    // The rendered columns carry no dead space past content+floor: the
    // tokens→pct junction is 2 spaces ('542' + 1 pad + separator) — the old
    // 7-wide field left 5.
    const { suffix } = layoutAgentTrackerRow(metricRow({ tokens: '542', pct: '60%', eta: '~<2m' }), layout)
    expect(suffix).toContain(' · 542  · 60%  · ~<2m')
    expect(suffix).not.toContain('542     ·')
  })

  it('a bigger value widens the column — never truncates; the title slot absorbs', () => {
    const base = agentTrackerRowLayout(120)
    const big = metricRow({ elapsed: '9999m 59s', tokens: '1234567k', pct: '100%', eta: '~5m–33m+wait' })
    const layout = agentTrackerContentRowLayout(base, ['x'.repeat(48)], [big])

    // Each column stretched past its old constant when the content demands
    // it: elapsed 9 (> 8), tokens 8 (> 7). eta sits below the old 16 (the
    // field only needs the longest value).
    expect(layout.widths).toEqual({ elapsed: 9, chip: 4, tokens: 8, pct: 4, eta: 12 })

    // The values render IN FULL — compactPreview is a no-op at content width
    // (it only fires ABOVE the field, and the field IS the content now).
    const { suffix } = layoutAgentTrackerRow(big, layout)
    expect(suffix).toContain('9999m 59s')
    expect(suffix).toContain('1234567k')
    expect(suffix).toContain('~5m–33m+wait')

    // The title slot is the shock absorber: the growth (dcw = +2) came out
    // of the 48-wide title column (46), and the total span still equals cols.
    expect(layout.titleWidth).toBe(46)
    const cwDyn = (3 + 9) + (3 + 4) + (3 + 8) + (3 + 4) + (3 + 4 + 1) // 45
    expect(2 + layout.titleWidth + cwDyn + layout.verdictWidth).toBe(120)
  })

  it('freed width lands in title/verdict — the total span stays cols', () => {
    const base = agentTrackerRowLayout(120)
    // Minimal values: every column sits at its label floor (dcw = -4 with the
    // 4-wide 'Toks'/'Work' labels — owner 2026-12-27 caps pass).
    const layout = agentTrackerContentRowLayout(base, ['x'.repeat(48)], [metricRow({ tokens: '—', pct: '—', eta: '' })])
    expect(layout.widths).toEqual({ elapsed: 7, chip: 4, tokens: 4, pct: 4, eta: 3 })
    // The title is already at the 48 cap — the freed width lands in verdict.
    expect(layout.titleWidth).toBe(48)
    expect(layout.verdictWidth).toBe(base.verdictWidth + 4)
    const cwDyn = (3 + 7) + (3 + 4) + (3 + 4) + (3 + 4) + (3 + 4 + 1) // 39
    expect(2 + layout.titleWidth + cwDyn + layout.verdictWidth).toBe(120)
  })

  it('header labels and data cells stay separator-parity at dynamic widths', () => {
    const base = agentTrackerRowLayout(120)
    const row = metricRow({ tokens: '469k' })
    const layout = agentTrackerContentRowLayout(base, ['Testing'], [row])
    expect(layout.widths).toEqual({ elapsed: 7, chip: 4, tokens: 4, pct: 4, eta: 3 })

    // The label segment rides the SAME widths the cells paint (metricLabelSegment
    // reads layout.widths) — separators coincide on every column.
    const header = agentTrackerHeaderRow(layout)
    const { title, suffix } = layoutAgentTrackerRow(row, layout)
    const line = `  ${title}${suffix}`
    expect(seps(header)).toEqual(seps(line))
    expect(seps(header)[0]).toBe(2 + layout.titleWidth)
  })

  it('the tier is untouched: a dropped cell stays dropped however big the content', () => {
    const base = agentTrackerRowLayout(48) // NO_CHIP tier: elapsed + dlv only
    expect(base.cells.tokens).toBe(false)
    const layout = agentTrackerContentRowLayout(base, ['Testing'], [metricRow({ tokens: '1234567k', pct: '100%' })])
    expect(layout.cells).toEqual(base.cells) // content never resurrects a dropped cell
    const { suffix } = layoutAgentTrackerRow(metricRow({ tokens: '1234567k' }), layout)
    expect(suffix).not.toContain('1234567k')
  })

  it('a degraded pane stays degraded (metrics change nothing)', () => {
    const degraded = agentTrackerRowLayout(20)
    expect(degraded.fixed).toBe(false)
    expect(agentTrackerContentRowLayout(degraded, ['T'], [metricRow()])).toBe(degraded)
  })

  it('without metrics the wholesale constants stand (byte-identical legacy)', () => {
    const base = agentTrackerRowLayout(120)
    expect(base.widths).toEqual({
      elapsed: AGENT_ELAPSED_FIELD,
      chip: AGENT_CHIP_FIELD,
      tokens: AGENT_TOKENS_FIELD,
      pct: AGENT_PCT_FIELD,
      eta: AGENT_ETA_FIELD
    })
    const layout = agentTrackerContentRowLayout(base, ['Hi'])
    expect(layout.widths).toEqual(base.widths)
    expect(layout.titleWidth).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// OWNER CLAMP (2026-12-29, tracker-metrics-clamp-spec.md) — REPRODUCTION of
// the bug state ("When the titles are so small that the metrics slide so far
// left that the first metric column 'Elapsed' pushes into the 22-27/57 agent
// number field, It makes all of the metric titles disappear"). The owner's
// header verbatim from the screenshot: '▾ ⚑ agents · 2 active · 55 old ·
// 26-31/57' = 41 cols (▾/⚑/· are width 1 — pinned by the unified-labels tests
// in agentTrackerPolish.test.tsx). The snug-longest-title rule shrinks the
// title column with short titles; once the header overflows the slot
// (headerWidth > GLYPH_GAP + titleWidth) agentTrackerUnifiedHeaderLabels
// degrades to '' — ALL FIVE metric titles vanish at once.
// ---------------------------------------------------------------------------

describe('REPRO tracker-metrics-clamp (owner 2026-12-29: the slide drops ALL metric titles)', () => {
  const header = '▾ ⚑ agents · 2 active · 55 old · 26-31/57' // 41 cols
  // The owner's metric values (screenshot): '1m 40s' / 'fbe0' / '47k' /
  // '100%' / '9:35 PM' — content widths {7, 4, 4, 4, 7} (label floors).
  const ownerRow = metricRow({ elapsed: '1m 40s', chip: 'fbe0', tokens: '47k', pct: '100%', eta: '9:35 PM' })
  // cols=92 (the owner's band, measured from the screenshot geometry):
  // FULL tier, base title 31 / verdict 16; cwDyn = 39, dcw = -4 → capacity
  // 35; the painted suffix = 39 - 8 (dlv, unpainted) + 10 (eta) = 41.

  it('a short title slides the slot far left of the 41-col header → ALL titles drop', () => {
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(92), ['Hi'], [ownerRow])
    expect(layout.titleWidth).toBe(2) // snug: the column IS the title end
    expect(2 + layout.titleWidth).toBeLessThan(header.length) // 4 < 41
    expect(agentTrackerUnifiedHeaderLabels(layout, header)).toBe('')
  })

  it('even the LONGEST title cannot clear the header at this width → ALL titles drop', () => {
    // capacity 35 < floor 39 (header 41 - glyph gap 2): the slot ends at 37,
    // four columns short of the field edge — the vanish is width-driven, not
    // just title-driven (the owner's screenshot state).
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(92), ['x'.repeat(48)], [ownerRow])
    expect(layout.titleWidth).toBe(35)
    expect(2 + layout.titleWidth).toBeLessThan(header.length) // 37 < 41
    expect(agentTrackerUnifiedHeaderLabels(layout, header)).toBe('')
  })
})

// ---------------------------------------------------------------------------
// OWNER CLAMP (2026-12-29) — the FIX side of the reproduction above: "Just
// make the maximum distance it can slide left, be on the right edge of [the]
// agent-number field." The column lifts back out to the header field's right
// edge; the ceilings keep the painted row on the pane and the stale marker
// intact; a column that already clears the edge is untouched (identity).
// ---------------------------------------------------------------------------

describe('agentTrackerClampMetricSlide (owner 2026-12-29: the block never slides past the header field)', () => {
  const header = '▾ ⚑ agents · 2 active · 55 old · 26-31/57' // 41 cols
  const ownerRow = metricRow({ elapsed: '1m 40s', chip: 'fbe0', tokens: '47k', pct: '100%', eta: '9:35 PM' })

  it('clamps the slide: the block stops ON the field edge and the titles render', () => {
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(92), ['Hi'], [ownerRow])
    const clamped = agentTrackerClampMetricSlide(layout, header, 92)
    // The owner's clamp point: the block's left edge (slotEnd = glyph gap +
    // title column) lands ON the header's right edge — never further left.
    expect(2 + clamped.titleWidth).toBe(header.length) // 41 = 41
    // Zero pad: the label segment starts right at the field edge, over its
    // columns (the rows paint against the SAME clamped layout).
    expect(agentTrackerUnifiedHeaderLabels(clamped, header)).toBe(' · Elapsed · Sess · Toks · Work · ETA')
    // The painted row stays ON the pane — the clamp never overflows it.
    const { title, suffix } = layoutAgentTrackerRow(ownerRow, clamped)
    expect(title.length).toBe(39)
    expect(2 + title.length + suffix.length).toBeLessThanOrEqual(92) // 82 ≤ 92
    // Conservation: the column's growth came out of the verdict span — the
    // row stays cols-wide (2 + 39 + cwDyn 39 + verdict 12 = 92).
    expect(clamped.verdictWidth).toBe(12)
    expect(2 + clamped.titleWidth + 39 + clamped.verdictWidth).toBe(92)
  })

  it('clamps at EVERY title length — even the capacity-capped longest title', () => {
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(92), ['x'.repeat(48)], [ownerRow])
    expect(layout.titleWidth).toBe(35) // capacity-capped, still 4 short of the floor
    const clamped = agentTrackerClampMetricSlide(layout, header, 92)
    expect(2 + clamped.titleWidth).toBe(header.length)
    expect(agentTrackerUnifiedHeaderLabels(clamped, header)).not.toBe('')
  })

  it('leaves a column that already clears the field untouched (identity)', () => {
    // cols=120: base title 48 — slotEnd 50 ≥ 41 even with the longest title.
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(120), ['x'.repeat(48)], [ownerRow])
    expect(layout.titleWidth).toBe(48)
    expect(agentTrackerClampMetricSlide(layout, header, 120)).toBe(layout)
  })

  it('a pane too narrow to honor the clamp pushes as far as safe — stale kept', () => {
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(48), ['Hi'], [ownerRow])
    // cols=48 → NO_CHIP tier {elapsed, dlv}: cwDyn = 18, painted = 10 →
    // pane-fit ceiling 38; no token cell → the ' · stale?' marker rides the
    // verdict span: stale ceiling = 2 + 26 - 9 = 19 binds first.
    expect(layout.titleWidth).toBe(2) // snug before the clamp
    const clamped = agentTrackerClampMetricSlide(layout, header, 48)
    expect(clamped.titleWidth).toBe(19) // pushed out as far as safe
    expect(clamped.verdictWidth).toBe(9) // the stale marker's span survives
    const staleRow = layoutAgentTrackerRow({ ...ownerRow, stale: true }, clamped)
    expect(staleRow.suffix).toContain('stale?')
    // The 41-col header still overflows the 21-col slot — the degrade rule
    // stays honest (header alone, never a collision).
    expect(agentTrackerUnifiedHeaderLabels(clamped, header)).toBe('')
  })

  it('a header-less pane never clamps (no field to collide with)', () => {
    const layout = agentTrackerContentRowLayout(agentTrackerRowLayout(92), ['Hi'], [ownerRow])
    expect(agentTrackerClampMetricSlide(layout, '', 92)).toBe(layout)
  })

  it('a degraded pane stays degraded (no columns to clamp)', () => {
    const degraded = agentTrackerRowLayout(20)
    expect(agentTrackerClampMetricSlide(degraded, header, 20)).toBe(degraded)
  })
})