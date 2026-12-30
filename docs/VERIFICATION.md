# Verification

Two batteries are recorded here: (A) the applier suite's original reproduction
verification, and (B) this round's **stock-install acceptance battery** — the "anyone's
system" gate, run on a fresh scratch clone of upstream hermes-agent at tag `v1.0.7`.

## A. Suite reproduction verification (recorded)

Run against a scratch checkout of pristine `v1.0.7` (fresh clone, detached tag — never a
branch of the source tree):

- **Reproduction — PASS.** `--apply` on scratch → **164/167 byte-identical**, **3
  line-ending-only** (content identical: `gateway-contract.generated.ts`,
  `gateway-contract.openrpc.json`, `test_async_delegation.py` — the source tree held a
  CRLF checkout artifact; the applier reproduces canonical LF), **0 content divergences,
  0 missing**; the WIP deletion (`tests/tui_gateway/test_queue_drain_full_batch.py`)
  reproduced. Per-file report: [appliers/REPRODUCTION-DIFF.md](../appliers/REPRODUCTION-DIFF.md).
- **Idempotency — PASS.** Re-run `--apply` = **0 applied / 66 skipped** (every op a no-op).
- **Live consistency — PASS.** Dry-run against the source tree the suite was derived from
  = **0 applied / 66 skipped**; that tree's `git status` unchanged.
- **Fail-loud — PASS.** A drifted pre-existing file at a copy target → STOP with both
  hashes; a missing/non-unique anchor → STOP. No silent skips, no half-applied states.
- **Revert-safety — PASS.** `--revert R01` deleted the round's new file, restored the
  modified file to v1.0.7 exactly, left other rounds untouched.
- **Verification hooks.** Per round: copy-hash (new files byte-match payload),
  patch-applied (reverse-check clean), grep identifiers (`PIN_FOLLOW_FRONT_DOOR`,
  `AGENT_TRACKER_ENABLED`, `compression_count`, `prefill_avg_ms`,
  `COMPACT_TRACE_SPACING`), absent-hook (`test_queue_drain_full_batch.py` deletion).
  All pass.

## B. Stock-install acceptance battery (this round, 2026-12-29)

**Environment:** Windows 11; fresh clone of upstream `origin` at tag `v1.0.7`
(`364f6582025d4c9c85690e1030924699f175b02d`), detached HEAD, disposable scratch
directory; Node v26.15.1; pnpm 12.15.0 (repo-pinned JS entry — the engine gate refuses
Node 24 and npm); Python 3.14.9. The runner was invoked FROM the pack repo with
`--root <scratch>` (path-agnostic invocation verified).

### a. Apply + fail-loud

- Dry-run: **66 ops detected, nothing written**, exit 0.
- `--apply`: **66/66 applied, 0 skipped** — R00:3, R01:3, R02:12, R03:3, R04:4, R05:3,
  R06:38 — every round `verify=pass`, exit 0.
- Idempotency re-run: **0 applied / 66 skipped**, PASS.
- **Fail-loud drift probe:** appended drift bytes to a copy-target test file →
  `--only R02` → **STOP, exit 2**, printed both hashes (live `51395605a11d` vs payload
  `8dc2c2efa016`) and `No further rounds applied`. Restored the file → re-run: 1 applied
  / 11 skipped, PASS.

### b. De-hardened payloads verified present (applied checkout)

- Owner absolute-path grep: **0 hits** across the applied tree's pack-touched files.
- Hardcoded wheel-debug log path (assessment-flagged): **absent**; the temp-dir-based
  debug path: **present**.
- Owner identifiers: **absent** from shipped content. (One personal-name string exists in
  `tests/tools/test_skills_hub_clawhub.py` — verified **upstream stock fixture**, untouched
  by the pack, not shipped pack content; the pack repo itself sweeps clean.)

### c. ui-tui build + test battery

- `pnpm install --frozen-lockfile --filter 'hermes-tui...'`: **exit 0** (3.4s).
- `pnpm run build:ink`: **exit 0** (`dist/entry-exports.js`, 461.4 kb).
- `pnpm run build` (production TUI bundle via `scripts/build/tui.mjs`): **exit 0**
  (`dist/entry.js`, 4.2 mb).
- `pnpm exec vitest run` (full suite): **304 test files → 299 passed / 4 failed /
  1 skipped; 2905 tests → 2872 passed / 7 failed / 26 skipped**; 21.39s.

