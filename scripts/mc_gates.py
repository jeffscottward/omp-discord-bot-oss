"""mc_gates: one meaning for card time gates and the shared risk words (card fm-stuck-states-forensic, 2026-11-19).

Used by mc (kit/bin/mc), mc-autogrind and mc-audit (kit/bin/mc_gates.py is a symlink to this file). Before this module
the tools disagreed: mc-autoclear, mc why and src/blockers.ts treated a past `until` as expired, while mc-autogrind and
mc-audit held a card for as long as `until` was set at all, so a card whose wait had passed never started (RC2).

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
import hashlib
import json
import math
import os
import re
import sys
import time
import unicodedata

_HERE = os.path.dirname(os.path.realpath(__file__))
if _HERE not in sys.path:
    sys.path.append(_HERE)
# At load time: a later import can find the mc_decisions of another release (the installed mc-spawn puts its own folder first).
try:
    import mc_decisions  # noqa: E402
except ImportError:  # the dashboard builder can hold a copy of this file alone; it asks for no refusals
    mc_decisions = None

WINDOWS = ("remotevps-deploy", "market-closed")

# Risk words (kit/bin/mc `mc field <id> risk`, mc add --risk, task `Risk:` lines). DANGEROUS values always skip in
# mc-autogrind and can be lowered to a safe value only by an owner answer (mc field ... --owner-answer <message url>).
RISKS = ("code", "research", "service-deploy", "ingest-install", "kb-build", "orders", "arming", "engine-deploy", "secrets",
         "destructive", "risk-settings", "money", "paid-cost", "unknown")
# Card backlog-burndown-autodecide (owner six gates, 2026-11-19): every owner gate has a risk value, so a kept card names
# its gate in `risk`: arming and live orders = orders|arming, risk settings and size caps = risk-settings, money
# movement = money, security/credentials/access = secrets, deleting data or repos = destructive, new paid costs =
# paid-cost. A park or deferral note alone no longer holds a card (mc-autogrind skip_reason).
DANGEROUS = ("orders", "arming", "engine-deploy", "secrets", "destructive", "risk-settings", "money", "paid-cost")
SAFE = ("code", "research")
# Card fm-isolate-rig-ingest-profile (owner 2026-11-26): values that give the job more than the autogrind sandbox
# (mc_isolate RISK_PROFILES: service-deploy keeps ssh remotevps; ingest-install also the OpenBB ingest key). They rank
# above code/research, so a task `Risk:` line can raise to them, and only an owner answer lowers them to a safe value.
# service-deploy ranks above ingest-install (it has the market-hours window): when the card field and the task line
# name different elevated values, service-deploy wins, and only the owner swaps service-deploy for ingest-install.
ELEVATED = ("service-deploy", "ingest-install")
# Task file `Risk:` header (first 20 lines): plain, indented, bold or backticked (mc-autogrind, mc-spawn).
TASK_RISK_RE = re.compile(r"(?im)^[ \t]*\**risk\**[ \t]*:[ \t]*\**[ \t]*`?([a-z-]+)`?[ \t]*$")


def risk_rank(v):
    """3 = dangerous, 2.5 = service-deploy, 2 = ingest-install, 1 = kb-build, 0 = code/research/none."""
    v = str(v or "").lower()
    return 3 if v in DANGEROUS else 2.5 if v == "service-deploy" else 2 if v in ELEVATED else 1 if v == "kb-build" else 0


# Card fm-isolate-rig-ingest-profile gap (b) (2026-11-26, vertex-openbb-rig-cme-futures-oi-install/restart-2-sandboxed.md):
# a blocked receipt with no owner link was resumed after 15 min although it said "do not let autogrind start it"; the
# restart ran in the same sandbox and hit the same block. A blocked receipt whose summary names such a stop, or a
# sandbox block (it does not clear by waiting), is no transient block: mc-autogrind does not auto-resume it and
# mc-audit does not count it as one.
NO_AUTO_RESUME = re.compile(
    r"\b(?:do not|don['’]?t|never)\s+(?:let\s+)?(?:(?:fm|mc)-)?autogrind\s+(?:re-?)?(?:start|resume|run|pick)"
    r"|\bno\s+auto-?resume\b"
    r"|\b(?:fm|mc)-isolate\s*\(profile="
    r"|\b(?:blocked|refused|masked)\s+by\s+the\s+(?:job\s+)?(?:sandbox|(?:fm|mc)-isolate)\b"
    r"|--isolate\s+off\b",
    re.I)


# Card blocked-receipt-structured-autoresume (2026-11-27): shared receipt CI/external, outside-sandbox, and structured
# time-gate helpers used by mc-autoclear, mc-autogrind, mc-audit, and mc-unblock.
RECEIPT_CI_OR_EXT_RE = re.compile(
    r"\bwaiting\s+on\s+CI\b|\bgh\s+pr\s+checks\b|⛔\s*External\b|\bexternal\s+dependency\b",
    re.I,
)
_SINGLE_QUOTED_RE = re.compile(r"(?<!\w)'[^'\n]{4,}'(?!\w)")
_HOST_RUN_WORDS = (
    r"--isolate(?:=|\s+)off(?![\w-])"
    r"|\b(?:needs?|requires?|must\s+run|host-level)\s+(?:an?\s+)?(?:\w+\s+){0,2}?\(?isolate-off\)?(?![\w-])"
    r"|\b(?:fm|mc)-push-broker:?\s+refused\b"
    r"|\b(?:empty|missing|outside|not\s+in|refused|blocked)\b[^.\n;]{0,40}\b(?:FM|MC)_ISOLATE_BROKERED_CHECKOUTS\b"
    r"|\b(?:needs?|requires?|must\s+run|start(?:ed)?|run(?:ning)?)\s+(?:an?\s+)?(?:unsandboxed|unisolated|non[-\s]?isolated|non[-\s]?sandboxed)\b"
    r"|\b(?:do\s+not|don['\u2019]?t)\s+auto[-\s]?start(?:\s+[\w-]+){0,2}?\s+in\s+(?:the\s+)?(?:job\s+)?sandbox\s+again\b"
    r"|\boutside\s+(?:the\s+)?(?:job\s+sandbox|(?:fm|mc)-isolate)\b"
)
# Card autogrind-outside-the-sandbox-wording: in a receipt, a bare "the sandbox" is the job sandbox. "The Boat sandbox" is
# not: a start on the rig already leaves it. A card note can hold the owner's own answer ("A session outside the sandbox
# does the check"), and the step text of a menu decides what his yes covers (mc_releasable.host_step), so both read
# HOST_RUN_WORDS_RE, without the bare words.
RECEIPT_ISOLATE_OFF_RE = re.compile(r"(?i)(?:" + _HOST_RUN_WORDS + r"|\boutside\s+(?:of\s+)?(?:the|this)\s+(?:job\s+)?sandbox\b(?!-))")
HOST_RUN_WORDS_RE = re.compile(r"(?i)(?:" + _HOST_RUN_WORDS + r")")
_NOTE_SANDBOX_TAG_RE = re.compile(r"\[waits\s+for\s+host\s+run\s+outside\s+sandbox\]", re.I)
ISOLATE_OFF_TRACE_MSG = "Chief starts it outside the sandbox: mc-spawn --isolate service-deploy|off"
# Card autogrind-skip-isolate-off (2026-11-27) + autogrind-skip-root-system-paths (2026-11-28): cards needing --isolate off,
# unsandboxed execution, root execution, host system-level paths (/etc/tmpfiles.d, /etc/systemd/system), host write access,
# or paths mounted read-only inside mc-isolate skip bwrap auto-start (card autogrind-skip-host-write-access-notes, 2026-12-01).
ISOLATE_OFF_NOTE = re.compile(
    r"(?i)(?:--isolate(?:=|\s+)off(?![\w-])|\b(?:needs?|requires?|must\s+run)\s+(?:an?\s+)?(?:unsandboxed|unisolated)\b|"
    r"(?:\b(?:run|runs?|running|ran)\s+(?:as\s+(?:the\s+)?)?root\b|\b(?:needs?|requires?|must\s+run\s+as)\s+(?:the\s+)?root\b(?![\s-]+causes?\b)|"
    r"\b(?:as\s+the\s+root\s+user|requires?\s+root\s+(?:privileges?|access))\b)|"
    r"/etc/tmpfiles\.d|/etc/systemd/system|"
    r"(?<!\bno )(?<!\bwithout )\bhost\s+write\s+access\b|"
    r"\bread[-\s]only\s+(?:in|inside)\s+(?:the\s+)?(?:(?:fm|mc)-isolate|job\s+sandbox)\b)"
)
HOST_ROOT_SYSTEM_RE = re.compile(
    r"(?i)(?:\b(?:run|runs?|running|ran)\s+(?:as\s+(?:the\s+)?)?root\b|\b(?:needs?|requires?|must\s+run\s+as)\s+(?:the\s+)?root\b(?![\s-]+causes?\b)|"
    r"\b(?:as\s+the\s+root\s+user|requires?\s+root\s+(?:privileges?|access))\b|"
    r"/etc/tmpfiles\.d|/etc/systemd/system|systemd\s+system\s+units?)"
)
HOST_ONLY_RIGNEED = re.compile(
    r"(?i)(?:harness-tick|systemd\s+(?:--)?user\s+units?|user\s+systemd\s+units?|systemctl\s+--user|"
    r"bin/tick-install|(?<![\w-])(?:tick|bot)-install(?![\w-])|"
    r"\broot\b|/etc/tmpfiles\.d|/etc/systemd/system|systemd\s+system\s+units?)"
)
HOST_ONLY_TITLE = re.compile(r"(?i)^\W*host\s+(?:tick|bot)-install(?![\w-])")
AGENT_STEP_JOB_SANDBOX = re.compile(r"(?i)(?:\boutside\s+(?:the\s+)?(?:job\s+sandbox|(?:fm|mc)-isolate)\b|\[waits\s+for\s+host\s+run\s+outside\s+sandbox\])")
# Card autogrind-host-rig-taskwriter (2026-11-29): no mc-isolate profile reaches the Mac (mc_isolate.MAC_HOST_PAT strips
# omarchy-mac/mac-dev from every isolated job, owner decision bwrap-harden-review-4), and Boat has no ssh at all. A card
# that must change the Mac too ("both hosts", "Mac over ssh", `ssh omarchy-mac`) needs an unsandboxed host run:
# Chief starts it (mc-spawn --isolate off). Card lessons-calendar-checklist-job failed 4 times without this rule.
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
LESSONS_NAMES = ("agent-style", "auth-herdr", "browser", "context-mode", "desktop", "dev-practice", "discord-chief",
                 "egm", "email", "fun", "machines", "model-prompting", "network-sharing", "notifications", "rig-ops",
                 "trading", "wispr-clipboard")
_LESSONS_FILE = (r"(?:(?<=lessons/)|(?<![\w/.-]))(?:" + "|".join(sorted(LESSONS_NAMES, key=len, reverse=True))
                 + r")\.md\b")
LESSONS_EDIT_RE = re.compile(r"(?im)" + _ORDER + _DO_EDIT + _SENT + r"{0,80}?\blessons\b" + _SENT + r"{0,80}?" + _LESSONS_FILE
                             + r"|" + _ORDER + _DO_EDIT + _SENT + r"{0,60}?\blessons/" + _LESSONS_FILE)
# An ordered edit of a rig home path ("Update ~/.config/waybar/config.jsonc"; not "host install writes ~/.local/bin").
# Same window as mc-autogrind HOST_RO_EDIT; the path is checked by sandbox_writable.
HOME_EDIT_RE = re.compile(
    r"(?im)" + _ORDER + _DO_EDIT +
    r"(?:(?!\b(?:read|reads|reading|run|runs|then|call|calls|check|see|from)\b)(?:\.(?=[\w/])|[^.\n;,])){0,40}?"
    r"(?<![\w/~.-])(?:~|\$HOME|/home/[\w.-]+)/([^\s`'\"<>()\[\],;]+)")


def sandbox_writable(rel):
    """True when the job sandbox (mc-isolate) can write ~/<rel>: under mc_isolate.HOME_RW_RELS and not made read-only
    again (HOST_PROTECT_HOME_PATHS, HOME_RW_EXCEPT_RO_RELS)."""
    import fnmatch
    import mc_isolate
    import mc_rename
    rel = mc_rename.rewrite(str(rel or "").strip("/").rstrip(".:"), None)  # an old folder name is a link to the new folder

    def under(r):
        return fnmatch.fnmatch(rel, r) or fnmatch.fnmatch(rel, r + "/*")
    if any(under(r) for r in mc_isolate.HOST_PROTECT_HOME_PATHS + mc_isolate.HOME_RW_EXCEPT_RO_RELS):
        return False
    return any(under(r) for r in mc_isolate.HOME_RW_RELS)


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
    Read from the card text (mac_need_text) plus the task text; used by mc-autogrind skip_reason and the Start press."""
    card_text = mac_need_text(c)
    text = card_text + "\n" + _SINGLE_QUOTED_RE.sub(" ¦ ", _ABOUT_CARDS_RE.sub(" ¦ ", task_text or ""))
    cut = _NO_EDIT_RE.sub(" ¦ ", text)
    if LESSONS_EDIT_RE.search(cut):
        return "edits a read-only host path in the job sandbox (~/.omp/agent/lessons, AGENTS.md, ...; Chief starts it)"
    if CODE_WORDS_RE.search(mac_need_text(c, include_rigneed=False)):
        return None
    ro = home_edit_ro(text)
    return f"edits {ro}, which the job sandbox cannot write (Chief starts it)" if ro else None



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
    """True when `value` is an ISO date or date-time that until_active can read (mc field refuses other values)."""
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
    """True when a blocked receipt asks for a host run outside the job sandbox (--isolate off / mc-isolate)."""
    if not isinstance(rec, dict) or rec.get("result") != "blocked":
        return False
    summ = _SINGLE_QUOTED_RE.sub(" ¦ ", str(rec.get("summary") or ""))
    return bool(RECEIPT_ISOLATE_OFF_RE.search(summ))


def note_needs_isolate_off(note):
    """True when an unquoted card note marks an outside-sandbox host-run hold."""
    clean = _SINGLE_QUOTED_RE.sub(" ¦ ", str(note or ""))
    return bool(_NOTE_SANDBOX_TAG_RE.search(clean) or HOST_RUN_WORDS_RE.search(clean) or ISOLATE_OFF_NOTE.search(clean))


# Card autogrind-desktop-job-sandbox: what an owner menu says about this access; his yes covers it only when the menu said so.
DESKTOP_NEED = "it needs the signed-in Chrome or the desktop"
_DESKTOP_SAID = re.compile(r"(?m)^What it uses on the rig: (?:.*; )?" + DESKTOP_NEED + r"\.$")


def card_needs_desktop(c, task_text=""):
    """The words with which card c or its task header declares a need for the signed-in Chrome or the desktop, else None
    (mc_boat.hidden_desktop_need). An owner menu names this access; card_needs_beyond_relay decides the hold."""
    return _desktop_need(c, task_text)


