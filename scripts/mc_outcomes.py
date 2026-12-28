#!/usr/bin/env python3
"""Outcome log for every `mc receipt` (card safo-outcome-log-routing, owner request 2026-11-29).

Step 1 is measurement only. Each receipt appends one JSON line to $MC_STATE_DIR/outcomes.jsonl
(default ~/.local/state/mc/outcomes.jsonl) with the card, the result, the task shape (flow, stack, area, host),
the assigned and the used models, the tokens of the job's OMP transcripts, the review/fix rounds and whether CI passed
on the first run. `mc outcomes` reads the log and prints per-model tables. It never changes a model setting (a
default-model change is an owner-reported decision with its data). Design: docs/outcome-log/plan.md.

Token source, in this order:
  1. `--usage <json>` on the receipt, only when MC_RECEIPT_HOST=boat (the Boat mc bridge shim computes it inside the
     sandbox with job_payload(), whose source it embeds);
  2. the local OMP transcripts: $PI_SESSION_FILE when it is a job prompt for the card, every other top-level
     transcript in any session folder that is a job prompt for the card (resumed runs), and every transcript below
     those transcripts' own folders (subagents; `__advisor*` = advisor);
  3. none (usageSource "none"): the receipt still gets its line.
Only assistant messages with a `usage` object count. `model_usage` side calls (auto-thinking classifiers) are not
agent work and are left out. Each line is cumulative: it sums every run of the card found so far.
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import math
import os
import re
import shlex
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)

SCHEMA = 1
MAX_USAGE_ARG = 8_000
MAX_SESSION_BYTES = 512 * 1024 * 1024  # transcript bytes read per receipt; past it a file is skipped and flagged
SESSION_DEADLINE_S = 10.0  # wall-clock budget of the transcript search and read per receipt; past it: flagged
HEAD_LINES = 40  # lines of a transcript read to find the job prompt (`Card: <id>` / `mc receipt <id>`)
LOOKBACK_DAYS = 14  # resumed runs older than this are not searched (bounded receipt time)
MAX_HEADS = 3000  # at most this many other transcripts are opened per receipt
LOCK_WAIT_S = 2.0  # the log lock is waited for at most this long
JOB_ROOT = "~/.omp/agent/sessions"  # where job panes (rig) and Boat sandboxes keep their OMP transcripts
# (MC_JOB_SESSIONS overrides it; tests point it at fixtures)
# Card ids as mc-spawn and the bridge accept them (scripts/mc_boat.py _SAFE_CARD_ID_RE). A "." ends the id unless an
# id character follows it, so "Card: c1." still names c1 and "c1" never matches "c10" or "c1.x".
ID_END = r"(?![A-Za-z0-9_-]|\.[A-Za-z0-9])"
JOB_PROMPT_RE = re.compile(r"(?:Card:\s*|(?:fm|mc) receipt\s+)(" + r"[A-Za-z0-9](?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9])){0,127}"
                           + r")" + ID_END)
MODEL_RE = re.compile(r"^[A-Za-z0-9._:~@+-]{1,60}/[A-Za-z0-9._:~@+/-]{1,100}$")
SESSION_ID_RE = re.compile(r"^[A-Za-z0-9-]{1,80}$")
TOKEN_KEYS = ("input", "output", "cacheRead", "cacheWrite")
ROUNDS_RE = re.compile(r"\d{1,2}")
CI_FLAG = {"yes": True, "no": False, "na": "na"}
HOSTS = ("rig", "boat")
REVIEWER_MODEL_EVIDENCE_RE = re.compile(
    r"Agent\s+review:[^\n]*?(?:\bmodel\s*[:=]\s*|\breviewer\s*[:=]\s*)([A-Za-z0-9._:~@+-]{1,60}/[A-Za-z0-9._:~@+/-]{1,100})",
    re.I,
)
THINKING_SUFFIX_RE = re.compile(r":(?:auto|off|minimal|low|medium|high|xhigh|max)$", re.I)
AGENT_REVIEW_LINE_RE = re.compile(r"(?im)^[ \t>*_+-]*agent[ \t]+review\**[ \t]*:[ \t]*\**[ \t]*`?([^\r\n]*)")
AGENT_REVIEW_SHA_RE = re.compile(r"^([0-9a-fA-F]{7,64})(?![0-9a-zA-Z])")
AGENT_REVIEW_NONE_RE = re.compile(r"^(?:none|not needed)[ \t]*\(([^()\r\n]*)\)", re.I)
AGENT_REVIEW_MIN_REASON = 8
DEFAULT_PROVIDERS_JSON = "~/Documents/reports/web/chief/providers.json"
DEFAULT_SPAWN_STATE = "~/.local/state/mc-spawn"
CROSS_MODEL_OFF_FILE = "cross-model-review.off"
PROVIDERS_MAX_AGE_MS = 60 * 60_000
PROVIDERS_FUTURE_SKEW_MS = 5 * 60_000
DEFAULT_HARNESS_DIR = "~/.local/share/omp-discord-bot-live/current"
COMPARE_METRICS = ("doneRate", "ciFirstPassRate")
COMPARE_FIELDS = ("crossModel", "harnessSha", "model", "host", "flow", "stack", "area", "reviewerModel")
Z_CRIT_05 = 1.959963984540054

# Text inference for receipts without the flags. scripts/mc-harness-evals imports these four patterns from here.
CI_MENTION_RE = re.compile(
    r"\b(?:ci\s*(?:green|pass(?:ed)?|fail(?:ed)?|ok|retry|rerun|re-run)|pipeline\s*(?:green|pass(?:ed)?|fail(?:ed)?)"
    r"|first[- ]pass\s*ci)\b", re.I)
CI_RETRY_RE = re.compile(
    r"\b(?:ci\s*(?:fail(?:ed)?|retry|rerun|re-run|red)|pipeline\s*fail(?:ed)?|re-?ran\s+ci|second\s+ci|2nd\s+ci"
    r"|after\s+ci\s+fix|ci\s+failed\s+first)\b", re.I)
ROUND_NUM_RE = re.compile(
    r"(?:review(?:/fix)?\s+round[s]?\s*[:=]?\s*(\d+)|(\d+)\s+review(?:/fix)?\s+round[s]?|round\s+(\d+)\s+(?:review|clean)"
    r"|(\d+)\s+rounds?\s+of\s+review)", re.I)
REVIEW_CLEAN_RE = re.compile(
    r"\b(?:fresh[- ]context\s+review\s+(?:clean|pass(?:ed)?|ok)|review\s+clean|0\s+(?:review\s+)?findings)\b", re.I)


def state_dir() -> str:
    return os.environ.get("MC_STATE_DIR") or os.path.expanduser("~/.local/state/mc")


def log_path() -> str:
    return os.environ.get("MC_OUTCOMES") or os.path.join(state_dir(), "outcomes.jsonl")


# ---------------------------------------------------------------------------------------------------------------
# Session usage (the functions in SHIM_FUNCS also run inside Boat sandboxes: stdlib only, no module globals other
# than SHIM_CONSTS)
# ---------------------------------------------------------------------------------------------------------------

def _empty() -> dict:
    return {"msgs": 0, **{k: 0 for k in TOKEN_KEYS}, "cost": 0.0}


def _new_budget() -> dict:
    return {"bytes": MAX_SESSION_BYTES, "deadline": time.monotonic() + SESSION_DEADLINE_S, "truncated": False}


def _over(budget: dict) -> bool:
    if time.monotonic() > budget["deadline"]:
        budget["truncated"] = True
        return True
    return False


def _add_file(path: str, models: dict, budget: dict) -> dict:
    """Add the assistant usage of one transcript to `models`. Returns its session header ({timestamp, id}, may be
    empty). A file over the remaining byte budget, or work past the deadline, is skipped and flags the budget."""
    head: dict = {}
    try:
        size = os.path.getsize(path)
        if size > budget["bytes"] or _over(budget):
            budget["truncated"] = True
            return head
        budget["bytes"] -= size
        with open(path, encoding="utf-8", errors="replace") as fh:
            for i, line in enumerate(fh):
                if i % 5000 == 4999 and _over(budget):
                    break
                if not head and '"type":"session"' in line.replace(" ", ""):
                    try:
                        h = json.loads(line)
                    except ValueError:
                        h = None
                    if isinstance(h, dict):
                        head = {"timestamp": h.get("timestamp"), "id": h.get("id")}
                if '"assistant"' not in line or '"usage"' not in line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                msg = rec.get("message") if isinstance(rec, dict) else None
                if not isinstance(msg, dict) or msg.get("role") != "assistant" or not isinstance(msg.get("usage"), dict):
                    continue
                key = f"{msg.get('provider') or '?'}/{msg.get('model') or '?'}"
                m = models.setdefault(key, _empty())
                u = msg["usage"]
                m["msgs"] += 1
                for k in TOKEN_KEYS:
                    v = u.get(k)
                    if isinstance(v, (int, float)) and v > 0:
                        m[k] += int(v)
                c = (u.get("cost") or {}).get("total") if isinstance(u.get("cost"), dict) else None
                if isinstance(c, (int, float)) and c > 0:
                    m["cost"] += float(c)
    except OSError:
        pass
    return head


def _names_card(path: str, card: str) -> bool:
    """True when one of the first user messages of a transcript is a job prompt for the card: it holds
    `Card: <id>` (mc-spawn, Boat worker) or `mc receipt <id>` (every job prompt names its receipt). A passing mention
    of the id (Chief chat) does not count."""
    pat = re.compile(r"(?:Card:\s*|(?:fm|mc) receipt\s+)" + re.escape(card) + ID_END)
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for i, line in enumerate(fh):
                if i >= HEAD_LINES:
                    return False
                if '"user"' in line and card in line:
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    msg = rec.get("message") if isinstance(rec, dict) else None
                    if isinstance(msg, dict) and msg.get("role") == "user" \
                            and pat.search(json.dumps(msg.get("content"), ensure_ascii=False)):
                        return True
    except OSError:
        pass
    return False


def _below(paths: list) -> list:
    """Every transcript below each transcript's own folder (subagents, advisor)."""
    subs = []
    for p in paths:
        d = p[:-len(".jsonl")] if p.endswith(".jsonl") else p
        if os.path.isdir(d):
            for r, _dirs, files in os.walk(d):
                subs += [os.path.join(r, f) for f in sorted(files) if f.endswith(".jsonl")]
    return subs


