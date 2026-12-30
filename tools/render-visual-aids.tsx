/* Visual-aid generator for hermes-tui-patch-pack (honest renders, not captures).
 *
 * Mounts the PACKED AgentTrackerPane through ui-tui's own @hermes/ink renderSync
 * (the same tooling the repo's tests use) with seeded sample delegation rows,
 * once under the gilded skin palette and once under the stock theme, and writes
 * raw ANSI + HTML scene pages to the output dir.
 *
 * Run from an APPLIED checkout:  cd ui-tui && pnpm exec tsx scripts/visual/render-pack-aids.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.COLORTERM = 'truecolor'

import '../../src/lib/forceTruecolor.js'

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { PassThrough } from 'stream'

import { Box, renderSync } from '@hermes/ink'
import React from 'react'

import { GatewayProvider } from '../../src/app/gatewayContext.js'
import { $agentTracker, resetAgentTracker, type AgentTrackerRow } from '../../src/app/agentTrackerStore.js'
import { patchUiState, resetUiState } from '../../src/app/uiStore.js'
import { AgentTrackerPane } from '../../src/components/AgentTrackerPane.js'
import { fromSkin, type Theme } from '../../src/theme.js'

const noop = () => {}
const pending = () => new Promise<never>(() => {})

const fakeGateway = { gw: { isCanonical: false, notify: noop, off: noop, on: noop, request: pending }, rpc: pending } as never

const MIN = 60_000
const row = (over: Partial<AgentTrackerRow> = {}): AgentTrackerRow => ({
  delegation_id: 'deleg_745664f5',
  state: 'running',
  delivery_state: 'pending',
  dispatched_at: (Date.now() - 5 * MIN) / 1000,
  completed_at: null,
  updated_at: Date.now() / 1000,
  origin_session: 'agent:main:local:dm:local-abc98765',
  goal: 'Build the thing',
  transcript_paths: [],
  log_mtime_ms: null,
  ...over
})

const sampleRows = (): AgentTrackerRow[] => [
  row({ delegation_id: 'deleg_run01', goal: 'Audit the gateway queue drain path', state: 'running', delivery_state: 'delivered' }),
  row({ delegation_id: 'deleg_run02', goal: 'Render the tracker pane rows', state: 'running', dispatched_at: (Date.now() - 12 * MIN) / 1000 }),
  row({ delegation_id: 'deleg_que1', goal: 'Summarize the compaction carry tests', state: 'queued', dispatched_at: Date.now() / 1000, updated_at: Date.now() / 1000 }),
  row({
    delegation_id: 'deleg_old1', goal: 'Old work — shipped', state: 'completed', delivery_state: 'delivered',
    dispatched_at: (Date.now() - 40 * MIN) / 1000, completed_at: (Date.now() - 32 * MIN) / 1000, updated_at: (Date.now() - 32 * MIN) / 1000
  }),
  row({
    delegation_id: 'deleg_old2', goal: 'Even older work — also shipped', state: 'completed', delivery_state: 'delivered',
    dispatched_at: (Date.now() - 95 * MIN) / 1000, completed_at: (Date.now() - 88 * MIN) / 1000, updated_at: (Date.now() - 88 * MIN) / 1000
  })
]

// gilded.yaml colors block (skin/gilded.yaml in the pack repo)
const GILDED: Record<string, string> = {
  background: '#141414', ui_accent: '#d89b04', banner_accent: '#d89b04', ui_tool: '#daa520',
  ui_primary: '#e8c45c', banner_title: '#e8c45c', banner_text: '#f2e9d8', ui_text: '#f2e9d8',
  ui_label: '#c8961e', banner_dim: '#8f8462', banner_border: '#383838', ui_border: '#383838',
  input_rule: '#b9772f', response_border: '#c8961e', ui_ok: '#4caf50', ui_warn: '#e8c45c',
  ui_error: '#e05252', prompt: '#f2e9d8', status_bar_bg: '#111111', status_bar_text: '#c0c0c0',
  status_bar_strong: '#e8c45c', status_bar_dim: '#8a7a4a', status_bar_good: '#8fbc8f',
  status_bar_warn: '#e8c45c', status_bar_bad: '#e0783c', status_bar_critical: '#e05252',
  session_label: '#c8961e', session_border: '#808080'
}

function renderAnsi(node: React.ReactElement, columns: number): Promise<string> {
  const stdout = new PassThrough()
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, pause: noop, ref: noop, resume: noop, setEncoding: noop, setRawMode: noop, unref: noop
  })
  const stderr = new PassThrough()
  let output = ''
  ;(process.stdout as unknown as { columns: number }).columns = columns
  Object.assign(stdout, { columns, isTTY: false, rows: 30 })
  Object.assign(stderr, { isTTY: false })
  stdout.on('data', chunk => { output += chunk.toString() })
  const instance = renderSync(
    <GatewayProvider value={fakeGateway}>
      <Box flexDirection="column" width={columns}>{node}</Box>
    </GatewayProvider>,
    {
      exitOnCtrlC: false, patchConsole: false,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    }
  )
  // Same wait as the repo's pane tests: passive effects + the re-render they
  // trigger need a few macrotask turns before the frame with rows lands.
  return (async () => {
    for (let i = 0; i < 12; i++) await new Promise(resolve => setTimeout(resolve, 5))
    const captured = output
    output = ''
    instance.unmount()
    instance.cleanup()
    return captured
  })()
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function ansiToHtml(raw: string, defaultFg: string, defaultBg: string): string {
  let fg = defaultFg
  let bg = defaultBg
  let bold = false
  let dim = false
  let inverse = false
  let html = ''
  const openSpan = () => {
    const f = inverse ? bg : fg
    const b = inverse ? fg : bg
    const styles = [`color:${f}`]
    if (b !== defaultBg || inverse) styles.push(`background-color:${b}`)
    if (bold) styles.push('font-weight:bold')
    if (dim) styles.push('opacity:0.55')
    if (inverse) styles.push('font-style:italic')
    return `<span style="${styles.join(';')}">`
  }
  const parts = raw.split(/(\x1b\[[0-9;]*m)/)
  html += openSpan()
  for (const part of parts) {
    const m = /^\x1b\[([0-9;]*)m$/.exec(part)
    if (!m) {
      // Strip OSC queries, CSI sequences (properly scoped — NOT greedy across text),
      // and two-byte escapes. A naive /\x1b\[[^m]*[A-Za-z]/ swallows real text up to
      // the first literal 'm' — do not regress that.
      html += escapeHtml(part
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, '')
        .replace(/\x1b[@-Z\\-_]/g, ''))
      continue
    }
    const codes = (m[1] || '0').split(';').map(Number)
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!
      if (c === 0) { fg = defaultFg; bg = defaultBg; bold = dim = inverse = false }
      else if (c === 1) bold = true
      else if (c === 2) dim = true
      else if (c === 7) inverse = true
      else if (c === 22) { bold = false; dim = false }
      else if (c === 27) inverse = false
      else if (c === 39) fg = defaultFg
      else if (c === 49) bg = defaultBg
      else if (c === 38 && codes[i + 1] === 2) { fg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`; i += 4 }
      else if (c === 48 && codes[i + 1] === 2) { bg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`; i += 4 }
    }
    html += `</span>${openSpan()}`
  }
  return html + '</span>'
}

const COLS = 100
const outDir = process.argv[2] || join(process.env.TEMP || '.', 'pack-aids')
mkdirSync(outDir, { recursive: true })

const scenes: Array<{ name: string; bg: string; theme: Theme; file: string }> = [
  { name: 'gilded skin', bg: GILDED.background!, theme: fromSkin(GILDED, {}), file: 'pane-gilded' },
  { name: 'stock theme', bg: '#101014', theme: fromSkin({}, {}), file: 'pane-stock' }
]

async function main() {
  let page = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#666;font:13px/1.35 Menlo,monospace"><div style="padding:12px">`
  for (const sc of scenes) {
    resetAgentTracker()
    resetUiState()
    patchUiState({ sid: 'aids0001', theme: sc.theme, statusBar: 'bottom' } as never)
    $agentTracker.set({ rows: sampleRows(), fetchedAt: Date.now() } as never)
    const raw = await renderAnsi(<AgentTrackerPane at="bottom" cols={COLS} nativeMode={false} />, COLS)
    writeFileSync(join(outDir, `${sc.file}.ansi`), raw)
    const fg = sc.theme.color.text
    page += `<div style="background:${sc.bg};color:${fg};padding:14px;border-radius:6px;margin-bottom:12px">`
    page += `<div style="font:bold 12px sans-serif;opacity:.6;margin-bottom:8px;color:${fg}">AgentTrackerPane — ${sc.name} (rendered via @hermes/ink renderSync; sample data)</div>`
    page += `<pre style="margin:0;white-space:pre">${ansiToHtml(raw, fg, sc.bg)}</pre>`
    page += `</div>`
    console.log(`wrote ${sc.file}.ansi (${raw.length} bytes)`)
  }
  page += '</div></body>'
  const outFile = join(outDir, 'pack-aids.html')
  writeFileSync(outFile, page)
  console.log(`wrote ${outFile}`)
  process.exit(0)
}
main()