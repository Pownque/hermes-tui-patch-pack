# Reproduction Diff Report — applier suite vs live WIP

Generated 2026-12-29 by the applier-suite consolidation round.

**Method:** scratch checkout `the-internal-applier-suite-verify` (fresh clone, detached at v1.0.7 `364f6582025`) → `applier-run.py --apply` → file-level hash compare vs the live tree `hermes-checkout` (HEAD `5a8174d688` = v1.0.7+1, read-only).

## Result: 164/167 byte-identical, 3 line-ending-only, 0 content divergence, 0 missing

- customization files compared: **167** (109 tracked-modified + 2 tracked-added + 56 untracked)
- WIP deletion reproduced: **yes** (`tests/tui_gateway/test_queue_drain_full_batch.py`)

## Divergences (every one, with reason)

### Line-ending-only (content identical) — NOT a content divergence
- `apps/shared/src/gateway-contract.generated.ts` — live working tree holds CRLF (8320 lines); applier reproduces canonical LF via git-apply (0 CRLF). Reason: these are generated/test files whose live CRLF is a checkout/generation artifact (git warns "CRLF will be replaced by LF the next time Git touches it"). Content is byte-identical modulo line endings.
- `apps/shared/src/gateway-contract.openrpc.json` — live working tree holds CRLF (57729 lines); applier reproduces canonical LF via git-apply (0 CRLF). Reason: these are generated/test files whose live CRLF is a checkout/generation artifact (git warns "CRLF will be replaced by LF the next time Git touches it"). Content is byte-identical modulo line endings.
- `tests/tools/test_async_delegation.py` — live working tree holds CRLF (1334 lines); applier reproduces canonical LF via git-apply (0 CRLF). Reason: these are generated/test files whose live CRLF is a checkout/generation artifact (git warns "CRLF will be replaced by LF the next time Git touches it"). Content is byte-identical modulo line endings.

## Excluded harness artifacts (deliberately NOT reproduced)

- **skills/ relocation** — 294 live deletions. The live tree moved the in-repo `skills/` tree to `the maintainer skills directory` (harness artifact, not customization). The applier suite does not reproduce these deletions; the scratch keeps the v1.0.7 `skills/` tree intact. A naive whole-tree diff would misrepresent the build.
- **`pre-update/` directory + `1400` file** — live untracked debris (pre-update backup dir + a stray file). Not customization; not reproduced.

## Verification hooks (per round, from `applier-run.py --apply`)

- All 7 rounds: copy-hash hooks (new files byte-match payload), patch-applied hooks (reverse-check clean), grep identifier hooks (PIN_FOLLOW_FRONT_DOOR, AGENT_TRACKER_ENABLED, compression_count, prefill_avg_ms, COMPACT_TRACE_SPACING), absent hook (queue-drain test removed). **All hooks pass.**
- Idempotency: re-run `--apply` = 0 applied / 66 skipped (every op a no-op).

## Conclusion

The applier suite reproduces the live tree's patched state **164/167 byte-identical** plus 3 line-ending-only artifacts (content identical). The only non-reproduced surface is the excluded skills/-relocation harness artifact. **Reproduction: PASS.**

## Public-scrub note

This public pack is sanitized for distribution: owner-local absolute paths in
comments/docstrings/simulated fixtures are generalized to neutral tokens, one
debug default is de-hardened (the agent-tracker wheel-debug log now defaults to
the OS temp dir instead of an owner-local scratch path), and internal
conversation numbering in test fixtures is retained as inert data. Those edits
change comment/fixture bytes relative to the private verification record above;
functional code is unchanged. The stock-install battery in
docs/VERIFICATION.md re-proves application on pristine v1.0.7 AFTER the scrub.
