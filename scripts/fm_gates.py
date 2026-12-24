"""fm_gates: one meaning for card time gates and the shared risk words (card fm-stuck-states-forensic, 2026-11-19).

Used by fm (kit/bin/fm), fm-autogrind and fm-audit (kit/bin/fm_gates.py is a symlink to this file). Before this module
the tools disagreed: fm-autoclear, fm why and src/blockers.ts treated a past `until` as expired, while fm-autogrind and
fm-audit held a card for as long as `until` was set at all, so a card whose wait had passed never started (RC2).

Card fields:
  until   ISO date or date-time. Holds the card while it is in the future. Date-only = midnight UTC, a time with no zone =
          local time, an unreadable value = still holding (never clear by guess). Same rule as JS Date.parse in
          src/blockers.ts cleared().
  window  a named start window. Holds the card while the window is closed. An unknown name holds the card (fail closed).
          `remotevps-deploy` = a service-deploy job may start (service_start_ok: after the close until midnight, 00:00-04:00
          after a trading day, any time on a weekend or NYSE holiday). `market-closed` = outside market_hours (08:30 to
          the close on an NYSE trading day). Both use the NYSE calendar table config/nyse-calendar.json (owner
          2026-11-26, card flow-unblock-engine: holidays, weekends and early closes count).
"""
import datetime
import json
import math
import os
import re
import time

WINDOWS = ("remotevps-deploy", "market-closed")

# Risk words (kit/bin/fm `fm field <id> risk`, fm add --risk, task `Risk:` lines). DANGEROUS values always skip in
# fm-autogrind and can be lowered to a safe value only by an owner answer (fm field ... --owner-answer <message url>).
RISKS = ("code", "research", "service-deploy", "ingest-install", "kb-build", "orders", "arming", "engine-deploy", "secrets",
         "destructive", "risk-settings", "money", "paid-cost", "unknown")
# Card backlog-burndown-autodecide (owner six gates, 2026-11-19): every owner gate has a risk value, so a kept card names
# its gate in `risk`: arming and live orders = orders|arming, risk settings and size caps = risk-settings, money
# movement = money, security/credentials/access = secrets, deleting data or repos = destructive, new paid costs =
# paid-cost. A park or deferral note alone no longer holds a card (fm-autogrind skip_reason).
DANGEROUS = ("orders", "arming", "engine-deploy", "secrets", "destructive", "risk-settings", "money", "paid-cost")
SAFE = ("code", "research")
# Card fm-isolate-rig-ingest-profile (owner 2026-11-26): values that give the job more than the autogrind sandbox
# (fm_isolate RISK_PROFILES: service-deploy keeps ssh remotevps; ingest-install also the OpenBB ingest key). They rank
# above code/research, so a task `Risk:` line can raise to them, and only an owner answer lowers them to a safe value.
# service-deploy ranks above ingest-install (it has the market-hours window): when the card field and the task line
# name different elevated values, service-deploy wins, and only the owner swaps service-deploy for ingest-install.
ELEVATED = ("service-deploy", "ingest-install")
# Task file `Risk:` header (first 20 lines): plain, indented, bold or backticked (fm-autogrind, fm-spawn).
TASK_RISK_RE = re.compile(r"(?im)^[ \t]*\**risk\**[ \t]*:[ \t]*\**[ \t]*`?([a-z-]+)`?[ \t]*$")


def risk_rank(v):
    """3 = dangerous, 2.5 = service-deploy, 2 = ingest-install, 1 = kb-build, 0 = code/research/none."""
    v = str(v or "").lower()
    return 3 if v in DANGEROUS else 2.5 if v == "service-deploy" else 2 if v in ELEVATED else 1 if v == "kb-build" else 0


# Card fm-isolate-rig-ingest-profile gap (b) (2026-11-26, vertex-openbb-rig-cme-futures-oi-install/restart-2-sandboxed.md):
# a blocked receipt with no owner link was resumed after 15 min although it said "do not let autogrind start it"; the
# restart ran in the same sandbox and hit the same block. A blocked receipt whose summary names such a stop, or a
# sandbox block (it does not clear by waiting), is no transient block: fm-autogrind does not auto-resume it and
# fm-audit does not count it as one.
NO_AUTO_RESUME = re.compile(
    r"\b(?:do not|don['’]?t|never)\s+(?:let\s+)?(?:fm-)?autogrind\s+(?:re-?)?(?:start|resume|run|pick)"
    r"|\bno\s+auto-?resume\b"
    r"|\bfm-isolate\s*\(profile="
    r"|\b(?:blocked|refused|masked)\s+by\s+the\s+(?:job\s+)?(?:sandbox|fm-isolate)\b"
    r"|--isolate\s+off\b",
    re.I)


