import { describe, expect, it } from 'vitest'

import { INLINE_IMAGE_MAX_ROWS } from '../config/limits.js'
import { boundarySpacerRows, COMPACT_TRACE_SPACING, traceSpacerRows } from '../domain/traceSpacing.js'
import { estimatedMsgHeight } from '../lib/virtualHeights.js'
import type { Msg } from '../types.js'

// Owner GO 2026-12-23: "the TUI transcript still shows excess vertical gaps
// between tool-call blocks, responses, and other message blocks; he wants
// them collapsed to save space."  Every blank spacer row between transcript
// blocks routes through domain/traceSpacing.ts::traceSpacerRows — the settled
// transcript (messageLine/todoPanel/inlineImage/thinking/appLayout), the live
// block list (same MessageLine spacer path), AND the virtual-height estimator
// (lib/virtualHeights.ts) so offsets never drift from the paint.  Content,
// tree glyphs, the ─── rule row, and every message row survive; only blank
// rows collapse.  Revert lever: COMPACT_TRACE_SPACING.

describe('trace-spacing lever', () => {
  it('pins the revert lever', () => {
    // Flip COMPACT_TRACE_SPACING to false in domain/traceSpacing.ts and every
    // transcript spacer returns its stock blank row again — the pre-patch
    // rhythm, restored with a rebuild.
    expect(COMPACT_TRACE_SPACING).toBe(true)
  })

  it('collapses every stock spacer to zero rows under the lever', () => {
    expect(traceSpacerRows(0)).toBe(0)
    expect(traceSpacerRows(1)).toBe(0)
    expect(traceSpacerRows(2)).toBe(0)
    expect(traceSpacerRows(9)).toBe(0)
  })

  it('pins the lever-off fallback arithmetic (test seam)', () => {
    // Production call sites use the default (the lever); the explicit seam
    // pins that flipping the lever restores stock spacing exactly — a stock
    // 2-row island margin returns 2 rows, never a negative or clamped count.
    expect(traceSpacerRows(1, false)).toBe(1)
    expect(traceSpacerRows(2, false)).toBe(2)
    expect(traceSpacerRows(0, false)).toBe(0)
    expect(traceSpacerRows(-3, false)).toBe(0)
  })

  it('restores exactly one row at a prose↔trail-block boundary under the lever', () => {
    // Boundary-spacing refinement (owner GO 2026-12-23): the stock single
    // blank separator returns at every prose↔trail-block boundary — even
    // where the stock lead gap was 0 (model→event, the event being
    // SELF_SPACED and painting only a trailing blank under the old lever).
    expect(boundarySpacerRows(true)).toBe(1)
    expect(boundarySpacerRows(true, 0)).toBe(1)
    expect(boundarySpacerRows(true, 1)).toBe(1)
    expect(boundarySpacerRows(true, 9)).toBe(1)
  })

  it('keeps interior and prose↔prose spacers collapsed under the lever', () => {
    // trail→trail, event→note, model→model: not boundaries — the lever wins.
    expect(boundarySpacerRows(false)).toBe(0)
    expect(boundarySpacerRows(false, 1)).toBe(0)
    expect(boundarySpacerRows(false, 9)).toBe(0)
  })

  it('pins the boundary lever-off fallback arithmetic (test seam)', () => {
    // Lever OFF: the boundary is irrelevant — stock rows return unchanged,
    // so the traceSpacingRevert stock counts never move.
    expect(boundarySpacerRows(true, 0, false)).toBe(0)
    expect(boundarySpacerRows(true, 1, false)).toBe(1)
    expect(boundarySpacerRows(true, 9, false)).toBe(9)
    expect(boundarySpacerRows(false, 1, false)).toBe(1)
  })
})

