// JUMP-TO-BOTTOM button (owner-approved 2026-12-26) — render-level contract
// tests for TranscriptScrollbar's ▼ button (appChrome.tsx).
//
// Harness: agentTrackerRowRender.test.tsx (fake stdout/stdin + renderSync +
// stripAnsi) and agentTrackerPane.test.tsx (source-side render + the ink
// instances registry). Everything renders SOURCE-side on purpose: the
// bundle's module map does not export `instances`, `hitTest`, or
// `dispatchClick`, and the nodeCache rects those read must come from the
// same module graph that populated them.
import { PassThrough } from 'stream'

import { type ScrollBoxHandle, stringWidth } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'

import { dispatchClick, dispatchMouse, hitTest } from '../../packages/hermes-ink/src/ink/hit-test.js'
import instances from '../../packages/hermes-ink/src/ink/instances.js'
import { renderSync as renderSyncSource } from '../../packages/hermes-ink/src/ink/root.js'
import { TranscriptScrollbar } from '../components/appChrome.js'
import { DARK_THEME } from '../theme.js'

type DomNode = {
  _eventHandlers?: {
    onClick?: (event: unknown) => void
    onMouseDown?: (event: unknown) => void
  }
  childNodes?: DomNode[]
  parentNode?: DomNode
}

type HandleCalls = Array<{ method: string; args: number[] }>

const makeHandle = (opts: {
  vp: number
  top: number
  total: number
}): { handle: ScrollBoxHandle; calls: HandleCalls } => {
  const calls: HandleCalls = []
  const handle = {
    subscribe: () => () => {},
    getViewportHeight: () => opts.vp,
    getScrollTop: () => opts.top,
    getScrollHeight: () => opts.total,
    getFreshScrollHeight: () => opts.total,
    getPendingDelta: () => 0,
    isSticky: () => false,
    scrollTo: (y: number) => {
      calls.push({ method: 'scrollTo', args: [y] })
    },
    scrollToBottom: () => {
      calls.push({ method: 'scrollToBottom', args: [] })
    }
  }

  return { handle: handle as unknown as ScrollBoxHandle, calls }
}

type Mounted = {
  getOutput: () => string
  stdout: PassThrough
  unmount: () => void
}

const mountScrollbar = (handle: ScrollBoxHandle, rows = 24): Mounted => {
  const stdout = new PassThrough()
  // isTTY + stubs REQUIRED for ink's layout effect (canonicalPickerDelete pattern).
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} })
  const stderr = new PassThrough()
  let output = ''

  Object.assign(stdout, { columns: 80, isTTY: false, rows })
  Object.assign(stderr, { isTTY: false })
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const instance = renderSyncSource(
    React.createElement(TranscriptScrollbar, { scrollRef: { current: handle }, t: DARK_THEME }),
    {
      patchConsole: false,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    }
  ) as unknown as { unmount: () => void; cleanup?: () => void }

  return {
    getOutput: () => stripAnsi(output),
    stdout,
    unmount: () => {
      instance.unmount()
      instance.cleanup?.()
    }
  }
}

const rootOf = (stdout: PassThrough): DomNode => {
  const ink = instances.get(stdout as never) as { rootNode?: DomNode } | undefined

  return ink?.rootNode as DomNode
}

const walk = (node: DomNode | undefined, visit: (node: DomNode) => void): void => {
  if (!node) {
    return
  }

  visit(node)

  for (const child of node.childNodes ?? []) {
    walk(child, visit)
  }
}

const findClickables = (stdout: PassThrough): DomNode[] => {
  const found: DomNode[] = []

  walk(rootOf(stdout), node => {
    if (node._eventHandlers?.onClick) {
      found.push(node)
    }
  })

  return found
}

const ancestorChain = (node: DomNode): DomNode[] => {
  const chain: DomNode[] = []
  let current: DomNode | undefined = node

  while (current) {
    chain.push(current)
    current = current.parentNode
  }

  return chain
}

// Ordered glyph column of the rendered component: the scrollbar/▼ char per
// screen row, blank rows skipped. Offset-independent (frame padding-safe).
const GLYPHS = new Set(['│', '┃', '▼'])

const glyphRows = (output: string): string[] => {
  const rows: string[] = []

  for (const line of output.split('\n')) {
    for (const ch of line) {
      if (GLYPHS.has(ch)) {
        rows.push(ch)
        break
      }
    }
  }

  return rows
}

