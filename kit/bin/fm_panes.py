"""Dead OMP panes (card fm-dead-pane-slots, 2026-11-11; card fm-ratelimit-dead-panes, 2026-11-22;
card fix-stalling-agy-stage-and-boat-128, 2026-12-01).
One copy shared by fm-spawn, fm-tabwatch, and fm-stallheal.

Herdr keeps an OMP pane 'working' or 'blocked' after the agent stopped for good: a 429 with a retry-after
above retry.maxDelayMs (5 min) or a transient provider credential-staging lock error ends the turn permanently,
and a wake notice (background job result) that arrives after such a stop starts no turn. A pane is dead when ALL
of these hold:
  - the terminal title has no OMP spinner (a spinner = OMP streams now);
  - for a terminal 429 whose retry delay exceeds retry.maxDelayMs (default 300000 ms, env
    FM_OMP_RETRY_MAX_DELAY_MS) or states "exceeds retry.maxDelayMs": Herdr says working/blocked/idle/done
    and the session file has had no write for RATELIMIT_DEAD_QUIET_S (default 5 min, env FM_RATELIMIT_DEAD_S);
  - for a transient provider credential-staging/lock error (never a real sign-in/401/403/invalid_grant error):
    Herdr says working/blocked/idle/done and the session file has had no write for TRANSIENT_DEAD_QUIET_S
    (default 2 min, env FM_TRANSIENT_DEAD_S);
  - for any other non-sign-in error or unanswered wake notice: Herdr says working/blocked and the session
    file has had no write for DEAD_QUIET_S (default 2 h, env FM_DEAD_PANE_S);
  - no custom `session_exit` event follows the final assistant message, and the error is not a sign-in error
    (a 401/403/auth error waits for the owner's /login);
  - the pane's OMP process, when the caller can see it, still has that session file open (OMP keeps it open; a
    pane that moved to another session via /new, /resume or a fork is not judged by the old file).
A pane that waits for the owner (ask menu) or for a long tool ends with an assistant toolUse and is never dead.
A final reply without a later wake notice is not dead either: the job may sleep on a background timer.
"""
from datetime import datetime, timezone
import json, os, re, time

DEAD_QUIET_S = int(os.environ.get("FM_DEAD_PANE_S") or 2 * 3600)
RATELIMIT_DEAD_QUIET_S = int(os.environ.get("FM_RATELIMIT_DEAD_S") or 5 * 60)
TRANSIENT_DEAD_QUIET_S = int(os.environ.get("FM_TRANSIENT_DEAD_S") or 2 * 60)
AG_DISABLED_DEAD_QUIET_S = int(os.environ.get("FM_AG_DISABLED_DEAD_S") or 2 * 60)
OMP_RETRY_MAX_DELAY_MS = int(os.environ.get("FM_OMP_RETRY_MAX_DELAY_MS") or 300_000)
ANTIGRAVITY_DISABLED_FALLBACK_MODEL = "anthropic/claude-opus-5-5"
SPINNER = re.compile("[\u2801-\u28ff]")  # OMP's braille spinner in the terminal title while it works
WAKE_TYPES = {"async-result", "irc:incoming", "launch-completion"}  # custom_message types that start a turn
SIGNIN_ERROR = re.compile(r"\b40[13]\b|\bauth\b|authenticat|unauthori|log ?in\b|credential|sign.?in|api.?key", re.I)
RATELIMIT_AUTH_EXCLUDE = re.compile(r"\b40[13]\b|\bauth\b|authenticat|unauthori|log ?in\b|sign.?in", re.I)
TRANSIENT_STAGING_ERR = re.compile(
    r"Could not stage the isolated Antigravity CLI account credentials|Failed to acquire (?:(?:native )?file )?lock",
    re.I,
)
STAGING_AUTH_EXCLUDE = re.compile(
    r"sign in again|requires sign-in|invalid_grant|must be refreshed before use",
    re.I,
)
AG_DISABLED_ERR = re.compile(
    r"disabled in this account|temporarily disabled|violation of terms of service",
    re.I,
)
AG_EXACT_TOS_NOTICE_RE = re.compile(
    r"^(?:⚠\ufe0f?\s*)?This service has been disabled in this account for violation of Terms of Service\.\s+Please submit an appeal to continue using this product\.$",
    re.I,
)
RATELIMIT_ERR = re.compile(r"\b429\b|rate[_ ]limit|usage limit|too many requests|RESOURCE_EXHAUSTED", re.I)
EXCEEDS_MAX_DELAY_RE = re.compile(r"Provider requested\s+(\d+)\s*ms wait,\s*exceeds retry\.maxDelayMs", re.I)
RETRY_AFTER_RE = re.compile(
    r"retry[-_ ]after([-_]ms)?[\"']?\s*[:=]?\s*[\"']?(\d+(?:\.\d+)?)[ \t]*(ms|s|sec|seconds|m|min|minutes|h|hours)?\b",
    re.I,
)
RESET_ISO_RE = re.compile(
    r"reset(?:s_at|_at|s)?(?:\s+at)?[\"']?\s*[:=]?\s*[\"']?(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)",
    re.I,
)
API_ERR_RE = re.compile(r'\b(\d{3}) \{.*?"message":\s*"([^"]+)"')
UNIT_MS = {
    "ms": 1,
    "s": 1000, "sec": 1000, "seconds": 1000,
    "m": 60_000, "min": 60_000, "minutes": 60_000,
    "h": 3_600_000, "hours": 3_600_000,
}
TAIL_BYTES = 256_000
_cache = {}


