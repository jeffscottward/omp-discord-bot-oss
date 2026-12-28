#!/usr/bin/python3
"""Chief dashboard: write running.json (agent jobs + background services). Read-only.

Sources (nothing is started, stopped or changed):
- `herdr pane list` / `herdr tab list`: OMP panes, their label, cwd and agent_status.
- OMP session files: only the title line and the task-file paths named in the first
  user message (the prompt text itself is not copied).
- `systemctl --user show/list-timers` on this machine (host label MC_HOST_LABEL).
- `systemctl [--user] show` for the units that cards name in `job`, also when no group lists them (tagged_units).
- Optional peer host (MC_PEER_HOST, MC_PEER_SSH): `ssh <peer> systemctl show/list-timers` (system units), cached 2 min.
Settings: ~/.config/omp-discord/kit.env (see kit/kit.env.example).
Run by mc-running.timer every 30 s. No secrets, no account data, no log lines.
"""
import importlib.util, json, os, re, shutil, socket, subprocess, time
from datetime import datetime, timezone

for _k in [k for k in os.environ if k.startswith("FM_")]:  # old-name-ok: jobs from before the rename
    os.environ["MC_" + _k[3:]] = os.environ.pop(_k)


def until_active(it, now=None):
    """A time gate (until field) holds only while its date is in the future (card fm-until-gate-expiry). Same rule as
    JS Date.parse in src/blockers.ts cleared() and kit/bin/mc why: date-only = midnight UTC, no zone = local time;
    an unreadable value counts as still holding (never clear by guess). Copies in mc-autoclear, mc-tabwatch,
    build-running.py and mc-needs-invariant must stay in sync."""
    u = str(it.get("until") or "").strip()
    if not u:
        return False
    from datetime import datetime as _dt, timezone as _tz
    try:
        t = _dt.fromisoformat(u.replace("Z", "+00:00"))
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", u):
            t = t.replace(tzinfo=_tz.utc)
    except ValueError:
        return True
    return t.timestamp() > (time.time() if now is None else now)


def _kit_env():
    """Read the kit settings file (KEY=VALUE lines; the shell kit scripts read the same file).
    File: $OMP_KIT_ENV, else ~/.config/omp-discord/kit.env. A variable that is already set in the environment wins."""
    path = os.environ.get("OMP_KIT_ENV") or os.path.expanduser("~/.config/omp-discord/kit.env")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return
    for line in lines:
        line = line.strip()
        if line.startswith("export "):
            line = line[7:].strip()
        key, sep, val = line.partition("=")
        key, val = key.strip(), val.strip()
        key = "MC_" + key[3:] if key.startswith("FM_") else key  # old-name-ok: a kit.env from before the rename
        if not sep or line.startswith("#") or not key.isidentifier() or key in os.environ:
            continue
        if len(val) >= 2 and val[0] == val[-1] == "'":
            val = val[1:-1]
        else:
            if len(val) >= 2 and val[0] == val[-1] == '"':
                val = val[1:-1]
            val = os.path.expanduser(os.path.expandvars(val))
        os.environ[key] = val


_kit_env()

HOME = os.path.expanduser("~")
WEB = os.environ.get("REPORTS_WEB_DIR") or os.path.join(HOME, ".local/share/omp-discord/reports-web")
HERE = os.environ.get("MC_DIR") or os.path.join(WEB, "chief")
OUT = os.path.join(HERE, "running.json")
# Card jobs-chip-counts-stale-1202: how long a finished (done/idle) agent pane stays in running.json. Keeps recent
# finishes visible on the dashboard, then drops them, so the Jobs chip and list match what is actually running.
DONE_KEEP_H = float(os.environ.get("MC_DONE_KEEP_H") or 12)
LOCAL_HOST = os.environ.get("MC_HOST_LABEL") or "local"  # label of this machine's rows (job tags "<label>:<unit>")
PEER_HOST = os.environ.get("MC_PEER_HOST") or ""  # optional second machine, read-only over ssh; empty = off
PEER_SSH = os.environ.get("MC_PEER_SSH") or PEER_HOST  # ssh target (Host alias in ~/.ssh/config)
PEER_GROUP = os.environ.get("MC_PEER_GROUP") or PEER_HOST  # its group name on the dashboard
VPS_CACHE = os.path.join(HOME, ".cache/mc-dashboard", (PEER_HOST or "peer") + ".json")
VPS_TTL = 120
SPAWN_STATE = os.environ.get("MC_SPAWN_STATE") or os.path.join(HOME, ".local/state/mc-spawn")
BOAT_LEDGER = os.environ.get("MC_BOAT_LEDGER") or ""  # optional override; empty uses <SPAWN_STATE>/boat-sandboxes.jsonl


def _pairs(text, sep="="):
    """'a=b;c=d' -> [('a', 'b'), ('c', 'd')] (kit.env list format)."""
    out = []
    for part in (text or "").split(";"):
        k, s, v = part.partition(sep)
        if s and k.strip():
            out.append((k.strip(), v.strip()))
    return out


_HERE = os.path.dirname(os.path.realpath(__file__))


def _expand_home(path, home):
    if not path:
        return path
    if path == "~":
        return home
    if path.startswith("~/"):
        return os.path.join(home, path[2:])
    return os.path.expanduser(path)


def _iter_mc_bin_dirs(home, which):
    """Yield resolved directories containing an installed `mc` CLI (PATH, then ~/.local/bin/mc)."""
    seen = set()
    candidates = []
    mc_on_path = which("mc") if which else None
    if mc_on_path:
        candidates.append(mc_on_path)
    candidates.append(os.path.join(home, ".local", "bin", "mc"))
    for mc_bin in candidates:
        if not mc_bin or not os.path.isfile(mc_bin):
            continue
        real_dir = os.path.dirname(os.path.realpath(mc_bin))
        if real_dir not in seen:
            seen.add(real_dir)
            yield real_dir


def _default_which(env):
    if env is os.environ:
        return shutil.which
    path_arg = env.get("PATH", "")
    return lambda cmd: shutil.which(cmd, path=path_arg)


def _first_existing_file(candidates, label):
    seen = set()
    tried = []
    for p in candidates:
        norm = os.path.normpath(p)
        if norm in seen:
            continue
        seen.add(norm)
        tried.append(norm)
        if os.path.isfile(norm):
            return norm
    raise FileNotFoundError(f"{label} not found; searched: {', '.join(tried)}")


def _find_build_index(here=None, env=None, home=None, which=None):
    """Locate build-index.py (sibling first, then CI-gated live release, `mc` CLI sibling, OMP_BOT_REPO)."""
    here = _HERE if here is None else os.path.realpath(here)
    env = os.environ if env is None else env
    home = HOME if home is None else home
    which = _default_which(env) if which is None else which
    live_root = _expand_home(env.get("BOT_INSTALL_DIR"), home) or os.path.join(home, ".local", "share", "omp-discord-bot-live")
    live_cur = os.path.join(live_root, "current")
    candidates = [
        os.path.join(here, "build-index.py"),
        os.path.join(live_cur, "kit", "dashboard", "build-index.py"),
    ]
    for bin_dir in _iter_mc_bin_dirs(home, which):
        # Only <kit>/bin/mc gives a <kit>/dashboard/ sibling; a plain ~/.local/bin/mc has none (PR #240 review).
        if os.path.basename(os.path.dirname(os.path.abspath(bin_dir))) != "kit":
            continue
        candidates.append(os.path.join(bin_dir, "..", "dashboard", "build-index.py"))
    repo = _expand_home(env.get("OMP_BOT_REPO") or "", home)
    if repo:
        candidates.append(os.path.join(repo, "kit", "dashboard", "build-index.py"))
    return _first_existing_file(candidates, "build-index.py")


