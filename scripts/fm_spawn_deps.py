"""Shared hardlink dependency store, hooks, and cache pruning helpers for fm-spawn (P0-3)."""
import json
import os
import re
import shutil
import subprocess
import time


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


LOCKS = ("bun.lock", "bun.lockb", "pnpm-lock.yaml", "package-lock.json", "yarn.lock")

PY_LOCKS = ("uv.lock",)

DEP_NAMES = ("node_modules", ".venv")

SKIP_WALK = {"node_modules", ".git", ".venv", "dist", "build", ".next", ".cache"}

# Owner safety rule 2026-10-23: never symlink a writable node_modules/.venv into a worktree (an install
# there would write through the link into the main checkout). Each worktree gets its OWN dependency
# folders, built from content-addressed shared stores with hard links: bun's global cache, the pnpm
# store, the uv cache. Files are shared on disk; the folders are not.
STORE_ENV = {"UV_LINK_MODE": "hardlink"}

def tool_env(*, deps):
    """Install env: the caller's PATH plus the user tool dirs it lacks (appended, so the caller's tools win)."""
    path = os.environ.get("PATH", "")
    have = set(path.split(":"))
    extra = [d for d in deps.TOOL_DIRS if d not in have and os.path.isdir(d)]
    return {**os.environ, **STORE_ENV, "CI": "1", "PATH": ":".join([p for p in [path] if p] + extra)}

def install_cmd(lock, *, deps):
    return {"bun.lock": ["bun", "install", "--frozen-lockfile", "--backend=hardlink"],
            "bun.lockb": ["bun", "install", "--frozen-lockfile", "--backend=hardlink"],
            "pnpm-lock.yaml": ["pnpm", "install", "--frozen-lockfile", "--package-import-method=hardlink"],
            "package-lock.json": ["npm", "ci", "--prefer-offline"],  # npm has no store; cache only
            "yarn.lock": ["yarn", "install", "--frozen-lockfile"],
            "uv.lock": ["uv", "sync", "--frozen"]}.get(lock)

def main_of(wt, *, deps):
    wl = deps.git(wt, "worktree", "list", "--porcelain").stdout
    return next(l[9:] for l in wl.splitlines() if l.startswith("worktree "))

def lock_of(d, names, *, deps):
    return next((n for n in names if os.path.isfile(os.path.join(d, n))), None)

def lock_roots(tree, names=LOCKS, *, deps):
    """Relative dirs (depth <= 3) of tree that hold a lockfile, outermost first; nested workspace
    packages under a root lock are covered by the root install."""
    out = []
    for cur, dirs, _ in os.walk(tree):
        rel = os.path.relpath(cur, tree)
        if _call(deps, "lock_of", lock_of, cur, names) and not any(rel == r or rel.startswith(r + os.sep) for r in out if r != ".") \
                and not ("." in out and names is LOCKS):
            out.append(rel)
        dirs[:] = [d for d in dirs if d not in SKIP_WALK and not d.startswith(".")]
        if cur.count(os.sep) - tree.count(os.sep) >= 3:
            dirs[:] = []
    return out

def store_install(wt, rel, lock, timeout=900, *, deps):
    cmd = _call(deps, "install_cmd", install_cmd, lock)
    if not cmd:
        return f"{rel}: no store install for {lock}"
    try:
        r = subprocess.run(cmd, cwd=os.path.join(wt, rel), capture_output=True, text=True, timeout=timeout,
                           env=_call(deps, "tool_env", tool_env))
        return f"{rel}: {' '.join(cmd[:2])} exit {r.returncode}" + ("" if r.returncode == 0 else
                                                                   f" ({(r.stderr or r.stdout).strip()[-160:]})")
    except Exception as e:
        return f"{rel}: {' '.join(cmd[:2])} failed ({e})"

def unlink_shared(wt, *, deps):
    """Remove dependency/data symlinks that point outside the worktree. Never follows them."""
    wt, gone = deps.real(wt), []
    for cur, dirs, files in os.walk(wt):
        for n in list(dirs) + files:
            p = os.path.join(cur, n)
            if os.path.islink(p) and n in (*DEP_NAMES, "data", ".cache", "models") and not deps.inside(deps.real(p), wt):
                os.unlink(p)
                gone.append(os.path.relpath(p, wt))
        dirs[:] = [d for d in dirs if d not in SKIP_WALK and not os.path.islink(os.path.join(cur, d))]
    return gone