def session_path(p):
    s = p.get("agent_session") or {}
    return s.get("value") if s.get("kind") == "path" else None


def _clean_error(raw_err):
    err = re.sub(r"\s+", " ", str(raw_err or "error")).strip()
    api = API_ERR_RE.search(err)  # [Retry failed ...: ]429 {"type":"error",...,"message":"..."}
    return f"{api.group(1)} {api.group(2)}" if api else err


def is_antigravity_provider(provider=None, model=None):
    """True when `provider` or `model` belongs to Antigravity (`antigravity-cli/*` or `google-antigravity/*`)."""
    p = str(provider or "").strip().lower()
    m = str(model or "").strip().lower()
    return (
        p in ("antigravity-cli", "google-antigravity")
        or m in ("antigravity-cli", "google-antigravity")
        or m.startswith(("antigravity-cli/", "google-antigravity/"))
    )


def is_antigravity_disabled_error(raw_err, provider=None, model=None):
    """True when `raw_err` is an Antigravity disabled-account / Terms-of-Service error AND `provider`/`model`
    is Antigravity (fail-closed: missing or non-Antigravity provider/model always returns False)."""
    raw = re.sub(r"\s+", " ", str(raw_err or "")).strip()
    if not raw:
        return False
    if not is_antigravity_provider(provider, model):
        return False
    cleaned = _clean_error(raw)
    return bool(AG_DISABLED_ERR.search(raw) or AG_DISABLED_ERR.search(cleaned))


def extract_standalone_antigravity_tos(msg):
    """Return normalized ToS banner text if assistant `msg` is exclusively the standalone Antigravity
    ToS notice (zero tool calls, only text/thinking blocks, Antigravity provider/model/api), else None."""
    if not isinstance(msg, dict) or msg.get("role") != "assistant":
        return None
    api = str(msg.get("api") or "").strip().lower()
    prov = msg.get("provider")
    mod = msg.get("model")
    if api != "antigravity-acp" and not is_antigravity_provider(prov, mod):
        return None
    content = msg.get("content")
    if not isinstance(content, list):
        return None
    text_parts = []
    for part in content:
        if not isinstance(part, dict):
            return None
        ptype = part.get("type")
        if ptype == "text" and isinstance(part.get("text"), str):
            if part["text"].strip():
                text_parts.append(part["text"])
        elif ptype == "thinking":
            continue
        else:
            return None
    if not text_parts:
        return None
    combined = re.sub(r"\s+", " ", "\n".join(text_parts)).strip()
    return combined if AG_EXACT_TOS_NOTICE_RE.match(combined) else None


def is_transient_staging_error(raw_err):
    """True when `raw_err` is a transient provider credential-staging/lock error (never a real sign-in failure)."""
    raw = re.sub(r"\s+", " ", str(raw_err or "")).strip()
    if not raw:
        return False
    cleaned = _clean_error(raw)
    if (
        RATELIMIT_AUTH_EXCLUDE.search(raw)
        or RATELIMIT_AUTH_EXCLUDE.search(cleaned)
        or STAGING_AUTH_EXCLUDE.search(raw)
        or STAGING_AUTH_EXCLUDE.search(cleaned)
    ):
        return False
    return bool(TRANSIENT_STAGING_ERR.search(raw) or TRANSIENT_STAGING_ERR.search(cleaned))