def _find_kit_module(filename, *, search_scripts=True, here=None, env=None, home=None, which=None):
    """Locate a kit/bin Python module with fallback when build-running.py is copied outside kit/dashboard."""
    here = _HERE if here is None else os.path.realpath(here)
    env = os.environ if env is None else env
    home = HOME if home is None else home
    which = _default_which(env) if which is None else which
    live_root = _expand_home(env.get("BOT_INSTALL_DIR"), home) or os.path.join(home, ".local", "share", "omp-discord-bot-live")
    live_cur = os.path.join(live_root, "current")
    candidates = [os.path.join(here, "..", "bin", filename)]
    if search_scripts:
        candidates.append(os.path.join(here, "..", "..", "scripts", filename))
    candidates.append(os.path.join(here, filename))
    candidates.append(os.path.join(live_cur, "kit", "bin", filename))
    if search_scripts:
        candidates.append(os.path.join(live_cur, "scripts", filename))
    for bin_dir in _iter_mc_bin_dirs(home, which):
        candidates.append(os.path.join(bin_dir, filename))
        if search_scripts:
            candidates.append(os.path.join(bin_dir, "..", "..", "scripts", filename))
    candidates.append(os.path.join(home, ".local", "bin", filename))
    repo = _expand_home(env.get("OMP_BOT_REPO") or "", home)
    if repo:
        candidates.append(os.path.join(repo, "kit", "bin", filename))
        if search_scripts:
            candidates.append(os.path.join(repo, "scripts", filename))
    return _first_existing_file(candidates, filename)


def _find_mc_gates(here=None, env=None, home=None, which=None):
    """Locate mc_gates.py with fallback when build-running.py is copied outside kit/dashboard
    (card build-running-fm-gates-fallback)."""
    return _find_kit_module("mc_gates.py", search_scripts=True, here=here, env=env, home=home, which=which)


def _find_mc_panes(here=None, env=None, home=None, which=None):
    """Locate mc_panes.py (kit/bin only)."""
    return _find_kit_module("mc_panes.py", search_scripts=False, here=here, env=env, home=home, which=which)


_spec = importlib.util.spec_from_file_location("bi", _find_build_index())
bi = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bi)
_fg_spec = importlib.util.spec_from_file_location("mc_gates", _find_mc_gates())
mc_gates = importlib.util.module_from_spec(_fg_spec)
_fg_spec.loader.exec_module(mc_gates)
try:
    _fp_spec = importlib.util.spec_from_file_location("mc_panes", _find_mc_panes())
    mc_panes = importlib.util.module_from_spec(_fp_spec)
    _fp_spec.loader.exec_module(mc_panes)
except FileNotFoundError:
    mc_panes = None  # optional: standalone layouts without mc_panes.py fail closed (skip process-info check)

MAX_PI_CHECKS = int(os.environ.get("MC_RUNNING_MAX_PI_CHECKS") or 12)
# (group, unit-name regex), in display order. kit.env MC_SERVICE_GROUPS='Group=regex;Group=regex' replaces the list.
RIG_GROUPS = _pairs(os.environ.get("MC_SERVICE_GROUPS")) or [
    ("Discord + OMP", r"^(omp-|channel-cleanup)"),
    ("Reminders", r"^reminders-"),
    ("Maintenance", r"^(chief-|mc-)"),
]
# Peer host units: MC_PEER_UNIT_GLOBS (space-separated systemctl globs) and MC_PEER_UNIT_PATTERN (regex).
VPS_GLOBS = (os.environ.get("MC_PEER_UNIT_GLOBS") or "").split()
VPS_PAT = os.environ.get("MC_PEER_UNIT_PATTERN") or ("^(" + "|".join(re.escape(g.rstrip("*")) for g in VPS_GLOBS) + ")" if VPS_GLOBS else "^$")
# Units to show even when they do not exist: MC_EXPECTED_UNITS='unit|group|description;...'.
EXPECTED = [tuple(x.split("|", 2)) for x in (os.environ.get("MC_EXPECTED_UNITS") or "").split(";") if x.count("|") >= 2]
# unit -> dashboard link (report or page); MC_SERVICE_LINKS='unit=/reports/...;unit=...' adds to (or replaces) these.
LINKS = {
    "omp-reports-web.service": "/reports/",
    "mc-index.service": "/reports/chief/reports.json",
    "mc-running.service": "/reports/chief/running.json",
    **dict(_pairs(os.environ.get("MC_SERVICE_LINKS"))),
}
VPS_LINK = os.environ.get("MC_PEER_LINK") or None  # link for every peer host row
PROPS = "Id,Description,ActiveState,SubState,Result,LoadState,UnitFileState,ExecMainStartTimestamp,ExecMainExitTimestamp,ExecMainStatus,TriggeredBy,Triggers,ActiveEnterTimestamp,Type"
GLYPH = re.compile(r"[\u2800-\u28ff\ue000-\uf8ff\U000f0000-\U000ffffd\U00100000-\U0010fffd]")


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def run(cmd, timeout=15):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout
    except (OSError, subprocess.TimeoutExpired):
        return 1, ""


def safe_desc(d, unit):
    """Transient units use their command line as Description; never publish argv."""
    if d.startswith("[systemd-run]"):
        m = re.search(r"--name[ =]\"?([\w .:/+-]{1,60})", d)
        return "Transient job" + (": " + m.group(1).strip() if m else " (" + unit.removesuffix(".service") + ")")
    return tilde_all(d)


def tilde_all(t):
    return (t or "").replace(HOME, "~").replace("/root/", "~root/")


def tilde(p):
    return ("~" + p[len(HOME):]) if p and p.startswith(HOME) else p


def us_iso(us):
    try:
        us = int(us)
    except (TypeError, ValueError):
        return None
    return datetime.fromtimestamp(us / 1e6, timezone.utc).isoformat(timespec="seconds") if us > 0 else None