# Card blocked-receipt-structured-autoresume (2026-11-27): shared receipt CI/external, outside-sandbox, and structured
# time-gate helpers used by fm-autoclear, fm-autogrind, fm-audit, and fm-unblock.
RECEIPT_CI_OR_EXT_RE = re.compile(
    r"\bwaiting\s+on\s+CI\b|\bgh\s+pr\s+checks\b|⛔\s*External\b|\bexternal\s+dependency\b",
    re.I,
)
_SINGLE_QUOTED_RE = re.compile(r"(?<!\w)'[^'\n]{4,}'(?!\w)")
RECEIPT_ISOLATE_OFF_RE = re.compile(
    r"(?i)(?:--isolate(?:=|\s+)off(?![\w-])"
    r"|\b(?:needs?|requires?|must\s+run|host-level)\s+(?:an?\s+)?(?:\w+\s+){0,2}?\(?isolate-off\)?(?![\w-])"
    r"|\bfm-push-broker:?\s+refused\b"
    r"|\b(?:empty|missing|outside|not\s+in|refused|blocked)\b[^.\n;]{0,40}\bFM_ISOLATE_BROKERED_CHECKOUTS\b"
    r"|\b(?:needs?|requires?|must\s+run|start(?:ed)?|run(?:ning)?)\s+(?:an?\s+)?(?:unsandboxed|unisolated|non[-\s]?isolated|non[-\s]?sandboxed)\b"
    r"|\b(?:do\s+not|don['\u2019]?t)\s+auto[-\s]?start(?:\s+[\w-]+){0,2}?\s+in\s+(?:the\s+)?(?:job\s+)?sandbox\s+again\b"
    r"|\boutside\s+(?:the\s+)?(?:job\s+sandbox|fm-isolate)\b)"
)
_NOTE_SANDBOX_TAG_RE = re.compile(r"\[waits\s+for\s+host\s+run\s+outside\s+sandbox\]", re.I)
ISOLATE_OFF_TRACE_MSG = "FIRSTMATE starts it outside the sandbox: fm-spawn --isolate service-deploy|off"
# Card autogrind-skip-isolate-off (2026-11-27) + autogrind-skip-root-system-paths (2026-11-28): cards needing --isolate off,
# unsandboxed execution, root execution, host system-level paths (/etc/tmpfiles.d, /etc/systemd/system), host write access,
# or paths mounted read-only inside fm-isolate skip bwrap auto-start (card autogrind-skip-host-write-access-notes, 2026-12-01).
ISOLATE_OFF_NOTE = re.compile(
    r"(?i)(?:--isolate(?:=|\s+)off(?![\w-])|\b(?:needs?|requires?|must\s+run)\s+(?:an?\s+)?(?:unsandboxed|unisolated)\b|"
    r"(?:\b(?:run|runs?|running|ran)\s+(?:as\s+(?:the\s+)?)?root\b|\b(?:needs?|requires?|must\s+run\s+as)\s+(?:the\s+)?root\b|"
    r"\b(?:as\s+the\s+root\s+user|requires?\s+root\s+(?:privileges?|access))\b)|"
    r"/etc/tmpfiles\.d|/etc/systemd/system|"
    r"(?<!\bno )(?<!\bwithout )\bhost\s+write\s+access\b|"
    r"\bread[-\s]only\s+(?:in|inside)\s+(?:the\s+)?(?:fm-isolate|job\s+sandbox)\b)"
)
HOST_ROOT_SYSTEM_RE = re.compile(
    r"(?i)(?:\b(?:run|runs?|running|ran)\s+(?:as\s+(?:the\s+)?)?root\b|\b(?:needs?|requires?|must\s+run\s+as)\s+(?:the\s+)?root\b|"
    r"\b(?:as\s+the\s+root\s+user|requires?\s+root\s+(?:privileges?|access))\b|"
    r"/etc/tmpfiles\.d|/etc/systemd/system|systemd\s+system\s+units?)"
)
HOST_ONLY_RIGNEED = re.compile(
    r"(?i)(?:harness-tick|systemd\s+(?:--)?user\s+units?|user\s+systemd\s+units?|systemctl\s+--user|"
    r"bin/tick-install|(?<![\w-])(?:tick|bot)-install(?![\w-])|"
    r"\broot\b|/etc/tmpfiles\.d|/etc/systemd/system|systemd\s+system\s+units?)"
)
HOST_ONLY_TITLE = re.compile(r"(?i)^\W*host\s+(?:tick|bot)-install(?![\w-])")
AGENT_STEP_JOB_SANDBOX = re.compile(r"(?i)(?:\boutside\s+(?:the\s+)?(?:job\s+sandbox|fm-isolate)\b|\[waits\s+for\s+host\s+run\s+outside\s+sandbox\])")
# Card autogrind-host-rig-taskwriter (2026-11-29): no fm-isolate profile reaches the Mac (fm_isolate.MAC_HOST_PAT strips
# omarchy-mac/mac-dev from every isolated job, owner decision bwrap-harden-review-4), and Boat has no ssh at all. A card
# that must change the Mac too ("both hosts", "Mac over ssh", `ssh omarchy-mac`) needs an unsandboxed host run:
# FIRSTMATE starts it (fm-spawn --isolate off). Card lessons-calendar-checklist-job failed 4 times without this rule.
# A bare mention of omarchy-mac (a test result, a machine name) or "rig + Mac" (a report topic) is no need, and "both
# hosts" counts only in an order sentence ("Append … on both hosts"), not in status text ("enabled=true (both hosts)",
# "AGENTS.md updated on both hosts").
# An order: an imperative verb at the start of a sentence, line, list item or clause ("…; then update", "and add").
_ORDER = r"(?:^|(?<=[.\n;:!?(])|(?<=\bthen )|(?<=\band )|(?<=\bto )|(?<=\bplease ))[ \t]*(?:[-*][ \t]+|\d+[.)][ \t]+)?"
_EDIT_WORDS = r"edit|(?:re)?write|update|append|add|modify|change|patch|install|save|create|replace|delete|remove|prune|set"
_DO_EDIT = r"(?:" + _EDIT_WORDS + r")(?![\w-])"
_DO_HOST = (r"(?:" + _EDIT_WORDS + r"|apply|configure|enable|disable|port|switch|rotate|upgrade|restart|turn|keep|make"
            r"|move|copy|sync|fix|run|verify|test|check)(?![\w-])")
