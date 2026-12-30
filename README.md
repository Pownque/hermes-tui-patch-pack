# hermes-tui-patch-pack

An idempotent patch pack that turns a **stock hermes-agent v1.0.7** install into the
gilded/patched TUI experience. Archimedes — a local-first harness built on hermes-agent —
incorporates these interface improvements; **this pack is what makes those interface wins
portable to anyone's install**, provided you meet the requirements below.

![Agent tracker — fully expanded view (live capture)](docs/images/agent-tracker-expanded-live.png)
![Agent tracker — active-agents-only mode (live capture)](docs/images/agent-tracker-active-only-live.png)
![Agent tracker — collapsed header + footer bar (live capture)](docs/images/agent-tracker-collapsed-live.png)

> **What these images show (honesty label):** three *live terminal captures* of the patched
> TUI on the gilded skin — the agent tracker (round R02) fully expanded, in active-agents-only
> mode, and collapsed to its header line, each with the live footer/status bar (R04 family:
> context window, engine TPS, latency) beneath. The agent rows are **display stubs staged for
> this documentation**: their task names are real past rounds of the Archimedes harness, but
> the agents themselves were sleep-holds that did no work. The metric columns (`Elapsed`,
> `Sess`, `Toks`, `Work`, `ETA`) are live values read from the running TUI — on a stock
> install `Toks`/`Work` honestly show em-dashes (no child-ledger / token-usage feed), see
> [docs/FEATURE-GATES.md](docs/FEATURE-GATES.md). Supplementary gilded-vs-stock renders
> (reproducible via [`tools/render-visual-aids.tsx`](tools/render-visual-aids.tsx), raw ANSI
> frames shipped alongside) and the full captioned inventory:
> [docs/images/README.md](docs/images/README.md).

## What's in the pack

| Round | What it adds |
|-------|--------------|
| R00 | local commit — one-message-per-turn for queued LOCAL prompts |
| R01 | pin-follow front-door watcher (harness-bound; inert on stock) |
| R02 | agent-tracker delegation pane + `delegation.list` RPC family |
| R03 | compaction lifetime count + live-gateway carry wiring |
| R04 | footer prefill timer + engine-TPS poller family |
| R05 | trace-spacing compression lever |
| R06 | WIP evolution: gilded theme, owner prompts, queued-ETA, wheel-event Ink fork, transcript overlay, and more |

66 operations (58 new files, 109 modified tracked files, 1 deletion) applied over 7
ordered rounds. The applier engine is dry-run by default, idempotent, fail-loud at drift,
and revert-safe per round. Full semantics: [docs/RUNBOOK.md](docs/RUNBOOK.md).

## Requirements

- **hermes-agent at the pinned tag `v1.0.7`** (commit `364f6582025d4c9c85690e1030924699f175b02d`).
  The pack is pinned to this tag. Newer-tag support (the v1.1.x window) follows a separate
  migration track — do not apply this pack to a different base; the runner will fail loud
  on drift rather than half-apply.
- **Node.js ≥ 26 and pnpm 12.15.0** for the ui-tui build (the repo pins pnpm; npm is
  refused by `engine-strict`). Node 24 will fail the engine gate.
- **Python 3** for the gateway side (patched modules are stdlib-only; verified by
  `py_compile` + import smoke on stock).
- **Windows note (honest limitation):** developed and verified on Windows 11; the patch
  surface is file-level; the build battery ran on Windows only. No cross-platform
  overclaim — if you run Linux/macOS, the file-level patches should apply, but the build
  + test battery has not been exercised there.

## Install (one flow)

```bash
# 1. Get a stock v1.0.7 checkout (fresh clone, detached tag — never a dirty tree):
git clone https://github.com/NousResearch/hermes-agent.git
cd hermes-agent && git checkout v1.0.7

# 2. Dry-run the pack against it (writes NOTHING — shows every planned op):
python /path/to/hermes-tui-patch-pack/applier-run.py --root .

# 3. Apply (gated; idempotent; fail-loud at drift; per-round verify hooks):
python /path/to/hermes-tui-patch-pack/applier-run.py --root . --apply

# 4. Build the TUI:
cd ui-tui
pnpm install --frozen-lockfile
pnpm run build:ink     # ink fork bundle
pnpm run build         # production TUI bundle (dist/entry.js)
```

Then install the gilded skin (optional but recommended — see
[skin/README.md](skin/README.md)): drop `skin/gilded.yaml` into your Hermes home `skins/`
directory and set `display.skin: gilded` in `config.yaml`.

## Verify

```bash
cd ui-tui
pnpm run build:ink
pnpm exec vitest run          # the pack's test surface rides along
```

Recorded verification — both the suite's original reproduction battery and this round's
fresh stock-install acceptance battery (exact counts, what ran vs skipped and why) — is in
[docs/VERIFICATION.md](docs/VERIFICATION.md).

## Revert

One word per feature, or one command per round:

- **Feature gates** (rebuild after flipping): `AGENT_TRACKER_ENABLED` in
  `ui-tui/src/app/agentTrackerStore.ts`, `PIN_FOLLOW_FRONT_DOOR` in
  `ui-tui/src/app/pinFollow.ts`, `COMPACT_TRACE_SPACING` in
  `ui-tui/src/domain/traceSpacing.ts` — set to `false` and the feature goes quiet.
- **Per round:** `python applier-run.py --root <HERMES_CHECKOUT> --revert R06` (or any
  round) restores the base state for that round exactly.

## Docs

- [docs/FEATURE-GATES.md](docs/FEATURE-GATES.md) — what lights up on stock vs what stays
  inert without a full Archimedes-style setup (the honesty doc).
- [docs/RUNBOOK.md](docs/RUNBOOK.md) — install / update / revert on someone else's machine.
- [docs/VERIFICATION.md](docs/VERIFICATION.md) — recorded verification + acceptance battery.
- [docs/images/](docs/images/) — visual aids + captions + honesty inventory.
- [skin/README.md](skin/README.md) — gilded skin install note (mechanism verified against
  upstream v1.0.7).
- [appliers/REPRODUCTION-DIFF.md](appliers/REPRODUCTION-DIFF.md) — file-level diff report
  vs the source tree the suite was derived from.

## License & attribution

MIT, mirroring upstream hermes-agent (Copyright (c) 2025 Nous Research) — see
[LICENSE](LICENSE) (upstream text verbatim, including its Third-Party Credentials and
Fork Notice) and [NOTICE](NOTICE). The patch surface is derivative of hermes-agent v1.0.7;
curation, applier engine, runner, skin packaging, and docs are contributed under the same
MIT terms. Pack curation © 2026 Pownque.