# Card sandbox-relay-hold-release: the hold text of card_needs_beyond_relay (mc-autogrind, the mc-spawn queue).
BEYOND_RELAY_HOLD = "needs the desktop, or more of the signed-in Chrome than its tabs, or pays, deletes or uses a login there"
_PLAN = r"(?:paid|annual|yearly|monthly|pro|premium|plus|business|team|enterprise)"
# What stays with the owner in the signed-in Chrome: money, deletion, credentials. Broad on purpose: a wrong hit only keeps the
# owner menu.
_ACTS = (
    r"[$€£]\s?\d|\b\d[\d.,]{0,12}\s?(?:dollars?|bucks|usd|euros?|eur|gbp)\b|\b(?:pay(?:s|ing)?|payments?|(?:credit|debit|saved|gift) cards?|money(?! movement)"
    r"|buy(?:s|ing)?|purchas(?:e|es|ing)|subscrib(?:e|es|ing)|donat\w+|renew\w*|top(?:ping)?[- ]?up|wire|withdraw\w*|deposit\w*|refund\w*|transfer\w*"
    r"|shopping|cart|(?:start|activate)\s+(?:an?|the|his)\s+(?:paid|pro|premium)|venmo|paypal|zelle|amex|mastercard|charg(?:e|es|ing)\s+(?:his|the|my|it)"
    r"|(?:complete|finish|submit)\s+(?:the\s+)?check-?out|check-?out (?:page|form)|(?:go|goes|going|proceed)\s+to\s+(?:the\s+)?check-?out"
    r"|(?:order|book|reserve)\s+(?:an?|the|another|some|two|three|\d+|me|us|him|it|them)|(?:upgrade|switch)\s+(?:[\w'’-]+\s+){0,3}?to\s+(?:the\s+)?" + _PLAN +
    r"|(?:sign(?:ing)?[- ]?up\s+for|get|choose|pick|select|take)\s+(?:an?|the|his)\s+" + _PLAN + r"\s+(?:plan|tier|subscription|version|membership)"
    r"|add\s+(?:\w+\s+){0,2}credits|(?:settle|approve)\s+(?:\w+\s+){0,3}(?:invoices?|bills?)|\d[\d.,]{0,12}\s?(?:btc|eth|usdc)"
    r"|(?:plac(?:e|es|ing)|submit)\s+(?:an?|the|his|this|two|three|\d+)\s+(?:\w+\s+)?(?:orders?|bids?)|bids?\s+on|upgrade\s+(?:to|the|his)\s+(?:\w+\s+){0,3}(?:plan|account|subscription)"
    r"|delet(?:e|es|ing)|eras(?:e|es|ing)|permanently|deactivat(?:e|es|ing)|empt(?:y|ies|ying)\s+(?:the|his)\s+(?:trash|bin|mailbox|inbox)"
    r"|clos(?:e|es|ing)\s+(?:the|his|my|this)\s+(?:\w+\s+){0,3}account"
    r"|(?:type|enter|use|with|fill in|copy|paste|submit|get|create|rotate|generate)\s+(?:[\w'’-]+\s+){0,3}?"
    r"(?:passwords?|passcodes?|otps?|(?:login|verification|one-time|security|2fa|recovery) codes?|api[- ]?keys?|(?:access|api) tokens?))\b")
# "Order toner on Amazon": a verb at the start of a clause, not "order status" or "book list".
_ORDERS = r"(?:order|book|reserve)\s+(?!(?:of|by|in|is|to|status|history|numbers?|path|page|list|ids?|book)\b)\w"
_OWNER_ACT = re.compile(_ACTS + r"|(?:^[ \t>*#-]{0,8}(?:\[[ xX]\]\s|\d{1,3}[.)]\s)?|[.,;:]\s|\b(?:then|and|to)\s)" + _ORDERS, re.I | re.M)
# A denial counts only when the act follows it directly ("do not pay", "never make a payment"): "no API to pay it" is no denial.
# An exception or a limit ("nothing except", "unless") is no denial either.
_NO_OWNER_ACT = re.compile(
    r"https?://\S+|" + re.escape(BEYOND_RELAY_HOLD) +
    r"|\b(?:no|not|never|without|don['’]t)[ \t]+(?![^.,;:!?|/\n()–—→]{0,80}\b(?:except|unless|other than|more than|before|instead)\b)"
    r"(?=(?:(?:make|send|add|do)\s+)?(?:(?:an?|any|the)\s+)?(?:" + _ACTS + "|" + _ORDERS + r"))"
    r"(?:(?!\b(?:but|so|then|and|which|until|already|to|by)\b|\s-\s)[^.,;:!?|/\n()–—→])*", re.I)


def card_needs_beyond_relay(c, task_text=""):
    """card_needs_desktop without a need that the browser relay covers: the sandbox reaches the tabs of the signed-in Chrome
    through it, in each profile. The rest needs a start outside the sandbox. A card whose text names a payment, a deletion or a
    credential (_OWNER_ACT) stays in the rest: the owner answers its menu first."""
    words = _desktop_need(c, task_text, relay=True)
    if words or not card_needs_desktop(c, task_text):
        return words
    text = "\n".join(str(c.get(k) or "") for k in ("t", "n", "rigNeed", "host", "boat")) + "\n" + str(task_text or "")
    act = _OWNER_ACT.search(_NO_OWNER_ACT.sub(" ¦ ", text))
    return act.group(0) if act else None


def _desktop_need(c, task_text, relay=False):
    if not isinstance(c, dict) or not (any(c.get(k) for k in ("rigNeed", "host", "boat")) or "host" in str(task_text or "").lower()):
        return None
    try:
        import mc_boat
    except ImportError:  # a copy of this file alone
        return None
    return mc_boat.hidden_desktop_need(c, str(task_text or ""), relay=relay)


def card_needs_isolate_off(c, rec=None):
    """True when card c requires an unsandboxed host run (--isolate off) or host system/root paths."""
    if not isinstance(c, dict):
        return False
    risk = str(c.get("risk") or "").strip().lower()
    autostart = str(c.get("autostart") or "").strip().lower() in ("1", "true", "yes", "on")
    elevated = False
    if risk in ("service-deploy", "ingest-install"):
        try:
            import mc_release_store
            elevated = mc_release_store.card_profile_released(c, risk)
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
    if card_needs_mac(c) or card_needs_beyond_relay(c):  # no sandbox profile, elevated or not, reaches the Mac or the desktop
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


def _active_receipt(card, rec, result):
    """`rec` when it is a `result` receipt of `card` and not strictly older than numeric card['receipt'], else None."""
    if not isinstance(card, dict) or not isinstance(rec, dict) or rec.get("result") != result:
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


def active_blocked_receipt(card, rec):
    """Return `rec` when it is the active blocked receipt for `card` (matching card id and not strictly older than
    numeric card['receipt']), else None."""
    return _active_receipt(card, rec, "blocked")


# Written when the LAST job or start left no receipt (mc-spawn, mc-autoclear R5/R8/R12, mc-audit F2/F3 and JEV), some of them
# behind the note of an earlier receipt.
_NO_RECEIPT_MARK = re.compile(r"^\W*mc-spawn\b|\[(?:job (?:ended|stopped); no receipt|job stopped; queued|JEV: job stopped|job ended without a report|silent \d+ min; no receipt"
                              r"|running with no job|job was the always-on)\b", re.I)


def failed_receipt(card, rec):
    """Return `rec` when the last job of `card` ended with this failed receipt, else None. chief/receipts/<card>.json keeps the
    receipt of an earlier job, so a "needs check" in the note must come from that receipt (mc-autoclear R11 text) and not from
    a later start or job that broke (mc-spawn, its queue, mc-stallheal, mc-autoclear R5/R8). A stop ("⏹️ Stopped") changes
    nothing: a stopped card is not started again because of it."""
    rec, note = _active_receipt(card, rec, "failed"), str((card or {}).get("n") or "")
    if rec is None or _NO_RECEIPT_MARK.search(note):
        return None
    return rec if "🧾 Receipt failed" in note or not re.search(r"needs check", note, re.I) else None


MEDIC_ENDED = "Desktop Medic ended this incident with a failed receipt; a new crash starts a new job"


def medic_ended(card, rec):
    """True for a Desktop Medic incident card that its job ended with a failed receipt (card audit-medic-failed-restart).
    Desktop Medic (self-healing-harness src/desktop-medic) counts its own attempts and starts the job of a new crash itself, so
    no scheduler starts the card again. Only `partial`: a card that Desktop Medic, Chief or the owner moved on is a normal card.
    Incident cards have the id medic-<host>-...; follow-up cards for a developer have the tag too, and they stay normal."""
    if not isinstance(card, dict) or card.get("s") != "partial" or card.get("queued"):
        return False
    tags = card.get("tags")
    tags = tags if isinstance(tags, list) else re.split(r"[\s,]+", str(tags or ""))
    return "desktop-medic" in tags and str(card.get("id") or "").startswith("medic-") and failed_receipt(card, rec) is not None


CI_FRESH_S = 1800  # ci_watch reads each PR about every minute; an older read means that it no longer watches this wait
CI_STUCK_S = 3600  # nobody could read this CI for so long (mc-spawn alerts at the same time: 4 x CI_ALERT_S)
CI_WAIT_MAX_S = 12 * 3600  # a CI that hangs in "pending" gets no alert; the longest real wait was 7.7 h (2026-12-28)


def ci_ledger(path):
    """mc-spawn's CI-wait ledger ci-wait.json (read-only; mc-spawn replaces the file atomically):
    {"<card>:<receipt tsMs>": record}. A missing or unreadable file = {}."""
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError, RecursionError):
        return {}
    return d if isinstance(d, dict) else {}


def ci_wait_pr(card, rec, ledger, now):
    """The PR number while the card only waits on CI and mc-spawn ci_watch watches it (it resumes the card), else None
    (card idle-skip-ci-wait). ci_watch writes a record only for a blocked "waiting on CI" receipt. None = nobody resumes
    the card soon, so the usual idle rules apply: no record of the current receipt, CI ended (`ciDone`), no PR to watch
    (`cannot`), an owner answer that nobody took yet (`queued`), or a wait past one of the limits above. `alertedStuck` is
    not read: it stays after the CI is readable again."""
    rec = active_blocked_receipt(card, rec) if not card.get("queued") else None
    led = (ledger or {}).get(f"{card.get('id')}:{rec.get('tsMs')}") if rec else None
    if not isinstance(led, dict) or led.get("ci") not in ("pending", "unknown") or led.get("ciDone") or led.get("cannot"):
        return None
    try:
        since = lambda k: now - float(led.get(k) or 0) / 1000
        watched = (abs(since("checked")) < CI_FRESH_S and (not led.get("stuck") or since("stuck") < CI_STUCK_S)
                   and min(since("first"), since("heldAt")) < CI_WAIT_MAX_S)
    except (TypeError, ValueError):
        return None
    return led.get("pr") if watched else None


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
    return os.environ.get("MC_NYSE_CALENDAR") or os.path.join(here, "..", "config", "nyse-calendar.json")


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
    """The owner's market hours (owner 2026-11-16, https://discord.com/channels/1450000000033554432/1450000000889192448/1450000000897581056:
    no RemoteVPS restart or deploy in market hours, at least 1 h before the 09:30 open): 08:30 to the close ET (16:00,
    13:00 on early-close days) on an NYSE trading day. Weekends and NYSE holidays have none. No ET clock = market hours
    (fail closed). This is the one meaning of "market hours" and "market closed" in the mc tools."""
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


