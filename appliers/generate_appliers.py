#!/usr/bin/env python3
"""generate_appliers.py — one-time generator for the applier suite (2026-12-29).

MAINTAINER-SIDE BUILD TOOL — you do NOT need this to install or apply the
pack; the shipped appliers/ directory IS the artifact. Regeneration requires
the maintainer's private attribution maps (_custom_set.json / _attribution.json),
which are not part of the public pack. Point the paths below (env vars) at
your own trees if you regenerate.

Reads the LIVE tree (READ-ONLY) + the attribution map + the v1.0.7 scratch
checkout, and emits per-round applier directories under the appliers/ output dir:

  <round>/manifest.json     ordered operations + verification hooks
  <round>/payload/<files>   live bytes for `copy` ops (new files)
  <round>/patches/<n>.patch per-round git diffs (v1.0.7 -> live) for `patch` ops

Op selection per customization file:
  absent in v1.0.7            -> copy   (new module/test; payload = live bytes)
  present in v1.0.7 (modified)-> patch  (git-apply record; fail-loud at hunk anchor)
  deleted in live             -> delete

This script is a BUILD artifact (rerun only when the suite is regenerated).
It never writes to the live tree.
"""
import json
import os
import re
import shutil
import subprocess
from collections import defaultdict
from pathlib import Path

LIVE = Path(os.environ.get("HERMES_PACK_LIVE_TREE", "<your-hermes-checkout>"))
SCRATCH = Path(os.environ.get("HERMES_PACK_V107_CLONE", "<your-v1.0.7-clone>"))  # clean pinned-tag clone
APPLIERS = Path(os.environ.get("HERMES_PACK_APPLIERS", str(Path(__file__).resolve().parent)))
CACHE = Path(os.environ.get("HERMES_PACK_CACHE", "<your-scratch-cache>"))

CUSTOM = json.load(open(CACHE / "_custom_set.json"))
ATTR = json.load(open(CACHE / "_attribution.json"))

ROUND_ORDER = [
    "R00-local-commit",
    "R01-pin-follow",
    "R02-agent-tracker",
    "R03-compaction",
    "R04-footer-prefill",
    "R05-trace-spacing",
    "R06-wip-evolution",
]

ROUND_TITLE = {
    "R00-local-commit": "local commit 5a8174d688 — one-message-per-turn for queued LOCAL prompts",
    "R01-pin-follow": "pin-follow front-door watcher (Phase A coordinator V3)",
    "R02-agent-tracker": "agent-tracker delegation pane + delegation.list RPC family",
    "R03-compaction": "compaction lifetime count + live-gateway carry wiring",
    "R04-footer-prefill": "footer prefill timer + engine-TPS poller family",
    "R05-trace-spacing": "trace-spacing compression lever",
    "R06-wip-evolution": "WIP evolution beyond the recorded rounds (gilded theme, owner prompts, queued-ETA, failed-metrics, source-fix, harness backend, ui-tui churn)",
}

# verification greps: round -> list of (file, needle, min)
VERIFY_GREP = {
    "R00-local-commit": [],
    "R01-pin-follow": [("ui-tui/src/app/pinFollow.ts", "PIN_FOLLOW_FRONT_DOOR", 1)],
    "R02-agent-tracker": [("ui-tui/src/app/agentTrackerStore.ts", "AGENT_TRACKER_ENABLED", 1)],
    "R03-compaction": [("gateway/session_compression_carry.py", "compression_count", 1)],
    "R04-footer-prefill": [("tui_gateway/engine_tps.py", "prefill_avg_ms", 1)],
    "R05-trace-spacing": [("ui-tui/src/domain/traceSpacing.ts", "COMPACT_TRACE_SPACING", 1)],
    "R06-wip-evolution": [],
}

DELETED = ["tests/tui_gateway/test_queue_drain_full_batch.py"]  # WIP deletion -> R06


def exists_in_v07(rel: str) -> bool:
    return (SCRATCH / rel.replace("/", os.sep)).exists()


def live_bytes(rel: str) -> bytes:
    return (LIVE / rel.replace("/", os.sep)).read_bytes()