def ts_iso(s):
    """systemd 'Sun 2026-10-18 16:17:19 EDT' -> ISO (local zone)."""
    if not s or s == "n/a":
        return None
    if s.startswith("@"):
        try:
            return datetime.fromtimestamp(int(s[1:]), timezone.utc).isoformat(timespec="seconds")
        except ValueError:
            return None
    try:
        if s.split()[-1] == "UTC":
            return datetime.strptime(" ".join(s.split()[1:3]), "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).isoformat(timespec="seconds")
        return datetime.strptime(" ".join(s.split()[1:3]), "%Y-%m-%d %H:%M:%S").astimezone().astimezone(timezone.utc).isoformat(timespec="seconds")
    except ValueError:
        return None


# ---------------- agent jobs ----------------
def clean_title(t):
    t = GLYPH.sub("", t or "")
    t = re.sub(r"^\s*π\s*[>]?\s*", "", t)
    return re.sub(r"\s+", " ", t).strip()


_SESS_CACHE = os.path.join(HOME, ".cache/mc-dashboard/sessions.json")
_sess = None


def session_info(path):
    """Title, start time and the task file from the first user message.
    Reads at most the first 256 KB of the session file; cached by path (the head never changes)."""
    global _sess
    if _sess is None:
        _sess = bi.read_json(_SESS_CACHE, {}) or {}
    info = {"title": None, "started": None, "active": None, "tasks": []}
    if not path or not os.path.isfile(path):
        return info
    active = datetime.fromtimestamp(os.stat(path).st_mtime, timezone.utc).isoformat(timespec="seconds")
    hit = _sess.get(path)
    if hit and hit.get("tasks") is not None and hit.get("complete"):
        return {**hit, "active": active}
    info["active"] = active
    try:
        with open(path, "rb") as fb:
            head = fb.read(256 * 1024).decode("utf-8", "replace")
        lines = head.split("\n")[:-1] if len(head) >= 256 * 1024 else head.split("\n")
        for n, line in enumerate(lines):
            if n > 80:
                break
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if o.get("type") == "title" and not info["title"]:
                info["title"] = clean_title(o.get("title"))
            elif o.get("type") == "session":
                info["started"] = o.get("timestamp")
            elif o.get("type") == "message" and (o.get("message") or {}).get("role") == "user":
                c = o["message"].get("content")
                if isinstance(c, list):
                    c = " ".join(x.get("text", "") for x in c if isinstance(x, dict))
                text = str(c or "")[:4000]
                info["complete"] = True
                # Only the task file the prompt asks to carry out: the first *-task.md named.
                found = re.findall(r"(?:~|/home/[\w.-]+)?[\w./-]*?[\w.-]+-task\.md", text)[:1]
                seen = []
                for p in found:
                    p = p.replace("~", HOME, 1) if p.startswith("~") else p
                    if not p.startswith("/"):
                        p = os.path.join(o.get("cwd") or "", p)
                    if p not in seen:
                        seen.append(p)
                info["tasks"] = seen
                break
    except OSError:
        pass
    if info.get("complete"):
        _sess[path] = {k: v for k, v in info.items() if k != "active"}
    return info


def _short_turn_error(raw_err, max_len=120):
    """Compact sanitized error snippet for running.json (no home paths, single line, bounded length)."""
    raw = str(raw_err or "").strip()
    if not raw:
        return "error"
    if mc_panes is not None and hasattr(mc_panes, "_clean_error"):
        cleaned = mc_panes._clean_error(raw)
    else:
        cleaned = re.sub(r"\s+", " ", raw).strip()
    cleaned = tilde_all(cleaned)
    cleaned = re.sub(r"/home/[^/\s'\"]+", "~", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip() or "error"
    return (cleaned[:max_len - 1] + "…") if len(cleaned) > max_len else cleaned


def turn_detail(path):
    """Return (turn, error_snippet) for the OMP session's last message (reads last 256 KB).
    Card dead-channel-e2big-error-guard: classifies `stopReason == "error"` as ('crashed', short_err) instead of 'ended'."""
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 256 * 1024))
            lines = f.read().decode("utf-8", "replace").split("\n")
    except (OSError, TypeError):
        return None, None
    for line in reversed(lines):
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if o.get("type") == "custom" and o.get("customType") == "session_exit":
            return "exited", None
        if o.get("type") != "message":
            continue
        m = o.get("message") or {}
        if m.get("role") != "assistant":
            return "tool", None
        stop_reason = m.get("stopReason")
        if stop_reason == "error":
            return "crashed", _short_turn_error(m.get("errorMessage"))
        calls = [c for c in (m.get("content") or []) if isinstance(c, dict) and c.get("type") in ("toolCall", "tool_use")]
        return ("tool", None) if calls or stop_reason in ("toolUse", "tool_use") else ("ended", None)
    return None, None


def turn_state(path):
    """'crashed' on assistant stopReason=='error', 'ended' on assistant reply without tool call, 'tool' while a tool
    call runs or the model answers a tool result, 'exited' after session_exit, None when unknown. Reads last 256 KB.
    Card fm-stalled-job-autoresume; card dead-channel-e2big-error-guard."""
    return turn_detail(path)[0]


def screen_turn(pane, turn, status):
    """A working pane whose turn ended is either OMP's own wait for background jobs ("Waiting for N background jobs":
    'waiting', healthy) or the dead end of the 2026-11-19 incident ("Stopped waiting · N background jobs still
    running": 'stopped', nothing will wake it). Only that case reads the pane's last lines (read-only)."""
    if turn != "ended" or status != "working":
        return turn
    rc, out = run(["herdr", "agent", "read", pane, "--lines", "20"], timeout=10)
    if rc:
        return turn
    return classify_screen(out) or turn


def classify_screen(out):
    """'waiting' for OMP's live wait line, 'stopped' for its give-up line, else None (status-line forms only)."""
    if re.search(r"(?m)Waiting for \d+ background jobs?", out):
        return "waiting"
    if re.search(r"(?m)^[ \t]*Stopped waiting · \d+ background jobs? still running", out):
        return "stopped"
    return None


def task_ref(p):
    if not p:
        return {"path": tilde(p), "web": None, "exists": False}
    real_p = os.path.realpath(p)
    real_web = os.path.realpath(WEB)
    rel = None
    try:
        if os.path.commonpath([real_p, real_web]) == real_web and real_p != real_web:
            rel = os.path.relpath(real_p, real_web)
    except ValueError:
        rel = None
    return {"path": tilde(p), "web": rel, "exists": os.path.isfile(real_p)}


def _epoch_iso(ts):
    if ts is None:
        return None
    try:
        return datetime.fromtimestamp(float(ts), timezone.utc).isoformat(timespec="seconds")
    except (OSError, OverflowError, TypeError, ValueError):
        return None


def _parse_ts(val):
    """Parse an ISO-8601 timestamp, 'YYYY-MM-DD HH:MM', or epoch s/ms into epoch float seconds, else None."""
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        v = float(val)
        if v > 1e12:
            v /= 1000.0
        return v if v > 1e8 else None
    s = str(val).strip()
    if not s:
        return None
    try:
        v = float(s)
        if v > 1e12:
            v /= 1000.0
        return v if v > 1e8 else None
    except ValueError:
        pass
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.astimezone()
        return dt.timestamp()
    except ValueError:
        pass
    try:
        return datetime.strptime(s, "%Y-%m-%d %H:%M").astimezone().timestamp()
    except ValueError:
        return None


def _parse_etime(tok):
    """Parse `ps` etimes (seconds) or etime ([[DD-]HH:]MM:SS) into elapsed seconds, else None."""
    if tok is None:
        return None
    s = str(tok).strip()
    if s.isdigit():
        return int(s)
    m = re.fullmatch(r"(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)", s)
    if not m:
        return None
    d, h, mn, sc = (int(x or 0) for x in m.groups())
    return (((d * 24 + h) * 60 + mn) * 60) + sc


def _read_jsonl(path):
    rows = []
    if not path or not os.path.isfile(path):
        return rows
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if isinstance(row, dict):
                    rows.append(row)
    except OSError:
        pass
    return rows


