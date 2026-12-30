# Visual aids — captions + honesty inventory

Honesty rule for this directory: a real capture is labeled a real capture; renders are
labeled renders; diagrams are labeled diagrams; gaps are flagged, never papered over.

## Inventory

| File | What it is | Honest label |
|------|------------|--------------|
| `agent-tracker-expanded-live.png` | **Live terminal capture** (owner-provided, 2026-12-30) — the patched `AgentTrackerPane` (R02) fully expanded on the gilded skin: active rows plus older completed rows, with the live footer/status bar (R04 family) beneath. The agent rows are display stubs staged for this documentation — task names are real past Archimedes harness rounds, the agents were sleep-holds that did no work; every metric value is a live TUI reading. README hero example #1. | **REAL CAPTURE — live terminal pixels**, gilded skin. Row content staged, as disclosed. |
| `agent-tracker-active-only-live.png` | Same session, active-agents-only mode: the staged rows with live `Elapsed` / `Toks` / `Work` / `ETA` values. README hero example #2. | **REAL CAPTURE — live terminal pixels**, gilded skin. Row content staged, as disclosed. |
| `agent-tracker-collapsed-live.png` | Same session, collapsed viewer: header line (`agents · N active · M old`) + footer bar only. README hero example #3. | **REAL CAPTURE — live terminal pixels**, gilded skin. |
| `agent-tracker-pane-renders.png` | The patched `AgentTrackerPane` (R02) rendered twice — gilded skin palette (top) and stock theme (bottom) — with sample delegation rows (2 running, 1 queued; 2 older completed rows collapse into the `2 old` count). Produced by `tools/render-visual-aids.tsx`: the pane mounted through ui-tui's own `@hermes/ink` `renderSync` (the same tooling the repo's tests use — `ink-testing-library` is not a dependency), raw ANSI captured from the render, converted to an HTML scene sheet, screenshotted. | **RENDER — not a live terminal capture.** Supplementary to the live captures above; still the only gilded-vs-stock palette comparison in the pack. Note the harness-bound columns: `Toks` and `Work` honestly show em-dashes on stock (no child-ledger / token-usage feed); they only fill with the harness present (see `../FEATURE-GATES.md`). |
| `pane-gilded.ansi`, `pane-stock.ansi` | The raw ANSI frames behind the PNG (384 bytes on disk each — 342 rendered characters, UTF-8), verbatim from the same renders. Open in any terminal to see the true colors. | **RENDER — raw ANSI frames**, sample data. |
| `feature-gates.svg` | Two-column diagram: GENERIC (lights up on stock) vs HARNESS-BOUND (inert without a full setup). Hand-authored from `../FEATURE-GATES.md`. | **DIAGRAM — not a screenshot.** |

## Reproducing the renders

```bash
# from an APPLIED checkout (pack installed, ui-tui deps installed):
cp tools/render-visual-aids.tsx <HERMES_CHECKOUT>/ui-tui/scripts/visual/
cd <HERMES_CHECKOUT>/ui-tui
pnpm exec tsx scripts/visual/render-pack-aids.tsx <output-dir>
# -> pane-gilded.ansi, pane-stock.ansi, pack-aids.html (scene sheet)
```

The script seeds the tracker store directly (`$agentTracker.set`) with the same
`row()`/fixture pattern the repo's own `agentTrackerPane.test.tsx` uses, mounts the pane
with `statusBar: 'bottom'` (the pane's visibility gate), and waits the same macrotask
turns the tests wait before capturing.

## Gap status — CLOSED for live captures (2026-12-30)

The release originally shipped no live terminal pixel capture: the repo's visual harness
(`ui-tui/scripts/visual/run.mjs`) takes its screenshots via Electron borrowed from
`apps/desktop`, which is not part of the filtered stock install this pack targets, and no
proven terminal-recording tool was present on the build box (installing new tools was
flagged rather than done).

That gap is now closed by **owner-provided live captures** of the patched gilded TUI — the
three `agent-tracker-*-live.png` rows above, which form the README hero examples (row
content staged as disclosed in each caption). The render/ANSI path below remains as a
supplementary, fully reproducible artifact — and remains the only gilded-vs-stock palette
comparison the pack ships, which a single-skin live capture cannot provide. Per the
publication brief's own guidance: "a gap honestly flagged beats a fake visual" — the gap
was flagged, and the owner then supplied the real thing.

## Candidate asset NOT shipped (flagged for owner)

`archimedes-tui-hero.webp` (website asset, 190 KB) was vision-verified this round before
any use, per the brief. Its actual content: a composited window titled
"archimedes — harness console" showing `scheduler.py status` output, a basalt bench log
table, and a dot-matrix emblem — i.e., **harness-console / scheduler-bench content, not
the patched TUI**, presented as website hero art (window chrome on a light background).
That matches the brief's own exclusion category ("console ones are scheduler/bench
lines, NOT TUI — do not pass off as TUI captures"), so it was NOT shipped as a TUI visual
despite the inventory label calling it a "REAL gilded TUI terminal capture." Flagged for
owner decision: if the owner considers it acceptable as clearly-labeled hero art (not a
TUI capture), it can be added later with that caption; the website repo itself is out of
scope this round.