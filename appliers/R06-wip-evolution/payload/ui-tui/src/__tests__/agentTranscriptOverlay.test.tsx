// P1 (view-transcript-jump, owner 2026-12-27 02:49:55 — "view transcript in
// agent viewer still doesnt show the human readable agent log. it just goes
// to the /agents page." — + option-B pick 02:52:45: "I want to click the
// button in my viewer and then for it to jump directly to the transcript."):
// pins for the DEDICATED transcript overlay the tracker row menu's 'view'
// opens. Harness pattern: the agentTrackerPolish ask #5 deep-link tests
// (BUNDLE-side renderSync + fake gateway + PassThrough streams — the pane
// suite's rule: "the source-side render wires clicks but not the key
// channel", so the Esc test rides the bundle render) ; the lone-ESC
// watchdog wait is the agentTrackerPane flushKeys pattern.

import { PassThrough } from 'stream'

import { renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { AgentTranscriptOverlay } from '../components/agentTranscriptOverlay.js'
import type { GatewayClient } from '../gatewayClient.js'
import { DEFAULT_THEME } from '../theme.js'

const KEY_ESC = '\x1b'

const flushEffects = async () => {
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const flushKeys = async () => {
  // A lone ESC resolves only when the tokenizer's watchdog flushes it — wait
  // the watchdog out (the agentTrackerPane flushKeys pattern), then settle.
  await new Promise(resolve => setTimeout(resolve, 200))
  await flushEffects()
}

const mountOverlay = (
  request: (method: string, params?: unknown) => Promise<unknown>,
  onClose = () => {},
  unavailable = false
) => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 24 })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  let output = ''
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const view = renderSync(
    React.createElement(AgentTranscriptOverlay, {
      goal: 'Jump straight here',
      gw: { request } as unknown as GatewayClient,
      onClose,
      sid: 'ov-sid',
      subagentId: 'sa-ov-01',
      t: DEFAULT_THEME,
      unavailable
    }),
    {
      patchConsole: false,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    }
  )

  return {
    getOutput: () => stripAnsi(output),
    instance: view as unknown as { unmount: () => void; cleanup: () => void },
    stdin
  }
}

describe('P1 view-transcript-jump: the dedicated transcript overlay', () => {
  it('renders the child live transcript DIRECTLY — no /agents detour', async () => {
    const requests: Array<{ method: string; params: unknown }> = []
    const { getOutput, instance } = mountOverlay(async (method: string, params?: unknown) => {
      requests.push({ method, params })
      if (method === 'subagent.tail') {
        return { available: true, text: '12:00:00 assistant| hello from the child', truncated: false }
      }
      return null
    })

    try {
      // The tail title + the child's own line, straight through the tail
      // (the /agents overlay's tail-mode precedent renders the same way).
      await vi.waitFor(() => expect(getOutput()).toContain('Live transcript'), { timeout: 2000 })
      await vi.waitFor(() => expect(getOutput()).toContain('hello from the child'), { timeout: 2000 })
      // The identity line names the row's goal + the child.
      expect(getOutput()).toContain('Jump straight here')
      expect(getOutput()).toContain('sa-ov-01')
      // It tails the RIGHT child on the RIGHT session — nothing else (the
      // tail re-polls on an interval, so check every request, not the count).
      expect(requests.length).toBeGreaterThan(0)
      for (const r of requests) {
        expect(r.method).toBe('subagent.tail')
        expect(r.params).toEqual({ session_id: 'ov-sid', subagent_id: 'sa-ov-01' })
      }
      // And it is NOT the /agents surface: the row menu's tracker chrome
      // never leaked into this overlay.
      expect(getOutput()).not.toContain('⚑ agents')
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('Esc closes the overlay (onClose)', async () => {
    const onClose = vi.fn()
    const { instance, stdin } = mountOverlay(async () => null, onClose)

    try {
      await flushEffects()
      stdin.write(KEY_ESC)
      await flushKeys()
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('P2: a settled/dead target renders the honest unavailable state — NO tail, NO fabrication', async () => {
    const requests: Array<{ method: string; params: unknown }> = []
    // The gateway WOULD serve content — the point is that the overlay never
    // asks for it (a settled row's transcript must never be fabricated, and
    // asking a gateway that forgot the child would only buy a refusal).
    const { getOutput, instance } = mountOverlay(
      async (method: string, params?: unknown) => {
        requests.push({ method, params })
        return { available: true, text: '12:00:00 assistant| fabricated content', truncated: false }
      },
      () => {},
      true
    )

    try {
      await flushEffects()
      // The honest message renders straight through...
      expect(getOutput()).toContain('Live transcript unavailable')
      // ...the identity line still names the row...
      expect(getOutput()).toContain('Jump straight here')
      expect(getOutput()).toContain('sa-ov-01')
      // ...and the tail is NEVER mounted: zero RPCs, zero content. Even a
      // gateway that would serve content is not asked for it.
      expect(requests).toHaveLength(0)
      expect(getOutput()).not.toContain('fabricated content')
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })

  it('P2: Esc still closes the honest unavailable state', async () => {
    const onClose = vi.fn()
    const { instance, stdin } = mountOverlay(async () => null, onClose, true)

    try {
      await flushEffects()
      stdin.write(KEY_ESC)
      await flushKeys()
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      instance.unmount()
      instance.cleanup()
    }
  })
})