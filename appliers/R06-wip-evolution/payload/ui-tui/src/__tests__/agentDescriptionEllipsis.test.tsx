// Agent-descriptions round (owner, 2026-12-28): "Agent viewer agent
// descriptions should never have ... at the end anymore." HARD REQUIREMENT —
// no rendered agent description ends with '…' (U+2026) or '...' at ANY width.
//
// Sweep: render widths 40/80/120/200 × goal shapes (very long, clause-heavy,
// boilerplate-prefixed, single long word, already short, sentence-shaped)
// across the three description surfaces:
//   1. tracker title   — condenseAgentTitle + the fixed title column
//   2. overlay preview — AgentsOverlay ListRow goal
//   3. panel preview   — AgentsPanelView row.goal
//
// The fix replaces truncation with REFINEMENT (clause head → sentence head →
// word-boundary prefix → last-resort hard word cut), cleanly terminated at
// every rung — no ellipsis marker at any rung.

import { PassThrough } from 'node:stream'

import { Box, renderSync } from '@hermes/ink'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { renderToScreen } from '../../packages/hermes-ink/src/ink/render-to-screen.js'
import { cellAt, type Screen } from '../../packages/hermes-ink/src/ink/screen.js'
import { applyAgentSnapshot } from '../app/agentRoster.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { AgentsOverlay } from '../components/agentsOverlay.js'
import { AgentsPanelView } from '../components/agentsPanel.js'
import type { GatewayClient } from '../gatewayClient.js'
import type { AgentRow } from '../lib/agentRows.js'
import { AGENT_TITLE_MAX, agentTrackerRowLayout, condenseAgentTitle, layoutAgentTrackerRow } from '../lib/agentTrackerRow.js'
import { refineDescription } from '../lib/text.js'
import { DEFAULT_THEME } from '../theme.js'

/** A trailing ellipsis marker: U+2026 or three-or-more dots, at end of text. */
const TRAILING_MARKER_RE = /(?:…|\.{3,})$/

const WIDTHS = [40, 80, 120, 200] as const

interface Shape {
  name: string
  /** Distinctive substring that survives refinement at every sweep budget —
   *  used to locate the rendered goal line. */
  identify: string
  goal: string
}

const SHAPES: readonly Shape[] = [
  {
    name: 'very long',
    identify: 'Revie',
    goal: 'Review the entire repository for dead code and remove every unused export while keeping the public surface intact and the test suite green'
  },
  {
    name: 'clause-heavy',
    identify: 'Impl',
    goal: 'Implement two fixes in the Hermes TUI agent-viewer as one focused build: (1) scroll surface-priority routing and (2) auto-collapse settled rows'
  },
  {
    name: 'boilerplate-prefixed',
    identify: 'refi',
    goal: 'Owner-approved build round: refine the agent descriptions so no rendered row ends with an ellipsis at any pane width'
  },
  {
    name: 'single long word',
    identify: 'Anti',
    goal: 'Antidisestablishmentarianism governance review of the entire hermes checkout'
  },
  { name: 'already short', identify: 'Fix', goal: 'Fix the bug' },
  {
    name: 'sentence-shaped',
    identify: 'Ship',
    goal: 'Ship the refinement ladder. Then sweep every pane width and prove the rendered rows stay clean.'
  }
]

/** Text of one rendered screen line (renderToScreen path). */
function lineText(screen: Screen, y: number, width: number): string {
  let out = ''

  for (let x = 0; x < width; x += 1) {
    out += cellAt(screen, x, y)?.char ?? ' '
  }

  return out
}

/** Every screen line carrying the goal must end WITHOUT an ellipsis marker. */
function expectScreenGoalLinesClean(screen: Screen, width: number, height: number, shape: Shape, label: string): void {
  let found = 0

  for (let y = 0; y < height; y += 1) {
    const line = lineText(screen, y, width)

    if (!line.includes(shape.identify)) {
      continue
    }
    found += 1
    expect(line.trimEnd(), `${label} [${shape.name}] line ${y}`).not.toMatch(TRAILING_MARKER_RE)
  }

  expect(found, `${label} [${shape.name}] row rendered`).toBeGreaterThan(0)
}

