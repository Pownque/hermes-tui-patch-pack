import { describe, expect, it } from 'vitest'

import { effectiveSections, FOCUS_HIDDEN_SECTIONS, SECTION_NAMES, sectionMode } from '../domain/details.js'
import type { SectionVisibility } from '../types.js'

// The owner's Q&A-only transcript rule (/verbose focus on, 2026-12-20): show only
// his prompts, the final answers, and the questions the agent asks him — collapse
// everything else. Focus view implements that on the EXISTING section system: while
// focus is on, every section the detail system can hide resolves hidden. These tests
// pin the gate; the rendering gates themselves (shouldShowThinkingTrail, blockRenders,
// ToolTrail's all-hidden collapse) are pinned by messageLine.test.ts / blockLayout tests.

describe('FOCUS_HIDDEN_SECTIONS', () => {
  it('covers exactly the four canonical sections, all hidden', () => {
    expect(Object.keys(FOCUS_HIDDEN_SECTIONS).sort()).toEqual([...SECTION_NAMES].sort())

    for (const mode of Object.values(FOCUS_HIDDEN_SECTIONS)) {
      expect(mode).toBe('hidden')
    }
  })
})

describe('effectiveSections', () => {
  it('hides every section while focus view is on, whatever the user pinned', () => {
    // /verbose details prefs must not leak through focus view — the point of the
    // mode is that the transcript reads as pure Q&A.
    expect(
      effectiveSections(true, { activity: 'expanded', subagents: 'expanded', thinking: 'expanded', tools: 'expanded' })
    ).toEqual(FOCUS_HIDDEN_SECTIONS)
    expect(effectiveSections(true, {})).toEqual(FOCUS_HIDDEN_SECTIONS)
    expect(effectiveSections(true, undefined)).toEqual(FOCUS_HIDDEN_SECTIONS)
  })

  it('passes sections through untouched when focus view is off', () => {
    const sections = { thinking: 'collapsed' as const }

    expect(effectiveSections(false, sections)).toBe(sections)
    expect(effectiveSections(false, undefined)).toEqual({})
  })

  it('focus-hidden sections win over every sectionMode resolution path', () => {
    for (const name of SECTION_NAMES) {
      // Plain config path (no command override): defaults/config can't surface a section.
      expect(sectionMode(name, 'expanded', effectiveSections(true, undefined), false)).toBe('hidden')
      // In-session /verbose details <mode> command override: focus still wins.
      expect(sectionMode(name, 'expanded', effectiveSections(true, undefined), true)).toBe('hidden')
      // A user-pinned per-section override is replaced wholesale by focus, not merged.
      expect(sectionMode(name, 'expanded', effectiveSections(true, { [name]: 'expanded' }), false)).toBe('hidden')
    }
  })

  it('focus off leaves the user’s own resolution intact', () => {
    for (const name of SECTION_NAMES) {
      expect(sectionMode(name, 'expanded', effectiveSections(false, { [name]: 'hidden' }), false)).toBe('hidden')
      expect(sectionMode(name, 'expanded', effectiveSections(false, { [name]: 'collapsed' }), false)).toBe('collapsed')
      // Focus off is a pure pass-through: resolution must be byte-identical to
      // using the user's sections object directly — built-in defaults and the
      // global mode still apply exactly as before (e.g. activity's built-in
      // default is 'hidden', so it stays hidden with focus off).
      const cases: Array<SectionVisibility | undefined> = [undefined, {}, { [name]: 'expanded' }]
      for (const sections of cases) {
        expect(sectionMode(name, 'collapsed', effectiveSections(false, sections), false)).toBe(
          sectionMode(name, 'collapsed', sections, false)
        )
        expect(sectionMode(name, 'expanded', effectiveSections(false, sections), true)).toBe(
          sectionMode(name, 'expanded', sections, true)
        )
      }
    }
  })
})