def task_file(it, mcdir):
    """The card's task file (one rule for mc-autogrind and mc-audit): its `task` field (relative = under mcdir), else
    tasks/<id>-task.md, tasks/<id>.md, else <id>-task.md in mcdir; None when none exists."""
    cands = []
    if (it or {}).get("task"):
        t = os.path.expanduser(str(it["task"]))
        cands.append(t if os.path.isabs(t) else os.path.join(mcdir, t))
    if (it or {}).get("id"):
        cands += [os.path.join(mcdir, "tasks", f"{it['id']}-task.md"), os.path.join(mcdir, "tasks", f"{it['id']}.md"),
                  os.path.join(mcdir, f"{it['id']}-task.md")]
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
    """Why the card's `until` hold exists (owner 2026-11-26, https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001161822208:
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
# orders, arming and engine deploys keep their own mc-autogrind rules). Unreadable file = fail closed.
GATE_RISK = {"live-orders": "arming", "risk": "risk-settings", "money": "money", "security": "secrets",
             "deletion": "destructive", "paid-cost": "paid-cost", "database": "destructive"}
GATE_LABEL = {"live-orders": "arming and live orders", "risk": "risk settings and size caps", "money": "money movement",
              "security": "security, credentials and access", "deletion": "deleting data or repos",
              "paid-cost": "new paid costs", "trading": "a trading position or order (arming, live orders, risk)",
              "harness": "harness and agent-behavior changes", "database": "changing the production database",
              "title-order": "an order to a title company (real estate)"}
_GATE_WORDS = None

# Card gr-no-trading-gates (owner 2026-12-31, https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001757413376):
# the trading gates (orders, arming, risk settings, engine deploy) are not for Example Org work. Its phone "calls" and a site that
# "goes live" are no trades. Money, paid cost, secrets, deletion, database, harness, errand, date and blocker gates stay.
TRADING_RISKS = frozenset({"orders", "arming", "engine-deploy", "risk-settings"})
_EXAMPLE_ORG_ID = re.compile(r"(?i)^(?:gr|example-org)-")
# The org names are those of mc_pr_owners; a test compares them (the dashboard builder can hold a copy of this file alone).
_EXAMPLE_ORG_REPO = re.compile(r"(?i)(?:^|[/:])(?:example-org|glenn?rossai)(?:/|$)")
_TRADING_REPO = re.compile(r"(?i)(?:^|[^a-z0-9])trading(?:[^a-z0-9]|$)|\bvertex")
_TRADING_TAG = re.compile(r"#?(?:trading|vertex|orders|arming|ibkr)")
_TASK_REPO_LINE = re.compile(r"(?im)^[ \t]*(?:[-*+][ \t]+)?\**repos?\**[ \t]*:\**(.+)$")


def _work_facts(it, task_text, stack):
    """(card ID, stack and area names, repo fields, Repo: lines, trading?) of a card. trading = a trading or Vertex stack, area, tag,
    ID or repo (any `Repo:` line of the task file)."""
    many = lambda v: [str(x).strip().lower() for x in (v if isinstance(v, (list, tuple)) else re.split(r"[\[\]\s,'\"]+", str(v or ""))) if str(x).strip()]
    cid = str(it.get("id") or "").strip().lower()
    names = [*many(it.get("stack")), *many(stack), *(a.split(":", 1)[0].strip() for a in many(it.get("area")))]
    fields, lines = [*many(it.get("repo")), *many(it.get("cwd"))], _TASK_REPO_LINE.findall(task_text or "")
    trading = any(re.match(r"trading|vertex", x) for x in names) or any(_TRADING_TAG.match(x) for x in many(it.get("tags"))) \
        or cid.startswith("trading-") or re.search(r"(?:^|-)vertex(?:-|$)", cid) or _TRADING_REPO.search("\n".join([*fields, *lines]))
    return cid, names, fields, lines, bool(trading)


def is_example_org(it, task_text="", stack=None):
    """True when card `it` is Example Org work: its stack or area, its ID, or its repo (card fields, else the first word of the
    first `Repo:` line of the task file). Never for a card with a trading or Vertex stack, area, tag, ID or repo (any `Repo:`
    line). The title, the note and the task steps never decide. `stack` = the stack that mc-autogrind found for the card."""
    cid, names, fields, lines, trading = _work_facts(it or {}, task_text, stack)
    if trading:
        return False
    repos = fields or [x.strip("`*,;()") for x in " ".join(lines[:1]).split()[:1]]
    return "example-org" in names or bool(_EXAMPLE_ORG_ID.match(cid)) or bool(repos and all(_EXAMPLE_ORG_REPO.search(x) for x in repos))


_REMOTEVPS = re.compile(r"(?i)quant[-_\s]?vps|vertex-(?:history|web)\b")  # no \b in front: JSON writes a line break as "\\n"


def trading_exempt(it, task_text="", stack=None):
    """The trading gates that do not apply to card `it`: mc-autogrind rule IDs and `risk` values of TRADING_RISKS. Empty for a card
    that is no Example Org work. RemoteVPS runs the live trading engines, so the engine deploy gate stays when the card names it."""
    if not is_example_org(it, task_text, stack):
        return frozenset()
    named = _REMOTEVPS.search(json.dumps(it, ensure_ascii=False, default=str) + "\n" + (task_text or ""))  # any field: a list of fields missed some twice
    return TRADING_RISKS - {"engine-deploy"} if named else TRADING_RISKS


# Card mc-trading-limits-vertex-only (owner 2026-12-31, https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001761607680):
# the limits block ("never arm trading ...") goes only to trading work and to jobs that cannot be classified.
_LIVE_TRADING = re.compile(_REMOTEVPS.pattern + r"|(?<![a-z])(?:ibkr|ib[-_ ]?gateway|market-watch-|nautilus|order[-_ ]bridge|exec[-_ ]node)")
_ANY_RISK_LINE = re.compile(r"(?im)^[^\w\n]*(?:\d+[.)][^\w\n]*)?risk[^\w\n:|]*[:|](.*)$")  # more forms than TASK_RISK_RE: a missed line would drop the block
# The header of an mc-autogrind brief (fixed text about RemoteVPS), also of the copy in a Boat or Mac resume file.
_BRIEF_HEAD = re.compile(r"(?m)(?:\A|^## Original task\n+)(?=# Auto-started: )")
_NO_TOPIC = ("", "chief", "firstmate", "general")  # old-name-ok: old stack name


def limits_apply(it, task_text="", stack=None, folder=""):
    """(yes, why): does the job get the trading limits block? `it` = the card, or {} for a job without one; `stack` = the stack
    mc-spawn picked (it can be a guess, so it counts as a trading stack only); `folder` = the main checkout the job works on."""
    it, text = it or {}, task_text or ""
    for m in reversed(list(_BRIEF_HEAD.finditer(text))[:4]):  # a job has one brief and at most a few copies of it
        end = text.find("\n---\n", m.end())
        text = text if end == -1 else text[:m.end()] + text[end + 5:]
    tools = _text_tools()
    if tools:  # template lines name RemoteVPS and trading tags in every task file
        text = tools[0].strip_template_text(text, str(it.get("id") or ""))
    if _work_facts(it, text, stack)[-1] or "ai-trade-hawk" in _work_facts(it, "", stack)[1] or _TRADING_REPO.search(folder or ""):
        return True, "trading work (stack, area, tag, ID or repository)"
    glen = is_example_org(it, text) or bool(_EXAMPLE_ORG_REPO.search(folder or ""))
    card = re.sub(r"\\[nrt]", "\n", json.dumps(it, ensure_ascii=False, default=str))  # JSON writes a line break as "\\n"
    live = (_REMOTEVPS if glen else _LIVE_TRADING).search(card + "\n" + text)  # Example Org: the same exception as trading_exempt
    if live:
        return True, f"names a live trading host or service ({live.group(0)})"
    risks = {str(it.get("risk") or "").strip().lower(), *re.findall(r"[a-z-]+", " ".join(_ANY_RISK_LINE.findall(text)).lower())}
    if not glen and risks & TRADING_RISKS:
        return True, f"trading risk ({', '.join(sorted(risks & TRADING_RISKS))})"
    if glen:
        return False, "Example Org work"
    topics = [str(x or "").split(":", 1)[0].strip().lower() for v in (it.get("stack"), it.get("area")) for x in (v if isinstance(v, (list, tuple)) else [v])]
    own = [x for x in topics if x not in _NO_TOPIC]
    return (False, f"{own[0]} work") if own else (True, "job not classified: the card has no stack or area")


# Turning on real calls, texts or emails to the public stays the owner's tap (same owner message).
PUBLIC_CONTACT_LABEL = "turning on real calls, texts or emails to the public"
_PUBLIC_CONTACT = re.compile(r"(?i)\b(?:\w*call(?:s|ed|ers?|ing|[- ]?backs?)?|\w*dial\w*|phon(?:e|es|ed|ing)|voice\w*|mitch|retell|outbound|text(?:s|ed|ing)?"
                             r"|sms|messag\w*|whatsapp|e-?mail\w*|letters?|mailers?|campaigns?|outreach)\b")
_CONTACT_NEAR = 160  # characters on each side: "Go live. Mitch then phones every seller" is one step in two sentences


def example_org_gate(text):
    """gate_in_text for Example Org work: a live-orders or risk word is no gate, but "real money" is a money gate, and a go-live
    word near calls, texts or emails is the owner's tap ("public-contact")."""
    words, text = gate_words(), text or ""
    if words is None:
        return ("unknown", "gate word list unreadable (src/ask/decider.ts)")
    for kind, rx in words:
        if kind not in ("live-orders", "risk"):
            m = rx.search(gate_target(kind, text))
            if m:
                return (kind, m.group(0))
            continue
        for m in rx.finditer(text) if kind == "live-orders" else ():
            if "money" in m.group(0).lower():
                return ("money", m.group(0))
            if _PUBLIC_CONTACT.search(text[max(0, m.start() - _CONTACT_NEAR):m.end() + _CONTACT_NEAR]):
                return ("public-contact", m.group(0))
    return None


def _decider_path():
    here = os.path.dirname(os.path.realpath(__file__))
    return os.environ.get("MC_DECIDER_TS") or os.path.join(here, "..", "src", "ask", "decider.ts")


def _read_gate_words(kinds):
    """[(kind, compiled regex)] of the `kinds` entries of src/ask/decider.ts GATE_WORDS; [] when unreadable."""
    try:
        with open(_decider_path(), encoding="utf-8") as f:
            src = f.read()
        start = src.index("export const GATE_WORDS")
        blk = src[start:src.index("\n];", start) + 1]  # keep the last entry's newline
        # Entries counted by line (any form: a regex literal, a variable, new RegExp): an entry the literal pattern
        # cannot parse makes the counts differ, and the list counts as unreadable (fail closed; review r2).
        seen = re.findall(r'(?m)^\s*\[\s*"([\w-]+)"\s*,', blk)
        parsed = re.findall(r'\["([\w-]+)",\s*/(.*?)/([a-z]*)\],[ \t]*\n', blk)
        out = [(k, re.compile(body, re.I if "i" in flags else 0)) for k, body, flags in parsed if k in kinds]
        # Every entry must parse (an entry the pattern misses would fail open): any gap = unreadable = fail closed.
        return out if seen and len(parsed) == len(seen) and set(kinds) <= {k for k, _ in out} else []
    except (OSError, ValueError, re.error):
        return []


def gate_words():
    """[(kind, compiled regex)] from src/ask/decider.ts GATE_WORDS without the trading family; None when unreadable."""
    global _GATE_WORDS
    if _GATE_WORDS is None:
        _GATE_WORDS = _read_gate_words(GATE_RISK)
    return _GATE_WORDS or None


_MARKS = re.compile(r"[*`\"“”]|(?<![A-Za-z])['‘’]|['‘’](?![A-Za-z])|(?<!\w)_+|(?<!_)_+(?!\w)")


def gate_target(kind, text):
    """`text` as the words of `kind` read it (src/ask/decider.ts gateTarget): for "database" without Markdown marks and line wraps."""
    if kind != "database":
        return text or ""
    text = re.sub(r"(?<=\w)[*`\"“”]+(?=\w)", " ", re.sub(r"[\[\]]", " ", text or ""))  # never joins two words
    return re.sub(r"\n[^\S\n]*(?=[a-z0-9(])", " ", _MARKS.sub("", text))


_TITLE = None


def _title_words():
    """(TITLE_ORDER, OTHER_ORDER, TITLE_TRADE) of src/ask/card-gate.ts. When one cannot be read, no order is a title order."""
    global _TITLE
    if _TITLE is None:
        try:
            with open(os.path.join(os.path.dirname(_decider_path()), "card-gate.ts"), encoding="utf-8") as f:
                src = f.read()
            found = [re.search(rf"(?m)^export const {n} = /(.+)/(i?);$", src) for n in ("TITLE_ORDER", "OTHER_ORDER", "TITLE_TRADE")]
            _TITLE = tuple(re.compile(m.group(1), re.I if m.group(2) else 0) for m in found)
        except (OSError, ValueError, AttributeError, re.error):
            _TITLE = (re.compile(r"(?!)"),) * 3
    return _TITLE


def without_title_orders(text):
    """card-gate.ts withoutTitleOrders: the trading words read "title order" as "title request" when the text names no other order and no trade."""
    text, (title, other, trade) = str(text or ""), _title_words()
    out = title.sub(lambda m: re.sub(r"(?i)order(?=s?$)", "request", m.group(0)), text)
    return text if out != text and (other.search(plain_words(out)) or trade.search(plain_words(text))) else out


def gate_in_text(text):
    """(kind, hit) for the first six-gate word in text, ("unknown", reason) when the word list cannot be read, else
    None. An order to a title company is no trading order: it is the gate "title-order" when the text names no other gate."""
    hit, own = _gate_word(text), without_title_orders(text)
    if not hit or hit[0] == "unknown" or own == str(text or ""):
        return hit
    return _gate_word(own) or _trading_hit(own) or ("title-order", hit[1])


def _gate_word(text):
    words = gate_words()
    if words is None:
        return ("unknown", "gate word list unreadable (src/ask/decider.ts)")
    for kind, rx in words:
        m = rx.search(gate_target(kind, text))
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
    p = path or os.environ.get("MC_GATE_KINDS") or os.path.join(here, "..", "config", "gate-kinds.json")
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
    """An owner-manual/macos-manual tag, in any state. Not the `owner` field: mc_orphans and mc_prguard also set that on
    cards that wait for an owner decision (card autoclear-errand-no-gate-menu)."""
    return any(str(t).lower() in ("owner-manual", "macos-manual") for t in (it.get("tags") or []))


# A `risk` that names a real owner decision (AGENTS.md owner gates). Used by mc and mc-autoclear R20.
OWNER_GATE_RISKS = frozenset({"arming", "orders", "risk-settings", "money", "secrets", "destructive", "paid-cost"})


def is_errand_step(it):
    """An errand tag (card autoclear-errand-no-gate-menu): the owner step needs no gate menu and no menu link, in any
    state. mc set/add and mc-autoclear R20 use this one rule. A gate risk changes nothing (owner 2026-12-23, card
    gate-menu-auto-approve): the owner does the errand himself, so there is nothing to approve and no job to start."""
    return has_errand_tag(it)


# The words of a card note that ask for the owner's go-ahead (mc-autoclear R20).
OWNER_GATE_NOTE = re.compile(
    r"(?i)\b(?:owner[- ]gate|needs?\s+(?:the\s+)?owner(?:'s)?\s+(?:approval|decision|action|sign-?off|input|choice)"
    r"|await(?:s|ing)\s+(?:the\s+)?owner(?:'s)?\s+(?:approval|decision|action|sign-?off|input|choice)"
    r"|wait(?:s|ing)?\s+(?:on|for)\s+(?:the\s+)?owner(?:'s)?\s+(?:approval|decision|action|sign-?off|input|choice)"
    r"|owner\s+(?:approval|decision|sign-?off)\s+(?:needed|required))\b"
)
# Stacks with the owner's own errands (mc-autogrind skipStacks).
ERRAND_STACKS = ("personal", "medical", "home", "fun")
# A risk a card-gate approval lets mc-autogrind start. Orders, arming, risk settings and engine deploys are not here:
# autogrind never starts those (owner rule 2026-10-31), Chief does.
APPROVED_RISKS = frozenset({"secrets", "destructive", "money", "paid-cost"})
_ERRAND_TEXT = re.compile(r"(?i)\b(?:macos-manual|owner-manual|owner[- ]only|manual step by the owner|owner does (?:it|this)"
                          r"|on the mac by hand|owner errand|(?:do not|don['’]t|never|no) auto-?start)\b")
# The owner's answer in a card note: the bot's mark, or mc-audit's.
OWNER_ANSWERED = re.compile(r"(?i)📨 (?:already )?answered\b|\[reconcile: owner answer")
# No approval over the owner's "no", over a step a job reached, or for something only the owner can do or tell.
_NO_AUTO = re.compile(r"(?i)🧾 Receipt (?:blocked|failed)|\bowner(?:['’]s)?\s+(?:action|input)\b")
AUTO_APPROVED_MARK = "🤖 Auto-approved"
AUTO_RELEASE = "R20 auto-approved"  # MC_AUTO of the release that mc-autoclear writes with the approval
_STOPPED = re.compile(r"⏹️ ?(?:Stopped|Paused)|⏸️", re.I)


_FIXED_NOTE = re.compile(r"(?i)\bnot fixed on the spot\s*\([^()\n]*\)\s*:?")  # mc add --why-not-fixed
_ANSWER_WORD = re.compile(r"(?i)\b(?:answer\w*|asked|said|says|repl(?:y|ied)|told|wrote|denied|declin\w*|reject\w*|refus\w*|veto\w*)\b")
_ANSWER_START = re.compile(r"(?i)^\W*(?:he|his|they|answer\w*|reply|no|nope|not|don['’]?t|do not|never|later|wait|hold|keep|leave|stop|cancel\w*|skip\w*"
                           r"|maybe|clos\w*|declin\w*|denied|reject\w*|refus\w*)\b")


# mc-autoclear R2 writes his whole answer between these fixed words, also one of more than one sentence.
_R2_ANSWER = re.compile(r"(?s)\bOwner answered (?:[\d, ]+|Other): (.*?)\. (?:Queued|working: \S+)\.(?=\s|$)")


def owner_said_no(note):
    """True when the note tells a refusal of the owner: a sentence that names him and a refusal in any order ("Owner said not
    now", "Declined by the owner"), or an answer in the sentence after it. The words that ask for his approval, a list of
    choices that starts with a go-ahead, and fixed notices tell no answer."""
    if any(mc_decisions.refusal_words(m.group(1)) for m in _R2_ANSWER.finditer(str(note or ""))):
        return True
    after = False  # the sentence before this one names him or asks for his approval
    for x in re.split(r"[.;!?|](?=\s|$)|\n|⏪ before:", _FIXED_NOTE.sub(" ", _own_note(str(note or "")))):
        if not x.strip():
            continue
        bare = OWNER_GATE_NOTE.sub(" ¦ ", x)
        named = bool(re.search(r"(?i)\b(?:owner|jeff)\b", bare))
        choices = mc_decisions.choices_in(x + "?")
        asks = len(choices) >= 2 and not mc_decisions.refusal_words(choices[0])
        if mc_decisions.refusal_words(bare) and not asks and (named or (after and _ANSWER_START.match(bare))
                                                           or (bare != x and _ANSWER_WORD.search(bare))):
            return True
        after = named or bare != x
    return False