_SENT = r"(?:\.(?=\w)|[^.\n;])"  # a sentence character (a dot inside a file name or version stays in the sentence)
MAC_NEED_RE = re.compile(
    r"(?im)" + _ORDER + _DO_HOST + _SENT + r"{0,160}?\bboth (?:hosts|machines)\b"
    r"|\bmac over ssh\b|\bssh (?:to|into|on) (?:the )?(?:omarchy-mac|mac-dev|mac)\b"
    r"|\bssh\s+(?:-\S+\s+)*(?:[\w.-]+@)?(?:omarchy-mac|mac-dev)\b|\b(?:on|to) (?:the )?mac (?:too|as well)\b")
# Negated or blocked ssh ("no ssh to the Mac needed", "ssh to the Mac is blocked there") is cut before MAC_NEED_RE.
_NO_SSH_RE = re.compile(r"(?i)\b(?:no|not|never|without|cannot|can['’]t|don['’]t|do not)\s+(?:\w+\s+){0,2}?ssh\b[^.\n;]*"
                        r"|(?:^|(?<=[.\n;]))[^.\n;]*\bssh\b[^.\n;]{0,40}?\b(?:is|was|are|stays)\s+"
                        r"(?:blocked|not\b|unavailable|denied|refused)[^.\n;]*")
# Code work: a repo path, a code file, or a code verb/noun. The rig-file rules below read only cards without it, so a
# code card that describes what its code writes ("the notifier writes ~/.local/state/...") is never held.
CODE_WORDS_RE = re.compile(r"~/Github/|/home/[\w.-]+/Github/|\.(?:ts|tsx|js|mjs|py|rs|go|sql|svelte|vue)\b|\bsrc/"
                           r"|\b(?-i:PR|MR|CI)\b|\b(?:commits?|branch|tests?|pipeline|deploy|bugs?|fix|fixes|refactor"
                           r"|implement|endpoint|component|merge request|pull request)\b", re.I)
_NO_EDIT_RE = re.compile(r"(?i)\b(?:not|never|no|without|cannot|can['’]t|don['’]t|do not)\s+(?:to\s+)?(?:\w+\s+)?" + _DO_EDIT)
# A lessons file named without its path ("append the lessons of card X to dev-practice.md"): an order, the word
# "lessons" and a lessons file name (the topic files of ~/.omp/agent/lessons, 2026-11-29) in one sentence, or an order
# near `lessons/<name>.md`. A repo's docs/trading.md is no lessons file.
LESSONS_NAMES = ("agent-style", "auth-herdr", "browser", "context-mode", "desktop", "dev-practice", "discord-firstmate",
                 "egm", "email", "fun", "machines", "model-prompting", "network-sharing", "notifications", "rig-ops",
                 "trading", "wispr-clipboard")
_LESSONS_FILE = (r"(?:(?<=lessons/)|(?<![\w/.-]))(?:" + "|".join(sorted(LESSONS_NAMES, key=len, reverse=True))
                 + r")\.md\b")
LESSONS_EDIT_RE = re.compile(r"(?im)" + _ORDER + _DO_EDIT + _SENT + r"{0,80}?\blessons\b" + _SENT + r"{0,80}?" + _LESSONS_FILE
                             + r"|" + _ORDER + _DO_EDIT + _SENT + r"{0,60}?\blessons/" + _LESSONS_FILE)
# An ordered edit of a rig home path ("Update ~/.config/waybar/config.jsonc"; not "host install writes ~/.local/bin").
# Same window as fm-autogrind HOST_RO_EDIT; the path is checked by sandbox_writable.
HOME_EDIT_RE = re.compile(
    r"(?im)" + _ORDER + _DO_EDIT +
    r"(?:(?!\b(?:read|reads|reading|run|runs|then|call|calls|check|see|from)\b)(?:\.(?=[\w/])|[^.\n;,])){0,40}?"
    r"(?<![\w/~.-])(?:~|\$HOME|/home/[\w.-]+)/([^\s`'\"<>()\[\],;]+)")


def sandbox_writable(rel):
    """True when the job sandbox (fm-isolate) can write ~/<rel>: under fm_isolate.HOME_RW_RELS and not made read-only
    again (HOST_PROTECT_HOME_PATHS, HOME_RW_EXCEPT_RO_RELS)."""
    import fnmatch
    import fm_isolate
    rel = str(rel or "").strip("/").rstrip(".:")

    def under(r):
        return fnmatch.fnmatch(rel, r) or fnmatch.fnmatch(rel, r + "/*")
    if any(under(r) for r in fm_isolate.HOST_PROTECT_HOME_PATHS + fm_isolate.HOME_RW_EXCEPT_RO_RELS):
        return False
    return any(under(r) for r in fm_isolate.HOME_RW_RELS)


def home_edit_ro(text):
    """The first rig home path `text` orders to edit that the job sandbox cannot write, else None. A path under
    ~/Github (the job's own worktree), a bare top folder or a placeholder (`~/.config/<app>/<file>`) is skipped."""
    text = _NO_EDIT_RE.sub(" ¦ ", text or "")
    for m in HOME_EDIT_RE.finditer(text):
        rel = m.group(1).rstrip(".:/")
        if rel.split("/")[0] == "Github" or "/" not in rel or text[m.end():m.end() + 1] == "<":
            continue
        if not sandbox_writable(rel):
            return "~/" + rel
    return None


