import { PassThrough } from 'stream'

import { Box, renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { MessageLine } from '../components/messageLine.js'
import { INLINE_IMAGE_MAX_ROWS } from '../config/limits.js'
import { estimatedMsgHeight } from '../lib/virtualHeights.js'
import { DARK_THEME } from '../theme.js'
import type { Msg } from '../types.js'

// Lever-off fallback pin for the trace-spacing compression patch.  The module
// mock flips COMPACT_TRACE_SPACING to false for every importer in this file's
// graph — the same shape a flipped-lever build carries — and pins that the
// PRE-PATCH rhythm returns exactly: the estimator's stock row counts and the
// stock blank rows between transcript blocks.  The lever-on layout is pinned
// in traceSpacingRender.test.tsx / traceSpacing.test.ts.
vi.mock('../domain/traceSpacing.js', () => ({
  COMPACT_TRACE_SPACING: false,
  traceSpacerRows: (stock: number): number => Math.max(0, stock),
  // Lever-off semantics of the boundary-spacing refinement: the boundary is
  // irrelevant, stock rows return unchanged (domain/traceSpacing.ts).
  boundarySpacerRows: (_boundary: boolean, stock: number): number => Math.max(0, stock)
}))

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
    lines: () => {
      const frames = output.split(FRAME_MARK)

      return stripAnsi(frames[frames.length - 1]!)
        .split('\n')
        .map(line => line.trim())
    }
  }
}

const userRow: Msg = { role: 'user', text: 'check on the background work' }
const eventRow: Msg = { kind: 'event', role: 'system', text: 'background work finished' }
const modelRow: Msg = { role: 'assistant', text: 'let me look that up' }
const trailRow: Msg = { kind: 'trail', role: 'system', text: '', tools: ['Search Files ✓'] }
const finalRow: Msg = {
  role: 'assistant',
  text: 'the final answer',
  thinking: 'plan steps',
  thinkingTokens: 3,
  toolTokens: 71
}

// The owner's field-test screenshot sequence (boundary-spacing refinement):
// the same rows traceSpacingRender.test.tsx pins with the lever on.  With the
// lever OFF the boundary refinement must be INERT — the pre-patch rhythm
// returns exactly, boundary separators and all.
const proseRow: Msg = { role: 'assistant', text: 'Save the word and I will spec and build it.' }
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