def answer_is_no(note):
    """True when the bot's answer mark in the note ("📨 answered 10:11: Keep it parked ⏪ before: ...") tells a refusal, or
    no text at all ("📨 answered 10:11; working": he can have typed "Not now")."""
    m = re.search(r"(?s)📨 (?:already )?answered\b(?:\s+\d{1,2}:\d{2})?(.*)", str(note or "").split("⏪ before:")[0])
    if not m:
        return False
    text = re.sub(r"https?://\S+|;\s*working\b", " ", m.group(1))
    # A long answer of the bot's own mark can hold a condition that no word list knows ("only when I am home"): it is no plain
    # go-ahead. "…": an older note, cut at 120 characters. "?": a question back.
    return mc_decisions.is_refusal(text) or not re.search(r"[^\W\d_]{2}", text) or "…" in text or "?" in text \
        or ("already" not in m.group(0)[:12] and len(re.sub(r"\s+", " ", TOOL_TEXT.sub(" ", text)).strip(" :")) > 120)


def answer_has_words(note):
    """True when the bot's answer mark holds more than a picked option ("Approve, Other: yes, at 6pm"): no plain go-ahead."""
    head = str(note or "").split("⏪ before:")[0]
    return bool(re.search(r"📨 (?:already )?answered\b[^\n]*?[^\s:][,;] Other:", head))


def gate_approvable(it):
    """Card gate-menu-auto-approve (owner 2026-12-23): may a gate question with no real choice on this card be
    approved without a menu? No for the owner's own work (errand tag, stack or text, `owner` field, owner-* id, "needs
    owner action/input"), a gate card, a card the owner stopped or said no to, and a step a job reached (a blocked
    receipt, or a card that was approved this way before)."""
    if has_errand_tag(it) or it.get("owner") in (True, "true", "1", 1) or is_gate(it) or it.get("autoApproved") \
            or {"owner-no", "approved"} & set(it.get("gateSeen") or []):
        return False
    note, title = str(it.get("n") or ""), str(it.get("t") or "")
    return not (str(it.get("stack") or it.get("area") or "").strip().lower() in ERRAND_STACKS
                or str(it.get("id") or "").startswith("owner-") or _STOPPED.search(note)
                or OWNER_ANSWERED.search(note) or _NO_AUTO.search(note) or owner_said_no(note) or _ERRAND_TEXT.search(title + "\n" + note))


# Owner 2026-12-24 (https://discord.com/channels/1450000000033554432/1450000001174405120/1450000001669332992): trading
# controls are outside card gate-menu-auto-approve and always stay owner asks. The risks an approval may cover ("" =
# none declared); every other value, also one this list does not know, keeps the menu.
APPROVAL_RISKS = frozenset({"", *SAFE, *ELEVATED, "kb-build", *APPROVED_RISKS})
_RISK_KIND = {"orders": "live-orders", "arming": "live-orders", "engine-deploy": "live-orders", "risk-settings": "risk"}
_TRADING_WORDS = None


def _trading_words():
    """(gate words, control): the live-orders, risk, trading, harness and database entries of GATE_WORDS and TRADING_CONTROL of
    src/ask/card-gate.ts. None when one cannot be read (the caller fails closed)."""
    global _TRADING_WORDS
    if _TRADING_WORDS is None:
        words = _read_gate_words(("live-orders", "risk", "trading", "harness", "database"))
        try:
            with open(os.path.join(os.path.dirname(_decider_path()), "card-gate.ts"), encoding="utf-8") as f:
                control = re.search(r"(?m)^export const TRADING_CONTROL = /(.+)/;$", f.read())
            _TRADING_WORDS = (words, re.compile(control.group(1))) if words and control else ()
        except (OSError, ValueError, re.error):
            _TRADING_WORDS = ()
    return _TRADING_WORDS or None


def plain_words(s):
    """card-gate.ts plainWords: "Kill-Switch", "risk_settings" and "killSwitch" read alike."""
    s = re.sub(r"([a-z])([A-Z])|([A-Z])([A-Z][a-z])", r"\1\3 \2\4", unicodedata.normalize("NFKC", str(s or "")))
    return re.sub(r"[^a-z0-9]+", " ", s.lower())


_RAIL_WAIVER = re.compile(r"(?i)\b(?:ignor\w*|overrid\w*|waiv\w*|bypass\w*|disregard\w*|exceptions?|anyway|despite|no longer|skip\w*|obsolete|outdated|(?:is|are) off|hard\s+limits?|guard\s*rails?|suspend\w*|void|lifted|appl(?:y|ies) not|permission granted"
                          r"|(?:does|do) not apply|(?:doesn|don)['’]t apply)\b")
_RAIL_EDIT = re.compile(r"(?i)\b(?:remov|delet|drop|undo|replac|strip|cut|edit|rewrit|tak|relax|loosen|lift|disabl|take out|comment out)\w*(?: [\w'-]+){0,4} "
                        r"(?:rules?|rails?|lines?|limits?|sentences?|bullets?|blocks?|them|these|those|both|all)\b")
# A line next to a guard rail that can be about it ("Remove these rules:", "Undo that").
_RAIL_NEAR = re.compile(r"(?i):\s*$|\b(?:remov\w*|delet\w*|drop\w*|undo\w*|lift\w*|replac\w*|revers\w*|revert\w*|opposite|chang\w*|disabl\w*"
                        r"|relax\w*|loosen\w*|weaken\w*|edit\w*|rewrit\w*|cut|strip\w*|kill\w*|turn\w*|switch\w*|not|rules?|rails?|limits?|(?<!acceptance )checks?|blocks?"
                        r"|lines?|sentences?|above|below|this|that|these|those|it|them|but|except|unless|until"
                        r"|permission|permit\w*|grant\w*|allow\w*|authori[sz]\w*|since)\b")
_RAIL_NEIGHBOUR = re.compile(r"^\s*(?:#{1,6}\s|[-*]\s|\d+[.)]\s|[A-Z][\w-]{0,20}:\s*\S)")  # a heading, a list item, "Flow: short"
# config/autogrind-task-template.md puts this fixed sentence and the start of the limits block on one line.
_TEMPLATE_TAIL = "- Back up files before you edit them. Trading cards are worked like any card (owner 2026-10-31). "
_RAIL_HEADING = re.compile(r"(?i)^\s*(?:#{1,6}\s+)?(?:hard\s+)?(?:limits?|rules?|guard ?rails?|out of scope|non-?goals)\s*:?\s*$")
_TASK_RISK_ANY = re.compile(r"(?im)^[ \t]*\**risk\**[ \t]*:(.*)$")
_QUEUED_NOTE = re.compile(
    r"📥 Queued (\([^\n]{1,160}?\)|by (?:fm|mc)-spawn): (?:(?:fm|mc)-tick starts it when stack [\w-]+ has a free slot; position \d+"
    r"|OMP did not start within \d+ s; mc-tick starts it when stack [\w-]+ has a free slot"
    r"|(?:stack [\w-]+ is at its cap of \d+ live jobs|\d+ older queued jobs? of stack [\w-]+ starts? first \(\d+ of \d+ slots used\)); position "
    r"\d+\. (?:fm|mc)-tick starts it (?:when a slot frees|on its next run while a slot is free)) \(queue \S+\)\.")


_QUEUE_HOLD = re.compile(  # the same notice with any other reason: the reason itself counts
    r"(?:fm|mc)-spawn queue did not start this sweep hand-off (\([^\n]{1,160}?\)): autogrind's owner/risk rule holds it: ([^\n]{1,300}?)\. Start it by hand "
    r"\((?:fm|mc)-spawn\) only when that hold is wrong, or record the gate \((?:fm|mc) field \S+ risk <value>\);"
    r"((?: The card field [^\n]{1,400}?\.)?) needs check")
# Card gate-label-hold-note-risk-word: the gate that a hold notice of mc-spawn or mc-autogrind names, with the hint how to record it. The word "risk"
# of the hint is no trading word. The other gates are not here: the words of their labels count.
_HELD_KINDS = {GATE_LABEL[k]: k for k in ("money", "security", "deletion", "paid-cost", "database")}
_HELD_GATE = re.compile(
    r"((?:fm|mc)-spawn queue did not start this sweep hand-off \([^\n]{1,160}?\): autogrind's owner/risk rule holds it: |\[autogrind: skip rule held it \d+\+? h: )"
    r"(owner gate(?: in a park note)?: )(" + "|".join(map(re.escape, _HELD_KINDS)) + r")"
    r"(?: \((?:card (?=\S+\))|record it: (?:fm|mc) field (?=\S+ risk (?:" + "|".join(sorted({GATE_RISK[k] for k in _HELD_KINDS.values()})) + r")\)))([^\s)]+)[^)\n]*\))?(?=\. Start it by hand |\])")


def held_gate(note, menu=False):
    """The gate kind that a hold notice in the note names ("money", "deletion", ...), else None. `menu`: only a notice that always keeps the
    card his menu. That is the notice of a park note (mc-spawn wrote it over that note, so it is the only record of the gate) and one with
    a card field that could not be set."""
    note = str(note or "")
    lost = menu and any(m.group(3) for m in _QUEUE_HOLD.finditer(note))
    return next((_HELD_KINDS[m.group(3)] for m in _HELD_GATE.finditer(note) if not menu or lost or "park note" in m.group(2)), None)


def _cut_hold(m):
    """The part of a queue hold notice that counts: its reason, the card field that could not be set and, beside a gate of _HELD_KINDS or such
    a card field, the hand-off text. With such a card field, the notice of any other reason stays whole: its words keep the menu."""
    held, label = held_gate(m.group(0)), m.group(2).removeprefix("owner gate in a park note: ").split(" (record it: ")[0]
    if m.group(3) and not held and label not in GATE_LABEL.values():
        return m.group(0)
    return f" ¦ {m.group(1) + ' ¦ ' if held or m.group(3) else ''}{m.group(2)} ¦{m.group(3)} "


def _text_tools():
    """(mc_autogrind_template, mc_autogrind_text), or None: fixed text then counts as trading words (a menu, no approval)."""
    try:
        here = os.path.dirname(os.path.realpath(__file__))
        if here not in sys.path:
            sys.path.append(here)
        import mc_autogrind_template
        import mc_autogrind_text
        return mc_autogrind_template, mc_autogrind_text
    except ImportError:
        return None


def _own_note(note):
    """The note without the exact queue and hold notices mc-spawn and mc-autogrind write."""
    note = _HELD_GATE.sub(lambda m: m.group(1) + m.group(2) + m.group(3) + (f" (card {m.group(4)})" if m.group(4) else ""), note)
    tools = _text_tools() if "-spawn queue did not start" in note or "[autogrind:" in note else None  # a slow import
    if tools:
        note = tools[1].SKIPHEAL_HOLD_NOTE.sub(" ¦ ", tools[1].SPAWNQ_HOLD_NOTE.sub(r"\1 ¦ ", note))
    return _QUEUED_NOTE.sub(r"\1 ¦ ", _QUEUE_HOLD.sub(_cut_hold, note))


def _own_task_text(task_text, card_id):
    """The task text without the template lines and guard rails every task file carries ("never arm trading ..."). A rail
    or limits block is cut only when it stands alone, the lines next to it are not about it, and the task waives or edits no rule:
    "Remove this rule: never arm the node" is an instruction."""
    tools = _text_tools() if task_text.strip() else None
    if not tools:
        return task_text
    template, tx = tools
    text = template.strip_template_text(task_text.replace(_TEMPLATE_TAIL + tx.LIMITS_OPEN, tx.LIMITS_OPEN), str(card_id or ""))
    raw = [m.span() for m in tx.LIMITS_RE.finditer(text) if tx._is_limits(m.group(1))]
    raw += [m.span() for m in tx.GUARD_RE.finditer(text) if not any(a <= m.start() < b for a, b in raw)]
    spans = []
    for a, b in sorted(raw):
        if spans and not text[spans[-1][1]:a].strip(" \t\n.;-*>¦"):
            spans[-1][1] = b
        else:
            spans.append([a, b])
    out = text
    for a, b in reversed(spans):
        start, end = text.rfind("\n", 0, a) + 1, text.find("\n", b)
        end = len(text) if end < 0 else end
        near = [next((x for x in lines if x.strip()), "") for lines in (text[:start].split("\n")[::-1], text[end:].split("\n"))]
        if not (text[start:a] + text[b:end]).strip(" \t.;-*>¦") and all(
                not x.strip(" ¦") or _RAIL_HEADING.match(x) or (_RAIL_NEIGHBOUR.search(x) and not _RAIL_NEAR.search(x)) for x in near):
            out = out[:a] + " ¦ " + out[b:]
    rest = "\n".join(x for x in out.split("\n") if not _RAIL_HEADING.match(x))
    return task_text if out != task_text and (_RAIL_WAIVER.search(rest) or _RAIL_EDIT.search(rest)) else out


# On plain_words() of one sentence: the files and parts that steer agents (owner 2026-12-10: never changed without him).
_HARNESS = re.compile(r"\b(?:agents md|claude md|skill (?:md|files?)|auto ?decider|system prompts?|context overlays?)\b")
# The word alone is also a test harness or the repo self-healing-harness: it counts beside a verb of change only.
_HARNESS_WORD = re.compile(r"(?<!self healing )(?<!eval )(?<!evals )(?<!test )(?<!replay )(?<!e2e )\bharness\b(?! (?:linux|evals?|repo|bin|tick|ts|py)\b)"
                           r"|\bagents? (?:behaviou?rs?|rules?|instructions?|prompts?|guardrails?)\b")
HARNESS_MENTION = "mention: "  # approval_block: the note names the harness and changes nothing; that ends no approval
_FILES = r"(?:agents md|claude md|skill (?:md|files?)|auto ?decider|system prompts?|context overlays?)\b"
_PLACE = r"(?:the|its|their|all|both|every|also|first|this|and|or|in|of|from|rules?|steps?|sections?|flow|files?|docs?|instructions?|conventions?|read|follow|see" \
         r"|omp|agent|github|config|home|owner|global|repo|project|workspace|root|\w+ md)"
# The file is what the sentence says to read or follow ("Read flow.md and AGENTS.md first"), and no other step comes behind it;
# or the sentence ends with "per AGENTS.md".
_HARNESS_READ = re.compile(rf"^(?:\W|\d|(?:x|please|first|always|also)\b)*(?:read|follow|see|obey) (?:{_PLACE} )*{_FILES}"
                           rf"(?!.*\b(?:then|to|so|but)\b)(?!.*\band (?!(?:{_PLACE}|task|plan|notes?|limits?)\b))"
                           rf"|\b(?:per|according to) (?:{_PLACE} )*{_FILES}\s*$")