def card_sandbox_write_ro(c, task_text=""):
    """Card autogrind-host-rig-taskwriter: why a job sandbox cannot do the rig-file edit card c asks for, else None:
    a lessons file named without its path, or (for a card without code wording) a home path the sandbox cannot write.
    Read from the card text (mac_need_text) plus the task text; used by fm-autogrind skip_reason and the Start press."""
    card_text = mac_need_text(c)
    text = card_text + "\n" + _SINGLE_QUOTED_RE.sub(" ¦ ", _ABOUT_CARDS_RE.sub(" ¦ ", task_text or ""))
    cut = _NO_EDIT_RE.sub(" ¦ ", text)
    if LESSONS_EDIT_RE.search(cut):
        return "edits a read-only host path in the job sandbox (~/.omp/agent/lessons, AGENTS.md, ...; FIRSTMATE starts it)"
    if CODE_WORDS_RE.search(mac_need_text(c, include_rigneed=False)):
        return None
    ro = home_edit_ro(text)
    return f"edits {ro}, which the job sandbox cannot write (FIRSTMATE starts it)" if ro else None



def until_ts_s(value):
    """Finite epoch seconds for a valid ISO `until` string (date-only = midnight UTC, naive = local time), else None."""
    u = str(value or "").strip()
    if not u:
        return None
    try:
        t = datetime.datetime.fromisoformat(u.replace("Z", "+00:00"))
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", u):
            t = t.replace(tzinfo=datetime.timezone.utc)
        ts = t.timestamp()
    except (ValueError, OverflowError, OSError):
        return None
    return ts if math.isfinite(ts) else None


def until_active(it, now=None):
    """True while the card's `until` time is in the future (now = epoch seconds, default time.time())."""
    u = str((it or {}).get("until") or "").strip()
    if not u:
        return False
    ts = until_ts_s(u)
    if ts is None:
        return True  # unreadable value holds the card (fail closed)
    return ts > (time.time() if now is None else now)


def until_valid(value):
    """True when `value` is an ISO date or date-time that until_active can read (fm field refuses other values)."""
    return until_ts_s(value) is not None


_GATE_TITLE_RE = re.compile(r"\s*gate\s*:", re.I)


def is_gate_flag(it):
    """True when the card's `gate` field is explicitly truthy (True, int 1, or trimmed '1'/'true'/'yes').
    Card fm-gate-prefix-id-collision: bare `gate-` card IDs are no longer treated as gate cards."""
    if not isinstance(it, dict):
        return False
    g = it.get("gate")
    return g is True or (type(g) is int and g == 1) or (isinstance(g, str) and g.strip().lower() in ("1", "true", "yes"))


def is_gate_title(it):
    """True when the card title starts with 'Gate:' (case-insensitive)."""
    if not isinstance(it, dict):
        return False
    t = it.get("t")
    return isinstance(t, str) and bool(_GATE_TITLE_RE.match(t))


def is_gate(it):
    """Canonical gate-card predicate (card fm-gate-prefix-id-collision; matches src/blockers.ts isGate and
    kit/dashboard/web/app.js isGate): explicit `gate` flag or title starting with 'Gate:'. Never inspects `id`."""
    return is_gate_flag(it) or is_gate_title(it)


def is_undated_gate(it):
    """Manual gate card with no time-gate (`until`/`window`) field.
    Dated gate cards (e.g. title 'Gate: Mon 10-19' + `until`) are governed by their active time gate and unblock
    once `until` expires, matching `cleared()` in src/blockers.ts and kit/dashboard/web/app.js."""
    if not is_gate(it):
        return False
    return not str(it.get("until") or "").strip() and not str(it.get("window") or "").strip()


# Card fm-receipt-prose-time-gate-guard: a blocked receipt whose summary waits for a clock time or date in prose
# ("run only after 13:15 ET", "until 2026-11-27") must carry --until/--window, or the card never resumes on its own.
_CLOCK = r"(?:\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?|\d{1,2}\s*[ap]\.?m\.?|\d{4}\s*(?:Z|UTC|ET)\b)(?:\s*(?:ET|EST|EDT|UTC|Z|PT|CT)\b)?"
_DATE = (r"(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?"
         r"|(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|next\s+(?:week|month)"
         r"|(?:the\s+)?weekend|tomorrow|tonight|eod|end\s+of\s+day"
         r"|(?:the\s+)?market\s+(?:open|close|hours)|the\s+(?:open|close)"
         r"|(?:jan(?:uary)?|feb(?:ruary)?|march|apr(?:il)?|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?"
         r"|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2})(?![\w:])")
_PROSE_TIME_GATE = re.compile(
    r"\b(?:(?:after|until|till|not\s+before|no\s+earlier\s+than|waits?(?:ing)?\s+(?:for|until)"
    r"|(?:re)?(?:run|retry|resume|deploy)s?\s+(?:at|on))\s+(?:about\s+|around\s+|~\s*)?(?:" + _CLOCK + r"|" + _DATE + r")"
    r"|(?:re)?(?:run|retry|resume|deploy)s?\s+(?:tomorrow|tonight|next\s+\w+))", re.I)


def prose_time_gate(text):
    """The first phrase in `text` that reads as a future time/date gate ("after 13:15 ET"), else None."""
    m = _PROSE_TIME_GATE.search(str(text or ""))
    return m.group(0) if m else None