describe('virtual-height estimator mirror (lever on)', () => {
  it('reserves nothing for a group-boundary lead gap', () => {
    const msg: Msg = { role: 'assistant', text: 'reply' }

    expect(estimatedMsgHeight(msg, 80, { compact: false, details: false, leadGap: true })).toBe(
      estimatedMsgHeight(msg, 80, { compact: false, details: false, leadGap: false })
    )
  })

  it('reserves nothing for the user/diff island margins or the slash echo margin', () => {
    const user: Msg = { role: 'user', text: 'x'.repeat(23) }
    const diff: Msg = { kind: 'diff', role: 'assistant', text: 'xxxxxxxxxx' }
    const slash: Msg = { kind: 'slash', role: 'user', text: '/model' }

    // cols 30 clears the 20-col body-width floor, so each wraps to one row.
    expect(estimatedMsgHeight(user, 30, { compact: false, details: false, userPrompt: '❯' })).toBe(1)
    expect(estimatedMsgHeight(diff, 30, { compact: false, details: false })).toBe(1)
    expect(estimatedMsgHeight(slash, 80, { compact: false, details: false })).toBe(1)
  })

  it('reserves the inter-turn rule row but not its top margin', () => {
    const msg: Msg = { role: 'user', text: 'follow-up question' }
    const base = estimatedMsgHeight(msg, 80, { compact: false, details: false })
    const withSep = estimatedMsgHeight(msg, 80, { compact: false, details: false, withSeparator: true })

    // The ─── rule row survives the lever; only its blank margin collapses.
    expect(withSep).toBe(base + 1)
  })

  it('reserves the response separator label row AND its trailing blank (F5)', () => {
    const msg: Msg = { role: 'assistant', text: 'ok', thinking: 'plan' }

    // F5 (owner-approved, 2026-12-23): the └─ Response label → body boundary is
    // a PROSE boundary, so it keeps its stock single blank under the lever.
    // Delta = thinking row (1) + label row (1) + restored blank (1) = +3.
    expect(estimatedMsgHeight(msg, 80, { compact: false, details: true })).toBe(
      estimatedMsgHeight(msg, 80, { compact: false, details: false }) + 3
    )
  })

  it('hangs attachments flush under the row text (image gap collapsed)', () => {
    const user: Msg = { images: ['/tmp/a.png'], role: 'user', text: 'what is this?' }
    const plainUser: Msg = { role: 'user', text: 'what is this?' }

    expect(
      estimatedMsgHeight(user, 100, { compact: false, details: true }) -
        estimatedMsgHeight(plainUser, 100, { compact: false, details: true })
    ).toBe(INLINE_IMAGE_MAX_ROWS)
  })

  it('reserves the todo header row only (panel trailing spacer collapsed)', () => {
    const todos = [
      { content: 'first', id: '1', status: 'pending' as const },
      { content: 'second', id: '2', status: 'pending' as const }
    ]
    const collapsed: Msg = { kind: 'trail', role: 'system', text: '', todoCollapsedByDefault: true, todos }
    const expanded: Msg = { kind: 'trail', role: 'system', text: '', todos }

    expect(estimatedMsgHeight(collapsed, 80, { compact: false, details: false })).toBe(1)
    expect(estimatedMsgHeight(expanded, 80, { compact: false, details: false })).toBe(3)
  })

  it('reserves no group-boundary gap above a tool image row', () => {
    const tool: Msg = { images: ['/tmp/a.png'], kind: 'image', role: 'system', text: '' }
    const plain = estimatedMsgHeight(tool, 100, { compact: false, details: true })
    const gapped = estimatedMsgHeight(tool, 100, { compact: false, details: true, leadGap: true })

    expect(gapped).toBe(plain)
    expect(plain).toBe(INLINE_IMAGE_MAX_ROWS)
  })

  it('mirrors the boundary separator in the estimator (lever on)', () => {
    const msg: Msg = { role: 'assistant', text: 'reply' }
    const base = estimatedMsgHeight(msg, 80, { compact: false, details: false })

    // Boundary alone (e.g. model→event, stock lead gap 0): +1 row — the
    // restored separator the render paints at the prose↔trail boundary.
    expect(estimatedMsgHeight(msg, 80, { compact: false, details: false, boundary: true })).toBe(base + 1)
    // Boundary over a stock lead gap (trail→model): still exactly +1 — the
    // boundary REPLACES the lead-gap row, never doubles it.
    expect(estimatedMsgHeight(msg, 80, { compact: false, details: false, boundary: true, leadGap: true })).toBe(
      base + 1
    )
  })
})