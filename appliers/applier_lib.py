#!/usr/bin/env python3
"""applier_lib.py — generic idempotent applier engine for the Hermes patch suite.

This is the shared engine every per-round applier in the appliers/ directory
is driven by. It implements the pin-follow discipline:

  * apply -> verify -> revert-safe
  * anchor-based, fail-loud-at-anchor (a missing / non-unique / drifted anchor
    STOPS the run with guidance; it never mis-patches and never silently skips)
  * idempotent: re-applying an already-applied round is a no-op
  * --dry-run reports the plan and writes nothing

Operation types (each entry in a round manifest's "operations" list):

  copy    {"op":"copy", "src":"payload/<repo-rel>", "dst":"<repo-rel>", "note":...}
          Copy the payload bytes (captured from the live tree) to dst.
          idempotent: dst already byte-identical -> skip.
          fail-loud:  dst exists with DIFFERENT bytes -> STOP (unexpected state /
                      upstream drift / half-applied tree).
          revert:     new file -> delete; overwritten -> restore backup.

  patch   {"op":"patch", "patch":"patches/<name>.patch", "note":...}
          git-apply a unified diff (v1.0.7 -> live) at the repo root.
          idempotent: patch reverse-applies cleanly -> already applied -> skip.
          fail-loud:  forward apply fails (hunk context / anchor drift) -> STOP.
          revert:     git apply --reverse.

  anchor  {"op":"anchor", "file":"<repo-rel>", "mode":"insert_before|insert_after|replace",
           "anchor":"<unique string>", "replacement":"<string>", "note":...}
          String-anchor edit (the pin-follow model).
          idempotent: replacement already present at the anchor -> skip.
          fail-loud:  anchor missing or non-unique -> STOP with the anchor text.
          revert:     inverse of the mode.

  delete  {"op":"delete", "dst":"<repo-rel>", "note":...}
          Delete dst. idempotent: absent -> skip. revert: restore backup.

Verification hooks (manifest "verify" list), run after apply:
  {"type":"hash",  "dst":..., "payload":"payload/..."}   dst bytes == payload bytes
  {"type":"exists","dst":...}                             dst present
  {"type":"absent","dst":...}                             dst absent
  {"type":"grep",  "file":..., "needle":..., "min":1}     needle count in file >= min
  {"type":"applied","patch":"patches/..."}                patch does NOT reverse-apply
                                                          (i.e. it IS applied)

State layout (paths relative to the repo root holding this engine):
  appliers/<round>/manifest.json
  appliers/<round>/payload/<repo-rel files>   (copy sources)
  appliers/<round>/patches/<name>.patch       (git-apply records)
  <target-root>/.applier-revert/<round>/<...>               (pre-apply backups; created
                                                             only when an op overwrites or
                                                             deletes an existing file)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
def _read_bytes(p: Path) -> bytes:
    return p.read_bytes()


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _rel(root: Path, p: Path) -> str:
    return p.relative_to(root).as_posix()


class ApplierError(Exception):
    """Fail-loud: an anchor drifted, an op hit unexpected state, or a verify hook failed."""


class Plan:
    """Collects per-op decisions for dry-run reporting and real execution."""

    def __init__(self):
        self.rows = []  # (op_label, decision, detail)

    def add(self, label, decision, detail=""):
        self.rows.append((label, decision, detail))

    def counts(self):
        c = {}
        for _, d, _ in self.rows:
            c[d] = c.get(d, 0) + 1
        return c


# --------------------------------------------------------------------------- #
# engine
# --------------------------------------------------------------------------- #
class Applier:
    def __init__(self, round_dir: Path, root: Path, dry_run: bool = False, revert: bool = False):
        self.round_dir = round_dir
        self.root = root
        self.dry_run = dry_run
        # NOTE: no self.revert attribute — `revert` is the action METHOD below; a bool
        # attribute of the same name would shadow it and break app.revert().
        manifest_path = round_dir / "manifest.json"
        if not manifest_path.exists():
            raise ApplierError(f"manifest not found: {manifest_path}")
        self.manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.round = self.manifest.get("round", round_dir.name)
        self.state_dir = root / ".applier-revert" / self.round

    # -- path helpers ---------------------------------------------------- #
    def _abs(self, rel: str) -> Path:
        return self.root / rel.replace("/", os.sep)

    def _payload(self, rel: str) -> Path:
        return self.round_dir / rel.replace("/", os.sep)

    def _backup(self, rel: str) -> Path:
        return self.state_dir / rel.replace("/", os.sep)

    # -- idempotency / anchor primitives --------------------------------- #
    def _already_applied_patch(self, patch_rel: str) -> bool:
        """True if the patch reverse-applies cleanly (=> it is already applied)."""
        patch_path = self._payload(patch_rel)
        r = subprocess.run(
            ["git", "-C", str(self.root), "apply", "--reverse", "--check", str(patch_path)],
            capture_output=True, text=True,
        )
        return r.returncode == 0

    def _can_apply_patch(self, patch_rel: str):
        """Returns (ok, stderr): whether the patch forward-applies cleanly."""
        patch_path = self._payload(patch_rel)
        r = subprocess.run(
            ["git", "-C", str(self.root), "apply", "--check", str(patch_path)],
            capture_output=True, text=True,
        )
        return r.returncode == 0, r.stderr

    # -- operations ------------------------------------------------------ #
    def _op_copy(self, spec, plan: Plan):
        src_rel, dst_rel = spec["src"], spec["dst"]
        src = self._payload(src_rel)
        dst = self._abs(dst_rel)
        if not src.exists():
            raise ApplierError(f"[{self.round}] copy source missing: {src}")
        src_bytes = _read_bytes(src)
        label = f"copy {dst_rel}"
        if dst.exists():
            if _read_bytes(dst) == src_bytes:
                plan.add(label, "skip", "already byte-identical")
                return
            # unexpected different content -> fail loud (never clobber blindly)
            raise ApplierError(
                f"[{self.round}] FAIL-LOUD copy {dst_rel}: target exists with DIFFERENT bytes "
                f"(live sha {_sha(_read_bytes(dst))[:12]} vs payload sha {_sha(src_bytes)[:12]}). "
                f"Unexpected state / upstream drift / half-applied tree. Resolve by hand, re-run."
            )
        plan.add(label, "apply", "new file from payload")
        if self.dry_run:
            return
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(src_bytes)

    def _op_patch(self, spec, plan: Plan):
        patch_rel = spec["patch"]
        label = f"patch {patch_rel}"
        if self._already_applied_patch(patch_rel):
            plan.add(label, "skip", "already applied (reverse-check clean)")
            return
        ok, err = self._can_apply_patch(patch_rel)
        if not ok:
            raise ApplierError(
                f"[{self.round}] FAIL-LOUD patch {patch_rel}: forward apply fails (anchor/hunk drift).\n"
                f"git apply --check stderr:\n{err.strip()[:1500]}"
            )
        plan.add(label, "apply", "git-apply forward")
        if self.dry_run:
            return
        r = subprocess.run(
            ["git", "-C", str(self.root), "apply", str(self._payload(patch_rel))],
            capture_output=True, text=True,
        )
        if r.returncode != 0:
            raise ApplierError(f"[{self.round}] FAIL-LOUD patch {patch_rel} apply failed:\n{r.stderr.strip()[:1500]}")

    def _op_anchor(self, spec, plan: Plan):
        file_rel = spec["file"]
        mode = spec.get("mode", "insert_before")
        anchor = spec["anchor"]
        replacement = spec["replacement"]
        path = self._abs(file_rel)
        label = f"anchor {file_rel} ({mode})"
        if not path.exists():
            raise ApplierError(f"[{self.round}] FAIL-LOUD anchor {file_rel}: target file missing.")
        text = path.read_text(encoding="utf-8")
        n = text.count(anchor)
        # idempotent: replacement already present right at/around the anchor
        if mode == "replace":
            if replacement in text and anchor not in text:
                plan.add(label, "skip", "replacement already present")
                return
        else:
            # inserted block already there?
            probe = (replacement + anchor) if mode == "insert_before" else (anchor + replacement)
            if probe in text:
                plan.add(label, "skip", "inserted block already present")
                return
        if n == 0:
            raise ApplierError(
                f"[{self.round}] FAIL-LOUD anchor {file_rel}: anchor NOT FOUND (upstream drift?). "
                f"Looked for:\n{anchor!r}"
            )
        if n > 1:
            raise ApplierError(
                f"[{self.round}] FAIL-LOUD anchor {file_rel}: anchor NOT UNIQUE ({n} occurrences). "
                f"Disambiguate by hand, re-run.\nAnchor:\n{anchor!r}"
            )
        if mode == "insert_before":
            new = text.replace(anchor, replacement + anchor, 1)
        elif mode == "insert_after":
            new = text.replace(anchor, anchor + replacement, 1)
        elif mode == "replace":
            new = text.replace(anchor, replacement, 1)
        else:
            raise ApplierError(f"[{self.round}] unknown anchor mode {mode!r}")
        plan.add(label, "apply", f"{mode} at unique anchor")
        if self.dry_run:
            return
        path.write_text(new, encoding="utf-8", newline="\n")

    def _op_delete(self, spec, plan: Plan):
        dst_rel = spec["dst"]
        dst = self._abs(dst_rel)
        label = f"delete {dst_rel}"
        if not dst.exists():
            plan.add(label, "skip", "already absent")
            return
        plan.add(label, "apply", "remove file")
        if self.dry_run:
            return
        self._backup(dst_rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(dst, self._backup(dst_rel))
        dst.unlink()

    # -- revert ---------------------------------------------------------- #
    def _revert_op(self, spec):
        op = spec["op"]
        if op == "copy":
            dst = self._abs(spec["dst"])
            bak = self._backup(spec["dst"])
            if bak.exists():
                shutil.copyfile(bak, dst)  # was an overwrite -> restore
            elif dst.exists():
                dst.unlink()  # was a new file -> remove
        elif op == "patch":
            subprocess.run(
                ["git", "-C", str(self.root), "apply", "--reverse", str(self._payload(spec["patch"]))],
                capture_output=True, text=True,
            )
        elif op == "delete":
            bak = self._backup(spec["dst"])
            dst = self._abs(spec["dst"])
            if bak.exists():
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(bak, dst)
        elif op == "anchor":
            # inverse: remove the replacement block (best-effort; anchor ops are rare here)
            path = self._abs(spec["file"])
            if path.exists():
                t = path.read_text(encoding="utf-8")
                mode = spec.get("mode", "insert_before")
                rep, anc = spec["replacement"], spec["anchor"]
                probe = (rep + anc) if mode == "insert_before" else (anc + rep)
                if probe in t:
                    t = t.replace(probe, anc if mode == "insert_before" else rep, 1) if mode == "insert_before" else t.replace(probe, anc, 1)
                    path.write_text(t, encoding="utf-8", newline="\n")

    def revert(self):
        print(f"[{self.round}] REVERT")
        for spec in reversed(self.manifest.get("operations", [])):
            self._revert_op(spec)
            print(f"   reverted {spec['op']} {spec.get('dst') or spec.get('file') or spec.get('patch')}")

    # -- apply ----------------------------------------------------------- #
    def apply(self):
        ops = self.manifest.get("operations", [])
        mode = "DRY-RUN" if self.dry_run else "APPLY"
        print(f"[{self.round}] {self.manifest.get('title','')}  ({mode}, root={self.root})")
        plan = Plan()
        for spec in ops:
            op = spec["op"]
            note = spec.get("note", "")
            if op == "copy":
                self._op_copy(spec, plan)
            elif op == "patch":
                self._op_patch(spec, plan)
            elif op == "anchor":
                self._op_anchor(spec, plan)
            elif op == "delete":
                self._op_delete(spec, plan)
            else:
                raise ApplierError(f"[{self.round}] unknown op {op!r}")
        for label, decision, detail in plan.rows:
            print(f"   [{decision:5}] {label}" + (f" — {detail}" if detail else ""))
        c = plan.counts()
        print(f"[{self.round}] ops: {c.get('apply',0)} applied, {c.get('skip',0)} skipped (idempotent)")
        return plan

    # -- verify ---------------------------------------------------------- #
    def verify(self):
        results = []
        for hook in self.manifest.get("verify", []):
            t = hook["type"]
            try:
                if t == "hash":
                    dst = self._abs(hook["dst"])
                    pay = self._payload(hook["payload"])
                    if not dst.exists():
                        results.append((hook, False, "dst missing"))
                    elif _read_bytes(dst) != _read_bytes(pay):
                        results.append((hook, False, "hash mismatch"))
                    else:
                        results.append((hook, True, "bytes match payload"))
                elif t == "exists":
                    results.append((hook, self._abs(hook["dst"]).exists(), "present" if self._abs(hook["dst"]).exists() else "absent"))
                elif t == "absent":
                    results.append((hook, not self._abs(hook["dst"]).exists(), "absent"))
                elif t == "grep":
                    f = self._abs(hook["file"])
                    txt = f.read_text(encoding="utf-8", errors="replace") if f.exists() else ""
                    cnt = txt.count(hook["needle"])
                    ok = cnt >= hook.get("min", 1)
                    results.append((hook, ok, f"'{hook['needle']}' x{cnt}"))
                elif t == "applied":
                    # patch IS applied <=> reverse-check SUCCEEDS (rc==0)
                    applied = self._already_applied_patch(hook["patch"])
                    results.append((hook, applied,
                                    "reverse-check clean => applied" if applied
                                    else "reverse-check fails => NOT applied"))
                else:
                    results.append((hook, False, f"unknown hook type {t}"))
            except Exception as e:  # noqa: BLE001
                results.append((hook, False, f"error: {e}"))
        n_ok = sum(1 for _, ok, _ in results if ok)
        print(f"[{self.round}] verify: {n_ok}/{len(results)} hooks pass")
        for hook, ok, detail in results:
            if not ok:
                print(f"   [FAIL] {hook} — {detail}")
        return all(ok for _, ok, _ in results), results


# --------------------------------------------------------------------------- #
# CLI for a single applier
# --------------------------------------------------------------------------- #
def main():
    ap = argparse.ArgumentParser(description="Run one applier round.")
    ap.add_argument("--round", required=True, help="applier round dir name under appliers/")
    ap.add_argument("--root", required=True, help="target install root (a hermes-agent checkout at the pinned tag)")
    ap.add_argument("--dry-run", action="store_true", help="report the plan, write nothing")
    ap.add_argument("--apply", action="store_true", help="actually apply (default is dry-run unless --apply)")
    ap.add_argument("--revert", action="store_true", help="revert this round")
    ap.add_argument("--no-verify", action="store_true", help="skip verification hooks")
    args = ap.parse_args()

    round_dir = HERE / args.round
    if not round_dir.is_dir():
        print(f"[FAIL] applier round not found: {round_dir}")
        sys.exit(1)
    root = Path(args.root)
    if not (root / "ui-tui").exists() and not (root / ".git").exists():
        print(f"[FAIL] root does not look like a hermes-agent install: {root}")
        sys.exit(1)

    app = Applier(round_dir, root, dry_run=not args.apply and not args.revert, revert=args.revert)
    if args.revert:
        app.revert()
        return
    app.apply()
    if not args.no_verify and args.apply:
        ok, _ = app.verify()
        if not ok:
            print(f"[FAIL] {args.round} verification hooks failed")
            sys.exit(2)


if __name__ == "__main__":
    main()