def _read_items_lookup():
    data = bi.read_json(os.path.join(HERE, "items.json"), {}) or {}
    items = data if isinstance(data, list) else (data.get("items") if isinstance(data, dict) else None)
    by_id, by_job = {}, {}
    if not isinstance(items, list):
        return by_id, by_job
    for it in items:
        if not isinstance(it, dict):
            continue
        iid = it.get("id")
        if isinstance(iid, str) and iid:
            by_id[iid] = it
        job = it.get("job")
        for j in (job if isinstance(job, list) else ([job] if job else [])):
            if isinstance(j, str) and j:
                by_job.setdefault(j, it)
    return by_id, by_job


def _flag_val(cmdline, flag):
    m = re.search(rf"(?:^|\s)--{re.escape(flag)}[=\s]+(\S+)", cmdline)
    return m.group(1).strip("'\"") if m else None


def boat_worker_info(now=None):
    """Map pane_id -> metadata for live mc-boat-worker processes (`ps -eo pid,etimes,args`).
    Accepts both `pid etimes args` lines and plain `args`-only lines (backwards compatible with unit mocks)."""
    rc, out = run(["ps", "-eo", "pid,etimes,args"])
    if rc:
        rc, out = run(["ps", "-eo", "pid,etime,args"])
    if rc:
        return {}
    now_s = time.time() if now is None else float(now)
    found = {}
    for line in out.splitlines():
        m_pe = re.match(r"^\s*(\d+)\s+([0-9:-]+)\s+(.*)$", line)
        if m_pe:
            pid, etimes, cmdline = int(m_pe.group(1)), _parse_etime(m_pe.group(2)), m_pe.group(3)
        else:
            pid, etimes, cmdline = None, None, line
        if not re.search(r"(^|[\s/])(?:fm|mc)-(?:boat|mac)-worker(\s|$)", cmdline):
            continue
        pane = _flag_val(cmdline, "pane")
        if not pane:
            continue
        found[pane] = {
            "pane": pane,
            "pid": pid,
            "proc_started": (now_s - etimes) if etimes is not None else None,
            "card": _flag_val(cmdline, "card"),
            "name": _flag_val(cmdline, "name"),
            "task": _flag_val(cmdline, "task"),
            "ledger": _flag_val(cmdline, "ledger"),
            "log": _flag_val(cmdline, "log"),
        }
    return found


def boat_worker_panes():
    """Pane ids that run a live mc-boat-worker (`ps` args `mc-boat-worker … --pane <id>`). A Boat-sandboxed job runs
    OMP inside the sandbox, so Herdr reports no `omp` agent for its wrapper pane (card fm-boat-discord-channels)."""
    return set(boat_worker_info().keys())


def _boat_ledger_times(rows, *, name=None, card=None, pane=None, min_ts=None):
    """Return (started_s, active_s) for the latest unstopped matching Boat sandbox in boat-sandboxes.jsonl."""
    stopped = {r.get("sandbox") for r in rows if r.get("event") == "stopped" and r.get("sandbox")}
    best_started, best_sb, best_rank = None, None, -1
    for r in rows:
        if r.get("event") != "started":
            continue
        sb = r.get("sandbox")
        if sb and sb in stopped:
            continue
        rank = -1
        if name and r.get("name") == name:
            rank = 3
        elif pane and r.get("pane") == pane:
            rank = 2
        elif card and r.get("card") == card:
            rank = 1
        if rank < 0:
            continue
        ts = _parse_ts(r.get("started_at")) or _parse_ts(r.get("tsMs")) or _parse_ts(r.get("ts"))
        if ts is None or (min_ts is not None and ts < min_ts):
            continue
        if rank > best_rank or (rank == best_rank and (best_started is None or ts >= best_started)):
            best_started, best_sb, best_rank = ts, sb, rank
    if best_started is None:
        return None, None
    best_active = best_started
    for r in rows:
        if r.get("event") == "stopped":
            continue
        matched = (best_sb and r.get("sandbox") == best_sb) or (
            not best_sb and ((name and r.get("name") == name) or (pane and r.get("pane") == pane) or (card and r.get("card") == card))
        )
        if not matched:
            continue
        for k in ("active_at", "heartbeat_at", "updated_at", "tsMs", "ts"):
            t = _parse_ts(r.get(k))
            if t is not None and t >= best_started and t > best_active:
                best_active = t
    return best_started, best_active


def _boat_worker_log_times(pane_id, meta):
    """Return (created_s, mtime_s) for the Boat worker's log file when present, else (None, None)."""
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", pane_id)
    cands = [
        meta.get("log"),
        os.path.join(SPAWN_STATE, "boat-logs", f"{safe}.log"),
        os.path.join(SPAWN_STATE, "boat-launch", f"{safe}.log"),
    ]
    for path in cands:
        if not path or not os.path.isfile(path):
            continue
        try:
            st = os.stat(path)
        except OSError:
            continue
        mtime = st.st_mtime
        birth = getattr(st, "st_birthtime", None)
        started = min(birth, mtime) if birth else None
        return started, mtime
    return None, None


def _boat_receipt_ts(card_id):
    if not card_id or "/" in card_id:
        return None
    path = os.path.join(HERE, "receipts", f"{card_id}.json")
    if not os.path.isfile(path):
        return None
    try:
        rec = bi.read_json(path)
        if isinstance(rec, dict):
            t = _parse_ts(rec.get("tsMs") or rec.get("ts"))
            if t is not None:
                return t
        return os.stat(path).st_mtime
    except OSError:
        return None


def _boat_pane_times(pane_id, pane_obj, meta, *, items_by_id, items_by_job, ledger_cache, spawned_by_pane):
    """Compute (started_iso, active_iso) for a Boat worker pane using UTC ISO-8601 strings matching Herdr panes.
    Avoids setting active=now so mc-autoclear R12, mc-stallheal, mc-overseer, and mc-jobguard catch hung workers."""
    spawn_row = spawned_by_pane.get(pane_id) or {}
    card_id = meta.get("card") or spawn_row.get("card")
    tab_id = pane_obj.get("tab_id")
    card = (items_by_id.get(card_id) if card_id else None) or items_by_job.get(pane_id) or (items_by_job.get(tab_id) if tab_id else None)
    if not card_id and isinstance(card, dict):
        card_id = card.get("id")

    proc_started = meta.get("proc_started")
    ledger_path = meta.get("ledger") or BOAT_LEDGER or os.path.join(SPAWN_STATE, "boat-sandboxes.jsonl")
    if ledger_path not in ledger_cache:
        ledger_cache[ledger_path] = _read_jsonl(ledger_path)
    ledger_started, ledger_active = _boat_ledger_times(
        ledger_cache[ledger_path],
        name=meta.get("name"),
        card=card_id,
        pane=pane_id,
        min_ts=(proc_started - 60.0) if proc_started is not None else None,
    )
    log_started, log_mtime = _boat_worker_log_times(pane_id, meta)
    spawn_ts = _parse_ts(spawn_row.get("tsMs"))
    pane_started = _parse_ts(pane_obj.get("started_at"))
    pane_active = _parse_ts(pane_obj.get("active_at"))
    card_started = _parse_ts(card.get("startedAt")) if isinstance(card, dict) else None
    card_beat = _parse_ts(card.get("beat")) if isinstance(card, dict) else None
    card_cts = (_parse_ts(card.get("cts")) or _parse_ts(card.get("changed"))) if isinstance(card, dict) else None
    rec_ts = _boat_receipt_ts(card_id)

    started_s = next(
        (t for t in (ledger_started, proc_started, spawn_ts, log_started, pane_started, card_started, card_beat, card_cts) if t is not None),
        None,
    )
    floor_s = (started_s - 60.0) if started_s is not None else None
    act_cands = [t for t in (started_s,) if t is not None]
    for t in (ledger_active, log_mtime, card_beat, rec_ts, pane_active):
        if t is not None and (floor_s is None or t >= floor_s):
            act_cands.append(t)
    active_s = max(act_cands) if act_cands else None
    return _epoch_iso(started_s), _epoch_iso(active_s)


