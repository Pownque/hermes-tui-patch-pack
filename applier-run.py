#!/usr/bin/env python3
"""applier-run.py — ordered runner for the Hermes applier suite.

Drives every per-round applier under appliers/ (next to this runner) in
round order (R00 -> R06) against a target install root (--root).

Discipline (pin-follow / hermes-update-prep):
  * DRY-RUN IS THE DEFAULT. Nothing is written unless --apply is passed.
  * --apply is gated and runs each round apply -> verify; the FIRST failure
    stops the run (fail-loud). A round that cannot reproduce cleanly never
    leaves a half-applied state unreported.
  * Idempotent: re-running an already-applied suite is a no-op (every op
    reports `skip`).
  * Revert-safe: `--revert ROUND` undoes one round (restore backups /
    reverse-apply patches). Backups of every overwritten or deleted file are
    kept under <target-root>/.applier-revert/<round>/ for manual recovery.

Usage:
  python applier-run.py --root <checkout>             # dry-run all rounds (default)
  python applier-run.py --root <checkout> --apply     # apply + verify all rounds
  python applier-run.py --root <checkout> --apply --only R01  # subset (prefix match)
  python applier-run.py --root <checkout> --revert R06        # revert one round
  python applier-run.py --summary-only                 # list rounds + order, do nothing

Verification: point --root at a SCRATCH checkout of the baseline tag
(e.g. a fresh clone of the pinned tag under a scratch directory), never a
checkout you care about, when proving reproduction.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

APPLIERS_DIR = Path(__file__).resolve().parent / "appliers"
sys.path.insert(0, str(APPLIERS_DIR))

from applier_lib import Applier, ApplierError  # noqa: E402


def discover_rounds():
    rounds = []
    for d in sorted(APPLIERS_DIR.iterdir()):
        mf = d / "manifest.json"
        if d.is_dir() and mf.exists():
            try:
                meta = json.loads(mf.read_text(encoding="utf-8"))
                rounds.append((meta.get("order", 999), d.name, meta.get("title", "")))
            except Exception as e:  # noqa: BLE001
                print(f"[WARN] cannot read manifest {mf}: {e}")
    rounds.sort()
    return rounds


def main():
    ap = argparse.ArgumentParser(description="Ordered runner for the Hermes applier suite.")
    ap.add_argument("--root", default=None, help="target install root (a hermes-agent checkout at the pinned tag)")
    ap.add_argument("--apply", action="store_true", help="actually apply (default is DRY-RUN)")
    ap.add_argument("--only", action="append", default=[], help="run only rounds whose name starts with this (repeatable)")
    ap.add_argument("--revert", metavar="ROUND", help="revert a single round and exit")
    ap.add_argument("--summary-only", action="store_true", help="list rounds + order, change nothing")
    ap.add_argument("--no-verify", action="store_true", help="skip verification hooks (apply only)")
    args = ap.parse_args()

    if not args.root and not args.summary_only:
        ap.error("--root is required (point it at a hermes-agent checkout; use --summary-only to just list rounds)")

    rounds = discover_rounds()
    if not rounds:
        print(f"[FAIL] no applier rounds found under {APPLIERS_DIR}")
        sys.exit(1)

    if args.summary_only:
        print(f"Applier suite @ {APPLIERS_DIR}  (root would be {args.root or '<not set>'})")
        for order, name, title in rounds:
            print(f"  {order:2d}  {name:22s} {title}")
        return

    root = Path(args.root)
    if args.revert:
        target = [r for r in rounds if r[1] == args.revert or r[1].startswith(args.revert + "-") or r[1].startswith(args.revert)]
        if len(target) != 1:
            names = ", ".join(r[1] for r in rounds)
            print(f"[FAIL] --revert '{args.revert}' matched {len(target)} rounds (need exactly 1). Rounds: {names}")
            sys.exit(1)
        Applier(APPLIERS_DIR / target[0][1], root).revert()
        return

    mode = "APPLY" if args.apply else "DRY-RUN"
    print(f"=== applier-run  mode={mode}  root={root} ===")
    selected = rounds
    if args.only:
        selected = [r for r in rounds if any(r[1].startswith(p) for p in args.only)]
        if not selected:
            print(f"[FAIL] --only matched no rounds: {args.only}")
            sys.exit(1)

    results = []  # (round, applied, skipped, verify_ok, error)
    for order, name, title in selected:
        rd = APPLIERS_DIR / name
        app = Applier(rd, root, dry_run=not args.apply)
        try:
            plan = app.apply()
            c = plan.counts()
            verify_ok = True
            if args.apply and not args.no_verify:
                verify_ok, _ = app.verify()
            results.append((name, c.get("apply", 0), c.get("skip", 0), verify_ok, None))
            if args.apply and not verify_ok:
                print(f"\n[FAIL-Loud] {name} verification hooks FAILED — stopping (fail-loud).")
                break
        except ApplierError as e:
            print(f"\n{e}")
            print(f"\n[FAIL-Loud] {name} could not reproduce its round cleanly — STOPPING. "
                  f"No further rounds applied. Resolve the anchor/state by hand, then re-run.")
            results.append((name, 0, 0, False, str(e)))
            break
        except Exception as e:  # noqa: BLE001
            print(f"\n[FAIL-Loud] {name} unexpected error: {e}")
            results.append((name, 0, 0, False, str(e)))
            break

    # ---- summary report ----
    print("\n=== SUMMARY REPORT ===")
    tot_apply = tot_skip = 0
    all_ok = True
    for name, applied, skipped, verify_ok, err in results:
        tot_apply += applied
        tot_skip += skipped
        status = "OK" if (verify_ok and not err) else "FAIL"
        if status == "FAIL":
            all_ok = False
        print(f"  [{status}] {name:22s} applied={applied:3d} skipped={skipped:3d} verify={'pass' if verify_ok else 'FAIL'}")
    print(f"  total: {tot_apply} applied, {tot_skip} skipped (idempotent no-ops)")
    print(f"  overall: {'PASS' if all_ok else 'FAIL'}  (mode={mode})")
    if not args.apply:
        print("  NOTE: dry-run wrote nothing. Re-run with --apply to mutate the target root.")
    sys.exit(0 if all_ok else 2)


if __name__ == "__main__":
    main()