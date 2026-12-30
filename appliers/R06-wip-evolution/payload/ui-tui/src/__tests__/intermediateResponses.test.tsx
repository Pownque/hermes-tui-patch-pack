import { PassThrough } from 'stream'

import { renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import { mix, relativeLuminance } from '@hermes/shared/color'
import React from 'react'
import { describe, expect, it } from 'vitest'

import { isSelfImprovementSystemRow, MessageLine } from '../components/messageLine.js'
import { DIM_INTERMEDIATE_RESPONSES, intermediateAssistantIndices } from '../domain/intermediate.js'
import {
  buildPalette,
  DARK_SEEDS,
  DARK_THEME,
  fromSkin,
  INTERMEDIATE_MIX,
  LIGHT_THEME,
  withIntermediateText
} from '../theme.js'
import type { Msg } from '../types.js'

// Owner GO 2026-12-23: "I think I would also like intermediate responses to
// not stand out as boldly as final answers. Lets slightly dim them in the
// TUI."  Intermediate = another assistant response follows within the same
// turn (turn boundary = the next user prompt); the turn's LAST assistant
// response is the final answer and keeps full strength.  Both render paths
// (settled history via appLayout, live via StreamingAssistant) feed the SAME
// pure rule into MessageLine's `intermediate` prop, so a message looks
// identical wherever it renders.  Revert lever: DIM_INTERMEDIATE_RESPONSES
// in domain/intermediate.ts.

const user = (text = 'prompt'): Msg => ({ role: 'user', text })
const reply = (text: string): Msg => ({ role: 'assistant', text })

describe('intermediate-vs-final rule (intermediateAssistantIndices)', () => {
  it('pins the revert lever', () => {
    // Flip DIM_INTERMEDIATE_RESPONSES to false in domain/intermediate.ts and
    // every assistant response renders at full strength again.
    expect(DIM_INTERMEDIATE_RESPONSES).toBe(true)
  })

  it('leaves a single assistant response at full strength (it IS the final answer)', () => {
    expect(intermediateAssistantIndices([user(), reply('the answer')])).toEqual(new Set())
  })

  it('dims every superseded narration and keeps the turn last at full strength', () => {
    const msgs = [user(), reply('one'), reply('two'), reply('three')]

    expect([...intermediateAssistantIndices(msgs)].sort()).toEqual([1, 2])
  })

  it('restarts the rule at each user prompt (per-turn final answer)', () => {
    const msgs = [user('a'), reply('1'), reply('2'), user('b'), reply('3')]

    // Turn 1: '2' is the final answer, '1' intermediate.  Turn 2: '3' final.
    expect([...intermediateAssistantIndices(msgs)]).toEqual([1])
  })

  it('treats clarify answers as mid-turn, not turn boundaries', () => {
    const clarify: Msg = { role: 'user', text: 'the answer', userSource: 'clarify' }
    const msgs = [user(), reply('before clarify'), clarify, reply('after clarify')]

    // One turn: 'after clarify' is the final answer; the narration before the
    // clarify Q&A is superseded work and dims.
    expect([...intermediateAssistantIndices(msgs)]).toEqual([1])
  })

  it('treats shell rows as mid-turn, not turn boundaries', () => {
    const shell: Msg = { role: 'user', text: '!ls', userSource: 'shell' }
    const msgs = [user(), reply('before'), shell, reply('after')]

    expect([...intermediateAssistantIndices(msgs)]).toEqual([1])
  })

  it('never dims diff segments and lets them pass without ending a turn', () => {
    const diff: Msg = { kind: 'diff', role: 'assistant', text: '```diff\n+line\n```' }
    const msgs = [user(), reply('narration'), diff, reply('final')]

    // The diff is tool output: out of scope for dimming, and it does not make
    // the narration above it "final".
    expect([...intermediateAssistantIndices(msgs)]).toEqual([1])
  })

  it('skips tool trails and events (chrome neither dims nor ends a turn)', () => {
    const trail: Msg = { kind: 'trail', role: 'system', text: '', tools: ['search'] }
    const event: Msg = { kind: 'event', role: 'system', text: 'model switched' }
    const msgs = [user(), reply('one'), trail, reply('two'), event]

    expect([...intermediateAssistantIndices(msgs)]).toEqual([1])
  })

  it('keeps BOTH responses final when a delegation report lands between them', () => {
    const event: Msg = { kind: 'event', role: 'system', text: '1 subagent finished' }
    const msgs = [user('field-test question'), reply('the answer to the question'), event, reply('the agent report')]

    // Owner field test 2026-12-23: the background report is its own final
    // response — the answer above it is NOT superseded narration, so neither
    // row dims.
    expect(intermediateAssistantIndices(msgs)).toEqual(new Set())
  })

  it('still dims narration above an event when a later response follows the event', () => {
    const event: Msg = { kind: 'event', role: 'system', text: 'process finished' }
    const msgs = [user(), reply('one'), reply('two'), event, reply('three')]

    // Turn segment before the event: 'two' is its final, 'one' intermediate.
    // The event starts a new segment whose only response is final.
    expect([...intermediateAssistantIndices(msgs)]).toEqual([1])
  })

  it('ignores assistant rows with no visible prose', () => {
    const blank: Msg = { role: 'assistant', text: '   ' }
    const msgs = [user(), blank, reply('real')]

    // A row that paints no text is never classified — dimming it would be a
    // no-op anyway, and it must not count as "another response follows".
    expect(intermediateAssistantIndices(msgs)).toEqual(new Set())
    expect(intermediateAssistantIndices([user(), reply('real'), blank])).toEqual(new Set())
  })

  it('classifies nothing for empty transcripts or user-only turns', () => {
    expect(intermediateAssistantIndices([])).toEqual(new Set())
    expect(intermediateAssistantIndices([user()])).toEqual(new Set())
  })

  it('works without a leading user row (transcripts resumed mid-turn)', () => {
    const msgs = [reply('one'), reply('two')]

    expect([...intermediateAssistantIndices(msgs)]).toEqual([0])
  })
})

describe('intermediate theme tone (derived, never hardcoded)', () => {
  const lum = (color: string): number => relativeLuminance(color) ?? 0

  it('sits strictly between text and muted on the dark palette', () => {
    const { text, muted, intermediate } = DARK_THEME.color

    expect(intermediate).not.toBe(text)
    expect(intermediate).not.toBe(muted)
    expect(lum(text)).toBeGreaterThan(lum(intermediate))
    expect(lum(intermediate)).toBeGreaterThan(lum(muted))
  })

  it('sits strictly between text and muted on the light palette', () => {
    const { text, muted, intermediate } = LIGHT_THEME.color

    expect(intermediate).not.toBe(text)
    expect(intermediate).not.toBe(muted)
    expect(lum(text)).toBeLessThan(lum(intermediate))
    expect(lum(intermediate)).toBeLessThan(lum(muted))
  })

  it('derives from the seeds own text + muted (identity overrides carry it)', () => {
    const palette = buildPalette({ ...DARK_SEEDS, muted: '#808080' }, false)

    expect(palette.intermediate).toBe(mix(DARK_SEEDS.text, '#808080', INTERMEDIATE_MIX))
  })

  it('tracks the EFFECTIVE muted through a skin banner_dim override', () => {
    const previousBg = process.env.HERMES_TUI_BACKGROUND
    process.env.HERMES_TUI_BACKGROUND = '#101014'

    try {
      const theme = fromSkin({ ui_text: '#101010', banner_dim: '#808080' }, {})

      // Same contract as the thinking token: recoloring muted carries the
      // dimmed prose step with it.
      expect(theme.color.intermediate).toBe(mix('#101010', '#808080', INTERMEDIATE_MIX))
    } finally {
      if (previousBg === undefined) {
        delete process.env.HERMES_TUI_BACKGROUND
      } else {
        process.env.HERMES_TUI_BACKGROUND = previousBg
      }
    }
  })
})

describe('withIntermediateText (theme variant for dimmed prose)', () => {
  it('swaps only the text token to the intermediate tone', () => {
    const variant = withIntermediateText(DARK_THEME)

    expect(variant.color.text).toBe(DARK_THEME.color.intermediate)

    for (const key of Object.keys(DARK_THEME.color)) {
      if (key !== 'text') {
        expect(variant.color[key as keyof typeof variant.color]).toBe(DARK_THEME.color[key as keyof typeof DARK_THEME.color])
      }
    }

    expect(variant.brand).toBe(DARK_THEME.brand)
    expect(variant.bannerLogo).toBe(DARK_THEME.bannerLogo)
    expect(variant.bannerHero).toBe(DARK_THEME.bannerHero)
  })

  it('keeps a stable identity per source theme (Md parse cache + memo key on identity)', () => {
    expect(withIntermediateText(DARK_THEME)).toBe(withIntermediateText(DARK_THEME))
  })

  it('never mutates the source theme', () => {
    const before = DARK_THEME.color.text

    withIntermediateText(DARK_THEME)

    expect(DARK_THEME.color.text).toBe(before)
  })
})

describe('self-improvement system rows (dimmed chrome)', () => {
  it('matches the review-summary line and nothing else', () => {
    expect(isSelfImprovementSystemRow({ role: 'system', text: '💾 Self-improvement review: Skill x patched' })).toBe(true)
    expect(isSelfImprovementSystemRow({ role: 'system', text: 'ask (2 questions)' })).toBe(false)
    expect(isSelfImprovementSystemRow({ kind: 'event', role: 'system', text: 'Self-improvement review: x' })).toBe(false)
    expect(isSelfImprovementSystemRow({ role: 'assistant', text: 'Self-improvement review: x' })).toBe(false)
  })
})

describe('MessageLine intermediate prop (render smoke)', () => {
  const flushEffects = async () => {
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }

  const mountLine = (msg: Msg, extra: Record<string, unknown> = {}) => {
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

    const instance = renderSync(React.createElement(MessageLine, { cols: 80, msg, t: DARK_THEME, ...extra }), {
      patchConsole: false,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    })

    return { getOutput: () => stripAnsi(output), instance }
  }

  it('renders the full prose when the row is the final answer (default)', async () => {
    const { getOutput, instance } = mountLine(reply('the final answer'))

    await flushEffects()

    expect(getOutput()).toContain('the final answer')

    instance.unmount()
    instance.cleanup()
  })

  it('renders intermediate prose intact under the dimmed tone', async () => {
    const { getOutput, instance } = mountLine(reply('intermediate narration'), { intermediate: true })

    await flushEffects()

    // Dimming is color-only: the content must survive untouched.
    expect(getOutput()).toContain('intermediate narration')

    instance.unmount()
    instance.cleanup()
  })

  it('dims the live streaming branch too (same bodyTheme plumbing)', async () => {
    const { getOutput, instance } = mountLine(reply('streaming narration'), { intermediate: true, isStreaming: true })

    await flushEffects()

    expect(getOutput()).toContain('streaming narration')

    instance.unmount()
    instance.cleanup()
  })
})