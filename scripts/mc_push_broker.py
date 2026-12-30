#!/usr/bin/env python3
"""Host-side push broker for bwrap-isolated autogrind jobs (card autogrind-isolation-vertex-prepush-gateway).

Owner decision 2026-11-26 (option 1): keep the job's bwrap sandbox unchanged and run `git push`
plus its `pre-push` hook outside the bwrap user namespace through a narrow host broker, streaming
stdout, stderr, and the exit code back to the job.

Security boundary:
  - One per-session Unix domain socket (mode 0600 inside a 0700 directory) authenticated by
    SO_PEERCRED uid match and a 256-bit per-session random token (hmac.compare_digest).
  - Locked before entering bwrap to the job's authorized git repository (`git-common-dir`).
  - Strict allowlist for push flags; rejects force pushes (short -f, long force/lease/includes,
    mirror, +refspec), remote deletions (-d, --delete, --prune, :ref), --all, hook bypass
    (no-verify), remote-exec overrides, and dangerous global flags (-c, etc.).
  - Snapshots repo-local `.git/config` (and worktree config if present), validates it with
    `--includes` against dangerous execution/redirect keys (blocking `include.*`, `url.*InsteadOf`,
    escaping `core.hooksPath`, `core.sshCommand`, `core.fsmonitor`, `credential.helper`, etc.),
    and bind-mounts the validated snapshot read-only into the push unit to eliminate TOCTOU.
  - Executes `git push` + its `pre-push` hook in a PID 1 mount namespace without a user namespace
    via `sudo -n /usr/bin/systemd-run` with numeric `--uid`/`--gid` (no supplementary docker group),
    `NoNewPrivileges=yes`, `RuntimeMaxSec`, `GIT_CONFIG_GLOBAL=/dev/null`, scrubbed EnvironmentFile,
    and kernel masks covering all blocked credentials plus D-Bus, systemd --user, Herdr, GPG/SSH
    agent, keyring, Docker, and broker sockets. Fails closed (exit 126) if unavailable.
"""

from __future__ import annotations

import base64
import hmac
import json
import os
import re
import secrets
import selectors
import shutil
import signal
from collections.abc import Mapping
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Callable
from urllib.parse import quote, urlparse

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)

MAX_REQUEST_BYTES = 64 * 1024
DEFAULT_PUSH_TIMEOUT_S = 1200

SUDO_BIN = "/usr/bin/sudo"
SYSTEMD_RUN_BIN = "/usr/bin/systemd-run"
SYSTEMCTL_BIN = "/usr/bin/systemctl"
GH_BIN = "/usr/bin/gh"

ALLOWED_SHORT_PUSH_FLAGS = frozenset("unvq46")
ALLOWED_LONG_PUSH_FLAGS = frozenset(
    {
        "--set-upstream",
        "--dry-run",
        "--verbose",
        "--quiet",
        "--porcelain",
        "--atomic",
        "--progress",
        "--no-progress",
        "--tags",
        "--follow-tags",
        "--verify",
        "--thin",
        "--no-thin",
        "--ipv4",
        "--ipv6",
        "--signed",
        "--no-signed",
        "--signed=if-asked",
        "--signed=true",
        "--signed=false",
    }
)
ALLOWED_RECURSE_SUBMODULES = frozenset({"check", "on-demand", "no"})

BLOCKED_LOCAL_CONFIG_EXACT = frozenset(
    {
        "core.sshcommand",
        "core.fsmonitor",
        "core.pager",
        "core.editor",
        "core.askpass",
        "core.gitproxy",
        "credential.helper",
        "diff.external",
        "gpg.program",
        "ssh.variant",
    }
)
BLOCKED_LOCAL_CONFIG_RE = re.compile(
    r"^(?:"
    r"include\."
    r"|includeif\."
    r"|alias\."
    r"|protocol\."
    r"|credential\..+\.helper$"
    r"|remote\..+\.(?:receivepack|uploadpack|push|mirror)$"
    r"|merge\..+\.driver$"
    r"|filter\..+\.(?:clean|smudge|process)$"
    r"|diff\..+\.(?:command|textconv)$"
    r"|gpg\..+\.program$"
    r"|url\..+\.(?:insteadof|pushinsteadof)$"
    r")",
    re.I,
)

BROKER_EXTRA_UNSET_ENV = frozenset(
    {
        "DBUS_SESSION_BUS_ADDRESS",
        "HERDR_SOCKET_PATH",
        "GPG_AGENT_INFO",
        "SSH_AGENT_PID",
        "SSH_AUTH_SOCK",
        "DOCKER_HOST",
        "HYPRLAND_INSTANCE_SIGNATURE",
        "WAYLAND_DISPLAY",
        "DISPLAY",
        "TMUX",
        "TMUX_PANE",
        "MC_ISOLATE_EXEC",
        "MC_ISOLATE_ALLOWED_REPO",
        "GH_TOKEN",
        "GITHUB_TOKEN",
    }
)
VALID_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# Writable home paths in the push/merge unit (besides the job's worktree and git dir): caches for pre-push checks.
BROKER_UNIT_RW_RELS = (".cache", ".npm")
GITHUB_HTTPS_HOSTS = frozenset({"github.com", "gist.github.com"})


def _get_isolate_mod():
    import mc_isolate

    return mc_isolate


def resolve_real_git(exclude_dir: str | None = None) -> str:
    mc_isolate = _get_isolate_mod()
    if exclude_dir:
        return mc_isolate._real_system_bin("git", exclude_dir)
    if os.path.isfile("/usr/bin/git") and os.access("/usr/bin/git", os.X_OK):
        return "/usr/bin/git"
    found = shutil.which("git")
    return found or "/usr/bin/git"


