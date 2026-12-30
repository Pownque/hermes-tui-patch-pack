import { PassThrough } from 'stream'

import { Box, renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { describe, expect, it } from 'vitest'

import { MessageLine } from '../components/messageLine.js'
import { COMPACT_TRACE_SPACING } from '../domain/traceSpacing.js'
import { DARK_THEME } from '../theme.js'
import type { Msg } from '../types.js'

// Owner GO 2026-12-23: "the TUI transcript still shows excess vertical gaps
// between tool-call blocks, responses, and other message blocks; he wants
// them collapsed to save space."  This pins the SETTLED-transcript block
// sequence from the owner's field-test screenshot (event row, collapsed tool
// trail, response separator, thinking/Σ trail) rendered through the same
// MessageLine spacer path the live list (StreamingAssistant) uses.  Under
// COMPACT_TRACE_SPACING every blank spacer between blocks collapses; the
// tree glyphs, chevrons, └─ Response separator, and Σ totals row all survive.
// The lever-off fallback is pinned in traceSpacingRevert.test.tsx.

const FRAME_MARK = '\u001b[?2026h'

const mountColumn = (rows: Array<{ msg: Msg; prev?: Msg }>) => {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const stderr = new PassThrough()
  let output = ''

  Object.assign(stdout, { columns: 80, isTTY: false, rows: 24 })
  Object.assign(stdin, { isTTY: false })
  Object.assign(stderr, { isTTY: false })
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const instance = renderSync(
    React.createElement(
      Box,
      { flexDirection: 'column' },
      rows.map((row, i) =>
        React.createElement(MessageLine, { cols: 80, key: i, msg: row.msg, prev: row.prev, t: DARK_THEME })
      )
    ),
    {
      patchConsole: false,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    }
  )

  return {
    cleanup: () => {
      instance.unmount()
      instance.cleanup()
    },
    // The harness accumulates every render pass; assert on the LAST frame.
    lines: () => {
      const frames = output.split(FRAME_MARK)

      return stripAnsi(frames[frames.length - 1]!)
        .split('\n')
        .map(line => line.trim())
    }
  }
}

// Owner's field-test screenshot sequence (boundary-spacing refinement, GO
// 2026-12-23): prose → ◈ event → Self-improvement note → Tool calls (5) →
// Tool calls (1) → Thinking + Σ footer → prose.  Exactly ONE blank separator
// at each prose↔trail-block boundary — (a) above the block header, (b) below
// the Σ footer — with the interior of the block flush.
const proseRow: Msg = { role: 'assistant', text: 'Save the word and I will spec and build it.' }
const eventRow: Msg = { kind: 'event', role: 'system', text: 'background work finished' }
const noteRow: Msg = { role: 'system', text: 'Self-improvement review: Skill coordinator patched' }
const trailFive: Msg = {
  kind: 'trail',
  role: 'system',
  text: '',
  tools: ['Read ✓', 'Write ✓', 'Edit ✓', 'Search ✓', 'Bash ✓']
}
const trailOne: Msg = { kind: 'trail', role: 'system', text: '', tools: ['Search Files ✓'] }
const sumTrail: Msg = {
  kind: 'trail',
  role: 'system',
  text: '',
  thinking: 'plan steps',
  thinkingTokens: 46,
  toolTokens: 83
}
const finalProse: Msg = { role: 'assistant', text: 'Test units stopped and closed out.' }

// Legacy settled sequence — pins the └─ Response separator + Σ glyph survival
// alongside the boundary separators.
const userRow: Msg = { role: 'user', text: 'check on the background work' }
const modelRow: Msg = { role: 'assistant', text: 'let me look that up' }
const trailRow: Msg = { kind: 'trail', role: 'system', text: '', tools: ['Search Files ✓'] }
const finalRow: Msg = {
  role: 'assistant',
  text: 'the final answer',
  thinking: 'plan steps',
  thinkingTokens: 3,
  toolTokens: 71
}

describe('trace-spacing render (lever on)', () => {
  it('pins the boundary-separated block sequence — one blank at each prose↔trail boundary, interior flush', () => {
    expect(COMPACT_TRACE_SPACING).toBe(true)

    const rows = [
      { msg: proseRow },
      // (a) prose→event boundary: exactly ONE blank spacer row.
      { msg: eventRow, prev: proseRow },
      // Interior of the trail block: collapsed under the lever.
      { msg: noteRow, prev: eventRow },
      { msg: trailFive, prev: noteRow },
      { msg: trailOne, prev: trailFive },
      { msg: sumTrail, prev: trailOne },
      // (b) Σ-footer→prose boundary: exactly ONE blank spacer row.
      { msg: finalProse, prev: sumTrail }
    ]

    const view = mountColumn(rows)

    try {
      // The owner's screenshot sequence with the two wanted separators: TEN
      // rows, blanks ONLY at the two prose↔trail-block boundaries.
      expect(view.lines()).toEqual([
        '┊  Save the word and I will spec and build it.',
        '',
        '◈ background work finished',
        '·  Self-improvement review: Skill coordinator patched',
        '└─ ▸ Tool calls (5)',
        '└─ ▸ Tool calls (1)',
        '├─ ▸ Thinking  ~46 tokens',
        '└─ Σ ~129 total',
        '',
        '┊  Test units stopped and closed out.'
      ])
    } finally {
      view.cleanup()
    }
  })

  it('keeps interior trail spacers collapsed — Tool calls (5) → Tool calls (1) flush', () => {
    const rows = [
      { msg: trailFive },
      { msg: trailOne, prev: trailFive }
    ]

    const view = mountColumn(rows)

    try {
      // trail→trail is INTERIOR to the block: no boundary separator, no
      // group-boundary gap — the two collapsed panels sit flush.
      expect(view.lines()).toEqual(['└─ ▸ Tool calls (5)', '└─ ▸ Tool calls (1)'])
    } finally {
      view.cleanup()
    }
  })

  it('preserves tree glyphs and content while collapsing (no row merged or dropped)', () => {
    const rows = [
      { msg: userRow },
      { msg: eventRow },
      { msg: modelRow },
      // The trailRow (prev: modelRow) and finalRow (prev: trailRow) boundaries
      // are prose↔trail boundaries: each carries its stock single blank.
      { msg: trailRow, prev: modelRow },
      { msg: finalRow, prev: trailRow }
    ]

    const view = mountColumn(rows)

    try {
      const lines = view.lines()

      // Every content row from the stock layout survives — the collapse drops
      // ONLY interior blank spacer rows, never a message row, glyph, or
      // separator.  Eight content rows; the two boundary blanks plus the F5
      // Response-separator blank (label→body prose boundary) are the only
      // blanks in the frame.
      expect(lines.filter(line => line !== '')).toHaveLength(8)
      expect(lines).toEqual([
        '❯ check on the background work',
        '◈ background work finished',
        '┊  let me look that up',
        '',
        '└─ ▸ Tool calls (1)',
        '',
        '├─ ▸ Thinking  ~3 tokens',
        '└─ Σ ~74 total',
        '└─ Response',
        '',
        '┊  the final answer'
      ])
      expect(lines.some(line => line.includes('◈ background work finished'))).toBe(true)
      expect(lines.some(line => line.includes('└─ ▸ Tool calls (1)'))).toBe(true)
      expect(lines.some(line => line.includes('├─ ▸ Thinking'))).toBe(true)
      expect(lines.some(line => line.includes('└─ Σ ~74 total'))).toBe(true)
      expect(lines.some(line => line.includes('└─ Response'))).toBe(true)
      expect(lines.some(line => line.includes('the final answer'))).toBe(true)
    } finally {
      view.cleanup()
    }
  })
})