#!/usr/bin/env python3
"""Rename the old tracker names (fm, firstmate) to the new ones (mc, chief). Card chief-internal-rename.

  mc_rename.py apply [--root DIR] [--dry-run]   rewrite the tracked files and move files with an old name
  mc_rename.py check [--root DIR]               fail (exit 1) on an old name outside the allowlist (CI guard)
  mc_rename.py text < in > out                  rewrite text from stdin (instructions, task files)
  mc_rename.py port <rename-commit>             carry the rename over to the current branch (see `port`)

Rules: fm-x -> mc-x, fm_x -> mc_x, FM_X -> MC_X, fmX -> mcX, FmX -> McX, the command `fm` -> `mc`;
firstmate-<tool> -> mc-<tool>, every other firstmate -> chief (FIRSTMATE_X -> CHIEF_X, visible text "Chief").

Kept as they are: history (HISTORY_PATHS), ids of old cards (mc-rename-history-ids.txt), lines with the marker
`old-name-ok`; and an old name directly before its new name in a reader that accepts both (firstmate|chief, fm|mc).
The rewrite is idempotent: a second run changes nothing."""

from __future__ import annotations

import argparse
import contextlib
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.realpath(__file__))
IDS_FILE = "scripts/mc-rename-history-ids.txt"
ALLOW_FILE = "scripts/mc-rename-allow.txt"  # `path<TAB>regex` rows: old names that stay in a live file, with a reason
MARKER = "old-name-ok"
SELF = {"scripts/mc_rename.py", "scripts/test_mc_rename.py", "scripts/mc-old-names.txt", IDS_FILE, ALLOW_FILE}

# Design records and evidence of finished jobs. Live docs are docs/*.md, so only sub-folders of docs are history.
HISTORY_PATHS = re.compile(r"^docs/(?!router/|architecture/)[^/]+/|^graphify-out/|^CHANGELOG")

TOOLS = (
    "dashboard-deploy|dashboard-sync|dashboard|tests|sweep|front-systemctl|front|trailbase|index|dbsync|refresh|"
    "running|land|handoff|map|ux-v2|v4-preview"
)
# Start of a word. The letter of an escape (\bfm, \nfm) is no part of the word.
_B = r"(?:(?<![A-Za-z0-9])|(?<=\\[bnt]))"
RULES: list[tuple[re.Pattern[str], str]] = [
    # firstmate: tools first, then names in identifiers, then prose
    (re.compile(rf"\bfirstmate-({TOOLS})(?![a-z0-9])"), r"mc-\1"),
    (re.compile(rf"\bomp-firstmate-dashboard\b"), "omp-mc-dashboard"),
    (re.compile(rf"\bfirstmate_({TOOLS.replace('-', '_')})(?![a-z0-9])"), r"mc_\1"),
    (re.compile(r"FIRSTMATE(?=_)|(?<=_)FIRSTMATE"), "CHIEF"),
    (re.compile(r"FIRSTMATE"), "Chief"),
    (re.compile(r"FirstMate|Firstmate|\bFirst[ -][Mm]ate\b"), "Chief"),
    (re.compile(r"\bfirst mate\b|\bfirst-mate\b|firstmate|firstMate"), "chief"),
    # fm
    (re.compile(_B + r"FM(?=_)"), "MC"),
    (re.compile(_B + r"FM(?![A-Za-z0-9])"), "MC"),
    (re.compile(_B + r"fm(?=[-_][A-Za-z0-9*<{$%])"), "mc"),
    (re.compile(_B + r"fm(?=[A-Z])"), "mc"),
    (re.compile(_B + r"fm(?![A-Za-z0-9])"), "mc"),
    # glued names; fmdb-sync.py is a file of the dashboard repo and changes with it
    (re.compile(r"(?:(?<![A-Za-z0-9])|(?<=old_))fm(?=(?:dir|run|guard|clean|spawn|system|log|history|pane|ch|r|bw|b|a|s|[0-4])(?![a-z0-9]))"), "mc"),
    (re.compile(_B + r"FM(?=(?:DIR|BOAT|JW|[0-4])(?![A-Z0-9]))"), "MC"),
    (re.compile(r"(?<=[a-z0-9])Fm(?![a-z])"), "Mc"),
    (re.compile(_B + r"Fm(?![a-z])"), "Mc"),
    (re.compile(r"(?<=[a-z0-9])FM(?=[A-Z][a-z])"), "MC"),
]
HASH = re.compile(r"\bsha(?:256|384|512)-[A-Za-z0-9+/=]+")  # package hashes in lock files can hold "Fm"
OLD = re.compile(r"[Ff]irst[ _-]?[Mm]ate|FIRSTMATE|FM|Fm|fm")  # only a speed gate: RULES decide
# A reader that accepts both names writes them side by side, old name first: fm|mc, "fm-spawn", "mc-spawn",
# (?:firstmate|chief). The old name stays there.
_SEP = r"""(?:\\b)?["'`)\\/]*\s*(?:\|\|?|,|/)[\s"'`(?:\\/]*"""
LETTERS = re.compile(r"\[\^?fm\]")  # a character class, no name
BOTH = re.compile(rf"(?:first[ -]?mate(?={_SEP}chief\b)|{_B}fm(?:[-_:.][\w:.-]*)?(?={_SEP}mc(?![a-z0-9])))", re.I)