def parse_ratelimit_error(err, ref_s=None):
    """Parse a rate-limit error string -> {retryAfterMs, exceedsMaxDelay, error} or None.
    Excludes sign-in errors. `ref_s` is the reference epoch seconds (e.g. session mtime) for ISO reset timestamps."""
    raw = re.sub(r"\s+", " ", str(err or "")).strip()
    if not raw:
        return None
    cleaned = _clean_error(raw)
    if RATELIMIT_AUTH_EXCLUDE.search(raw) or RATELIMIT_AUTH_EXCLUDE.search(cleaned) or not RATELIMIT_ERR.search(raw):
        return None
    retry_ms = None
    exceeds = False
    m_exc = EXCEEDS_MAX_DELAY_RE.search(raw)
    if m_exc:
        retry_ms = int(m_exc.group(1))
        exceeds = True
    else:
        if re.search(r"exceeds\s+retry\.maxDelayMs", raw, re.I):
            exceeds = True
        m_ra = RETRY_AFTER_RE.search(raw)
        if m_ra:
            unit = (m_ra.group(3) or ("ms" if m_ra.group(1) else "s")).lower()
            mult = UNIT_MS.get(unit, 1000)
            retry_ms = int(round(float(m_ra.group(2)) * mult))
        else:
            m_iso = RESET_ISO_RE.search(raw)
            if m_iso:
                try:
                    dt = datetime.fromisoformat(m_iso.group(1).replace("Z", "+00:00"))
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    base_s = time.time() if ref_s is None else float(ref_s)
                    retry_ms = max(0, int(round((dt.timestamp() - base_s) * 1000)))
                except ValueError:
                    retry_ms = None
    max_delay_ms = int(os.environ.get("FM_OMP_RETRY_MAX_DELAY_MS") or OMP_RETRY_MAX_DELAY_MS)
    exceeds_max_delay = bool(exceeds or (retry_ms is not None and retry_ms > max_delay_ms))
    short_err = cleaned[:79] + "…" if len(cleaned) > 80 else cleaned
    return {
        "retryAfterMs": retry_ms,
        "exceedsMaxDelay": exceeds_max_delay,
        "error": short_err,
    }


def _session_inspect(path, st=None):
    """Single-pass tail inspection of `path` -> (verdict_str|None, ratelimit_dict|None, transient_dict|None, ag_disabled_dict|None).
    Reads at most TAIL_BYTES and caches by (mtime_ns, size, max_delay_ms)."""
    try:
        st = st or os.stat(path)
    except OSError:
        return None, None, None, None
    max_delay_ms = int(os.environ.get("FM_OMP_RETRY_MAX_DELAY_MS") or OMP_RETRY_MAX_DELAY_MS)
    key = (st.st_mtime_ns, st.st_size, max_delay_ms)
    cached = _cache.get(path)
    if cached and cached[0] == key:
        return cached[1]
    try:
        with open(path, "rb") as f:
            f.seek(max(0, st.st_size - TAIL_BYTES))
            raw = f.read().decode(errors="replace")
    except OSError:
        return None, None, None, None
    lines = [x for x in raw.split("\n") if x.strip()]
    if st.st_size > TAIL_BYTES:
        lines = lines[1:]  # the first line of the tail may be cut
    wakes, why, rl, tr, ag_dis = 0, None, None, None, None
    for l in reversed(lines):
        try:
            e = json.loads(l)
        except ValueError:
            break  # broken entry: not provably dead
        if e.get("type") == "custom" and e.get("customType") == "session_exit":
            break  # exited session: not a live dead turn
        if e.get("type") == "custom_message":
            wakes += e.get("customType") in WAKE_TYPES
            continue
        if e.get("type") != "message" or not isinstance(e.get("message"), dict):
            continue
        m = e["message"]
        if m.get("role") != "assistant":
            break  # a user/tool message waits for a model reply: not provably dead
        stop = m.get("stopReason")
        if stop == "error":
            raw_err = str(m.get("errorMessage") or "error")
            err = _clean_error(raw_err)
            prov = m.get("provider") or None
            mod = m.get("model") or None
            is_ag_dis = is_antigravity_disabled_error(raw_err, prov, mod)
            ag_err_text = err
            if not is_ag_dis:
                tos_body = extract_standalone_antigravity_tos(m)
                if tos_body:
                    is_ag_dis = True
                    ag_err_text = tos_body
                    if not prov and str(m.get("api") or "").strip().lower() == "antigravity-acp":
                        prov = "antigravity-cli"
            is_tr = is_transient_staging_error(raw_err)
            if is_ag_dis or is_tr or not SIGNIN_ERROR.search(err):
                shown = ag_err_text if is_ag_dis else err
                why = "turn ended in an error: " + (shown[:60] + "…" if len(shown) > 60 else shown)
            if is_ag_dis:
                short_err = ag_err_text[:79] + "…" if len(ag_err_text) > 80 else ag_err_text
                ag_dis = {
                    "kind": "antigravity-disabled",
                    "provider": prov,
                    "model": mod,
                    "error": short_err,
                    "fallbackModel": ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
                }
            if is_tr:
                short_err = err[:79] + "…" if len(err) > 80 else err
                tr = {
                    "kind": "transient-staging",
                    "provider": prov,
                    "model": mod,
                    "error": short_err,
                }
            parsed = parse_ratelimit_error(raw_err, st.st_mtime)
            if parsed is not None:
                rl = {
                    **parsed,
                    "provider": prov,
                    "model": mod,
                }
        elif stop in ("stop", "aborted"):
            tos_body = extract_standalone_antigravity_tos(m)
            if tos_body:
                prov = m.get("provider") or ("antigravity-cli" if str(m.get("api") or "").strip().lower() == "antigravity-acp" else None)
                mod = m.get("model") or None
                short_err = tos_body[:79] + "…" if len(tos_body) > 80 else tos_body
                why = "turn ended in an error: " + (tos_body[:60] + "…" if len(tos_body) > 60 else tos_body)
                ag_dis = {
                    "kind": "antigravity-disabled",
                    "provider": prov,
                    "model": mod,
                    "error": short_err,
                    "fallbackModel": ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
                }
            elif wakes:
                why = f"{wakes} wake notice(s) after the last reply started no turn"
        break
    res = (why, rl, tr, ag_dis)
    _cache[path] = (key, res)
    return res


