import type { Msg } from '../types.js'

/**
 * Revert lever — one word. Flip to `false` and owner prompt lines go back to
 * the stock wall-collapse / long-message-preview treatment, exactly as before
 * the 2026-12-24 owner-prompt exemption. The identifier survives the
 * non-minified bundle, so `grep -c OWNER_PROMPTS_ALWAYS_FULL
 * ui-tui/dist/entry.js` proves which behavior the build carries.
 */
export const OWNER_PROMPTS_ALWAYS_FULL = true

// Compaction handoffs reuse the user role. They are normally stamped
// `display_kind: 'hidden'` and skipped at hydration, but a legacy/unstamped
// row must never be mistaken for something the owner typed.
const HANDOFF_TEXT_PREFIXES = ['[CONTEXT COMPACTION', '[CONTEXT SUMMARY]'] as const

const isCompactionHandoffText = (text: string): boolean => {
  const head = text.trimStart()

  return HANDOFF_TEXT_PREFIXES.some(prefix => head.startsWith(prefix))
}

/**
 * The owner-prompt rule (owner GO 2026-12-24: "add an exception to my prompts.
 * They should always remain the golden yellow and never be compacted. I should
 * be able to read my entire prompt").
 *
 * An owner prompt is a user-role row with NO `userSource` and NO `kind` — the
 * SAME turn-boundary rule `domain/intermediate.ts` already uses ("turn boundary
 * = a user row WITHOUT userSource"). That one rule excludes every non-owner
 * user-role row the schema can carry:
 *
 *   - clarify answers and `!shell` rows set `userSource` ('clarify' | 'shell',
 *     types.ts Msg.userSource) — excluded.
 *   - event / trail / diff / image / intro / panel / slash chrome sets `kind` —
 *     excluded.
 *   - harness-injected notifications (cron receipts, delegation/process
 *     completions, model & personality switches, auto-continue) are projected
 *     to `kind: 'event'` system rows by `toTranscriptMessages` (TIMELINE_EVENTS)
 *     or filtered at the gateway (`[System:` marker), so they never reach
 *     MessageLine as user rows.
 *   - compaction handoffs reuse the user role; they are `display_kind: 'hidden'`
 *     (skipped at hydration) and the text guard above catches any legacy row.
 *
 * Pure and order-free, and the SAME predicate serves the settled transcript
 * (history hydration) and the live/inflight path, so an owner prompt looks
 * identical wherever it renders.
 */
export const isOwnerPromptLine = (msg: Msg): boolean =>
  OWNER_PROMPTS_ALWAYS_FULL &&
  msg.role === 'user' &&
  !msg.userSource &&
  !msg.kind &&
  !isCompactionHandoffText(msg.text)