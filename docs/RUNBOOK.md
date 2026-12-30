# Runbook — install / update / revert on someone else's machine

Everything below is path-agnostic: `<HERMES_CHECKOUT>` is your hermes-agent working tree,
`<PACK>` is this repository's checkout. The runner is invoked FROM the pack repo and
targets any checkout via `--root`.

## Requirements matrix

| Component | Requirement | Check |
|-----------|-------------|-------|
| hermes-agent base | tag `v1.0.7` (`364f6582025d`) exactly | `git -C <HERMES_CHECKOUT> describe --tags` → `v1.0.7` |
| Python | 3.x for the gateway (patched modules stdlib-only) | `python --version` |
| Node.js | ≥ 26 for ui-tui build | `node --version` |
| pnpm | 12.15.0 (repo-pinned; npm refused via `engine-strict`) | `pnpm --version` |
| OS | developed + verified on Windows 11; patch surface is file-level; battery ran on Windows only | — |

## Install

```bash
# fresh stock checkout (never apply over a dirty tree)
git clone https://github.com/NousResearch/hermes-agent.git <HERMES_CHECKOUT>
git -C <HERMES_CHECKOUT> checkout v1.0.7

# 1. DRY-RUN (default — writes nothing, prints every planned op + verify plan)
python <PACK>/applier-run.py --root <HERMES_CHECKOUT>

# 2. APPLY (gated; idempotent; fail-loud at drift; per-round verify hooks)
python <PACK>/applier-run.py --root <HERMES_CHECKOUT> --apply

# 3. build + verify
cd <HERMES_CHECKOUT>/ui-tui
pnpm install --frozen-lockfile
pnpm run build:ink
pnpm run build
pnpm exec vitest run

# 4. gilded skin (optional)
cp <PACK>/skin/gilded.yaml "<HERMES_HOME>/skins/gilded.yaml"
# then in <HERMES_HOME>/config.yaml:  display.skin: gilded   (see skin/README.md)
```

`<HERMES_HOME>` defaults to `~/.hermes` (POSIX) or `%LOCALAPPDATA%\hermes` (Windows).

## Fail-loud semantics

- **Dry-run is the default.** Nothing is written until you pass `--apply`.
- **`copy` ops** skip when the destination is byte-identical; **STOP** when it exists with
  different bytes (drift / half-applied tree) — both hashes are printed.
- **`patch` ops** skip when the reverse-check is clean (already applied); **STOP** when the
  forward apply fails (hunk/anchor drift).
- **`anchor` ops** skip when the block is present; **STOP** when the anchor is missing or
  non-unique.
- Any round that cannot reproduce cleanly stops the whole run (`No further rounds
  applied`). There are no silent skips and no half-applied states left unreported.
- Every round carries **verify hooks** (copy-hash, patch reverse-check, grep identifiers)
  that run after apply.

## Update ritual (when upstream moves — v1.0.7 base only)

The pack is a **v1.0.7-based** patch suite. It re-applies cleanly on a fresh v1.0.7 and
acts as a drift-detecting re-application tool when you move bases. Support for newer tags
(the v1.1.x window) follows a separate migration track — this runbook does not cover it.

```bash
# Phase 0 — MIRROR before any update work: export local commits + WIP so they survive
git -C <HERMES_CHECKOUT> format-patch v1.0.7..HEAD -o <MIRROR_DIR>/
git -C <HERMES_CHECKOUT> diff v1.0.7 -- . ":(exclude)skills" > <MIRROR_DIR>/wip-vs-v1.0.7.patch

# Phase 1 — baseline dry-run (writes nothing; confirms the suite matches the current tree)
python <PACK>/applier-run.py --root <HERMES_CHECKOUT>

# Phase 2 — update the checkout (fetch origin --tags, checkout the new tag, rebase/restore
#          WIP per your update process). Then re-apply — DRY-RUN FIRST:
python <PACK>/applier-run.py --root <HERMES_CHECKOUT>
python <PACK>/applier-run.py --root <HERMES_CHECKOUT> --apply

# Phase 3 — if ANY round reports FAIL-Loud (anchor/hunk drift vs the new base):
#   STOP. Resolve that round's drift by hand, regenerate the suite against the new
#   baseline (maintainer tool; needs the source tree it was derived from), then re-run
#   from Phase 2's dry-run:
python <PACK>/appliers/generate_appliers.py

# Phase 4 — verification on the real install:
cd <HERMES_CHECKOUT>/ui-tui && pnpm run build:ink && pnpm exec vitest run
cd <HERMES_CHECKOUT> && <VENV_PYTHON> -m pytest tests/ -q
#   (Windows venv: .venv/Scripts/python — POSIX: .venv/bin/python)

# Phase 5 — restart the gateway. GOTCHA: re-applied patches are inert until the gateway
#          restarts. (The skin palette itself applies live via the gateway skin watcher.)
```

## Revert

- **Per round:** `python <PACK>/applier-run.py --root <HERMES_CHECKOUT> --revert R06`
  (any round id). Deletes files the round added, restores modified files to base exactly,
  leaves other rounds untouched.
- **Per feature (one word + rebuild):** flip the gate constant to `false` and rebuild —
  `AGENT_TRACKER_ENABLED` (`ui-tui/src/app/agentTrackerStore.ts`),
  `PIN_FOLLOW_FRONT_DOOR` (`ui-tui/src/app/pinFollow.ts`),
  `COMPACT_TRACE_SPACING` (`ui-tui/src/domain/traceSpacing.ts`).

## Single-round / utility flags

`--only R02` (subset), `--revert R02` (undo one round), `--summary-only` (list rounds),
`--root <dir>` (target another checkout). Dry-run remains the default in every mode.