describe('trace-spacing revert lever (off)', () => {
  it('restores the stock estimator row counts exactly', () => {
    const reply: Msg = { role: 'assistant', text: 'reply' }

    // Group-boundary lead gap: +1 row (the pre-patch contract).
    expect(estimatedMsgHeight(reply, 80, { compact: false, details: false, leadGap: true })).toBe(
      estimatedMsgHeight(reply, 80, { compact: false, details: false, leadGap: false }) + 1
    )

    // Inter-turn separator: rule row + top margin = +2.
    const user: Msg = { role: 'user', text: 'follow-up question' }
    const base = estimatedMsgHeight(user, 80, { compact: false, details: false })

    expect(estimatedMsgHeight(user, 80, { compact: false, details: false, withSeparator: true })).toBe(base + 2)

    // Response separator: label row + trailing blank, on top of the thinking
    // row — the pre-patch +3 delta.
    const details: Msg = { role: 'assistant', text: 'ok', thinking: 'plan' }

    expect(estimatedMsgHeight(details, 80, { compact: false, details: true })).toBe(
      estimatedMsgHeight(details, 80, { compact: false, details: false }) + 3
    )

    // User island: wrapped text + top + bottom blanks (the pre-patch 3/4).
    const prompt: Msg = { role: 'user', text: 'x'.repeat(23) }

    expect(estimatedMsgHeight(prompt, 30, { compact: false, details: false, userPrompt: '❯' })).toBe(3)
    expect(estimatedMsgHeight(prompt, 30, { compact: false, details: false, userPrompt: 'Ψ >' })).toBe(4)

    // Attachments: one-row gap under the row text.
    const withImage: Msg = { images: ['/tmp/a.png'], role: 'user', text: 'what is this?' }
    const plainUser: Msg = { role: 'user', text: 'what is this?' }

    expect(
      estimatedMsgHeight(withImage, 100, { compact: false, details: true }) -
        estimatedMsgHeight(plainUser, 100, { compact: false, details: true })
    ).toBe(1 + INLINE_IMAGE_MAX_ROWS)

    // Todo panel: header + trailing spacer (2 collapsed; items + 2 expanded).
    const todos = [
      { content: 'first', id: '1', status: 'pending' as const },
      { content: 'second', id: '2', status: 'pending' as const }
    ]

    expect(
      estimatedMsgHeight({ kind: 'trail', role: 'system', text: '', todoCollapsedByDefault: true, todos }, 80, {
        compact: false,
        details: false
      })
    ).toBe(2)
    expect(estimatedMsgHeight({ kind: 'trail', role: 'system', text: '', todos }, 80, { compact: false, details: false })).toBe(4)

    // Tool image row: group-boundary gap above it.
    const tool: Msg = { images: ['/tmp/a.png'], kind: 'image', role: 'system', text: '' }

    expect(estimatedMsgHeight(tool, 100, { compact: false, details: true, leadGap: true })).toBe(
      estimatedMsgHeight(tool, 100, { compact: false, details: true }) + 1
    )

    // Boundary refinement is inert with the lever off: a prose↔trail
    // boundary contributes only its stock row, never an extra — the
    // pre-patch estimator counts hold at the boundaries too.
    expect(estimatedMsgHeight(reply, 80, { compact: false, details: false, boundary: true })).toBe(
      estimatedMsgHeight(reply, 80, { compact: false, details: false })
    )
    expect(estimatedMsgHeight(reply, 80, { compact: false, details: false, boundary: true, leadGap: true })).toBe(
      estimatedMsgHeight(reply, 80, { compact: false, details: false, leadGap: true })
    )
  })

  it('restores the stock blank rows between transcript blocks', () => {
    const rows = [
      { msg: userRow },
      { msg: eventRow },
      { msg: modelRow },
      { msg: trailRow, prev: modelRow },
      { msg: finalRow, prev: trailRow }
    ]

    const view = mountColumn(rows)

    try {
      // The pre-patch rhythm: user island top+bottom blanks, the event's
      // trailing blank, both group-boundary lead gaps, the details-wrapper
      // blank, and the separator's trailing blank — seven blank rows back.
      expect(view.lines()).toEqual([
        '',
        '❯ check on the background work',
        '',
        '◈ background work finished',
        '',
        '┊  let me look that up',
        '',
        '└─ ▸ Tool calls (1)',
        '',
        '├─ ▸ Thinking  ~3 tokens',
        '└─ Σ ~74 total',
        '',
        '└─ Response',
        '',
        '┊  the final answer'
      ])
    } finally {
      view.cleanup()
    }
  })

  it('restores the boundary separators as stock blanks (screenshot sequence)', () => {
    const rows = [
      { msg: proseRow },
      { msg: eventRow, prev: proseRow },
      { msg: noteRow, prev: eventRow },
      { msg: trailFive, prev: noteRow },
      { msg: trailOne, prev: trailFive },
      { msg: sumTrail, prev: trailOne },
      { msg: finalProse, prev: sumTrail }
    ]

    const view = mountColumn(rows)

    try {
      // The pre-patch rhythm at the owner's two annotated boundaries: the
      // event paints flush above with its OWN trailing blank (boundary a —
      // stock gave events no lead gap), the note→trail and Σ-footer→prose
      // boundaries keep their stock lead blanks (boundary b), and the trail
      // interior stays flush.  The boundary refinement adds nothing.
      expect(view.lines()).toEqual([
        '┊  Save the word and I will spec and build it.',
        '◈ background work finished',
        '',
        '·  Self-improvement review: Skill coordinator patched',
        '',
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
})