def share_into(main, wt, install=True, *, deps):
    """Give the worktree its own node_modules/.venv from the shared stores. Returns report lines."""
    main, wt, out = deps.real(main), deps.real(wt), []
    if main == wt:
        return ["main checkout; nothing to share"]
    for rel in _call(deps, "unlink_shared", unlink_shared, wt):
        out.append(f"{rel}: removed writable shared link")
    for rel in _call(deps, "lock_roots", lock_roots, wt):
        lock = _call(deps, "lock_of", lock_of, os.path.join(wt, rel), LOCKS)
        out.append(_call(deps, "store_install", store_install, wt, rel, lock) if install else f"{rel}: would run {' '.join(_call(deps, "install_cmd", install_cmd, lock)[:2])}")
    for rel in _call(deps, "lock_roots", lock_roots, wt, PY_LOCKS):
        out.append(_call(deps, "store_install", store_install, wt, rel, "uv.lock") if install else f"{rel}: would run uv sync (UV_LINK_MODE=hardlink)")
    if _call(deps, "lock_roots", lock_roots, wt) or os.path.isfile(os.path.join(wt, "package.json")):
        out.append(_call(deps, "ensure_hooks", ensure_hooks, wt, install))
    return out or ["no lockfile; nothing to install"]

def share_problem(line, *, deps):
    """True for a share_into report line that means the worktree is not ready (failed install, missing hooks)."""
    return "WARNING" in line or " failed (" in line or bool(re.search(r" exit (?!0\b)\d+", line))

PM_OF_LOCK = {"bun.lock": "bun", "bun.lockb": "bun", "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn"}

def ensure_hooks(wt, install=True, timeout=300, *, deps):
    """A relative core.hooksPath (husky: .husky/_) is per worktree and git-ignored, so only the install's "prepare"
    script creates it. When it is missing, run the root "prepare" once. Returns a report line."""
    hp = deps.git(wt, "config", "core.hooksPath", check=False).stdout.strip()
    if not hp or os.path.isabs(os.path.expanduser(hp)):
        return "hooks: no worktree-relative core.hooksPath"
    if os.path.isdir(os.path.join(wt, hp)):
        return f"hooks: {hp} present"
    try:
        prepare = json.load(open(os.path.join(wt, "package.json"))).get("scripts", {}).get("prepare")
    except Exception:
        prepare = None
    if not prepare:
        return f"hooks: WARNING {hp} missing and no prepare script; git hooks will not run"
    cmd = [PM_OF_LOCK.get(_call(deps, "lock_of", lock_of, wt, LOCKS), "npm"), "run", "prepare"]
    if not install:
        return f"hooks: {hp} missing; would run {' '.join(cmd)}"
    try:
        r = subprocess.run(cmd, cwd=wt, capture_output=True, text=True, timeout=timeout, env=_call(deps, "tool_env", tool_env))
        why = "" if r.returncode == 0 else f" ({(r.stderr or r.stdout).strip()[-160:]})"
    except Exception as e:
        why = f" ({e})"
    if os.path.isdir(os.path.join(wt, hp)):
        return f"hooks: {hp} installed by {' '.join(cmd)}"
    return f"hooks: WARNING {hp} still missing after {' '.join(cmd)}{why}; git hooks will not run"

def run_check(wt, *, deps):
    """Typecheck (or build/test) once after a conversion. Returns a report line."""
    for rel in _call(deps, "lock_roots", lock_roots, wt)[:1]:
        pj = os.path.join(wt, rel, "package.json")
        try:
            scripts = json.load(open(pj)).get("scripts", {})
        except Exception:
            return f"{rel}: no package.json check"
        name = next((n for n in ("typecheck", "build", "test") if n in scripts), None)
        if not name:
            return f"{rel}: no typecheck/build/test script"
        pm = {"bun.lock": "bun", "bun.lockb": "bun", "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn"}.get(
            _call(deps, "lock_of", lock_of, os.path.join(wt, rel), LOCKS), "npm")
        try:
            r = subprocess.run([pm, "run", name], cwd=os.path.join(wt, rel), capture_output=True, text=True, timeout=900)
            return f"{rel}: {pm} run {name} exit {r.returncode}"
        except Exception as e:
            return f"{rel}: {pm} run {name} failed ({e})"
    return "no node check"

def linked_worktrees(root, *, deps):
    """(main, worktree) pairs for every git repo up to 3 levels under root; the main checkout is never yielded."""
    mains, seen = set(), set()
    for cur, dirs, _ in os.walk(root):
        if ".git" in dirs or os.path.isfile(os.path.join(cur, ".git")):
            mains.add(cur)
        dirs[:] = [d for d in dirs if (d not in SKIP_WALK and not d.startswith(".")) or d == ".worktrees"]
        if cur.count(os.sep) - root.count(os.sep) >= 3:
            dirs[:] = []
    for m in sorted(mains):
        try:
            trees = deps.worktrees(m)
        except Exception:
            continue
        if not trees or deps.real(trees[0]["path"]) in seen:
            continue
        seen.add(deps.real(trees[0]["path"]))
        for t in trees[1:]:
            yield trees[0]["path"], deps.real(t["path"])

