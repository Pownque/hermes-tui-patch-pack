import type { Msg } from '../types.js'

/**
 * Revert lever: one word. Flip to false and the transcript renders with no
 * intermediate/final distinction — every assistant response at full strength,
 * exactly as before the 2026-12-23 dimming patch. The identifier survives the
 * non-minified bundle, so the marker grep on ui-tui/dist/entry.js proves which
 * behavior the build carries.
 */
export const DIM_INTERMEDIATE_RESPONSES = true

// An assistant row this rule can dim: role 'assistant' with no `kind` (diff
// segments are tool output, trails/events/images are chrome) carrying visible
// text — the same /\S/ bar shouldShowResponseSeparator uses, so a row that
// paints no prose is never classified.
const isAssistantResponseRow = (msg: Msg): boolean =>
  msg.role === 'assistant' && !msg.kind && /\S/.test(msg.text)

/**
 * The intermediate-vs-final rule (owner GO 2026-12-23: "I think I would also
 * like intermediate responses to not stand out as boldly as final answers.
 * Lets slightly dim them in the TUI.").
 *
 * Wire check (2026-12-23): the generated gateway contract and the Python
 * contract models carry NO final/intermediate marker — grep for
 * is_final|isFinal|final_answer|finalAnswer|intermediate returns zero hits in
 * apps/shared/src/gateway-contract.generated.ts and tui_gateway/contracts/*.
 * So the distinction is derived client-side from message ORDER:
 *
 *   an assistant response row is INTERMEDIATE when another assistant response
 *   row follows it within the same turn; the LAST one before the next user
 *   prompt is the turn's final answer and renders at full strength.
 *
 * Turn boundary = a user row WITHOUT userSource. Clarify answers and `!shell`
 * rows are user bubbles that do not start a conversation turn (types.ts Msg
 * doc) and do not end one either — the narration around a clarify Q&A is one
 * turn's work, all of it intermediate until the turn's last message.
 *
 * Timeline events (kind 'event': delegation batch reports, process completions,
 * automation cards, model switches) are ALSO segment boundaries: a background
 * report is its own final response, not a supersession, so the answer above
 * the event keeps final strength (owner field test 2026-12-23 — the field-test
 * answer dimmed the moment an agent report landed under it).
 *
 * Non-assistant rows (tool trails, events, diffs, images, notes) neither dim
 * nor terminate a turn: the scan skips them, so narration above a tool trail
 * is still superseded by narration below it.
 *
 * Returns the indices of the intermediate rows — empty when the lever is off.
 * Pure and order-only, and the SAME function serves the settled transcript
 * (appLayout) and the live block list (StreamingAssistant), so a message looks
 * identical wherever it renders and nothing jumps when the live area flushes
 * into history. The in-flight streaming message is the live list's last
 * assistant row, so it keeps full strength until it is superseded or settles
 * as the turn's final answer.
 */
export const intermediateAssistantIndices = (msgs: readonly Msg[]): Set<number> => {
  const out = new Set<number>()

  if (!DIM_INTERMEDIATE_RESPONSES) {
    return out
  }

  // Walk backwards: within a turn (since the last user boundary), the first
  // assistant response row met from the right is the turn's final answer;
  // every response row above it has been superseded and is intermediate.
  let seenFinal = false

  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i]!

    if (msg.role === 'user' && !msg.userSource) {
      // Turn boundary — rows below belong to an earlier turn.
      seenFinal = false
      continue
    }

    if (msg.role === 'system' && msg.kind === 'event') {
      // Timeline-event boundary: a background report (delegation batch, process
      // completion, automation card) is its own final response — the answers
      // above it are NOT superseded narration and keep full strength.
      seenFinal = false
      continue
    }

    if (!isAssistantResponseRow(msg)) {
      continue
    }

    if (seenFinal) {
      out.add(i)
    } else {
      seenFinal = true
    }
  }

  return out
}