def jobs():
    rc, out = run(["herdr", "pane", "list"])
    if rc:
        return None
    panes = json.loads(out).get("result", {}).get("panes", [])
    rc, out = run(["herdr", "tab", "list"])
    tabs = {t["tab_id"]: t for t in (json.loads(out).get("result", {}).get("tabs", []) if not rc else [])}
    boat = boat_worker_info()
    items_by_id, items_by_job, ledger_cache, spawned_by_pane = {}, {}, {}, {}
    if boat:
        items_by_id, items_by_job = _read_items_lookup()
        for row in _read_jsonl(os.path.join(SPAWN_STATE, "spawned.jsonl")):
            pid = row.get("pane")
            ts = _parse_ts(row.get("tsMs"))
            if isinstance(pid, str) and pid and ts is not None:
                prev = spawned_by_pane.get(pid)
                if prev is None or ts >= (_parse_ts(prev.get("tsMs")) or 0.0):
                    spawned_by_pane[pid] = row
    res = []
    pi_checks = 0
    now_s = time.time()

    def _pane_pi(pid):
        nonlocal pi_checks
        if pi_checks >= MAX_PI_CHECKS:
            return None
        pi_checks += 1
        rc_pi, out_pi = run(["herdr", "pane", "process-info", "--pane", pid], timeout=5)
        if rc_pi or not out_pi.strip():
            return None
        try:
            return (json.loads(out_pi).get("result") or {}).get("process_info") or None
        except ValueError:
            return None

    for p in panes:
        is_boat = False
        if p.get("pane_id") in boat and p.get("agent") != "omp":
            # The sandbox does the work: the pane counts as a working OMP job while its worker runs.
            is_boat = True
            p = {**p, "agent": "omp", "agent_status": "working", "agent_session": None}
        if p.get("agent") != "omp":
            continue
        sess = (p.get("agent_session") or {}).get("value")
        si = session_info(sess)
        started, active = (_boat_pane_times(p["pane_id"], p, boat[p["pane_id"]], items_by_id=items_by_id, items_by_job=items_by_job,
                                            ledger_cache=ledger_cache, spawned_by_pane=spawned_by_pane)
                           if is_boat else (si["started"], si["active"]))
        orig_status = p.get("agent_status") or "unknown"
        status = orig_status
        crashed_hit = None
        if not is_boat and mc_panes is not None and orig_status in ("working", "blocked"):
            # Cross-check Herdr process-info only after quiet >= CRASHED_PANE_QUIET_S (zero forks on active panes).
            crashed_hit = mc_panes.crashed_shell_pane(p, fg=_pane_pi, now=now_s)
        turn_err = None
        if crashed_hit:
            clean_exit = bool(crashed_hit.get("cleanExit"))
            status = "done" if clean_exit else "idle"
            turn = "exited" if clean_exit else "crashed"
        else:
            raw_turn, raw_err = turn_detail(sess)
            has_spinner = bool(
                mc_panes is not None
                and (
                    mc_panes.SPINNER.search(p.get("terminal_title") or "")
                    or mc_panes.SPINNER.search(p.get("terminal_title_stripped") or "")
                )
            )
            is_signin = bool(raw_err and mc_panes is not None and mc_panes.SIGNIN_ERROR.search(raw_err))
            if raw_turn == "crashed" and not has_spinner and not is_signin:
                status = "crashed"
                turn = "crashed"
                turn_err = raw_err
            else:
                eff_turn = "ended" if raw_turn == "crashed" else raw_turn
                turn = screen_turn(p["pane_id"], eff_turn, orig_status)
        title = si["title"] or clean_title(p.get("terminal_title_stripped"))
        m = re.match(r"^([A-Z0-9]{2,8}):\s*(.*)$", title)
        tab = tabs.get(p.get("tab_id"), {})
        row = {
            "id": p["pane_id"], "tab": p.get("tab_id"), "tabLabel": GLYPH.sub("", tab.get("label") or "").strip() or None,
            "tabNumber": tab.get("number"), "title": title, "code": m.group(1) if m else None,
            "status": status, "cwd": tilde(p.get("cwd")),
            "started": started, "active": active, "turn": turn, "tasks": [task_ref(t) for t in si["tasks"]], "items": [],
        }
        if turn_err:
            row["error"] = turn_err
        if crashed_hit:
            row["crashedToShell"] = True
            row["staleHerdrStatus"] = orig_status
        res.append(row)
    order = {"working": 0, "crashed": 1, "done": 2, "idle": 3}
    # Card jobs-chip-counts-stale-1202: keep a `done`/`idle` pane only while it is recent (its `active` time within
    # DONE_KEEP_H) so running.json stops carrying week-old finished panes (one showed a 7-day-old done job). A live job
    # is always kept. Uses the same freshness idea as the dashboard's FIN_H; the chip then counts these directly.
    def _fresh(j, now):
        # Keep crashed zombie panes regardless of age so mc-stallheal can close & recover them.
        if j.get("crashedToShell") and j.get("turn") == "crashed":
            return True
        # Keep every status that is not finished (working, blocked, unknown): a live job is never hidden.
        # Non-crashedToShell crashed panes age out after DONE_KEEP_H so manual crashed tabs do not linger forever.
        if j["status"] not in ("done", "idle", "crashed"):
            return True
        act = j.get("active")
        if not act:
            return True  # no timestamp: cannot age it, so keep it
        try:
            return (now - datetime.fromisoformat(act.replace("Z", "+00:00")).timestamp()) < DONE_KEEP_H * 3600
        except (ValueError, TypeError):
            return True  # unknown shape: keep (never hide a job on a parse error)
    _now = time.time()
    res = [j for j in res if _fresh(j, _now)]
    res.sort(key=lambda j: (order.get(j["status"], 3), -(datetime.fromisoformat(j["active"]).timestamp() if j["active"] else 0)))
    return res


def _job_matches_want(j, want):
    w = str(want or "").strip().lower()
    if not w:
        return False
    names = {
        str(j.get(k) or "").strip().lower()
        for k in ("code", "tabLabel", "id", "tab")
        if j.get(k) is not None and str(j.get(k)).strip()
    }
    return w in names