def _top(path: str | None) -> str | None:
    """The top-level transcript of a subagent or advisor transcript (<session>/<name>.jsonl -> <session>.jsonl,
    repeated for nested subagents); any other path unchanged."""
    p = path
    while p and os.path.isfile(os.path.dirname(p) + ".jsonl"):
        p = os.path.dirname(p) + ".jsonl"
    return p


def _roots(main: str | None) -> list:
    """Session roots to search: the root of `main` (when given; a subagent transcript counts as its top-level
    transcript) and the job root. A Chief bot run keeps its transcript under another root
    (~/.local/share/omp-discord-bot/sessions), so the job root is always added."""
    main = _top(main)
    out = []
    job_root = os.path.expanduser(os.environ.get("MC_JOB_SESSIONS") or JOB_ROOT)
    for r in ([os.path.dirname(os.path.dirname(main))] if main else []) + [job_root]:
        if r and os.path.isdir(r) and os.path.realpath(r) not in [os.path.realpath(x) for x in out]:
            out.append(r)
    return out


def session_files(main: str | None, card: str, since_ms: int | None = None,
                  budget: dict | None = None, hint: str | None = None) -> tuple[list, list]:
    """(main transcripts of this job, subagent and advisor transcripts below them). `main` (may be None) comes
    first when given. A resumed job often runs in another folder (main checkout, a new worktree), so every session
    folder under each root (_roots) is searched: top-level transcripts changed after `since_ms` (the card's creation
    minus 10 min, at most LOOKBACK_DAYS back) whose first user messages are a job prompt for the card."""
    budget = budget if budget is not None else _new_budget()
    mains = [main] if main else []
    if card:
        floor = time.time() - LOOKBACK_DAYS * 86400
        if since_ms:
            floor = max(floor, since_ms / 1000 - 600)
        cands = []
        for root in _roots(main or hint):
            try:
                for d in os.scandir(root):
                    if _over(budget):
                        break
                    if not d.is_dir(follow_symlinks=False):
                        continue
                    try:
                        for f in os.scandir(d.path):
                            if f.name.endswith(".jsonl") and f.path != main and f.is_file(follow_symlinks=False):
                                mt = f.stat().st_mtime
                                if mt >= floor:
                                    cands.append((mt, f.path))
                    except OSError:
                        continue
            except OSError:
                pass
        cands.sort(reverse=True)
        if len(cands) > MAX_HEADS:
            budget["truncated"] = True
        for _m, p in cands[:MAX_HEADS]:
            if _over(budget):
                break
            if _names_card(p, card):
                mains.append(p)
    return mains, _below(mains)


