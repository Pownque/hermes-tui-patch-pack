// LOCAL PATCH (agent-transcript-pretty-render, 2026-12-26): projects a child
// agent's live transcript — the exact bytes `subagent.tail` serves — into the
// main session's rendering vocabulary, so the /agents Live transcript view
// reads like the main terminal instead of a raw log wall (owner ask, GO
// 'yep pls do' ~21:36 ET).
//
// Grounding (read BEFORE designing, per the gates skill):
// - wire: tui_gateway/methods_subagents.py `subagent.tail` serves the last
//   16 KiB of the child's live log (utf-8, errors=ignore) plus
//   {available, truncated}; a window can therefore OPEN mid-line;
// - writer: agent/subagents/live_log.py — `HH:MM:SS {role:<9}| text` lines
//   (roles: user/start/tool/result/think/assistant/final), the 6-line file
//   head, `…(+N chars)` truncation markers, credential-redacted payloads.
//   The Windows writer emits CRLF, so every line is split on /\r?\n/;
// - real logs: deleg_989edd95 (tracker round, 256 calls) + deleg_48eb8446
//   (roadmap round, 146 calls). Byte-exact fixtures — generated, never
//   hand-typed — live in src/__tests__/childTranscriptFixtures.ts.
//
// The projection speaks the MAIN session's own vocabulary: tool trails via
// lib/text.ts formatToolCall/toolTrailLine (`Terminal("preview") (0.7s) ✓`),
// dim ◈ machinery lines (the domain/messages.ts precedent), completion
// markers humanized through fmtDuration. NEVER fabricates: unparseable lines
// fall back to dim verbatim raw text; an in-flight tool call (no result
// inside the window) renders WITHOUT a ✓/✗ mark rather than inventing an
// outcome. Specs: the-internal-agent-transcript-pretty-render-2026-12-26.md.

import { compactPreview, formatToolCall, toolTrailLine } from '../lib/text.js'

import { fmtDuration } from './messages.js'

export type ChildRowKind = 'assistant' | 'event' | 'raw' | 'thinking' | 'tool' | 'user'

export interface ChildTranscriptRow {
  kind: ChildRowKind
  /** The display line. Glyphs the renderer adds (◈, ❯, colors) are NOT here. */
  text: string
  /** A tool row whose result came back ERROR — the renderer paints it red. */
  error?: boolean
}

interface ChildEvent {
  role: string
  text: string
}

interface ChildEntry {
  /** The verbatim source line — raw fallbacks carry it unchanged. */
  line: string
  event?: ChildEvent
}

// The writer's line format (live_log.py event()): `HH:MM:SS {role:<9}| text`.
// `assistant` is already 9 chars, so that role has NO space before the pipe.
const EVENT_RE = /^(\d{2}:\d{2}:\d{2}) ([a-z]+)\s*\| (.*)$/
const TOOL_RE = /^-> (\S+?)\((.*)\)$/
const RESULT_RE = /^(\S+) (ok|ERROR)((?: \d+(?:\.\d+)?s)?): (.*)$/
const FINAL_SUMMARY_RE = /^status=(\S+) duration=([\d.]+)s(?: summary: (.*))?$/
const FINAL_END_RE = /^end status=(\S+)(?: exit_reason=(\S+))?(?: \(iteration budget exhausted\))?(?: error: (.*))?$/
const HEADER_DELEGATION_RE = /^delegation: (\S+)\s+task: (\d+)$/
const HEADER_STARTED_RE = /^started: (.+)$/
// Best-effort ERROR note: the first known string-valued key in the payload.
const ERROR_NOTE_KEY_RE = /"(?:error|output|content|message|result|detail|summary|text)":\s*"((?:[^"\\]|\\.)*)"/
const KICKOFF_PREFIX = 'kickoff: '
const CONTEXT_SEP = ' | context: '
const START_PREVIEW_MAX = 160
const BUDGET_NOTE = '(iteration budget exhausted)'

