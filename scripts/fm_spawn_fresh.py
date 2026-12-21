"""Fresh-attempt tracking, keep-tests copy, and counterfactual brief helpers for fm-spawn (P0-3)."""
import fcntl
import json
import os
import re
import subprocess
import time


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


class FreshAttemptError(RuntimeError):
    def __init__(self, rc, message):
        super().__init__(message)
        self.rc = rc

def fresh_attempt_disabled(env=None, *, deps):
    e = os.environ if env is None else env
    return str(e.get("FM_FRESH_ATTEMPT", "1")).strip().lower() in ("0", "off", "false", "no")

def fresh_attempts_path(*, deps):
    return os.path.join(deps.STATE, "fresh-attempts.json")

def _fresh_attempts_write_unlocked(path, data, *, deps):
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=1, ensure_ascii=False)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)

def fresh_attempts_read(card, *, deps):
    data = deps._json(_call(deps, "fresh_attempts_path", fresh_attempts_path), {})
    rows = data.get(card) if isinstance(data, dict) else []
    return list(rows) if isinstance(rows, list) else []

def fresh_attempts_reserve(card, entry, *, deps):
    """Atomically check FRESH_ATTEMPT_CAP under flock and reserve the next slot. Returns (attempt_num, token)."""
    os.makedirs(deps.STATE, exist_ok=True)
    path = _call(deps, "fresh_attempts_path", fresh_attempts_path)
    token = f"{os.getpid()}-{time.time_ns()}"
    with open(path + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        data = deps._json(path, {})
        if not isinstance(data, dict):
            data = {}
        rows = list(data.get(card) or []) if isinstance(data.get(card), list) else []
        if len(rows) >= deps.FRESH_ATTEMPT_CAP:
            prev = ", ".join(str(r.get("branch") or "?") for r in rows)
            raise FreshAttemptError(
                deps.EXIT_FRESH_CAP,
                f"fm-spawn: refused: card {card} reached the fresh-attempt cap ({deps.FRESH_ATTEMPT_CAP}/{deps.FRESH_ATTEMPT_CAP}; "
                f"prior fresh branches: {prev}). Escalate or re-scope instead of a 3rd fresh attempt.",
            )
        attempt_num = len(rows) + 1
        rows.append({**entry, "attempt": attempt_num, "_token": token, "pending": True})
        data[card] = rows
        _call(deps, "_fresh_attempts_write_unlocked", _fresh_attempts_write_unlocked, path, data)
    return attempt_num, token

def _release_active_fresh(*, deps):
    pass  # bound via deps
    cur = deps._ACTIVE_FRESH
    deps._ACTIVE_FRESH = None
    if cur:
        try:
            _call(deps, "fresh_attempts_release", fresh_attempts_release, cur[0], cur[1])
        except Exception:
            pass

def fresh_attempts_finalize(card, token, updates, *, deps):
    """Finalize a reserved attempt slot with its actual branch/metadata under flock."""
    pass  # bound via deps
    if deps._ACTIVE_FRESH == (card, token):
        deps._ACTIVE_FRESH = None
    path = _call(deps, "fresh_attempts_path", fresh_attempts_path)
    if not os.path.exists(path):
        return
    with open(path + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        data = deps._json(path, {})
        if not isinstance(data, dict) or not isinstance(data.get(card), list):
            return
        for row in data[card]:
            if row.get("_token") == token:
                row.update(updates)
                row.pop("pending", None)
                row.pop("_token", None)
                break
        _call(deps, "_fresh_attempts_write_unlocked", _fresh_attempts_write_unlocked, path, data)

def fresh_attempts_release(card, token, *, deps):
    """Release an aborted reservation under flock so a failed spawn does not consume a fresh-attempt slot."""
    pass  # bound via deps
    if deps._ACTIVE_FRESH == (card, token):
        deps._ACTIVE_FRESH = None
    if not token:
        return
    path = _call(deps, "fresh_attempts_path", fresh_attempts_path)
    if not os.path.exists(path):
        return
    with open(path + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        data = deps._json(path, {})
        if not isinstance(data, dict) or not isinstance(data.get(card), list):
            return
        data[card] = [r for r in data[card] if r.get("_token") != token]
        _call(deps, "_fresh_attempts_write_unlocked", _fresh_attempts_write_unlocked, path, data)

def free_boat_fresh_branch(repo, base_slug, attempt_num, *, deps):
    """Pick a collision-free Boat fresh-attempt branch checking both local and remote-tracking refs."""
    stem = f"{deps.slugify(base_slug)}-fresh-{attempt_num}"
    for i in range(1, 50):
        cand = f"ws/{stem}" if i == 1 else f"ws/{stem}-{i}"
        loc = deps.git(repo, "show-ref", "--verify", "--quiet", f"refs/heads/{cand}", check=False)
        rem = deps.git(repo, "show-ref", "--verify", "--quiet", f"refs/remotes/origin/{cand}", check=False)
        if loc.returncode != 0 and rem.returncode != 0:
            return cand
    return f"ws/{stem}-{os.getpid()}"

def fresh_attempts_record(card, entry, *, deps):
    """Convenience helper (tests/callers): atomically reserve + finalize one attempt slot."""
    attempt_num, token = _call(deps, "fresh_attempts_reserve", fresh_attempts_reserve, card, entry)
    _call(deps, "fresh_attempts_finalize", fresh_attempts_finalize, card, token, {"attempt": attempt_num})
    return attempt_num

def validate_keep_test_paths(raw_items, *, deps):
    """Validate comma-separated or list repo-relative paths for --keep-tests. Rejects absolute paths and traversal."""
    out = []
    seen = set()
    items = [raw_items] if isinstance(raw_items, str) else list(raw_items or [])
    for chunk in items:
        for part in str(chunk).split(","):
            s = part.strip()
            if not s:
                continue
            if "\x00" in s or s.startswith(("/", "\\")) or os.path.isabs(s):
                raise ValueError(f"--keep-tests path {s!r} must be repo-relative (no leading slash)")
            norm = s.replace("\\", "/")
            segs = norm.split("/")
            if any(seg in ("", ".", "..") for seg in segs):
                raise ValueError(f"--keep-tests path {s!r} contains forbidden traversal or empty segment")
            if norm not in seen:
                seen.add(norm)
                out.append(norm)
    return out

def resolve_prior_branch(card, repo, explicit_prior=None, *, deps):
    """Resolve the prior failed branch (explicit --prior-branch, else newest worktrees.json branch for card)."""
    if explicit_prior:
        b = explicit_prior.strip()
        if not b or b.startswith("-"):
            raise FreshAttemptError(5, f"fm-spawn: refused: --prior-branch {b!r} is invalid (must not start with '-')")
        if not deps._ref_ok(repo, b):
            raise FreshAttemptError(5, f"fm-spawn: refused: --prior-branch {b!r} does not exist in {repo}")
        return b
    for w in reversed(deps.reg_read()):
        if w.get("card") == card and w.get("branch") and (not repo or deps.real(w.get("repo") or "") == deps.real(repo)):
            cand = str(w["branch"]).strip()
            if cand and not cand.startswith("-") and deps._ref_ok(repo, cand):
                return cand
    return None

def _open_safe_parent_dirfd(wt_real, rel, *, deps):
    """Walk/create parent segments relative to `wt_real` using O_DIRECTORY | O_NOFOLLOW dir_fds (zero path TOCTOU).
    Caller must close the returned directory file descriptor."""
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        cur_fd = os.open(wt_real, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    except OSError as e:
        raise FreshAttemptError(5, f"fm-spawn: refused: cannot open worktree directory {wt_real!r}: {e}")
    segs = rel.split("/")[:-1]
    try:
        for seg in segs:
            try:
                nxt_fd = os.open(seg, dir_flags, dir_fd=cur_fd)
            except FileNotFoundError:
                try:
                    os.mkdir(seg, 0o755, dir_fd=cur_fd)
                    nxt_fd = os.open(seg, dir_flags, dir_fd=cur_fd)
                except OSError as e:
                    raise FreshAttemptError(
                        5, f"fm-spawn: refused: cannot create safe parent directory for --keep-tests {rel!r}: {e}")
            except OSError as e:
                raise FreshAttemptError(
                    5, f"fm-spawn: refused: --keep-tests parent path contains symlink or non-directory for {rel!r}: {e}")
            os.close(cur_fd)
            cur_fd = nxt_fd
        return cur_fd
    except Exception:
        os.close(cur_fd)
        raise

def copy_keep_tests(repo, prior_branch, dest_wt, rel_paths, *, deps):
    """Copy named repo-relative regular blob test files from `prior_branch` into `dest_wt` using `git show`.
    Uses dir_fd traversal with O_DIRECTORY | O_NOFOLLOW, os.fdopen full writes, and os.fchmod for exact mode."""
    paths = _call(deps, "validate_keep_test_paths", validate_keep_test_paths, rel_paths)
    if not paths:
        return []
    if not prior_branch:
        raise FreshAttemptError(5, "fm-spawn: refused: --keep-tests requires a prior branch (--prior-branch or prior worktree)")
    if str(prior_branch).startswith("-"):
        raise FreshAttemptError(5, f"fm-spawn: refused: invalid --prior-branch {prior_branch!r}")
    rev = deps.git(repo, "rev-parse", "--verify", "--quiet", f"{prior_branch}^{{commit}}", check=False)
    prior_sha = (rev.stdout or "").strip()
    if rev.returncode != 0 or not re.fullmatch(r"[0-9a-fA-F]{40}", prior_sha):
        raise FreshAttemptError(5, f"fm-spawn: refused: --prior-branch {prior_branch!r} is not a valid commit in {repo}")
    wt_real = os.path.realpath(dest_wt)
    copied = []
    leaf_flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    for rel in paths:
        ls = deps.git(repo, "ls-tree", prior_sha, "--", rel, check=False)
        lines = (ls.stdout or "").strip().splitlines()
        if ls.returncode != 0 or len(lines) != 1:
            raise FreshAttemptError(5, f"fm-spawn: refused: --keep-tests file {rel!r} not found on branch {prior_branch}")
        parts = lines[0].split()
        if len(parts) < 3 or parts[0] not in ("100644", "100755") or parts[1] != "blob":
            kind = parts[1] if len(parts) >= 2 else "unknown"
            mode = parts[0] if parts else "?"
            raise FreshAttemptError(
                5, f"fm-spawn: refused: --keep-tests path {rel!r} on {prior_branch} must be a regular file blob (got {mode} {kind})")
        blob = subprocess.run(["git", "-C", repo, "show", f"{prior_sha}:{rel}"], capture_output=True)
        if blob.returncode != 0:
            raise FreshAttemptError(5, f"fm-spawn: refused: cannot read {prior_branch}:{rel} for --keep-tests")
        leaf = rel.split("/")[-1]
        file_mode = 0o755 if parts[0] == "100755" else 0o644
        parent_fd = _call(deps, "_open_safe_parent_dirfd", _open_safe_parent_dirfd, wt_real, rel)
        try:
            try:
                fd = os.open(leaf, leaf_flags, file_mode, dir_fd=parent_fd)
            except OSError as e:
                raise FreshAttemptError(
                    5, f"fm-spawn: refused: --keep-tests destination is a symlink/dir or unwritable ({rel!r}): {e}")
            try:
                os.fchmod(fd, file_mode)
                with os.fdopen(fd, "wb") as fh:
                    fd = None  # owned by fh now
                    fh.write(blob.stdout)
            except OSError as e:
                if fd is not None:
                    os.close(fd)
                raise FreshAttemptError(5, f"fm-spawn: refused: cannot write --keep-tests file {rel!r}: {e}")
        finally:
            os.close(parent_fd)
        copied.append(rel)
    return copied

def build_counterfactual_brief(card, attempt_num, prior_branch, failure_note=None, kept_tests=(), *, deps):
    """3-line Counterfactual Brief prepended to fresh-attempt jobs (AMS P1.1)."""
    prior_label = prior_branch or "previous attempt"
    note = (failure_note or "repeated epistemic CI/review failure").strip().replace("\n", " ")[:240]
    kept = f" Carried forward repro tests: {', '.join(kept_tests)}." if kept_tests else ""
    return (
        f"COUNTERFACTUAL BRIEF (fresh attempt {attempt_num}/{deps.FRESH_ATTEMPT_CAP} for card {card}):\n"
        f"Prior branch `{prior_label}` failed with: {note} (kept intact in git as archive).{kept}\n"
        f"State an orthogonal hypothesis Z before editing code; do not patch linearly inside the prior branch's failed basin."
    )

def prepare_fresh_attempt(args, repo, env=None, *, deps):
    """Validate kill switch, hard cap (max 2), worktree requirement, prior branch, and --keep-tests paths."""
    card = getattr(args, "fresh_attempt", None)
    if not card:
        return None
    if _call(deps, "fresh_attempt_disabled", fresh_attempt_disabled, env):
        raise FreshAttemptError(5, "fm-spawn: refused: --fresh-attempt is disabled (FM_FRESH_ATTEMPT=0)")
    if getattr(args, "no_worktree", False):
        raise FreshAttemptError(5, "fm-spawn: refused: --fresh-attempt requires a clean git worktree (incompatible with --no-worktree)")
    if not repo:
        raise FreshAttemptError(5, "fm-spawn: refused: --fresh-attempt requires --cwd inside a git repository")
    prior_runs = _call(deps, "fresh_attempts_read", fresh_attempts_read, card)
    if len(prior_runs) >= deps.FRESH_ATTEMPT_CAP:
        prev = ", ".join(str(r.get("branch") or "?") for r in prior_runs)
        raise FreshAttemptError(
            deps.EXIT_FRESH_CAP,
            f"fm-spawn: refused: card {card} reached the fresh-attempt cap ({deps.FRESH_ATTEMPT_CAP}/{deps.FRESH_ATTEMPT_CAP}; "
            f"prior fresh branches: {prev}). Escalate or re-scope instead of a 3rd fresh attempt.",
        )
    try:
        keep_tests = _call(deps, "validate_keep_test_paths", validate_keep_test_paths, getattr(args, "keep_tests", None))
    except ValueError as e:
        raise FreshAttemptError(5, f"fm-spawn: refused: {e}")
    prior_branch = _call(deps, "resolve_prior_branch", resolve_prior_branch, card, repo, getattr(args, "prior_branch", None))
    if keep_tests and not prior_branch:
        raise FreshAttemptError(5, "fm-spawn: refused: --keep-tests requires --prior-branch (or a prior registered worktree branch)")
    attempt_num = len(prior_runs) + 1
    return {
        "card": card,
        "attempt": attempt_num,
        "cap": deps.FRESH_ATTEMPT_CAP,
        "prior_branch": prior_branch,
        "failure_note": getattr(args, "failure_note", None),
        "keep_tests": keep_tests,
    }

_PURE_EXPORTS = ('FreshAttemptError',)
_STATEFUL_EXPORTS = ('fresh_attempt_disabled', 'fresh_attempts_path', '_fresh_attempts_write_unlocked', 'fresh_attempts_read', 'fresh_attempts_reserve', '_release_active_fresh', 'fresh_attempts_finalize', 'fresh_attempts_release', 'free_boat_fresh_branch', 'fresh_attempts_record', 'validate_keep_test_paths', 'resolve_prior_branch', '_open_safe_parent_dirfd', 'copy_keep_tests', 'build_counterfactual_brief', 'prepare_fresh_attempt')