def receipt_ts_s(rec):
    """Finite positive epoch seconds for a receipt dict (tsMs / 1000.0 or ISO ts), or None when missing/unreadable."""
    if not isinstance(rec, dict):
        return None
    raw_ms = rec.get("tsMs")
    if isinstance(raw_ms, (int, float)) and not isinstance(raw_ms, bool) and math.isfinite(raw_ms) and raw_ms > 0:
        return float(raw_ms) / 1000.0
    if isinstance(raw_ms, str) and raw_ms.strip().isdigit():
        v = int(raw_ms.strip())
        if v > 0:
            return float(v) / 1000.0
    raw_ts = str(rec.get("ts") or "").strip()
    if not raw_ts:
        return None
    try:
        s = raw_ts.replace("Z", "+00:00")
        dt = datetime.datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.astimezone()
        ts = dt.timestamp()
    except (ValueError, OverflowError, OSError):
        return None
    return ts if (math.isfinite(ts) and ts > 0) else None


def receipt_needs_isolate_off(rec):
    """True when a blocked receipt asks for a host run outside the job sandbox (--isolate off / fm-isolate)."""
    if not isinstance(rec, dict) or rec.get("result") != "blocked":
        return False
    summ = _SINGLE_QUOTED_RE.sub(" ¦ ", str(rec.get("summary") or ""))
    return bool(RECEIPT_ISOLATE_OFF_RE.search(summ))


def note_needs_isolate_off(note):
    """True when an unquoted card note marks an outside-sandbox host-run hold."""
    clean = _SINGLE_QUOTED_RE.sub(" ¦ ", str(note or ""))
    return bool(_NOTE_SANDBOX_TAG_RE.search(clean) or RECEIPT_ISOLATE_OFF_RE.search(clean) or ISOLATE_OFF_NOTE.search(clean))


def card_needs_isolate_off(c, rec=None):
    """True when card c requires an unsandboxed host run (--isolate off) or host system/root paths."""
    if not isinstance(c, dict):
        return False
    risk = str(c.get("risk") or "").strip().lower()
    autostart = str(c.get("autostart") or "").strip().lower() in ("1", "true", "yes", "on")
    elevated = False
    if risk in ("service-deploy", "ingest-install"):
        try:
            import fm_release_store
            elevated = fm_release_store.card_profile_released(c, risk)
        except Exception:
            elevated = autostart
    note = str(c.get("n") or "")
    clean_note = _SINGLE_QUOTED_RE.sub(" ¦ ", note)
    if HOST_ROOT_SYSTEM_RE.search(clean_note):
        return True
    if not elevated:
        if ISOLATE_OFF_NOTE.search(clean_note):
            return True
        if _NOTE_SANDBOX_TAG_RE.search(clean_note):
            return True
        if AGENT_STEP_JOB_SANDBOX.search(clean_note):
            return True
        if HOST_ONLY_RIGNEED.search(str(c.get("rigNeed") or "")):
            return True
        if rec and receipt_needs_isolate_off(rec):
            return True
    else:
        if HOST_ROOT_SYSTEM_RE.search(str(c.get("rigNeed") or "")):
            return True
    if HOST_ONLY_TITLE.search(str(c.get("t") or "")):
        return True
    if card_needs_mac(c):  # no sandbox profile, elevated or not, reaches the Mac
        return True
    return False


_URL_RE = re.compile(r"https?://\S+")
_RECEIPT_TEXT_RE = re.compile(r"🧾\s*Receipt\b[^|\n]*")  # a past result ("done on both hosts") is no need
_ABOUT_CARDS_RE = re.compile(r"(?i)\b(?:cards?|jobs?|tasks?)\s+(?:that|which)\b[^.\n;]*")  # "cards that ssh to the Mac"


def mac_need_text(c, include_rigneed=True):
    """Card title + note (+ rigNeed by default) as read by MAC_NEED_RE and the rig-file rules: no URLs, single-quoted text,
    receipt lines, text about other cards or negated/blocked ssh."""
    keys = ("t", "n", "rigNeed") if include_rigneed else ("t", "n")
    t = "\n".join(str((c or {}).get(k) or "") for k in keys)
    for rx in (_URL_RE, _RECEIPT_TEXT_RE, _SINGLE_QUOTED_RE, _ABOUT_CARDS_RE, _NO_SSH_RE):
        t = rx.sub(" ¦ ", t)
    return t


def card_needs_mac(c):
    """True when card c must also change the Mac (MAC_NEED_RE): only an unsandboxed host run can do that."""
    return isinstance(c, dict) and bool(MAC_NEED_RE.search(mac_need_text(c)))


def active_blocked_receipt(card, rec):
    """Return `rec` when it is the active blocked receipt for `card` (matching card id and not strictly older than
    numeric card['receipt']), else None."""
    if not isinstance(card, dict) or not isinstance(rec, dict) or rec.get("result") != "blocked":
        return None
    cid = str(card.get("id") or "")
    if not cid or rec.get("card") not in (None, "", cid):
        return None
    raw_cr = str(card.get("receipt") or "").strip()
    if raw_cr and raw_cr.isdigit():
        ts_s = receipt_ts_s(rec)
        if ts_s is None or int(ts_s * 1000) < int(raw_cr):
            return None
    return rec