def link_items(job_list):
    data = bi.read_json(os.path.join(HERE, "items.json"), {}) or {}
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return {}
    ids = bi.item_ids(items)
    as_list = lambda v: v if isinstance(v, list) else ([v] if v else [])
    item_jobs = {}
    tagged = set()  # jobs named by an explicit item `job`/`task` tag: those tags win over the file-stem rule
    pairs = list(zip(ids, items))
    for iid, it in pairs:
        for j in job_list:
            for want in as_list(it.get("job")):
                if _job_matches_want(j, want):
                    tagged.add(j["id"])
    for iid, it in pairs:
        if iid.startswith("owner-") or it.get("owner") or mc_gates.is_undated_gate(it) or until_active(it):
            continue  # active time gates, undated gate cards, and owner steps are never "worked on" by an agent
        l = str(it.get("l") or "")
        lm = re.match(r"^/reports/(.+?)/([\w.-]+?)-(status|summary|findings|result)\.md$", l)
        for j in job_list:
            hit = False
            for t in j["tasks"]:
                full = t["path"]
                base = os.path.basename(full)
                for want in as_list(it.get("task")):
                    w = str(want)
                    if full.endswith("/" + w.lstrip("/")) or base == os.path.basename(w):
                        hit = True
                if lm and t["web"] and t["web"] == f"{lm.group(1)}/{lm.group(2)}-task.md" and j["id"] not in tagged:
                    hit = True
            for want in as_list(it.get("job")):
                if _job_matches_want(j, want):
                    hit = True
            if hit:
                j["items"].append(iid)
                item_jobs.setdefault(iid, []).append(j["id"])
    return item_jobs


def collect_heartbeats():
    """Read-only heartbeat snapshot for running cards from items.json (`beat`) and coord.json (`status`).
    Card fix-dashboard-false-no-live-job-warning: emitted in running.json so the dashboard has heartbeat state on first paint."""
    data = bi.read_json(os.path.join(HERE, "items.json"), {}) or {}
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return {}
    coord = bi.read_json(os.path.join(HERE, "coord.json"), {}) or {}
    statuses = coord.get("status") if isinstance(coord, dict) and isinstance(coord.get("status"), dict) else {}
    out = {}
    for iid, it in zip(bi.item_ids(items), items):
        if not isinstance(it, dict) or it.get("s") != "running":
            continue
        best_ts = 0
        best_note = ""
        beat_s = _parse_ts(it.get("beat"))
        if beat_s is not None:
            beat_ms = int(round(beat_s * 1000))
            if beat_ms > best_ts:
                best_ts = beat_ms
                best_note = str(it.get("beatNote") or "").strip()[:160]
        st = statuses.get(iid) or (statuses.get(it.get("id")) if it.get("id") else None)
        if isinstance(st, dict):
            st_s = _parse_ts(st.get("ts"))
            if st_s is not None:
                st_ms = int(round(st_s * 1000))
                line = str(st.get("line") or "").strip()[:160]
                if st_ms > best_ts:
                    best_ts = st_ms
                    best_note = line
                elif st_ms == best_ts and not best_note and line:
                    best_note = line
        if best_ts > 0:
            entry = {"ts": best_ts}
            if best_note:
                entry["note"] = best_note
            out[iid] = entry
    return out


def unit_base(name):
    """'peer:x.timer' -> ('peer', 'x'): timers and services share one row. Known hosts: MC_HOST_LABEL, MC_PEER_HOST."""
    n, host = str(name).strip().lower(), None
    if ":" in n and n.split(":", 1)[0] in {h.lower() for h in (LOCAL_HOST, PEER_HOST) if h}:
        host, n = n.split(":", 1)
    return host, re.sub(r"\.(service|timer)$", "", n)


def link_units(rows):
    """Item `job` tags that name a unit (owner 2026-10-18: a job can be a Herdr tab or a timer/service).
    Adds row["items"] and returns {item id: ["host:unit", ...]}."""
    data = bi.read_json(os.path.join(HERE, "items.json"), {}) or {}
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return {}
    out = {}
    for iid, it in zip(bi.item_ids(items), items):
        tags = it.get("job") if isinstance(it.get("job"), list) else ([it["job"]] if it.get("job") else [])
        for t in tags:
            h, b = unit_base(t)
            for r in rows:
                if unit_base(r.get("unit", ""))[1] == b and h in (None, r.get("host")):
                    r.setdefault("items", []).append(iid)
                    out.setdefault(iid, []).append(f"{r['host']}:{r['unit']}")
    return out


# ---------------- services ----------------
def parse_show(text):
    units, cur = [], {}
    for line in text.splitlines():
        if not line.strip():
            if cur:
                units.append(cur)
                cur = {}
            continue
        k, _, v = line.partition("=")
        cur[k] = v
    if cur:
        units.append(cur)
    return units


def classify(s, has_timer):
    a, sub, res = s.get("ActiveState"), s.get("SubState"), s.get("Result")
    if a == "failed" or (res and res not in ("success", "")):
        return "failed"
    if s.get("LoadState") == "not-found":
        return "missing"
    if a in ("active", "activating", "reloading") and sub in ("running", "start", "start-pre", "start-post", "auto-restart"):
        return "running"
    if a == "active":
        return "active"
    return "waiting" if has_timer else "stopped"


def services(prefix_cmd, listing_globs, pattern, host, groups=None):
    base = prefix_cmd + (["systemctl", "--user"] if host == LOCAL_HOST else ["env", "TZ=UTC", "systemctl"])  # old remote systemd: no --timestamp=unix
    rc, out = run(base + ["list-units", "--all", "--type=service,timer", "--no-legend", "--plain"] + listing_globs, 25)
    if rc:
        return None
    names = [ln.split()[0] for ln in out.splitlines() if ln.strip()]
    names = sorted({n for n in names if re.search(pattern, n)})
    if host == LOCAL_HOST:
        rc2, out2 = run(base + ["list-unit-files", "--no-legend", "--type=service,timer"], 25)
        for ln in out2.splitlines():
            n = ln.split()[0] if ln.strip() else ""
            if re.search(pattern, n) and n not in names and ln.split()[1:2] != ["transient"]:
                names.append(n)
    if not names:
        return []
    rc, out = run(base + ["show"] + (["--timestamp=unix"] if host == LOCAL_HOST else []) + ["-p", PROPS] + names, 25)
    shows = {u.get("Id"): u for u in parse_show(out)}
    rc, tout = run(base + ["list-timers", "--all", "-o", "json"], 25)
    try:
        timers = {t["unit"]: t for t in json.loads(tout or "[]")}
    except ValueError:
        timers = {}
    rows = {}
    for n in names:
        s = shows.get(n, {})
        if n.endswith(".timer"):
            svc = s.get("Triggers") or (timers.get(n, {}) or {}).get("activates") or n[:-6] + ".service"
            svc = svc.split()[0]
            row = rows.setdefault(svc, {"unit": svc})
            t = timers.get(n, {})
            row.update({"timer": n, "timerState": s.get("ActiveState") + "/" + s.get("SubState") if s else None,
                        "timerEnabled": s.get("UnitFileState"), "next": us_iso(t.get("next")), "lastTrigger": us_iso(t.get("last"))})
            if not row.get("desc") and s.get("Description"):
                row["desc"] = s.get("Description")
        else:
            row = rows.setdefault(n, {"unit": n})
            row["svc"] = s
    out_rows = []
    for unit, row in rows.items():
        s = row.pop("svc", None)
        if s is None:
            s = shows.get(unit) or {}
        has_timer = bool(row.get("timer"))
        if has_timer and (row.get("timerState") or "").startswith("inactive"):
            has_timer = False
        r = {
            "unit": unit, "host": host, "desc": safe_desc(s.get("Description") or row.get("desc") or unit, unit),
            "state": classify(s, has_timer) if s else "unknown",
            "active": s.get("ActiveState"), "sub": s.get("SubState"), "result": s.get("Result"),
            "enabled": s.get("UnitFileState") or None, "type": s.get("Type") or None,
            "lastStart": ts_iso(s.get("ExecMainStartTimestamp")) or row.get("lastTrigger"),
            "lastExit": ts_iso(s.get("ExecMainExitTimestamp")), "exitStatus": s.get("ExecMainStatus"),
            "since": ts_iso(s.get("ActiveEnterTimestamp")),
            "timer": row.get("timer"), "timerEnabled": row.get("timerEnabled"), "next": row.get("next"),
            "logs": ("journalctl --user -u " if host == LOCAL_HOST else f"ssh {PEER_SSH} journalctl -u ") + unit.removesuffix(".service"),
            "link": LINKS.get(unit) or (VPS_LINK if host == PEER_HOST else None),
        }
        if row.get("timer") and (row.get("timerState") or "").startswith("inactive"):
            r["note"] = "timer off"
        if groups:
            r["group"] = next((g for g, rx in groups if re.search(rx, unit)), "Other")
        else:
            r["group"] = PEER_GROUP
        out_rows.append(r)
    out_rows.sort(key=lambda r: (r["group"], r["unit"]))
    return out_rows


