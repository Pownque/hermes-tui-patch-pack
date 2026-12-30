// Backlog item 3(b) (owner ~03:07 ET field test, agent-viewer-backlog.md §3):
// AUTO-COLLAPSE ON PROMPT SEND. The agent-tracker popup closes when a message
// leaves the bottom prompt field — the send seam is useSubmission.submit (the
// composer's onSubmit AND the STT transcript pipeline's submitRef both land
// there). This file pins the seam; the key-yield half (the popup captures
// nothing beyond Esc while the prompt is focused) is pinned in
// agentTrackerPane.test.tsx's item 3(b) describe.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { renderSync, Text } from '@hermes/ink'
import { useStore } from '@nanostores/react'
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import {
  $agentTrackerMenu,
  closeAgentTrackerMenu,
  openAgentTrackerMenu,
  resetAgentTrackerView
} from '../app/agentTrackerStore.js'
import { turnController } from '../app/turnController.js'
import { $uiState, patchUiState, resetUiState } from '../app/uiStore.js'
import { useSubmission } from '../app/useSubmission.js'
import { useQueue } from '../hooks/useQueue.js'

// The busyQueueAdmission harness pattern, trimmed to the send path: a busy
// session in queue mode, so submit() → dispatchSubmission() takes the proven
// admission path (input.detect_drop + prompt.submit).
function mount() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ink-tracker-collapse-')))
  vi.stubEnv('HERMES_HOME', home)
  resetUiState()

  const info = { model: 'test', skills: {}, tools: {}, profile_name: 'default',
    stored_session_id: 'stored-owner', execution_epoch: '1', execution_generation: 1, running: true }

  patchUiState({ sid: 'owner', info, busy: true, status: 'running…', busyInputMode: 'queue' })
  const calls: Array<{ method: string; params: any }> = []

  const request = vi.fn((method: string, params: any) => {
    calls.push({ method, params })

    if (method === 'input.detect_drop') { return Promise.resolve({ matched: false }) }

    if (method === 'prompt.submit') {
      return Promise.resolve({ admission_id: `adm-${params.submission_id}`, input_id: params.submission_id,
        target_session_id: 'stored-owner', target_profile_home: home, status: 'queued' })
    }

    throw new Error(`unexpected RPC: ${method}`)
  })

  const gw = { request, isCanonical: true } as any
  let queue!: ReturnType<typeof useQueue>
  let submission!: ReturnType<typeof useSubmission>

  const noop = () => {}

  function Harness() {
    const ui = useStore($uiState)
    queue = useQueue(gw)
    submission = useSubmission({
      appendMessage: noop,
      composerActions: { ...queue, prependQueue: queue.prependQ, takeQueue: queue.takeQ, removeQueue: queue.removeQ,
        pushHistory: noop, clearIn: noop, collapsePaste: (value: string) => value } as any,
      composerRefs: { queueRef: queue.queueRef, queueEditRef: queue.queueEditRef, tokensRef: { current: [] } } as any,
      composerState: { input: '', inputBuf: [], completions: [] } as any,
      gw, setLastUserMsg: noop, slashRef: { current: () => true },
      submitRef: { current: noop }, sys: noop
    })

    return <Text>{ui.status}</Text>
  }

  const instance = renderSync(<Harness />, {
    stdin: new PassThrough() as any,
    stdout: Object.assign(new PassThrough(), { columns: 80, rows: 20, isTTY: false }) as any,
    stderr: new PassThrough() as any, patchConsole: false
  })

  return {
    calls, request,
    get queue() { return queue }, get submission() { return submission },
    cleanup() {
      instance.unmount()
      closeAgentTrackerMenu()
      resetAgentTrackerView()
      turnController.fullReset()
      resetUiState()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  }
}

afterEach(() => {
  // The menu atom is a module singleton — never leak an open popup into the
  // next test's fixtures.
  closeAgentTrackerMenu()
  resetAgentTrackerView()
})

it('the popup CLOSES after a send while it was open (backlog item 3(b))', async () => {
  const h = mount()

  try {
    // The owner opened the terminate popup from an agent row…
    openAgentTrackerMenu('deleg_3b-send')
    expect($agentTrackerMenu.get()).not.toBeNull()
    // …then sent a message from the bottom prompt field. The send seam
    // (submit — the composer's onSubmit AND the STT submitRef target)
    // collapses the popup as the text leaves the composer.
    void h.submission.submit('send this while the popup is open')
    // The send actually happened (the busy queue path admitted it)…
    await expect.poll(() => h.calls.filter(c => c.method === 'prompt.submit').length).toBe(1)
    // …and the popup is GONE with it.
    expect($agentTrackerMenu.get()).toBeNull()
  } finally { h.cleanup() }
})

it('a send with NOTHING to send does not collapse the popup (boundary: only real sends)', () => {
  const h = mount()

  try {
    openAgentTrackerMenu('deleg_3b-empty')
    expect($agentTrackerMenu.get()).not.toBeNull()
    // An empty Enter (no double-tap) is not a send: the popup stays — Esc
    // remains its documented close.
    void h.submission.submit('')
    expect(h.calls).toEqual([])
    expect($agentTrackerMenu.get()).not.toBeNull()
  } finally { h.cleanup() }
})