def receipt_time_gate(rec):
    """Structured time gate (until_iso, source) from a blocked receipt (--until or --window only; no prose parser).
    Returns (None, '') when the receipt is not blocked, carries NO_AUTO_RESUME / CI / external / isolate-off markers,
    or has no valid structured time wait. Unstamped --window receipts fail closed."""
    if not isinstance(rec, dict) or rec.get("result") != "blocked":
        return (None, "")
    summ = str(rec.get("summary") or "")
    if NO_AUTO_RESUME.search(summ) or RECEIPT_CI_OR_EXT_RE.search(summ) or receipt_needs_isolate_off(rec):
        return (None, "")
    raw_u = str(rec.get("until") or "").strip()
    if raw_u and until_valid(raw_u):
        return (raw_u, "until")
    raw_w = str(rec.get("window") or "").strip().lower()
    if raw_w in WINDOWS:
        ts_s = receipt_ts_s(rec)
        if ts_s is None:
            return (None, "")  # fail closed: never invent wall-clock window for an unstamped receipt
        u = next_window_open(raw_w, ts_s)
        return (u, "window") if u else (None, "")
    return (None, "")


def effective_time_card(card, rec):
    """Return `card` with an unsynced or strictly later structured receipt `until` attached (shallow copy)."""
    if not isinstance(card, dict) or not isinstance(rec, dict):
        return card if isinstance(card, dict) else {}
    rec_u, rec_src = receipt_time_gate(rec)
    if not rec_u:
        return card
    card_u = str(card.get("until") or "").strip()
    card_w = str(card.get("window") or "").strip().lower()
    if not card_u:
        if rec_src == "window" and card_w and str(rec.get("window") or "").strip().lower() == card_w:
            return card
        return {**card, "until": rec_u}
    cu_ts, ru_ts = until_ts_s(card_u), until_ts_s(rec_u)
    if cu_ts is not None and ru_ts is not None and ru_ts > cu_ts:
        return {**card, "until": rec_u}
    return card


def _et(now=None):
    """`now` (epoch seconds or an aware datetime) as America/New_York time; None when no ET clock is available."""
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo("America/New_York")
    except Exception:
        return now if isinstance(now, datetime.datetime) else None
    if isinstance(now, datetime.datetime):
        return now.astimezone(tz) if now.tzinfo else now
    return datetime.datetime.fromtimestamp(time.time() if now is None else now, tz)


# ---------------------------------------------------------------- NYSE calendar (card flow-unblock-engine, 2026-11-26)
# One data table, config/nyse-calendar.json (copied from https://www.nyse.com/trade/hours-calendars), is the runtime
# source for this file and src/marketcal.ts. A day outside the table, or an unreadable table, counts as a trading day
# with a 16:00 close: the rule before the table existed, so a missing year can only hold a card longer, never open a
# window in market hours. Times are America/New_York.
PREOPEN_MIN = 8 * 60 + 30  # market hours start 1 h before the 09:30 open (owner 2026-11-16)
CLOSE_MIN = 16 * 60
EARLY_CLOSE_MIN = 13 * 60
_CAL = None


def _calendar_path():
    here = os.path.dirname(os.path.realpath(__file__))
    return os.environ.get("FM_NYSE_CALENDAR") or os.path.join(here, "..", "config", "nyse-calendar.json")


def calendar():
    """{"holidays": set of dates, "early": set of dates, "years": set of covered years}; empty sets when the table
    cannot be read (every weekday then counts as a 16:00 trading day)."""
    global _CAL
    if _CAL is None:
        try:
            raw = json.load(open(_calendar_path(), encoding="utf-8"))
            hol = {datetime.date.fromisoformat(d) for days in raw["holidays"].values() for d in days}
            early = {datetime.date.fromisoformat(d) for days in raw["earlyCloses"].values() for d in days}
            _CAL = {"holidays": hol, "early": early, "years": {int(y) for y in raw["holidays"]}}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            _CAL = {"holidays": set(), "early": set(), "years": set()}
    return _CAL


def is_trading_day(d):
    """True on a weekday that is not an NYSE holiday in the table."""
    return d.weekday() < 5 and d not in calendar()["holidays"]


def close_min(d):
    """Core-session close of day `d` in minutes after midnight ET (13:00 on the table's early-close days, else 16:00);
    None when the market is closed all day (weekend or holiday)."""
    if not is_trading_day(d):
        return None
    return EARLY_CLOSE_MIN if d in calendar()["early"] else CLOSE_MIN


def market_hours(now=None):
    """The owner's market hours (owner 2026-11-16, https://discord.com/channels/1450000000012582912/1450000000855638016/1450000000864026624:
    no RemoteVPS restart or deploy in market hours, at least 1 h before the 09:30 open): 08:30 to the close ET (16:00,
    13:00 on early-close days) on an NYSE trading day. Weekends and NYSE holidays have none. No ET clock = market hours
    (fail closed). This is the one meaning of "market hours" and "market closed" in the fm tools."""
    t = _et(now)
    if t is None:
        return True
    c = close_min(t.date())
    return c is not None and PREOPEN_MIN <= t.hour * 60 + t.minute < c


def service_start_ok(now=None):
    """A service-deploy job may START only when its deploy cannot fall in market hours by itself (a start at 07:36 would
    reach its deploy after 08:30, review 11-16): any time on a day without a session (weekend, NYSE holiday), from the
    close (16:00, 13:00 on early-close days) to midnight on a trading day, and 00:00-04:00 on a trading day whose day
    before also had a session. The last rule was "except Monday" before the calendar (card flow-unblock-engine): the
    first trading morning after any closed day now waits until the close too. No ET clock = closed."""
    t = _et(now)
    if t is None:
        return False
    m, c = t.hour * 60 + t.minute, close_min(t.date())
    if c is None:
        return True  # weekend or NYSE holiday: no market hours today (owner 2026-11-26)
    if m >= c:
        return True
    return m < 4 * 60 and is_trading_day(t.date() - datetime.timedelta(days=1))