# Names that systemctl accepts: one refused name (a template "x@.service", more than 255 characters) fails the whole call.
UNIT_TAG = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_@.:\\-]{0,200}(?<!@)\.(?:service|timer)")
UNIT_RANK = {"running": 2, "off": 0, "missing": 0, "unknown": 0}  # any other known state ranks 1; the higher row stays
UNIT_KEEP_S = 600  # how long the last row of a unit stays when systemctl does not answer


def tagged_unit_names(items):
    """Unit names (no suffix, case kept) in the `job` tags of cards that are not finished; tags of the peer host are left out."""
    out = set()
    for it in items:
        if it.get("s") in ("done", "destroyed", "dropped"):
            continue
        for t in mc_gates.split_job_tags(it.get("job"))[1]:
            host = unit_base(t)[0]
            name = t.split(":", 1)[1] if host else t
            if host in (None, LOCAL_HOST.lower()) and UNIT_TAG.fullmatch(name):
                out.add(re.sub(r"\.(service|timer)$", "", name))
    return sorted(out)


def live_units(names, scope):
    """{lower-case name: row} for the units that run now or wait for their timer. scope: "user" or "system" manager.
    None = systemctl gave no usable answer (not the same as "no such unit is live")."""
    units = [n + ext for n in names for ext in (".service", ".timer")]
    rc, out = run(["systemctl"] + (["--user"] if scope == "user" else []) +
                  ["show", "--timestamp=unix", "-p", PROPS + ",NextElapseUSecRealtime", "--"] + units, 10)
    shows = parse_show(out)
    if rc or len(shows) != len(units) or not all(s.get("ActiveState") for s in shows):
        return None
    rows = {}
    for i, name in enumerate(names):
        s, t = shows[2 * i], shows[2 * i + 1]  # systemctl answers in the order of the names, also for an alias
        timer_on = t.get("ActiveState") == "active" and t.get("SubState") != "elapsed"  # elapsed: it never starts again
        # Starting, stopping and auto-restart are still work, also after a failed run ("failed" is an ActiveState of its own).
        a = s.get("ActiveState")
        runs = a in ("activating", "deactivating", "reloading", "refreshing") or (a == "active" and s.get("SubState") != "exited")
        # SubState "running" of a timer: the unit that it starts (maybe with another name) runs now.
        state = "running" if runs or (timer_on and t.get("SubState") == "running") else "waiting" if timer_on else None
        if not state:
            continue
        unit = name + ".service"
        rows[name.lower()] = {
            "unit": unit, "host": LOCAL_HOST, "desc": safe_desc(s.get("Description") or unit, unit), "state": state,
            "active": s.get("ActiveState"), "sub": s.get("SubState"), "result": s.get("Result"),
            "enabled": s.get("UnitFileState") or None, "type": s.get("Type") or None,
            "lastStart": ts_iso(s.get("ExecMainStartTimestamp")), "lastExit": ts_iso(s.get("ExecMainExitTimestamp")),
            "exitStatus": s.get("ExecMainStatus"), "since": ts_iso(s.get("ActiveEnterTimestamp")),
            "timer": name + ".timer" if timer_on else None, "timerEnabled": t.get("UnitFileState") if timer_on else None,
            "next": ts_iso(t.get("NextElapseUSecRealtime")) if timer_on else None,
            "logs": ("journalctl --user -u " if scope == "user" else "journalctl -u ") + name, "link": LINKS.get(unit),
            "group": next((g for g, rx in RIG_GROUPS if re.search(rx, unit)), "Other"), "scope": scope, "seen": now_iso(),
        }
    return rows


def dicts(obj, key):
    """The dict entries of the list obj[key]; [] for any other shape. A damaged file must not stop running.json."""
    v = obj.get(key) if isinstance(obj, dict) else None
    return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []


def tagged_units(rows, items, prev):
    """Card autoclear-sees-system-units: `services` lists only grouped units of the user manager, but a card's job can be
    any unit of either manager, and mc-autoclear R5 reads a missing row as "job ended". Add the live row of each unit
    that a card names (user manager first, then system). The normal list stays the source for its user units: a user unit fills only a
    row without a known state. A running system unit also replaces a user row that does not run. A unit that has ended gets no new row.
    When a manager does not answer, its last live row (`prev` = the last running.json) stays for UNIT_KEEP_S."""
    def rank(r):
        return UNIT_RANK.get(str(r.get("state")), 1) if r else 0

    def better(r, old):
        return rank(r) > rank(old) and (r["scope"] == "system" or rank(old) == 0)

    def local(rs):
        out = {}
        for r in rs:
            k = unit_base(r.get("unit", ""))[1]
            if r.get("host") == LOCAL_HOST and (k not in out or rank(r) > rank(out[k])):
                out[k] = r
        return out

    have = local(rows)
    names = tagged_unit_names(items)
    silent = set()  # the managers that did not answer
    for scope in ("user", "system"):
        todo = [n for n in names if rank(have.get(n.lower())) < 2]
        if not todo:
            break
        got = live_units(todo, scope)
        if got is None:
            silent.add(scope)
        have.update({k: r for k, r in (got or {}).items() if better(r, have.get(k))})
    if silent:
        for k, r in local(dicts(prev, "services")).items():
            seen = r.get("seen") or prev.get("generated")
            try:
                fresh = time.time() - datetime.fromisoformat(seen).timestamp() < UNIT_KEEP_S
            except (TypeError, ValueError):
                fresh = False
            # Only text fields, without the times that main() parses: a damaged old file must not stop this run.
            r = {"scope": "user", "group": "Other", "seen": seen,
                 **{x: v for x, v in r.items() if isinstance(v, str) and x not in ("lastStart", "lastExit", "since", "items")}}
            if fresh and r.get("state") in ("running", "waiting") and r["scope"] in silent and k in {n.lower() for n in names} and better(r, have.get(k)):
                have[k] = r
    new = {k: have[k] for k in (n.lower() for n in names) if k in have and not any(have[k] is r for r in rows)}
    return [r for r in rows if not (r.get("host") == LOCAL_HOST and unit_base(r.get("unit", ""))[1] in new)] + list(new.values())


