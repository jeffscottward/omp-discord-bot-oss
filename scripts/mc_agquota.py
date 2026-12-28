#!/usr/bin/env python3
"""Antigravity quota groups (card usage-antigravity-quota-groups).

Owner 2026-11-22 (https://discord.com/channels/1450000000016777216/1450000000037748736/1450000001065353216):
Antigravity meters its models in groups. Each group has its own weekly and 5-hour limit:
"Gemini Models" (Gemini 4 Neon/Carbon/Argon/Hydrogen, Orchestrator, Gemini 3.8 Flash) and
"Claude and GPT models" (Claude Opus/Sonnet 5.5, GPT-OSS 120B). An empty Gemini group does not stop the
Claude group. This module reads the groups from the antigravity CLI (`agy -p /usage --output-format json`,
no model turn, about 3 s) and keeps one lane pause per group in neon-lane.json.

neon-lane.json format:
  {"groups": {"<group>": {"pausedUntilMs", "why", "atMs"}}, "okMs": <last good probe>}
<group> is "gemini", "3p" (Claude and GPT) or "all" (unknown model: blocks every group). A legacy
top-level "pausedUntilMs" (files written before this change) counts as "all".
"""

from __future__ import annotations

import datetime
import json
import os
import re
import shutil
import tempfile
import time
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)

_SCRIPTS_DIR = os.path.dirname(os.path.realpath(__file__))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)
try:
    from mc_model_priority import (
        ANTHROPIC_FALLBACK_MODEL as _CFG_ANTHROPIC_FALLBACK_MODEL,
        UNIFIED_MODEL_PRIORITY as _CFG_UNIFIED_MODEL_PRIORITY,
    )
except ImportError:
    _CFG_ANTHROPIC_FALLBACK_MODEL = "anthropic/claude-opus-5-5"
    _CFG_UNIFIED_MODEL_PRIORITY = (
        "anthropic/claude-opus-5-6",
        _CFG_ANTHROPIC_FALLBACK_MODEL,
    )

ALL = "all"
GEMINI = "gemini"
THIRD_PARTY = "3p"  # the CLI's bucket ids: "3p-weekly", "3p-5h" for the Claude and GPT group
ANTHROPIC = "anthropic"  # Anthropic direct subscription via live OMP usage
EMPTY = 0.005  # remaining fraction at or under this counts as used up (the CLI shows it as 0%)
ANTHROPIC_FALLBACK_MODEL = _CFG_ANTHROPIC_FALLBACK_MODEL
AG_DISABLED_RE = re.compile(
    r"disabled in this account|temporarily disabled|violation of terms of service",
    re.I,
)
UNIFIED_MODEL_PRIORITY = _CFG_UNIFIED_MODEL_PRIORITY


def model_group(model: str | None) -> str:
    """Quota group of a model id ('antigravity-cli/claude-opus-5-5' -> '3p', 'anthropic/claude-opus-5-5' -> 'anthropic')."""
    raw = str(model or "").lower()
    if raw.startswith("anthropic/"):
        return ANTHROPIC
    m = raw.rsplit("/", 1)[-1]
    if m.startswith(("claude", "gpt")):
        return THIRD_PARTY
    if m.startswith(("gemini", "orchestrator")):
        return GEMINI
    return ALL


def is_antigravity(model: str | None) -> bool:
    raw = str(model or "").strip().lower()
    return raw in ("antigravity-cli", "google-antigravity") or raw.startswith(("antigravity-cli/", "google-antigravity/"))


def is_ag_disabled_error(text: str | None, model: str | None = None) -> bool:
    """True when `text` is an Antigravity disabled-account / Terms-of-Service error AND `model`
    is an Antigravity model/provider (fail-closed: missing or non-Antigravity model returns False)."""
    if not text or not str(text).strip():
        return False
    if not is_antigravity(model):
        return False
    return bool(AG_DISABLED_RE.search(str(text)))