def window_open(name, now=None):
    """True while the named window is open; unknown names are never open (fail closed).
    remotevps-deploy = a service-deploy job may start (service_start_ok); market-closed = outside market_hours."""
    name = str(name or "").strip().lower()
    if name == "remotevps-deploy":
        return service_start_ok(now)
    if name == "market-closed":
        return not market_hours(now)
    return False


def window_closed(it, now=None):
    """True while the card's named `window` is closed (unknown names count as closed)."""
    w = str((it or {}).get("window") or "").strip().lower()
    if not w:
        return False
    return not window_open(w, now)


def task_file(it, fmdir):
    """The card's task file (one rule for fm-autogrind and fm-audit): its `task` field (relative = under fmdir), else
    tasks/<id>-task.md, tasks/<id>.md, else <id>-task.md in fmdir; None when none exists."""
    cands = []
    if (it or {}).get("task"):
        t = os.path.expanduser(str(it["task"]))
        cands.append(t if os.path.isabs(t) else os.path.join(fmdir, t))
    if (it or {}).get("id"):
        cands += [os.path.join(fmdir, "tasks", f"{it['id']}-task.md"), os.path.join(fmdir, "tasks", f"{it['id']}.md"),
                  os.path.join(fmdir, f"{it['id']}-task.md")]
    return next((p for p in cands if os.path.isfile(p)), None)


