# Feature gates — the honesty doc

This pack contains two kinds of changes. One kind **lights up on any stock v1.0.7
install**. The other kind is **harness-bound**: the code ships, the gates hold, nothing
crashes — but the feature simply never activates unless you also run a full
Archimedes-style setup (delegation backend, local serving engine, coordinator state, and
similar). A stock user is never implied to get coordinator-system behavior.

![Feature-gate diagram](images/feature-gates.svg)

*(The SVG above is a diagram, not a screenshot.)*

## GENERIC — works on any install

These need no coordinator state, no extra services, no `state.db` extensions. They
render, they gate, and they revert with one word:

- **Wheel-event Ink fork** (R06) — SGR mouse-wheel channel + scroll locking at list
  boundaries in the vendored `hermes-ink` fork.
- **Trace-spacing compression lever** (R05) — `COMPACT_TRACE_SPACING` gate in
  `ui-tui/src/domain/traceSpacing.ts`.
- **Owner-color rendering + gilded skin** (R06 + `skin/gilded.yaml`) — the palette rides
  the upstream `display.skin` mechanism; no patch is required for the skin itself.
- **Child-transcript pretty-render overlay** (R06) — `agentTranscriptOverlay.tsx` +
  `domain/childTranscript.ts`.
- **AgentTrackerPane UI shell** (R02) — the pane component and its render fixes are
  generic. Nuance: the pane renders rows only when the gateway feeds delegation events;
  on stock with no delegation backend the rows never arrive and the pane stays hidden
  (`rows.length === 0` → null). The shell, columns, and clamping logic are all generic.
- **Clamp / queued-ETA render fixes** (R06) — display-side only.
- **Queued-LOCAL one-message-per-turn prompt handling** (R00) — gateway prompt-queue
  behavior for local prompts.

## HARNESS-BOUND — inert without a full setup

The code is present; the gates hold; nothing crashes on stock — the features simply
never activate:

- **Gateway delegation handoff** (R06) — needs the delegation backend that produces
  handoff events.
- **Token-usage rows** (R06) — the tracker's `Toks` column stays `—` on stock; it fills
  only when a child-ledger/token-usage feed exists. (Visible honestly in the README
  render: stock shows em-dashes.)
- **Compression carry wiring** (R03) — compaction lifetime count needs the live-gateway
  carry feed.
- **Engine-TPS poller** (R04) — loopback-gated by design: `_engine_tps_metrics_url()`
  (`tui_gateway/engine_tps.py`) derives the metrics URL from the configured provider's
  `base_url` and returns `None` for cloud providers, so the poller stays quiet and the
  footer segment hides. It lights up only when the configured provider is a loopback
  engine exposing `/metrics`.
- **Pin-follow front-door watcher** (R01) — `PIN_FOLLOW_FRONT_DOOR` gate in
  `ui-tui/src/app/pinFollow.ts`; the watcher behavior needs the coordinator front door.
- **Queue machinery** (R00/R06 gateway queue modules) — batch/hold/admission modules
  activate with the queue backend.
- **`state.db` extensions** — schema extensions used by the harness-bound pieces; stock
  installs neither need nor get them.

## Verified on stock (fresh v1.0.7 scratch clone)

Gate identifiers checked, with the battery evidence in [VERIFICATION.md](VERIFICATION.md):

- `AGENT_TRACKER_ENABLED` — gate constant present and `true` (tracker store); pane stays
  hidden with no delegation feed.
- `PIN_FOLLOW_FRONT_DOOR` — gate constant present; watcher inert without coordinator state.
- `COMPACT_TRACE_SPACING` — lever present; default behavior unchanged on stock.
- `engine_tps` — poller binds idempotently but `_engine_tps_metrics_url()` returns `None`
  off-loopback → quiet on stock/cloud.
- All 8 harness/gateway modules **import cleanly on stock** (no `state.db`, no extensions)
  — inert, not crashing.

That last point is the acceptance criterion that matters: **inert means present-but-quiet,
never broken.**