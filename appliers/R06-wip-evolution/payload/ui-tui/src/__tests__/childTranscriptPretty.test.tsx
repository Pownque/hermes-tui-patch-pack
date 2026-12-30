// LOCAL PATCH (agent-transcript-pretty-render, 2026-12-26): RED-first pins for
// the owner's ask — the /agents Live transcript view (AgentLiveTail) must render
// child-agent events MAIN-TERMINAL-STYLE instead of one raw text wall, with the
// pretty projection as the DEFAULT and the verbatim log kept one keypress away.
//
// Grounding (read before designing, per the task):
// - the wire: tui_gateway/methods_subagents.py `subagent.tail` serves the last
//   16 KiB of the child's live log, decoded utf-8 errors=ignore, plus
//   {available, truncated};
// - the writer: agent/subagents/live_log.py — `HH:MM:SS {role:<9}| text` lines
//   (roles: user/start/tool/result/think/assistant/final), the 6-line file head,
//   per-line truncation markers `…(+N chars)`, credential redaction;
// - the real logs: deleg_989edd95 (tracker round, 256 calls) + deleg_48eb8446
//   (roadmap round, 146 calls) — every fixture in childTranscriptFixtures.ts is
//   a VERBATIM line from those rounds (generated, not hand-typed), including the
//   CRLF endings, the `assistant|` no-space padding case, escaped pipes and the
//   mid-line fragment a truncated 16 KiB window opens with.
//
// The projection vocabulary is the main session's own: tool trails via
// lib/text.ts formatToolCall/toolTrailLine (`Terminal("preview") (0.7s) ✓`),
// dim ◈ machinery lines (domain/messages.ts precedent), user rows in the label
// color with the brand prompt glyph (domain/roles.ts). NEVER fabricates:
// unparseable lines fall back to dim verbatim raw text; an in-flight tool call
// (no result inside the window) renders WITHOUT a ✓/✗ mark.
//
// Specs: the-internal-agent-transcript-pretty-render-2026-12-26.md.

import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { AgentLiveTail } from '../components/agentControls.js'
import { projectChildTranscript } from '../domain/childTranscript.js'
import type { GatewayClient } from '../gatewayClient.js'
import { messages } from '../i18n/runtime.js'
import { DEFAULT_THEME } from '../theme.js'

import {
  ERROR_PAIR,
  FINAL_WINDOW,
  LOG_HEAD,
  TAIL_16K,
  TAIL_FRAGMENT,
  THINK_NON_TWIN,
  TWIN_BLOCK
} from './childTranscriptFixtures.js'

const EVENT_LINE_RE = /^\d{2}:\d{2}:\d{2} [a-z]+\s*\|/