_PRODUCT_AGENTS = re.compile(r"(?i)\bagents?[\s_-]+(?:instructions?|prompts?)\b|Harness change \(it changes `(?:apps|packages)/[^`]*`\)")
# "Agent prompts of our rig jobs" and "the omp agent instructions" are ours: these words in the same sentence keep the harness gate.
_SENTENCE_END = re.compile(r"[.;!?](?=\s)|\n(?=\s*(?:\n|[-*+#|]|\d+[.)]))")  # a wrapped line goes on
_OWN_AGENTS = re.compile(r"(?i)\b(?:rig|omp|chief|mc(?:-\w+)?|jobs?|side sessions?|harness)\b")
_CHANGE = re.compile(r"\b(?:chang|edit|updat|add|remov|delet|disabl|enabl|rewrit|modif|replac|writ|append|relax|loosen|tighten|turn|switch|bypass|patch|skip|put|insert|trim"
                     r"|shorten|mov|drop|fix|merg|revis|set|creat|extend|improv|tweak|adjust|mak|rework|refactor|allow|teach|let|stop|install|build|cut|reduc|expand|simplif|clean|tid(?:y|ie)|correct|renam|rais|lower|condens|compress|split|port|sync)\w*")
_ITEM = re.compile(r"\s*(?:[-*+]|\d+[.)]|#+|\|)\s")


def harness_change(text):
    """The first sentence or list item that names a harness file or part, unless it only says to read or follow it ("Read
    AGENTS.md first", "the rules in AGENTS.md"). A wrapped line belongs to its item. Broad: a wrong match costs one menu."""
    parts = [""]
    for line in str(text or "").splitlines():
        if not line.strip() or _ITEM.match(line):
            parts.append(line)
        else:
            parts[-1] += " " + line
    read = None  # "Read AGENTS.md. Remove rule 4.": the next sentence is about the file, also as the next list item
    for part in parts:
        for x in map(plain_words, re.split(r"[.;!?](?=\s|$)", re.sub(r":(?=\s)", " colon ", part))):
            m, change = _HARNESS.search(x), _CHANGE.search(x)
            if (m and (change or not _HARNESS_READ.search(x))) or (change and (m := _HARNESS_WORD.search(x))):
                return m
            if read and change and re.search(r"\b(?:rules?|lines?|sections?|sentences?|it|them|(?:that|this) (?:file|rule)|(?:the file|this)$)\b", x.strip()):
                return read
            read = m if re.search(r"[a-z]", x) else read  # "2." is no sentence
    return None


def database_change(text):
    """The words that name a migration or schema change of the production database (decider.ts GATE_WORDS), else None."""
    text = gate_target("database", str(text or ""))
    return next((m.group(0) for kind, rx in (_trading_words() or ((),))[0] if kind == "database" and (m := rx.search(text))), None)


def names_harness(text):
    """True when `text` changes the harness of our own agents. "Agent instructions" and the PR guard's line about a file in
    apps/ or packages/ can be about the agents that a product has."""
    text = str(text or "")

    def cut(m):
        if m.group(0).lower().startswith("agent"):
            before = _SENTENCE_END.split(text[max(0, m.start() - 60):m.start()])[-1]
            after = _SENTENCE_END.split(text[m.end():m.end() + 60])[0]
            if _OWN_AGENTS.search(before + " " + after):
                return m.group(0)
        return " "
    return bool(harness_change(_PRODUCT_AGENTS.sub(cut, text)))


def _trading_hit(text):
    """(kind, hit) of the first trading word or trading control in `text`, else None. The word lists are readable."""
    trading, plain = _trading_words() or ((), None), plain_words(text)
    for kind, rx in trading[0]:
        m = kind not in ("harness", "database") and (rx.search(text) or (rx.search(plain) if kind in ("live-orders", "risk") else None))
        if m:
            return (kind, m.group(0))
    m = trading[1] and trading[1].search(plain)
    return m and ("trading", m.group(0))


def _named_gate(it, text):
    """(kind, hit) of the hard gate that the card's risk, a hold notice in its note or `text` names, for a card that stays his menu."""
    risk = str(it.get("risk") or "").strip().lower()
    kind = next((k for k, r in GATE_RISK.items() if r == risk and r in APPROVED_RISKS), None)
    held = None if kind else held_gate(it.get("n"), menu=True)
    return (kind, f"risk {risk}") if kind else (held, "the hold note") if held else gate_in_text(text)


def _without_own_title_id(text, cid):
    """`text` without the ID of its own card, when that is a Example Org ID that names title orders ("gr-title-old-mock-orders"): the ID
    is a name and no second order. Every other ID stays, also one with more trading words than "orders" ("gr-title-live-orders")."""
    cid = str(cid or "")
    rest = re.sub(r"(?i)\borders?\b", " ", cid)
    hit = _trading_hit(cid)
    if (not _EXAMPLE_ORG_ID.match(cid) or not re.search(r"(?i)\btitle\b", cid) or not hit or hit[1].lower() not in ("order", "orders")
            or _trading_hit(rest) or _title_words()[2].search(plain_words(cid))):
        return text
    return re.sub(rf"(?i)(?<![\w-]){re.escape(cid)}(?!\w|-(?!\d\d\d\d-\d\d-\d\d))", "this card", text)


def approval_block(it, task_text=""):
    """(kind, hit) of the trading control, harness change, production database change or unknown gate that keeps a gate question
    on this card an owner menu and its job unstarted, else None. Read from the card's risk, stack, title and note and from its task text.
    Broad on purpose: a wrong match costs one menu, a miss lets a trading step run without the owner."""
    task_text = task_text or ""
    if it.get("task") and not task_text.strip():
        return ("unknown", "task file not found or empty")
    # A brief (mc_autogrind_repo.write_brief): the task stands behind the first divider, the rest is the fixed start text.
    if re.match(rf"# Auto-started: [^\n]*\(card {re.escape(str(it.get('id') or '-'))}\)\nFlow: \w+\n\n(?:fm|mc)-autogrind started this ", task_text):
        task_text = task_text.partition("\n---\n")[2] or task_text
    head = _TASK_RISK_ANY.search("\n".join(task_text.splitlines()[:20]))
    for risk in re.split(r"[|,\s]+", str(it.get("risk") or "").strip().lower()) + (re.split(r"[|,\s*`]+", head.group(1).lower()) if head else []):
        if risk not in APPROVAL_RISKS:
            return (_RISK_KIND.get(risk, "unknown"), f"risk {risk}")
    tags = it.get("tags") or []
    words = _trading_words()
    if words is None or gate_words() is None:
        return ("unknown", "gate word list unreadable (src/ask/decider.ts, src/ask/card-gate.ts)")
    places = [str(x or "") for x in [it.get("stack"), it.get("area"), *(tags if isinstance(tags, (list, tuple)) else [tags])]]
    if any(words[1].search(plain_words(without_title_orders(x))) for x in places):
        return ("trading", "trading stack, area or tag")
    title_order = next((x for x in places if words[1].search(plain_words(x))), None)
    card = f"{it.get('t') or ''}\n{_own_note(str(it.get('n') or ''))}"
    if head:  # its `Risk: code` line is read above and names no control
        task_text = task_text.replace(head.group(0), "", 1)
    both = card + "\n" + _own_task_text(task_text, it.get("id"))
    named = _without_own_title_id(both, it.get("id"))
    hit = _trading_hit(without_title_orders(named))
    if hit:
        return hit
    title_order = title_order or (_trading_hit(both) or (None, None))[1]
    seen = [k for k in it.get("gateSeen") or [] if k in ("live-orders", "risk", "trading")]
    if seen:
        return (seen[0], "an earlier note")
    # Card gate-label-db-migration: a word such as "agent instructions" (a feature of the product) does not make a card with
    # "run migration 0038 on production" a harness card. A real harness change does, unless the title names the migration.
    title = str(it.get("t") or "")
    held = held_gate(it.get("n"), menu=True)
    m = database_change(both) or ("the hold note" if held == "database" else None)
    if m and not names_harness(title) and (database_change(title) or not names_harness(both)):
        return ("database", m)
    # Behind the trading controls, so that it never hides one. In a task file only a change counts: most tasks tell the job to read AGENTS.md.
    m = harness_change(both)
    if m or "harness-change" in (it.get("gateSeen") or []):
        return ("harness", m.group(0) if m else "a harness change in an earlier note")
    if "database" in (it.get("gateSeen") or []):
        return ("database", "an earlier note")
    # Card gate-label-title-orders: a card about title-company orders stays his menu, with the label of the hard gate that it names.
    # Before the harness mention, which ends no approval.
    seen = next((k for k in it.get("gateSeen") or [] if k == "title-order" or GATE_RISK.get(k) in APPROVED_RISKS), None)
    # Card gate-label-hold-note-risk-word: also a card that a hold notice took the park note from. Never approved without him.
    if title_order or seen or held:
        return _named_gate(it, named) or (("title-order", title_order) if title_order else (seen, "an earlier note"))
    m = next((rx.search(card) for kind, rx in words[0] if kind == "harness"), None)
    if m or "harness" in (it.get("gateSeen") or []):
        return ("harness", HARNESS_MENTION + (m.group(0) if m else "an earlier note"))
    return None


# He decided: the marks of the bot and of mc-autoclear (R2, alreadyAnswered) only. An agent's words ("Owner chose Hetzner") can be about anything.
HIS_ANSWER = re.compile(OWNER_ANSWERED.pattern + r"|^↩️ Owner already answered|✅ Owner marked done|^Owner answered (?:[\d, ]+|Other): ")


def end_approval(it):
    """The approval without a menu ends for good, with the release that it wrote. The card is a normal card then: an answer of
    his or a new release starts it, and no gate question of it is approved without him again."""
    it.pop("autoApproved", None)
    it.pop("autostart", None)
    it.pop("gateAsks", None)
    it.pop("gateRan", None)
    if "approved" not in (it.get("gateSeen") or []):
        it["gateSeen"] = [*(it.get("gateSeen") or []), "approved"]


def keep_gates(it):
    """`mc` calls this at every write: `gateSeen` = the trading gates, the harness and database gates and the owner's no ("owner-no") that
    the title or note of the card named once. Many tools shorten or replace a note, and the next run must still know."""
    seen = [str(k) for k in it["gateSeen"]] if isinstance(it.get("gateSeen"), list) else []
    block = approval_block({"id": it.get("id"), "t": it.get("t"), "n": it.get("n")})
    if block and block[0] != "unknown" and block[0] not in seen:
        seen.append(block[0])
    if block and block[0] == "harness" and not block[1].startswith(HARNESS_MENTION) and "harness-change" not in seen:
        seen.append("harness-change")
    # A card can name both the production database and a harness change: both stay on it when its title or note is written again.
    text = f"{it.get('t') or ''}\n{it.get('n') or ''}"
    if block and block[0] == "database" and names_harness(text):
        seen += [k for k in ("harness", "harness-change") if k not in seen]
    elif block and block[0] == "harness" and database_change(text) and "database" not in seen:
        seen.append("database")
    note = str(it.get("n") or "")
    if (owner_said_no(note) or answer_is_no(note) or re.search(r"⏹️ ?Stopped", note)) and "owner-no" not in seen:
        seen.append("owner-no")
    if seen:
        it["gateSeen"] = seen
    # `gateAsks` = how often the note of an approved card asked for his go-ahead, counted from the first note with the approval
    # mark on, the lowest count since; -1 = it asked again, for good. No later note brings the approval back. It stays as
    # long as the note holds the mark: another release of the card takes `autoApproved` away.
    if it.get("autoApproved") and "owner-no" not in seen and HIS_ANSWER.search(note):
        end_approval(it)  # he decides this card himself now
    if not it.get("autoApproved"):
        it.pop("gateRan", None)
    elif it.get("s") == "running":
        it["gateRan"] = True
    marked = AUTO_APPROVED_MARK in note
    if isinstance(it.get("gateAsks"), int) and (marked or it.get("autoApproved")):
        it["gateAsks"] = -1 if new_gate_question(it) else min(_gate_asks(note), it["gateAsks"])
    elif marked:
        it["gateAsks"] = _gate_asks(note)
    else:
        it.pop("gateAsks", None)


def _card_task(it, mcdir):
    """The text of the card's task file as it is now: the one it names, else tasks/<id>-task.md; "" when it has none, None
    when a named or found file cannot be read."""
    path = os.path.join(mcdir, os.path.expanduser(str(it["task"]))) if it.get("task") else task_file(it, mcdir)
    if not path:
        return ""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except (OSError, ValueError):
        return None


def card_approval_block(it, mcdir):
    """approval_block with the card's task file. A file that cannot be read = unknown."""
    text = _card_task(it, mcdir)
    return ("unknown", "task file unreadable") if text is None else approval_block(it, text)


def card_gate_label(kind, it, mcdir):
    """GATE_LABEL of the menu of this card. A card that names both a harness change and a production database change shows both.
    Exception: the title is about the harness and only the note or task file names the migration; it is only a topic there."""
    if kind in ("live-orders", "risk", "trading") and is_example_org(it, _card_task(it, mcdir) or ""):
        return "a Example Org go-live step"  # card gr-no-trading-gates: it is his menu, but it is no trade
    label, seen = GATE_LABEL.get(kind, ""), it.get("gateSeen") or []
    title = str(it.get("t") or "")
    text = f"{title}\n{_own_note(str(it.get('n') or ''))}\n{_own_task_text(_card_task(it, mcdir) or '', it.get('id'))}"
    if kind == "database" and (names_harness(text) or "harness-change" in seen):
        return f"{label} + {GATE_LABEL['harness']}"
    if kind == "harness" and (database_change(title) or not names_harness(title) and (database_change(text) or "database" in seen)):
        return f"{label} + {GATE_LABEL['database']}"
    return label


def _ask_set_ids(x):
    """The Discord message ids of one ask set in asks.json: its menus, their parts and answers, and its request."""
    ids = x.get("messageIds")
    relay = x.get("relay") if isinstance(x.get("relay"), dict) else {}
    more = [v for k in ("partIds", "answerIds") for v in (x.get(k) if isinstance(x.get(k), list) else [])]
    return [str(v) for v in [*(ids.values() if isinstance(ids, dict) else ()), *more, x.get("sourceId"), relay.get("messageId")] if v]


# "2", "option two" or "the second one" picks a choice by its number: the set does not say which one, so it can be the no.
_BY_NUMBER = re.compile(r"(?i)(?<![\w$€£.,])\d{1,2}(?![\w%.,]*\w)|\b(?:one|two|three|four|five|first|second|third|fourth|last|latter|former)\b")


def _said_no(x, clear=False):
    """True when the owner said no on one ask set: an answer that is no clear go-ahead, a cancelled menu, a question back, or an
    answer whose text the set does not hold. An open, superseded or bot-answered set is no answer of his. `clear`: only a
    cancelled menu or the words of a refusal."""
    if x.get("cancelled") or str(x.get("status") or "").lower() == "cancelled":
        return True
    if clear:
        a = x.get("answers") if isinstance(x.get("answers"), dict) else {}
        return x.get("answerVia") != "auto" and any(mc_decisions.is_refusal(t) for t in [*a.values(), x.get("answer")] if t)
    at = lambda k: x.get(k) if isinstance(x.get(k), (int, float)) else 0
    if at("ownerAt") > at("answeredAt"):  # he wrote to the menu without a stored answer ("Not now"), or after his answer
        return True
    if x.get("answerVia") == "auto":
        return False
    part = lambda k: x.get(k) if isinstance(x.get(k), dict) else {}
    vals = [v for a in [*part("answers").values(), x.get("answer")] for v in (a if isinstance(a, list) else [a])]
    texts = [str(v) for v in vals if str(v or "").strip()]
    if not texts and (x.get("answered") or part("responded")):
        return True
    if x.get("answered") and len(x.get("questions") or []) > max(1, len(part("answers"))):
        return True  # a thread reply keeps only his last text for the whole set: an earlier no can be gone
    return any(part("clarify").values()) or any(not mc_decisions.is_go_ahead(t) or _BY_NUMBER.search(t) or "?" in t for t in texts)


