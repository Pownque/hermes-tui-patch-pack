/**
 * Revert lever: one word. Flip to false and the transcript returns to its
 * pre-2026-12-23 rhythm — a blank line at every visual-group boundary, under
 * every timeline event, around user turns, slash echoes, and diff islands,
 * beneath response separators and todo panels, above image stacks and tool
 * outcomes, and above the inter-turn rule — exactly as before the
 * trace-spacing compression patch. The identifier survives the non-minified
 * bundle, so the marker grep on ui-tui/dist/entry.js proves which behavior
 * the build carries.
 */
export const COMPACT_TRACE_SPACING = true

/**
 * Blank spacer rows a block contributes to the transcript's vertical rhythm
 * (owner GO 2026-12-23: "the TUI transcript still shows excess vertical gaps
 * between tool-call blocks, responses, and other message blocks; he wants
 * them collapsed to save space").
 *
 * Every spacer emission point routes through this single function — the
 * settled transcript (components/messageLine.tsx, todoPanel.tsx,
 * inlineImage.tsx, thinking.tsx, appLayout.tsx), the live block list
 * (components/streamingAssistant.tsx renders the same MessageLine spacer
 * path), AND the virtual-height estimator (lib/virtualHeights.ts) so virtual
 * scroll offsets never drift from the paint.
 *
 * Content is never touched: tree glyphs, the ─── rule row, separators,
 * chevrons, and every message row survive; only the BLANK rows between
 * blocks collapse. With the lever on every spacer returns 0 rows; with it
 * off, `stock` rows return unchanged (the pre-patch spacing).
 *
 * The optional second parameter is a test seam only — production call sites
 * use the default and follow the lever; unit tests pin the lever-off
 * fallback arithmetic by passing `false` explicitly.
 */
export const traceSpacerRows = (stock: number, compact: boolean = COMPACT_TRACE_SPACING): number =>
  compact ? 0 : Math.max(0, stock)

/**
 * Blank spacer rows at a prose↔trail-block boundary — the boundary-spacing
 * refinement of the trace-spacing compression (owner GO 2026-12-23: the
 * interior of the trail stays collapsed, but the boundary between assistant
 * prose and the intermediate event/trail block keeps the stock single blank
 * separator, in BOTH directions).
 *
 * `boundary` is resolved by the caller from domain/blockLayout.ts::
 * isProseTrailBoundary (one side assistant prose, the other side part of the
 * intermediate trail block: event / note / trail). `stock` is the spacer the
 * boundary would paint without the refinement (the group-boundary lead gap);
 * it defaults to 0 for the pure boundary query.
 *
 * Lever semantics:
 *  - lever ON  + boundary → exactly 1 row (the restored separator, even where
 *    the stock lead gap was 0 — e.g. model→event, where the event is
 *    SELF_SPACED and paints only a trailing blank).
 *  - lever ON  + no boundary → 0 rows (interior trail spacers stay collapsed,
 *    prose↔prose boundaries keep the current lever behavior).
 *  - lever OFF → `stock` rows unchanged: a pure revert to the pre-patch
 *    rhythm, so the boundary refinement never changes the stock counts the
 *    traceSpacingRevert tests pin.
 *
 * The single-spacer-row guarantee holds in both directions without doubling:
 * where the predecessor already paints a trailing blank (event/diff/user are
 * PAINTS_TRAILING_GAP), that trailing blank collapses to 0 under the lever, so
 * the boundary row here is the only spacer at the boundary.
 */
export const boundarySpacerRows = (boundary: boolean, stock: number = 0, compact: boolean = COMPACT_TRACE_SPACING): number =>
  boundary && compact ? 1 : traceSpacerRows(stock, compact)