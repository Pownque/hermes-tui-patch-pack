import { PassThrough } from 'stream'

import { renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

import instances from '../../packages/hermes-ink/src/ink/instances.js'
import { renderSync as renderSyncSource } from '../../packages/hermes-ink/src/ink/root.js'
import { MessageLine } from '../components/messageLine.js'
import { ToolTrail } from '../components/thinking.js'
import { TOOL_CALLS_COLLAPSED_BY_DEFAULT } from '../domain/details.js'
import { buildToolTrailLine } from '../lib/text.js'
import { DEFAULT_THEME } from '../theme.js'
import type { Msg } from '../types.js'

// Owner GO 2026-12-22: tool calls render COLLAPSED by default — one
// `▸ Tool calls (N)` chevron per turn instead of an open panel of tool
// lines + persisted Args/Result blocks.  Both transcript render paths end
// in the same ToolTrail (history: MessageLine trail rows; live:
// StreamingAssistant segments), so the ToolTrail pins below cover both;
// the MessageLine pin proves the history wiring end to end.  Revert lever:
// TOOL_CALLS_COLLAPSED_BY_DEFAULT in domain/details.ts.

const TRAIL: string[] = [buildToolTrailLine('Search Files', 'repo'), buildToolTrailLine('Read File', 'src/app.ts')]

const flushEffects = async () => {
  // Same wait as thinkingLiveCollapse.test.tsx: passive effects + the
  // re-render they trigger need a few macrotask turns (React's scheduler
  // uses MessageChannel) before the next frame paints.
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

type TrailProps = Partial<React.ComponentProps<typeof ToolTrail>>

const mountTrail = (props: TrailProps = {}, sourceSide = false) => {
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

  const render = sourceSide ? renderSyncSource : renderSync
  const instance = render(<ToolTrail t={DEFAULT_THEME} trail={TRAIL} {...props} />, {
    patchConsole: false,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream
  })

  return { getOutput: () => stripAnsi(output), instance, stdout }
}

const mountLine = (msg: Msg) => {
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

  const instance = renderSyncSource(React.createElement(MessageLine, { cols: 80, msg, t: DEFAULT_THEME }), {
    patchConsole: false,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream
  })

  return { getOutput: () => stripAnsi(output), instance }
}

describe('tool calls collapsed by default (TOOL_CALLS_COLLAPSED_BY_DEFAULT)', () => {
  it('renders the tools panel as one collapsed ▸ Tool calls (N) chevron by default', async () => {
    const { getOutput, instance } = mountTrail()

    await flushEffects()

    // The revert lever itself: flipping it to false in domain/details.ts
    // restores the old expanded-by-default trail (resolution pins live in
    // details.test.ts).
    expect(TOOL_CALLS_COLLAPSED_BY_DEFAULT).toBe(true)
    expect(getOutput()).toContain('▸ Tool calls (2)')
    expect(getOutput()).not.toContain('Search Files')
    expect(getOutput()).not.toContain('Read File')

    instance.unmount()
    instance.cleanup()
  })

  it('keeps the expand toggle: clicking the chevron opens the panel on demand', async () => {
    // Source-side render (like messages.test.ts's wall toggle): the
    // '@hermes/ink' bundle's module map does not export the `instances`
    // registry, and that registry is how the test reaches the rendered DOM
    // (the reconciler registers a Box's onClick on its DOM node's
    // _eventHandlers).
    const { getOutput, instance, stdout } = mountTrail({}, true)

    await flushEffects()

    expect(getOutput()).toContain('▸ Tool calls (2)')
    expect(getOutput()).not.toContain('Search Files')

    const ink = instances.get(stdout as never) as
      | { rootNode?: { childNodes?: unknown[] } }
      | undefined

    const clickables: Array<{ _eventHandlers: { onClick?: (event: unknown) => void } }> = []
    const walk = (node: unknown): void => {
      const dom = node as { _eventHandlers?: { onClick?: (event: unknown) => void }; childNodes?: unknown[] } | null

      if (dom?._eventHandlers?.onClick) {
        clickables.push(dom as { _eventHandlers: { onClick?: (event: unknown) => void } })
      }

      for (const child of dom?.childNodes ?? []) {
        walk(child)
      }
    }

    walk(ink?.rootNode)

    expect(clickables).toHaveLength(1)
    clickables[0]!._eventHandlers.onClick!({})

    await vi.waitFor(() => expect(getOutput()).toContain('Search Files'))
    expect(getOutput()).toContain('▾ Tool calls (2)')
    expect(getOutput()).toContain('Read File')

    instance.unmount()
    instance.cleanup()
  })

  it('still opens by default when the owner pins sections.tools=expanded', async () => {
    const { getOutput, instance } = mountTrail({ sections: { tools: 'expanded' } })

    await flushEffects()

    expect(getOutput()).toContain('▾ Tool calls (2)')
    expect(getOutput()).toContain('Search Files')

    instance.unmount()
    instance.cleanup()
  })

  it('still opens by default under /verbose details expanded (command override)', async () => {
    const { getOutput, instance } = mountTrail({ commandOverride: true, detailsMode: 'expanded' })

    await flushEffects()

    expect(getOutput()).toContain('▾ Tool calls (2)')
    expect(getOutput()).toContain('Search Files')

    instance.unmount()
    instance.cleanup()
  })

  it('still hides the panel entirely when the owner pins sections.tools=hidden', async () => {
    const { getOutput, instance } = mountTrail({ sections: { tools: 'hidden' } })

    await flushEffects()

    expect(getOutput()).not.toContain('Tool calls')
    expect(getOutput()).not.toContain('Search Files')

    instance.unmount()
    instance.cleanup()
  })

  it('renders history trail rows (MessageLine) with the same collapsed chevron', async () => {
    // The hydration/history path: appLayout → MessageLine trail row →
    // ToolTrail.  Same resolution as the live path, pinned end to end.
    const { getOutput, instance } = mountLine({ role: 'assistant', kind: 'trail', text: '', tools: TRAIL })

    await flushEffects()

    expect(getOutput()).toContain('▸ Tool calls (2)')
    expect(getOutput()).not.toContain('Search Files')

    instance.unmount()
    instance.cleanup()
  })
})