**The 7 failures are pre-existing environment-dependent failures, NOT pack regressions.**
Proof (pristine control): the scratch checkout was reset to pristine v1.0.7
(`git checkout -- .` + `git clean -fdq`), rebuilt, and the same 4 failing files re-run →
**the identical 7 failures** (7 failed / 24 passed of 31). The pack was then re-applied
(66/66, PASS) and rebuilt. The failing files:

| File | Failures (environment-dependent) |
|------|----------------------------------|
| `canonicalImages.test.ts` | private-immutable-bytes upload staging |
| `programResume.test.ts` | SIGCONT/foreground re-report; `display.program_resume` off clears record |
| `slashAttachmentRenderer.test.tsx` | journal-unwritable caption/image token; `/queue` text held until journal; failed-attempt queue head claimable |
| `terminalParity.test.ts` | IDE-setup hint detection for VS Code-family terminals |

All four depend on process signals, journal writability, or terminal-family detection —
headless/CI-shaped environments exercise them differently. None is touched by the pack.

### d. Gateway python (stock, no state.db / extensions)

- `py_compile` on all **64** pack-touched `.py` files: **64/64 clean**, exit 0.
- Import smoke on stock (no `state.db`, no harness extensions): **8/8 modules import
  cleanly** — `agent.subagents.front_door_escalation`, `agent.subagents.token_usage`,
  `gateway.run_compression_hold`, `gateway.session_compression_carry`,
  `gateway.session_delegation_handoff`, `tui_gateway.contracts.delegations`,
  `tui_gateway.engine_tps`, `tui_gateway.methods_delegations`. Harness modules are
  **inert, not crashing** — the gates hold.
- **Skipped, with reason:** a full `pytest tests/` run — the disposable scratch clone
  has no project `.venv`/dependencies, and installing the full dev environment was out
  of scope for this battery. Coverage instead: py_compile + import smoke (python side) +
  the full vitest battery (TS side). The update ritual (RUNBOOK Phase 4) is where the
  full pytest run belongs, on a real install.

### e. Harness-inert proof (gate identifiers checked on stock)

- `AGENT_TRACKER_ENABLED` — 20 references; gate constant `true` at
  `ui-tui/src/app/agentTrackerStore.ts:46`; pane renders `null` with no delegation feed
  (`rows.length === 0` → null, `AgentTrackerPane.tsx`).
- `PIN_FOLLOW_FRONT_DOOR` — 9 references; gate at `ui-tui/src/app/pinFollow.ts:44`;
  inert without coordinator front-door state.
- `COMPACT_TRACE_SPACING` — 12 references; lever present, default behavior unchanged.
- `HERMES_PIN_FOLLOW` — 0 references (env-var name not used by the shipped code).
- `engine_tps` — 111 references; poller binds idempotently
  (`_ensure_engine_tps_poller`, `engine_tps.py:326`, via `bind_module` at
  `server.py:1984/1995`, called from `entry.py:381` + `ws.py:981`), but
  `_engine_tps_metrics_url()` (`engine_tps.py:104`) is loopback-gated: cloud providers
  yield `None` → poller quiet → footer segment hidden.

### f. Pin note

The v1.1.2 jump window is a separate migration track. This battery (and this pack
release, tag `pack-v1.0.7-r1`) is pinned to **v1.0.7 only**. No v1.1.x work was attempted.

## Limitations (honest list)

1. Battery ran on **Windows 11 only**. The patch surface is file-level, but the build +
   test battery has not been exercised on Linux/macOS.
2. **No live terminal pixel capture** ships in this release (see
   [images/README.md](images/README.md) for the flagged gap and why). **RESOLVED
   2026-12-30 (post-release):** owner-provided live captures of the patched gilded TUI —
   the three `agent-tracker-*-live.png` files (expanded / active-only / collapsed) — now
   ship as the README hero examples; the original gap write-up is preserved under
   "Gap status" in [images/README.md](images/README.md).
3. Full `pytest` was not run on the scratch clone (no project venv there) — covered by
   py_compile + import smoke + vitest instead.
4. The 7 vitest failures are pre-existing/environment-dependent (proven by pristine
   control), not pack-caused — but they do mean the stock suite is not 100% green in a
   headless Windows environment.