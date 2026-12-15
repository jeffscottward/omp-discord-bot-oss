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
TERMINAL_ERR_DEAD_QUIET_S = int(os.environ.get("FM_TERMINAL_ERR_DEAD_S") or 5 * 60)
AG_DISABLED_DEAD_QUIET_S = int(os.environ.get("FM_AG_DISABLED_DEAD_S") or 2 * 60)
TURN1_ERROR_QUIET_S = int(os.environ.get("FM_TURN1_ERROR_DEAD_S") or 60)
CRASHED_PANE_QUIET_S = int(os.environ.get("FM_CRASHED_PANE_S") or 2 * 60)
OMP_RETRY_MAX_DELAY_MS = int(os.environ.get("FM_OMP_RETRY_MAX_DELAY_MS") or 300_000)
ANTIGRAVITY_DISABLED_FALLBACK_MODEL = "anthropic/claude-opus-5-5"
SHELL_NAMES = frozenset({"bash", "zsh", "sh", "fish", "dash"})
ANSI_RE = re.compile(r"\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
CRASH_SIGBUS_RE = re.compile(r"Bus error(?:\s*\(core dumped\))?|\bSIGBUS\b", re.I)
CRASH_SIGSEGV_RE = re.compile(r"Segmentation fault(?:\s*\(core dumped\))?|\bSIGSEGV\b", re.I)
CRASH_SIGKILL_RE = re.compile(
    r"Out of memory|oom-kill|\bSIGKILL\b|^(?:[^\n]{0,80}:\s*line\s+\d+:\s*\d+\s+|[^\n]{0,40}:\s*)?Killed(?:\s|$)",
    re.I,
)
CRASH_SIGABRT_RE = re.compile(r"Aborted\s*\(core dumped\)|\bSIGABRT\b", re.I)
CRASH_ENOSPC_RE = re.compile(r"No space left on device|\bENOSPC\b", re.I)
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
# Card fix-queued-already-running-limbo: terminal non-retryable session/context overflow errors (e.g. Antigravity
# replay-limit exceeded) cannot recover by waiting 2 hours; treat as dead after TERMINAL_ERR_DEAD_QUIET_S (5 min)
# while strictly excluding SIGNIN_ERROR so 401/403/auth prompts stay alive for /login.
TERMINAL_NONRETRYABLE_ERR = re.compile(
    r"conversation replay is \d+ bytes,\s*above the \d+-byte limit"
    r"|compact the conversation or start a new session"
    r"|prompt is too long"
    r"|context length exceeded"
    r"|maximum context length",
    re.I,
)
# Matches Linux posix_spawn E2BIG crashes when launching Antigravity CLI (`agy`), in either order (matches src/jobs/omp.ts).
E2BIG_AGY_RE = re.compile(
    r"(?:\bE2BIG\b[\s\S]*(?:posix_spawn|argument list too long|antigravity-cli|\bagy\b)"
    r"|(?:posix_spawn|argument list too long|antigravity-cli|\bagy\b)[\s\S]*\bE2BIG\b)",
    re.I,
)
# Transient network/5xx errors that src/jobs/stall.ts auto-continues at 2 min; non-E2BIG turn-1 watchdog skips these.
TURN1_TRANSIENT_RE = re.compile(
    r"\b5\d\d\b|overloaded|server[_ ]error|service[_ ]unavailable|bad gateway|gateway timeout"
    r"|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket|connection (?:was )?(?:closed|reset|timeout|error|refused)"
    r"|stream (?:closed|stalled|error)|websocket (?:closed|transport)|timed? ?out|temporar|try again",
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
_exit_cache = {}
_term_err_cache = {}
_turn1_err_cache = {}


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


def is_e2big_agy_error(raw_err):
    """True when `raw_err` is an `E2BIG` posix_spawn failure invoking the `agy` CLI."""
    raw = re.sub(r"\s+", " ", str(raw_err or "")).strip()
    return bool(raw and E2BIG_AGY_RE.search(raw))


def is_terminal_nonretryable_error(raw_err):
    """True when `raw_err` is a permanent session/replay/context-length overflow error (never auth/sign-in)."""
    raw = re.sub(r"\s+", " ", str(raw_err or "")).strip()
    if not raw:
        return False
    cleaned = _clean_error(raw)
    if SIGNIN_ERROR.search(raw) or SIGNIN_ERROR.search(cleaned):
        return False
    return bool(TERMINAL_NONRETRYABLE_ERR.search(raw) or TERMINAL_NONRETRYABLE_ERR.search(cleaned))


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
    wakes, why, rl, tr, ag_dis, term_err, has_exit = 0, None, None, None, None, None, False
    for l in reversed(lines):
        try:
            e = json.loads(l)
        except ValueError:
            break  # broken entry: not provably dead
        if e.get("type") == "custom" and e.get("customType") == "session_exit":
            has_exit = True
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
            is_term = is_terminal_nonretryable_error(raw_err)
            if is_ag_dis or is_tr or is_term or not SIGNIN_ERROR.search(err):
                shown = ag_err_text if is_ag_dis else err
                why = "turn ended in an error: " + (shown[:60] + "…" if len(shown) > 60 else shown)
            if is_term:
                short_err = err[:79] + "…" if len(err) > 80 else err
                term_err = {
                    "kind": "terminal-error",
                    "provider": prov,
                    "model": mod,
                    "error": short_err,
                }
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
    _exit_cache[path] = (key, has_exit)
    _term_err_cache[path] = (key, term_err)
    return res


def session_terminal_error(path, st=None):
    """Structured terminal non-retryable error dict for `path` ({kind, provider, model, error}), or None."""
    if not path:
        return None
    try:
        st = st or os.stat(path)
    except OSError:
        return None
    max_delay_ms = int(os.environ.get("FM_OMP_RETRY_MAX_DELAY_MS") or OMP_RETRY_MAX_DELAY_MS)
    key = (st.st_mtime_ns, st.st_size, max_delay_ms)
    cached = _term_err_cache.get(path)
    if cached and cached[0] == key:
        return cached[1]
    _session_inspect(path, st)
    cached = _term_err_cache.get(path)
    return cached[1] if (cached and cached[0] == key) else None


def session_turn1_error(path, st=None):
    """Card dead-channel-e2big-error-guard: detect a turn-1 (0 tool calls, 0 prior assistant turns) `stopReason == "error"`
    crash in `path` -> {kind: 'e2big-agy'|'turn1-error', provider, model, error, fallbackModel} or None.
    Fails closed when file > TAIL_BYTES, has trailing session_exit, any toolCall/toolResult or prior completed turn,
    or belongs to sign-in / 429 / ag-disabled / transient-staging / terminal-nonretryable / transient-5xx errors."""
    if not path:
        return None
    try:
        st = st or os.stat(path)
    except OSError:
        return None
    if st.st_size > TAIL_BYTES:
        return None  # a turn-1 0-tool session fits well inside TAIL_BYTES; fail closed on larger sessions
    max_delay_ms = int(os.environ.get("FM_OMP_RETRY_MAX_DELAY_MS") or OMP_RETRY_MAX_DELAY_MS)
    key = (st.st_mtime_ns, st.st_size, max_delay_ms)
    cached = _turn1_err_cache.get(path)
    if cached and cached[0] == key:
        return cached[1]

    res = None
    try:
        with open(path, "rb") as f:
            raw = f.read().decode(errors="replace")
    except OSError:
        return None

    lines = [x for x in raw.split("\n") if x.strip()]
    last_msg = None
    has_exit = False
    disqualified = False
    assistant_msgs = 0

    for ln in lines:
        try:
            e = json.loads(ln)
        except ValueError:
            disqualified = True
            break
        if e.get("type") == "custom" and e.get("customType") == "session_exit":
            has_exit = True
            continue
        if e.get("type") != "message" or not isinstance(e.get("message"), dict):
            continue
        has_exit = False  # a message after session_exit supersedes it
        m = e["message"]
        role = m.get("role")
        if role == "toolResult":
            disqualified = True
            break
        if role == "assistant":
            assistant_msgs += 1
            content = m.get("content")
            if isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") in ("toolCall", "tool_use"):
                        disqualified = True
                        break
            if disqualified:
                break
            stop = m.get("stopReason")
            if stop in ("toolUse", "tool_use", "stop"):
                disqualified = True
                break
            if assistant_msgs > 1:
                disqualified = True
                break
        last_msg = m

    if not disqualified and not has_exit and isinstance(last_msg, dict) and last_msg.get("role") == "assistant" and last_msg.get("stopReason") == "error":
        raw_err = str(last_msg.get("errorMessage") or "error")
        cleaned = _clean_error(raw_err)
        prov = last_msg.get("provider") or None
        mod = last_msg.get("model") or None
        is_e2big = is_e2big_agy_error(raw_err)
        if is_e2big:
            short_err = cleaned[:119] + "…" if len(cleaned) > 120 else cleaned
            res = {
                "kind": "e2big-agy",
                "provider": prov,
                "model": mod,
                "error": short_err,
                "fallbackModel": ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
            }
        else:
            rl = parse_ratelimit_error(raw_err, st.st_mtime)
            is_other_handled = (
                bool(SIGNIN_ERROR.search(raw_err) or SIGNIN_ERROR.search(cleaned))
                or is_terminal_nonretryable_error(raw_err)
                or is_antigravity_disabled_error(raw_err, prov, mod)
                or is_transient_staging_error(raw_err)
                or bool(rl)
                or bool(TURN1_TRANSIENT_RE.search(raw_err) or TURN1_TRANSIENT_RE.search(cleaned))
            )
            if not is_other_handled:
                short_err = cleaned[:119] + "…" if len(cleaned) > 120 else cleaned
                res = {
                    "kind": "turn1-error",
                    "provider": prov,
                    "model": mod,
                    "error": short_err,
                    "fallbackModel": None,
                }

    _turn1_err_cache[path] = (key, res)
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


def session_has_exit(path, st=None):
    """True when the session tail ends with a clean `session_exit` custom event (cached with `_session_inspect`)."""
    if not path:
        return False
    try:
        st = st or os.stat(path)
    except OSError:
        return False
    max_delay_ms = int(os.environ.get("FM_OMP_RETRY_MAX_DELAY_MS") or OMP_RETRY_MAX_DELAY_MS)
    key = (st.st_mtime_ns, st.st_size, max_delay_ms)
    cached = _exit_cache.get(path)
    if cached and cached[0] == key:
        return bool(cached[1])
    _session_inspect(path, st)
    cached = _exit_cache.get(path)
    return bool(cached[1]) if cached and cached[0] == key else False


def _parse_epoch_s(val):
    """Parse an ISO-8601 timestamp or epoch seconds/ms into float seconds, else None."""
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
        return None


def is_plain_shell_fg(fg, shell_pid=None):
    """True iff `fg` is a non-empty list of dicts containing ONLY an interactive plain shell
    (no `omp`, `agy`, worker, or non-shell process; no `-c` subshell; and `pid == shell_pid` when both present).
    Fails closed (False) on None, empty list, or malformed items."""
    if not isinstance(fg, list) or not fg:
        return False
    spid = None
    if shell_pid is not None and not isinstance(shell_pid, bool):
        try:
            spid = int(shell_pid)
        except (TypeError, ValueError):
            spid = None
    for pr in fg:
        if not isinstance(pr, dict):
            return False
        name = str(pr.get("name") or "").strip().lstrip("-").lower()
        if name not in SHELL_NAMES:
            return False
        if spid is not None and pr.get("pid") is not None and not isinstance(pr.get("pid"), bool):
            try:
                if int(pr["pid"]) != spid:
                    return False
            except (TypeError, ValueError):
                return False
        argv = pr.get("argv")
        if isinstance(argv, list) and any(str(a) == "-c" for a in argv[1:]):
            return False
    return True


def _normalize_fg(pane_id, fg, shell_pid=None):
    """Resolve `fg` (None, list, process_info dict, or callable(pane_id)) -> (shell_pid, fg_list|None)."""
    val = fg
    if callable(val):
        if not pane_id:
            return shell_pid, None
        try:
            val = val(pane_id)
        except Exception:
            return shell_pid, None
    if isinstance(val, dict):
        if "result" in val and isinstance(val.get("result"), dict):
            val = val["result"].get("process_info") or {}
        elif "process_info" in val and isinstance(val.get("process_info"), dict):
            val = val["process_info"]
        spid = shell_pid if shell_pid is not None else val.get("shell_pid")
        fg_list = val.get("foreground_processes")
        return spid, (fg_list if isinstance(fg_list, list) else None)
    if isinstance(val, list):
        return shell_pid, val
    return shell_pid, None


def detect_crash_reason(pane_text):
    """Extract an allowlisted crash signal string from terminal scrollback tail (bottom-up over last 60 non-empty lines).
    Returns None when no known crash signature is present. Never echoes raw terminal text."""
    if not pane_text:
        return None
    clean = ANSI_RE.sub("", str(pane_text))
    lines = [ln.strip() for ln in clean.splitlines() if ln.strip()][-60:]
    if not lines:
        return None
    has_enospc = any(CRASH_ENOSPC_RE.search(ln) for ln in lines)
    signal_label = None
    for ln in reversed(lines):
        if CRASH_SIGBUS_RE.search(ln):
            signal_label = "SIGBUS (Bus error)"
            break
        if CRASH_SIGSEGV_RE.search(ln):
            signal_label = "SIGSEGV (Segmentation fault)"
            break
        if CRASH_SIGKILL_RE.search(ln):
            signal_label = "SIGKILL / OOM (Killed)"
            break
        if CRASH_SIGABRT_RE.search(ln):
            signal_label = "SIGABRT (Aborted)"
            break
    if signal_label:
        if has_enospc and "ENOSPC" not in signal_label:
            return signal_label[:-1] + "; ENOSPC)" if signal_label.endswith(")") else f"{signal_label} (ENOSPC)"
        return signal_label
    if has_enospc:
        return "ENOSPC (No space left on device)"
    return None


def omp_open_sessions(fg):
    """Session .jsonl files the pane's OMP processes hold open, from Herdr process-info foreground processes
    `fg` ([{pid, name}] or process_info dict). None when unknown (no OMP pid, or /proc not readable)."""
    _, fg_list = _normalize_fg(None, fg)
    out, seen = set(), False
    for pr in fg_list or []:
        if not isinstance(pr, dict) or pr.get("name") != "omp" or not pr.get("pid"):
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


def crashed_shell_pane(p, fg=None, now=None, shell_pid=None, min_quiet_s=None, spawn_ts_s=None):
    """Structured dict when Herdr OMP pane `p` has dropped back to a bare interactive shell prompt
    with no live `omp` process (`foreground_processes` is plain shell only) after `min_quiet_s` (default
    CRASHED_PANE_QUIET_S = 120 s), else None. Computes quiet duration BEFORE invoking callable `fg`."""
    if not isinstance(p, dict):
        return None
    path = session_path(p)
    if p.get("agent") != "omp" and not path:
        return None
    status = p.get("agent_status")
    if status not in ("working", "blocked", "idle", "done"):
        return None
    if SPINNER.search(p.get("terminal_title") or "") or SPINNER.search(p.get("terminal_title_stripped") or ""):
        return None
    now_s = time.time() if now is None else float(now)
    threshold = int(min_quiet_s) if min_quiet_s is not None else int(os.environ.get("FM_CRASHED_PANE_S") or CRASHED_PANE_QUIET_S)
    st = None
    ref_s = None
    if path:
        try:
            st = os.stat(path)
            ref_s = st.st_mtime
        except OSError:
            st = None
    if ref_s is None and spawn_ts_s is not None:
        ref_s = _parse_epoch_s(spawn_ts_s)
    if ref_s is None:
        ref_s = _parse_epoch_s(p.get("started_at"))
    if ref_s is None:
        return None  # fail closed when quiet/startup age cannot be verified
    quiet_s = now_s - ref_s
    if quiet_s < threshold:
        return None
    pane_id = p.get("pane_id")
    spid, fg_list = _normalize_fg(pane_id, fg, shell_pid=shell_pid)
    if not is_plain_shell_fg(fg_list, shell_pid=spid):
        return None
    clean_exit = session_has_exit(path, st) if (path and st is not None) else False
    return {
        "kind": "crashed-shell",
        "pane": pane_id,
        "staleStatus": status,
        "cleanExit": clean_exit,
        "quietS": int(quiet_s),
        "sessionPath": path,
        "activeS": ref_s,
    }


def dead_pane(p, now=None, fg=None, include_crashed=False):
    """Reason (str) when the Herdr pane `p` is a dead OMP pane, else None. See the module doc. `fg(pane_id)` returns
    Herdr's foreground processes (or full process_info dict) of the pane; without it the open-file and crashed-shell
    checks are skipped. Set `include_crashed=True` for callers (e.g. fm-spawn) that should count zombie crashed-to-shell
    panes as dead."""
    status = p.get("agent_status")
    if status not in ("working", "blocked", "idle", "done") or SPINNER.search(p.get("terminal_title") or ""):
        return None
    now_s = time.time() if now is None else float(now)
    fg_memo = {"loaded": False, "val": None}

    def _get_fg(pid):
        if not fg_memo["loaded"]:
            fg_memo["loaded"] = True
            fg_memo["val"] = _normalize_fg(pid, fg)
        return fg_memo["val"]

    if include_crashed and fg is not None:
        crashed = crashed_shell_pane(
            p,
            fg=lambda pid: {"shell_pid": _get_fg(pid)[0], "foreground_processes": _get_fg(pid)[1]},
            now=now_s,
        )
        if crashed and (crashed["staleStatus"] in ("working", "blocked") or not crashed["cleanExit"]):
            qs = crashed["quietS"]
            dur = f"{int(qs // 3600)} h" if qs >= 3600 else f"{int(qs // 60)} min"
            return f"dead OMP pane (OMP process crashed to bare shell; Herdr status {crashed['staleStatus']}; no session write for {dur})"
    path = session_path(p)
    if not path:
        return None
    try:
        st = os.stat(path)
    except OSError:
        return None
    quiet = now_s - st.st_mtime
    verdict, rl, tr, ag_dis = _session_inspect(path, st)
    term_err = session_terminal_error(path, st)
    turn1_err = session_turn1_error(path, st)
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
    elif term_err:
        te_quiet_s = int(os.environ.get("FM_TERMINAL_ERR_DEAD_S") or TERMINAL_ERR_DEAD_QUIET_S)
        if quiet < te_quiet_s:
            return None
        why = verdict or f"turn ended in an error: {term_err['error']}"
    elif turn1_err:
        t1_quiet_s = int(os.environ.get("FM_TURN1_ERROR_DEAD_S") or TURN1_ERROR_QUIET_S)
        if quiet < t1_quiet_s:
            return None
        why = verdict or f"turn ended in an error: {turn1_err['error']}"
    else:
        dead_quiet_s = int(os.environ.get("FM_DEAD_PANE_S") or DEAD_QUIET_S)
        if status not in ("working", "blocked") or quiet < dead_quiet_s or not verdict:
            return None
        why = verdict
    if fg is not None and p.get("pane_id"):
        _, fg_list = _get_fg(p["pane_id"])
        files = omp_open_sessions(fg_list)
        if files and os.path.realpath(path) not in {os.path.realpath(f) for f in files}:
            return None  # OMP writes another session now: Herdr's path is stale
    dur = f"{int(quiet // 3600)} h" if quiet >= 3600 else f"{int(quiet // 60)} min"
    return f"dead OMP pane ({why}; no session write for {dur})"


def pane_working(p, now=None, fg=None, include_crashed=True):
    """Canonical live-working check (card fix-queued-already-running-limbo): True iff Herdr reports `agent_status == 'working'`
    or an active OMP braille spinner in `terminal_title`, AND the pane is not a `dead_pane`."""
    if not isinstance(p, dict):
        return False
    active = p.get("agent_status") == "working" or bool(SPINNER.search(p.get("terminal_title") or ""))
    return bool(active and not dead_pane(p, now=now, fg=fg, include_crashed=include_crashed))