def vps_services():
    if not PEER_HOST:
        return {}
    try:
        st = os.stat(VPS_CACHE)
        if time.time() - st.st_mtime < VPS_TTL:
            return bi.read_json(VPS_CACHE)
    except OSError:
        pass
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", "-o", "StrictHostKeyChecking=yes", PEER_SSH]
    # One remote shell per call; each argv item is a fixed literal.
    rows = services(ssh, ["'" + g + "'" for g in VPS_GLOBS], VPS_PAT, PEER_HOST)
    prev = bi.read_json(VPS_CACHE)
    data = {"checked": now_iso(), "ok": rows is not None, "rows": rows if rows is not None else ((prev or {}).get("rows") or []),
            "lastOk": now_iso() if rows is not None else (prev or {}).get("lastOk")}
    os.makedirs(os.path.dirname(VPS_CACHE), exist_ok=True)
    bi.write_json(VPS_CACHE, data)
    return data


BROKER_ACCT = re.compile(r"\b[UDF]{1,2}\d{5,9}\b")
ACCT = re.compile(r"\b(?:[UDF]{1,2}\d{5,9}|\d{8,})\b")

# Structural join-key paths in running.json that must stay exact (never ACCT-scrubbed) so
# card <-> job <-> service <-> autogrind links remain valid when card IDs or unit names contain
# 8+ digit dates (e.g. ux-audit-q-20261214; card unit-firstmate-tests-fix). Free-text fields
# (title, tabLabel, cwd, error, code, desc, note, heartbeat notes, gate reasons) stay scrubbed.
_UNSCRUBBED_PATHS = frozenset({
    ("hostLabel",),
    ("peer", "host"),
    ("itemJobs",),
    ("itemUnits",),
    ("jobs", "id"),
    ("jobs", "tab"),
    ("jobs", "items"),
    ("services", "unit"),
    ("services", "host"),
    ("services", "timer"),
    ("services", "logs"),
    ("services", "items"),
    ("autogrind", "cards"),
})


def _clone(obj):
    if isinstance(obj, list):
        return [_clone(x) for x in obj]
    if isinstance(obj, dict):
        return {k: _clone(v) for k, v in obj.items()}
    return obj


def _is_safe_web_rel(v):
    return isinstance(v, str) and bool(v) and not v.startswith("/") and ".." not in v.replace("\\", "/").split("/")


def scrub(obj, _path=()):
    """Drop anything that looks like an account number (broker U1234567 style or long digit runs)."""
    if isinstance(obj, str):
        return ACCT.sub("[hidden]", obj) if not re.match(r"^\d{4}-\d\d-\d\dT", obj) else obj
    if isinstance(obj, list):
        return [scrub(x, _path) for x in obj]
    if isinstance(obj, dict):
        if _path == ("jobs", "tasks") and obj.get("exists") is True:
            out = {}
            for k, v in obj.items():
                if k == "web" and _is_safe_web_rel(v):
                    out[k] = BROKER_ACCT.sub("[hidden]", v)
                else:
                    out[k] = scrub(v, _path + (k,))
            return out
        out = {}
        for k, v in obj.items():
            child_path = _path + (k,)
            if child_path in _UNSCRUBBED_PATHS:
                out[k] = _clone(v)
            elif child_path == ("services", "link") and isinstance(v, str):
                out[k] = BROKER_ACCT.sub("[hidden]", v)
            else:
                out[k] = scrub(v, child_path)
        return out
    return obj


def autogrind_today(path=os.path.expanduser("~/.local/state/mc-spawn/autogrind.json")):
    """Card mq-header-deeplinks: today's autogrind starts (same rule as src/autogrind.ts readAutogrind) for ?by=autogrind."""
    day = datetime.now().strftime("%Y-%m-%d")
    try:
        with open(path) as f:
            t = (json.load(f) or {}).get("today") or {}
    except (OSError, ValueError):
        return {"date": day, "cards": []}
    rows = t.get("cards") or [] if t.get("date") == day else []
    return {"date": day, "cards": [str(c.get("card") or "") for c in rows if c.get("result") in ("launched", "started") and c.get("card")]}


def autogrind_gates(path=os.path.expanduser("~/.local/state/mc-spawn/gates.json")):
    """Card parked-card-trace-autostart (2026-11-26): per-card hold list from mc-autogrind (gates.json) for the
    dashboard trace line on parked cards: {card: {"start": bool, "gates": [[reason, clears]], "wait": reason|None}}.
    clears: auto (autogrind clears it), agent (a job clears it), owner (only the owner clears it)."""
    try:
        with open(path) as f:
            cards = (json.load(f) or {}).get("cards") or {}
    except (OSError, ValueError):
        return {}
    out = {}
    for cid, v in cards.items():
        if not isinstance(v, dict):
            continue
        w = v.get("wait")
        out[cid] = {"candidate": v.get("candidate", True), "start": bool(v.get("start")),
                    "gates": [[str(g.get("reason") or "")[:160], str(g.get("clears") or "")] for g in v.get("gates") or []][:4],
                    "wait": (w.get("reason") if isinstance(w, dict) else w) or None}
    return out


def main():
    started = now_iso()  # before the panes and cards are read: readers do not judge a card that changed after it
    j = jobs()
    item_jobs = link_items(j) if j else {}
    rig = services([], [], "|".join(rx for _, rx in RIG_GROUPS), LOCAL_HOST, RIG_GROUPS) or []
    have = {r["unit"] for r in rig}
    for unit, group, desc in EXPECTED:
        if unit not in have:
            rig.append({"unit": unit, "host": LOCAL_HOST, "group": group, "desc": desc, "state": "off", "note": "no unit installed"})
    rig = tagged_units(rig, dicts(bi.read_json(os.path.join(HERE, "items.json")), "items"), bi.read_json(OUT))
    rig.sort(key=lambda r: ([g for g, _ in RIG_GROUPS].index(r["group"]) if r["group"] in [g for g, _ in RIG_GROUPS] else 99, r["unit"]))
    vps = vps_services()
    item_units = link_units(rig + (vps.get("rows") or []))
    data = {
        "generated": now_iso(), "jobsAt": started, "host": os.environ.get("MC_HOST_NAME") or socket.gethostname(), "hostLabel": LOCAL_HOST,
        "jobs": j or [], "jobsOk": j is not None, "itemJobs": item_jobs, "itemUnits": item_units,
        "itemHeartbeats": collect_heartbeats(),
        "services": rig + (vps.get("rows") or []),
        "peer": {"host": PEER_HOST, "group": PEER_GROUP, "ok": vps.get("ok"), "checked": vps.get("checked"), "lastOk": vps.get("lastOk")} if PEER_HOST else None,
    }
    if PEER_HOST and PEER_HOST not in data:  # older readers use the peer host name as the key
        data[PEER_HOST] = {"ok": vps.get("ok"), "checked": vps.get("checked"), "lastOk": vps.get("lastOk")}
    data["autogrind"] = autogrind_today()
    data["autogrind"]["gates"] = autogrind_gates()
    now = datetime.now(timezone.utc).timestamp() + 120
    for r in data["services"]:
        for k in ("lastStart", "lastExit", "since"):
            if r.get(k) and datetime.fromisoformat(r[k]).timestamp() > now:
                r[k] = None  # a "last" time in the future is a parsing error: show nothing
    bi.write_json(OUT, scrub(data))
    if _sess is not None:
        os.makedirs(os.path.dirname(_SESS_CACHE), exist_ok=True)
        bi.write_json(_SESS_CACHE, _sess)


if __name__ == "__main__":
    main()