describe('TranscriptScrollbar jump-to-bottom button', () => {
  it('renders the ▼ one row under the track, inside the gutter column', async () => {
    const { handle } = makeHandle({ vp: 10, top: 0, total: 100 })
    const m = mountScrollbar(handle)

    try {
      // vp=10, total=100 → showButton, trackRows=9, thumb=max(1,round(9*10/100))=1,
      // travel=8, thumbTop=0 → ┃ at track row 0, 8×│ rows 1-8, ▼ at row 9.
      await vi.waitFor(() => {
        expect(glyphRows(m.getOutput())).toEqual(['┃', '│', '│', '│', '│', '│', '│', '│', '│', '▼'])
      })
    } finally {
      m.unmount()
    }
  })

  it('clicking the ▼ jumps the transcript to the bottom (instant scrollToBottom)', () => {
    const { handle, calls } = makeHandle({ vp: 10, top: 37, total: 100 })
    const m = mountScrollbar(handle)

    try {
      const clickables = findClickables(m.stdout)
      expect(clickables).toHaveLength(1)

      clickables[0]!._eventHandlers!.onClick!({})

      expect(calls).toContainEqual({ method: 'scrollToBottom', args: [] })
      // Instant — the jump API is scrollToBottom, never an animated scrollTo.
      expect(calls.some(call => call.method === 'scrollTo')).toBe(false)
    } finally {
      m.unmount()
    }
  })

  it('stays visible at the bottom (always-visible policy; click re-asserts sticky follow)', () => {
    const { handle, calls } = makeHandle({ vp: 10, top: 90, total: 100 })
    const m = mountScrollbar(handle)

    try {
      // top=90 = maxTop → already at the bottom: the button still renders.
      expect(findClickables(m.stdout)).toHaveLength(1)

      findClickables(m.stdout)[0]!._eventHandlers!.onClick!({})

      expect(calls).toContainEqual({ method: 'scrollToBottom', args: [] })
    } finally {
      m.unmount()
    }
  })

  it('hit-test: the ▼ cell resolves to the button; the track cell resolves to nothing clickable', async () => {
    const { handle, calls } = makeHandle({ vp: 10, top: 0, total: 100 })
    const m = mountScrollbar(handle)

    try {
      const root = rootOf(m.stdout)
      const trackRows = 9

      await vi.waitFor(() => {
        expect(hitTest(root as never, 0, trackRows)).toBeTruthy()
      })

      const clickables = findClickables(m.stdout)
      expect(clickables).toHaveLength(1)
      const button = clickables[0]!

      // The hit at the ▼ cell walks up into the button...
      const hit = hitTest(root as never, 0, trackRows) as DomNode | null
      expect(hit).toBeTruthy()
      expect(ancestorChain(hit!).some(node => node === button)).toBe(true)

      // ...and NO ancestor of the button carries onMouseDown. App's press path
      // captures the nearest onMouseDown ancestor (mouseCaptureTarget) and the
      // release path returns before dispatching onClick — a button nested under
      // the track's drag box would be unclickable. The sibling structure is
      // the invariant's whole reason to exist; do not "simplify" it away.
      for (const node of ancestorChain(button)) {
        expect(node._eventHandlers?.onMouseDown).toBeUndefined()
      }

      // dispatchClick at the ▼ cell fires exactly the jump...
      expect(dispatchClick(root as never, 0, trackRows)).toBe(true)
      expect(calls.filter(call => call.method === 'scrollToBottom')).toHaveLength(1)

      // ...a press on the ▼ cell captures nothing (the click channel stays open)...
      expect(dispatchMouse(root as never, 0, trackRows, 'onMouseDown', 0)).toBeUndefined()

      // ...while a press on a track cell captures the track box (drag intact).
      expect(dispatchMouse(root as never, 0, 0, 'onMouseDown', 0)).toBeTruthy()

      // A click on a track cell fires no onClick anywhere in its chain.
      expect(dispatchClick(root as never, 0, 0)).toBe(false)
    } finally {
      m.unmount()
    }
  })

  it('track drag still maps rows → scroll after the restructure (handlers live on the track box)', () => {
    const { handle, calls } = makeHandle({ vp: 10, top: 0, total: 100 })
    const m = mountScrollbar(handle)

    try {
      let trackBox: DomNode | undefined

      walk(rootOf(m.stdout), node => {
        if (node._eventHandlers?.onMouseDown) {
          trackBox ??= node
        }
      })

      expect(trackBox).toBeTruthy()

      // vp=10, total=100 → trackRows=9, thumb=1, travel=8. Press at localRow=4
      // misses the 1-row thumb (row 0) → offset floor(1/2)=0 →
      // scrollTo(round(4/8 × (100-10))) = 45.
      trackBox!._eventHandlers!.onMouseDown!({ localRow: 4 })

      expect(calls).toContainEqual({ method: 'scrollTo', args: [45] })
    } finally {
      m.unmount()
    }
  })

  it('draws no button and no track when the content fits the viewport', () => {
    const { handle, calls } = makeHandle({ vp: 10, top: 0, total: 10 })
    const m = mountScrollbar(handle)

    try {
      // !scrollable → the pre-button contract: draw nothing, reserve the column.
      expect(m.getOutput()).not.toContain('▼')
      expect(m.getOutput()).not.toContain('│')
      expect(m.getOutput()).not.toContain('┃')
      expect(findClickables(m.stdout)).toHaveLength(0)
      expect(calls).toHaveLength(0)
    } finally {
      m.unmount()
    }
  })

  it('keeps the legacy one-row geometry at vp=1 (no room for a button)', () => {
    const { handle } = makeHandle({ vp: 1, top: 0, total: 5 })
    const m = mountScrollbar(handle)

    try {
      // showButton requires vp >= 2 → trackRows stays vp=1, thumb=1, no ▼.
      expect(glyphRows(m.getOutput())).toEqual(['┃'])
    } finally {
      m.unmount()
    }
  })

  it('clamps the thumb so glyph segments never overflow a degenerate track', () => {
    // vp=2, total=4, pos=2 (bottom): trackRows=1, thumb=1, travel floors at 1.
    // Raw thumbTop would be 1 — the clamp pins it to 0 so the segments stay
    // inside the 1-row track (no ghost row under the button).
    const { handle } = makeHandle({ vp: 2, top: 2, total: 4 })
    const m = mountScrollbar(handle)

    try {
      expect(glyphRows(m.getOutput())).toEqual(['┃', '▼'])
    } finally {
      m.unmount()
    }
  })

  it('audits the ▼ glyph as single-width (the repo\'s own measurement)', () => {
    expect(stringWidth('▼')).toBe(1)
    // Same East-Asian-width class as the glyphs the track already draws.
    expect(stringWidth('│')).toBe(1)
    expect(stringWidth('┃')).toBe(1)
  })
})