def _group_key(g: dict) -> str:
    for b in g.get("buckets") or []:
        bid = str(b.get("id") or "")
        if "-" in bid:
            return bid.rsplit("-", 1)[0].lower()
    name = str(g.get("name") or "").lower()
    return GEMINI if "gemini" in name else THIRD_PARTY if ("claude" in name or "gpt" in name) else name or ALL


def _iso_ms(s) -> int:
    try:
        return int(datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp() * 1000)
    except (TypeError, ValueError):
        return 0


def parse(doc: dict) -> list[dict]:
    """The CLI's JSON -> [{key, name, buckets: [{id, window, remaining, resetMs, disabled}]}]."""
    groups = (((doc or {}).get("command") or {}).get("data") or {}).get("groups") or []
    out = []
    for g in groups:
        if not isinstance(g, dict):
            continue
        buckets = []
        for b in g.get("buckets") or []:
            try:
                rem = max(0.0, min(1.0, float(b.get("remaining_fraction"))))
            except (TypeError, ValueError):
                continue
            buckets.append({"id": str(b.get("id") or ""), "window": str(b.get("window") or ""), "remaining": rem,
                            "resetMs": _iso_ms(b.get("reset_time")), "disabled": bool(b.get("disabled"))})
        out.append({"key": _group_key(g), "name": str(g.get("name") or ""), "buckets": buckets})
    return out


def agy_bin() -> str | None:
    env = os.environ.get("MC_AGY_BIN")
    if env:
        return env
    shim = os.path.expanduser("~/.local/share/mise/shims/agy")
    return shutil.which("agy") or (shim if os.path.exists(shim) else None)


def fetch(timeout: int = 20) -> list[dict] | None:
    """Groups from the antigravity CLI, or None when the CLI is missing or fails. Never raises."""
    b = agy_bin()
    if not b:
        return None
    try:
        r = subprocess.run([b, "-p", "/usage", "--output-format", "json"], capture_output=True, text=True,
                           timeout=timeout, cwd="/tmp")
        # empty stdout still parses as JSON; treat it as no data (aguard: pool fallback below)
        if r.returncode != 0 or not r.stdout.strip():
            return None
        groups = parse(json.loads(r.stdout))
        # Card agy-fleet-fallback (owner 2026-11-25): `agy` answers an unauthenticated host with a SUCCESS
        # status and an empty response, which parses to no groups. That is a failed read, not "no Antigravity
        # quota": return None so the pool read (with the stored account tokens) decides instead.
        return groups or None
    except Exception:
        return None


# --- OMP account pool (card antigravity-account2-pool, 2026-11-23) --------------------------------
# The plain `agy` CLI reads one account (its keyring entry). OMP keeps every Antigravity account of a
# provider pool in ~/.omp/agent/agent.db. A probe that reads only the keyring account reports "quota 0"
# while another pooled account still has quota, so the harness pauses lanes that work. Read the whole
# pool and judge a lane by the best account in it.
AG_DB = os.environ.get("MC_AGQUOTA_DB") or os.path.expanduser("~/.omp/agent/agent.db")


def pool_accounts(db: str | None = None) -> list[dict]:
    """Every stored Antigravity account: [{email, access, refresh, expires}]. Missing DB -> []. Never raises."""
    path = db or AG_DB
    try:
        import sqlite3
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            rows = list(con.execute("select data from auth_credentials where provider='antigravity-cli'"))
        finally:
            con.close()
    except Exception:
        return []
    out = []
    for (data,) in rows:
        try:
            d = json.loads(data)
            if d.get("access") and d.get("refresh"):
                out.append({"email": d.get("email") or "", "access": d["access"], "refresh": d["refresh"],
                            "expires": int(d.get("expires") or 0)})
        except Exception:
            continue
    return out


