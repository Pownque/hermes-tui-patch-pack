import { PassThrough } from 'node:stream'

import { renderSync } from '@hermes/ink'
import React from 'react'
import { expect, it, vi } from 'vitest'

import { ActiveSessionSwitcher } from '../components/activeSessionSwitcher.js'
import { DEFAULT_THEME } from '../theme.js'

// Local patch contract (2026-12-20): the switcher asks the canonical ``session.list`` for the
// picker fields (``picker: true``) and renders 📌 on pinned rows — live and stored alike. Fails
// on stock code: no picker param, no marker.
it('marks pinned sessions with 📌 in both buckets and asks for the picker fields', async () => {
  const request = vi.fn(async (_method: string, params: { scope?: string }) => ({
    scope: params.scope ?? 'live',
    sessions:
      params.scope === 'stored'
        ? [
            {
              id: 'pin-old',
              session_id: 'pin-old',
              title: 'Pinned retained',
              started_at: 1,
              message_count: 2,
              pinned: true
            },
            {
              id: 'free-old',
              session_id: 'free-old',
              title: 'Free retained',
              started_at: 2,
              message_count: 1,
              pinned: false
            }
          ]
        : [
            {
              id: 'live',
              session_id: 'live',
              title: 'Coordinator session',
              started_at: 3,
              message_count: 1,
              running: false,
              pinned: true
            }
          ]
  }))
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn(), ref: vi.fn(), unref: vi.fn() })
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: false })
  let output = ''
  stdout.on('data', chunk => {
    output += chunk.toString()
  })
  const element = (
    <ActiveSessionSwitcher
      currentSessionId="live"
      gw={{ isCanonical: true, request } as any}
      onCancel={vi.fn()}
      onClose={vi.fn()}
      onNew={vi.fn()}
      onNewPrompt={vi.fn()}
      onResume={vi.fn()}
      onSelect={vi.fn()}
      t={DEFAULT_THEME}
    />
  )
  const instance = renderSync(element, {
    stdin: stdin as any,
    stdout: stdout as any,
    stderr: new PassThrough() as any,
    patchConsole: false
  })
  try {
    // Both canonical listings carry the picker flag: the live fetch and the stored one.
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith('session.list', { limit: 200, scope: 'stored', picker: true })
    )
    expect(request).toHaveBeenCalledWith('session.list', { limit: 200, picker: true })
    instance.rerender(element)
    await vi.waitFor(() => {
      expect(output).toContain('📌 Coordinator session')
      expect(output).toContain('📌 Pinned retained')
      expect(output).not.toContain('📌 Free retained')
    })
  } finally {
    instance.unmount()
  }
})