def _iso_ms(ts) -> int | None:
    if not isinstance(ts, str):
        return None
    try:
        from datetime import datetime
        return int(datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def usage_payload(main: str, card: str, now_ms: int | None = None, since_ms: int | None = None,
                  mains: list | None = None, budget: dict | None = None) -> dict | None:
    """Raw per-model buckets ("main", "sub", "adv") of the job's transcripts, plus "sessions", "wallMin", "session"
    (the id of `main`) and "truncated" when a cap was hit. None when `main` is missing. `mains`: the job's
    transcripts when the caller already knows them (backfill index); else they are searched."""
    if not main or not os.path.isfile(main):
        return None
    budget = budget if budget is not None else _new_budget()
    if mains is None:
        mains, subs = session_files(main, card, since_ms, budget)
    else:
        mains = list(mains)
        subs = _below(mains)
    out = {"main": {}, "sub": {}, "adv": {}}
    heads = {p: _add_file(p, out["main"], budget) for p in mains}
    for p in subs:
        _add_file(p, out["adv"] if os.path.basename(p).startswith("__advisor") else out["sub"], budget)
    starts = [s for s in (_iso_ms(h.get("timestamp")) for h in heads.values()) if s]
    now_ms = now_ms or int(time.time() * 1000)
    out["sessions"] = len(mains)
    out["wallMin"] = round((now_ms - min(starts)) / 60000, 1) if starts else None
    out["session"] = (heads.get(main) or {}).get("id")
    out["truncated"] = bool(budget["truncated"])
    return out


def job_payload(main: str, card: str, now_ms: int | None = None, since_ms: int | None = None):
    """(payload, note). Only a transcript whose first user messages are a job prompt for this card counts, so
    Chief writing a receipt for a card never books its own tokens on it. When the current transcript is no job
    prompt, the newest job transcript of the card (a run in another folder) becomes the main transcript."""
    budget = _new_budget()
    hint = main  # its root is searched even when the file is gone
    main = _top(main)  # a subagent writing the receipt stands for its top-level transcript
    if main and not os.path.isfile(main):
        main = None
    if main and _names_card(main, card):
        return usage_payload(main, card, now_ms, since_ms, budget=budget), None
    mains, _subs = session_files(main, card, since_ms, budget, hint=hint)
    others = [p for p in mains if p != main]
    if not others:
        return None, ("this OMP session is no job prompt for the card and no job transcript of it was found" if main
                      else "no job transcript of the card was found")
    newest = max(others, key=os.path.getmtime)
    return usage_payload(newest, card, now_ms, since_ms, mains=others, budget=budget), None


SHIM_CONSTS = ("TOKEN_KEYS", "MAX_SESSION_BYTES", "SESSION_DEADLINE_S", "HEAD_LINES", "LOOKBACK_DAYS", "MAX_HEADS",
               "ID_END", "JOB_ROOT")
SHIM_FUNCS = ("_empty", "_new_budget", "_over", "_add_file", "_names_card", "_below", "_top", "_roots",
              "session_files", "_iso_ms", "usage_payload", "job_payload")


def shim_source() -> str:
    """Self-contained Python source of job_payload() for the Boat mc bridge shim (one source of truth). The shim
    header supplies `from __future__ import annotations` and imports json, os, re and time."""
    import inspect
    mod = sys.modules[__name__]
    head = "".join(f"{k} = {getattr(mod, k)!r}\n" for k in SHIM_CONSTS) + "\n\n"
    return head + "\n\n".join(inspect.getsource(getattr(mod, n)) for n in SHIM_FUNCS)


def _bucket_total(src: dict) -> int:
    return sum(int(v.get(k) or 0) for v in src.values() for k in TOKEN_KEYS)


def build_usage(main_models: dict, sub_models: dict, adv_models: dict, sessions: int, wall_min,
                truncated: bool = False, session: str | None = None) -> dict:
    """Usage block of an outcome line. `model` = the main-transcript model with the most output tokens (the model
    that did the job's own work); subagent and advisor tokens are inside `models` and `tokens` and also on their own.
    `tokens.total` = input + output + cacheRead + cacheWrite."""
    models: dict = {}
    for src in (main_models, sub_models, adv_models):
        for k, v in src.items():
            m = models.setdefault(k, _empty())
            for f in ("msgs", *TOKEN_KEYS):
                m[f] += int(v.get(f) or 0)
            m["cost"] = round(m["cost"] + float(v.get("cost") or 0), 6)
    primary = max(main_models.items(), key=lambda kv: (kv[1].get("output", 0), kv[1].get("msgs", 0)))[0] \
        if main_models else None
    tokens = {k: sum(m[k] for m in models.values()) for k in TOKEN_KEYS}
    tokens["total"] = sum(tokens.values())
    return {"model": primary, "models": models, "tokens": tokens, "subagentTokens": _bucket_total(sub_models),
            "advisorTokens": _bucket_total(adv_models), "sessions": sessions, "wallMin": wall_min,
            "truncated": bool(truncated), "jobSession": session}


def from_payload(p: dict) -> dict:
    return build_usage(p["main"], p["sub"], p["adv"], sessions=p["sessions"], wall_min=p["wallMin"],
                       truncated=bool(p.get("truncated")), session=p.get("session"))


def parse_usage_arg(raw: str) -> tuple[dict | None, str | None]:
    """Validate a `--usage` JSON value (job_payload() output from the Boat bridge shim). Returns (usage, error).
    Shape: {"main"|"sub"|"adv": {"<provider>/<model>": {"msgs","input","output","cacheRead","cacheWrite": int in
    [0, 10^12), "cost": number in [0, 10^6)}} (at most 20 models each), "sessions": int, "wallMin": number|null,
    "session": id|null, "truncated": bool}. Unknown keys are ignored, so an older or newer shim still parses."""
    if not raw or len(raw) > MAX_USAGE_ARG:
        return None, f"--usage is empty or longer than {MAX_USAGE_ARG} characters"
    try:
        obj = json.loads(raw)
    except ValueError as e:
        return None, f"--usage is not JSON ({e})"
    if not isinstance(obj, dict) or not isinstance(obj.get("main"), dict) \
            or not all(isinstance(obj.get(k, {}), dict) for k in ("sub", "adv")):
        return None, "--usage needs {\"main\": {model: {...}}, \"sub\": {...}, \"adv\": {...}}"

    def clean(src: dict) -> dict | None:
        res = {}
        if len(src) > 20:
            return None
        for k, v in src.items():
            if not isinstance(k, str) or not MODEL_RE.match(k) or not isinstance(v, dict):
                return None
            row = _empty()
            for f in ("msgs", *TOKEN_KEYS):
                x = v.get(f, 0)
                if not isinstance(x, int) or isinstance(x, bool) or not 0 <= x < 10**12:
                    return None
                row[f] = x
            c = v.get("cost", 0)
            if not isinstance(c, (int, float)) or isinstance(c, bool) or not 0 <= c < 10**6:
                return None
            row["cost"] = float(c)
            res[k] = row
        return res

    main, sub, adv = clean(obj["main"]), clean(obj.get("sub") or {}), clean(obj.get("adv") or {})
    if main is None or sub is None or adv is None:
        return None, "--usage has a bad model name or a bad number"
    sessions = obj.get("sessions", 1)
    wall = obj.get("wallMin")
    sid = obj.get("session")
    if not isinstance(sessions, int) or isinstance(sessions, bool) or not 0 <= sessions < 1000:
        sessions = 1
    if not isinstance(wall, (int, float)) or isinstance(wall, bool) or not 0 <= wall < 10**6:
        wall = None
    if not isinstance(sid, str) or not SESSION_ID_RE.match(sid):
        sid = None
    return build_usage(main, sub, adv, sessions=sessions, wall_min=wall, truncated=obj.get("truncated") is True,
                       session=sid), None


# ---------------------------------------------------------------------------------------------------------------
# Review rounds and CI first pass
# ---------------------------------------------------------------------------------------------------------------

def flag_error(flag: str, value: str) -> str | None:
    """Refusal text for a bad --review-rounds / --ci-first-pass value, else None. kit/bin/mc keeps its own copy of
    these two rules, so the refusal holds even when this module cannot be imported."""
    if flag == "--review-rounds" and not (ROUNDS_RE.fullmatch(value.strip()) and int(value) <= 20):
        return "--review-rounds takes a whole number 0-20 (fresh-context review/fix rounds; 0 = no review ran)"
    if flag == "--ci-first-pass" and value.strip().lower() not in CI_FLAG:
        return "--ci-first-pass takes yes|no|na (yes = the first pipeline of the shipped change was green; na = no CI)"
    return None


def review_rounds(flag: str | None, text: str) -> tuple[int | None, str, str | None]:
    """(rounds, source, error). Without the flag: the first round number in the text (0-20, else null), else 1 when
    the text says the fresh-context review was clean (same rules as mc-harness-evals parse_receipt_metrics)."""
    if flag is not None:
        err = flag_error("--review-rounds", flag)
        return (None, "none", err) if err else (int(flag), "flag", None)
    m = ROUND_NUM_RE.search(text or "")
    if m:
        v = int(next(g for g in m.groups() if g is not None))
        return (v, "text", None) if 0 <= v <= 20 else (None, "none", None)
    if REVIEW_CLEAN_RE.search(text or ""):
        return 1, "text", None
    return None, "none", None


def ci_first_pass(flag: str | None, text: str) -> tuple[bool | str | None, str, str | None]:
    """(value, source, error). Explicit --ci-first-pass na records "na" (distinct from missing null). Without the
    flag: true when the text mentions a CI/pipeline status and no retry or failure, false when it mentions one,
    else null."""
    if flag is not None:
        err = flag_error("--ci-first-pass", flag)
        return (None, "none", err) if err else (CI_FLAG[flag.strip().lower()], "flag", None)
    if CI_MENTION_RE.search(text or ""):
        return (not CI_RETRY_RE.search(text)), "text", None
    return None, "none", None


def normalize_ci_first_pass(row: dict) -> bool | str | None:
    """Backward-compatible reader for ciFirstPass: returns True, False, "na", or None (missing).
    Legacy rows written before P0.1 stored --ci-first-pass na as ciFirstPass=None with ciFirstPassSource=="flag"."""
    val = row.get("ciFirstPass")
    if isinstance(val, bool):
        return val
    if isinstance(val, str) and val.strip().lower() == "na":
        return "na"
    if val is None and row.get("ciFirstPassSource") == "flag":
        return "na"
    return None


def live_harness_sha(env: dict | None = None) -> str | None:
    """Commit SHA of the live omp-discord-bot harness deployment (MC_HARNESS_SHA, INSTALLED_FROM, or git HEAD).
    Never raises."""
    e = os.environ if env is None else env
    explicit = (e.get("MC_HARNESS_SHA") or "").strip()
    if explicit:
        return explicit.lower() if re.fullmatch(r"[0-9a-fA-F]{7,40}", explicit) else None
    hdir = os.path.expanduser(e.get("MC_HARNESS_DIR") or DEFAULT_HARNESS_DIR)
    if not os.path.isdir(hdir):
        return None
    inst = os.path.join(hdir, "INSTALLED_FROM")
    try:
        if os.path.isfile(inst):
            with open(inst, encoding="utf-8", errors="replace") as fh:
                raw = fh.read(256).strip().splitlines()
            cand = raw[0].strip() if raw else ""
            if re.fullmatch(r"[0-9a-fA-F]{7,40}", cand):
                return cand.lower()
    except OSError:
        pass
    try:
        r = subprocess.run(["git", "-C", hdir, "rev-parse", "HEAD"], capture_output=True, text=True, timeout=1.0)
        sha = (r.stdout or "").strip()
        return sha.lower() if r.returncode == 0 and re.fullmatch(r"[0-9a-fA-F]{40}", sha) else None
    except Exception:
        return None


def model_family(model: str | None) -> str | None:
    """Coarse model family for cross-model review comparison (gemini vs claude vs openai vs model slug)."""
    if not isinstance(model, str) or not model.strip():
        return None
    low = model.strip().lower()
    if "gemini" in low:
        return "gemini"
    if "claude" in low:
        return "claude"
    if any(k in low for k in ("gpt", "codex", "openai/")):
        return "openai"
    return low.split("/", 1)[-1]


def normalize_model_id(model: str | None) -> str | None:
    """Return canonical provider/model id (stripping known thinking suffixes), or None when invalid (e.g. 'default')."""
    if not isinstance(model, str):
        return None
    val = THINKING_SUFFIX_RE.sub("", model.strip())
    return val if MODEL_RE.fullmatch(val) else None


def extract_reviewer_model(flag: str | None, evidence: list | None = None) -> tuple[str | None, str | None]:
    """(reviewer_model, warning). Reads explicit --reviewer-model or the latest `Agent review: ... (model: p/m)`."""
    if flag is not None:
        val = flag.strip()
        if MODEL_RE.fullmatch(val):
            return val, None
        return None, f"outcome log: --reviewer-model {val!r} is not a valid provider/model id; ignored"
    found = None
    for item in (evidence or []):
        for m in REVIEWER_MODEL_EVIDENCE_RE.finditer(str(item)):
            cand = m.group(1).rstrip(".,;:)")
            if MODEL_RE.fullmatch(cand):
                found = cand
    return found, None


def compute_cross_model(worker_model: str | None, reviewer_model: str | None) -> bool | None:
    """True when worker and reviewer belong to different model families, False when same family, None if unknown."""
    wf, rf = model_family(worker_model), model_family(reviewer_model)
    if not wf or not rf:
        return None
    return wf != rf


def _switch_off(env: dict | None, var: str) -> bool:
    e = os.environ if env is None else env
    return str(e.get(var, "1")).strip().lower() in ("0", "off", "false", "no")


def _spawn_state_dir(env: dict | None = None) -> str:
    e = os.environ if env is None else env
    raw = (e.get("MC_SPAWN_STATE") or "").strip()
    return os.path.expanduser(raw or DEFAULT_SPAWN_STATE)


def _cross_model_review_off(env: dict | None = None) -> tuple[bool, str | None]:
    """(disabled, reason) checking MC_CROSS_MODEL_REVIEW=0 and the file kill switch cross-model-review.off."""
    if _switch_off(env, "MC_CROSS_MODEL_REVIEW"):
        return True, "MC_CROSS_MODEL_REVIEW=0"
    off_path = os.path.join(_spawn_state_dir(env), CROSS_MODEL_OFF_FILE)
    if os.path.exists(off_path):
        return True, f"kill switch {off_path}"
    return False, None


def _is_num(val) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def _lane_pause_until(state: dict | None, group: str) -> int:
    """Pause expiry ms for `group` in neon-lane.json (matching mc_agquota.pause_until semantics)."""
    if not isinstance(state, dict):
        return 0
    gs = state.get("groups") if isinstance(state.get("groups"), dict) else {}
    vals = [int(state.get("pausedUntilMs") or 0) if _is_num(state.get("pausedUntilMs")) else 0]
    for k in ("all", group):
        entry = gs.get(k)
        if isinstance(entry, dict) and _is_num(entry.get("pausedUntilMs")):
            vals.append(int(entry["pausedUntilMs"]))
    return max(vals)


def _accounts_have_quota(rows: list) -> bool | None:
    """True if at least one (account, group) instance has all its rows usable; False if rows exist and none is usable;
    None when no rows exist. Evaluates each (account, name) group independently and splits colliding redacted account
    labels whenever a window repeats under the same (account, name)."""
    instances: list[list[dict]] = []
    cur_key: tuple[str, str] | None = None
    cur_seen: set[str] = set()
    for r in rows:
        if not isinstance(r, dict):
            continue
        acct = str(r.get("account") or "")
        grp = str(r.get("name") or "")
        win = str(r.get("window") or "")
        pair = (acct, grp)
        if not instances or pair != cur_key or win in cur_seen:
            instances.append([r])
            cur_key = pair
            cur_seen = {win}
        else:
            instances[-1].append(r)
            cur_seen.add(win)
    if not instances:
        return None
    for inst in instances:
        if all(
            str(r.get("status") or "").strip().lower() in ("ok", "warning")
            and _is_num(r.get("pct"))
            and float(r["pct"]) < 100.0
            for r in inst
        ):
            return True
    return False


def _provider_state_open(prov: dict | None) -> bool | None:
    st = str((prov or {}).get("state") or "").strip().lower()
    if st in ("ok", "warn"):
        return True
    if st == "full":
        return False
    return None


def cross_model_quota_status(env: dict | None = None, now_ms: int | None = None) -> dict:
    """Fast, local-only quota availability for Gemini 4 Neon and Opus 5.5 (reads neon-lane.json + providers.json).
    Never runs subprocesses, never makes network calls, never raises."""
    e = os.environ if env is None else env
    now = int(now_ms if now_ms is not None else time.time() * 1000)
    lane_path = os.path.expanduser((e.get("MC_NEON_LANE_JSON") or "").strip()
                                   or os.path.join(_spawn_state_dir(e), "neon-lane.json"))
    prov_path = os.path.expanduser((e.get("MC_PROVIDERS_JSON") or "").strip() or DEFAULT_PROVIDERS_JSON)

    lane = None
    try:
        with open(lane_path, encoding="utf-8") as fh:
            obj = json.load(fh)
            if isinstance(obj, dict):
                lane = obj
    except (OSError, ValueError):
        lane = None

    gemini_paused = _lane_pause_until(lane, "gemini") > now
    ag_3p_paused = _lane_pause_until(lane, "3p") > now
    anthropic_paused = _lane_pause_until(lane, "anthropic") > now

    prov_doc = None
    stale = False
    try:
        with open(prov_path, encoding="utf-8") as fh:
            obj = json.load(fh)
        gen = obj.get("generatedAt") if isinstance(obj, dict) else None
        if _is_num(gen):
            age_ms = now - float(gen)
            if -PROVIDERS_FUTURE_SKEW_MS <= age_ms <= PROVIDERS_MAX_AGE_MS:
                prov_doc = obj
            else:
                stale = True
        elif isinstance(obj, dict):
            stale = True
    except (OSError, ValueError):
        prov_doc = None

    provs = prov_doc.get("providers") if isinstance(prov_doc, dict) and isinstance(prov_doc.get("providers"), list) else []
    by_id = {str(p.get("id") or "").strip().lower(): p for p in provs if isinstance(p, dict)}
    ag_provs = [by_id[k] for k in ("antigravity-cli", "google-antigravity") if k in by_id]
    ant_prov = by_id.get("anthropic")

    ag_all_rows = [r for p in ag_provs for r in (p.get("rows") or []) if isinstance(r, dict)]
    gemini_rows = [r for r in ag_all_rows if any(k in str(r.get("name") or "").lower() for k in ("gemini", "orchestrator"))]
    ag_claude_rows = [r for r in ag_all_rows if "claude" in str(r.get("name") or "").lower()]
    ant_rows = [r for r in ((ant_prov or {}).get("rows") or []) if isinstance(r, dict)
                and "fable" not in str(r.get("name") or "").lower()]

    if gemini_paused:
        gemini_open: bool | None = False
    elif prov_doc is not None:
        gemini_open = _accounts_have_quota(gemini_rows)
        if gemini_open is None and not ag_all_rows and ag_provs:
            gemini_open = _provider_state_open(ag_provs[0])
    else:
        gemini_open = None

    if anthropic_paused:
        anthropic_open: bool | None = False
    elif prov_doc is not None:
        anthropic_open = _accounts_have_quota(ant_rows)
        if anthropic_open is None and ant_prov is not None and not ant_rows:
            anthropic_open = _provider_state_open(ant_prov)
    else:
        anthropic_open = None

    if ag_3p_paused:
        ag_claude_open: bool | None = False
    elif prov_doc is not None:
        ag_claude_open = _accounts_have_quota(ag_claude_rows)
    else:
        ag_claude_open = None

    if anthropic_open is True or ag_claude_open is True:
        opus_open: bool | None = True
    elif anthropic_open is False and (ag_claude_open is False or (prov_doc is not None and not ag_claude_rows)):
        opus_open = False
    else:
        opus_open = None

    preferred_claude = ("antigravity-cli/claude-opus-5-5"
                        if (anthropic_open is not True and ag_claude_open is True)
                        else "anthropic/claude-opus-5-5")
    source = "providers.json" if prov_doc is not None else ("neon-lane.json" if lane is not None else "unknown")
    return {
        "bothOpen": bool(gemini_open is True and opus_open is True),
        "geminiOpen": gemini_open,
        "opusOpen": opus_open,
        "anthropicOpen": anthropic_open,
        "agClaudeOpen": ag_claude_open,
        "preferredClaudeModel": preferred_claude,
        "source": source,
        "stale": stale,
    }


def assign_cross_model_review(card_id: str, worker_model: str | None = None, env: dict | None = None) -> dict:
    """Deterministic randomized Step 6 reviewer assignment for rig-only P2.1 pilot: int(sha256(card_id), 16) % 2.
    bucket 0 = same-model control; bucket 1 = alternate-model treatment. Kill switch: MC_CROSS_MODEL_REVIEW=0
    or $MC_SPAWN_STATE/cross-model-review.off."""
    off, off_why = _cross_model_review_off(env)
    if off:
        return {"card": card_id, "enabled": False, "arm": "disabled", "bucket": None, "crossModel": False,
                "suggestedReviewerModel": worker_model, "reason": off_why or "MC_CROSS_MODEL_REVIEW=0"}
    bucket = int(hashlib.sha256(str(card_id).encode("utf-8")).hexdigest(), 16) % 2
    cross = bucket == 1
    wf = model_family(worker_model)
    if not cross:
        suggested = worker_model
    elif wf == "gemini":
        suggested = "anthropic/claude-opus-5-5"
    elif wf == "claude":
        # Gemini 4 Neon was withdrawn 2026-12-20; Gemini Helium is the Antigravity model still served.
        suggested = "antigravity-cli/gemini-helium"
    else:
        suggested = "anthropic/claude-opus-5-5"
    return {"card": card_id, "enabled": True, "arm": "treatment" if cross else "control", "bucket": bucket,
            "crossModel": cross, "workerFamily": wf, "suggestedReviewerModel": suggested,
            "reason": "sha256(card_id) % 2"}


def review_assignment_for_job(card_id: str, worker_model: str | None = None, *,
                              env: dict | None = None, now_ms: int | None = None) -> dict:
    """Quota-aware Step 6 review assignment for mc-spawn and mc outcomes --assign-review."""
    norm_worker = normalize_model_id(worker_model)
    base = assign_cross_model_review(card_id, worker_model=norm_worker, env=env)
    if not base.get("enabled"):
        return {**base, "effectiveReviewerModel": norm_worker, "quotaFallback": False, "fallbackReason": None}
    quota = cross_model_quota_status(env=env, now_ms=now_ms)
    suggested = base.get("suggestedReviewerModel")
    if base["crossModel"] and model_family(suggested) == "claude":
        suggested = quota["preferredClaudeModel"]
    sf = model_family(suggested)
    quota_fallback = False
    fallback_reason = None
    effective = suggested
    if base["crossModel"]:
        if sf == "gemini" and quota["geminiOpen"] is False:
            quota_fallback = True
            fallback_reason = "gemini quota exhausted"
            effective = norm_worker or suggested
        elif sf == "claude" and quota["opusOpen"] is False:
            quota_fallback = True
            fallback_reason = "opus quota exhausted"
            effective = norm_worker or suggested
    return {
        **base,
        "workerModel": norm_worker,
        "suggestedReviewerModel": suggested,
        "effectiveReviewerModel": effective,
        "quotaFallback": quota_fallback,
        "fallbackReason": fallback_reason,
        "quota": {k: quota[k] for k in ("bothOpen", "geminiOpen", "opusOpen", "source", "stale")},
    }


def format_review_prompt(plan: dict | None, *, base_ref: str | None = None) -> str:
    """Single-paragraph Step 6 review instruction injected into rig Flow: full worker prompts.
    Both arms write the three-dot diff to a file and run `omp -p --no-session --no-tools --tools=read,grep
    --max-time=5m --model <model>` so token/tooling stays comparable and isolated panes never hang on MCP/LSP."""
    if not isinstance(plan, dict) or not plan.get("enabled"):
        return ""
    card = plan.get("card") or ""
    arm = plan.get("arm") or "control"
    model = plan.get("effectiveReviewerModel") or plan.get("suggestedReviewerModel")
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", str(card or "job")).strip("-")[:60] or "job"
    diff_path = f"/tmp/{slug}-review.diff"
    diff_cmd = (f"git diff {shlex.quote(base_ref)}...HEAD > {diff_path}" if base_ref
                else f"git diff origin/HEAD...HEAD > {diff_path}")
    omp_flags = "--no-session --no-tools --tools=read,grep --max-time=5m"
    omp_cmd = (f"omp -p {omp_flags} --model {shlex.quote(model)} \"Review {diff_path}\""
               if model else f"omp -p {omp_flags} \"Review {diff_path}\"")
    run_hint = f"`{diff_cmd}` then `{omp_cmd}`"
    rec_hint = (f"Record the actual reviewer model on mc receipt with --reviewer-model {model} "
                f"(or --evidence \"Agent review: <head SHA> (model: {model})\")."
                if model else "Record the actual reviewer model on mc receipt with --reviewer-model <provider/model> "
                "(or --evidence \"Agent review: <head SHA> (model: <provider/model>)\").")
    if plan.get("crossModel") and plan.get("quotaFallback"):
        why = plan.get("fallbackReason") or "alternate family unavailable"
        return (f"Step 6 review assignment (card {card}, arm={arm}, quota-fallback: {why}): "
                f"run your fresh-context code review via {run_hint} without blocking. {rec_hint}")
    if plan.get("crossModel"):
        return (f"Step 6 review assignment (card {card}, arm={arm}, cross-model): "
                f"run your fresh-context code review of the shipped diff via {run_hint}; "
                f"if {model} lacks quota, fall back to the available model without blocking. {rec_hint}")
    return (f"Step 6 review assignment (card {card}, arm={arm}, same-model): "
            f"run your fresh-context code review of the shipped diff via {run_hint}. {rec_hint}")


def _latest_agent_review_kind(evidence: list | None) -> str | None:
    """Kind of the latest valid `Agent review:` line across all evidence items: 'sha', 'none', or None."""
    valid: list[str] = []
    for item in (evidence or []):
        for m in AGENT_REVIEW_LINE_RE.finditer(str(item or "")):
            val = m.group(1).strip().strip("`*_ ")
            if AGENT_REVIEW_SHA_RE.match(val):
                valid.append("sha")
                continue
            nm = AGENT_REVIEW_NONE_RE.match(val)
            if nm and len(nm.group(1).strip()) >= AGENT_REVIEW_MIN_REASON:
                valid.append("none")
    return valid[-1] if valid else None


def missing_reviewer_model_warning(record: dict, *, rec: dict, evidence: list | None,
                                   env: dict | None = None, now_ms: int | None = None) -> str | None:
    """Non-blocking warning when reviewerModel is omitted on a rig Flow: full done receipt while both
    Gemini 4 Neon and Opus 5.5 have quota. Never raises."""
    off, _ = _cross_model_review_off(env)
    if off:
        return None
    if record.get("result") != "done" or record.get("flow") != "full":
        return None
    e = os.environ if env is None else env
    env_host = (e.get("MC_RECEIPT_HOST") or "").strip().lower()
    rec_host = str((rec or {}).get("host") or "").strip().lower()
    if env_host in ("boat", "mac") or rec_host in ("boat", "mac") or record.get("host") != "rig":
        return None
    if record.get("reviewerModel") is not None:
        return None
    if record.get("reviewRounds") == 0 or _latest_agent_review_kind(evidence) == "none":
        return None
    quota = cross_model_quota_status(env=e, now_ms=now_ms)
    if not quota.get("bothOpen"):
        return None
    worker_m = normalize_model_id(record.get("model")) or normalize_model_id(record.get("assignedModel"))
    plan = review_assignment_for_job(str(record.get("card") or ""), worker_model=worker_m, env=e, now_ms=now_ms)
    suggested = plan.get("effectiveReviewerModel") or plan.get("suggestedReviewerModel") or quota["preferredClaudeModel"]
    return (f"outcome log: reviewerModel omitted on Flow: full rig done receipt while both Gemini 4 Neon and Opus 5.5 "
            f"have quota (assigned arm={plan.get('arm')}, suggested={suggested}); pass --reviewer-model <provider/model> "
            f"or --evidence \"Agent review: <head SHA> (model: <provider/model>)\"")


# ---------------------------------------------------------------------------------------------------------------
# Record and append
# ---------------------------------------------------------------------------------------------------------------

def host_of(env: dict, usage_source: str) -> str:
    """boat when the Boat bridge or worker wrote the receipt (MC_RECEIPT_HOST=boat), rig for a rig transcript
    (or MC_RECEIPT_HOST=rig), else unknown."""
    h = (env.get("MC_RECEIPT_HOST") or "").strip().lower()
    if h in HOSTS:
        return h
    return "rig" if usage_source == "session" else "unknown"


def build_record(*, card: str, result: str, item: dict, rec: dict, usage: dict | None, usage_source: str,
                 rounds, rounds_src: str, ci, ci_src: str, env: dict, harness_sha: str | None = None,
                 reviewer_model: str | None = None) -> dict:
    out = {"v": SCHEMA, "ts": rec.get("ts"), "tsMs": rec.get("tsMs"), "card": card, "result": result,
           "flow": rec.get("flow"), "verified": rec.get("verified"), "stack": item.get("stack"), "area": item.get("area"),
           "risk": item.get("risk"), "assignedModel": item.get("model"), "host": host_of(env, usage_source),
           "usageSource": usage_source, "reviewRounds": rounds, "reviewRoundsSource": rounds_src, "ciFirstPass": ci,
           "ciFirstPassSource": ci_src, "harnessSha": harness_sha, "reviewerModel": reviewer_model,
           "pane": rec.get("pane") or None}
    u = dict(usage or {"model": None, "models": {}, "tokens": None, "subagentTokens": None, "advisorTokens": None,
                       "sessions": 0, "wallMin": None, "truncated": False, "jobSession": None})
    out["session"] = u.pop("jobSession", None)
    out.update(u)
    worker_m = out.get("model") or out.get("assignedModel")
    out["crossModel"] = compute_cross_model(worker_m, reviewer_model)
    return out


def append(record: dict, path: str | None = None) -> str:
    """Append one line under an exclusive lock (waited for at most LOCK_WAIT_S; then TimeoutError). New file: 0600."""
    path = path or log_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        end = time.monotonic() + LOCK_WAIT_S
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() > end:
                    raise TimeoutError(f"{path} stayed locked for {LOCK_WAIT_S:g} s")
                time.sleep(0.05)
        os.write(fd, line.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    return path


def record_receipt(*, card: str, result: str, item: dict, rec: dict, usage_arg: str | None, rounds, rounds_src: str,
                   ci, ci_src: str, env: dict, now_ms: int | None = None,
                   reviewer_model_arg: str | None = None) -> tuple[dict, list[str]]:
    """Build and append the outcome line of one written receipt. Returns (record, warnings). A usage problem only
    gives a warning; the caller (kit/bin/mc) also catches every exception, so a receipt is never refused by the log."""
    now_ms = now_ms or rec.get("tsMs")  # wallMin runs to the receipt time stamp
    warns: list[str] = []
    usage, source = None, "none"
    boat = (env.get("MC_RECEIPT_HOST") or "").strip().lower() == "boat"
    if usage_arg is not None and not boat:
        warns.append("outcome log: --usage is accepted only from the Boat bridge (MC_RECEIPT_HOST=boat); ignored")
    elif usage_arg is not None:
        usage, err = parse_usage_arg(usage_arg)
        if err:
            warns.append(f"outcome log: {err}; tokens not recorded")
        else:
            source = "bridge"
    if source == "none" and not boat:
        # Without PI_SESSION_FILE (mc-jobwatch, scripts) the job root is still searched for the card's job transcripts.
        since = item.get("created") if isinstance(item.get("created"), (int, float)) else None
        try:
            payload, note = job_payload(env.get("PI_SESSION_FILE") or None, card, now_ms, since)
        except OSError as e:
            payload, note = None, f"session read failed ({e})"
        if payload is None:
            warns.append(f"outcome log: {note}; tokens not recorded")
        else:
            usage, source = from_payload(payload), "session"
    if usage and source in ("session", "bridge"):
        if usage.get("truncated"):
            warns.append("outcome log: a transcript cap was hit (bytes, files or time); tokens are a lower bound")
        if not usage["tokens"]["total"]:
            warns.append("outcome log: the job's transcripts hold no assistant usage (OMP transcript format change?)")
    rev_model, rev_warn = extract_reviewer_model(reviewer_model_arg, rec.get("evidence") or [])
    if rev_warn:
        warns.append(rev_warn)
    record = build_record(card=card, result=result, item=item, rec=rec, usage=usage, usage_source=source,
                          rounds=rounds, rounds_src=rounds_src, ci=ci, ci_src=ci_src, env=env,
                          harness_sha=live_harness_sha(env), reviewer_model=rev_model)
    if rev_model is None and not rev_warn:
        miss_warn = missing_reviewer_model_warning(record, rec=rec, evidence=rec.get("evidence") or [],
                                                   env=env, now_ms=now_ms)
        if miss_warn:
            warns.append(miss_warn)
    append(record)
    return record, warns


# ---------------------------------------------------------------------------------------------------------------
# Report (`mc outcomes`)
# ---------------------------------------------------------------------------------------------------------------

ROUTE_MIN_N = 10  # ended outcomes (done or failed) per model and shape before the routing section lists a model;
# a shape is shown when 2 or more Claude models reach it (owner limit: Claude models only)
SHAPE_FIELDS = ("flow", "stack", "host", "area", "risk", "assignedModel")


def load(path: str | None = None, days: float | None = None, now_ms: int | None = None) -> list[dict]:
    path = path or log_path()
    now_ms = now_ms or int(time.time() * 1000)
    cut = now_ms - days * 86_400_000 if days else None
    rows = []
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict) and r.get("card") and (cut is None or (r.get("tsMs") or 0) >= cut):
                    rows.append(r)
    except FileNotFoundError:
        pass
    return rows


USAGE_FIELDS = ("model", "models", "tokens", "subagentTokens", "advisorTokens", "sessions", "wallMin", "truncated",
                "session")


def latest_per_card(rows: list[dict]) -> list[dict]:
    """One outcome per card: its last receipt. Lines are cumulative, so the last one holds all runs of the card;
    `attempts` = receipts of the card in the window (backfilled cards: 1, one receipt file survives per card).
    When the last line has no token data (a watchdog or Boat fallback receipt), the usage of the card's newest earlier
    line with token data is carried over and marked `usageCarried`, so the result still counts for its model."""
    last: dict = {}
    usage: dict = {}
    attempts: dict = {}
    for r in sorted(rows, key=lambda r: r.get("tsMs") or 0):
        last[r["card"]] = r
        attempts[r["card"]] = attempts.get(r["card"], 0) + 1
        if r.get("usageSource") in ("session", "bridge"):
            usage[r["card"]] = r
    out = []
    for c, r in last.items():
        r = {**r, "attempts": attempts[c]}
        if r.get("usageSource") not in ("session", "bridge") and c in usage:
            u = usage[c]
            r.update({k: u.get(k) for k in USAGE_FIELDS})
            r["usageSource"], r["usageCarried"] = u.get("usageSource"), True
        out.append(r)
    return out


def shape(r: dict, by: tuple = ("flow", "stack")) -> str:
    return "/".join(str(r.get(f) or "?") for f in by)


def _med(vals):
    return int(statistics.median(vals)) if vals else None


def _agg(rows: list[dict]) -> dict:
    """Ended = done or failed (a blocked last receipt is still open: it waits on the owner, CI or a time).
    Token and cost medians cover done outcomes with token data."""
    n = len(rows)
    done = [r for r in rows if r.get("result") == "done"]
    failed = [r for r in rows if r.get("result") == "failed"]
    ended = len(done) + len(failed)
    dt = [r["tokens"] for r in done if isinstance(r.get("tokens"), dict)]
    rr = [r["reviewRounds"] for r in rows if isinstance(r.get("reviewRounds"), int)]
    ci_norm = [normalize_ci_first_pass(r) for r in rows]
    ci = [v for v in ci_norm if isinstance(v, bool)]
    ci_na = sum(1 for v in ci_norm if v == "na")
    cost = [sum(float(m.get("cost") or 0) for m in (r.get("models") or {}).values())
            for r in done if isinstance(r.get("tokens"), dict)]
    return {"n": n, "done": len(done), "failed": len(failed), "open": n - ended,
            "doneRate": round(len(done) / ended, 3) if ended else None,
            "blockRate": round((n - ended) / n, 3) if n else None,
            "medianOutput": _med([t["output"] for t in dt]), "medianCacheRead": _med([t["cacheRead"] for t in dt]),
            "medianTokens": _med([t["total"] for t in dt]),
            "medianCost": round(statistics.median(cost), 2) if cost else None,
            "reviewRoundsAvg": round(sum(rr) / len(rr), 2) if rr else None, "reviewRoundsN": len(rr),
            "ciFirstPassRate": round(sum(ci) / len(ci), 3) if ci else None, "ciN": len(ci), "ciNa": ci_na,
            "attemptsAvg": round(sum(r.get("attempts", 1) for r in rows) / n, 2) if n else None}


def claude(model: str) -> bool:
    """Owner limit for routing: Claude models only (card note). Other rows are context, not routing options."""
    return "claude" in (model or "").lower()


def report(rows: list[dict], by: tuple = ("flow", "stack"), backfill: bool = True) -> dict:
    if not backfill:
        rows = [r for r in rows if not r.get("backfill")]
    outcomes = latest_per_card(rows)
    by_model: dict = {}
    by_shape: dict = {}
    for r in outcomes:
        m = r.get("model") or "unknown"
        by_model.setdefault(m, []).append(r)
        by_shape.setdefault(shape(r, by), {}).setdefault(m, []).append(r)
    route = []
    for s, ms in sorted(by_shape.items()):
        aggs = {m: _agg(v) for m, v in ms.items() if m != "unknown"}
        listed = {m: a for m, a in aggs.items() if a["done"] + a["failed"] >= ROUTE_MIN_N}
        route.append({"shape": s, "models": listed, "enough": sum(1 for m in listed if claude(m)) >= 2,
                      "nonClaude": sorted(m for m in listed if not claude(m))})
    withu = [r for r in outcomes if r.get("usageSource") in ("session", "bridge")]
    return {"receipts": len(rows), "cards": len(outcomes), "by": list(by), "withUsage": len(withu),
            "backfilled": sum(1 for r in outcomes if r.get("backfill")),
            "zeroTokenUsage": sum(1 for r in withu if not (r.get("tokens") or {}).get("total")),
            "truncated": sum(1 for r in withu if r.get("truncated")),
            "byModel": {m: _agg(v) for m, v in sorted(by_model.items())},
            "byShape": {s: {m: _agg(v) for m, v in sorted(ms.items())} for s, ms in sorted(by_shape.items())},
            "route": route}


def _fmt(v, pct=False):
    if v is None:
        return "-"
    return f"{v * 100:.0f}%" if pct else f"{v:,}" if isinstance(v, int) else str(v)


def render_text(rep: dict, days) -> str:
    lines = [f"Outcome log ({'all time' if not days else f'last {days:g} days'}): {rep['receipts']} receipts, "
             f"{rep['cards']} cards, {rep['withUsage']} with token data, {rep['backfilled']} backfilled. "
             "One outcome per card = its last receipt (lines are cumulative).",
             "done = done / (done + failed); open = last receipt blocked. Medians: done outcomes with token data. "
             "list $ = API list-price value of the tokens (subscription and free lanes are not billed per token).",
             "Backfilled cards: attempts 1, review rounds and CI from receipt text only, Boat jobs host unknown, "
             "tokens up to 1 h after the receipt (live lines: up to the receipt)."]
    if rep["zeroTokenUsage"]:
        lines.append(f"WARNING: {rep['zeroTokenUsage']} card(s) have transcripts with 0 tokens (OMP format change?).")
    if rep["truncated"]:
        lines.append(f"Note: {rep['truncated']} card(s) hit a transcript cap; their tokens are a lower bound.")
    lines.append("")
    head = (f"{'model':<34} {'cards':>5} {'done':>5} {'open':>4} {'med out':>9} {'med cache':>11} {'med total':>11} "
            f"{'list $':>7} {'rounds':>6} {'CI 1st':>6} {'tries':>5}")

    def row(name, a):
        return (f"{name[:34]:<34} {a['n']:>5} {_fmt(a['doneRate'], True):>5} {a['open']:>4} "
                f"{_fmt(a['medianOutput']):>9} {_fmt(a['medianCacheRead']):>11} {_fmt(a['medianTokens']):>11} "
                f"{_fmt(a['medianCost']):>7} {_fmt(a['reviewRoundsAvg']):>6} {_fmt(a['ciFirstPassRate'], True):>6} "
                f"{_fmt(a['attemptsAvg']):>5}")
    lines += ["By model (model = most output tokens in the job's main transcripts):", head]
    lines += [row(m, a) for m, a in rep["byModel"].items()] or ["(no outcomes)"]
    lines += ["", f"By {'/'.join(rep['by'])} and model:"]
    for s, ms in rep["byShape"].items():
        lines.append(f"  {s}")
        lines += ["  " + row(m, a) for m, a in ms.items()]
    lines += ["", f"Routing evidence (data only; nothing is changed; a model is listed per {'/'.join(rep['by'])} from "
              f"{ROUTE_MIN_N} ended outcomes; the models got different work, so compare with care; owner limit: "
              "Claude models only):"]
    for r in rep["route"]:
        if not r["enough"]:
            continue
        parts = [f"{m}{' (not a routing option)' if m in r['nonClaude'] else ''}: {a['done']}/{a['done'] + a['failed']} "
                 f"done, med out {_fmt(a['medianOutput'])}, list $ {_fmt(a['medianCost'])}"
                 for m, a in sorted(r["models"].items())]
        lines.append(f"  {r['shape']}: " + "; ".join(parts))
    if not any(r["enough"] for r in rep["route"]):
        lines.append(f"  no {'/'.join(rep['by'])} has 2 or more Claude models with {ROUTE_MIN_N} ended outcomes yet")
    return "\n".join(lines)


def _job_cards(path: str) -> set:
    """Card ids whose job prompt is in the first user messages of a transcript (backfill index; same grammar as
    _names_card)."""
    cards: set = set()
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for i, line in enumerate(fh):
                if i >= HEAD_LINES:
                    break
                if '"user"' not in line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                msg = rec.get("message") if isinstance(rec, dict) else None
                if isinstance(msg, dict) and msg.get("role") == "user":
                    cards |= set(JOB_PROMPT_RE.findall(json.dumps(msg.get("content"), ensure_ascii=False)))
    except OSError:
        pass
    return cards


def backfill(*, receipts_dir: str, items: dict, sessions_roots: list, days: float, now_ms: int | None = None,
             path: str | None = None, dry: bool = False, flow_of=None) -> list[dict]:
    """One outcome line per receipt file (the newest receipt of each card) written in the last `days` days whose card
    has no line in the log yet. Tokens: the card's job transcripts on this host (same job-prompt rule as a receipt)
    changed between the card's creation minus 10 min and 1 h after the receipt; Boat jobs have none on the rig
    (usage none, host unknown). Review rounds and CI come from the receipt text. Lines carry "backfill": true."""
    now_ms = now_ms or int(time.time() * 1000)
    cut = now_ms - days * 86_400_000
    have = {r["card"] for r in load(path)}
    index: dict = {}
    floor = cut / 1000 - 86400
    for root in sessions_roots:
        try:
            for d in os.scandir(root):
                if not d.is_dir(follow_symlinks=False):
                    continue
                for f in os.scandir(d.path):
                    if f.name.endswith(".jsonl") and f.is_file(follow_symlinks=False) and f.stat().st_mtime >= floor:
                        for c in _job_cards(f.path):
                            index.setdefault(c, []).append(f.path)
        except OSError:
            pass
    out = []
    try:
        names = sorted(os.listdir(receipts_dir))
    except OSError:
        names = []
    for n in names:
        if not n.endswith(".json"):
            continue
        try:
            with open(os.path.join(receipts_dir, n), encoding="utf-8") as fh:
                rec = json.load(fh)
        except (OSError, ValueError):
            continue
        card = rec.get("card") if isinstance(rec, dict) else None
        if not card or card in have or (rec.get("tsMs") or 0) < cut:
            continue
        item = items.get(card) or {}
        text = " ".join([str(rec.get("summary") or ""), *[str(x) for x in rec.get("evidence") or []]])
        rounds, rsrc, _ = review_rounds(None, text)
        ci, csrc, _ = ci_first_pass(None, text)
        lo = (item.get("created") / 1000 - 600) if isinstance(item.get("created"), (int, float)) else 0
        hi = (rec.get("tsMs") or now_ms) / 1000 + 3600
        sess = [p for p in index.get(card, []) if lo <= os.path.getmtime(p) <= hi]
        usage, source = None, "none"
        if sess:
            p = usage_payload(max(sess, key=os.path.getmtime), card, rec.get("tsMs"), mains=sess)
            if p:
                usage, source = from_payload(p), "session"
        if not rec.get("flow") and flow_of:
            try:
                rec = {**rec, "flow": flow_of(card)}
            except Exception:
                pass
        r = build_record(card=card, result=rec.get("result"), item=item, rec=rec, usage=usage, usage_source=source,
                         rounds=rounds, rounds_src=rsrc, ci=ci, ci_src=csrc, env={})
        r["backfill"] = True
        out.append(r)
    if not dry:
        for r in sorted(out, key=lambda r: r.get("tsMs") or 0):
            append(r, path)
    return out


# ---------------------------------------------------------------------------------------------------------------
# Winner's-Curse Evaluation Gate (`mc outcomes --compare`, AMS Phase P0.1 / P2.1)
# ---------------------------------------------------------------------------------------------------------------

def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _parse_bound_ms(text: str, is_end: bool) -> int:
    s = text.strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        dt = datetime.fromisoformat(s + ("T23:59:59.999+00:00" if is_end else "T00:00:00+00:00"))
        return int(dt.timestamp() * 1000)
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def parse_cohort_spec(spec: str) -> dict:
    """Parse a cohort selector: `start..end` date/ISO range (inclusive) or `field=value` filter."""
    s = (spec or "").strip()
    if not s:
        raise ValueError("empty cohort selector")
    if ".." in s:
        parts = s.split("..", 1)
        lo = _parse_bound_ms(parts[0], False) if parts[0].strip() else None
        hi = _parse_bound_ms(parts[1], True) if parts[1].strip() else None
        if lo is None and hi is None:
            raise ValueError(f"range {s!r} needs at least one bound")
        if lo is not None and hi is not None and lo > hi:
            raise ValueError(f"range {s!r} start is after end")
        return {"kind": "range", "spec": s, "loMs": lo, "hiMs": hi}
    if "=" in s:
        k, v = s.split("=", 1)
        k, v = k.strip(), v.strip()
        if k not in COMPARE_FIELDS or not v:
            raise ValueError(f"field selector {s!r} must use one of: {', '.join(COMPARE_FIELDS)}")
        return {"kind": "field", "spec": s, "field": k, "value": v}
    raise ValueError(f"cohort selector {s!r} must be START..END (YYYY-MM-DD..YYYY-MM-DD) or FIELD=VALUE")


def _row_matches_cohort(row: dict, parsed: dict) -> bool:
    if parsed["kind"] == "range":
        ts = row.get("tsMs")
        if not isinstance(ts, (int, float)):
            return False
        if parsed["loMs"] is not None and ts < parsed["loMs"]:
            return False
        if parsed["hiMs"] is not None and ts > parsed["hiMs"]:
            return False
        return True
    field, want = parsed["field"], parsed["value"]
    val = row.get(field)
    if field == "crossModel":
        w = want.lower()
        if w in ("1", "true", "yes"):
            return val is True
        if w in ("0", "false", "no"):
            return val is False
        return False
    if field == "harnessSha":
        return isinstance(val, str) and val.lower().startswith(want.lower())
    return str(val or "").strip().lower() == want.lower()


def filter_cohort(rows: list[dict], spec: str, *, deduplicated: bool = False) -> list[dict]:
    """Exclude backfill rows, select rows matching `spec`, and deduplicate via latest_per_card()."""
    parsed = parse_cohort_spec(spec)
    pool = rows if deduplicated else latest_per_card([r for r in rows if not r.get("backfill")])
    return [r for r in pool if not r.get("backfill") and _row_matches_cohort(r, parsed)]


def two_proportion_ztest(k1: int, n1: int, k2: int, n2: int) -> dict:
    """Two-sided two-proportion z-test (candidate minus baseline). Includes unrounded zRaw/pRaw for boundary checks."""
    if n1 <= 0 or n2 <= 0:
        return {"p1": None, "p2": None, "delta": None, "se": None, "z": None, "pValue": None,
                "zRaw": None, "pRaw": None}
    p1 = k1 / n1
    p2 = k2 / n2
    delta = p2 - p1
    pooled = (k1 + k2) / (n1 + n2)
    se = math.sqrt(pooled * (1.0 - pooled) * (1.0 / n1 + 1.0 / n2))
    if se == 0.0:
        z = 0.0
        pval = 1.0
    else:
        z = delta / se
        pval = math.erfc(abs(z) / math.sqrt(2.0))
    return {"p1": round(p1, 4), "p2": round(p2, 4), "delta": round(delta, 4),
            "se": round(se, 4), "z": round(z, 3), "pValue": round(pval, 4),
            "zRaw": z, "pRaw": pval}


def two_proportion_power(p0: float, n1: int, n2: int, delta: float = 0.15) -> float:
    """Approximate statistical power of a two-sided z-test at alpha=0.05 (Z_CRIT_05) to detect a `delta` shift."""
    if n1 <= 0 or n2 <= 0:
        return 0.0
    p_base = min(max(p0, 0.05), 0.95)
    p_alt = p_base + delta if p_base + delta <= 0.99 else max(0.01, p_base - delta)
    eff = abs(p_alt - p_base)
    if eff <= 0.0:
        return 0.0
    p_bar = (n1 * p_base + n2 * p_alt) / (n1 + n2)
    se0 = math.sqrt(p_bar * (1.0 - p_bar) * (1.0 / n1 + 1.0 / n2))
    se1 = math.sqrt(p_base * (1.0 - p_base) / n1 + p_alt * (1.0 - p_alt) / n2)
    if se1 <= 0.0:
        return 0.0
    return round(max(0.0, min(1.0, 1.0 - _norm_cdf((Z_CRIT_05 * se0 - eff) / se1))), 4)


def min_n_for_power(p0: float, delta: float = 0.15, target_power: float = 0.80) -> int:
    """Smallest equal cohort size N per arm achieving >= target_power for a `delta` shift."""
    lo, hi = 1, 2000
    while lo < hi:
        mid = (lo + hi) // 2
        if two_proportion_power(p0, mid, mid, delta=delta) >= target_power:
            hi = mid
        else:
            lo = mid + 1
    return lo


def _cohort_metric_counts(outcomes: list[dict], metric: str) -> tuple[int, int]:
    if metric == "doneRate":
        done = sum(1 for r in outcomes if r.get("result") == "done")
        failed = sum(1 for r in outcomes if r.get("result") == "failed")
        return done, done + failed
    if metric == "ciFirstPassRate":
        vals = [normalize_ci_first_pass(r) for r in outcomes]
        bools = [v for v in vals if isinstance(v, bool)]
        return sum(1 for v in bools if v), len(bools)
    raise ValueError(f"unsupported metric {metric!r}; choose from {', '.join(COMPARE_METRICS)}")


def compare_cohorts(rows: list[dict], base_spec: str, cand_spec: str, metric: str = "doneRate", *,
                    delta_min: float = 0.15, target_power: float = 0.80) -> dict:
    """Compare two live (non-backfill), latest_per_card()-deduplicated cohorts with a two-proportion z-test,
    statistical power check (detecting 15 pp shift at 80% power), and secondary guardrails (blockRate, medianTokens)."""
    if metric not in COMPARE_METRICS:
        raise ValueError(f"--metric must be one of: {', '.join(COMPARE_METRICS)}")
    # Deduplicate live cards globally first so one card never appears in both cohorts (independence assumption).
    deduped_live = latest_per_card([r for r in rows if not r.get("backfill")])
    cand_rows = filter_cohort(deduped_live, cand_spec, deduplicated=True)
    cand_ids = {r["card"] for r in cand_rows}
    base_raw = filter_cohort(deduped_live, base_spec, deduplicated=True)
    base_rows = [r for r in base_raw if r["card"] not in cand_ids]
    overlap_excluded = len(base_raw) - len(base_rows)
    base_agg, cand_agg = _agg(base_rows), _agg(cand_rows)
    k1, n1 = _cohort_metric_counts(base_rows, metric)
    k2, n2 = _cohort_metric_counts(cand_rows, metric)
    stat = two_proportion_ztest(k1, n1, k2, n2)
    p0 = stat["p1"] if stat["p1"] is not None else 0.5
    pwr = two_proportion_power(p0, n1, n2, delta=delta_min)
    underpowered = (n1 == 0 or n2 == 0 or pwr < target_power)
    min_n = min_n_for_power(p0, delta=delta_min, target_power=target_power)

    guardrail_warnings = []
    if base_agg["blockRate"] is not None and cand_agg["blockRate"] is not None:
        if cand_agg["blockRate"] - base_agg["blockRate"] > 0.10:
            guardrail_warnings.append(
                f"blockRate rose {base_agg['blockRate']*100:.1f}% -> {cand_agg['blockRate']*100:.1f}% (> +10 pp)")
    if base_agg["medianTokens"] and cand_agg["medianTokens"]:
        ratio = cand_agg["medianTokens"] / base_agg["medianTokens"]
        if ratio > 1.5:
            guardrail_warnings.append(
                f"medianTokens rose {ratio:.2f}x ({base_agg['medianTokens']:,} -> {cand_agg['medianTokens']:,}, > 1.5x)")
    guardrails_ok = len(guardrail_warnings) == 0

    z_raw = stat["zRaw"]
    if z_raw is not None and z_raw <= -Z_CRIT_05:
        verdict = "Regression"
    elif z_raw is not None and z_raw >= Z_CRIT_05:
        verdict = "Verified Gain" if guardrails_ok else "Blocked by Guardrails"
    elif underpowered:
        verdict = "Underpowered"
    else:
        verdict = "Within Noise"

    return {
        "metric": metric,
        "verdict": verdict,
        "underpowered": underpowered,
        "power": pwr,
        "targetShift": delta_min,
        "targetPower": target_power,
        "minNPerCohort": min_n,
        "overlapExcluded": overlap_excluded,
        "base": {"spec": base_spec, "cards": len(base_rows), "successes": k1, "trials": n1,
                 "rate": stat["p1"], "blockRate": base_agg["blockRate"],
                 "medianTokens": base_agg["medianTokens"], "ciNa": base_agg["ciNa"]},
        "cand": {"spec": cand_spec, "cards": len(cand_rows), "successes": k2, "trials": n2,
                 "rate": stat["p2"], "blockRate": cand_agg["blockRate"],
                 "medianTokens": cand_agg["medianTokens"], "ciNa": cand_agg["ciNa"]},
        "delta": stat["delta"], "se": stat["se"], "z": stat["z"], "pValue": stat["pValue"],
        "guardrails": {"ok": guardrails_ok, "warnings": guardrail_warnings},
    }


def render_compare_text(cmp: dict) -> str:
    b, c = cmp["base"], cmp["cand"]
    br = f"{b['rate']*100:.1f}%" if b["rate"] is not None else "-"
    cr = f"{c['rate']*100:.1f}%" if c["rate"] is not None else "-"
    dl = f"{cmp['delta']*100:+.1f} pp" if cmp["delta"] is not None else "-"
    zs = f"{cmp['z']:+.2f}" if cmp["z"] is not None else "-"
    ps = f"{cmp['pValue']:.4f}" if cmp["pValue"] is not None else "-"
    lines = [
        f"Winner's-Curse Comparison ({cmp['metric']}): {cmp['verdict']}"
        + (" [underpowered]" if cmp["underpowered"] else ""),
        f"  Baseline  [{b['spec']}]: {b['successes']}/{b['trials']} ({br}), cards={b['cards']}, "
        f"blockRate={_fmt(b['blockRate'], True)}, medTokens={_fmt(b['medianTokens'])}, ciNa={b['ciNa']}",
        f"  Candidate [{c['spec']}]: {c['successes']}/{c['trials']} ({cr}), cards={c['cards']}, "
        f"blockRate={_fmt(c['blockRate'], True)}, medTokens={_fmt(c['medianTokens'])}, ciNa={c['ciNa']}",
        f"  Delta: {dl} | z={zs} | two-sided p={ps} | power(15pp)={cmp['power']*100:.1f}% "
        f"(need ~{cmp['minNPerCohort']}/cohort for 80%)",
    ]
    if cmp.get("overlapExcluded"):
        lines.append(f"  Overlap note: {cmp['overlapExcluded']} card(s) matched both selectors and were excluded from baseline.")
    if cmp["guardrails"]["warnings"]:
        lines.append("  Guardrail warnings: " + "; ".join(cmp["guardrails"]["warnings"]))
    else:
        lines.append("  Guardrails: intact (blockRate delta <= +10 pp, medianTokens <= 1.5x)")
    return "\n".join(lines)


USAGE = ("usage: mc outcomes [--days N] [--by FIELD[,FIELD]] [--no-backfill] [--json] [--file PATH]\n"
         f"       FIELD: {', '.join(SHAPE_FIELDS)} (default flow,stack); --days: all time when omitted\n"
         "       mc outcomes --compare <BASE> <CAND> [--metric doneRate|ciFirstPassRate] [--json] [--file PATH]\n"
         "       mc outcomes --assign-review <CARD> [--worker-model PROVIDER/MODEL] [--json]\n"
         "       mc outcomes --backfill [--days N] [--dry-run]   (one-time import of past receipts, default 30 days)")


def cli(argv: list[str], *, receipts_dir: str | None = None, items: dict | None = None, flow_of=None) -> int:
    days = None
    as_json = do_backfill = dry = False
    keep_backfill = True
    by = ("flow", "stack")
    path = None
    compare_args = None
    metric = "doneRate"
    metric_given = False
    assign_card = None
    worker_model = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--compare" and i + 2 < len(argv):
            compare_args = (argv[i + 1], argv[i + 2])
            i += 3
            continue
        if a in ("--days", "--file", "--by", "--metric", "--assign-review", "--worker-model") and i + 1 < len(argv):
            v = argv[i + 1]
            if a == "--file":
                path = v
            elif a == "--metric":
                if v not in COMPARE_METRICS:
                    print(f"--metric must be one of: {', '.join(COMPARE_METRICS)}", file=sys.stderr)
                    return 2
                metric = v
                metric_given = True
            elif a == "--assign-review":
                s = v.strip()
                if not s or s.startswith("-"):
                    print("--assign-review requires a card id", file=sys.stderr)
                    return 2
                assign_card = s
            elif a == "--worker-model":
                s = v.strip()
                if not s or s.startswith("-") or not MODEL_RE.fullmatch(s):
                    print("--worker-model requires a valid provider/model id", file=sys.stderr)
                    return 2
                worker_model = s
            elif a == "--by":
                by = tuple(x.strip() for x in v.split(",") if x.strip())
                if not by or any(f not in SHAPE_FIELDS for f in by):
                    print(USAGE, file=sys.stderr)
                    return 2
            else:
                try:
                    days = float(v)
                except ValueError:
                    days = -1
                if days <= 0:
                    print("--days takes a number above 0", file=sys.stderr)
                    return 2
            i += 2
            continue
        if a == "--json":
            as_json = True
        elif a == "--backfill":
            do_backfill = True
        elif a == "--dry-run":
            dry = True
        elif a == "--no-backfill":
            keep_backfill = False
        else:
            print(USAGE, file=sys.stderr)
            return 2
        i += 1
    modes = sum(bool(x) for x in (assign_card is not None, compare_args is not None, do_backfill))
    if modes > 1:
        print("mc outcomes: --assign-review, --compare, and --backfill are mutually exclusive", file=sys.stderr)
        return 2
    if metric_given and compare_args is None:
        print("mc outcomes: --metric requires --compare", file=sys.stderr)
        return 2
    if worker_model is not None and assign_card is None:
        print("mc outcomes: --worker-model requires --assign-review", file=sys.stderr)
        return 2
    if compare_args is not None and days is not None:
        print("mc outcomes: --days cannot be combined with --compare (specify dates in cohort ranges)", file=sys.stderr)
        return 2
    if assign_card is not None:
        res = review_assignment_for_job(assign_card, worker_model=worker_model)
        if as_json:
            print(json.dumps(res, indent=1))
        else:
            eff = res.get("effectiveReviewerModel") or res.get("suggestedReviewerModel") or "-"
            fb = f" [quota-fallback: {res['fallbackReason']}]" if res.get("quotaFallback") else ""
            print(f"{res['card']}: arm={res['arm']} crossModel={res['crossModel']} "
                  f"suggested={eff}{fb} ({res['reason']})")
        return 0
    if compare_args is not None:
        if _switch_off(os.environ, "MC_OUTCOME_COMPARE"):
            print("mc outcomes --compare is disabled (MC_OUTCOME_COMPARE=0)", file=sys.stderr)
            return 2
        try:
            cmp = compare_cohorts(load(path), compare_args[0], compare_args[1], metric=metric)
        except ValueError as e:
            print(f"mc outcomes --compare: {e}", file=sys.stderr)
            return 2
        print(json.dumps(cmp, indent=1) if as_json else render_compare_text(cmp))
        return 0
    if do_backfill:
        if receipts_dir is None:
            print("--backfill runs through mc (mc outcomes --backfill)", file=sys.stderr)
            return 2
        made = backfill(receipts_dir=receipts_dir, items=items or {},
                        sessions_roots=_roots(os.environ.get("PI_SESSION_FILE") or None),
                        days=30 if days is None else days,
                        path=path, dry=dry, flow_of=flow_of)
        withu = sum(1 for r in made if r["usageSource"] == "session")
        print(f"backfill: {len(made)} outcome line(s) {'would be ' if dry else ''}written ({withu} with token data)")
        return 0
    rep = report(load(path, days), by=by, backfill=keep_backfill)
    print(json.dumps(rep, indent=1) if as_json else render_text(rep, days))
    return 0


if __name__ == "__main__":
    sys.exit(cli(sys.argv[1:]))