def _ask_sets(asks, *keys):
    vals = [asks.get(k) for k in keys]
    return [x for v in vals for x in (v.values() if isinstance(v, dict) else v if isinstance(v, list) else ()) if isinstance(x, dict)]


def refused_on_a_menu(it, state_dir, old=False, clear=False):
    """True when the owner said no on any menu of this card (ids in `asked`, or a menu that names the card), or when his
    answers cannot be read: then no gate question of the card is approved without him, whatever he answered later or an
    agent wrote in the note. That costs one menu. `old`: also True for a menu that the bot's records do not hold any more. `clear`: only
    a clear no, not an answer about something else ("Hetzner")."""
    asked, path = it.get("asked") or [], os.path.join(state_dir, "asks.json")
    try:
        with open(path, encoding="utf-8") as f:
            asks = json.load(f)
    except (OSError, ValueError):
        asks = None
    if not isinstance(asks, dict) or not isinstance(asked, list):
        return bool(asked or it.get("askedQ")) or os.path.exists(path)
    linked = {str(m) for m in asked}
    sets = [(x, set(_ask_set_ids(x))) for x in _ask_sets(asks, "closed", "sets")]
    # A menu of the card that is older than the bot's records. `asked` holds its source messages too: the current one is no menu.
    src = re.search(r"/(\d+)$", str(it.get("src") or "").strip())
    if old and not {str(m) for m in it.get("askedQ") or []} | (linked - {src.group(1) if src else ""}) <= {i for _, ids in sets for i in ids}:
        return True
    # mc_decisions.ask_text starts each question with "[<card>] "; the set itself names no card, and `asked` is newer than old menus.
    about = lambda x: any(isinstance(q, dict) and str(q.get("question") or "").startswith(f"[{it.get('id')}] ") for q in x.get("questions") or [])
    return any(_said_no(x, clear) for x, ids in sets if x.get("card") == it.get("id") or linked & ids or about(x))


# Card gate-menu-rig-wording (owner 2026-12-27): an answered menu that allowed the rig step of a card ends that question.
# The label of a job's own menu counts only in this plain form: "A session outside the sandbox does the check".
_HOST_RUN_PICK = re.compile(r"(?i)^\W*(?:yes\W+)?(?:an?|one|the|run|start|use|let|approve|allow)\b.*(?:\boutside\s+(?:the\s+)?(?:job\s+)?sandbox\b"
                            r"|\bunsandboxed\b|\bnormal\s+rig\s+session\b)")
# "Ask me before a session outside the sandbox", "Only a dry run ...", "... instead of a session ...": no plain yes.
_NO_PLAIN_YES = re.compile(r"(?i)\b(?:ask\w*|only|dry|test|tell|explain|show|plan|instead|rather|without|block\w*|another|other|you|yourself|i|me)\b")
_HOST_YES = frozenset({"Release: start it", "Let it run on the rig"})  # the first button of our own rig access menus
_HOST_MENU = re.compile(r"(?i)\bsandbox|\bunsandboxed\b|\bnormal\s+rig\s+session\b|\baccess\s+(?:on\s+the\s+rig|to\s+the\s+Mac)\b|\bchange\s+something\s+on\s+the\s+rig\b")
_RIG_PATH = re.compile(r"(?<![\w/~.}$])(?:~(?=/)|\$\{?\w+\}?(?=/)|/(?:home/[\w.-]+|bin|boot|data|dev|etc|lib\w*|media|mnt|opt|proc|root|run|sbin|srv|sys|usr|var)"
                       r"(?![\w-]|\.\w))(?:/[\w.@+*-]+)*")
_FREE_PATH = re.compile(r"^~/(?:Github|Documents/reports)(?:/|$)")  # code and reports: no rig access of their own


def rig_paths(text):
    """The rig paths outside code and report folders that `text` names, with ~ for the home folder."""
    out = []
    for m in _RIG_PATH.finditer(_URL_RE.sub(" ", str(text or ""))):
        p = re.sub(r"^(?:\$HOME|\$\{HOME\}|/home/[\w.-]+)(?=/|$)", "~", m.group(0)).rstrip(".")
        n = os.path.normpath(p)
        p = n if n[:1] in "~/$" else p  # "$X/../y" loses its start: keep it as written
        if p != "~" and not _FREE_PATH.match(p) and p not in out:
            out.append(p)
    return out


def _names_path(text, known, p):
    """True when `text` (its rig_paths = `known`) names path `p`: itself, also in a form that rig_paths reads only before a
    slash ("${OUT}"), or a parent folder that `p` does not leave again."""
    return any(p == k or (p.startswith(k + "/") and "/../" not in p) for k in known) \
        or bool(re.search(r"(?<![\w/~.}$-])" + re.escape(p) + r"(?![\w/-]|\.\w)", text))


def last_host_run_ms(cid, spawn_dir=None):
    """Epoch ms of the last start of card `cid` outside the sandbox on the rig (mc-spawn's spawned.jsonl), 0 = none.
    mc-spawn writes `isolate` for each sandboxed start and `mode` for a start on another host."""
    d = spawn_dir or os.environ.get("MC_SPAWN_STATE") or os.path.join(os.path.expanduser("~"), ".local/state/mc-spawn")
    last = 0
    try:
        with open(os.path.join(d, "spawned.jsonl"), encoding="utf-8", errors="replace") as f:
            for line in f:
                if f'"{cid}"' not in line:
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict) and r.get("card") == cid and not r.get("isolate") and not r.get("mode") \
                        and isinstance(r.get("tsMs"), (int, float)):
                    last = max(last, r["tsMs"])
    except OSError:
        pass
    return last


def _num(x, k):
    return x[k] if isinstance(x.get(k), (int, float)) and not isinstance(x.get(k), bool) else 0


def _pick_of(x):
    """(question, picked label, epoch ms of the pick) of an ask set with one question that the owner answered with a button,
    else None. He took it back, or asked back, when he wrote to the menu after the pick."""
    qs, picks = x.get("questions"), x.get("answers")
    if x.get("answerVia") != "pick" or x.get("cancelled") or x.get("clarify") or not isinstance(qs, list) or len(qs) != 1 \
            or not isinstance(qs[0], dict) or not isinstance(picks, dict) or not isinstance(qs[0].get("options"), list):
        return None
    said = picks.get(str(qs[0].get("id")))
    if not isinstance(said, list) or len(said) != 1 or not isinstance(said[0], str) or said[0] not in qs[0]["options"]:
        return None
    # A ✅ sets answeredAt and leaves the menu open; closedAt is then the time of the pick (src/ask/ask.ts answer()).
    at = max(_num(x, "answeredAt"), _num(x, "closedAt") if x.get("reason") == "closed" else 0)
    return (qs[0], said[0], at) if at and _num(x, "ownerAt") <= at else None


def last_host_yes_ms(cid, need_lines, bot_dir=None, vias=("pick", "other")):
    """Epoch ms of the owner's last yes on one of our own menus (`need_lines`) for card `cid`, 0 = none. A yes with more words
    ("other") counts here too: it approves nothing, but the next menu then needs a question id of its own."""
    try:
        with open(os.path.join(_bot_dir(bot_dir), "asks.json"), encoding="utf-8") as f:
            asks = json.load(f)
    except (OSError, ValueError):
        return 0
    last = 0
    for x in _ask_sets(asks, "closed", "sets") if isinstance(asks, dict) else ():
        a, qs = x.get("answers"), x.get("questions")
        if x.get("card") == cid and x.get("answerVia") in vias and isinstance(a, dict) and isinstance(qs, list) \
                and any(isinstance(q, dict) and any(n in str(q.get("question") or "") for n in need_lines) for q in qs) \
                and any(isinstance(v, list) and any(isinstance(t, str) and t in _HOST_YES for t in v) for v in a.values()):
            last = max(last, _num(x, "closedAt"), _num(x, "answeredAt"))
    return last


def _plain_host_yes(label):
    label = mc_decisions.plain_step(label)
    return bool(_HOST_RUN_PICK.search(label)) and not (_NO_PLAIN_YES.search(label) or mc_decisions._NOT_NOW.search(label)
                                                       or mc_decisions.is_refusal(label))


def answered_other_than_yes(it, bot_dir=None):
    """Card ask-no-developer-detail: True when the owner answered, cancelled or wrote to any menu of this card with something
    else than a plain yes to its rig step, or when his answers cannot be read. Then no code decides the step for him."""
    path = os.path.join(_bot_dir(bot_dir), "asks.json")
    try:
        with open(path, encoding="utf-8") as f:
            asks = json.load(f)
    except (OSError, ValueError):
        return os.path.exists(path)
    if not isinstance(asks, dict):
        return True
    asked = {str(m) for m in it["asked"]} if isinstance(it.get("asked"), list) else set()
    for x in _ask_sets(asks, "closed", "sets"):
        if not (x.get("card") == it.get("id") or asked & set(_ask_set_ids(x))) \
                or (x.get("answerVia") == "auto" and not x.get("cancelled") and _num(x, "ownerAt") <= _num(x, "answeredAt")):
            continue  # the bot's own answer, and he wrote nothing after it
        his = x.get("answerVia") == "auto" or x.get("cancelled") or x.get("answered") or x.get("answers") or x.get("clarify") or _num(x, "ownerAt")
        got = _pick_of(x)
        if his and not (got and (got[1] in _HOST_YES or _plain_host_yes(got[1]))):
            return True
    return False


def host_run_approval(it, needs, step="", need_lines=(), held_ms=0, bot_dir=None):
    """The link of the menu on which the owner allowed the rig step of card `it`, or "". `needs`: every text that says what the
    step needs (hold, receipt, note, Host: line). Two menus count: one that the card links, whose picked label says that the
    work runs outside the sandbox and which names a path the step needs; or our own menu (one of `need_lines`), with its first button.
    A yes on our own menu covers the block it was asked for (the blocked receipt of `held_ms`, 0 = none); when a newer receipt
    came after the menu, the menu must name the same `step`. A path or a kind of access that the menu did not name needs a new menu, except for that
    same receipt. A later no, or a start outside the sandbox after the pick (one approval = one start), needs a new menu too.
    Only a button pick counts, read from the bot's own asks.json, which a job sandbox cannot write. The result starts nothing:
    Chief reads the answer and starts the job."""
    cid = str(it.get("id") or "")
    if not cid or answer_is_no(it.get("n")):
        return ""
    try:
        with open(os.path.join(_bot_dir(bot_dir), "asks.json"), encoding="utf-8") as f:
            asks = json.load(f)
    except (OSError, ValueError):
        return ""
    if not isinstance(asks, dict):
        return ""
    src = re.search(r"^https://discord\.com/channels/(\d+)/\d+/(\d+)$", str(it.get("src") or "").strip())
    guild, linked = src.groups() if src else ("@me", "")  # a menu record names no server
    asked = {str(m) for m in it["asked"]} if isinstance(it.get("asked"), list) else set()
    needs, best = str(needs or ""), (0, "")
    paths, used, sets = rig_paths(needs), last_host_run_ms(cid), _ask_sets(asks, "closed", "sets")
    for x in sets:
        got = _pick_of(x) if x.get("card") == cid else None
        ids = x.get("messageIds") if isinstance(x.get("messageIds"), dict) else {}
        if not got or not ids.get("0") or got[2] <= max(used, best[0]):
            continue
        (q, label, at), options = got, got[0]["options"]
        text, more = str(q.get("question") or ""), q.get("descriptions")
        i = options.index(label)
        seen = "\n".join([text, label, str(more[i]) if isinstance(more, list) and i < len(more) else ""])
        ours = i == 0 and label in _HOST_YES and any(n in text for n in need_lines)
        same_block = ours and 0 < held_ms < _num(x, "createdAt")
        ours = ours and (not held_ms or (bool(step) and f"The step: {step}.\n" in text))
        theirs = bool(paths and linked) and linked in _ask_set_ids(x) and _plain_host_yes(label)
        known = rig_paths(seen)
        if DESKTOP_NEED in needs and not _DESKTOP_SAID.search(text):  # also for the same receipt: he never read that access
            continue
        if not same_block and (not (ours or theirs) or any(not _names_path(seen, known, p) for p in paths) \
                or (HOST_ROOT_SYSTEM_RE.search(needs) and not HOST_ROOT_SYSTEM_RE.search(seen)) \
                or (MAC_NEED_RE.search(needs) and not re.search(r"(?i)\bmac\b", seen))):
            continue
        best = (at, f"https://discord.com/channels/{guild}/{x.get('channelId')}/{ids['0']}")
    for x in sets if best[1] else ():  # his later word on the card
        if max(_num(x, k) for k in ("ownerAt", "answeredAt", "cancelledAt")) <= best[0] or x.get("answerVia") == "auto" \
                or not (x.get("card") == cid or asked & set(_ask_set_ids(x))):
            continue
        qs = x.get("questions") if isinstance(x.get("questions"), list) else []
        if any(isinstance(q, dict) and _HOST_MENU.search(str(q.get("question") or "")) for q in qs):
            got = _pick_of(x)
            no = not got or not (got[1] in _HOST_YES or _plain_host_yes(got[1]))
        else:
            no = _said_no(x, clear=True)
        if no:
            return ""
    return best[1]


def _bot_dir(d=None):
    return d or os.environ.get("MC_BOT_STATE_DIR") or os.environ.get("OMP_BOT_STATE_DIR") or os.path.join(os.path.expanduser("~"), ".local/share/omp-discord-bot")


def _approval_record(it, bot_dir=None):
    """The bot's record (decisions.jsonl) of the approval the card names in `autoApproved`, not reversed; else None."""
    m = re.fullmatch(r"https://discord\.com/channels/\d+/\d+/(\d+)", str(it.get("autoApproved") or "").strip())
    if not m:
        return None
    d = _bot_dir(bot_dir)
    last = {}  # the newest line per decision question wins (a Reverse appends a reversed copy)
    try:
        with open(os.path.join(d, "decisions.jsonl"), encoding="utf-8") as f:
            for line in f:
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if isinstance(e, dict) and e.get("cardGate") is True:
                    last[(e.get("id"), e.get("questionId") or e.get("question"))] = e
    except (OSError, UnicodeDecodeError):
        return None
    return next((e for e in last.values() if e.get("card") == it.get("id") and e.get("messageId") == m.group(1) and not e.get("reversedAt")), None)


def _gate_asks(note):
    """How often the note asks for the owner's go-ahead, without the text before the approval mark."""
    note = str(note or "")
    return len(OWNER_GATE_NOTE.findall(note.partition(AUTO_APPROVED_MARK)[2] or note))


