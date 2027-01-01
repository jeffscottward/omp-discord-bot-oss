#!/usr/bin/env python3
"""Routing of jobs to omarchy-mac over SSH (cards fm-spawn-rig-default-mac-overflow, mac-lane-first).

Owner instruction (2026-12-27, card mac-lane-first): the Mac does work that Boat did before. A job that Boat can run and
that passes the Mac safety rules below takes a free Mac slot first, then Boat, then the rig (mac_first_skip).

Owner instruction (2026-12-08):
"Make Rig default, once boat runs out, until next month bill cycle. Rig overflow will then go to Mac."

Design rules:
- Non-disruptive: headless execution over `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes omarchy-mac`
  under `/tmp/mc-mac-worker/` (test databases: `~/.cache/mc-mac/`) with `nice -n 10`. Never opens GUI/Herdr windows, steals focus, or writes
  into `omarchy-mac` top-level `~` or user folders.
- Only hardware and safety keep a job off the Mac (owner 2026-12-28, card mac-takes-file-jobs): GPU, audio, desktop,
  Herdr, browser tests; trading, RemoteVPS, `boatOnly`, owner-gated risks; a login or key that the task needs. Rig files,
  earlier branches, KB repos and rig services go over ssh (mc_mac_files, mc-mac-worker).
- The Mac's memory sets how many jobs run there, not a fixed number (owner 2026-12-28, card mac-ram-gate): a start needs
  free memory, free space and room for files (inodes) in /tmp for itself and for every job that is still growing
  (`_space_problem`; card mac-worker-tmp-inodes). The number
  (`MC_MAC_MAX_JOBS` / `macOverflowMax`) only stops a runaway; 0 = no Mac jobs.
- Kill switch: `~/.local/state/mc-spawn/mac-overflow.off` or `MC_MAC_OVERFLOW=0|off|false|no`. Only the "Mac first"
  order: `"macFirst": false` in autogrind.json (the Mac then gets jobs only when Boat and the rig are full).
- Models: the rig's credential broker through the job's own ssh session (mc-mac-worker). No login on the Mac.
- No usable model on the Mac (license or quota stop, card mac-worker-antigravity-license): mc-mac-worker moves the
  job back to the rig and writes `mac-model-pause.json`; no job goes to the Mac until the pause ends.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from collections.abc import Callable, Iterable

import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)
import mc_agquota
import mc_boat
import mc_mac_files

HERE = os.path.dirname(os.path.realpath(__file__))
HOME = os.path.expanduser("~")
STATE = os.environ.get("MC_SPAWN_STATE") or os.path.join(HOME, ".local", "state", "mc-spawn")
MAC_HOST = os.environ.get("MC_MAC_HOST") or "omarchy-mac"
RIG_HOST = os.environ.get("MC_RIG_HOST") or "omarchy-rig"
MAC_OFF_FLAG = os.path.join(STATE, "mac-overflow.off")
MAC_HEALTH_STATE = os.path.join(STATE, "mac-health.json")
MAC_LEDGER = os.path.join(STATE, "mac-jobs.jsonl")
MAC_WORKER_BIN = os.path.join(HERE, "mc-mac-worker")

MODEL_PAUSE_NAME = "mac-model-pause.json"  # next to MAC_OFF_FLAG
MODEL_PAUSE_MAX_MS = 6 * 3600_000  # then one job tests the Mac again (a failed test costs about 10 s and no try)
MOVED = "moved"  # ledger event: the job left the Mac because no model worked there
NO_WORK = "no-work"  # ledger event: the run ended on something else before its first tool call

DEFAULT_MAC_MAX_JOBS = 64  # more than the memory can hold: the memory check is the real limit
BROKER_TOKEN_FILE = os.environ.get("MC_MAC_BROKER_TOKEN_FILE") or os.path.join(HOME, ".omp", "auth-broker.token")
BROKER_HEALTH_URL = os.environ.get("MC_MAC_BROKER_HEALTH_URL") or "http://127.0.0.1:8765/v1/healthz"
MIN_TMP_GB = 6  # the Mac's /tmp (memory) holds the clones; a start needs this much free
MIN_MEM_GB = 8
# A job reaches its full use (clone, packages, tests) minutes after its start: keep this much per new job. The largest job
# of 2026-12-28 used 4.7 GB of /tmp and 1.7 GB for its processes; /tmp is memory too, so MemAvailable loses both.
GROW_TMP_GB = 5
GROW_MEM_GB = 7
# The Mac's /tmp is a tmpfs with a fixed number of files (nr_inodes=1048576): on 2026-12-28 four Example Org jobs (133,000
# to 171,000 files each, mostly node_modules) used all of them while 18 GB were free, and the other jobs failed with
# "No space left on device" (card mac-worker-tmp-inodes). A start needs room for the files of one such job, and each
# growing job keeps room for its own.
MIN_TMP_FILES = 200_000
GROW_TMP_FILES = 200_000
GROW_MS = 10 * 60_000
MAC_NEVER_STACK_RE = re.compile(r"vertex|trading$", re.I)  # trading stays on the rig and Boat
HEALTH_OK_TTL_MS = 60_000
HEALTH_FAIL_TTL_MS = 120_000
SWEEP_UNIT = "mc-mac-sweep"
SWEEP_EVERY_MS = 10 * 60_000  # a Mac full of live jobs is normal: not each "no room" needs a sweep
SWEEP_ENV = ("PATH", "MC_SPAWN_STATE", "MC_SPAWN_MC", "MC_MAC_BROKER_TOKEN_FILE")  # a unit gets no environment of the caller
SYSTEMD_RUN = os.environ.get("MC_SPAWN_SYSTEMD_RUN") or (  # as in mc-spawn
    "/usr/bin/systemd-run" if os.path.exists("/usr/bin/systemd-run") else "systemd-run")
SSH_TIMEOUT_S = 5
MAC_LANE_SENTINEL = "__mac__"

_OFF_VALUES = frozenset({"0", "off", "false", "no"})
_ELEVATED_ISO_PROFILES = frozenset({"service-deploy", "ingest-install"})

# AGENTS.md (owner 2026-10-07): no rendering/GPU/browser-performance tests on the MacBook;
# keep headless Chrome / Puppeteer / Playwright / GPU rendering workloads on omarchy-rig.
_BROWSER_TEST_RE = re.compile(
    r"\b(?:puppeteer(?:-core)?|playwright|headless\s+chrome|chrome\s+e2e|browser[- ]performance"
    r"|gpu[- ]?render(?:ing)?|webgl|vulkan|cuda|nvidia)\b",
    re.I,
)
# Needs of mc_boat.RIG_NEEDS and patterns of mc_boat._RIG_BOUND_PATTERNS that ssh cannot give a job on the Mac.
_KEPT_NEEDS = ("GPU", "desktop", "audio", "Herdr", "local models", "RemoteVPS ssh")
# The same in free words of a declared need ("needs the RTX 4090", "signed-in Chrome on the rig").
_RIG_ITSELF_RE = re.compile(r"\b(?:gpus|rtx|gtx|geforce|[2-9]0[5-9]0 ?(?:ti|super)|graphics|monitors?|display|screens?|microphone|speakers?|bluetooth|usb|webcam|printer|chrome|browser|iphone"
                            r"|sunshine|moonlight|sign(?:ed)?[- ]?in|log(?:ged)?[- ]?in|(?:api|signing|ssh|secret) keys?|credentials?|passwords?|cookies?)\b", re.I)
_KEPT_PATTERNS = frozenset({"Herdr panes", "rig desktop/GPU/audio", "rig boot/autostart check"})
# Kinds of mc_boat.local_only_reasons that only say "Boat cannot reach the rig". A `need` is judged by its own words.
_OVER_SSH_KINDS = frozenset({"need", "gitlab", "files", "kb", "boat-limit"})
_NEGATED_LINE_RE = re.compile(r"^\s*(?:[-*]\s+)?(?:\*\*)?(?:out of scope|non-?goals?|never\b|no\b)", re.I)


def mac_host(env: dict[str, str] | None = None) -> str:
    e = os.environ if env is None else env
    return (e.get("MC_MAC_HOST") or MAC_HOST).strip() or "omarchy-mac"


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
    env_val = str(e.get("MC_MAC_OVERFLOW") or "").strip().lower()
    if env_val in _OFF_VALUES:
        return False, "MC_MAC_OVERFLOW is off"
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
    d = {"untilMs": min(until_ms, now + MODEL_PAUSE_MAX_MS), "sinceMs": now, "why": mc_boat.redact(why)[:300]}
    _write_health_cache(path or _pause_path(), d)
    return d


def clear_model_pause(path: str | None = None) -> bool:
    """End the pause: a model answered on the Mac (mc-mac-worker --check). True when there was one."""
    try:
        os.remove(path or _pause_path())
    except OSError:
        return False
    return True


# Subscription models only (owner: no per-token provider, no OpenAI). One model per quota group is enough: a stopped
# model closes its whole group.
MAC_BACKUP_MODELS = (*mc_agquota.UNIFIED_MODEL_PRIORITY, "antigravity-cli/gemini-helium", "antigravity-cli/claude-opus-5-5")


def mac_model(requested: str | None) -> str:
    """The model a Mac job asks for. Antigravity needs a login on the Mac itself, so such a job starts on Claude."""
    m = str(requested or "").strip()
    return m if m and not mc_agquota.is_antigravity(m) else next(x for x in MAC_BACKUP_MODELS if x.startswith("anthropic/"))


def closed_groups(report: dict) -> set[str]:
    """The quota groups that one Mac run proved unusable. OMP's own fallback proves the group it left; the license
    message covers every Antigravity model."""
    out = {mc_agquota.model_group(f["from"]) for f in report.get("fallbacks") or [] if f.get("from")}
    if report.get("stop"):  # "license", "quota", or "error" (a backup model that failed at once)
        model = report.get("model") or report.get("requested")
        if mc_agquota.is_antigravity(model) and (
                report["stop"] != "quota" or mc_agquota.model_group(model) == mc_agquota.ALL):
            out |= {mc_agquota.GEMINI, mc_agquota.THIRD_PARTY}
        elif model:
            out.add(mc_agquota.model_group(model))
    return out


def next_model(closed: set[str], requested: str = "", models: Iterable[str] = MAC_BACKUP_MODELS) -> str | None:
    """The first subscription model whose quota group is not closed, the requested model first."""
    return next((m for m in (requested, *models)
                 if (m.startswith("anthropic/") or mc_agquota.is_antigravity(m))
                 and mc_agquota.model_group(m) not in closed), None)


def ledger_panes(event: str = MOVED, ledger: str | None = None) -> set[tuple[str, str]]:
    """{(card, pane)} of the ledger rows with this event, card "" for a job without one. MOVED: the job went back to the rig because no model worked
    on the Mac, so the pane holds no live job and its start is no autogrind try."""
    out = set()
    try:
        with open(ledger or MAC_LEDGER, encoding="utf-8", errors="replace") as f:  # a bad byte loses only its own line
            for ln in f:
                if f'"{event}"' not in ln:
                    continue
                try:
                    r = json.loads(ln)
                except ValueError:
                    continue
                if r.get("event") == event and r.get("pane"):
                    out.add((r.get("card") or "", r["pane"]))
    except OSError:
        pass
    return out


def mac_overflow_cap(conf: dict | None = None, env: dict[str, str] | None = None) -> int:
    """Maximum concurrent overflow jobs allowed on omarchy-mac (0 disables Mac overflow)."""
    e = os.environ if env is None else env
    raw = e.get("MC_MAC_MAX_JOBS")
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
    raw = e.get("MC_RIG_OVERFLOW_CAP")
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


def _hardware_reason(task_text: str, card: dict | None, rig_need: str | None, kb: bool, limit: str = "") -> str | None:
    """Why the job needs the rig's own hardware or a trading host, else None. A KB job runs its browser or GPU steps
    with `rig <command>`, so only a declared need or a desktop/Herdr step keeps it on the rig. `limit`: the receipt of a
    Boat run that says what Boat could not do."""
    for text in (*mc_boat.declared_rig_needs(card, task_text, rig_need), limit):
        kept = [n for n in mc_boat.named_rig_needs(text) if n in _KEPT_NEEDS] or (["browser/GPU rendering tests"] if _BROWSER_TEST_RE.search(text) else [])
        if kept:
            return f"declared rig need: {kept[0]}"
        if text is not limit and (m := _RIG_ITSELF_RE.search(re.sub(r"[~/$]\S*", " ", text))):
            return f"declared rig need: {m.group(0)}"
    lines = [ln for ln in (task_text or "").splitlines() if not _NEGATED_LINE_RE.match(ln)]
    for why, rx in mc_boat._RIG_BOUND_PATTERNS:
        if why in _KEPT_PATTERNS and any(rx.search(ln) for ln in lines):
            return f"task needs {why}"
    if not kb and any(_BROWSER_TEST_RE.search(ln) for ln in lines):
        return "task needs browser/GPU rendering tests (rig-only per AGENTS.md)"
    return None


def is_kb_repo(folder: str | None) -> bool:
    """True for a checkout of a knowledge-base repo: its results land in the rig's own copy (mc-mac-worker `land`)."""
    return bool(folder) and bool(mc_boat._kb_repo_segment(folder) or mc_boat._kb_repo_segment(mc_boat.git_origin_url(folder)))