def session_analysis(path, st=None):
    """Single-pass tail inspection of `path` -> (verdict_str|None, ratelimit_dict|None)."""
    why, rl, _, _ = _session_inspect(path, st)
    return why, rl


def session_verdict(path, st=None):
    """Why the session at `path` stopped for good (str), or None. Reads only the file tail; cached by mtime/size."""
    return _session_inspect(path, st)[0]


def session_ratelimit(path, st=None):
    """Structured rate-limit error dict for `path` ({provider, model, retryAfterMs, exceedsMaxDelay, error}), or None."""
    return _session_inspect(path, st)[1]


def session_transient_error(path, st=None):
    """Structured transient staging error dict for `path` ({kind, provider, model, error}), or None."""
    return _session_inspect(path, st)[2]


def session_antigravity_disabled(path, st=None):
    """Structured Antigravity disabled-account/ToS error dict for `path`
    ({kind, provider, model, error, fallbackModel}), or None."""
    return _session_inspect(path, st)[3]


def omp_open_sessions(fg):
    """Session .jsonl files the pane's OMP processes hold open, from Herdr process-info foreground processes
    `fg` ([{pid, name}]). None when unknown (no OMP pid, or /proc not readable)."""
    out, seen = set(), False
    for pr in fg or []:
        if pr.get("name") != "omp" or not pr.get("pid"):
            continue
        try:
            fds = os.listdir(f"/proc/{pr['pid']}/fd")
        except OSError:
            continue
        seen = True
        for fd in fds:
            try:
                t = os.readlink(f"/proc/{pr['pid']}/fd/{fd}")
            except OSError:
                continue
            if t.endswith(".jsonl"):
                out.add(t)
    return out if seen else None


def dead_pane(p, now=None, fg=None):
    """Reason (str) when the Herdr pane `p` is a dead OMP pane, else None. See the module doc. `fg(pane_id)` returns
    Herdr's foreground processes of the pane; without it the open-file check is skipped."""
    status = p.get("agent_status")
    if status not in ("working", "blocked", "idle", "done") or SPINNER.search(p.get("terminal_title") or ""):
        return None
    path = session_path(p)
    if not path:
        return None
    try:
        st = os.stat(path)
    except OSError:
        return None
    quiet = (time.time() if now is None else now) - st.st_mtime
    verdict, rl, tr, ag_dis = _session_inspect(path, st)
    if ag_dis:
        ag_quiet_s = int(os.environ.get("FM_AG_DISABLED_DEAD_S") or AG_DISABLED_DEAD_QUIET_S)
        if quiet < ag_quiet_s:
            return None
        why = verdict or f"turn ended in an error: {ag_dis['error']}"
    elif rl and rl["exceedsMaxDelay"]:
        rl_quiet_s = int(os.environ.get("FM_RATELIMIT_DEAD_S") or RATELIMIT_DEAD_QUIET_S)
        if quiet < rl_quiet_s:
            return None
        why = verdict or f"turn ended in an error: {rl['error']}"
    elif tr:
        tr_quiet_s = int(os.environ.get("FM_TRANSIENT_DEAD_S") or TRANSIENT_DEAD_QUIET_S)
        if quiet < tr_quiet_s:
            return None
        why = verdict or f"turn ended in an error: {tr['error']}"
    else:
        dead_quiet_s = int(os.environ.get("FM_DEAD_PANE_S") or DEAD_QUIET_S)
        if status not in ("working", "blocked") or quiet < dead_quiet_s or not verdict:
            return None
        why = verdict
    if fg and p.get("pane_id"):
        files = omp_open_sessions(fg(p["pane_id"]))
        if files and os.path.realpath(path) not in {os.path.realpath(f) for f in files}:
            return None  # OMP writes another session now: Herdr's path is stale
    dur = f"{int(quiet // 3600)} h" if quiet >= 3600 else f"{int(quiet // 60)} min"
    return f"dead OMP pane ({why}; no session write for {dur})"