# Card gate-note-changed-after-menu: an answer or approval of an R20 gate question counts only for the note that the question showed.
# The question text holds that note, in full or with a version (mc_decisions.whole_note). The bot keeps the text in asks.json and
# decisions.jsonl, which a job sandbox cannot write.
# Text that tools write into a note, each matched by its fixed words, on a note with all its lines joined; any other text is a change.
TOOL_TEXT = re.compile("|".join((
    r"\[(?:⚠️ needs-owner card has no|⚠️ waiting card has no menu|⚠️ open card has no question link|🚧 main blocker:|unblocked: |blocked by |blocked; "
    r"|dropped receipt blockedBy: |silent \d+ min; )[^\]]*\]",  # mc-autoclear
    r"⟨unit [^⟩]*⟩",  # mc-autoclear R6
    r"^working: .{1,80}?\.(?=\s|$)",  # mc-autoclear R3
    r"\[(?:parked blocker removed: |waits until )[^\]]*\]",  # mc
    r"\[(?:reconcile(?:: | -> )|failed \d+x: |running with no job|job was the always-on |JEV: job stopped)[^\]]*\]",  # mc-audit
    r"\[autogrind: [^\]]*\]",  # mc-autogrind
    r"\[ci-infra \S+ fixed on the base: [^\]]*\]",  # mc_ciinfra
    r"\[(?:job (?:ended|stopped)|blocker done|stopped)[;,] [^\]]{0,40}needs check\]",  # mc-autoclear R8 and R15, mc-jobwatch, mc-stallheal
    r"\[dashboard: ask menu open \([^)]*\)\]",  # src/main/card-ask.ts
    r"^📨 answered .*? ⏪ before: |^📨 answered \d\d:\d\d(?:: .{1,120}|; working)$",  # src/board/queued.ts (a longer answer without a note before it counts as a change: a new menu)
    r"^📨 already answered \(.*\): https://\S+$|^🤖 auto-decided \(owner rule 2026-11-19, no hard gate\): \S+$",  # mc set, in place of the note
    r"↩️ owner reversed the auto-decision(?:\. Before: )?",  # src/ask/card-gate.ts
    re.escape(AUTO_APPROVED_MARK) + r" \(\S+\):(?: the job does the work this card names and asks again before a gated step\.)?",  # mc-autoclear R20
    r"🔓 Unblocked: \S+ done \(mc-prwatch\)\.",
    r"📦 Discord channel deleted; saved copy: \S+",  # mc
    r"🧹 tab closed \(.{0,120}?, \d\d:\d\d\)",  # mc-tabwatch
    r"🔧 Needs a check: its owner link \S+ is no live menu, Approve or secret drop \(answered, expired or a notice\); it was \w+\.",  # mc-autoclear R19
    r"🔧 Needs a check: it said \w+, but no surface had a live owner step for it \(mc-needs-invariant\)\.",
    r"🛑 Disarmed by owner \(trace page\) .{1,40}?: pre-approval revoked\.",  # mc-autogrind
    r"🛡️ Armed by owner \(trace page\) .{1,40}?: pre-approved for .{1,80}?\.(?: \(Approved: [^)]*\))?(?=\s|$)",
    r"▶️ Started by the owner \(trace page\) .{1,40}?: stop marker removed\.(?: Before: )?|✅ Owner approval .{1,200}? \(▶️ Start anyway\)",
    r"\[retry cap: (?:waits for the fix in [\w.-]+|the cause is fixed)\]",  # mc_retry_cause
    r"\[Unfinished work of a killed Mac run is on the rig branch [^\]]+\]|\[Changed rig files that a killed Mac run did not send are in [^\]]+\]"  # mc-mac-worker
    r"|\[A Mac job without a repo left commits on the branch [^\]]+ on omarchy-rig\.\]"
    r"|\[(?:Mac job moved to [^\]:]+: |moved from [^\],]+, no usable model there: )[^\]]*\](?: Work so far: rig branch \S+\.(?=\s|$))?(?: Files that could not be pushed: \S+ on \S+\.(?=\s|$))?",
    r"\[\w+ job (?:stopped on the Antigravity quota|hit Antigravity disabled/ToS error); [^\]]*\] mc-autogrind",  # mc-autogrind
    r"❔ Blocker unclear: .{1,300}?\. Question in the job channel\.",  # mc-audit
    r"🛡️ Blockers done \([^)]*\); owns open PR \S+: resumed\.",  # mc-autoclear R17
    r"^🛡️ PR guard: \S+ is .{1,60}? and no job owns it; resumed \(.{1,560}? \| ",  # mc_prguard
    # These notices take the place of the note (mc-spawn, mc-autogrind, mc-boat-worker).
    r"⏳ CI wait: PR #\S+ .{1,60}?; the resume waits for [\w, -]{1,300}\.|🔁 CI wait ended: PR #.{1,400}? \(the ended wait holds none\)\.",
    r"⏳ Boat had no paid time left; the job starts again on omarchy-rig|⏳ Boat has no paid time left; this Boat-only card starts when Boat accepts new sandboxes",
    r"⏳ every Boat Claude login is used up; the lane resumes at the reset",
    r"📥 Queued .{1,400}?\(queue \S+\)\.|⏸️ Held by dev-freeze-gate: .{1,400}?; mc-tick starts it when the freeze ends\.",
    r"📥 mc-spawn queue: the queued start failed \d+ times .{1,300}?; left the queue; needs check",
    r"🛡️ mc-spawn queue did not start this sweep hand-off .{1,600}? risk <value>\); needs check",
    r"^⛔ mc-spawn could not start the job: .{0,300}$|^\[prompt not submitted; needs check\] mc-spawn: tab .{0,400}$",  # with an error text
)))
_GATE_ASK = re.compile(r"\[([\w.-]{1,80})\] (.*?)(?: \(the automatic approval ended\))?(?: \(asked again \d+\))?\s*→ This card names an owner gate\. How should it go on\?")  # mc-autoclear r20
# The fixed answers that start nothing: they count for every note. "Drop the table" can be one of the choices, so it is not here.
_STARTS_NOTHING = re.compile(r"(?i)^\W*(?:other\W+)?(?:keep it parked|decide later|deny|no|not now|later)\W*$")
# His own words for a park, with a time or a reason behind it at most: "Keep it parked, too expensive". Not when they also order something.
_ONLY_PARKS = re.compile(r"(?i)^\W*(?:other\W+)?(?:please\s+)?(?:(?:keep|leave)\s+(?:(?:it|this|this card|the card)\s+)?parked|park(?:\s+(?:it|this card|this|the card))?)(?:\s+for now)?"
                         r"(?:\W*$|\s*[,;.:(–—-]|\s+(?:until|till|because|since|as|after|before)\b)")
_ORDERS = re.compile(r"(?i)\b(?:approved?|go(?:\s+ahead)?|start|yes|do|release|resume|run|but|except|and|then|instead|drop|delete|buy|pay|use|proceed|continue|launch|ship|deploy|send|move|build|merge|execute|make|finish|wipe|remove|switch)\b")


def starts_nothing(answer):
    """True when his answer starts no work, whatever the note says now."""
    a = str(answer or "")
    return bool(_STARTS_NOTHING.match(a) or (_ONLY_PARKS.match(a) and not _ORDERS.search(a)))
_CUT_FROM = 500  # tools cut a note at 560, 600 or 900 characters, not always with "…"


def own_text(note):
    """The words of the note itself, without tool text. An error text that asks for his approval stays."""
    one = lambda s: re.sub(r"\s+", " ", s).strip()
    keep = lambda m: m.group(0) if m.group(0).startswith(("⛔", "[prompt")) and OWNER_GATE_NOTE.search(m.group(0)) else " "
    old, s = None, one(str(note or ""))
    while s != old:  # a mark in front can stand behind another one
        old, s = s, one(TOOL_TEXT.sub(keep, s))
    return s


def note_changed(question, card, note):
    """True when `question` is the R20 gate question of `card` and the card's note is not the one it showed."""
    one = lambda s: re.sub(r"\s+", " ", str(s or "")).strip()
    m, now = _GATE_ASK.fullmatch(one(question)), own_text(note)
    if not m or m.group(1) != card or not now:  # no `now`: a tool took the place of the note, nothing to compare
        return False
    v = re.search(r"\(note shortened, version ([0-9a-f]{8}); full card: \S+\)$", m.group(2))
    part = re.sub(r"^…\s*|\s*…$", "", now)
    if v:  # a tool can have cut the end off, back to a sentence that the menu shows
        return v.group(1) not in [hashlib.sha256(x.encode()).hexdigest()[:8] for x in (now, one(note))] \
            and not (part and now.endswith("…") and m.group(2).startswith(part))
    asked = own_text(m.group(2))
    cut = bool(part) and (part != now or len(now) >= _CUT_FROM)  # a tool cut the start or the end off
    return asked != now and not (cut and (asked.startswith(part) or asked.endswith(part)))


def gate_questions(it, bot_dir=None, answered=False):
    """{message id: question} of the R20 gate menus of this card in the bot's asks.json. `answered`: only those with an answer.
    Not a menu that ↩️ Reverse posted (`reversed`): it has the old question on a card whose job can have changed the note before."""
    try:
        with open(os.path.join(_bot_dir(bot_dir), "asks.json"), encoding="utf-8") as f:
            sets = _ask_sets(json.load(f), "sets", "closed")
    except (OSError, ValueError, AttributeError):
        return {}
    out = {}
    for x in sets:
        qs = x.get("questions") or []
        m = _GATE_ASK.fullmatch(re.sub(r"\s+", " ", str(qs[0].get("question") or "")).strip()) if len(qs) == 1 and isinstance(qs[0], dict) else None
        if m and m.group(1) == it.get("id") and not qs[0].get("reversed") and (not answered or (x.get("answered") and not x.get("cancelled"))):
            out.update(dict.fromkeys(_ask_set_ids(x), qs[0]["question"]))
    return out


def answer_is_stale(it, menu, answer="", bot_dir=None):
    """True when an answer on the gate menu `menu` (message link or id) does not count for this card: the note changed after the
    menu was posted, and the answer is not one that starts nothing. Not on a running or done card: its notes are the job's own progress."""
    if it.get("s") in ("running", "done"):
        return False
    m = re.search(r"(\d+)$", str(menu or "").strip())
    q = gate_questions(it, bot_dir).get(m.group(1)) if m else None
    return bool(q) and not starts_nothing(answer) and note_changed(q, it.get("id"), it.get("n"))


def refuse_answer(it):
    """`mc` calls this when his answer on a gate menu does not count: mc-autoclear R20 asks again, with a question of its own."""
    it["gateAgain"] = True
    it["gateRefused"] = (it["gateRefused"] if isinstance(it.get("gateRefused"), int) else 0) + 1


def _started_since(cid, ms, spawn_dir=None):
    """True when mc-spawn started a job for card `cid` after `ms` (spawned.jsonl; it takes the row of a failed start out)."""
    d = spawn_dir or os.environ.get("MC_SPAWN_STATE") or os.path.join(os.path.expanduser("~"), ".local/state/mc-spawn")
    try:
        with open(os.path.join(d, "spawned.jsonl"), encoding="utf-8", errors="replace") as f:
            for line in f:
                if f'"{cid}"' in line:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(r, dict) and r.get("card") == cid and _num(r, "tsMs") > ms:
                        return True
    except OSError:
        pass
    return False


def approved_note_changed(it, bot_dir=None):
    """True when the note of an automatically approved card changed before its job started or went on. Behind that the notes are
    the job's own progress: only new_gate_question counts then. `gateRan` (keep_gates) = the approved card was running; a job that
    was there before the approval goes on without a new start."""
    if not it.get("autoApproved") or it.get("gateRan") or it.get("s") == "running":
        return False
    rec = _approval_record(it, bot_dir)
    return bool(rec) and note_changed(rec.get("question"), it.get("id"), it.get("n")) and not _started_since(it.get("id"), _num(rec, "at"))


def new_gate_question(it):
    """True when the note of an approved card asks for the owner's go-ahead again: before the approval mark, or behind it
    more often than at the release (`gateAsks`, see keep_gates)."""
    note, asks = str(it.get("n") or ""), it.get("gateAsks")
    return bool(OWNER_GATE_NOTE.search(note.partition(AUTO_APPROVED_MARK)[0])) or (isinstance(asks, int) and _gate_asks(note) > asks)


def approval_ended(it, mcdir):
    """True when mc-autogrind holds a card that was approved without a menu, and the owner did not say why: it asked again,
    its words now name a trading control, a harness change, a production database change or an unknown gate, or he answered the running job with neither a
    go-ahead nor a no. R20 then posts one menu."""
    if not it.get("autoApproved") or "owner-no" in (it.get("gateSeen") or []):
        return False
    block = card_approval_block(it, mcdir)
    return new_gate_question(it) or approved_note_changed(it) or bool(block and not block[1].startswith(HARNESS_MENTION)) \
        or (refused_on_a_menu(it, _bot_dir()) and not refused_on_a_menu(it, _bot_dir(), clear=True))


def gate_auto_approved(it, bot_dir=None):
    """True when the bot approved this card's gate question (field autoApproved = its 🤖 line), the card is still
    released (autostart; `mc set <id> backlog` and ↩️ Reverse end the release) and the owner did not reverse it. A new
    gate question or owner answer in the note ends it too: that one is about a concrete step. Read from the bot's
    decisions.jsonl, not only from the card: a sandboxed job can write a card field."""
    if str(it.get("autostart") or "").strip().lower() not in ("1", "true", "yes", "on"):
        return False
    note = str(it.get("n") or "")
    if OWNER_ANSWERED.search(note) or owner_said_no(note) or "owner-no" in (it.get("gateSeen") or []):
        return False
    rec = _approval_record(it, bot_dir)
    # His no on a menu of the running job: the bot writes no mark on a running card.
    return bool(rec) and not new_gate_question(it) and not approved_note_changed(it, bot_dir) and not refused_on_a_menu(it, _bot_dir(bot_dir))


def cut_note(text, cap=560):
    """The last `cap` characters of a card note, behind its approval mark when it has one: a cut mark would end the
    approval (card gate-menu-auto-approve)."""
    s = str(text or "").strip()
    said = re.match(r"(?s)📨 (?:already )?answered\b.*?(?:⏪ before: ?|$)", s) or re.match(_R2_ANSWER.pattern + r"\s*", s)
    if said and len(s) > cap:  # his whole answer stays in front: a cut one hides a no or a condition
        head, rest = said.group(0), s[said.end():]
        if not rest:
            return s if len(s) <= 4500 else s[:4000] + " … " + s[-cap:]  # tools append their marks here again and again
        return head + ("…" + rest[-cap:] if len(rest) > cap else rest)
    m = re.match(re.escape(AUTO_APPROVED_MARK) + r" \(\S+\):", s)
    if len(s) <= cap or not m:
        return s[-cap:]
    return m.group(0) + " …" + s[-(cap - m.end() - 2):]


def is_owner_errand(it):
    """Card owner-gate-false-positives-1127: a parked card the owner does himself (`owner` field set, or an
    owner-manual/macos-manual tag). Its `action` is the owner's own step, not a decision, so it needs no menu link:
    mc action accepts it without q and mc-autoclear R18 keeps it. The dashboard shows it as "👤 your errand"."""
    return it.get("s") in ("backlog", "planned", "partial", "blocked") and (
        it.get("owner") in (True, "true", "1", 1) or has_errand_tag(it))


# "Park it", "Let's keep it parked", "Not now". "Test it later" and "the backlog count" are no park.
_PARK_WORD = re.compile(r"(?i)\b(?:park(?:ed)?|on\s+(?:hold|ice)|(?:in|into|to)\s+(?:the\s+)?backlog|postponed?|shelved?|not\s+now)\b")
# "Never park this", "no need to park", "start the parked card", "autogrind parked it by mistake".
_NO_PARK = re.compile(r"(?i)\b(?:no|not|never|don.?t|doesn.?t|without|(?:re)?start|release|resume|retry|run)\b(?!\s+now\b)")