describe('projectChildTranscript — real-log grounding', () => {
  it('projects the file-head block: one dim card, chrome skipped, no raw fallbacks', () => {
    const rows = projectChildTranscript(LOG_HEAD)

    expect(rows).toHaveLength(6)
    expect(rows[0]).toEqual({ kind: 'event', text: 'deleg_989edd95 · task 0 · started 2026-12-26 21:06:20' })
    // The banner, the goal restatement and the tail-me note carry nothing the
    // projection needs — none of them may leak in as raw text.
    expect(rows.some(r => r.kind === 'raw')).toBe(false)
    expect(rows.some(r => r.text.includes('append-only'))).toBe(false)
    expect(rows.some(r => r.text.startsWith('==='))).toBe(false)
  })

  it('splits the kickoff into a user row and a dim context row', () => {
    const rows = projectChildTranscript(LOG_HEAD)

    expect(rows[1]!.kind).toBe('user')
    expect(rows[1]!.text.startsWith('Polish the Hermes TUI AgentTrackerPane')).toBe(true)
    expect(rows[1]!.text).not.toContain('kickoff:')
    expect(rows[1]!.text).not.toContain('context:')
    expect(rows[2]!.kind).toBe('event')
    expect(rows[2]!.text.startsWith('context: REPO: hermes-checkout')).toBe(true)
  })

  it('renders the start marker as a dim labeled event row', () => {
    const rows = projectChildTranscript(LOG_HEAD)

    expect(rows[3]!.kind).toBe('event')
    expect(rows[3]!.text.startsWith('start · Polish the Hermes TUI AgentTrackerPane')).toBe(true)
  })

  it('pairs each tool call with its result into one main-terminal trail row', () => {
    const rows = projectChildTranscript(LOG_HEAD)

    // The main session's own trail vocabulary: Label("preview") (dur) ✓.
    expect(rows[4]).toEqual({ kind: 'tool', text: 'Skill View("hermes-build-gates") (0.0s) ✓' })
    expect(rows[5]).toEqual({
      kind: 'tool',
      text: 'Terminal("git status --short + 1 command") (0.7s) ✓'
    })
  })

  it('drops a think line whose adjacent assistant twin is byte-identical', () => {
    const rows = projectChildTranscript(TWIN_BLOCK)

    // The writer echoes some reasoning verbatim as the assistant line beside
    // it; the identical twin adds nothing — the prose row carries it.
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ kind: 'assistant', text: 'Now the layout lib and the store:' })
  })

  it('keeps a think line that has no identical twin', () => {
    const rows = projectChildTranscript(THINK_NON_TWIN)

    expect(rows).toHaveLength(2)
    expect(rows[0]!.kind).toBe('thinking')
    expect(rows[0]!.text.startsWith("Tree is dirty with the owner's in-flight edits")).toBe(true)
    expect(rows[1]!.kind).toBe('assistant')
  })

  it('marks an ERROR result with ✗, the duration, and a best-effort payload note', () => {
    const rows = projectChildTranscript(ERROR_PAIR)

    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.kind).toBe('tool')
    expect(row.error).toBe(true)
    expect(row.text).toContain('Terminal("grep -n')
    expect(row.text).toContain('(0.3s)')
    expect(row.text).toContain(' :: ')
    // The note is the best-effort extraction of the payload's own error text
    // (toolTrailLine caps notes at 72 chars — pin within that band).
    expect(row.text).toContain('2688:export interface SubagentListResult')
    expect(row.text).toContain('sed: -e expression')
    expect(row.text).not.toContain('✓')
    expect(row.text).toMatch(/✗$/)
  })

  it('humanizes the completion marker and carries the summary as prose', () => {
    const rows = projectChildTranscript(FINAL_WINDOW)

    expect(rows[1]).toEqual({ kind: 'event', text: 'child completed in 56m 16s' })
    expect(rows[2]!.kind).toBe('assistant')
    expect(rows[2]!.text.startsWith('Report written. Final state check')).toBe(true)
  })

  it('renders the end marker with its exit reason', () => {
    const rows = projectChildTranscript(FINAL_WINDOW)

    expect(rows[3]).toEqual({ kind: 'event', text: 'end · status completed · exit completed' })
  })

  it('projects the roadmap closing window to four rows in order', () => {
    const rows = projectChildTranscript(FINAL_WINDOW)

    expect(rows.map(r => r.kind)).toEqual(['assistant', 'event', 'assistant', 'event'])
    expect(rows[0]!.text.startsWith('Report written. Final state check')).toBe(true)
  })

  it('a truncated window opens with the mid-line fragment as dim raw text', () => {
    const rows = projectChildTranscript(TAIL_FRAGMENT)

    // The fragment is what a 16 KiB window looks like when it starts mid-line:
    // unparseable → verbatim raw fallback, never dropped, never guessed.
    expect(rows[0]!.kind).toBe('raw')
    expect(rows[0]!.text.length).toBeGreaterThan(0)
    expect(EVENT_LINE_RE.test(rows[0]!.text)).toBe(false)
    // The rest of the window is real events, and the window ends on the end marker.
    expect(rows[rows.length - 1]).toEqual({ kind: 'event', text: 'end · status completed · exit completed' })
    expect(rows.some(r => r.kind === 'thinking')).toBe(true)
    expect(rows.some(r => r.kind === 'assistant')).toBe(true)
  })

  it('the tracker-round tail window projects cleanly: one raw fragment, no leaked event lines', () => {
    const rows = projectChildTranscript(TAIL_16K)

    expect(rows.length).toBeGreaterThan(30)
    // Exactly one raw row: the leading mid-line fragment. Every complete event
    // line in the window must project — none may leak through as raw text.
    expect(rows.filter(r => r.kind === 'raw')).toHaveLength(1)
    expect(rows[0]!.kind).toBe('raw')
    expect(rows.some(r => EVENT_LINE_RE.test(r.text))).toBe(false)
    // Real tool trails with outcome marks, and the window ends on the end marker.
    expect(rows.some(r => r.kind === 'tool' && (r.text.includes('✓') || r.text.includes('✗')))).toBe(true)
    expect(rows[rows.length - 1]).toEqual({ kind: 'event', text: 'end · status completed · exit completed' })
  })

  it('an in-flight tool call at the window end renders WITHOUT a result mark', () => {
    const rows = projectChildTranscript('21:06:21 tool     | -> terminal(git status --short + 1 command)')

    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ kind: 'tool', text: 'Terminal("git status --short + 1 command")' })
    expect(rows[0]!.text).not.toContain('✓')
    expect(rows[0]!.text).not.toContain('✗')
  })

  it('a result whose tool line scrolled out of the window stands alone', () => {
    const rows = projectChildTranscript('21:06:21 result   | terminal ok 0.7s: {"output": "x"}')

    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ kind: 'tool', text: 'Terminal (0.7s) ✓' })
  })

  it('repairs parallel-burst pairing: results attach back onto the unmarked calls they belong to', () => {
    // Children issue parallel tool bursts; the second call flushes the first
    // (unmarked), and the results arrive after. Each result must patch the
    // unmarked row it belongs to — in place — instead of leaving a stray.
    const rows = projectChildTranscript(
      [
        '21:41:18 tool     | -> read_file(a.json)',
        '21:41:18 tool     | -> read_file(b.json)',
        '21:41:18 result   | read_file ok 0.3s: {"content": "b"}',
        '21:41:18 result   | read_file ok 0.4s: {"content": "a"}'
      ].join('\n')
    )

    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({ kind: 'tool', text: 'Read File("a.json") (0.4s) ✓' })
    expect(rows[1]).toEqual({ kind: 'tool', text: 'Read File("b.json") (0.3s) ✓' })
  })

  it('a result that arrives after intervening prose still marks its call in place', () => {
    // The writer logs think/assistant lines between a call and its result;
    // the call must not strand unmarked when the result shows up.
    const rows = projectChildTranscript(
      [
        '21:41:18 tool     | -> terminal(git status)',
        '21:41:18 think    | checking the tree',
        '21:41:19 result   | terminal ok 0.7s: {"output": "clean"}'
      ].join('\n')
    )

    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({ kind: 'tool', text: 'Terminal("git status") (0.7s) ✓' })
    expect(rows[1]!.kind).toBe('thinking')
  })

  it('an unknown role falls back to verbatim dim raw text', () => {
    const rows = projectChildTranscript('21:06:21 weird    | something odd')

    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ kind: 'raw', text: '21:06:21 weird    | something odd' })
  })

  it('a malformed result payload falls back to verbatim dim raw text', () => {
    const rows = projectChildTranscript('21:06:21 result   | this is not a result shape')

    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('raw')
    expect(rows[0]!.text).toBe('21:06:21 result   | this is not a result shape')
  })

  it('a malformed tool payload falls back to verbatim dim raw text', () => {
    const rows = projectChildTranscript('21:06:21 tool     | -> missing parens')

    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('raw')
    expect(rows[0]!.text).toBe('21:06:21 tool     | -> missing parens')
  })

  it('an unstructured final line stays verbatim inside the event row', () => {
    const rows = projectChildTranscript('22:00:00 final    | status=failed')

    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ kind: 'event', text: 'status=failed' })
  })

  it('the end marker carries exit reason, budget note, and error text', () => {
    const failed = projectChildTranscript('22:00:00 final    | end status=failed exit_reason=error error: something broke')

    expect(failed).toHaveLength(1)
    expect(failed[0]).toEqual({ kind: 'event', text: 'end · status failed · exit error · something broke' })

    const budget = projectChildTranscript(
      '22:00:00 final    | end status=max_iterations exit_reason=max_iterations (iteration budget exhausted)'
    )

    expect(budget[0]).toEqual({
      kind: 'event',
      text: 'end · status max_iterations · exit max_iterations · iteration budget exhausted'
    })
  })

  it('a kickoff without context projects to a single user row', () => {
    const rows = projectChildTranscript('22:00:00 user     | kickoff: Just a goal')

    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ kind: 'user', text: 'Just a goal' })
  })

  it('empty input projects to no rows', () => {
    expect(projectChildTranscript('')).toEqual([])
    expect(projectChildTranscript('   \n  \n')).toEqual([])
  })
})