// The payload's JSON escapes back to display text. Best-effort by design:
// the note is capped at 72 chars downstream and may cut mid-word.
const unescapeNoteValue = (value: string): string =>
  value.replace(/\\(\\\\|n|t|")/g, (_match, esc: string) => {
    if (esc === '\\') {
      return '\\'
    }

    return esc === '"' ? '"' : ' '
  })

const extractErrorNote = (payload: string): string | undefined => {
  const match = ERROR_NOTE_KEY_RE.exec(payload)

  if (!match) {
    return undefined
  }

  const note = unescapeNoteValue(match[1]!).trim()

  return note || undefined
}

export const projectChildTranscript = (raw: string): ChildTranscriptRow[] => {
  const out: ChildTranscriptRow[] = []

  if (!raw.trim()) {
    return out
  }

  const entries: ChildEntry[] = []
  let delegation = ''
  let task = ''
  let started = ''

  for (const rawLine of raw.split(/\r?\n/)) {
    // A trailing \r with no \n after it: the writer always ends lines with \n,
    // but a window cut or a partial write can leave one — and the event regex
    // (`.` stops at \r, `$` demands end-of-string) would reject the whole line.
    // Strip it so the payload text still projects (or falls back raw cleanly).
    const line = rawLine.replace(/\r$/, '')

    if (!line.trim()) {
      continue
    }

    const header = HEADER_DELEGATION_RE.exec(line)

    if (header) {
      delegation = header[1]!
      task = header[2]!
      continue
    }

    const startedHeader = HEADER_STARTED_RE.exec(line)

    if (startedHeader) {
      started = startedHeader[1]!.trim()
      continue
    }

    // File-head chrome: the banner, the goal restatement (the kickoff event
    // carries it) and the tail-me note hold nothing the projection needs.
    if (line.startsWith('===') || line.startsWith('goal:') || line.startsWith('(append-only')) {
      continue
    }

    const event = EVENT_RE.exec(line)

    entries.push(event ? { event: { role: event[2]!, text: event[3]! }, line } : { line })
  }

  const card = [
    delegation ? `${delegation}${task ? ` · task ${task}` : ''}` : '',
    started ? `started ${started}` : ''
  ]
    .filter(Boolean)
    .join(' · ')

  if (card) {
    out.push({ kind: 'event', text: card })
  }

  // An unpaired tool call is still running (or was cut off with the window) —
  // it renders WITHOUT a ✓/✗ mark rather than inventing an outcome.
  let pendingTool: { name: string; args: string } | null = null
  // Emitted unmarked rows, newest last — a later same-name result repairs one
  // in place (parallel bursts and prose between call and result both flush
  // the call early).
  const unmarked: { name: string; row: ChildTranscriptRow }[] = []

  const flushPendingTool = () => {
    if (pendingTool) {
      const row: ChildTranscriptRow = {
        kind: 'tool',
        text: formatToolCall(pendingTool.name, pendingTool.args)
      }

      out.push(row)
      unmarked.push({ name: pendingTool.name, row })
      pendingTool = null
    }
  }

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const event = entry.event

    if (!event) {
      flushPendingTool()
      out.push({ kind: 'raw', text: entry.line })
      continue
    }

    const { role, text } = event

    if (role === 'result') {
      const parsed = RESULT_RE.exec(text)

      if (!parsed) {
        flushPendingTool()
        out.push({ kind: 'raw', text: entry.line })
        continue
      }

      const [, name, status, durationText, payload] = parsed
      const isError = status === 'ERROR'
      const seconds = durationText ? Number.parseFloat(durationText.trim()) : Number.NaN
      const duration = Number.isFinite(seconds) ? seconds : undefined
      const note = isError ? extractErrorNote(payload) : undefined
      const pending = pendingTool

      if (pending?.name === name) {
        // Sequential children pair tool→result 1:1 — the common case.
        pendingTool = null
        const row: ChildTranscriptRow = {
          kind: 'tool',
          text: toolTrailLine(formatToolCall(pending.name, pending.args), isError, note, duration)
        }

        if (isError) {
          row.error = true
        }

        out.push(row)
        continue
      }

      if (pending) {
        // A different call opened last — show it unmarked, then handle this
        // result below (repair or standalone).
        flushPendingTool()
      }

      // No live pending with this name: parallel bursts and prose between
      // call and result both flush the call early. Repair the most recent
      // unmarked row with the same name in place — never invent a mark for
      // a call whose result never arrives in the window.
      let repaired = false

      for (let j = unmarked.length - 1; j >= 0; j -= 1) {
        const candidate = unmarked[j]!

        if (candidate.name !== name) {
          continue
        }

        candidate.row.text = toolTrailLine(candidate.row.text, isError, note, duration)

        if (isError) {
          candidate.row.error = true
        }

        unmarked.splice(j, 1)
        repaired = true
        break
      }

      if (!repaired) {
        const row: ChildTranscriptRow = {
          kind: 'tool',
          text: toolTrailLine(formatToolCall(name, ''), isError, note, duration)
        }

        if (isError) {
          row.error = true
        }

        out.push(row)
      }

      continue
    }

    if (role === 'tool') {
      flushPendingTool()
      const parsed = TOOL_RE.exec(text)

      if (!parsed) {
        out.push({ kind: 'raw', text: entry.line })
        continue
      }

      pendingTool = { args: parsed[2]!, name: parsed[1]! }
      continue
    }

    if (role === 'user') {
      flushPendingTool()
      const body = text.startsWith(KICKOFF_PREFIX) ? text.slice(KICKOFF_PREFIX.length) : text
      const sep = body.indexOf(CONTEXT_SEP)

      if (sep >= 0) {
        out.push({ kind: 'user', text: body.slice(0, sep) })
        out.push({ kind: 'event', text: `context: ${body.slice(sep + CONTEXT_SEP.length)}` })
      } else {
        out.push({ kind: 'user', text: body })
      }

      continue
    }

    if (role === 'start') {
      flushPendingTool()
      out.push({ kind: 'event', text: `start · ${compactPreview(text, START_PREVIEW_MAX)}` })
      continue
    }

    if (role === 'think') {
      // The writer echoes some reasoning verbatim as the assistant line right
      // beside it; an identical adjacent twin adds nothing — the prose row
      // carries it. A think with no identical twin stays (dim reasoning).
      const twin = (e?: ChildEvent) => e?.role === 'assistant' && e.text === text

      if (twin(entries[i + 1]?.event) || twin(entries[i - 1]?.event)) {
        continue
      }

      flushPendingTool()
      out.push({ kind: 'thinking', text })
      continue
    }

    if (role === 'assistant') {
      flushPendingTool()
      out.push({ kind: 'assistant', text })
      continue
    }

    if (role === 'final') {
      flushPendingTool()
      const summary = FINAL_SUMMARY_RE.exec(text)

      if (summary) {
        const seconds = Number.parseFloat(summary[2]!)
        const took = Number.isFinite(seconds) ? fmtDuration(seconds * 1000) : ''

        out.push({ kind: 'event', text: `child ${summary[1]}${took ? ` in ${took}` : ''}` })

        const summaryText = summary[3]?.trim()

        if (summaryText) {
          out.push({ kind: 'assistant', text: summaryText })
        }

        continue
      }

      const end = FINAL_END_RE.exec(text)

      if (end) {
        const parts = ['end', `status ${end[1]}`]

        if (end[2]) {
          parts.push(`exit ${end[2]}`)
        }

        if (text.includes(BUDGET_NOTE)) {
          parts.push('iteration budget exhausted')
        }

        if (end[3]?.trim()) {
          parts.push(compactPreview(end[3]!, 120))
        }

        out.push({ kind: 'event', text: parts.join(' · ') })
        continue
      }

      // Neither known marker shape: keep the marker's own text, verbatim.
      out.push({ kind: 'event', text })
      continue
    }

    // Unknown role: honest verbatim fallback.
    flushPendingTool()
    out.push({ kind: 'raw', text: entry.line })
  }

  flushPendingTool()

  return out
}