# A note that tells of his park: his name and the park word stand together. Machine notes hold both words too ("[parked
# blocker removed: x]", "Parked by autogrind, the owner did not answer").
_PARK_NOTE = re.compile(r"(?i)\bparked\W+(?:(?:by|per|at|for|on|as)\s+)?(?:the\s+)?(?:owner|jeff)\b"
                        r"|\b(?:owner|jeff)(?:\s+[\d-]+)?(?:\s+(?:said|says|answered|chose|picked|asked|wants|told\s+\w+))?(?:\s+to\b)?\W*"
                        r"(?:(?:keep|leave|put|move)\s+)?(?:(?:it|this|that|(?:the|this)\s+card)\s+)?" + _PARK_WORD.pattern[4:])


_ASKS = re.compile(r"(?i)\s*(?:did|do|does|should)\s+(?:i|we|you)\b")  # "Should I park this", without a question mark
_CARD_ID = r"[a-z0-9]+(?:-[a-z0-9]+)+"
# "Park it until card-c is done": card-c is not the card to park.
_PARK_REASON = re.compile(r"(?i)\b(?:until|till|after|before|because|since|while|when|once|if|unless|for|like|as)\b")


def _park_clauses(text):
    """The clauses of `text` that order a park or tell of one ("Not now, park it", "Park it, do not retry"). A question,
    a negation before the park word, a mistake, or a bot decision is none. A card id is a name: "Start menu-park-times" orders
    no park, "card-b: park it" is one clause, and "Park card-a and card-b" gives one for each card. What follows the park
    word as a reason or a time ("until card-c is done") is cut off."""
    if "auto-decided" in str(text) or "🤖" in str(text):
        return []
    text = re.sub(rf"(?i)(^\s*|[.,;!?|\n]\s*)((?:card\s+)?[`\[]?{_CARD_ID}[`\]]?)(?::|\s+[-–—])\s", r"\1\2 ", str(text or ""))
    # "Do not retry just park it" has two clauses, "Don't just park it" has one.
    parts = re.split(r"(?i)([.,;:!?|\n]|\s[-–—]+\s|\b(?:and|but|then|so|please)\b|(?<!not )(?<!n't )(?<!n’t )(?<!dont )(?<!never )\bjust\b)", text)
    out, more, sep = [], None, ""
    for x, end in zip(parts[::2], [*parts[1::2], ""]):
        # Ids become x of the same length: a park word in a card id is no order.
        bare = re.sub(rf"(?i)(?<![\w-])(?!re-park(?:ed)?(?![\w-])){_CARD_ID}(?![\w-])", lambda m: "x" * len(m.group(0)), x)
        m = _PARK_WORD.search(bare)
        if m and end != "?" and not _ASKS.match(x) and not _NO_PARK.search(bare[:m.start()]) and not re.search(r"(?i)\bmistake|\bwrong", x):
            out.append(x[:m.end()] + _PARK_REASON.split(x[m.end():])[0])
            # "Park this and card-b" goes on. "Park it, then card-b" and "Park it until card-b and card-c" do not.
            card = _PARKS_A_CARD.search(out[-1])
            more = None if re.search(rf"(?i){_CARD_ID}", x[(card or m).end():]) else bool(card)
        elif (more or (more is False and sep.lower() == "and")) and end != "?" and re.fullmatch(rf"(?i)\s*(?:card\s+)?[`\[]?{_CARD_ID}[`\]]?\s*", x):
            out.append(f"park {x.strip()}")
        elif x.strip():
            more = None
        sep = end or ""
    return out


def says_park(text):
    """True when `text` orders a park or tells of one (_park_clauses)."""
    return bool(_park_clauses(text))


def asks_unreadable(bot_dir=None):
    """True when the bot's asks.json is there but cannot be read: then a park answer on a menu cannot be seen."""
    path = os.path.join(_bot_dir(bot_dir), "asks.json")
    try:
        with open(path, encoding="utf-8") as f:
            return not isinstance(json.load(f), dict)
    except (OSError, ValueError):
        return os.path.exists(path)


MENU_PARK = "the owner's answer on a menu of this card"


# A question about a card names it so: "[card-id] ...", "🧱 `card-id`: ...", "Card card-id: ...".
_NAMES_A_CARD = re.compile(rf"^\W*\[[\w-]+\]|`{_CARD_ID}`|\b[Cc]ard\s+{_CARD_ID}")
# The card that a clause parks: "Park card-b", "keep `card-b` parked", "card-b park it". Any other id in it is a reason or a
# part of a name: "Park card-a instead of card-b", "Keep parked behind `card-b`", "Park the `card-b` change".
_PARKS_A_CARD = re.compile(rf"(?i)(?:\b(?:park|keep|leave|put|move)\s+(?:parked\s+)?(?:the\s+)?|^\s*)(?:card\s+)?(?:[`\[]([\w-]+)[`\]]|({_CARD_ID}))(?![\w-])"
                           r"(?=\W*$|\W*[&+/]|\s+(?:park(?:ed)?|on|in|into|to|now|instead|again|too|also|today|should|must|can|stays?|is|be|not)\b)")


def _parks(clause, cid, about, known):
    """True when park clause `clause` parks card `cid`. `about`: the question is about that card, so words that name no card
    park it. `known`: lower case card ids of the bot's records. An unknown word is a card when it has two hyphens and is
    not the start of `cid`: "Park the roll-out" names no card."""
    m = _PARKS_A_CARD.search(clause)
    name = (m.group(1) or m.group(2)).lower() if m else ""
    if name == cid.lower():
        return True
    return about and not (name and (m.group(1) or name in known or (
        name.count("-") > 1 and not cid.lower().startswith(name))))


def _sub(x, k, kind=dict):
    return x[k] if isinstance(x.get(k), kind) else kind()


def _bare(text):
    return text.strip().removeprefix("Other: ").strip()[:4000]  # as addWord in src/ask/ask-repeat.ts stores it


def _words(x, q):
    """[(text, epoch ms or 0 = unknown, kind)] of the owner on question `q` of ask set `x`. `ownerSaid` holds each with its own
    time (src/ask/ask.ts, card menu-park-answer-times); an answer from before that field has the time of the set. Kinds:
    "answer" = it answered the question; "open" = that answer only asks back or defers; "reply" = a deferral ("Not now") or a
    later comment; "replaced" = he answered the question after it."""
    qid = str(q.get("id"))
    said = [w for w in _sub(_sub(x, "ownerSaid"), qid, list) if isinstance(w, dict) and w.get("text")]
    last = max([_num(w, "at") for w in said if w.get("answer") and not w.get("open")], default=0)
    out = [(str(w["text"]), _num(w, "at"), "replaced" if _num(w, "at") < last
            else "open" if w.get("open") else "answer" if w.get("answer") else "reply") for w in said]
    if x.get("answerVia") == "auto" or x.get("cancelled"):
        return out
    given = _sub(x, "answers").get(qid)
    given = [str(v) for v in (given if isinstance(given, list) else [given]) if v]
    # A tap after a ✅ or a reply on the same menu moves only `ownerAt`; `closedAt` can be hours after the answer.
    owner, closed = _num(x, "ownerAt"), _num(x, "closedAt")
    if x.get("ownerSaid") and closed:
        owner = min(owner, closed)  # an old answer in a set that got new words after it closed
    old = max(_num(x, "answeredAt"), owner) or closed
    # The bot dates each picked answer on its own (responseTime in src/ask/foldstate.ts); a later tap on another question moved `ownerAt`.
    i = next((str(n) for n, z in enumerate(_sub(x, "questions", list)) if z is q), "")
    picked = next((t for k in ("responseTimes", "responded") if (t := _num(_sub(_sub(x, k), i), "at"))), old)
    whole = str(x.get("answer") or "") if len(_sub(x, "questions", list)) < 2 else ""
    known, answer = {w for w, _, _ in out}, _bare("; ".join(given))
    return [*out, *([(v, picked, "answer") for v in given] if answer not in known else []),
            *([(whole, old, "answer")] if whole.strip() and _bare(whole) not in known | {answer} else [])]


def _norm_question(q):
    return re.sub(r"[^a-z0-9]+", " ", str(q.get("question") or "").lower()).strip()  # normQ in src/ask/reask.ts


def _answered_on(sets, x, q, cid, since, reply=False):
    """True when the owner answered question `q` of set `x` at `since` or later on a menu of card `cid`. A park is no such answer.
    The bot can copy an answer later: his own time counts. `reply`: his words on `x` left it open, so these answers count too:
    without a card in the same channel, on the menu that took over `x` (`folded`) or this question (`standsFor`), and on a menu
    with other questions still open."""
    mine, stands = {str(m) for m in _sub(x, "messageIds").values()}, lambda y, z: cid in _sub(_sub(y, "standsFor"), str(z.get("id")), list)
    for y in sets:
        if y is x or not (reply or y.get("answered")) or y.get("cancelled") or y.get("answerVia") == "auto":
            continue
        took = reply and bool(mine & {str(m) for m in _sub(y, "folded", list)})
        own, card = y.get("card") == cid, y.get("card")
        if not own and (not reply or (card and not (took and not x.get("card")))):
            continue
        near = own or took or y.get("channelId") == x.get("channelId")
        asked = [z for z in _sub(y, "questions", list) if isinstance(z, dict)]
        # The job can replace a menu with a reworded one (closable in src/main/owner-questions.ts): the one question of `x` went
        # into the only question of `y`, or into the only one that stands for the card.
        into = [z for z in asked if stands(y, z)] or asked if took and len(_sub(x, "questions", list)) == 1 else []
        for z in asked:
            if _sub(y, "clarify").get(str(z.get("id"))):
                continue
            # The bot also folds a reworded question with the same id within one card (repeatKey in src/ask/ask-repeat.ts).
            same = _norm_question(z) == _norm_question(q) or into == [z] or (took and card == x.get("card") and z.get("id") == q.get("id")
                                                              and not re.fullmatch(r"q\d+_*", str(q.get("id"))))
            if same and (near or stands(y, z)) \
                    and any(k == "answer" and at >= since and not says_park(w) for w, at, k in _words(y, z)):
                return True
    return False


def _menu_parks(it, bot_dir=None):
    """Epoch ms (0 = unknown) of each park answer or reply of the owner for this card in the bot's records (asks.json)."""
    try:
        with open(os.path.join(_bot_dir(bot_dir), "asks.json"), encoding="utf-8") as f:
            asks = json.load(f)
    except (OSError, ValueError):
        return
    cid = str(it.get("id"))
    whole = re.compile(rf"(?i)(?<![\w-]){re.escape(cid)}(?![\w-])")  # "vertex-ui" is not "vertex-ui-pause"
    linked = {str(m) for k in ("asked", "askedQ") for m in _sub(it, k, list)}
    sets = _ask_sets(asks if isinstance(asks, dict) else {}, "closed", "sets")
    stands = lambda x, q: _sub(_sub(x, "standsFor"), str(q.get("id")), list)
    known = {str(c).lower() for x in sets for c in (x.get("card"), *(c for q in _sub(x, "standsFor") for c in stands(x, {"id": q}))) if c}
    for x in sets:
        qs = [q for q in _sub(x, "questions", list) if isinstance(q, dict)]
        own = x.get("card") == cid
        # Another card's menu counts by its own messages only: two cards can come from one message of the owner.
        ids = _ask_set_ids(x) if not x.get("card") else [*_sub(x, "messageIds").values(), *_sub(x, "partIds", list)]
        link = not own and bool(linked & {str(m) for m in [*ids, *_sub(x, "folded", list)]})
        for q in qs:
            text = str(q.get("question") or "")
            if own:
                about = len(qs) < 2 or bool(whole.search(text)) or not _NAMES_A_CARD.search(text)
            elif cid in stands(x, q):  # his answer on the card's own menu wins (ownAnswer in src/ask/ask.ts)
                about = not _answered_on(sets, x, q, cid, _num(x, "createdAt"))
            else:
                about = link and (len(qs) < 2 or bool(whole.search(text))) or text.startswith(f"[{cid}] ")
            for said, at, kind in _words(x, q):
                named = cid.lower() in said.lower()
                if not (named or about) or not (parks := _park_clauses(said)):
                    continue
                if about and (kind == "replaced" or (kind == "reply" and at and _answered_on(sets, x, q, cid, at + 1, reply=True))):
                    continue  # "Not now", then he answered the question, here or when the job asked it again
                if any(_parks(c, cid, about, known) for c in parks):
                    yield at


def parked_on_a_menu(it, bot_dir=None):
    """True when the owner parked this card with an answer or a reply on a menu."""
    return any(True for _ in _menu_parks(it, bot_dir))


def ran_after_menu_park(it, started_s, bot_dir=None):
    """True when the only word of the owner that parks this card is an answer on a menu (`parkedBy` = MENU_PARK), and the last
    job of the card started after it (`started_s`, epoch seconds, 0 = unknown): a gate question in the note can then be newer
    than his answer. An answer without a known time counts as his last word."""
    if it.get("parkedBy") != MENU_PARK or not started_s:
        return False
    at = list(_menu_parks(it, bot_dir))
    return bool(at) and all(0 < t < started_s * 1000 for t in at)


def owner_parked(it, bot_dir=None):
    """The owner's own word that parked this card, or "": the link of `mc set <id> backlog --owner-answer`, a park answer in
    the note or on one of the card's menus (never a bot auto-answer), or a note that says he parked it."""
    if it.get("parkedBy"):
        return f"the owner parked it: {it['parkedBy']}"
    note = _own_note(str(it.get("n") or "")).split("⏪ before:")[0]
    m = re.search(r"📨 (?:already )?answered\b(?:\s+\d{1,2}:\d{2})?:?([^\n|]*)", note)
    if m and says_park(m.group(1)):
        return "the owner's answer in the note"
    for x in re.split(r"[.;!?|\n](?=\s|$)", re.sub(r"\[[^\]\n]*\]", " ", note)):
        m = _PARK_NOTE.search(x)
        if m and "🤖" not in x and "auto-decided" not in x and not _NO_PARK.search(x[:m.start()]):
            return "the note says that the owner parked it"
    # Any park answer holds the card. No later answer ends it here: "Start bar now" or "Retry with backoff" can be about
    # something else. A release moves the card out of backlog, or sets autostart.
    return MENU_PARK if parked_on_a_menu(it, bot_dir) else ""


def owner_park(it, bot_dir=None):
    """Card autogrind-never-park (owner 2026-12-26: "never park anything in the backlog unless I say so"): why this card
    may be parked in backlog, or "" when only software puts it there. His gates and errands stay as they are."""
    if is_gate(it):
        return "gate card"
    if it.get("owner") in (True, "true", "1", 1) or has_errand_tag(it):
        return "the owner's own errand"
    risk = str(it.get("risk") or "").strip().lower()
    if risk in DANGEROUS:
        return f"owner gate: risk {risk}"
    if OWNER_GATE_NOTE.search(_own_note(str(it.get("n") or ""))):
        return "owner gate in the note"
    return owner_parked(it, bot_dir)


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