describe('AgentLiveTail — pretty by default, raw on r', () => {
  const mountTail = (
    text: string,
    { available = true, truncated = false }: { available?: boolean; truncated?: boolean } = {}
  ) => {
    const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 24, isTTY: false })
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
    const stderr = new PassThrough()
    let output = ''
    stdout.on('data', chunk => {
      output += chunk.toString()
    })
    const request = vi.fn(async () => ({ available, text, truncated }))
    const view = renderSync(
      React.createElement(AgentLiveTail, {
        gw: { request } as unknown as GatewayClient,
        id: 'sa-test-01',
        sid: 'test-sid',
        t: DEFAULT_THEME
      }),
      {
        patchConsole: false,
        stderr: stderr as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream
      }
    )

    return {
      reset: () => {
        output = ''
      },
      stdin,
      text: () => stripAnsi(output),
      view
    }
  }

  it('renders the pretty projection by default — trail rows present, no raw event lines', async () => {
    const tail = mountTail(LOG_HEAD)

    try {
      await vi.waitFor(() => expect(tail.text()).toContain('Live transcript'), { timeout: 2000 })
      await vi.waitFor(() => expect(tail.text()).toContain('Skill View("hermes-build-gates") (0.0s) ✓'), { timeout: 2000 })
      expect(tail.text()).toContain('◈ deleg_989edd95 · task 0 · started 2026-12-26 21:06:20')
      // The raw event-line form must NOT appear in the pretty default.
      expect(tail.text()).not.toContain('tool     | ->')
      expect(tail.text()).not.toContain('kickoff:')
    } finally {
      tail.view.unmount()
      tail.view.cleanup()
    }
  })

  it('the title carries the discoverable toggle hint', async () => {
    const tail = mountTail(LOG_HEAD)

    try {
      await vi.waitFor(() => expect(tail.text()).toContain('r raw view'), { timeout: 2000 })
    } finally {
      tail.view.unmount()
      tail.view.cleanup()
    }
  })

  it('pressing r flips to the verbatim raw log and back', async () => {
    const tail = mountTail(LOG_HEAD)

    try {
      await vi.waitFor(() => expect(tail.text()).toContain('Skill View("hermes-build-gates") (0.0s) ✓'), { timeout: 2000 })

      tail.reset()
      tail.stdin.write('r')
      await vi.waitFor(() => expect(tail.text()).toContain('21:06:21 tool     | -> skill_view(hermes-build-gates)'), {
        timeout: 2000
      })
      expect(tail.text()).toContain('r pretty view')

      tail.reset()
      tail.stdin.write('r')
      await vi.waitFor(() => expect(tail.text()).toContain('Skill View("hermes-build-gates") (0.0s) ✓'), { timeout: 2000 })
      expect(tail.text()).not.toContain('tool     | ->')
    } finally {
      tail.view.unmount()
      tail.view.cleanup()
    }
  })

  it('shows the honest unavailable message when the gateway has no transcript', async () => {
    const tail = mountTail('', { available: false })

    try {
      await vi.waitFor(
        () => expect(tail.text()).toContain(messages().hubs.agentControls.transcriptUnavailable),
        { timeout: 2000 }
      )
    } finally {
      tail.view.unmount()
      tail.view.cleanup()
    }
  })

  it('marks a truncated tail in both views', async () => {
    const tail = mountTail(TAIL_16K, { truncated: true })

    try {
      await vi.waitFor(() => expect(tail.text()).toContain('[last 16 KiB]'), { timeout: 2000 })

      tail.reset()
      tail.stdin.write('r')
      await vi.waitFor(() => expect(tail.text()).toContain('[last 16 KiB]'), { timeout: 2000 })
      expect(tail.text()).toContain('22:13:44 final')
    } finally {
      tail.view.unmount()
      tail.view.cleanup()
    }
  })
})