def _is_linked_worktree(cwd: str | None) -> bool:
    """True for a folder in a `git worktree add` checkout, also for a subfolder of it."""
    if not cwd or not os.path.isdir(cwd):
        return False
    try:
        p = subprocess.run(["git", "-C", cwd, "rev-parse", "--absolute-git-dir", "--git-common-dir"], capture_output=True,
                           text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return False
    dirs = p.stdout.split("\n")
    return p.returncode == 0 and os.path.realpath(dirs[0]) != os.path.realpath(os.path.join(cwd, dirs[1]))


def folder_branch(cwd: str) -> str | None:
    """The branch that is checked out in `cwd`, else None (a detached HEAD)."""
    try:
        p = subprocess.run(["git", "-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    return p.stdout.strip() or None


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
    model: str | None = None,
    gitlab_gated_repos: Iterable[str] | str | None = None,
    gitlab_gated_file: str | None = None,
    prstate_path: str | None = None,
    gitlab_flag: str | None = None,
    no_worktree: bool = False,
) -> str | None:
    """Return why a job must NOT run on omarchy-mac, or None when eligible: hardware, a safety rule, a secret, or a start
    that the worker cannot make. A missing file, branch or rig service is no reason (card mac-takes-file-jobs)."""
    if boat_only or mc_boat.card_boat_only(card):
        return "boat-only job never overflows to omarchy-mac"
    if MAC_NEVER_STACK_RE.match(stack or ""):
        return f"stack {stack} never runs on omarchy-mac (trading)"
    if not cwd or not os.path.isdir(cwd):
        return "the job has no start folder on the rig"
    c = card if isinstance(card, dict) else {}
    if re.match(r"unit-.*(?:ibkr|vertex|market-?watch|nautilus|order)", str(card_id or c.get("id") or ""), re.I):
        return "a trading unit never runs on omarchy-mac"
    if not is_kb_repo(cwd) and ("/Github/trading/" in os.path.realpath(cwd) + "/" or any(
            MAC_NEVER_STACK_RE.match(t.lstrip("#")) for t in (str(c.get("area") or ""), str(c.get("stack") or ""), *mc_boat._iter_card_tags(c)))):
        return "trading work never runs on omarchy-mac (repo, area or tag)"
    m = str(model or "").strip()
    if m and not m.startswith("anthropic/") and not mc_agquota.is_antigravity(m):
        return f"model {m} is not on the Mac"
    if keep_tests or fresh_attempt:
        return "--fresh-attempt requires a local rig or Boat counterfactual branch setup"
    if str(iso_profile or "").strip().lower() in _ELEVATED_ISO_PROFILES:
        return f"elevated rig isolation profile ({iso_profile}): its deploy runs only through the rig sandbox's host broker"
    kb = is_kb_repo(cwd) or any(map(mc_boat._is_kb_stack, (stack, c.get("stack"), c.get("area")))) or "kb-build" in (risk, c.get("risk"))
    limit = ""
    for kind, why in mc_boat.local_only_reasons(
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
    ):
        if kind == "boat-limit":
            limit = str((receipt or {}).get("summary") or (card or {}).get("n") or "")
            need = mc_boat.clean_needs_rig((receipt or {}).get("needsRig"))
            limit = f"{need}. {limit}" if need else limit  # "GPU" in the field is a hardware need too
        if kind in _OVER_SSH_KINDS or why in ("card host=mac", "card host=omarchy-mac", "risk=kb-build", "task Risk: kb-build"):
            continue
        return why
    hardware = _hardware_reason(task_text, card, rig_need if str(boat_mode or "").strip().lower() == "off" else None, kb, limit)
    if hardware:
        return hardware
    if secret := mc_mac_files.task_secret(task_text, _NEGATED_LINE_RE):
        return f"the task needs a login or key: {secret}"
    if _is_linked_worktree(cwd):
        if not folder_branch(cwd):
            return "the job's folder is a worktree without a branch"
    elif no_worktree and subprocess.run(["git", "-C", cwd, "rev-parse", "--git-dir"], capture_output=True).returncode == 0:
        return "the job works in the rig's shared checkout itself (--no-worktree)"
    return None


def mac_first_skip(conf: dict | None = None, boat: str | None = None, mode: str | None = None) -> str | None:
    """Why a job keeps the old order (Boat, then rig, then Mac), or None when it tries the Mac first. Settings and
    explicit choices only: what never runs on the Mac is in mac_ineligible_reason."""
    m = str(mode or "auto").strip().lower()
    if m != "auto":
        return f"--mac-overflow {m}"
    if isinstance(conf, dict) and str(conf.get("macFirst", True)).strip().lower() in _OFF_VALUES:
        return "macFirst is off in the settings"
    if str(boat or "auto").strip().lower() not in ("auto", *_OFF_VALUES):
        return f"--boat {boat} names Boat"
    return None


def earlier_branch(rows: Iterable[dict] | None, card: str | None, ledger: str | None = None) -> str | None:
    """The branch of the card's last run when that run was on the Mac: a new run goes on from it. The ledger names the
    branch that really got the work (a rejected push goes to a backup branch)."""
    last = next((r for r in reversed(list(rows or [])) if card and r.get("card") == card), None)
    if not last or last.get("mode") != "mac":
        return None
    branch = last.get("branch") or None
    try:
        with open(ledger or MAC_LEDGER, encoding="utf-8") as f:
            for ln in f:
                if ('"stopped"' in ln or f'"{MOVED}"' in ln) and f'"{card}"' in ln:
                    r = json.loads(ln)
                    if r.get("card") == card and r.get("pane") == last.get("pane") and r.get("ref"):
                        branch = r["ref"]
    except (OSError, ValueError):
        pass
    return branch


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


def _is_worker(pid: int) -> bool:
    """True while this mc-mac-worker runs. A killed worker writes no "stopped" row, and Linux gives its pid to others."""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return b"mc-mac-worker" in f.read()
    except OSError:
        return False


def growing_jobs(active_mac: int, now_ms: int | None = None, ledger: str | None = None) -> int:
    """How many live Mac jobs do not use their full memory yet: started less than GROW_MS ago, or counted in `active_mac`
    but without a running worker (it only holds a slot). A model switch is a new start: the job clones again. Every job
    counts when the ledger is not readable. A worker that still exits after its "done" receipt (8 to 42 s) can hide one
    job that has only a slot; that job counts from its "started" row on."""
    now = int(time.time() * 1000) if now_ms is None else now_ms
    started: dict[int, int] = {}
    try:
        with open(ledger or MAC_LEDGER, encoding="utf-8", errors="replace") as f:
            for ln in f:
                try:
                    r = json.loads(ln)
                    if r.get("event") in ("started", "model-switch"):
                        started[int(r["pid"])] = int(r["tsMs"])
                    elif r.get("event") == "stopped":
                        started.pop(int(r["pid"]), None)
                except (ValueError, TypeError, KeyError, AttributeError, OverflowError):  # a damaged row
                    continue
    except OSError:
        pass
    ages = [now - ts for pid, ts in started.items() if _is_worker(pid)]
    young = sum(age < GROW_MS for age in ages)
    return max(young, active_mac - (len(ages) - young))


def _space_problem(out: str, growing: int = 0) -> str | None:
    """Why the Mac has no room for one more job (`out`: the probe's `tmp-kb=N`, `mem-kb=N` and `tmp-files=N` lines), else
    None. `growing`: live jobs that do not use their full memory yet. No `tmp-files` line: /tmp has no file limit (the
    probe prints none then), or the reading is older than this check."""
    grow = f", {growing} new jobs still grow" if growing else ""
    for key, name, need in (("tmp", "space in /tmp", MIN_TMP_GB + growing * GROW_TMP_GB),
                            ("mem", "memory", MIN_MEM_GB + growing * GROW_MEM_GB)):
        m = re.search(rf"^{key}-kb=(\d+)$", out, re.M)
        if not m:
            return f"free {name} is unknown"
        if int(m.group(1)) < need * 1024 * 1024:
            return f"free {name} is {int(m.group(1)) / 1024 / 1024:.1f} GB (minimum {need} GB{grow})"
    m = re.search(r"^tmp-files=(\d+)$", out, re.M)
    need = MIN_TMP_FILES + growing * GROW_TMP_FILES
    if m and int(m.group(1)) < need:
        return f"/tmp has room for {int(m.group(1)):,} more files (minimum {need:,}{grow})"
    return None


def mac_room(growing: int, state_path: str | None = None, now_ms: int | None = None) -> int:
    """How many jobs may start on the Mac now, after check_mac_reachable said yes. Each start is a growing job for the
    next one. Without a fresh reading (it could not be saved) the answer is 1: mc-spawn checks each start itself."""
    now = int(time.time() * 1000) if now_ms is None else now_ms
    cache = _read_health_cache(state_path or MAC_HEALTH_STATE)
    space, at = cache.get("space"), cache.get("checkedMs")
    if not (isinstance(space, str) and isinstance(at, int) and 0 <= now - at < HEALTH_OK_TTL_MS):
        return 1
    return next((n for n in range(DEFAULT_MAC_MAX_JOBS) if _space_problem(space, growing + n)), DEFAULT_MAC_MAX_JOBS)


def start_sweep(host: str, state_dir: str, now_ms: int) -> str:
    """Remove the leftovers of killed jobs on the Mac in the background (card mac-sweep-when-tmp-full): a job start does
    it too, but no job starts while they fill the Mac. In its own unit, so it outlives the caller; the fixed name allows
    one at a time. Returns a note for the log, "" when the last start is less than SWEEP_EVERY_MS ago. mac-sweep.json
    keeps the note too: the queue drain logs none."""
    path = os.path.join(state_dir, "mac-sweep.json")
    last = _read_health_cache(path).get("startedMs")
    if isinstance(last, int) and abs(now_ms - last) < SWEEP_EVERY_MS:  # another caller can take its time later and end first
        return ""
    _write_health_cache(path, {"startedMs": now_ms})
    if _read_health_cache(path).get("startedMs") != now_ms:  # without the time, each probe would start one
        return f"; no sweep of killed jobs: {path} cannot be written"
    cmd = [SYSTEMD_RUN, "--user", "--collect", "--quiet", "--unit", SWEEP_UNIT, "-p", "RuntimeMaxSec=600",
           *(f"--setenv={k}={os.environ[k]}" for k in SWEEP_ENV if os.environ.get(k)),
           sys.executable, MAC_WORKER_BIN, "--sweep", "--host", host]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=5)  # short: the queue drain holds the slots lock
        err = " ".join(p.stderr.split())[-140:] if p.returncode else None
    except (OSError, subprocess.SubprocessError) as e:
        err = str(e)[:140]
    note = f"a sweep of killed jobs started (unit {SWEEP_UNIT})" if err is None else f"the sweep of killed jobs did not start ({err})"
    _write_health_cache(path, {"startedMs": now_ms, "note": note})
    return f"; {note}"


def _broker_problem() -> str | None:
    """Why the rig's credential broker cannot serve a Mac job now, else None."""
    if not os.path.isfile(BROKER_TOKEN_FILE):
        return f"no token file {BROKER_TOKEN_FILE}"
    try:
        with urllib.request.urlopen(BROKER_HEALTH_URL, timeout=3) as r:
            return None if r.status == 200 else f"{BROKER_HEALTH_URL} answers {r.status}"
    except (OSError, ValueError) as e:
        return f"{BROKER_HEALTH_URL} does not answer ({str(e)[:80]})"


def _ssh_probe_mac(host: str, timeout: int = SSH_TIMEOUT_S) -> tuple[bool, str] | tuple[bool, str, str]:
    """Read-only, non-disruptive SSH probe verifying omarchy-mac is reachable with omp and git, and has room for a job.
    The third value holds the free-space lines for `_space_problem`. With "no" it is there only when room is missing."""
    down = _broker_problem()
    if down:
        return False, f"{down}: the Mac has no model without the broker on the rig"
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
        '&& command -v git >/dev/null && echo mac-ready; '
        "df -Pk /tmp | awk 'NR==2{print \"tmp-kb=\"$4}'; awk '/^MemAvailable/{print \"mem-kb=\"$2}' /proc/meminfo; "
        "df -Pi /tmp | awk 'NR==2 && $2>0{print \"tmp-files=\"$4}'",  # $2 = 0: no file limit (btrfs)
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
    full = _space_problem(r.stdout)
    if full:
        return False, full, r.stdout
    return True, "reachable (omp + git ready)", r.stdout


def check_mac_reachable(
    host: str | None = None,
    *,
    state_path: str | None = None,
    off_flag: str | None = None,
    now_ms: int | None = None,
    probe: Callable[[str, int], tuple] | None = None,
    timeout: int = SSH_TIMEOUT_S,
    force: bool = False,
    dry_run: bool = False,
    env: dict[str, str] | None = None,
    growing: int = 0,
) -> tuple[bool, str]:
    """Check if omarchy-mac is reachable and ready for non-disruptive headless overflow jobs (cached).
    With dry_run=True (and no explicit probe), reads cache only without running SSH or writing to disk.
    `growing`: live Mac jobs that do not use their full memory yet (growing_jobs).
    A new reading without room for this job also starts a sweep of what killed jobs left there."""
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
            space = cache.get("space") if isinstance(cache.get("space"), str) else None
            if 0 <= age < ttl and (space or not cache.get("ok") or dry_run):
                full = _space_problem(space, growing) if cache.get("ok") and space else None
                return (False, full) if full else (bool(cache.get("ok")), str(cache.get("why") or "cached"))
        if dry_run:
            return False, "dry-run (no cached mac reachability)"
    try:
        ok, why, *space = (probe or _ssh_probe_mac)(target, timeout)
    except Exception as e:
        ok, why, space = False, f"probe error: {type(e).__name__}: {str(e)[:120]}", []
    if not dry_run:
        _write_health_cache(cache_path, {"host": target, "ok": bool(ok), "why": why, "checkedMs": now,
                                         **({"space": space[0]} if space else {})})
    full = _space_problem(space[0], growing) if ok and space else None
    if space and (full or not ok) and not dry_run:
        note = start_sweep(target, os.path.dirname(cache_path), now)
        full, why = full and full + note, why + note
    return (False, full) if full else (bool(ok), why)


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
    """Decide whether a job goes to omarchy-mac over SSH. `trigger`: why the caller asks (for the log).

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
        return True, f"{trigger} -> {target} ({active_mac}/{cap}, dry-run)"
    ok, rwhy = check_mac_reachable(
        target,
        state_path=health_path,
        off_flag=off_flag,
        now_ms=now_ms,
        probe=probe,
        env=env,
        growing=growing_jobs(active_mac),
    )
    if not ok:
        return False, f"{target} unreachable ({rwhy})"
    return True, f"{trigger} -> {target} ({active_mac}/{cap}; {rwhy})"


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
    start: str | None = None,
    rig_host: str | None = None,
    worker_bin: str | None = None,
    nice_level: int = 10,
) -> list[str]:
    """Build argv for scripts/mc-mac-worker (runs in a rig Herdr pane, executes headlessly on omarchy-mac)."""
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
    if start:
        cmd += ["--start", start]
    if card:
        cmd += ["--card", card]
    if stack:
        cmd += ["--stack", stack]
    cmd += ["--model", mac_model(model)]
    if pane:
        cmd += ["--pane", pane]
    if isolate and isolate != "off":  # a job that moves back to the rig keeps its sandbox
        cmd += ["--isolate", isolate]
    if no_worktree:  # ... and its own folder (a resume runs in an existing worktree)
        cmd += ["--no-worktree"]
    return cmd