def next_window_open(name="remotevps-deploy", now=None):
    """ISO time (with offset) when the named window is next open: `now` itself when it is open now. A `--window`
    receipt is stored as this `until`, so every tool (and the TypeScript dashboard) reads one time field."""
    t0 = time.time() if now is None else now
    if window_open(name, t0):
        return (_et(t0) or datetime.datetime.fromtimestamp(t0, datetime.timezone.utc)).replace(microsecond=0).isoformat()
    t0 = (int(t0) // 900 + 1) * 900  # on the quarter hour, so the next opening is 16:00:00, not 16:07
    for k in range(0, 4 * 24 * 4 + 1):  # 15-minute steps, 4 days
        t = t0 + k * 900
        if window_open(name, t):
            et = _et(t)
            return (et or datetime.datetime.fromtimestamp(t, datetime.timezone.utc)).replace(microsecond=0).isoformat()
    return datetime.datetime.fromtimestamp(t0 + 4 * 86400, datetime.timezone.utc).replace(microsecond=0).isoformat()


def until_why(it):
    """Why the card's `until` hold exists (owner 2026-11-26, https://discord.com/channels/1450000000012582912/1450000000029360128/1450000001128267776:
    a "clears tomorrow" row must say why): the `untilWhy` field, else the note segment that names the until time,
    without URLs, cut to 160 characters. Empty when nothing says why."""
    # Trading cards show no note text (notes may carry money or sizes).
    vals = [str(it.get(k) or "").lower() for k in ("area", "stack")] + [str(t).lower() for t in (it.get("tags") or [])]
    if any(v.startswith(("trading", "vertex")) for v in vals):
        return ""
    why = str(it.get("untilWhy") or "").strip()
    if not why:
        u = str(it.get("until") or "")
        seg = next((x for x in str(it.get("n") or "").split(" | ") if u and u in x), "")
        why = re.sub(r"\s+", " ", re.sub(r"<?https?://\S+>?", "", seg)).strip()
    return why if len(why) <= 160 else why[:159].rstrip() + "…"


def time_gate(it, now=None):
    """The card's active time gate as a short reason, or None. now = epoch seconds."""
    if until_active(it, now):
        why = until_why(it)
        return f"waits until {it.get('until')}" + (f" ({why})" if why else "")
    if window_closed(it, now):
        return f"waits for the {it.get('window')} window"
    return None


# Card backlog-burndown-autodecide (owner 2026-11-20): a park or deferral note holds a card only for one of the six
# owner gates. The gate words are the bot's own (src/decider.ts GATE_WORDS), read from that file so the two cannot
# drift; the `trading` family is left out (it matches tickers and spread words in every Vertex research note; trading
# orders, arming and engine deploys keep their own fm-autogrind rules). Unreadable file = fail closed.
GATE_RISK = {"live-orders": "arming", "risk": "risk-settings", "money": "money", "security": "secrets",
             "deletion": "destructive", "paid-cost": "paid-cost"}
GATE_LABEL = {"live-orders": "arming and live orders", "risk": "risk settings and size caps", "money": "money movement",
              "security": "security, credentials and access", "deletion": "deleting data or repos",
              "paid-cost": "new paid costs"}
_GATE_WORDS = None


def _decider_path():
    here = os.path.dirname(os.path.realpath(__file__))
    return os.environ.get("FM_DECIDER_TS") or os.path.join(here, "..", "src", "ask", "decider.ts")


def gate_words():
    """[(kind, compiled regex)] from src/decider.ts GATE_WORDS without the trading family; None when unreadable."""
    global _GATE_WORDS
    if _GATE_WORDS is None:
        try:
            src = open(_decider_path(), encoding="utf-8").read()
            start = src.index("export const GATE_WORDS")
            blk = src[start:src.index("\n];", start) + 1]  # keep the last entry's newline
            # Entries counted by line (any form: a regex literal, a variable, new RegExp): an entry the literal pattern
            # cannot parse makes the counts differ, and the list counts as unreadable (fail closed; review r2).
            out, seen = [], re.findall(r'(?m)^\s*\[\s*"([\w-]+)"\s*,', blk)
            parsed = re.findall(r'\["([\w-]+)",\s*/(.*?)/([a-z]*)\],[ \t]*\n', blk)
            for kind, body, flags in parsed:
                if kind in GATE_RISK:
                    out.append((kind, re.compile(body, re.I if "i" in flags else 0)))
            # Every entry must parse (an entry the pattern misses would fail open): any gap = unreadable = fail closed.
            _GATE_WORDS = out if seen and len(parsed) == len(seen) and set(GATE_RISK) <= {k for k, _ in out} else []
        except (OSError, ValueError, re.error):
            _GATE_WORDS = []
    return _GATE_WORDS or None


def gate_in_text(text):
    """(kind, hit) for the first six-gate word in text, ("unknown", reason) when the word list cannot be read, else
    None."""
    words = gate_words()
    if words is None:
        return ("unknown", "gate word list unreadable (src/ask/decider.ts)")
    for kind, rx in words:
        m = rx.search(text or "")
        if m:
            return (kind, m.group(0))
    return None


def add_trading_days(d, n):
    """The NYSE trading day that is the n-th trading day after date `d` (n >= 1; n <= 0 = `d` itself). Uses the NYSE
    table (card flow-unblock-engine: ETA of a trading-days gate)."""
    while n > 0:
        d += datetime.timedelta(days=1)
        if is_trading_day(d):
            n -= 1
    return d


def trading_days_between(a, b):
    """Count of NYSE trading days d with a <= d <= b."""
    n, d = 0, a
    while d <= b:
        n += is_trading_day(d)
        d += datetime.timedelta(days=1)
    return n


def load_gate_kinds(path=None):
    """config/gate-kinds.json (card flow-unblock-engine): {"kinds": {kind: {...}}, "rules": {rule id: kind}}.
    Unreadable = {"kinds": {}, "rules": {}}: every rule then counts as kind stuck (fail closed)."""
    here = os.path.dirname(os.path.realpath(__file__))
    p = path or os.environ.get("FM_GATE_KINDS") or os.path.join(here, "..", "config", "gate-kinds.json")
    try:
        raw = json.load(open(p, encoding="utf-8"))
        kinds, rules = raw["kinds"], raw["rules"]
        if not isinstance(kinds, dict) or not isinstance(rules, dict) or any(k not in kinds for k in rules.values()):
            raise ValueError("bad gate-kinds table")
        return {"kinds": kinds, "rules": rules}
    except (OSError, ValueError, KeyError, TypeError):
        return {"kinds": {}, "rules": {}}


def gate_kind(rule_id, table=None):
    """(kind, clears) of a rule id; ("stuck", "heal") for an unknown id or table."""
    t = table or load_gate_kinds()
    k = t["rules"].get(rule_id)
    return (k, t["kinds"][k]["clears"]) if k else ("stuck", "heal")


def has_errand_tag(it):
    """An owner-manual/macos-manual tag, in any state. Not the `owner` field: fm_orphans and fm_prguard also set that on
    cards that wait for an owner decision (card autoclear-errand-no-gate-menu)."""
    return any(str(t).lower() in ("owner-manual", "macos-manual") for t in (it.get("tags") or []))


# A `risk` that names a real owner decision (AGENTS.md owner gates). Used by fm and fm-autoclear R20.
OWNER_GATE_RISKS = frozenset({"arming", "orders", "risk-settings", "money", "secrets", "destructive", "paid-cost"})


def is_errand_step(it):
    """An errand tag and no gate risk (card autoclear-errand-no-gate-menu): the owner step needs no gate menu and no
    menu link, in any state. fm set/add and fm-autoclear R20 use this one rule, so a real gate keeps its menu."""
    return has_errand_tag(it) and str(it.get("risk") or "").strip().lower() not in OWNER_GATE_RISKS


def is_owner_errand(it):
    """Card owner-gate-false-positives-1127: a parked card the owner does himself (`owner` field set, or an
    owner-manual/macos-manual tag). Its `action` is the owner's own step, not a decision, so it needs no menu link:
    fm action accepts it without q and fm-autoclear R18 keeps it. The dashboard shows it as "👤 your errand"."""
    return it.get("s") in ("backlog", "planned", "partial", "blocked") and (
        it.get("owner") in (True, "true", "1", 1) or has_errand_tag(it))


def is_unit_tag(tag):
    """Canonical check (card fix-queued-already-running-limbo): True when a card `job` tag names a systemd or
    RemoteVPS service/timer rather than a terminal pane."""
    s = str(tag or "").strip().lower()
    return bool(s) and (s.endswith((".service", ".timer")) or s.startswith("remotevps:"))


def split_job_tags(raw):
    """Normalize a card `job` field (str, list, or None) into `(pane_tags, unit_tags)`, preserving order."""
    if raw is None:
        items = []
    elif isinstance(raw, list):
        items = raw
    else:
        items = str(raw).split(",")
    pane_tags, unit_tags = [], []
    for entry in items:
        for part in (str(entry).split(",") if isinstance(entry, str) else [str(entry)]):
            t = part.strip()
            if not t:
                continue
            if is_unit_tag(t):
                if t not in unit_tags:
                    unit_tags.append(t)
            else:
                if t not in pane_tags:
                    pane_tags.append(t)
    return pane_tags, unit_tags
