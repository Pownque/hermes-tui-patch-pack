// P1 (view-transcript-jump, owner 2026-12-27 02:49:55 — "view transcript in
// agent viewer still doesnt show the human readable agent log. it just goes
// to the /agents page." — + option-B pick 02:52:45: "I want to click the
// button in my viewer and then for it to jump directly to the transcript."):
// the DEDICATED transcript overlay. The tracker row menu's 'view' opens this
// straight onto the row's child — the SAME live-tail renderer the /agents
// overlay's tail mode uses (AgentLiveTail; decisions D2/D4: projected
// main-terminal style), with no /agents detour. P2: a settled/dead target
// (unavailable) renders the honest unavailable state INSTEAD — no tail
// mount, no polling — so a settled row can never fabricate content. Esc
// closes; the overlay takes the transcript slot only — the tracker pane
// stays mounted, so closing returns focus to the tracker without a remount.
import { Box, ScrollBox, type ScrollBoxHandle, Text, useInput } from '@hermes/ink'
import { useRef } from 'react'

import type { GatewayClient } from '../gatewayClient.js'
import { useT } from '../i18n/useT.js'
import type { Theme } from '../theme.js'

import { AgentLiveTail } from './agentControls.js'

// Wheel step for the tail — the /agents overlay's detail-scroll precedent
// (agentsOverlay.tsx: wheelDetailDy = 3).
const TAIL_WHEEL_STEP = 3

interface AgentTranscriptOverlayProps {
  goal?: string
  gw: GatewayClient
  onClose: () => void
  sid: string
  subagentId: string
  t: Theme
  /** P2: the row is settled/dead with no writer left to tail — render the
   *  honest unavailable state instead of mounting the tail (never
   *  fabricate). Absent/false = a real tail target. */
  unavailable?: boolean
}

export function AgentTranscriptOverlay({ goal, gw, onClose, sid, subagentId, t, unavailable }: AgentTranscriptOverlayProps) {
  const scrollRef = useRef<ScrollBoxHandle>(null)
  const T = useT().hubs.agentControls

  // Esc closes — the one binding this surface owns. The tail's 'r' raw-view
  // toggle lives inside AgentLiveTail and never fights it; the wheel notches
  // scroll the tail (stickyScroll keeps the live bottom in view between
  // notches — the /agents tail-mode precedent).
  useInput((_ch, key) => {
    if (key.escape) {
      onClose()
      return
    }

    if (key.wheelUp) {
      scrollRef.current?.scrollBy(-TAIL_WHEEL_STEP)
      return
    }

    if (key.wheelDown) {
      scrollRef.current?.scrollBy(TAIL_WHEEL_STEP)
    }
  })

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={1} paddingY={1}>
      <Box flexShrink={0} marginBottom={1}>
        <Text bold color={t.color.primary} wrap="truncate-end">
          {goal ? `⚡ ${goal}` : `⚡ ${subagentId}`}
        </Text>
        {goal ? (
          <Text color={t.color.muted}>{`  ·  ${subagentId}`}</Text>
        ) : null}
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0}>
        {unavailable ? (
          // P2: settled/dead row — the gateway forgets ended children with
          // the record, so there is nothing to tail and no backfill source.
          // Say so honestly: NO tail mount, NO polling — the message is the
          // whole surface, and a settled row can never fabricate content.
          <Text color={t.color.muted}>{T.transcriptUnavailable}</Text>
        ) : (
          <ScrollBox flexDirection="column" flexGrow={1} flexShrink={1} ref={scrollRef} stickyScroll>
            <AgentLiveTail gw={gw} id={subagentId} key={subagentId} sid={sid} t={t} />
          </ScrollBox>
        )}
      </Box>
    </Box>
  )
}