def live_access(acct: dict, timeout: int = 15) -> str | None:
    """A usable access token for the account: the stored one while valid, else one refreshed over OAuth."""
    if int(acct.get("expires") or 0) > (time.time() + 120) * 1000:
        return acct["access"]
    import urllib.parse
    import urllib.request
    body = urllib.parse.urlencode({"client_id": AG_CLIENT_ID, "client_secret": AG_CLIENT_SECRET,
                                   "grant_type": "refresh_token", "refresh_token": acct["refresh"]}).encode()
    try:
        r = urllib.request.urlopen(urllib.request.Request(
            "https://oauth2.googleapis.com/token", data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"}), timeout=timeout)
        return (json.loads(r.read()) or {}).get("access_token")
    except Exception:
        return None


AG_QUOTA_URL = os.environ.get("MC_AGQUOTA_URL") or \
    "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"
AG_PROJECT = os.environ.get("MC_AGQUOTA_PROJECT") or "default-cli-project"
AG_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
AG_CLIENT_SECRET = os.environ.get("AG_CLIENT_SECRET", "")  # the CLI's own installed-app secret, not a user secret
AG_UA = "antigravity/1.5.14 linux/x64"


def account_groups(acct: dict, timeout: int = 20) -> list[dict] | None:
    """The account's own quota groups, same shape as parse() but read from the usage endpoint the CLI uses.
    Returns [{key, name, buckets:[{id, window, remaining, resetMs, disabled}]}] or None. Never raises."""
    import urllib.request
    tok = live_access(acct, timeout)
    if not tok:
        return None
    try:
        req = urllib.request.Request(AG_QUOTA_URL, data=json.dumps({"project": AG_PROJECT}).encode(),
                                     headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json",
                                              "User-Agent": AG_UA})
        doc = json.loads(urllib.request.urlopen(req, timeout=timeout).read())
    except Exception:
        return None
    out = []
    for g in doc.get("groups") or []:
        buckets = []
        for b in g.get("buckets") or []:
            try:
                rem = max(0.0, min(1.0, float(b.get("remainingFraction"))))
            except (TypeError, ValueError):
                continue
            buckets.append({"id": str(b.get("bucketId") or ""), "window": str(b.get("window") or ""),
                            "remaining": rem, "resetMs": _iso_ms(b.get("resetTime")),
                            "disabled": bool(b.get("disabled"))})
        out.append({"key": _group_key({"buckets": buckets, "name": g.get("name") or g.get("displayName")}),
                    "name": str(g.get("name") or g.get("displayName") or ""), "buckets": buckets})
    return out or None


def pool_groups(dbs: list[str] | None = None, timeout: int = 20) -> tuple[list[dict] | None, str]:
    """Per-group quota across EVERY Antigravity account of the named OMP stores.

    A group counts as usable when AT LEAST ONE account has every in-force bucket of that group above zero.
    History: on 2026-11-23 the rule was "one dry bucket counts as dry", because `auth.accountPolicies` in
    ~/.omp/agent/config.yml pinned every request to one account, so a dry account failed every call. Card
    agy-fleet-fallback (2026-11-25) removed that pin; OMP now routes around a drained account (verified live: 5 of 5
    antigravity-cli/gemini-4-neon calls passed with rcknroll 3p at 0 and jsward at 0.99). So the best account decides.

    Per group the result carries the chosen account's in-force buckets (`<group>:<bucketId>`). The chosen account is
    the one whose emptiest bucket is fullest; when every account is dry, it is the one whose last reset comes first,
    so `exhausted()` names the exact bucket and the earliest real reset of the pool.
    Returns (groups in parse() shape, list of accounts read) or (None, why)."""
    accts, seen = [], set()
    for db in dbs or [AG_DB]:
        for a in pool_accounts(db):
            k = a.get("refresh") or a.get("email") or ""
            if k in seen:
                continue
            seen.add(k)
            accts.append(a)
    if not accts:
        return None, "no pooled account"
    names: dict[str, str] = {}
    # group key -> email -> {bucketId: (remaining, resetMs)}
    per: dict[str, dict[str, dict[str, tuple[float, int]]]] = {}
    read: list[str] = []
    errs = []
    for i, a in enumerate(accts):
        gs = account_groups(a, timeout)
        email = a.get("email") or ""
        if gs is None:
            errs.append(f"{email or '?'}: no quota read")
            continue
        read.append(email)
        who = f"{email}#{i}"
        for g in gs:
            names[g["key"]] = g["name"]
            for b in g["buckets"]:
                if b.get("disabled"):
                    continue
                per.setdefault(g["key"], {}).setdefault(who, {})[b["id"] or "default"] = (
                    b["remaining"], int(b.get("resetMs") or 0))
    if not per:
        return None, "; ".join(errs[:3]) or "no quota read"
    groups = []
    for gkey, accs in sorted(per.items()):
        def rank(item):
            bs = item[1].values()
            low = min(r for r, _ in bs)
            dry_until = max((t for r, t in bs if r <= EMPTY), default=0)  # same threshold as exhausted()
            return (low > EMPTY, low, -dry_until)
        _who, bs = max(sorted(accs.items()), key=rank)
        out = [{"id": f"{gkey}-{bid}", "bucketId": bid, "window": "pool", "remaining": r, "resetMs": t,
                "disabled": False} for bid, (r, t) in sorted(bs.items())]
        groups.append({"key": gkey, "name": names.get(gkey, gkey), "buckets": out})
    return groups, ", ".join(sorted(set(read)))


# --- Rig Discord-bot parity: per-account `agy -p /usage --output-format json` (card boat-usage-data-parity) ---
# Exact same mechanism as src/usage.ts:fetchAntigravityAccounts(): iterate ~/.omp/antigravity-cli/gemini/<64-hex>/
# dirs that have antigravity-cli/antigravity-oauth-token, symlink each into <tmp>/.gemini, and run
# `agy -p /usage --output-format json` with HOME=<tmp> and DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent.
# Unlike the direct retrieveUserQuotaSummary endpoint (which omits Gemini Models), this returns BOTH
# "Gemini Models" and "Claude and GPT models" for every configured Antigravity account.
AG_GEMINI_DIR = os.environ.get("MC_AGQUOTA_GEMINI_DIR") or os.path.expanduser("~/.omp/antigravity-cli/gemini")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


def ag_account_dirs(gemini_dir: str | None = None) -> list[str]:
    """Sorted list of configured OMP Antigravity account directories with an oauth token file. Never raises."""
    root = gemini_dir or os.environ.get("MC_AGQUOTA_GEMINI_DIR") or AG_GEMINI_DIR
    try:
        entries = sorted(os.listdir(root))
    except OSError:
        return []
    out = []
    for d in entries:
        if _HEX64_RE.match(d) and os.path.isfile(os.path.join(root, d, "antigravity-cli", "antigravity-oauth-token")):
            out.append(os.path.join(root, d))
    return out


def fetch_cli_account(account_dir: str, timeout: int = 20, agy: str | None = None,
                      run=subprocess.run) -> list[dict] | None:
    """Run `agy -p /usage --output-format json` for one OMP Antigravity account dir, matching src/usage.ts."""
    b = agy or agy_bin()
    if not b:
        return None
    tmp = tempfile.mkdtemp(prefix="omp-agy-usage-")
    try:
        os.symlink(account_dir, os.path.join(tmp, ".gemini"))
        env = dict(os.environ, HOME=tmp, DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent")
        r = run([b, "-p", "/usage", "--output-format", "json"], capture_output=True, text=True,
                timeout=timeout, cwd="/tmp", env=env)
        if r.returncode != 0:
            return None
        gs = parse(json.loads(r.stdout or "{}"))
        return gs or None
    except Exception:
        return None
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def fetch_cli_pool(gemini_dir: str | None = None, timeout: int = 20, agy: str | None = None,
                   run=subprocess.run) -> tuple[list[dict] | None, str]:
    """Per-group quota across every OMP Antigravity account using the exact same per-account `agy /usage`
    mechanism as omp-discord-bot src/usage.ts. Aggregates per group by best account (same ranking as pool_groups)."""
    dirs = ag_account_dirs(gemini_dir)
    if not dirs:
        return None, "no antigravity-cli account dirs"
    b = agy or agy_bin()
    if not b:
        return None, "agy binary not found"
    with ThreadPoolExecutor(max_workers=min(len(dirs), 8)) as ex:
        results = list(ex.map(lambda d: fetch_cli_account(d, timeout=timeout, agy=b, run=run), dirs))
    names: dict[str, str] = {}
    per: dict[str, dict[str, dict[str, tuple[float, int]]]] = {}
    read_count = 0
    for idx, gs in enumerate(results):
        if not gs:
            continue
        read_count += 1
        who = f"acct#{idx}"
        for g in gs:
            names[g["key"]] = g["name"]
            for bkt in g["buckets"]:
                if bkt.get("disabled"):
                    continue
                per.setdefault(g["key"], {}).setdefault(who, {})[bkt["id"] or "default"] = (
                    bkt["remaining"], int(bkt.get("resetMs") or 0))
    if not per:
        return None, "no quota read from agy CLI accounts"
    groups = []
    for gkey, accs in sorted(per.items()):
        def rank(item):
            bs = item[1].values()
            low = min(r for r, _ in bs)
            dry_until = max((t for r, t in bs if r <= EMPTY), default=0)
            return (low > EMPTY, low, -dry_until)
        _who, bs = max(sorted(accs.items()), key=rank)
        out = [{"id": bid if bid.startswith(f"{gkey}-") else f"{gkey}-{bid}", "bucketId": bid, "window": "pool",
                "remaining": r, "resetMs": t, "disabled": False} for bid, (r, t) in sorted(bs.items())]
        groups.append({"key": gkey, "name": names.get(gkey, gkey), "buckets": out})
    return groups, f"{read_count}/{len(dirs)} agy accounts"


def fetch_pool(groups: list[str] | None = None, **kw) -> list[dict] | None:
    """Quota for the model groups a lane needs, read across every account of the OMP pool (card
    antigravity-account2-pool, 2026-11-23; parity with src/usage.ts in card boat-usage-data-parity, 2026-12-01).
    Prefers per-account `agy -p /usage --output-format json` (returns both Gemini Models and 3p across all accounts),
    falling back to pool_groups() and single-account fetch() when needed. Never raises."""
    want = list(groups or [GEMINI, THIRD_PARTY])
    if not kw.get("dbs"):
        gs, _who = fetch_cli_pool(timeout=kw.get("timeout", 20))
        if gs:
            return [g for g in gs if g["key"] in want] or gs
    gs, _who = pool_groups(**kw)
    if gs:
        return [g for g in gs if g["key"] in want] or gs
    return fetch()


def exhausted(groups: list[dict] | None, group: str, now_ms: int):
    """(until_ms, why) when a bucket in force of `group` is used up, else None. The latest reset among the empty
    buckets wins: the group is usable only when every empty bucket is back. `why` names each empty bucket, so a pool
    pause says which limit ran out (`3p-5h`) instead of a generic "pool"."""
    for g in groups or []:
        if g["key"] != group:
            continue
        empty = [b for b in g["buckets"] if not b["disabled"] and b["remaining"] <= EMPTY]
        if not empty:
            return None
        until = max((b["resetMs"] for b in empty), default=0)
        names = "/".join(str(b.get("bucketId") or b.get("window") or b["id"]) for b in empty)
        return (until if until > now_ms else now_ms + 60 * 60_000), f"Antigravity {g['name']} {names} quota used up (agy /usage)"
    return None


def pause_until(state: dict | None, group: str) -> int:
    """When the lane for `group` opens again: the latest of its own pause, an 'all' pause and a legacy pause."""
    st = state or {}
    gs = st.get("groups") or {}
    vals = [int(st.get("pausedUntilMs") or 0), int((gs.get(ALL) or {}).get("pausedUntilMs") or 0)]
    if group != ALL:
        vals.append(int((gs.get(group) or {}).get("pausedUntilMs") or 0))
    else:
        vals += [int((v or {}).get("pausedUntilMs") or 0) for v in gs.values()]
    return max(vals)


def pause_why(state: dict | None, group: str) -> str:
    st = state or {}
    gs = st.get("groups") or {}
    best, why = -1, ""
    cands = [(st.get("pausedUntilMs"), st.get("why")), *(((gs.get(k) or {}).get("pausedUntilMs"), (gs.get(k) or {}).get("why"))
                                                        for k in ({ALL, group} if group != ALL else set(gs)))]
    for until, w in cands:
        if int(until or 0) > best:
            best, why = int(until or 0), str(w or "")
    return why


def with_pause(state: dict | None, group: str, until_ms: int, why: str, now_ms: int) -> dict:
    """A new state with `group` paused until `until_ms` (never shortened). The legacy top-level pause moves to 'all'."""
    st = dict(state or {})
    gs = {k: dict(v) for k, v in (st.get("groups") or {}).items() if isinstance(v, dict)}
    if int(st.get("pausedUntilMs") or 0):
        old = gs.get(ALL) or {}
        if int(st["pausedUntilMs"]) > int(old.get("pausedUntilMs") or 0):
            gs[ALL] = {"pausedUntilMs": int(st["pausedUntilMs"]), "why": st.get("why", ""), "atMs": st.get("atMs", now_ms)}
    for k in ("pausedUntilMs", "why", "atMs"):
        st.pop(k, None)
    cur = int((gs.get(group) or {}).get("pausedUntilMs") or 0)
    if until_ms > cur:
        gs[group] = {"pausedUntilMs": int(until_ms), "why": str(why)[:200], "atMs": now_ms}
    st["groups"] = gs
    return st


def without_pause(state: dict | None, group: str) -> dict:
    """A new state with the pause of `group` (and an 'all'/legacy pause) removed. Card agy-fleet-fallback: used when
    the account pool shows quota again before the reset time of the account that ran dry."""
    st = dict(state or {})
    for k in ("pausedUntilMs", "why", "atMs"):
        st.pop(k, None)
    gs = {k: dict(v) for k, v in (st.get("groups") or {}).items() if isinstance(v, dict) and k not in (group, ALL)}
    st["groups"] = gs
    return st


def with_ok(state: dict | None, now_ms: int, group: str | None = None) -> dict:
    """A new state with a passed probe recorded; pauses of other groups stay (the old writer dropped them).
    With `group`, the pass is also kept per group (okGroups), so a passed Gemini probe never vouches for the Claude
    group (card lane-auto-group-switch)."""
    st = dict(state or {})
    st["okMs"] = now_ms
    if group:
        st["okGroups"] = dict(st.get("okGroups") or {}, **{group: now_ms})
    return st


def ok_ms(state: dict | None, group: str) -> int:
    """Time of the last passed probe for `group`. A file without okGroups (written before per-group passes) uses its
    top-level okMs."""
    st = state or {}
    if isinstance(st.get("okGroups"), dict):
        return int(st["okGroups"].get(group) or 0)
    return int(st.get("okMs") or 0)


def recheck_ms(state: dict | None, group: str) -> int:
    """Time of the last pool recheck of a paused `group` (recheckGroups; a legacy top-level recheckMs also counts)."""
    st = state or {}
    return max(int((st.get("recheckGroups") or {}).get(group) or 0), int(st.get("recheckMs") or 0))


def with_recheck(state: dict | None, group: str, now_ms: int) -> dict:
    st = dict(state or {})
    st.pop("recheckMs", None)  # per group from now on: one paused group's recheck never holds back the other's
    st["recheckGroups"] = dict(st.get("recheckGroups") or {}, **{group: now_ms})
    return st


# --- Lane model list (card lane-auto-group-switch, owner 2026-11-26) -----------------------------------------------
# Owner 2026-11-26 (https://discord.com/channels/1450000000016777216/1450000000037748736/1450000001124073472): "No Boat
# lane should ever be paused unless all accounts have been drained." The Antigravity lane has one model per quota group
# in preference order (autogrind.json `neonModels`, e.g. [Claude Opus via Antigravity, Gemini 4 Neon]). Each start uses
# the first model whose group is not paused; the lane closes only when every group is paused.
def lane_models(conf: dict | None) -> list[str]:
    """The lane's models in preference order: `neonModels` when set, else the single `neonModel`. [] = no lane."""
    c = conf or {}
    raw = c.get("neonModels")
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, list) or not any(isinstance(m, str) and m.strip() for m in raw):
        raw = [c.get("neonModel")]
    out: list[str] = []
    for m in raw:
        if isinstance(m, str) and m.strip() and m.strip() not in out:
            out.append(m.strip())
    return out


def lane_until(models: list[str], state: dict | None) -> int:
    """When the lane opens again: the earliest time at which one of its models' groups is not paused (0 = open)."""
    return min((pause_until(state, model_group(m)) for m in models), default=0)


def active_model(models: list[str], state: dict | None, now_ms: int) -> str | None:
    """The first model whose quota group is not paused at `now_ms`; when every group is paused, the model whose group
    opens first (the lane is closed then, so no job starts on it). None = no models."""
    if not models:
        return None
    for m in models:
        if now_ms >= pause_until(state, model_group(m)):
            return m
    return min(models, key=lambda m: pause_until(state, model_group(m)))


def start_model(model: str | None, models: list[str], state: dict | None, now_ms: int) -> str | None:
    """The model a lane job really starts on: a lane model whose group is paused moves to the active lane model; any
    other model (also a lane model whose group has quota, e.g. an explicit choice) stays."""
    if not model or model not in models:
        return model
    if now_ms < pause_until(state, model_group(model)):
        return active_model(models, state, now_ms) or model
    return model


def fetch_anthropic_usage(omp_bin: str | None = None, timeout: int = 30,
                          run=subprocess.run) -> dict | None:
    """Read live Anthropic usage via `omp usage -p anthropic --json --redact` (exact same command as
    omp-discord-bot src/usage.ts). Returns parsed JSON dict or None. Never raises."""
    b = omp_bin or os.environ.get("MC_OMP_BIN") or shutil.which("omp") or "omp"
    try:
        r = run([b, "usage", "-p", "anthropic", "--json", "--redact"], capture_output=True, text=True,
                timeout=timeout, cwd="/tmp")
        if r.returncode != 0 or not (r.stdout or "").strip():
            return None
        doc = json.loads(r.stdout)
        return doc if isinstance(doc, dict) else None
    except Exception:
        return None


def fetch_live_usage(omp_bin: str | None = None, agy: str | None = None,
                     gemini_dir: str | None = None, timeout: int = 20,
                     run=subprocess.run) -> dict:
    """Unified live provider usage matching omp-discord-bot src/usage.ts:
    - antigravity: per-account `agy -p /usage --output-format json` via fetch_cli_pool() (fallback: fetch_pool())
    - anthropic: `omp usage -p anthropic --json --redact` via fetch_anthropic_usage()
    Never raises."""
    ag_groups, ag_source = fetch_cli_pool(gemini_dir=gemini_dir, timeout=timeout, agy=agy, run=run)
    if not ag_groups:
        ag_groups, _who = pool_groups(timeout=timeout)
        if ag_groups:
            ag_source = "pool_groups"
        else:
            ag_groups = fetch(timeout=timeout)
            if ag_groups:
                ag_source = "cli_single"
    anthropic = fetch_anthropic_usage(omp_bin=omp_bin, timeout=max(timeout, 30), run=run)
    return {
        "antigravity": ag_groups or [],
        "antigravitySource": ag_source,
        "anthropic": anthropic,
    }


if __name__ == "__main__":
    import sys
    gs = fetch_pool()
    if gs is None:
        print("antigravity CLI usage not available", file=sys.stderr)
        sys.exit(1)
    for g in gs:
        for b in g["buckets"]:
            print(f"{g['key']}\t{g['name']}\t{b['window']}\t{round(b['remaining'] * 100)}% left"
                  f"{' (not in force)' if b['disabled'] else ''}\t{b['resetMs']}")