def share_existing(args, *, deps):
    """Convert idle worktrees: remove writable shared links, reinstall from the shared stores, run a check."""
    all_panes = deps.panes() if not os.environ.get("FM_SPAWN_NO_PANES") else []
    for main_tree, wt in _call(deps, "linked_worktrees", linked_worktrees, args.root):
        if not os.path.isdir(wt) or not any(os.path.lexists(os.path.join(wt, r, "node_modules"))
                                             or os.path.lexists(os.path.join(wt, r, ".venv"))
                                             for r in _call(deps, "lock_roots", lock_roots, wt) + _call(deps, "lock_roots", lock_roots, wt, PY_LOCKS)):
            continue
        if deps.panes_in(wt, all_panes):
            print(f"KEEP (live pane): {wt}")
            continue
        if args.dry_run:
            print(f"DRY would convert: {wt}")
            continue
        lines = _call(deps, "share_into", share_into, main_tree, wt) + [_call(deps, "run_check", run_check, wt)]
        deps.log(f"share-existing {wt}: {'; '.join(lines)}")
        print(f"converted: {wt}\n  " + "\n  ".join(lines))
    return 0

# Card worktree-shared-deps (owner pick 2026-11-10): dependencies are already shared through the stores; the real
# per-worktree disk use is test/build caches inside node_modules (vitest's .vitest-cache, vite's .vite). They are
# rebuilt on the next run, so idle worktrees drop them. Only these folder names; never a symlink; never the main checkout.
CACHE_NAMES = (".vitest-cache", ".vite")

def cache_dirs(wt, *, deps):
    """Cache folders inside the worktree's own node_modules folders (depth <= 4), symlinks excluded."""
    out = []
    for cur, dirs, _ in os.walk(wt):
        if os.path.basename(cur) == "node_modules":
            out += [os.path.join(cur, n) for n in CACHE_NAMES
                    if os.path.isdir(os.path.join(cur, n)) and not os.path.islink(os.path.join(cur, n))]
            dirs[:] = []
            continue
        dirs[:] = [d for d in dirs if (d == "node_modules" or (d not in SKIP_WALK and not d.startswith(".")))
                   and not os.path.islink(os.path.join(cur, d))]
        if cur.count(os.sep) - wt.count(os.sep) >= 4:
            dirs[:] = [d for d in dirs if d == "node_modules"]
    return [p for p in out if deps.inside(deps.real(p), deps.real(wt))]

def tree_stat(p, *, deps):
    """(bytes on disk, newest mtime of the folder or anything in it): vitest rewrites nested files only."""
    n, newest = 0, 0.0
    for cur, dirs, files in os.walk(p):
        for f, is_file in [(d, False) for d in dirs] + [(f, True) for f in files]:
            try:
                st = os.lstat(os.path.join(cur, f))
            except OSError:
                continue
            newest = max(newest, st.st_mtime)
            n += st.st_blocks * 512 if is_file else 0
    try:
        newest = max(newest, os.lstat(p).st_mtime)
    except OSError:
        pass
    return n, newest

def prune_caches(args, *, deps):
    """Remove node_modules/.vitest-cache and .vite in worktrees with no live pane and no write in CACHE_FRESH_S."""
    all_panes = deps.panes() if not os.environ.get("FM_SPAWN_NO_PANES") else []
    total, now = 0, time.time()
    for _, wt in _call(deps, "linked_worktrees", linked_worktrees, args.root):
        found = _call(deps, "cache_dirs", cache_dirs, wt) if os.path.isdir(wt) else []
        if not found:
            continue
        if deps.panes_in(wt, all_panes):
            print(f"KEEP (live pane): {wt}")
            continue
        for c in found:
            size, newest = _call(deps, "tree_stat", tree_stat, c)
            if now - newest < deps.CACHE_FRESH_S:
                print(f"KEEP (written in the last {deps.CACHE_FRESH_S}s): {c}")
                continue
            if args.dry_run:
                print(f"DRY would remove {size / 2**20:.0f}M: {c}")
            else:
                shutil.rmtree(c, ignore_errors=True)
                if os.path.lexists(c):
                    left = _call(deps, "tree_stat", tree_stat, c)[0]
                    print(f"partly removed ({left / 2**20:.0f}M left): {c}")
                    size -= left
                else:
                    print(f"removed {size / 2**20:.0f}M: {c}")
            total += size
    print(f"{'would free' if args.dry_run else 'freed'} {total / 2**30:.2f}G (apparent size of the cache files)")
    if not args.dry_run:
        deps.log(f"prune-caches: freed {total / 2**30:.2f}G")
    return 0

_PURE_EXPORTS = ('LOCKS', 'PY_LOCKS', 'DEP_NAMES', 'SKIP_WALK', 'STORE_ENV', 'PM_OF_LOCK', 'CACHE_NAMES')
_STATEFUL_EXPORTS = ('tool_env', 'install_cmd', 'main_of', 'lock_of', 'lock_roots', 'store_install', 'unlink_shared', 'share_into', 'share_problem', 'ensure_hooks', 'run_check', 'linked_worktrees', 'share_existing', 'cache_dirs', 'tree_stat', 'prune_caches')
