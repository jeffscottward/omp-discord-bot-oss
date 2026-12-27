#!/usr/bin/env python3
"""Rig overflow routing to omarchy-mac over SSH (card fm-spawn-rig-default-mac-overflow).

Owner instruction (2026-12-08):
"Make Rig default, once boat runs out, until next month bill cycle. Rig overflow will then go to Mac."

Design rules:
- Non-disruptive: headless execution over `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes omarchy-mac`
  under `/tmp/fm-mac-worker/` with `nice -n 10`. Never opens GUI/Herdr windows, steals focus, or writes
  into `omarchy-mac` top-level `~` or user folders.
- Strict eligibility: never routes `boatOnly` cards, rig-bound tasks (systemd, Herdr, GPU/audio/desktop,
  rig files, RemoteVPS, KB, rig-only GitLab, local-only risks), or browser/GPU rendering tests to the MacBook.
- Bounded concurrency: default cap of 3 concurrent Mac overflow jobs (`FM_MAC_MAX_JOBS` / `macOverflowMax`).
- Kill switch: `~/.local/state/fm-spawn/mac-overflow.off` or `FM_MAC_OVERFLOW=0|off|false|no`.
- No usable model on the Mac (license or quota stop, card mac-worker-antigravity-license): fm-mac-worker moves the
  job back to the rig and writes `mac-model-pause.json`; no job goes to the Mac until the pause ends.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from collections.abc import Callable, Iterable

import fm_agquota
import fm_boat

HERE = os.path.dirname(os.path.realpath(__file__))
HOME = os.path.expanduser("~")
STATE = os.environ.get("FM_SPAWN_STATE") or os.path.join(HOME, ".local", "state", "fm-spawn")
MAC_HOST = os.environ.get("FM_MAC_HOST") or "omarchy-mac"
RIG_HOST = os.environ.get("FM_RIG_HOST") or "omarchy-rig"
MAC_OFF_FLAG = os.path.join(STATE, "mac-overflow.off")
MAC_HEALTH_STATE = os.path.join(STATE, "mac-health.json")
MAC_LEDGER = os.path.join(STATE, "mac-jobs.jsonl")
MAC_WORKER_BIN = os.path.join(HERE, "fm-mac-worker")

MODEL_PAUSE_NAME = "mac-model-pause.json"  # next to MAC_OFF_FLAG
MODEL_PAUSE_MAX_MS = 6 * 3600_000  # then one job tests the Mac again (a failed test costs about 10 s and no try)
MOVED = "moved"  # ledger event: the job left the Mac because no model worked there
NO_WORK = "no-work"  # ledger event: the run ended on something else before its first tool call

DEFAULT_MAC_MAX_JOBS = 3
HEALTH_OK_TTL_MS = 60_000
HEALTH_FAIL_TTL_MS = 120_000
SSH_TIMEOUT_S = 5
MAC_LANE_SENTINEL = "__mac__"

_OFF_VALUES = frozenset({"0", "off", "false", "no"})
_ELEVATED_ISO_PROFILES = frozenset({"service-deploy", "ingest-install"})

# AGENTS.md (owner 2026-10-07): no rendering/GPU/browser-performance tests on the MacBook;
# keep headless Chrome / Puppeteer / Playwright / GPU rendering workloads on omarchy-rig.
_MAC_UNSAFE_PATTERNS: tuple[tuple[str, re.Pattern], ...] = (
    (
        "browser/GPU rendering tests",
        re.compile(
            r"\b(?:puppeteer(?:-core)?|playwright|headless\s+chrome|chrome\s+e2e|browser[- ]performance"
            r"|gpu[- ]?render(?:ing)?|webgl|vulkan|cuda|nvidia)\b",
            re.I,
        ),
    ),
    (
        "rig home config edits",
        re.compile(
            r"\b(?:edit|modify|update|write|patch|change|delete|remove)\b[^.\n]{0,40}"
            r"(?:~|\$HOME|\$\{HOME\}|/home/[^/\s]+)/\.(?:config|omp|local)/",
            re.I,
        ),
    ),
)
_NEGATED_LINE_RE = re.compile(r"^\s*(?:[-*]\s+)?(?:\*\*)?(?:out of scope|non-?goals?|never\b|no\b)", re.I)


def mac_host(env: dict[str, str] | None = None) -> str:
    e = os.environ if env is None else env
    return (e.get("FM_MAC_HOST") or MAC_HOST).strip() or "omarchy-mac"


def mac_overflow_enabled(
    mode: str | None = None,
    *,
    off_flag: str | None = None,
    env: dict[str, str] | None = None,
) -> tuple[bool, str]:
    """Return (enabled, reason) for Mac overflow routing."""
    e = os.environ if env is None else env
    m = (mode or "").strip().lower()
    if m in _OFF_VALUES:
        return False, "--mac-overflow off"
    env_val = str(e.get("FM_MAC_OVERFLOW") or "").strip().lower()
    if env_val in _OFF_VALUES:
        return False, "FM_MAC_OVERFLOW is off"
    flag = MAC_OFF_FLAG if off_flag is None else off_flag
    if flag and os.path.exists(flag):
        return False, f"kill switch {flag}"
    pause = model_pause(os.path.join(os.path.dirname(flag), MODEL_PAUSE_NAME)) if flag else None
    if pause:
        return False, (f"no usable model on the Mac until {time.strftime('%m-%d %H:%M', time.localtime(pause['untilMs'] / 1000))}"
                       f" ({pause.get('why') or '?'})")
    return True, "enabled"


def _pause_path() -> str:
    return os.path.join(os.path.dirname(MAC_OFF_FLAG), MODEL_PAUSE_NAME)


def model_pause(path: str | None = None, now_ms: int | None = None) -> dict | None:
    """The active "no usable model on the Mac" pause, else None."""
    d = _read_health_cache(path or _pause_path())
    now = int(time.time() * 1000) if now_ms is None else now_ms
    return d if isinstance(d.get("untilMs"), int) and d["untilMs"] > now else None


def pause_models(why: str, until_ms: int, now_ms: int | None = None, path: str | None = None) -> dict:
    """Send no job to the Mac until `until_ms` (at most MODEL_PAUSE_MAX_MS from now)."""
    now = int(time.time() * 1000) if now_ms is None else now_ms
    d = {"untilMs": min(until_ms, now + MODEL_PAUSE_MAX_MS), "sinceMs": now, "why": fm_boat.redact(why)[:300]}
    _write_health_cache(path or _pause_path(), d)
    return d


# Subscription models only (owner: no per-token provider, no OpenAI). One model per quota group is enough: a stopped
# model closes its whole group.
MAC_BACKUP_MODELS = (*fm_agquota.UNIFIED_MODEL_PRIORITY, "antigravity-cli/gemini-helium", "antigravity-cli/claude-opus-5-5")


def closed_groups(report: dict) -> set[str]:
    """The quota groups that one Mac run proved unusable. OMP's own fallback proves the group it left; the license
    message covers every Antigravity model."""
    out = {fm_agquota.model_group(f["from"]) for f in report.get("fallbacks") or [] if f.get("from")}
    if report.get("stop"):  # "license", "quota", or "error" (a backup model that failed at once)
        model = report.get("model") or report.get("requested")
        if fm_agquota.is_antigravity(model) and (
                report["stop"] != "quota" or fm_agquota.model_group(model) == fm_agquota.ALL):
            out |= {fm_agquota.GEMINI, fm_agquota.THIRD_PARTY}
        elif model:
            out.add(fm_agquota.model_group(model))
    return out


def next_model(closed: set[str], requested: str = "", models: Iterable[str] = MAC_BACKUP_MODELS) -> str | None:
    """The first subscription model whose quota group is not closed, the requested model first."""
    return next((m for m in (requested, *models)
                 if (m.startswith("anthropic/") or fm_agquota.is_antigravity(m))
                 and fm_agquota.model_group(m) not in closed), None)


def ledger_panes(event: str = MOVED, ledger: str | None = None) -> set[tuple[str, str]]:
    """{(card, pane)} of the ledger rows with this event. MOVED: the job went back to the rig because no model worked
    on the Mac, so the pane holds no live job and its start is no autogrind try."""
    out = set()
    try:
        with open(ledger or MAC_LEDGER, encoding="utf-8") as f:
            for ln in f:
                if f'"{event}"' not in ln:
                    continue
                try:
                    r = json.loads(ln)
                except ValueError:
                    continue
                if r.get("event") == event and r.get("card") and r.get("pane"):
                    out.add((r["card"], r["pane"]))
    except OSError:
        pass
    return out


def mac_overflow_cap(conf: dict | None = None, env: dict[str, str] | None = None) -> int:
    """Maximum concurrent overflow jobs allowed on omarchy-mac (0 disables Mac overflow)."""
    e = os.environ if env is None else env
    raw = e.get("FM_MAC_MAX_JOBS")
    if raw is not None and str(raw).strip() != "":
        try:
            return max(0, int(raw))
        except ValueError:
            pass
    if isinstance(conf, dict) and conf.get("macOverflowMax") is not None:
        try:
            return max(0, int(conf["macOverflowMax"]))
        except (TypeError, ValueError):
            pass
    return DEFAULT_MAC_MAX_JOBS


def rig_overflow_threshold(conf: dict | None = None, env: dict[str, str] | None = None) -> int:
    """Optional global rig local-job threshold above which non-rig-bound jobs overflow to Mac (0 = per-stack cap only)."""
    e = os.environ if env is None else env
    raw = e.get("FM_RIG_OVERFLOW_CAP")
    if raw is not None and str(raw).strip() != "":
        try:
            return max(0, int(raw))
        except ValueError:
            pass
    if isinstance(conf, dict) and conf.get("rigOverflowThreshold") is not None:
        try:
            return max(0, int(conf["rigOverflowThreshold"]))
        except (TypeError, ValueError):
            pass
    return 0


def _is_pure_boat_unavailable_need(rig_need: str | None) -> bool:
    """True when `rig_need` only reflects Boat being full/closed/depleted rather than a real rig hardware/network need."""
    raw = str(rig_need or "").strip().lower()
    if not raw or not fm_boat.is_boat_fallback_need(raw):
        return False
    return bool(
        re.search(r"\b(?:lanes?\s+(?:full|closed)|usage_depleted|billing|depleted|boat\s+off|boat\.off)\b", raw)
        and not re.search(r"\b(?:sandbox|local-network|tailscale|remotevps|rig\s+files|gitlab)\b", raw)
    )


def _mac_unsafe_reason(task_text: str) -> str | None:
    for why, rx in _MAC_UNSAFE_PATTERNS:
        for line in (task_text or "").splitlines():
            if _NEGATED_LINE_RE.match(line):
                continue
            if rx.search(line):
                return f"task needs {why} (rig-only per AGENTS.md)"
    return None


def _is_git_repo(cwd: str | None) -> bool:
    if not cwd or not os.path.isdir(cwd):
        return False
    if os.path.exists(os.path.join(cwd, ".git")):
        return True
    try:
        r = subprocess.run(
            ["git", "-C", cwd, "rev-parse", "--git-dir"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return r.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def mac_ineligible_reason(
    *,
    cwd: str | None = None,
    card: dict | None = None,
    card_id: str | None = None,
    risk: str | None = None,
    stack: str | None = None,
    task_text: str = "",
    label: str = "",
    receipt: dict | None = None,
    boat_mode: str | None = None,
    rig_need: str | None = None,
    boat_only: bool = False,
    iso_profile: str | None = None,
    keep_tests: bool = False,
    fresh_attempt: bool = False,
    repo_remote: str | None = None,
    check_git: bool = False,
    gitlab_gated_repos: Iterable[str] | str | None = None,
    gitlab_gated_file: str | None = None,
    prstate_path: str | None = None,
    gitlab_flag: str | None = None,
) -> str | None:
    """Return why a job must NOT overflow to omarchy-mac, or None when eligible."""
    if boat_only or fm_boat.card_boat_only(card):
        return "boat-only job never overflows to omarchy-mac"
    if keep_tests or fresh_attempt:
        return "--fresh-attempt requires a local rig or Boat counterfactual branch setup"
    if str(iso_profile or "").strip().lower() in _ELEVATED_ISO_PROFILES:
        return f"elevated rig isolation profile ({iso_profile})"
    if str(boat_mode or "").strip().lower() == "off" and rig_need:
        if not _is_pure_boat_unavailable_need(rig_need):
            return f"explicit rig need ({str(rig_need).strip()[:100]})"
    rig_why = fm_boat.rig_bound_reason(task_text, boat_only=False)
    if rig_why and not (
        "rig need: Boat fallback" in rig_why and _is_pure_boat_unavailable_need(rig_need)
    ):
        return rig_why
    local_why = fm_boat.local_only_reason(
        card=card,
        card_id=card_id,
        risk=risk,
        stack=stack,
        task_text=task_text,
        label=label,
        receipt=receipt,
        repo_remote=repo_remote,
        cwd=cwd,
        allow_cwd_remotes=(repo_remote is None),
        gitlab_gated_repos=gitlab_gated_repos,
        gitlab_gated_file=gitlab_gated_file,
        prstate_path=prstate_path,
        gitlab_flag=gitlab_flag,
    )
    if local_why:
        # A card explicitly targeting mac is eligible; a card with a pure Boat-full fallback note is eligible.
        c = card if isinstance(card, dict) else {}
        if local_why in ("card host=mac", "card host=omarchy-mac"):
            pass
        elif local_why == "card boat=off (rig need: Boat fallback)" and _is_pure_boat_unavailable_need(c.get("rigNeed")):
            pass
        else:
            return local_why
    unsafe = _mac_unsafe_reason(task_text)
    if unsafe:
        return unsafe
    if check_git and not _is_git_repo(cwd):
        return "no local git repo available for SSH sync to omarchy-mac"
    return None


def _read_health_cache(state_path: str) -> dict:
    try:
        with open(state_path, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _write_health_cache(state_path: str, data: dict) -> None:
    try:
        os.makedirs(os.path.dirname(state_path), exist_ok=True)
        tmp = f"{state_path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1, sort_keys=True)
        os.replace(tmp, state_path)
    except OSError:
        pass


def _ssh_probe_mac(host: str, timeout: int = SSH_TIMEOUT_S) -> tuple[bool, str]:
    """Read-only, non-disruptive SSH probe verifying omarchy-mac is reachable with omp and git."""
    cmd = [
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        f"ConnectTimeout={max(1, int(timeout))}",
        "-o",
        "StrictHostKeyChecking=yes",
        host,
        'PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH" '
        'uname -s && PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH" command -v omp >/dev/null '
        '&& command -v git >/dev/null && echo mac-ready',
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=max(3, int(timeout) + 3))
    except subprocess.TimeoutExpired:
        return False, f"ssh {host} timed out after {timeout}s"
    except OSError as e:
        return False, f"ssh launch failed: {e}"
    if r.returncode != 0:
        err = (r.stderr or r.stdout or "").strip().splitlines()
        detail = err[-1][:140] if err else f"exit {r.returncode}"
        return False, f"ssh {host} failed ({detail})"
    if "mac-ready" not in (r.stdout or ""):
        return False, f"{host} missing omp or git"
    return True, "reachable (omp + git ready)"


def check_mac_reachable(
    host: str | None = None,
    *,
    state_path: str | None = None,
    off_flag: str | None = None,
    now_ms: int | None = None,
    probe: Callable[[str, int], tuple[bool, str]] | None = None,
    timeout: int = SSH_TIMEOUT_S,
    force: bool = False,
    dry_run: bool = False,
    env: dict[str, str] | None = None,
) -> tuple[bool, str]:
    """Check if omarchy-mac is reachable and ready for non-disruptive headless overflow jobs (cached).
    With dry_run=True (and no explicit probe), reads cache only without running SSH or writing to disk."""
    enabled, ewhy = mac_overflow_enabled(off_flag=off_flag, env=env)
    if not enabled:
        return False, ewhy
    target = (host or mac_host(env)).strip()
    now = int(time.time() * 1000) if now_ms is None else int(now_ms)
    cache_path = state_path or MAC_HEALTH_STATE
    if not force and probe is None:
        cache = _read_health_cache(cache_path)
        if cache.get("host") == target and isinstance(cache.get("checkedMs"), int):
            age = now - cache["checkedMs"]
            ttl = HEALTH_OK_TTL_MS if cache.get("ok") else HEALTH_FAIL_TTL_MS
            if 0 <= age < ttl:
                return bool(cache.get("ok")), str(cache.get("why") or "cached")
        if dry_run:
            return False, "dry-run (no cached mac reachability)"
    try:
        ok, why = (probe or _ssh_probe_mac)(target, timeout)
    except Exception as e:
        ok, why = False, f"probe error: {type(e).__name__}: {str(e)[:120]}"
    if not dry_run:
        _write_health_cache(cache_path, {"host": target, "ok": bool(ok), "why": why, "checkedMs": now})
    return bool(ok), why

def decide_mac_overflow(
    *,
    trigger: str,
    active_mac: int,
    max_mac: int | None = None,
    mode: str | None = None,
    host: str | None = None,
    off_flag: str | None = None,
    health_path: str | None = None,
    now_ms: int | None = None,
    probe: Callable[[str, int], tuple[bool, str]] | None = None,
    conf: dict | None = None,
    env: dict[str, str] | None = None,
    dry_run: bool = False,
    **eligibility_kw,
) -> tuple[bool, str]:
    """Decide whether a rig-overflowed job should route to omarchy-mac over SSH.

    Returns (use_mac, reason).
    """
    enabled, ewhy = mac_overflow_enabled(mode, off_flag=off_flag, env=env)
    if not enabled:
        return False, f"mac overflow disabled ({ewhy})"
    cap = mac_overflow_cap(conf, env) if max_mac is None else max(0, int(max_mac))
    if cap <= 0:
        return False, "mac overflow cap is 0"
    ineligible = mac_ineligible_reason(**eligibility_kw)
    if ineligible:
        return False, f"not mac-eligible ({ineligible})"
    if active_mac >= cap:
        return False, f"mac overflow full ({active_mac}/{cap})"
    target = (host or mac_host(env)).strip()
    if dry_run and probe is None:
        return True, f"rig overflow ({trigger}) -> {target} ({active_mac}/{cap}, dry-run)"
    ok, rwhy = check_mac_reachable(
        target,
        state_path=health_path,
        off_flag=off_flag,
        now_ms=now_ms,
        probe=probe,
        env=env,
    )
    if not ok:
        return False, f"{target} unreachable ({rwhy})"
    return True, f"rig overflow ({trigger}) -> {target} ({active_mac}/{cap}; {rwhy})"


def build_mac_worker_cmd(
    *,
    host: str,
    rig_repo: str,
    task_file: str,
    label: str,
    branch: str,
    base_branch: str | None = None,
    card: str | None = None,
    stack: str | None = None,
    model: str | None = None,
    pane: str | None = None,
    isolate: str | None = None,
    no_worktree: bool = False,
    rig_host: str | None = None,
    worker_bin: str | None = None,
    nice_level: int = 10,
) -> list[str]:
    """Build argv for scripts/fm-mac-worker (runs in a rig Herdr pane, executes headlessly on omarchy-mac)."""
    cmd = [
        sys.executable,
        worker_bin or MAC_WORKER_BIN,
        "--host",
        host,
        "--rig-host",
        rig_host or RIG_HOST,
        "--rig-repo",
        rig_repo,
        "--task",
        task_file,
        "--label",
        label,
        "--branch",
        branch,
        "--nice",
        str(int(nice_level)),
    ]
    if base_branch:
        cmd += ["--base", base_branch]
    if card:
        cmd += ["--card", card]
    if stack:
        cmd += ["--stack", stack]
    if model:
        cmd += ["--model", model]
    if pane:
        cmd += ["--pane", pane]
    if isolate and isolate != "off":  # a job that moves back to the rig keeps its sandbox
        cmd += ["--isolate", isolate]
    if no_worktree:  # ... and its own folder (a resume runs in an existing worktree)
        cmd += ["--no-worktree"]
    return cmd