def load_ids(root: str) -> re.Pattern[str] | None:
    try:
        with open(os.path.join(root, IDS_FILE), encoding="utf-8") as f:
            ids = [l.strip() for l in f if l.strip() and l[0] != "#"]
    except FileNotFoundError:
        return None
    ids.sort(key=len, reverse=True)
    return re.compile(r"(?<![A-Za-z0-9-])(?:" + "|".join(map(re.escape, ids)) + r")(?![A-Za-z0-9]|-[a-z0-9])") if ids else None


def load_allow(root: str) -> list[tuple[re.Pattern[str], re.Pattern[str]]]:
    rows = []
    try:
        with open(os.path.join(root, ALLOW_FILE), encoding="utf-8") as f:
            for l in f:
                if l.strip() and not l.startswith("#"):
                    path, rx = l.rstrip("\n").split("\t")[:2]
                    rows.append((re.compile(path), re.compile(rx)))
    except FileNotFoundError:
        pass
    return rows


def rewrite_line(line: str, ids: re.Pattern[str] | None, keep: list[re.Pattern[str]] = []) -> str:
    if not OLD.search(line) or MARKER in line or "\x00" in line:  # NUL marks the kept parts below; a line that has one never ended
        return line
    held: list[str] = []

    def hold(m: re.Match[str]) -> str:
        held.append(m.group(0))
        return f"\x00{len(held) - 1}\x00"

    for rx in [HASH] + ([ids] if ids else []) + keep + [BOTH, LETTERS]:
        line = rx.sub(hold, line)
    for rx, new in RULES:
        line = rx.sub(new, line)
    while "\x00" in line:  # a kept part may sit inside another kept part
        line = re.sub(r"\x00(\d+)\x00", lambda m: held[int(m.group(1))], line)
    return line


def rewrite(text: str, ids: re.Pattern[str] | None, keep: list[re.Pattern[str]] = []) -> str:
    return "".join(rewrite_line(l, ids, keep) for l in text.splitlines(keepends=True))


def new_path(path: str, ids: re.Pattern[str] | None) -> str:
    return rewrite(path, ids)


def git(root: str, *args: str, **kw) -> str:
    return subprocess.run(["git", "-C", root, *args], check=True, capture_output=True, text=True, **kw).stdout


def tracked(root: str) -> list[str]:
    return [p for p in git(root, "ls-files", "-z").split("\0") if p and p not in SELF and not HISTORY_PATHS.match(p)]


def read(path: str) -> str | None:
    if os.path.islink(path) or not os.path.isfile(path):
        return None
    with open(path, "rb") as f:
        data = f.read()
    if b"\0" in data:
        return None
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def plan(root: str):
    """(path, new path, new text or None) for each tracked file that changes."""
    ids, allow = load_ids(root), load_allow(root)
    for p in tracked(root):
        full = os.path.join(root, p)
        keep = [rx for path, rx in allow if path.search(p)]
        text = read(full)
        out = rewrite(text, ids, keep) if text is not None else None
        np = p if any(rx.search(p) for path, rx in allow if path.pattern == "@path") else new_path(p, ids)
        if np != p or (out is not None and out != text):
            yield p, np, out if out != text else None


def apply(root: str, dry: bool) -> int:
    changed = moved = 0
    for p, np, out in list(plan(root)):
        full, nfull = os.path.join(root, p), os.path.join(root, np)
        if np != p and os.path.lexists(nfull):
            sys.exit(f"mc_rename: {p} -> {np}: the new name exists")
        if out is not None:
            changed += 1
            if not dry:
                with open(full, "w", encoding="utf-8", newline="") as f:
                    f.write(out)
        if np != p:
            moved += 1
            if not dry:
                os.makedirs(os.path.dirname(nfull) or ".", exist_ok=True)
                git(root, "mv", p, np)
                with contextlib.suppress(OSError):  # not empty
                    os.removedirs(os.path.dirname(full))
        if not dry and os.path.islink(nfull):
            to = os.readlink(nfull)
            nto = rewrite(to, load_ids(root))
            if nto != to:
                os.unlink(nfull)
                os.symlink(nto, nfull)
    print(f"{changed} files rewritten, {moved} files moved{' (dry run)' if dry else ''}")
    return 0