def resolve_repo_common_dir(path: str | None, *, git_bin: str | None = None) -> str | None:
    """Resolve `path` (worktree, repo subdir, or bare `.git` dir) to its canonical git-common-dir."""
    if not path:
        return None
    try:
        real = os.path.realpath(os.path.expanduser(str(path)))
    except OSError:
        return None
    if not os.path.isdir(real):
        return None
    # Already a git common dir (e.g. passed via MC_ISOLATE_ALLOWED_REPO from mc-spawn).
    if os.path.isfile(os.path.join(real, "HEAD")) and os.path.isdir(os.path.join(real, "objects")):
        return real
    exe = git_bin or resolve_real_git()
    try:
        cp = subprocess.run(
            [exe, "-C", real, "-c", "core.fsmonitor=false", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except Exception:
        return None
    if cp.returncode != 0:
        return None
    out = (cp.stdout or "").strip()
    if not out:
        return None
    return os.path.realpath(out)


def _authorized_push_worktrees(
    job_writable: Any,
    allowed_common_dirs: Any,
    *,
    toplevel: str,
    git_dir: str,
    common_dir: str,
) -> list[str]:
    """Return deduplicated authorized linked worktree roots in `job_writable` eligible for per-push unlink/cache prep.

    Excludes `.git` common dirs, main checkouts (`.git` directory), and any path outside exact `job_writable` roots.
    """
    mc_isolate = _get_isolate_mod()
    allowed_common_real = {os.path.realpath(str(c)) for c in (allowed_common_dirs or ()) if c}
    c_real = os.path.realpath(common_dir)
    g_real = os.path.realpath(git_dir)
    t_real = os.path.realpath(toplevel)
    roots: list[str] = []
    seen: set[str] = set()
    for w in job_writable or ():
        if not w:
            continue
        w_real = os.path.realpath(str(w))
        if w_real in seen:
            continue
        if any(mc_isolate._is_under(w_real, c) for c in allowed_common_real):
            continue
        git_marker = os.path.join(w_real, ".git")
        if os.path.islink(git_marker) or not os.path.isfile(git_marker):
            continue
        seen.add(w_real)
        roots.append(w_real)
    if g_real != c_real and c_real in allowed_common_real and t_real in seen:
        return [t_real] + [r for r in roots if r != t_real]
    return roots


def _resolve_repo_dirs(real_cwd: str, *, git_bin: str) -> tuple[str, str, str] | None:
    """Return `(toplevel, git_dir, common_dir)` for `real_cwd`, or None if not in a git worktree."""
    try:
        cp = subprocess.run(
            [
                git_bin,
                "-C",
                real_cwd,
                "-c",
                "core.fsmonitor=false",
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--git-dir",
                "--git-common-dir",
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except Exception:
        return None
    if cp.returncode != 0:
        return None
    lines = [ln.strip() for ln in (cp.stdout or "").splitlines() if ln.strip()]
    if len(lines) != 3:
        return None
    return tuple(os.path.realpath(p) for p in lines)  # type: ignore[return-value]


def _has_ctrl_or_nul(s: str) -> bool:
    return any(ord(ch) < 0x20 or ch == "\x7f" for ch in s)


def parse_git_push_argv(argv: list[str], *, cwd: str) -> tuple[bool, str, dict[str, Any]]:
    """Validate `git` argv strictly as a non-force, non-delete `git push` invocation.

    Returns `(ok, error_reason, parsed)` where `parsed` contains:
      - `effective_cwd`: normalized target directory after applying `-C` flags
      - `push_args`: validated arguments after `push`
      - `remote`: explicit remote name/URL (or None for default branch remote)
      - `refspecs`: list of positional refspec arguments
    """
    if not isinstance(argv, list) or not argv:
        return False, "missing git arguments", {}
    if not isinstance(cwd, str) or not cwd or not os.path.isabs(cwd) or _has_ctrl_or_nul(cwd):
        return False, "invalid working directory", {}
    for a in argv:
        if not isinstance(a, str) or "\x00" in a:
            return False, "invalid argument in git argv", {}

    eff_cwd = cwd
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "-C":
            if i + 1 >= len(argv):
                return False, "missing directory after -C", {}
            target = argv[i + 1]
            if not target or _has_ctrl_or_nul(target):
                return False, "invalid -C directory", {}
            cand = os.path.join(eff_cwd, target)
            eff_cwd = os.path.realpath(cand) if os.path.exists(cand) else os.path.normpath(cand)
            i += 2
            continue
        if a.startswith("-C") and len(a) > 2:
            target = a[2:]
            if _has_ctrl_or_nul(target):
                return False, "invalid -C directory", {}
            cand = os.path.join(eff_cwd, target)
            eff_cwd = os.path.realpath(cand) if os.path.exists(cand) else os.path.normpath(cand)
            i += 1
            continue
        if a in ("--no-pager", "-P"):
            i += 1
            continue
        if a.startswith("-"):
            return False, f"disallowed git global flag: {a}", {}
        break

    if i >= len(argv) or argv[i] != "push":
        sub = argv[i] if i < len(argv) else "(none)"
        return False, f"only 'git push' is allowed by the push broker (got {sub!r})", {}

    rest = argv[i + 1 :]
    push_args: list[str] = []
    explicit_repo: str | None = None
    positionals: list[str] = []
    end_opts = False
    j = 0
    while j < len(rest):
        a = rest[j]
        if end_opts:
            positionals.append(a)
            push_args.append(a)
            j += 1
            continue
        if a == "--":
            end_opts = True
            push_args.append(a)
            j += 1
            continue
        if not a.startswith("-") or a == "-":
            positionals.append(a)
            push_args.append(a)
            j += 1
            continue

        # Long flags
        if a.startswith("--"):
            if a == "--no-verify":
                return False, "--no-verify is blocked by the push broker", {}
            if a == "--force" or a.startswith("--force="):
                return False, "force-push is blocked by the push broker", {}
            if a == "--force-with-lease" or a.startswith("--force-with-lease="):
                return False, "force-push (--force-with-lease) is blocked by the push broker", {}
            if a == "--force-if-includes" or a.startswith("--force-if-includes="):
                return False, "force-push (--force-if-includes) is blocked by the push broker", {}
            if a == "--mirror":
                return False, "--mirror is blocked by the push broker", {}
            if a == "--all":
                return False, "--all is blocked by the push broker", {}
            if a == "--delete":
                return False, "remote branch deletion (--delete) is blocked by the push broker", {}
            if a == "--prune":
                return False, "--prune is blocked by the push broker", {}
            if a in ("--exec", "--receive-pack", "--upload-pack") or a.startswith(
                ("--exec=", "--receive-pack=", "--upload-pack=")
            ):
                return False, f"remote execution flag ({a.split('=', 1)[0]}) is blocked by the push broker", {}
            if a == "--push-option":
                if j + 1 >= len(rest):
                    return False, "missing value after --push-option", {}
                val = rest[j + 1]
                if _has_ctrl_or_nul(val):
                    return False, "invalid --push-option value", {}
                push_args.extend(["--push-option", val])
                j += 2
                continue
            if a.startswith("--push-option="):
                val = a.split("=", 1)[1]
                if _has_ctrl_or_nul(val):
                    return False, "invalid --push-option value", {}
                push_args.append(a)
                j += 1
                continue
            if a == "--repo":
                if j + 1 >= len(rest):
                    return False, "missing value after --repo", {}
                val = rest[j + 1]
                if explicit_repo is not None:
                    return False, "multiple --repo flags are not allowed", {}
                if not val or _has_ctrl_or_nul(val):
                    return False, "invalid --repo value", {}
                explicit_repo = val
                push_args.extend(["--repo", val])
                j += 2
                continue
            if a.startswith("--repo="):
                val = a.split("=", 1)[1]
                if explicit_repo is not None:
                    return False, "multiple --repo flags are not allowed", {}
                if not val or _has_ctrl_or_nul(val):
                    return False, "invalid --repo value", {}
                explicit_repo = val
                push_args.append(a)
                j += 1
                continue
            if a.startswith("--recurse-submodules="):
                val = a.split("=", 1)[1]
                if val not in ALLOWED_RECURSE_SUBMODULES:
                    return False, f"disallowed --recurse-submodules value: {val!r}", {}
                push_args.append(a)
                j += 1
                continue
            if a in ALLOWED_LONG_PUSH_FLAGS:
                push_args.append(a)
                j += 1
                continue
            return False, f"disallowed git push flag: {a}", {}

        # Short flags (-x or bundled -uv)
        if a == "-o":
            if j + 1 >= len(rest):
                return False, "missing value after -o", {}
            val = rest[j + 1]
            if _has_ctrl_or_nul(val):
                return False, "invalid -o push-option value", {}
            push_args.extend(["-o", val])
            j += 2
            continue
        if a.startswith("-o") and len(a) > 2:
            val = a[2:]
            if _has_ctrl_or_nul(val):
                return False, "invalid -o push-option value", {}
            push_args.append(a)
            j += 1
            continue

        chars = a[1:]
        for ch in chars:
            if ch == "f":
                return False, "force-push (-f) is blocked by the push broker", {}
            if ch == "d":
                return False, "remote branch deletion (-d) is blocked by the push broker", {}
            if ch not in ALLOWED_SHORT_PUSH_FLAGS:
                return False, f"disallowed git push flag: -{ch} (in {a})", {}
        push_args.append(a)
        j += 1

    # Split positionals into remote + refspecs. Never allow combining --repo with positionals
    # because git gives positional <repository> precedence over --repo.
    if explicit_repo is not None and positionals:
        return False, "combining --repo with positional arguments is blocked by the push broker", {}
    remote_arg: str | None = explicit_repo
    refspecs: list[str]
    if explicit_repo is None and positionals:
        remote_arg = positionals[0]
        if remote_arg.startswith(("+", ":")):
            return False, f"invalid remote argument: {remote_arg!r}", {}
        refspecs = positionals[1:]
    else:
        refspecs = list(positionals)
    for ref in refspecs:
        if not ref or _has_ctrl_or_nul(ref) or any(ch.isspace() for ch in ref):
            return False, f"invalid refspec: {ref!r}", {}
        if ref.startswith("+"):
            return False, f"force refspec ({ref!r}) is blocked by the push broker", {}
        if ref.startswith(":"):
            return False, f"remote ref deletion ({ref!r}) is blocked by the push broker", {}

    return (
        True,
        "",
        {
            "effective_cwd": eff_cwd,
            "push_args": push_args,
            "remote": remote_arg,
            "refspecs": refspecs,
        },
    )


def _read_git_config_entries(snap_path: str, *, git_bin: str) -> tuple[bool, str, dict[str, list[str]]]:
    try:
        cp = subprocess.run(
            [git_bin, "config", "--file", snap_path, "--includes", "--null", "--list"],
            capture_output=True,
            timeout=10,
            check=False,
        )
    except Exception as e:
        return False, f"failed to inspect git config: {e}", {}
    if cp.returncode != 0:
        err = (cp.stderr or b"").decode("utf-8", errors="replace").strip()
        return False, f"invalid git config ({err or f'exit {cp.returncode}'})", {}
    entries: dict[str, list[str]] = {}
    raw = cp.stdout or b""
    for item in raw.split(b"\x00"):
        if not item:
            continue
        text = item.decode("utf-8", errors="replace")
        if "\n" in text:
            k, v = text.split("\n", 1)
        else:
            k, v = text, ""
        entries.setdefault(k, []).append(v)
    return True, "", entries


def _validate_config_entries(
    entries: dict[str, list[str]],
    *,
    toplevel: str,
    home_dir: str,
) -> tuple[bool, str]:
    real_top = os.path.realpath(toplevel)
    trusted_global_hooks = os.path.realpath(os.path.join(home_dir, ".config", "git", "hooks"))

    for key, vals in entries.items():
        k_low = key.lower()
        if k_low in BLOCKED_LOCAL_CONFIG_EXACT or BLOCKED_LOCAL_CONFIG_RE.match(k_low):
            return False, f"disallowed repo git config key: {key}"
        if k_low == "core.hookspath":
            for val in vals:
                v = val.strip()
                if not v or _has_ctrl_or_nul(v):
                    return False, "invalid core.hooksPath value"
                cand = v if os.path.isabs(v) else os.path.join(real_top, v)
                real_hooks = os.path.realpath(cand)
                inside_repo = real_hooks == real_top or real_hooks.startswith(real_top + os.sep)
                if not inside_repo and real_hooks != trusted_global_hooks:
                    return False, f"disallowed core.hooksPath outside repo: {v!r}"
    return True, ""

def snapshot_and_validate_repo_config(
    toplevel: str,
    git_dir: str,
    common_dir: str,
    *,
    work_dir: str,
    home_dir: str,
    git_bin: str,
    strip_worktree_config: bool = False,
) -> tuple[bool, str, list[tuple[str, str]], dict[str, list[str]]]:
    """Snapshot and validate repo-local and worktree git configs.

    Returns `(ok, error, config_binds, merged_entries)` where `config_binds` is a list of
    `(snapshot_path, real_config_path)` pairs to bind-mount read-only inside the push unit.
    """
    config_binds: list[tuple[str, str]] = []
    merged: dict[str, list[str]] = {}
    worktree_cfg_src = os.path.join(git_dir, "config.worktree")
    has_worktree_cfg = os.path.isfile(worktree_cfg_src)

    candidates = [("git-config", os.path.join(common_dir, "config"))]
    if not strip_worktree_config:
        candidates.append(("git-config.worktree", worktree_cfg_src))
    seen_real: set[str] = set()
    mc_isolate = _get_isolate_mod()
    real_common = os.path.realpath(common_dir)
    real_git = os.path.realpath(git_dir)
    for snap_name, src in candidates:
        if not os.path.lexists(src):
            continue
        if os.path.islink(src):
            return False, f"git config path is a symlink: {src}", [], {}
        real_src = os.path.realpath(src)
        expected_dir = real_common if snap_name == "git-config" else real_git
        if not mc_isolate._is_under(real_src, expected_dir):
            return False, f"git config path escapes repo git dir: {src}", [], {}
        if real_src in seen_real:
            continue
        if not os.path.isfile(real_src):
            return False, f"git config path is not a regular file: {src}", [], {}
        seen_real.add(real_src)
        snap_path = os.path.join(work_dir, snap_name)
        try:
            shutil.copyfile(real_src, snap_path)
            os.chmod(snap_path, 0o600)
        except OSError as e:
            return False, f"failed to snapshot git config: {e}", [], {}
        # Verify raw file does not declare [include] or [includeIf ...] directives (which --includes expands).
        try:
            with open(snap_path, encoding="utf-8", errors="replace") as f:
                raw_text = f.read()
        except OSError as e:
            return False, f"failed to read git config snapshot: {e}", [], {}
        if re.search(r"^\s*\[\s*include(?:if)?\b", raw_text, re.I | re.M):
            return False, "disallowed repo git config section: [include]/[includeIf]", [], {}
        ok, err, entries = _read_git_config_entries(snap_path, git_bin=git_bin)
        if not ok:
            return False, err, [], {}
        ok, err = _validate_config_entries(
            entries,
            toplevel=toplevel,
            home_dir=home_dir,
        )
        if not ok:
            return False, err, [], {}
        # If extensions.worktreeConfig is enabled in repo config but no config.worktree file
        # exists, strip extensions.worktreeConfig inside the private read-only snapshot (never
        # touching the repo's real .git/config) so git ignores any TOCTOU-created config.worktree
        # while still permitting repos like vertex-research-public to push cleanly.
        if snap_name == "git-config" and (strip_worktree_config or not has_worktree_cfg):
            wt_ext_vals = [v for k, vs in entries.items() if k.lower() == "extensions.worktreeconfig" for v in vs]
            # Strip unconditionally whenever present (git treats valueless `worktreeConfig` as true).
            if wt_ext_vals:
                cp_unset = subprocess.run(
                    [git_bin, "config", "--file", snap_path, "--unset-all", "extensions.worktreeconfig"],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                if cp_unset.returncode not in (0, 5):
                    return False, f"failed to strip extensions.worktreeConfig in snapshot: {cp_unset.stderr.strip()}", [], {}
                entries = {k: vs for k, vs in entries.items() if k.lower() != "extensions.worktreeconfig"}
        for k, vs in entries.items():
            merged.setdefault(k, []).extend(vs)
        config_binds.append((snap_path, real_src))

    return True, "", config_binds, merged

def _lookup_config_ci(entries: dict[str, list[str]], key: str) -> list[str]:
    """Lookup git config key (section and variable case-insensitive, subsection case-sensitive)."""
    if key in entries:
        return entries[key]
    parts = key.split(".")
    if len(parts) == 2:
        want = key.lower()
        for k, v in entries.items():
            if k.lower() == want:
                return v
    elif len(parts) >= 3:
        sec, var = parts[0].lower(), parts[-1].lower()
        sub = ".".join(parts[1:-1])
        for k, v in entries.items():
            kp = k.split(".")
            if len(kp) >= 3 and kp[0].lower() == sec and kp[-1].lower() == var and ".".join(kp[1:-1]) == sub:
                return v
    return []


def _current_branch(real_cwd: str, *, git_bin: str) -> str | None:
    try:
        cp = subprocess.run(
            [git_bin, "-C", real_cwd, "-c", "core.fsmonitor=false", "symbolic-ref", "--short", "HEAD"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except Exception:
        return None
    if cp.returncode != 0:
        return None
    return (cp.stdout or "").strip() or None


def _looks_like_direct_url_or_path(spec: str) -> bool:
    if not spec:
        return False
    if "://" in spec or spec.startswith(("ext::", "fd::", "/", "./", "../")):
        return True
    mc_isolate = _get_isolate_mod()
    return mc_isolate._is_remote_scp_arg(spec)


def check_push_remote(
    remote_arg: str | None,
    *,
    real_cwd: str,
    snap_entries: dict[str, list[str]],
    profile: str,
    blocked_hashes: set[str],
    git_bin: str,
) -> tuple[bool, str, dict[str, Any]]:
    """Validate target push remote URL(s) against allowed schemes and blocked SSH hosts.

    Returns `(ok, error, meta)` where `meta` has `urls` and `needs_gh_token`.
    """
    mc_isolate = _get_isolate_mod()
    urls: list[str] = []

    if remote_arg is None:
        branch = _current_branch(real_cwd, git_bin=git_bin)
        rname = None
        if branch:
            vals = _lookup_config_ci(snap_entries, f"branch.{branch}.pushremote")
            if vals:
                rname = vals[-1]
            else:
                vals = _lookup_config_ci(snap_entries, "remote.pushdefault")
                if vals:
                    rname = vals[-1]
                else:
                    vals = _lookup_config_ci(snap_entries, f"branch.{branch}.remote")
                    if vals:
                        rname = vals[-1]
        rname = rname or "origin"
        urls = _lookup_config_ci(snap_entries, f"remote.{rname}.pushurl") or _lookup_config_ci(
            snap_entries, f"remote.{rname}.url"
        )
        if not urls:
            return False, f"remote {rname!r} has no configured URL", {}
    else:
        named_urls = _lookup_config_ci(snap_entries, f"remote.{remote_arg}.pushurl") or _lookup_config_ci(
            snap_entries, f"remote.{remote_arg}.url"
        )
        if named_urls:
            urls = named_urls
        elif _looks_like_direct_url_or_path(remote_arg):
            urls = [remote_arg]
        else:
            return False, f"unknown remote {remote_arg!r}", {}

    needs_gh_token = False
    for raw_url in urls:
        u = raw_url.strip()
        if not u or _has_ctrl_or_nul(u):
            return False, f"invalid remote URL: {raw_url!r}", {}
        low = u.lower()
        if low.startswith(("ext::", "fd::")):
            return False, f"disallowed git remote protocol: {u!r}", {}
        if low.startswith("https://"):
            parsed = urlparse(u)
            host = (parsed.hostname or "").lower()
            if not host:
                return False, f"invalid https remote URL: {u!r}", {}
            if mc_isolate._host_is_blocked(host, profile, blocked_hashes):
                return False, f"restricted remote host is blocked ({host})", {}
            if host in GITHUB_HTTPS_HOSTS:
                needs_gh_token = True
            continue
        if low.startswith("ssh://"):
            host = mc_isolate._extract_host_token(u)
            if not host:
                return False, f"invalid ssh remote URL: {u!r}", {}
            if mc_isolate._host_is_blocked(host, profile, blocked_hashes):
                return False, "restricted ssh remote host is blocked", {}
            continue
        if low.startswith("file://"):
            continue
        if "://" in u:
            return False, f"disallowed remote URL scheme: {u.split('://', 1)[0]}", {}
        if mc_isolate._is_remote_scp_arg(u):
            host = mc_isolate._extract_host_token(u)
            if not host:
                return False, f"invalid scp-style remote URL: {u!r}", {}
            if mc_isolate._host_is_blocked(host, profile, blocked_hashes):
                return False, "restricted ssh remote host is blocked", {}
            continue
        # Local filesystem path (bare repo in tests or local integration).
        cand = u if os.path.isabs(u) else os.path.join(real_cwd, u)
        if os.path.exists(cand):
            continue
        return False, f"disallowed or missing local remote path: {u!r}", {}

    return True, "", {"urls": urls, "needs_gh_token": needs_gh_token}


def _no_autolaunch_dbus_address(env: Mapping[str, str]) -> str:
    """Return a D-Bus session bus address that never triggers dbus-launch autolaunch.

    Preserves valid non-spawning host addresses (stripping autolaunch/unixexec and malformed entries),
    pins an existing owned non-symlink $XDG_RUNTIME_DIR/bus (or /run/user/<euid>/bus) socket when the
    variable is unset/empty so even a stale socket cannot fall back to dbus-launch, and falls closed
    to mc_isolate.DBUS_DISABLED_ADDRESS otherwise.
    """
    mc_isolate = _get_isolate_mod()
    disabled = mc_isolate.DBUS_DISABLED_ADDRESS
    raw = (env.get("DBUS_SESSION_BUS_ADDRESS") or "").strip()
    if raw:
        if _has_ctrl_or_nul(raw):
            return disabled
        kept: list[str] = []
        for part in raw.split(";"):
            p = part.strip()
            if not p or ":" not in p:
                continue
            transport = p.split(":", 1)[0].strip().lower()
            if not transport or transport in ("autolaunch", "unixexec"):
                continue
            kept.append(p)
        return ";".join(kept) if kept else disabled

    xdg_run = (env.get("XDG_RUNTIME_DIR") or "").strip()
    euid = os.geteuid()
    if xdg_run:
        if _has_ctrl_or_nul(xdg_run) or not os.path.isabs(xdg_run):
            return disabled
        cand = os.path.join(xdg_run, "bus")
    else:
        cand = f"/run/user/{euid}/bus"
    try:
        st = os.lstat(cand)
    except (OSError, ValueError):
        return disabled
    if stat.S_ISSOCK(st.st_mode) and st.st_uid == euid:
        return f"unix:path={quote(cand, safe='/._-')}"
    return disabled


def resolve_github_token(*, gh_bin: str = GH_BIN, env: dict[str, str] | None = None) -> str | None:
    """Resolve the active GitHub token host-side via `gh auth token` without printing or logging it."""
    if not os.path.isfile(gh_bin) or not os.access(gh_bin, os.X_OK):
        return None
    run_env = dict(os.environ if env is None else env)
    run_env["DBUS_SESSION_BUS_ADDRESS"] = _no_autolaunch_dbus_address(run_env)
    try:
        cp = subprocess.run(
            [gh_bin, "auth", "token"],
            capture_output=True,
            text=True,
            timeout=10,
            env=run_env,
            check=False,
        )
    except Exception:
        return None
    if cp.returncode != 0:
        return None
    tok = (cp.stdout or "").strip()
    if not tok or _has_ctrl_or_nul(tok):
        return None
    return tok
def check_systemd_push_available(
    *,
    sudo_bin: str = SUDO_BIN,
    systemd_run_bin: str = SYSTEMD_RUN_BIN,
) -> tuple[bool, str]:
    """Verify passwordless `sudo -n systemd-run` is available to create PID 1 mount namespaces."""
    if not os.path.isfile(sudo_bin) or not os.access(sudo_bin, os.X_OK):
        return False, f"missing {sudo_bin}"
    if not os.path.isfile(systemd_run_bin) or not os.access(systemd_run_bin, os.X_OK):
        return False, f"missing {systemd_run_bin}"
    try:
        cp = subprocess.run(
            [sudo_bin, "-n", systemd_run_bin, "--version"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except Exception as e:
        return False, str(e)
    if cp.returncode != 0:
        detail = (cp.stderr or cp.stdout or f"exit {cp.returncode}").strip().splitlines()[0]
        return False, detail
    return True, ""


def _extract_env_socket_paths(cur_env: dict[str, str]) -> list[str]:
    """Extract filesystem socket paths referenced by SSH_AUTH_SOCK, HERDR_SOCKET_PATH, DOCKER_HOST, DBUS."""
    out: list[str] = []
    for key in ("SSH_AUTH_SOCK", "HERDR_SOCKET_PATH"):
        v = (cur_env.get(key) or "").strip()
        if v and os.path.isabs(v):
            out.append(v)
    dh = (cur_env.get("DOCKER_HOST") or "").strip()
    if dh.startswith("unix://"):
        p = dh[len("unix://") :]
        if os.path.isabs(p):
            out.append(p)
    dbus = (cur_env.get("DBUS_SESSION_BUS_ADDRESS") or "").strip()
    for part in dbus.split(";"):
        for kv in part.split(","):
            if kv.startswith("unix:path="):
                p = kv[len("unix:path=") :]
                if os.path.isabs(p):
                    out.append(p)
            elif kv.startswith("path="):
                p = kv[len("path=") :]
                if os.path.isabs(p):
                    out.append(p)
    return out


def collect_broker_inaccessible_paths(
    info: dict[str, Any],
    *,
    uid: int | None = None,
    home: str | None = None,
    runtime_dir: str | None = None,
    sock_dir: str | None = None,
    extra_paths: list[str] | None = None,
    env: dict[str, str] | None = None,
) -> list[str]:
    """Collect paths masked with `InaccessiblePaths=` inside the brokered systemd-run unit.

    Note: `/run/user/<uid>` itself is masked as a whole via `TemporaryFileSystem=/run/user/<uid>:mode=0700`
    in `build_systemd_push_argv()`, which covers bus, systemd, hypr, gnupg, keyring, gcr, and ssh-agent.
    Paths inside `real_run_dir` are therefore skipped here to avoid redundant child mounts under tmpfs.
    """
    mc_isolate = _get_isolate_mod()
    spec = mc_isolate.build_isolation_spec(info, env=env)
    real_uid = os.getuid() if uid is None else uid
    home_dir = os.path.abspath(home or info.get("home") or os.path.expanduser("~"))
    run_dir = runtime_dir if runtime_dir is not None else f"/run/user/{real_uid}"
    real_run_dir = os.path.realpath(run_dir) if run_dir and os.path.isdir(run_dir) else None
    cur_env = os.environ if env is None else env

    candidates: list[str] = list(spec["masked_files"])
    if sock_dir:
        candidates.append(sock_dir)
    # Host/session sockets outside /run/user/<uid> (Herdr, GPG, 1Password, custom env sockets) and the host daemon
    # sockets mc_isolate hides in bwrap too (tailscaled LocalAPI, phoneuse HID, Docker).
    candidates.extend(
        [
            os.path.join(home_dir, ".gnupg"),
            os.path.join(home_dir, mc_isolate.KEYRINGS_DIR_REL),
            os.path.join(home_dir, ".config", "herdr"),
            os.path.join(home_dir, ".config", "herdr", "herdr.sock"),
            os.path.join(home_dir, ".1password", "agent.sock"),
            f"/tmp/tmux-{real_uid}",
            *mc_isolate.HOST_DAEMON_SOCKET_FILES,
            *mc_isolate.HOST_DAEMON_SOCKET_DIRS,
        ]
    )
    candidates.extend(_extract_env_socket_paths(cur_env))
    if extra_paths:
        candidates.extend(extra_paths)

    out: list[str] = []
    seen: set[str] = set()
    for p in candidates:
        if not p or not os.path.exists(p):
            continue
        real_p = os.path.realpath(p)
        if real_run_dir and (real_p == real_run_dir or real_p.startswith(real_run_dir + os.sep)):
            continue
        if real_p not in seen:
            seen.add(real_p)
            out.append(real_p)
    return out


def _systemd_quote_value(s: str) -> str:
    if "\x00" in s or "\r" in s or "\n" in s:
        raise ValueError("control character in systemd property value")
    if any(ch.isspace() or ch in ('"', "\\", ";") for ch in s):
        esc = s.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{esc}"'
    return s


def _format_env_file_line(key: str, val: str) -> str | None:
    if not VALID_ENV_KEY_RE.match(key):
        return None
    if "\x00" in val or "\r" in val or "\n" in val:
        return None
    esc = val.replace("\\", "\\\\").replace('"', '\\"')
    return f'{key}="{esc}"'


def build_broker_env(
    info: dict[str, Any],
    *,
    base_env: dict[str, str] | None = None,
    gh_token: str | None = None,
) -> dict[str, str]:
    """Build the scrubbed environment dictionary for the brokered systemd-run unit."""
    mc_isolate = _get_isolate_mod()
    src = dict(os.environ if base_env is None else base_env)
    spec = mc_isolate.build_isolation_spec(info, env=src)

    drop = set(spec["unset_env"]) | set(BROKER_EXTRA_UNSET_ENV)
    out: dict[str, str] = {}
    for k, v in src.items():
        if k in drop or k.startswith(("FM_PUSH_BROKER_", "MC_PUSH_BROKER_")) or mc_isolate.is_blocked_env_var(k):
            continue
        if not VALID_ENV_KEY_RE.match(k):
            continue
        if "\x00" in v or "\r" in v or "\n" in v:
            continue
        out[k] = v

    out.update(spec["base_set_env"])
    out.update(
        {
            "HOME": info["home"],
            "MC_ISOLATE_BACKEND": "systemd-push-broker",
            "MC_PUSH_BROKER_ACTIVE": "1",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_ALLOW_PROTOCOL": "https:ssh:file",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
        }
    )
    if gh_token:
        out["GH_TOKEN"] = gh_token
    return out

def write_broker_env_file(
    path: str,
    info: dict[str, Any],
    *,
    base_env: dict[str, str] | None = None,
    gh_token: str | None = None,
    extra_env: dict[str, str] | None = None,
    unset_env: tuple[str, ...] | list[str] | set[str] | None = None,
) -> dict[str, str]:
    """Write a mode-0600 systemd EnvironmentFile and return the written env mapping."""
    env_map = build_broker_env(info, base_env=base_env, gh_token=gh_token)
    if unset_env:
        for k in unset_env:
            env_map.pop(k, None)
    if extra_env:
        env_map.update(extra_env)
    # Enforce disabled session bus unconditionally so extra_env cannot re-enable host D-Bus in the unit.
    env_map["DBUS_SESSION_BUS_ADDRESS"] = _get_isolate_mod().DBUS_DISABLED_ADDRESS
    lines: list[str] = []
    for k in sorted(env_map.keys()):
        ln = _format_env_file_line(k, env_map[k])
        if ln is not None:
            lines.append(ln)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + ("\n" if lines else ""))
    except Exception:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise
    os.chmod(path, 0o600)
    return env_map


def build_systemd_push_argv(
    info: dict[str, Any],
    git_args: list[str],
    *,
    cwd: str,
    env_file: str,
    unit_name: str,
    sock_dir: str | None = None,
    config_binds: list[tuple[str, str]] | None = None,
    uid: int | None = None,
    gid: int | None = None,
    runtime_dir: str | None = None,
    timeout_s: int = DEFAULT_PUSH_TIMEOUT_S,
    env: dict[str, str] | None = None,
    sudo_bin: str = SUDO_BIN,
    systemd_run_bin: str = SYSTEMD_RUN_BIN,
    writable_code: bool = False,
    writable_paths: list[str] | None = None,
    exclude_host_protect_under: tuple[str, ...] = (),
    include_worktree_deps: bool = True,
    extra_rw_binds: list[tuple[str, str]] | None = None,
    extra_ro_binds: list[tuple[str, str]] | None = None,
    extra_tmpfs: list[str] | None = None,
    extra_inaccessible: list[str] | None = None,
    mandatory_ro_extra: list[str] | None = None,
    extra_tmp_check_paths: list[str] | None = None,
    private_network: bool = False,
) -> list[str]:
    """Build the `sudo -n /usr/bin/systemd-run` command for a confined host op (push, merge-ff, ingest-install, dashboard deploy)."""
    mc_isolate = _get_isolate_mod()
    spec = mc_isolate.build_isolation_spec(info, env=env)
    real_uid = os.getuid() if uid is None else uid
    real_gid = os.getgid() if gid is None else gid

    def _is_under_tmp(p: str | None) -> bool:
        if not p:
            return False
        rp = os.path.realpath(p)
        return rp in ("/tmp", "/var/tmp") or rp.startswith(("/tmp/", "/var/tmp/"))

    # Enable PrivateTmp=yes whenever all working paths live outside /tmp (100% of production repos
    # under ~/Github and ~/.local/state), isolating /tmp/tmux-<uid> and other host /tmp sockets
    # while keeping /tmp owned by uid 0. Falls back to masking /tmp/tmux-<uid> for /tmp test fixtures.
    use_private_tmp = not any(
        _is_under_tmp(p)
        for p in (
            cwd,
            info.get("dir"),
            info.get("home"),
            *(dst for _src, dst in (config_binds or [])),
            *(dst for _src, dst in (extra_rw_binds or [])),
            *(src for src, _dst in (extra_rw_binds or [])),
            *(dst for _src, dst in (extra_ro_binds or [])),
            *(writable_paths or []),
            *(extra_tmp_check_paths or []),
        )
    )

    argv: list[str] = [
        sudo_bin,
        "-n",
        systemd_run_bin,
        f"--unit={unit_name}",
        f"--uid={real_uid}",
        f"--gid={real_gid}",
        "--pipe",
        "--wait",
        "--collect",
        "--quiet",
        f"--working-directory={cwd}",
        "-p",
        "NoNewPrivileges=yes",
        # Card autogrind-bwrap-dbus-herdr-escape: own PID namespace and /proc, so a repo hook cannot reach the host
        # mount namespace through another same-uid process's /proc/<pid>/root or read its environ (systemd >= 257).
        "-p",
        "PrivatePIDs=yes",
        # git runs as PID 1 there and ignores SIGTERM: a cancel or RuntimeMaxSec escalates to SIGKILL after 10 s.
        "-p",
        "TimeoutStopSec=10s",
        "-p",
        f"RuntimeMaxSec={max(10, int(timeout_s))}",
        "-p",
        f"EnvironmentFile={_systemd_quote_value(env_file)}",
    ]
    if use_private_tmp:
        argv.extend(["-p", "PrivateTmp=yes"])
    if private_network:
        argv.extend(["-p", "PrivateNetwork=yes"])

    seen_dests: set[str] = set()

    def add_ro_bind(src: str, dest: str) -> None:
        if ":" in src or ":" in dest:
            raise ValueError("colon in BindReadOnlyPaths source/destination is not allowed")
        if dest in seen_dests:
            return
        seen_dests.add(dest)
        argv.extend(["-p", f"BindReadOnlyPaths={_systemd_quote_value(src)}:{_systemd_quote_value(dest)}"])

    extra_tmpfs_real = [os.path.realpath(d) for d in (extra_tmpfs or []) if d and os.path.isdir(d)]
    for src, dest in extra_rw_binds or []:
        rsrc, rdest = os.path.realpath(src), os.path.realpath(dest)
        if ":" in rsrc or ":" in rdest:
            raise ValueError("colon in BindPaths source/destination is not allowed")
        argv.extend(["-p", f"BindPaths={_systemd_quote_value(rsrc)}:{_systemd_quote_value(rdest)}"])
    for src, dest in extra_ro_binds or []:
        add_ro_bind(os.path.realpath(src), os.path.realpath(dest))
    for src, dest in spec["ro_binds"]:
        if any(mc_isolate._is_under(os.path.realpath(dest), t) for t in extra_tmpfs_real):
            continue
        add_ro_bind(src, dest)
    for src, dest in config_binds or []:
        add_ro_bind(os.path.realpath(src), os.path.realpath(dest))

    tmpfs_targets = list(spec["tmpfs_dirs"])
    run_dir = runtime_dir if runtime_dir is not None else f"/run/user/{real_uid}"
    if run_dir and os.path.isdir(run_dir):
        tmpfs_targets.append(os.path.realpath(run_dir))
    tmpfs_targets.extend(extra_tmpfs_real)
    applied_tmpfs: list[str] = []
    extra_tmpfs_set = set(extra_tmpfs_real)
    for d in tmpfs_targets:
        if d in seen_dests:
            continue
        seen_dests.add(d)
        applied_tmpfs.append(d)
        # Extra tmpfs masks (broker pb root, ~/.ssh) may hold read-only binds below them (ingest shim bin dir):
        # a root-owned 0700 tmpfs would block the job uid from traversing to them, so allow search (no listing).
        mode = "0711" if d in extra_tmpfs_set else "0700"
        argv.extend(["-p", f"TemporaryFileSystem={_systemd_quote_value(d)}:mode={mode}"])

    inaccessible_extra: list[str] = []
    if env_file and os.path.exists(env_file):
        inaccessible_extra.append(env_file)
    for p in extra_inaccessible or []:
        if p and os.path.exists(p):
            inaccessible_extra.append(p)
    inaccessible = collect_broker_inaccessible_paths(
        info,
        uid=real_uid,
        home=info.get("home"),
        runtime_dir=runtime_dir,
        sock_dir=sock_dir,
        extra_paths=inaccessible_extra or None,
        env=env,
    )
    for p in inaccessible:
        if use_private_tmp and _is_under_tmp(p):
            continue
        if any(mc_isolate._is_under(p, t) for t in applied_tmpfs):
            continue
        if p in seen_dests:
            continue
        seen_dests.add(p)
        argv.extend(["-p", f"InaccessiblePaths={_systemd_quote_value(p)}"])

    # Default deny: $HOME read-only (ProtectHome=read-only), writable again only the authorized regions;
    # host-run files inside them read-only again (pinned against parent renames); host control sockets inaccessible.
    home_dir = os.path.realpath(info["home"])
    argv.extend(["-p", "ProtectHome=read-only"])
    # ProtectHome only covers /home, /root and /run/user. A HOME elsewhere (custom HOME, test fixtures under /tmp)
    # would stay writable, so mark it read-only explicitly; the narrower ReadWritePaths below still win.
    if not any(mc_isolate._is_under(home_dir, r) for r in ("/home", "/root", "/run/user")):
        if ":" in home_dir:
            raise ValueError("colon in ReadOnlyPaths path is not allowed")
        argv.extend(["-p", f"ReadOnlyPaths={_systemd_quote_value(home_dir)}"])
    if writable_paths is not None:
        writable = sorted({
            os.path.realpath(w) for w in writable_paths
            if w and mc_isolate._is_under(os.path.realpath(w), home_dir)
        })
    else:
        writable = [w for w in spec["job_writable"] if mc_isolate._is_under(w, home_dir)]
        if writable_code and mc_isolate._is_under(os.path.realpath(cwd), home_dir):
            writable.append(os.path.realpath(cwd))
        writable += mc_isolate._existing_real([os.path.join(home_dir, rel) for rel in BROKER_UNIT_RW_RELS])
        writable = sorted(set(writable))
    exclude_hp_real = [os.path.realpath(x) for x in exclude_host_protect_under if x]
    re_ro = [
        p for p in spec["host_protect"]
        if any(mc_isolate._is_under(p, w) for w in writable)
        and not any(mc_isolate._is_under(p, ex) for ex in exclude_hp_real)
    ]
    mandatory_ro = list(mc_isolate.mandatory_ro_paths(home_dir, writable))
    for p in mandatory_ro_extra or []:
        if p:
            rp = os.path.realpath(p)
            if rp not in mandatory_ro:
                mandatory_ro.append(rp)
    # Worktree dependency dirs are hard links into host checkouts and stores: a hook must not write them in place.
    # Tool caches inside node_modules (.vite, .cache, .vite-temp, .vitest-cache) stay writable over the RO node_modules.
    nm_caches: list[str] = []
    if include_worktree_deps:
        for w in spec["job_writable"]:
            if os.path.exists(os.path.join(w, ".git")):
                deps = mc_isolate.worktree_ro_dep_dirs(w, home=home_dir)
                re_ro += deps
                nm_caches += mc_isolate.node_modules_cache_dirs(w, deps)
    mandatory_ro = [p for p in mandatory_ro if p not in seen_dests and not any(mc_isolate._is_under(p, x) for x in inaccessible)]
    mandatory_set = set(mandatory_ro)
    re_ro = [p for p in re_ro if p not in seen_dests and p not in mandatory_set
             and not any(mc_isolate._is_under(p, x) for x in inaccessible)]
    socks = mc_isolate.home_control_sockets(home_dir, skip=[os.path.realpath(info["dir"])])
    hidden = [p for p in socks if p not in seen_dests and not any(mc_isolate._is_under(p, x) for x in inaccessible)]
    pin_targets = [
        *mandatory_ro, *re_ro, *hidden,
        *(os.path.realpath(dst) for _s, dst in (config_binds or [])),
        *(os.path.realpath(dst) for _s, dst in (extra_ro_binds or [])),
    ]
    pin_roots = [*writable, *(os.path.realpath(dst) for _s, dst in (extra_rw_binds or []))]
    for pin in mc_isolate.pin_inside(pin_targets, pin_roots):
        if ":" in pin:
            raise ValueError("colon in BindPaths path is not allowed")
        argv.extend(["-p", f"BindPaths={_systemd_quote_value(pin)}"])
    for w in writable:
        argv.extend(["-p", f"ReadWritePaths={_systemd_quote_value(w)}"])
    for p in sorted(mandatory_set):
        seen_dests.add(p)
        argv.extend(["-p", f"ReadOnlyPaths={_systemd_quote_value(p)}"])
    for p in sorted(set(re_ro)):
        seen_dests.add(p)
        argv.extend(["-p", f"ReadOnlyPaths=-{_systemd_quote_value(p)}"])
    for p in sorted(set(nm_caches)):
        if (
            p not in seen_dests
            and not any(mc_isolate._is_under(p, x) for x in mandatory_set)
            and not any(mc_isolate._is_under(p, x) for x in inaccessible)
        ):
            argv.extend(["-p", f"ReadWritePaths=-{_systemd_quote_value(p)}"])
    for p in sorted(set(hidden)):
        seen_dests.add(p)
        argv.extend(["-p", f"InaccessiblePaths=-{_systemd_quote_value(p)}"])
    argv.append("--")
    argv.extend(git_args)
    return argv


def build_git_push_command(
    info: dict[str, Any],
    push_args: list[str],
    *,
    needs_gh_token: bool,
    git_bin: str | None = None,
    gh_bin: str = GH_BIN,
) -> list[str]:
    """Build the inner `git` argv with explicit safety `-c` overrides."""
    exe = git_bin or resolve_real_git(info.get("bin_dir"))
    ssh_shim = os.path.join(info["bin_dir"], "ssh")
    cmd = [
        exe,
        "-c",
        "core.fsmonitor=false",
        "-c",
        f"core.sshCommand={ssh_shim}",
        "-c",
        "protocol.ext.allow=never",
    ]
    if needs_gh_token:
        cmd.extend(
            [
                "-c",
                "credential.https://github.com.helper=",
                "-c",
                f"credential.https://github.com.helper=!{gh_bin} auth git-credential",
                "-c",
                "credential.https://gist.github.com.helper=",
                "-c",
                f"credential.https://gist.github.com.helper=!{gh_bin} auth git-credential",
            ]
        )
    cmd.append("push")
    cmd.extend(push_args)
    return cmd

def _send_frame(conn: socket.socket, payload: dict[str, Any]) -> bool:
    try:
        conn.sendall((json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8"))
        return True
    except OSError:
        return False


def _stop_systemd_unit(unit_name: str, *, sudo_bin: str = SUDO_BIN, systemctl_bin: str = SYSTEMCTL_BIN) -> None:
    if not unit_name or not os.path.isfile(sudo_bin) or not os.path.isfile(systemctl_bin):
        return
    try:
        subprocess.run(
            [sudo_bin, "-n", systemctl_bin, "stop", "--no-block", f"{unit_name}.service"],
            capture_output=True,
            timeout=5,
            check=False,
        )
    except Exception:
        pass


def _append_audit_record(audit_path: str | None, record: dict[str, Any]) -> None:
    if not audit_path:
        return
    try:
        parent = os.path.dirname(audit_path)
        if parent:
            os.makedirs(parent, mode=0o700, exist_ok=True)
        with open(audit_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
    except OSError:
        pass


def _peer_uid(conn: socket.socket) -> int | None:
    if not hasattr(socket, "SO_PEERCRED"):
        return os.getuid()
    try:
        creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        _pid, uid, _gid = struct.unpack("3i", creds)
        return uid
    except OSError:
        return None


def _read_request_line(conn: socket.socket, max_bytes: int = MAX_REQUEST_BYTES) -> tuple[bool, str, bytes]:
    buf = bytearray()
    conn.settimeout(10.0)
    try:
        while len(buf) <= max_bytes:
            chunk = conn.recv(4096)
            if not chunk:
                break
            nl = chunk.find(b"\n")
            if nl != -1:
                buf.extend(chunk[:nl])
                if len(buf) > max_bytes:
                    return False, "request exceeds 64 KiB limit", b""
                return True, "", bytes(buf)
            buf.extend(chunk)
        if len(buf) > max_bytes:
            return False, "request exceeds 64 KiB limit", b""
        if not buf:
            return False, "empty request", b""
        return True, "", bytes(buf)
    except socket.timeout:
        return False, "timed out reading request", b""
    except OSError as e:
        return False, f"socket read error: {e}", b""
    finally:
        try:
            conn.settimeout(None)
        except OSError:
            pass


def _stream_subprocess(
    cmd: list[str],
    conn: socket.socket,
    *,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
    timeout_s: int = DEFAULT_PUSH_TIMEOUT_S,
    on_cancel: Callable[[], None] | None = None,
) -> int:
    """Spawn `cmd`, stream stdout/stderr frames to `conn`, and cancel cleanly on disconnect or timeout."""
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert proc.stdout is not None and proc.stderr is not None
    os.set_blocking(proc.stdout.fileno(), False)
    os.set_blocking(proc.stderr.fileno(), False)

    sel = selectors.DefaultSelector()
    sel.register(proc.stdout, selectors.EVENT_READ, "stdout")
    sel.register(proc.stderr, selectors.EVENT_READ, "stderr")
    sel.register(conn, selectors.EVENT_READ, "client")

    deadline = time.monotonic() + max(5, int(timeout_s))
    cancelled = False
    open_pipes = 2

    def cancel_proc(reason: str | None = None) -> None:
        nonlocal cancelled
        if cancelled:
            return
        cancelled = True
        if reason:
            _send_frame(
                conn,
                {"type": "stderr", "b64": base64.b64encode(f"mc-push-broker: {reason}\n".encode("utf-8")).decode("ascii")},
            )
        if on_cancel:
            try:
                on_cancel()
            except Exception:
                pass
        try:
            proc.terminate()
        except OSError:
            pass

    try:
        conn.settimeout(5.0)
    except OSError:
        pass
    try:
        while open_pipes > 0:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                cancel_proc(f"timed out after {timeout_s}s")
                break
            events = sel.select(timeout=min(0.5, remaining))
            if not events:
                continue
            for key, _mask in events:
                tag = key.data
                if tag == "client":
                    try:
                        peek = conn.recv(64)
                    except OSError:
                        peek = b""
                    if not peek:
                        cancel_proc(None)
                        return 130
                    continue
                pipe = key.fileobj
                try:
                    data = os.read(pipe.fileno(), 16384)
                except BlockingIOError:
                    continue
                except OSError:
                    data = b""
                if not data:
                    sel.unregister(pipe)
                    try:
                        pipe.close()
                    except OSError:
                        pass
                    open_pipes -= 1
                    continue
                ok = _send_frame(
                    conn,
                    {"type": tag, "b64": base64.b64encode(data).decode("ascii")},
                )
                if not ok:
                    cancel_proc(None)
                    return 130
    finally:
        sel.close()
        for p in (proc.stdout, proc.stderr):
            try:
                p.close()
            except OSError:
                pass
        rc = 130 if cancelled else 1
        try:
            rc = proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                rc = proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                rc = 124 if time.monotonic() >= deadline else 130

    if cancelled:
        return 124 if time.monotonic() >= deadline else 130
    return rc if rc >= 0 else 128 + abs(rc)


def _snapshot_origin_urls(common_dirs: frozenset[str], *, bin_dir: str | None = None) -> dict[str, str]:
    """Snapshot `remote.origin.url` for each authorized repo before bwrap starts (ingest-install and service-deploy)."""
    git_bin = resolve_real_git(bin_dir)
    out: dict[str, str] = {}
    cfg_env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    for common in sorted(common_dirs):
        if not os.path.isdir(common):
            continue
        cfg = os.path.join(common, "config")
        try:
            st = os.lstat(cfg)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        cp = subprocess.run(
            [git_bin, "config", "--file", cfg, "--no-includes", "--get", "remote.origin.url"],
            capture_output=True, text=True, timeout=10, check=False, env=cfg_env,
        )
        if cp.returncode == 0:
            url = cp.stdout.strip()
            if url and not url.startswith("-") and not _has_ctrl_or_nul(url):
                out[common] = url
    return out


class PushBrokerServer:
    """Single-worker Unix-socket push broker running in the parent host process outside bwrap."""

    def __init__(
        self,
        info: dict[str, Any],
        *,
        allowed_common_dirs: frozenset[str],
        state_dir: str,
        timeout_s: int = DEFAULT_PUSH_TIMEOUT_S,
        base_env: dict[str, str] | None = None,
        runner: Callable[..., int] | None = None,
        ingest_runner: Callable[..., int] | None = None,
        dashboard_deploy_runner: Callable[..., int] | None = None,
        npm_ci_runner: Callable[..., int] | None = None,
        systemctl_runner: Callable[[list[str]], tuple[int, str, str]] | None = None,
        origin_head_resolver: Callable[..., Any] | None = None,
        mirror_syncer: Callable[..., tuple[bool, str]] | None = None,
        gh_token_resolver: Callable[[], str | None] | None = None,
        sudo_bin: str = SUDO_BIN,
        systemd_run_bin: str = SYSTEMD_RUN_BIN,
        systemctl_bin: str = SYSTEMCTL_BIN,
        runtime_dir: str | None = None,
    ) -> None:
        self.info = info
        self.profile = info["profile"]
        self.allowed_common_dirs = frozenset(os.path.realpath(p) for p in allowed_common_dirs if p)
        self.state_dir = os.path.abspath(state_dir)
        self.audit_path = os.path.join(self.state_dir, "push-broker.jsonl")
        self.timeout_s = max(10, int(timeout_s))
        self.base_env = dict(os.environ if base_env is None else base_env)
        self.runner = runner
        self.ingest_runner = ingest_runner
        self.dashboard_deploy_runner = dashboard_deploy_runner
        self.npm_ci_runner = npm_ci_runner
        self.systemctl_runner = systemctl_runner
        self.origin_head_resolver = origin_head_resolver
        self.mirror_syncer = mirror_syncer
        self.gh_token_resolver = gh_token_resolver
        mc_isolate = _get_isolate_mod()
        self.origin_urls: dict[str, str] = (
            _snapshot_origin_urls(self.allowed_common_dirs, bin_dir=info.get("bin_dir"))
            if mc_isolate.normalize_profile(self.profile) in ("ingest-install", "service-deploy")
            else {}
        )
        self.sudo_bin = sudo_bin
        self.systemd_run_bin = systemd_run_bin
        self.systemctl_bin = systemctl_bin
        self.runtime_dir = runtime_dir
        # Card fm-isolate-tmp-locks-not-shared: host lock files that the launcher bound into this job's sandbox. The
        # job's own `flock` on these is the host lock, so host ops must not take them again (mc_host_gate merge-ff).
        self.shared_lock_files: frozenset[str] = frozenset()
        self.token = secrets.token_hex(32)
        # Keep broker runtime dirs under info["dir"]/pb/ (read-only inside bwrap -> EROFS against tampering).
        self.pb_root = os.path.join(self.info["dir"], "pb")
        os.makedirs(self.pb_root, mode=0o700, exist_ok=True)
        os.chmod(self.pb_root, 0o700)
        cand_sock_dir = os.path.join(self.pb_root, f"s-{secrets.token_hex(4)}")
        if len(os.path.join(cand_sock_dir, "p.sock").encode("utf-8")) <= 100:
            os.makedirs(cand_sock_dir, mode=0o700, exist_ok=True)
            os.chmod(cand_sock_dir, 0o700)
            self.sock_dir = cand_sock_dir
            self.sock_dir_needs_ro_bind = False
        else:
            self.sock_dir = tempfile.mkdtemp(prefix="mc-pb-")
            os.chmod(self.sock_dir, 0o700)
            self.sock_dir_needs_ro_bind = True
        self.sock_path = os.path.join(self.sock_dir, "p.sock")
        self._stop_event = threading.Event()
        self._active_unit: str | None = None
        self._srv: socket.socket | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(self.sock_path)
        os.chmod(self.sock_path, 0o600)
        srv.listen(4)
        srv.settimeout(0.25)
        self._srv = srv
        self._thread = threading.Thread(target=self._serve_loop, name="mc-push-broker", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        unit = self._active_unit
        if unit:
            _stop_systemd_unit(unit, sudo_bin=self.sudo_bin, systemctl_bin=self.systemctl_bin)
        if self._srv is not None:
            try:
                self._srv.close()
            except OSError:
                pass
        if self._thread is not None:
            self._thread.join(timeout=3.0)
        shutil.rmtree(self.sock_dir, ignore_errors=True)

    def _serve_loop(self) -> None:
        assert self._srv is not None
        while not self._stop_event.is_set():
            try:
                conn, _ = self._srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                self._handle_connection(conn)
            except Exception as e:
                _send_frame(
                    conn,
                    {
                        "type": "stderr",
                        "b64": base64.b64encode(f"mc-push-broker: internal error: {e}\n".encode("utf-8")).decode("ascii"),
                    },
                )
                _send_frame(conn, {"type": "exit", "code": 126})
            finally:
                try:
                    conn.close()
                except OSError:
                    pass

    def _deny(
        self,
        conn: socket.socket,
        reason: str,
        *,
        t0: float,
        cwd: str = "",
        common_dir: str = "",
        argv: list[str] | None = None,
    ) -> None:
        msg = f"mc-push-broker: refused: {reason}\n"
        _send_frame(conn, {"type": "stderr", "b64": base64.b64encode(msg.encode("utf-8")).decode("ascii")})
        _send_frame(conn, {"type": "exit", "code": 126})
        _append_audit_record(
            self.audit_path,
            {
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "profile": self.profile,
                "cwd": cwd,
                "common_dir": common_dir,
                "argv": list(argv or []),
                "decision": "deny",
                "reason": reason,
                "exit_code": 126,
                "duration_ms": int((time.monotonic() - t0) * 1000),
            },
        )

    def _handle_connection(self, conn: socket.socket) -> None:
        t0 = time.monotonic()
        peer_uid = _peer_uid(conn)
        if peer_uid is None or peer_uid != os.getuid():
            self._deny(conn, "peer uid mismatch", t0=t0)
            return

        ok, err, raw_line = _read_request_line(conn)
        if not ok:
            self._deny(conn, err, t0=t0)
            return

        try:
            req = json.loads(raw_line.decode("utf-8"))
        except Exception:
            self._deny(conn, "invalid JSON request", t0=t0)
            return
        if not isinstance(req, dict):
            self._deny(conn, "request must be a JSON object", t0=t0)
            return

        tok = req.get("token")
        if not isinstance(tok, str) or not hmac.compare_digest(tok, self.token):
            self._deny(conn, "invalid session token", t0=t0)
            return

        if req.get("op") is not None:
            # Card autogrind-bwrap-dbus-herdr-escape: host ops (merge-ff into a protected main checkout,
            # restart-when-idle) that the sandbox can no longer do itself.
            import mc_host_gate

            mc_host_gate.handle_host_op(self, conn, req, t0)
            return

        req_cwd = req.get("cwd")
        req_argv = req.get("argv")
        if not isinstance(req_cwd, str) or not isinstance(req_argv, list):
            self._deny(conn, "missing cwd or argv", t0=t0)
            return

        ok, err, parsed = parse_git_push_argv(req_argv, cwd=req_cwd)
        if not ok:
            self._deny(conn, err, t0=t0, cwd=req_cwd, argv=[str(x) for x in req_argv])
            return

        eff_cwd = parsed["effective_cwd"]
        if not os.path.isdir(eff_cwd):
            self._deny(conn, f"directory does not exist: {eff_cwd}", t0=t0, cwd=eff_cwd, argv=req_argv)
            return
        real_cwd = os.path.realpath(eff_cwd)

        git_bin = resolve_real_git(self.info.get("bin_dir"))
        repo_dirs = _resolve_repo_dirs(real_cwd, git_bin=git_bin)
        if repo_dirs is None:
            self._deny(conn, f"not inside a git worktree: {real_cwd}", t0=t0, cwd=real_cwd, argv=req_argv)
            return
        toplevel, git_dir, common_dir = repo_dirs

        if not self.allowed_common_dirs or common_dir not in self.allowed_common_dirs:
            self._deny(
                conn,
                f"repository is outside this job's authorized repo scope ({common_dir})",
                t0=t0,
                cwd=real_cwd,
                common_dir=common_dir,
                argv=req_argv,
            )
            return

        mc_isolate = _get_isolate_mod()
        blocked_hashes = mc_isolate._load_blocked_hashes(self.info["blocked_hosts"])

        os.makedirs(self.pb_root, mode=0o700, exist_ok=True)
        req_dir = tempfile.mkdtemp(prefix="r-", dir=self.pb_root)
        os.chmod(req_dir, 0o700)
        unit_name = f"mc-push-{os.getpid()}-{secrets.token_hex(4)}"
        try:
            ok, err, config_binds, snap_entries = snapshot_and_validate_repo_config(
                toplevel,
                git_dir,
                common_dir,
                work_dir=req_dir,
                home_dir=self.info["home"],
                git_bin=git_bin,
            )
            if not ok:
                self._deny(conn, err, t0=t0, cwd=real_cwd, common_dir=common_dir, argv=req_argv)
                return

            ok, err, remote_meta = check_push_remote(
                parsed["remote"],
                real_cwd=real_cwd,
                snap_entries=snap_entries,
                profile=self.profile,
                blocked_hashes=blocked_hashes,
                git_bin=git_bin,
            )
            if not ok:
                self._deny(conn, err, t0=t0, cwd=real_cwd, common_dir=common_dir, argv=req_argv)
                return

            needs_gh = bool(remote_meta.get("needs_gh_token"))
            gh_token = None
            if needs_gh:
                if self.gh_token_resolver is not None:
                    gh_token = self.gh_token_resolver()
                else:
                    gh_token = resolve_github_token(env=self.base_env)

            env_file = os.path.join(req_dir, "env")
            broker_env = write_broker_env_file(env_file, self.info, base_env=self.base_env, gh_token=gh_token)
            git_cmd = build_git_push_command(
                self.info,
                parsed["push_args"],
                needs_gh_token=needs_gh,
                git_bin=git_bin,
            )
            if self.runner is not None:
                rc = self.runner(
                    conn=conn,
                    cwd=real_cwd,
                    git_cmd=git_cmd,
                    broker_env=broker_env,
                    env_file=env_file,
                    config_binds=config_binds,
                    unit_name=unit_name,
                    timeout_s=self.timeout_s,
                )
            else:
                avail_ok, avail_err = check_systemd_push_available(
                    sudo_bin=self.sudo_bin, systemd_run_bin=self.systemd_run_bin
                )
                if not avail_ok:
                    self._deny(
                        conn,
                        f"systemd-run mount-namespace isolation unavailable ({avail_err})",
                        t0=t0,
                        cwd=real_cwd,
                        common_dir=common_dir,
                        argv=req_argv,
                    )
                    return
                try:
                    push_worktrees = _authorized_push_worktrees(
                        self.info.get("job_writable"),
                        self.allowed_common_dirs,
                        toplevel=toplevel,
                        git_dir=git_dir,
                        common_dir=common_dir,
                    )
                    mc_isolate.unlink_stale_pnpm_node_modules(
                        push_worktrees,
                        home=self.info.get("home"),
                        only_if_hardlinked=True,
                    )
                    mc_isolate.ensure_node_modules_cache_dirs(push_worktrees)
                    systemd_argv = build_systemd_push_argv(
                        self.info,
                        git_cmd,
                        cwd=real_cwd,
                        env_file=env_file,
                        unit_name=unit_name,
                        sock_dir=self.sock_dir,
                        config_binds=config_binds,
                        runtime_dir=self.runtime_dir,
                        timeout_s=self.timeout_s,
                        env=self.base_env,
                        sudo_bin=self.sudo_bin,
                        systemd_run_bin=self.systemd_run_bin,
                    )
                except ValueError as e:
                    self._deny(
                        conn,
                        f"cannot build systemd-run confinement: {e}",
                        t0=t0,
                        cwd=real_cwd,
                        common_dir=common_dir,
                        argv=req_argv,
                    )
                    return

                self._active_unit = unit_name
                try:
                    rc = _stream_subprocess(
                        systemd_argv,
                        conn,
                        timeout_s=self.timeout_s,
                        on_cancel=lambda: _stop_systemd_unit(
                            unit_name, sudo_bin=self.sudo_bin, systemctl_bin=self.systemctl_bin
                        ),
                    )
                finally:
                    self._active_unit = None

            _send_frame(conn, {"type": "exit", "code": int(rc)})
            _append_audit_record(
                self.audit_path,
                {
                    "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "profile": self.profile,
                    "cwd": real_cwd,
                    "common_dir": common_dir,
                    "argv": req_argv,
                    "decision": "allow",
                    "reason": "",
                    "exit_code": int(rc),
                    "duration_ms": int((time.monotonic() - t0) * 1000),
                },
            )
        finally:
            shutil.rmtree(req_dir, ignore_errors=True)


def run_bwrap_with_push_broker(
    info: dict[str, Any],
    cmd: list[str],
    *,
    state_dir: str,
    home: str | None = None,
) -> int:
    """Start a per-session host push broker, spawn bwrap as a child, and clean up on exit."""
    mc_isolate = _get_isolate_mod()
    host_env = dict(os.environ)

    allowed_spec = (host_env.get("MC_ISOLATE_ALLOWED_REPO") or "").strip()
    allowed_set: set[str] = set()
    if allowed_spec:
        for entry in allowed_spec.split(os.pathsep):
            common = resolve_repo_common_dir(entry)
            if common:
                allowed_set.add(common)
    else:
        common = resolve_repo_common_dir(os.getcwd())
        if common:
            allowed_set.add(common)

    timeout_s = DEFAULT_PUSH_TIMEOUT_S
    raw_to = (host_env.get("MC_PUSH_BROKER_TIMEOUT_S") or "").strip()
    if raw_to.isdigit() and int(raw_to) >= 10:
        timeout_s = int(raw_to)

    # Card autogrind-bwrap-dbus-herdr-escape: the authorized repos' hooks dirs become read-only (bwrap and broker unit).
    # The job's worktree (launch cwd) and the authorized git dirs stay writable inside the read-only ~/Github.
    job_writable: set[str] = set(allowed_set)
    for entry in [os.getcwd(), *(allowed_spec.split(os.pathsep) if allowed_spec else [])]:
        dirs = _resolve_repo_dirs(os.path.realpath(entry), git_bin=resolve_real_git()) if os.path.isdir(entry) else None
        # A linked worktree only (git dir != common dir): a main checkout stays read-only (host code runs from it)
        # and is updated through the broker's merge-ff op.
        if dirs and dirs[2] in allowed_set and dirs[1] != dirs[2]:
            job_writable.add(dirs[0])
    info = {**info, "repo_common_dirs": sorted(allowed_set), "job_writable": sorted(job_writable)}
    mc_isolate.ensure_repo_hooks_dirs(allowed_set)
    mc_isolate.ensure_repo_config_files(allowed_set)
    mc_isolate.ensure_host_protect_dirs(info["home"])
    mc_isolate.ensure_host_protect_files(info["home"])
    mc_isolate.unlink_stale_pnpm_node_modules(job_writable, home=info["home"])
    mc_isolate.ensure_node_modules_cache_dirs(job_writable)

    import mc_host_gate

    mc_host_gate.sweep_stale_session_dirs(os.path.join(info["dir"], "pb"))
    broker = PushBrokerServer(
        info,
        allowed_common_dirs=frozenset(allowed_set),
        state_dir=state_dir,
        timeout_s=timeout_s,
        base_env=host_env,
    )
    broker.start()

    herdr_proxy = None
    relay = None
    child: subprocess.Popen[bytes] | None = None
    netns_fds: list[int] = []
    pause_snapshots: list[tuple[str, int, int, int]] = []
    pending_signal: list[int] = []
    prev_sigint = signal.getsignal(signal.SIGINT)
    prev_sigterm = signal.getsignal(signal.SIGTERM)
    prev_sighup = signal.getsignal(signal.SIGHUP)
    signals_installed = False

    def forward_signal(signum: int, _frame: Any) -> None:
        if child is not None and child.poll() is None:
            try:
                child.send_signal(signum)
            except OSError:
                pass
        elif child is None:
            pending_signal.append(signum)

    try:
        herdr_proxy = mc_host_gate.start_herdr_proxy(
            host_env, broker.sock_dir, home=info["home"], audit_path=broker.audit_path
        )
        extra_env = {
            "MC_PUSH_BROKER_SOCK": broker.sock_path,
            "MC_PUSH_BROKER_TOKEN": broker.token,
        }
        # The session keyring (D-Bus) is masked inside bwrap: resolve the GitHub token here, on the host, into a 0600 file
        # in the per-session broker dir (read-only inside bwrap, removed at exit). The gh and git shims read it per call,
        # so the token never sits in the pane environment or in bwrap's argv.
        gh_token = broker.gh_token_resolver() if broker.gh_token_resolver is not None else resolve_github_token(env=host_env)
        if gh_token:
            tok_path = os.path.join(broker.sock_dir, "gh-token")
            fd = os.open(tok_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(gh_token)
            extra_env["MC_GH_TOKEN_FILE"] = tok_path
        checkouts = mc_host_gate.brokered_checkouts(info, broker.allowed_common_dirs)
        if checkouts:
            extra_env["MC_ISOLATE_BROKERED_CHECKOUTS"] = os.pathsep.join(checkouts)
        # Card fm-isolate-tmp-locks-not-shared: `flock /tmp/<repo>-{integrate,prepush}.lock` in the job prompt must lock
        # the host files, not files in the sandbox's private /tmp: bind them in, and tell the broker which ones the
        # job's own flock now takes (merge-ff must not wait on them; set below from the final bwrap argv).
        shared_locks = mc_isolate.shared_lock_binds(mc_isolate.ensure_shared_lock_files(checkouts))
        if info["profile"] in mc_isolate.HOME_RW_PROFILE_FILES:
            xdg_state = (host_env.get("XDG_STATE_HOME") or "").strip()
            if xdg_state:
                expected_state = os.path.realpath(os.path.join(info["home"], ".local", "state"))
                if os.path.realpath(xdg_state) != expected_state:
                    print(
                        f"mc-isolate: WARNING: XDG_STATE_HOME={xdg_state!r} differs from {expected_state!r}; "
                        f"profile {info['profile']} binds only fixed files under {expected_state}",
                        file=sys.stderr,
                    )
            mc_isolate.ensure_profile_rw_files(info["home"], info["profile"])

        extra_ro_binds = [(broker.sock_dir, broker.sock_dir)] if broker.sock_dir_needs_ro_bind else None
        import mc_netns
        import mc_relay_forwarder

        use_netns = mc_netns.enabled(host_env)
        if not use_netns:
            print("mc-isolate: WARNING: the sandbox network filter is OFF (MC_ISOLATE_NETNS=0): this job can reach "
                  "every host loopback service", file=sys.stderr)
        info_r = info_w = block_r = block_w = -1
        if use_netns:
            info_r, info_w = os.pipe()
            block_r, block_w = os.pipe()
            netns_fds.extend([info_r, info_w, block_r, block_w])
            relay = mc_relay_forwarder.start_relay_forwarder(info["home"], broker.sock_dir)
            if relay is not None:
                endpoints = os.path.join(info["home"], mc_relay_forwarder.RELAY_ENDPOINTS_REL)
                extra_ro_binds = [*(extra_ro_binds or []), (relay.view, endpoints)]
        bwrap_argv = mc_isolate.build_bwrap_argv(
            info,
            cmd,
            env=host_env,
            extra_env=extra_env,
            unset_env=("MC_ISOLATE_ALLOWED_REPO", "MC_PUSH_BROKER_TIMEOUT_S", "GH_TOKEN", "GITHUB_TOKEN"),
            extra_ro_binds=extra_ro_binds,
            herdr_proxy_sock=herdr_proxy.sock_path if herdr_proxy is not None else None,
            own_session_dir=broker.sock_dir,
            require_mandatory_ro=True,
            netns_fds=(info_w, block_r) if use_netns else None,
            shared_lock_files=shared_locks,
        )
        # Exactly the lock files that bwrap binds (the `--ro-bind p p` pairs before `-- <cmd>`), set before bwrap starts.
        bwrap_opts = bwrap_argv[:len(bwrap_argv) - len(cmd) - 1]
        bound = {bwrap_opts[i + 1] for i in range(len(bwrap_opts) - 2)
                 if bwrap_opts[i] == "--ro-bind" and bwrap_opts[i + 1] == bwrap_opts[i + 2]}
        broker.shared_lock_files = frozenset(p for p in shared_locks if p in bound)
        rw_bound = {bwrap_opts[i + 1] for i in range(len(bwrap_opts) - 2)
                    if bwrap_opts[i] == "--bind" and bwrap_opts[i + 1] == bwrap_opts[i + 2]}
        pause_snapshots = mc_isolate.snapshot_profile_pause_files(
            info["home"], info["profile"], bound_paths=rw_bound
        )
        if use_netns and not mc_netns.pasta_available():
            print("mc-isolate: pasta/ip missing; the sandbox network filter cannot start "
                  "(MC_ISOLATE_NETNS=0 on the host turns it off)", file=sys.stderr)
            return 126
        if use_netns and not mc_netns.bot_sandbox_listening():
            # Deliberate: the filter stays on (security first). The job runs, but bot calls (/post, receipts) fail
            # until the bot runs with its sandbox listener (restart, card bwrap-loopback-filter).
            print(f"mc-isolate: WARNING: the bot's sandbox listener 127.0.0.1:{mc_netns.BOT_SANDBOX_PORT} does not "
                  "answer; bot posts from this job fail until the bot restarts", file=sys.stderr)
        if use_netns and (lowat_warn := mc_netns.notsent_lowat_warning()):
            print(lowat_warn, file=sys.stderr)  # card rig-sandbox-upload-stall: the job runs; large uploads stall

        # Use a Python handler (not SIG_IGN) so the child resets SIGINT to SIG_DFL across exec().
        signal.signal(signal.SIGINT, lambda _signum, _frame: None)
        signal.signal(signal.SIGTERM, forward_signal)
        signal.signal(signal.SIGHUP, forward_signal)
        signals_installed = True
        if pending_signal:
            return 128 + pending_signal[0]
        child = subprocess.Popen(bwrap_argv, pass_fds=(info_w, block_r) if use_netns else ())
        ns_pid = 0
        if use_netns:
            for fd in (info_w, block_r):
                os.close(fd)
                netns_fds.remove(fd)
            try:
                netns_fds.remove(info_r)  # read_child_pid closes it
                ns_pid = mc_netns.read_child_pid(info_r)
                mc_netns.setup(ns_pid, profile=info["profile"],
                               relay=(relay.port, relay.listen_port) if relay is not None else None)
                os.write(block_w, b"1")
            except BaseException as e:
                # Kill before the finally closes block_w: EOF on --block-fd would release the job unfiltered. The
                # namespace's init (ns_pid) waits on that fd and does not die with bwrap's outer process by itself.
                if ns_pid:
                    try:
                        os.kill(ns_pid, signal.SIGKILL)
                    except OSError:
                        pass
                child.kill()
                child.wait()
                if not isinstance(e, Exception):
                    raise
                print(f"mc-isolate: sandbox network filter failed, job not started: {e}", file=sys.stderr)
                return 126
            finally:
                netns_fds.remove(block_w)
                os.close(block_w)
        if pending_signal and child.poll() is None:
            try:
                child.send_signal(pending_signal[0])
            except OSError:
                pass
        rc = child.wait()
        return rc if rc >= 0 else 128 + abs(rc)
    finally:
        for fd in netns_fds:
            try:
                os.close(fd)
            except OSError:
                pass
        if signals_installed:
            signal.signal(signal.SIGINT, prev_sigint)
            signal.signal(signal.SIGTERM, prev_sigterm)
            signal.signal(signal.SIGHUP, prev_sighup)
        if herdr_proxy is not None:
            herdr_proxy.stop()
        if relay is not None:
            relay.stop()
        broker.stop()
        if pause_snapshots and child is not None and child.poll() is not None:
            try:
                mc_isolate.expire_profile_pause_files(pause_snapshots, home=info["home"], profile=info["profile"])
            except OSError:
                pass


def run_push_client(argv: list[str], *, payload: dict[str, Any] | None = None) -> int:
    """In-sandbox client invoked by `<bin_dir>/git` for `git push` commands (or a host op `payload`)."""
    sock_path = os.environ.get("MC_PUSH_BROKER_SOCK") or ""
    token = os.environ.get("MC_PUSH_BROKER_TOKEN") or ""
    if not sock_path or not token:
        print("mc-push-broker: missing MC_PUSH_BROKER_SOCK or MC_PUSH_BROKER_TOKEN", file=sys.stderr)
        return 126

    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    interrupted_code: list[int] = []

    def on_sig(signum: int, _frame: Any) -> None:
        interrupted_code.append(128 + signum)
        try:
            sock.close()
        except OSError:
            pass

    prev_int = signal.signal(signal.SIGINT, on_sig)
    prev_term = signal.signal(signal.SIGTERM, on_sig)
    try:
        try:
            sock.connect(sock_path)
        except OSError as e:
            print(f"mc-push-broker: failed to connect to push broker ({e})", file=sys.stderr)
            return 126

        body: dict[str, Any] = {"token": token, "cwd": os.getcwd()}
        body.update(payload if payload is not None else {"argv": list(argv)})
        encoded = (json.dumps(body, separators=(",", ":")) + "\n").encode("utf-8")
        if len(encoded) > MAX_REQUEST_BYTES:
            print("mc-push-broker: refused: request exceeds 64 KiB limit", file=sys.stderr)
            return 126
        sock.sendall(encoded)

        buf = bytearray()
        exit_code: int | None = None
        while True:
            try:
                chunk = sock.recv(16384)
            except OSError:
                break
            if not chunk:
                break
            buf.extend(chunk)
            while True:
                nl = buf.find(b"\n")
                if nl == -1:
                    break
                line = bytes(buf[:nl])
                del buf[: nl + 1]
                if not line:
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                mtype = msg.get("type")
                if mtype == "stdout":
                    data = base64.b64decode(msg.get("b64") or "")
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()
                elif mtype == "stderr":
                    data = base64.b64decode(msg.get("b64") or "")
                    sys.stderr.buffer.write(data)
                    sys.stderr.buffer.flush()
                elif mtype == "exit":
                    exit_code = int(msg.get("code", 1))
                    return exit_code

        if interrupted_code:
            return interrupted_code[0]
        if exit_code is None:
            print("mc-push-broker: connection closed before push completed", file=sys.stderr)
            return 126
        return exit_code
    finally:
        signal.signal(signal.SIGINT, prev_int)
        signal.signal(signal.SIGTERM, prev_term)
        try:
            sock.close()
        except OSError:
            pass
