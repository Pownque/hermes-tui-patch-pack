// LOCAL PATCH (viewer-polish, 2026-12-23): glyph-width audit for STATUS_GLYPH
// (item 3). The old timeout '⌛' (U+231B) and error '⚠' (U+26A0) glyphs are
// emoji-presentation: the owner's terminal renders them DOUBLE-width while every
// other glyph in the table is single-width, so those rows' icons sat shifted and
// the status-icon column never lined up. They were replaced with single-width
// geometric equivalents ('◷' U+25F7, '▲' U+25B2); this test locks the invariant
// so no future status can reintroduce an emoji-width glyph.
//
// stringWidth is the repo's own measurement (packages/hermes-ink) — the same one
// Ink's layout uses — so it is the authority on what the column actually costs.

import { stringWidth } from '@hermes/ink'
import { describe, expect, it } from 'vitest'

import { STATUS_GLYPH, statusGlyph } from '../lib/subagentGlyph.js'
import type { Theme } from '../theme.js'

// The color functions only read one key each; a stub theme is enough (the audit
// is about glyphs, not colors — but we assert the colors stayed put too).
const fakeTheme = {
  color: { accent: 'a', muted: 'm', statusGood: 'g', warn: 'w', error: 'e', text: 't' }
} as unknown as Theme

describe('STATUS_GLYPH width audit (viewer-polish item 3)', () => {
  it('every glyph is a single code point', () => {
    for (const entry of Object.values(STATUS_GLYPH)) {
      expect([...entry.glyph]).toHaveLength(1)
    }
  })

  it('every glyph is single-width — no emoji-presentation doubling', () => {
    // This is the assertion the old table FAILED: stringWidth('⌛') === 2 and
    // stringWidth('⚠') === 2, shifting those rows' icon columns.
    for (const entry of Object.values(STATUS_GLYPH)) {
      expect(stringWidth(entry.glyph)).toBe(1)
    }
  })

  it('no glyph lives in an emoji block or carries a presentation marker', () => {
    for (const entry of Object.values(STATUS_GLYPH)) {
      const cp = entry.glyph.codePointAt(0) ?? -1
      // Astral emoji blocks (Miscellaneous Symbols and Pictographs, …).
      expect(cp).toBeLessThan(0x1f000)
      // No variation selectors / ZWJ sequences (the emoji-presentation trigger).
      expect(entry.glyph).not.toMatch(/\uFE0F|\u200D/)
    }
  })

  it('error and timeout use single-width replacements, not the emoji originals', () => {
    expect(STATUS_GLYPH.error.glyph).toBe('▲') // U+25B2 warning triangle
    expect(STATUS_GLYPH.timeout.glyph).toBe('◷') // U+25F7 clock-ish circle
    expect(STATUS_GLYPH.error.glyph).not.toBe('⚠') // U+26A0 (was width 2)
    expect(STATUS_GLYPH.timeout.glyph).not.toBe('⌛') // U+231B (was width 2)
  })

  it('queued has a distinct glyph from running and dispatched (F2)', () => {
    // F2 (owner-approved, 2026-12-23): 'queued' previously shared the empty
    // circle '○' (U+25cb) with `dispatched`, so a queued agent was not visually
    // distinguishable at a glance. It now has its own marker '◔' (U+25d4) in the
    // same single-width geometric family — distinct from running '●' and dispatched '○'.
    expect(STATUS_GLYPH.queued.glyph).toBe('◔') // U+25D4
    expect(STATUS_GLYPH.queued.glyph).not.toBe(STATUS_GLYPH.running.glyph)
    expect(STATUS_GLYPH.queued.glyph).not.toBe(STATUS_GLYPH.dispatched.glyph)
  })

  it('keeps the colours as-is (only the glyphs changed)', () => {
    expect(STATUS_GLYPH.error.color(fakeTheme)).toBe('e')
    expect(STATUS_GLYPH.timeout.color(fakeTheme)).toBe('w')
    expect(STATUS_GLYPH.completed.color(fakeTheme)).toBe('g')
    expect(STATUS_GLYPH.running.color(fakeTheme)).toBe('a')
  })

  it('the whole icon column is one consistent width', () => {
    const widths = new Set(Object.values(STATUS_GLYPH).map(entry => stringWidth(entry.glyph)))
    expect([...widths]).toEqual([1])
  })

  it('the unknown-status fallback is single-width too', () => {
    const fallback = statusGlyph('not-a-real-status', fakeTheme)
    expect([...fallback.glyph]).toHaveLength(1)
    expect(stringWidth(fallback.glyph)).toBe(1)
  })
})

// Killed-agent family (owner, 2026-12-26): "a killed agent should have a red
// triangle regardless of where it originates." Both kill channels converge on
// these states — the TUI row menu (Kill agent → subagent.interrupt) and the
// coordinator's delegate stop — and the persisted roster vocabulary carries
// 'stopped' while the live gateway vocabulary (SubagentStatus) carries
// 'interrupted'. Both render the error triangle. 'cancelled' stays the warn
// square: a cancel is not a kill.
describe('killed-agent glyphs (owner 2026-12-26)', () => {
  it('interrupted and stopped render the error triangle in the error colour', () => {
    expect(STATUS_GLYPH.interrupted.glyph).toBe('▲')
    expect(STATUS_GLYPH.interrupted.color(fakeTheme)).toBe('e')
    expect(STATUS_GLYPH.stopped.glyph).toBe('▲')
    expect(STATUS_GLYPH.stopped.color(fakeTheme)).toBe('e')
  })

  it('stopped resolves through the table — it never falls through to the unknown glyph', () => {
    const g = statusGlyph('stopped', fakeTheme)
    expect(g.glyph).toBe('▲')
    expect(g.color).toBe('e')
  })

  it('cancelled keeps its warn square (a cancel is not a kill)', () => {
    expect(STATUS_GLYPH.cancelled.glyph).toBe('■')
    expect(STATUS_GLYPH.cancelled.color(fakeTheme)).toBe('w')
  })
})