def check(root: str) -> int:
    ids, allow = load_ids(root), load_allow(root)
    bad = 0
    for p, np, out in plan(root):
        if np != p:
            print(f"{p}: file name uses an old name; use {np}")
            bad += 1
        if out is not None:
            old = (read(os.path.join(root, p)) or "").splitlines()
            for n, (a, b) in enumerate(zip(old, out.splitlines()), 1):
                if a != b:
                    bad += 1
                    print(f"{p}:{n}: old name: {a.strip()[:140]}")
    if bad:
        print(
            f"\n{bad} old names (fm / firstmate). Use mc-<tool>, MC_<VAR>, chief. Run scripts/mc_rename.py apply, or "
            f"mark a line that must read old data with `{MARKER}: <reason>`."
        )
    return 1 if bad else 0


def port(root: str, commit: str) -> int:
    """Carry the rename over to a branch made before it, without a conflict per renamed line.

    1. Check that the rename commit is the pure output of `apply` on its parent; else stop.
    2. Merge that parent into the branch (a normal merge; stop on a conflict).
    3. Rewrite the branch with the same rules, and record a merge with the rename commit that keeps the rewritten tree.
    The tree is right because rename commit = apply(parent) and branch = apply(parent + branch work). Later commits of
    main then merge as usual. Untracked files are not touched."""
    if git(root, "status", "--porcelain", "--untracked-files=no").strip():
        sys.exit("mc_rename: commit your changes first")
    commit = git(root, "rev-parse", "--verify", commit + "^{commit}").strip()
    if subprocess.run(["git", "-C", root, "merge-base", "--is-ancestor", commit, "HEAD"]).returncode == 0:
        print("mc_rename: this branch already has the rename; nothing to do")
        return 0
    parent = git(root, "rev-parse", f"{commit}^1").strip()
    if _applied_tree(root, parent, commit) != git(root, "rev-parse", f"{commit}^{{tree}}").strip():
        sys.exit(f"mc_rename: {commit[:12]} is not the pure output of `apply` on its parent; port would lose the hand edits")
    if subprocess.run(["git", "-C", root, "merge", "--no-edit", parent]).returncode:
        sys.exit("mc_rename: solve the merge conflicts, commit, then run port again")
    tree = _applied_tree(root, git(root, "rev-parse", "HEAD").strip(), commit)
    msg = f"Merge the mc rename {commit[:12]} (scripts/mc_rename.py port)"
    new = git(root, "commit-tree", tree, "-p", "HEAD", "-p", commit, "-m", msg).strip()
    git(root, "merge", "--ff-only", new)
    print(f"ported: {new[:12]}; now run: git merge origin/main, then the tests")
    return 0


def _applied_tree(root: str, base: str, commit: str) -> str:
    """Tree of `apply` on `base`, with the rows of the id and allow lists of `base` and of the rename commit. Works in a
    temporary worktree."""
    with tempfile.TemporaryDirectory(prefix="mc-rename-") as tmp:
        wt = os.path.join(tmp, "wt")
        git(root, "worktree", "add", "-q", "--detach", wt, base)
        try:
            for f in (IDS_FILE, ALLOW_FILE):
                r = subprocess.run(["git", "-C", root, "show", f"{commit}:{f}"], capture_output=True, text=True)
                have = read(os.path.join(wt, f)) or ""
                rows = [l for l in r.stdout.splitlines() if l not in have.splitlines()] if r.returncode == 0 else []
                if rows:
                    os.makedirs(os.path.dirname(os.path.join(wt, f)), exist_ok=True)
                    with open(os.path.join(wt, f), "w", encoding="utf-8") as fh:
                        fh.write((r.stdout if not have else have.rstrip("\n") + "\n" + "\n".join(rows) + "\n"))
            apply(wt, False)
            git(wt, "add", "-A")
            return git(wt, "write-tree").strip()
        finally:
            git(root, "worktree", "remove", "--force", wt)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=["apply", "check", "text", "port"])
    ap.add_argument("commit", nargs="?")
    ap.add_argument("--root", help="default: this checkout; for `port` the checkout of the current folder")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    if not a.root:
        a.root = git(".", "rev-parse", "--show-toplevel").strip() if a.cmd == "port" else os.path.dirname(HERE)
    if a.cmd == "text":
        sys.stdout.write(rewrite(sys.stdin.read(), load_ids(a.root)))
        return 0
    if a.cmd == "port":
        return port(a.root, a.commit or ap.error("port needs the rename commit"))
    return apply(a.root, a.dry_run) if a.cmd == "apply" else check(a.root)


if __name__ == "__main__":
    sys.exit(main())