def git(*args, binary=False):
    r = subprocess.run(["git", "-C", str(LIVE), *args], capture_output=True)
    return r.stdout if binary else r.stdout.decode("utf-8", "replace")


def main():
    # classify every customization file
    copy_files = defaultdict(list)   # round -> [rel]
    patch_files = defaultdict(list)  # round -> [rel]
    for rel in sorted(set(CUSTOM["tracked_modified"] + CUSTOM["tracked_added"] + CUSTOM["untracked_custom"])):
        rnd = ATTR[rel]
        if exists_in_v07(rel):
            patch_files[rnd].append(rel)
        else:
            copy_files[rnd].append(rel)
    # deletion
    for rel in DELETED:
        patch_files  # noqa
        # delete op handled below

    # regenerate cleanly
    if APPLIERS.exists():
        for name in ROUND_ORDER:
            d = APPLIERS / name
            if d.exists():
                shutil.rmtree(d)
    APPLIERS.mkdir(parents=True, exist_ok=True)

    summary = {}
    for rnd in ROUND_ORDER:
        rdir = APPLIERS / rnd
        (rdir / "payload").mkdir(parents=True, exist_ok=True)
        (rdir / "patches").mkdir(parents=True, exist_ok=True)
        ops = []
        verify = []

        # copy ops (new files) — payload = live bytes
        for rel in copy_files.get(rnd, []):
            pay_rel = f"payload/{rel}"
            pay_path = rdir / pay_rel.replace("/", os.sep)
            pay_path.parent.mkdir(parents=True, exist_ok=True)
            pay_path.write_bytes(live_bytes(rel))
            ops.append({"op": "copy", "src": pay_rel, "dst": rel,
                        "note": f"new file (absent in v1.0.7): {rel}"})
            verify.append({"type": "hash", "dst": rel, "payload": pay_rel})

        # patch ops (modified tracked files) — one combined per-round diff
        mfiles = patch_files.get(rnd, [])
        if mfiles:
            patch_name = f"{rnd.lower()}-modified.patch"
            diff = git("diff", "v1.0.7", "--", *mfiles)
            (rdir / "patches" / patch_name).write_bytes(diff.encode("utf-8"))
            ops.append({"op": "patch", "patch": f"patches/{patch_name}",
                        "note": f"modified tracked files ({len(mfiles)}): git-apply v1.0.7->live"})
            verify.append({"type": "applied", "patch": f"patches/{patch_name}"})

        # delete op (R06 only)
        if rnd == "R06-wip-evolution":
            for rel in DELETED:
                ops.append({"op": "delete", "dst": rel,
                            "note": "WIP deletion: replaced by test_queue_drain_one_at_a_time.py (queue-drain rework)"})
                verify.append({"type": "absent", "dst": rel})

        # verification greps
        for f, needle, mn in VERIFY_GREP.get(rnd, []):
            verify.append({"type": "grep", "file": f, "needle": needle, "min": mn})

        manifest = {
            "round": rnd,
            "title": ROUND_TITLE[rnd],
            "order": ROUND_ORDER.index(rnd),
            "baseline": "v1.0.7 (364f6582025d4c9c85690e1030924699f175b02d)",
            "source": "maintainer working tree @ 2026-12-29 (curated for public release)",
            "operations": ops,
            "verify": verify,
        }
        (rdir / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
        summary[rnd] = {"copy": len(copy_files.get(rnd, [])), "patch_files": len(mfiles),
                        "delete": len(DELETED) if rnd == "R06-wip-evolution" else 0,
                        "ops": len(ops), "verify": len(verify)}

    json.dump(summary, open(CACHE / "_applier_summary.json", "w"), indent=1)
    print("GENERATED applier suite:")
    for rnd in ROUND_ORDER:
        s = summary[rnd]
        print(f"  {rnd}: {s['ops']} ops (copy={s['copy']}, patch_files={s['patch_files']}, delete={s['delete']}), {s['verify']} verify hooks")
    tot_copy = sum(s["copy"] for s in summary.values())
    tot_patch = sum(s["patch_files"] for s in summary.values())
    print(f"TOTAL: copy={tot_copy} patch={tot_patch} delete={len(DELETED)} => {tot_copy+tot_patch+len(DELETED)} files")


if __name__ == "__main__":
    main()