const panelRow = (shape: Shape, key: string): AgentRow => ({
  detail: '',
  elapsedSeconds: null,
  goal: shape.goal,
  id: key,
  key,
  name: key,
  resultReady: false,
  status: 'running'
})

describe('agent descriptions never end with an ellipsis (owner promise, 2026-12-28)', () => {
  afterEach(() => {
    applyAgentSnapshot(null)
    resetUiState()
  })

  describe('tracker title surface', () => {
    it('condenseAgentTitle never ends a title with an ellipsis marker', () => {
      for (const shape of SHAPES) {
        const title = condenseAgentTitle(shape.goal)

        expect(title, shape.name).not.toMatch(TRAILING_MARKER_RE)
        expect(title.length, shape.name).toBeLessThanOrEqual(AGENT_TITLE_MAX)
        // The refined title ends cleanly — no trailing whitespace fragment.
        expect(title.trim(), shape.name).toBe(title)
      }
    })

    it('the fixed title column never renders an ellipsis (widths 40-200)', () => {
      for (const cols of WIDTHS) {
        const layout = agentTrackerRowLayout(cols)

        for (const shape of SHAPES) {
          const parts = layoutAgentTrackerRow(
            {
              title: condenseAgentTitle(shape.goal),
              chip: '64f5',
              elapsed: '5m',
              tokens: '1.2k',
              pct: '—',
              dlv: '✓',
              verdict: null,
              stale: false
            },
            layout
          )

          expect(parts.title.trimEnd(), `${shape.name} @ ${cols} cols`).not.toMatch(TRAILING_MARKER_RE)
          // The uniform-column invariant holds: the refined title is padded to
          // the layout width, so every suffix still starts at the same column.
          expect(parts.title.length, `${shape.name} @ ${cols} cols`).toBe(layout.titleWidth)
        }
      }
    })
  })

  describe('panel row.goal surface', () => {
    for (const cols of WIDTHS) {
      it(`renders every goal shape without a trailing ellipsis at ${cols} cols`, () => {
        const rows = SHAPES.map((shape, i) => panelRow(shape, `agent-${i}`))
        const { screen, height } = renderToScreen(
          <AgentsPanelView cols={cols} done={0} hidden={0} rows={rows} running={rows.length} t={DEFAULT_THEME} />,
          cols
        )

        for (const shape of SHAPES) {
          expectScreenGoalLinesClean(screen, cols, height, shape, `panel @ ${cols} cols`)
        }
      })
    }
  })

  describe('overlay goal preview surface', () => {
    // The overlay reads its width from the stdout context (useStdout), so the
    // sweep renders through renderSync with the columns set per width.
    for (const cols of WIDTHS) {
      it(`renders every goal shape without a trailing ellipsis at ${cols} cols`, async () => {
        patchUiState({ sid: 'owner' })
        applyAgentSnapshot('owner', {
          subagents: SHAPES.map((shape, i) => ({ subagent_id: `c${i}`, goal: shape.goal, status: 'completed' })),
          delegations: []
        })

        // The overlay reads its width from process.stdout.columns (useStdout),
        // NOT from the renderSync stdout option — patch it for the sweep and
        // restore it after.
        const origColumns = process.stdout.columns
        process.stdout.columns = cols

        const stdout = Object.assign(new PassThrough(), { columns: cols, rows: 24, isTTY: false })
        const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
        let output = ''
        stdout.on('data', chunk => {
          output += stripAnsi(chunk.toString())
        })

        const view = renderSync(
          <Box height={24}>
            <AgentsOverlay gw={{ request: vi.fn(async () => ({})) } as unknown as GatewayClient} onClose={() => {}} t={DEFAULT_THEME} />
          </Box>,
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            stderr: new PassThrough() as unknown as NodeJS.WriteStream,
            patchConsole: false
          }
        )

        try {
          await vi.waitFor(() => {
            for (const shape of SHAPES) {
              expect(output, `${shape.name} @ ${cols} cols`).toContain(shape.identify)
            }
          })

          const lines = output.split('\n')

          for (const shape of SHAPES) {
            const goalLines = lines.filter(line => line.includes(shape.identify))

            expect(goalLines.length, `${shape.name} @ ${cols} cols rendered`).toBeGreaterThan(0)
            for (const line of goalLines) {
              expect(line.trimEnd(), `${shape.name} @ ${cols} cols`).not.toMatch(TRAILING_MARKER_RE)
            }
          }
        } finally {
          view.unmount()
          view.cleanup()
          process.stdout.columns = origColumns
        }
      })
    }
  })

  describe('refineDescription ladder (unit)', () => {
    it('passes a fitting description through — the clause contract still applies', () => {
      expect(refineDescription('Fix the bug', 52)).toBe('Fix the bug')
      // The title IS the first clause even when the whole would fit (tracker
      // contract, finding #3a): 'Refactor the tracker' = 20 = the floor.
      expect(refineDescription('Refactor the tracker (carefully) now', 48)).toBe('Refactor the tracker')
    })

    it('prefers the clause head when it fits (rung 2)', () => {
      const clause = SHAPES.find(s => s.name === 'clause-heavy')!
      expect(refineDescription(clause.goal, 80)).toBe('Implement two fixes in the Hermes TUI agent-viewer as one focused build')
    })

    it('applies the title floor: a short head that discarded content loses to the whole (rung 3)', () => {
      // Head 'Implement two fixes' (19 < 20 floor) discarded content → the
      // whole string gets the word-boundary cap instead.
      expect(refineDescription('Implement two fixes: (1) scroll routing and (2) auto-collapse', 48)).toBe(
        'Implement two fixes: (1) scroll routing and (2)'
      )
    })

    it('refines on a word boundary with the F4 peel — no marker (rung 4)', () => {
      const long = SHAPES.find(s => s.name === 'very long')!
      expect(refineDescription(long.goal, 48)).toBe('Review the entire repository for dead code')
    })

    it('hard-cuts a single over-long word at the FULL budget (rung 5, last resort)', () => {
      expect(refineDescription('x'.repeat(60), 48)).toBe('x'.repeat(48))
    })

    it('strips the dispatch boilerplate before refining (rung 1)', () => {
      const boiler = SHAPES.find(s => s.name === 'boilerplate-prefixed')!
      const refined = refineDescription(boiler.goal, 200)
      expect(refined.startsWith('refine')).toBe(true)
      expect(refined).not.toContain('Owner-approved')
    })

    it('strips a SOURCE-authored trailing ellipsis (the promise covers source text)', () => {
      expect(refineDescription('Fix the bug…', 52)).toBe('Fix the bug')
      expect(refineDescription('Fix the bug...', 52)).toBe('Fix the bug')
    })

    it('degenerates safely: empty input, non-positive budget, multi-line input', () => {
      expect(refineDescription('', 52)).toBe('')
      expect(refineDescription('   ', 52)).toBe('')
      expect(refineDescription('Fix the bug', 0)).toBe('')
      expect(refineDescription('Fix the bug', -5)).toBe('')
      expect(refineDescription('Fix\n  the   thing:\n  details here', 48)).toBe('Fix the thing: details here')
    })

    it('every shape × budget: fits the budget, non-empty, no trailing marker, prefix-preserving', () => {
      for (const max of [1, 8, 12, 19, 22, 32, 48, 64, 96, 172]) {
        for (const shape of SHAPES) {
          const refined = refineDescription(shape.goal, max)
          const label = `${shape.name} @ ${max}`

          expect(refined.length, label).toBeLessThanOrEqual(max)
          expect(refined, label).not.toBe('')
          expect(refined.trimEnd(), label).not.toMatch(TRAILING_MARKER_RE)
          // The refined form is a prefix of the normalized source (the
          // boilerplate shape strips its marker first — checked separately).
          if (shape.name !== 'boilerplate-prefixed') {
            expect(shape.goal.replace(/\s+/g, ' ').trim().startsWith(refined), label).toBe(true)
          }
        }
      }
    })
  })
})