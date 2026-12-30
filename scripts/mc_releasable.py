#!/usr/bin/env python3
"""Releasable-card auto-check & automatic owner-menu fallback (card autogrind-releasable-auto-check).

Implements the owner's hard rule (2026-12-04,
https://discord.com/channels/1450000000033554432/1450000000348127232/1450000001384120320):
1. Any `planned` (or eligible parked) card that is unblocked and NOT genuinely calendar-blocked
   (future `until` / future date / closed deploy window) or gated by a required owner gate
   (trading orders/arming, risk settings, money movement, security/credentials/access,
   destructive/irreversible work, paid cost, true physical `owner-manual`, explicit owner holds,
   KB builds) must either auto-start immediately or, if held by a non-required
   guard, automatically surface a card-bound owner ask menu with a dark PNG infographic.
2. Pure false-positive guard helpers shared with `scripts/mc-autogrind`:
   - `until_expired`: expired valid ISO `until` timestamp clears stale elapsed-time `TIME_GATE`
     and purely time-only `COND_GATE` matches.
"""
from __future__ import annotations

import hashlib
import html
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.request
from typing import Any

HERE = os.path.dirname(os.path.realpath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)
import mc_decisions  # noqa: E402
import mc_dev_detail  # noqa: E402  test cleanup and test runs are no owner question (card ask-no-developer-detail)
import mc_gates  # noqa: E402

HOME = os.path.expanduser("~")
ASK_BACKOFF_H = 6
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
DISCORD_MSG_URL_RE = re.compile(r"^https://discord\.com/channels/\d+/\d+/\d+$")
_LEDGER_STATE_KEYS = (
    "approvedUrl",
    "approvedMs",
    "holds",
    "qid",
    "askedMs",
    "url",
    "alreadyAnsweredMs",
    "answeredRule",
    "answeredUrl",
    "decidedMs",
    "decidedRule",
    "postFailedMs",
)


def is_entry_latched(entry: dict[str, Any] | None, *, rule: str | None = None, now_ms: int | None = None, include_failed: bool = False) -> bool:
    """True when a releasable/skipheal ledger entry already owns or latched a card (askedMs, alreadyAnsweredMs,
    decidedMs, or optionally an active postFailedMs backoff). When `rule` is given, `alreadyAnsweredMs`/`decidedMs`
    match only while the latched rule equals `rule` (so a genuinely new guard can still surface)."""
    if not isinstance(entry, dict):
        return False
    if entry.get("askedMs"):
        return True
    if entry.get("alreadyAnsweredMs"):
        latched_rule = entry.get("answeredRule") or entry.get("rule")
        if rule is None or not latched_rule or latched_rule == rule:
            return True
    if entry.get("decidedMs"):
        latched_rule = entry.get("decidedRule") or entry.get("rule")
        if rule is None or not latched_rule or latched_rule == rule:
            return True
    if include_failed and entry.get("postFailedMs") and now_ms is not None:
        if now_ms - int(entry["postFailedMs"]) < ASK_BACKOFF_H * 3600_000:
            return True
    return False


def _set_ledger_state(led: dict[str, Any], cid: str, **fields: Any) -> dict[str, Any]:
    """Write a clean mutually-exclusive ledger transition, popping stale keys from prior states."""
    e = led.setdefault(cid, {})
    for k in _LEDGER_STATE_KEYS:
        e.pop(k, None)
    e.update(fields)
    return e


def _valid_msg_url(u: Any) -> str:
    s = str(u or "").strip()
    return s if DISCORD_MSG_URL_RE.match(s) else ""


def _extract_menu_url(res: Any, qid: str) -> tuple[str, str]:
    """Extract `(menu_url, kind)` from a `/post` response with unified precedence:
    `asks` -> `stillOpen` -> `alreadyAnswered` -> `decided` -> `none`.
    Never falls back to bare `res['url']` (prose header), preventing `Not on Needs you` spam."""
    if not isinstance(res, dict):
        return "", "none"
    asks = res.get("asks") or []
    qid40 = str(qid or "")[:40]
    first_valid = ""
    q_count = 0
    for a in asks:
        if not isinstance(a, dict):
            continue
        for q in (a.get("questions") or []):
            if not isinstance(q, dict):
                continue
            q_count += 1
            u = _valid_msg_url(q.get("url"))
            if not u:
                continue
            if not first_valid:
                first_valid = u
            if q.get("id") in (qid, qid40):
                return u, "asked"
    if q_count == 1 and first_valid:
        return first_valid, "asked"
    for so in (res.get("stillOpen") or []):
        if isinstance(so, dict):
            u = _valid_msg_url(so.get("url"))
            if u:
                return u, "stillOpen"
    if res.get("alreadyAnswered"):
        return "", "alreadyAnswered"
    if res.get("decided"):
        return "", "decided"
    return "", "none"
# ------------------------------------------------------------------ guard helpers (pure, fail-closed)

WAIT_OVER_MARK = re.compile(r"\[reconcile:\s*wait\s+over\s*->\s*planned\]", re.I)

# Anchored clause matcher: after `hold until|for` or `parked until`, the ENTIRE clause up to sentence/clause
# boundary (`.`, `;`, `\n`, `)`, `,`, or end-of-string) must be purely a date/elapsed-time phrase.
# Bare `m` is intentionally excluded (avoids matching `10m users`). Compound non-time conditions like
# "hold until 2026-12-03 and Node 26 lands" or "hold until 24h after PR #99 merges" do NOT match and stay held.
_COND_TIME_CLAUSE = re.compile(
    r"^\s*(?:the\s+|about\s+|around\s+|~\s*)?(?:"
    r"\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?"
    r"|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|"
    r"sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:,?\s+\d{4})?"
    r"|(?:after\s+)?(?:\d+|a\s+few|some)\s*(?:min(?:ute)?s?|h|hr?s?|hours?|d|days?|w|weeks?)"
    r"|tomorrow|tonight|next\s+(?:week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)"
    r"|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)"
    r"|market\s+(?:close|open)|end\s+of\s+(?:day|week)|eod"
    r")(?:\s+(?:after\s+)?(?:\d+\s*(?:h|hr?s?|hours?|d|days?)\s+)?(?:dry[- ]run|soak)(?:\s+(?:period|time|window))?)?"
    r"(?:\s+(?:completes?|passes?|ends?|finishes?|is\s+over|elapses?))?"
    r"(?:\s+for\s+(?:dry[- ]run|soak)(?:\s+(?:verification|review|check|log|data))?)?"
    r"\s*(?:$|[.;,\n)])",
    re.I,
)

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
_XML_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def until_expired(card: dict[str, Any] | None, now_s: float) -> bool:
    """True when card carries a valid ISO `until` timestamp that is now in the past (<= now_s)."""
    u = str((card or {}).get("until") or "").strip()
    if not u:
        return False
    ts = mc_gates.until_ts_s(u)
    return ts is not None and ts <= now_s


def split_reconciled_wait_note(note: str) -> tuple[str, str]:
    """Split `note` at the last `[reconcile: wait over -> planned]` marker into (pre_marker, post_marker).
    Returns ("", note) when no marker is present."""
    s = note or ""
    last = None
    for m in WAIT_OVER_MARK.finditer(s):
        last = m
    return (s[:last.start()], s[last.end():]) if last else ("", s)


def strip_reconciled_wait_prefix(note: str) -> str:
    """When `note` carries mc-audit F8's `[reconcile: wait over -> planned]` marker, return only the
    suffix AFTER the last marker so pre-marker stale time-gate phrases are cleared while any NEW
    time-gate prose appended after the reconcile still holds."""
    return split_reconciled_wait_note(note)[1]


def has_wait_over_mark(note: str) -> bool:
    return bool(WAIT_OVER_MARK.search(note or ""))


def cond_gate_match(text: str, cond_re: re.Pattern[str], time_wait_cleared: bool) -> re.Match[str] | None:
    """First active COND_GATE match in `text`. When `time_wait_cleared` is True (structured `until` expired or
    reconciled), matches whose entire clause is purely a date/elapsed-time expression are ignored;
    real non-time or compound condition waits ('hold until runtime is Node 26', 'hold until 2026-12-03 and Node 26 lands')
    still match."""
    s = text or ""
    if not time_wait_cleared:
        return cond_re.search(s)
    for m in cond_re.finditer(s):
        tail = s[m.end():m.end() + 160]
        if not _COND_TIME_CLAUSE.match(tail):
            return m
    return None



# ------------------------------------------------------------------ releasable-card classification

# Auto-clearing, active-work, or already-open holds (wait normally; do NOT nag owner).
TEMP_OR_ACTIVE_RULES = frozenset({
    "until",
    "date-text",
    "window",
    "svc-window",
    "blocked-by",
    "job",
    "spawn-queue",
    "slot",
    "budget",
    "lane",
    "freeze",
    "cooldown",
    "host-step",  # card autodecide-routine-sandbox-release: host code checks or does the card's step now
    "refused",
    "recent",
    "boot",
    "external",
    "owner-action",
    "owner-question",
    "tries",
})

CALENDAR_RULES = frozenset({"until", "date-text", "window", "svc-window"})

# Required owner gates & fail-closed guards per AGENTS.md & owner hard rule 2026-12-04 (never auto-bypassed):
REQUIRED_OWNER_RULES = frozenset({
    "arming",
    "engine-deploy",
    "trading-stack",
    "risk-declared",
    "secrets",
    "destructive",
    "park-gate",
    "park-unreadable",
    "owner-field",
    "owner-manual",
    "owner-input",
    "skip-stack",
    "hold",
    "paused",
    "pause-gate",
    "gate-card",
    "kb",
    "unknown",
})

# Explicit allowlist of non-required guards that may surface a releasable-card owner menu.
# Anything outside this allowlist fails closed as `required-gate`.
NON_REQUIRED_HOLD_RULES = frozenset({
    "svc-release",
    "ingest-release",
    "risk-conflict",
    "park-time",
    "text-time",
    "cond-wait",
    "qvps-in-code",
    "repo",
    "host-ro-path",
    "isolate-off",
    "task-lint",
    "unclear",
    "id",
    "other-host",
})

RISK_MENU_RULES = frozenset({"svc-release", "ingest-release", "risk-conflict", "qvps-in-code"})
HOST_RULES = frozenset({"isolate-off", "host-ro-path"})  # the job needs rig access that a sandboxed job does not have
_OWN_STEP = re.compile(r"^needs your yes: (.+)$", re.S)  # mc_host_steps gave this one step to the owner
_ON = ("1", "true", "yes", "on")


def _has_live_job(card: dict[str, Any]) -> bool:
    v = card.get("job")
    if isinstance(v, list):
        return any(str(x).strip() for x in v)
    return bool(str(v or "").strip())


def _is_releasable_state(card: dict[str, Any], now_s: float) -> bool:
    """Planned cards always participate; backlog cards participate when explicitly released (`autostart`)
    or carrying an expired structured `until`; partial cards participate ONLY when held on an outside-sandbox
    receipt/note (`isolate-off`, card ux-audit-c-20261214) so they surface an owner menu instead of stalling."""
    st = card.get("s")
    if st == "planned":
        return True
    if st == "backlog":
        auto_ok = str(card.get("autostart") or "").strip().lower() in _ON
        return auto_ok or until_expired(card, now_s)
    if st == "partial":
        return mc_gates.note_needs_isolate_off(card.get("n"))
    return False


def _answered_block(card: dict[str, Any]) -> bool:
    """A partial card whose note his answer replaced (the bot's "📨 answered"): checked for an approval, never for a menu."""
    return card.get("s") == "partial" and bool(mc_gates.OWNER_ANSWERED.search(str(card.get("n") or "")))


def classify_card(
    card: dict[str, Any],
    *,
    gates: list[dict[str, Any]] | None = None,
    skipped_why: str = "",
    started: bool = False,
    now_s: float | None = None,
    service_ok: bool | None = None,
) -> dict[str, Any]:
    """Classify one card for the releasable-card check (fail-closed on cut, unknown, unsafe, or unlisted rules)."""
    now_s = time.time() if now_s is None else float(now_s)
    cid = str(card.get("id") or "")
    if not cid or card.get("s") in ("done", "running") or _has_live_job(card):
        return {"id": cid, "verdict": "not-candidate", "rule": None, "reason": "not an idle candidate", "gates": []}
    if started:
        return {"id": cid, "verdict": "auto-start", "rule": None, "reason": "ready to auto-start", "gates": []}
    if card.get("q") or card.get("action"):
        return {"id": cid, "verdict": "already-open", "rule": "owner-question" if card.get("q") else "owner-action",
                "reason": "owner menu or action already open", "gates": list(gates or [])}
    no_menu = None if _is_releasable_state(card, now_s) else {
        "id": cid, "verdict": "not-candidate", "rule": None,
        "reason": f"state {card.get('s')!r} is not releasable without autostart or expired until", "gates": []}
    if no_menu and not _answered_block(card):
        return no_menu

    gs = [dict(g) for g in (gates or [])]
    seen_rules = {g.get("rule") for g in gs}
    why_str = str(skipped_why or "")
    if why_str.startswith("no repo") and "repo" not in seen_rules:
        gs.append({"rule": "repo", "kind": "fix", "clears": "agent", "reason": why_str, "matched": "", "eta": None})
        seen_rules.add("repo")
    elif why_str.startswith("host ") and "another machine" in why_str and "other-host" not in seen_rules:
        gs.append({"rule": "other-host", "kind": "fix", "clears": "owner", "reason": why_str, "matched": "", "eta": None})
        seen_rules.add("other-host")

    if not gs:
        return {"id": cid, "verdict": "auto-start", "rule": None, "reason": "all guards clear", "gates": []}

    # 1. Open owner question/action takes precedence.
    for g in gs:
        if g.get("rule") in ("owner-question", "owner-action"):
            return {"id": cid, "verdict": "already-open", "rule": g["rule"], "reason": g.get("reason") or g["rule"], "gates": gs}

    # 2. Fail-closed on required owner gates, cut hold lists, unknown rules, and kind="unsafe".
    for g in gs:
        r = g.get("rule")
        if g.get("cut") or r in REQUIRED_OWNER_RULES or g.get("kind") == "unsafe":
            return {"id": cid, "verdict": "required-gate", "rule": r or "unknown", "reason": g.get("reason") or str(r or "unknown"), "gates": gs}

    # 3. Genuine blockers, calendar waits, closed deploy windows, or temporary capacity/cooldown waits.
    for g in gs:
        r = g.get("rule")
        if r == "blocked-by":
            return {"id": cid, "verdict": "blocked", "rule": r, "reason": g.get("reason") or r, "gates": gs}
        if r in CALENDAR_RULES:
            return {"id": cid, "verdict": "calendar-wait", "rule": r, "reason": g.get("reason") or r, "gates": gs}
        if r in TEMP_OR_ACTIVE_RULES:
            return {"id": cid, "verdict": "calendar-wait", "rule": r, "reason": g.get("reason") or r, "gates": gs}

    # 4. Special off-hours window check for unreleased `service-deploy` cards:
    if "svc-release" in seen_rules:
        off_hours = mc_gates.service_start_ok(now_s) if service_ok is None else bool(service_ok)
        if not off_hours:
            return {
                "id": cid,
                "verdict": "calendar-wait",
                "rule": "svc-window",
                "reason": "service deploy waits for off-hours window (after 16:00 ET / weekend) before surfacing release menu",
                "gates": gs,
            }

    # 5. Strict allowlist: EVERY remaining gate must be in NON_REQUIRED_HOLD_RULES; otherwise fail closed.
    for g in gs:
        r = g.get("rule")
        if r not in NON_REQUIRED_HOLD_RULES:
            return {"id": cid, "verdict": "required-gate", "rule": r or "unknown", "reason": g.get("reason") or str(r or "unknown"), "gates": gs}

    primary = gs[0]
    # Card gate-menu-rig-wording (owner 2026-12-27): his earlier yes to this rig step ends the question. Chief starts the job.
    only_rig = all(g.get("rule") in HOST_RULES and not _OWN_STEP.match(str(g.get("reason") or "")) for g in gs)
    dev = ""
    if only_rig:
        url, who = rig_approval(card, gs, now_s)
        if url:
            return {"id": cid, "verdict": "owner-approved", "rule": str(primary.get("rule")), "approvedUrl": url,
                    "reason": f"{who} this rig step ({url}); Chief starts it", "gates": gs}
        dev = "" if no_menu else dev_decision(card, gs, now_s)
    if no_menu:
        return no_menu  # his answer said something else: Chief reads it
    return {
        "id": cid,
        "verdict": "surface-menu",
        "rule": str(primary.get("rule") or "non-required"),
        "reason": str((primary.get("rule") in HOST_RULES and host_reason(gs)) or primary.get("reason") or why_str or primary.get("rule") or "held by automatic hold"),
        "matched": str(primary.get("matched") or ""),
        "devDetail": dev == "post",
        "vainYes": mc_gates.last_host_yes_ms(cid, HOST_NEEDS) if only_rig
        else mc_gates.last_host_yes_ms(cid, (PLAIN_WALL[primary["rule"]],), vias=("other",)) if primary.get("rule") in PLAIN_WALL else 0,
        "gates": gs,
    }


def releasable_menu_due(
    cards: list[dict[str, Any]],
    starts: list[tuple[dict[str, Any], str]],
    skipped: list[tuple[str, str]],
    gates_out: dict[str, dict[str, Any]],
    explained: dict[str, str] | None,
    led: dict[str, Any],
    now_ms: int,
    *,
    now_s: float | None = None,
    skipheal_ids: set[str] | tuple[str, ...] = (),
    skipheal_led: dict[str, Any] | None = None,
    service_ok: bool | None = None,
) -> list[tuple[dict[str, Any], str, str, str]]:
    """Update releasable ledger `led` and return [(card, rule, reason, matched)] that need an automatic
    owner ask menu RIGHT NOW (0h wait once available). Skips cards absent from `gates_out` (fail-closed)."""
    now_s = (now_ms / 1000.0) if now_s is None else float(now_s)
    by = {c.get("id"): c for c in cards if c.get("id")}
    started_ids = {c.get("id") for c, _ in (starts or [])}
    skipped_map = dict(skipped or [])
    skipheal_set = set(skipheal_ids or ())
    sh_led = skipheal_led or {}
    for cid in [k for k, v in led.items() if not isinstance(v, dict)]:
        led.pop(cid)  # a broken entry would stop this check on every run
    g_map = gates_out or {}

    due_map: dict[str, tuple[dict[str, Any], str, str, str]] = {}
    approved: dict[str, dict[str, Any]] = {}
    for c in cards:
        cid = str(c.get("id") or "")
        if not cid or not (_is_releasable_state(c, now_s) or _answered_block(c)):
            continue
        if cid not in g_map:
            continue  # fail-closed: never assume empty gates when absent from gates_out
        if cid in skipheal_set or is_entry_latched(sh_led.get(cid)):
            continue
        # Card gate-menu-auto-approve: Chief has the approval turn of this card. No second question in the first 24 h.
        if now_ms - int(c.get("cts") or 0) < 24 * 3600_000 and mc_gates.gate_auto_approved(c):
            continue
        g_entry = g_map[cid] or {}
        res = classify_card(
            c,
            gates=g_entry.get("gates"),
            skipped_why=skipped_map.get(cid, ""),
            started=cid in started_ids,
            now_s=now_s,
            service_ok=service_ok,
        )
        if res["verdict"] == "surface-menu":
            hit = res.get("matched") or (explained or {}).get(cid) or ""
            more = {k: res[k] for k in ("vainYes", "devDetail") if res[k]}
            due_map[cid] = ({**c, **more} if more else c, res["rule"], res["reason"], hit)
        elif res["verdict"] == "owner-approved":
            approved[cid] = {"sinceMs": (led.get(cid) or {}).get("sinceMs") or now_ms, "rule": res["rule"], "reason": res["reason"],
                             "approvedUrl": res["approvedUrl"], "approvedMs": now_ms,
                             "holds": [{k: g.get(k) for k in ("rule", "reason", "matched")} for g in res["gates"]]}

    # Prune cards no longer needing a releasable menu (keep active latches while card is not done/running/started).
    for cid in [k for k in led if k not in due_map]:
        c = by.get(cid) or {}
        if not is_entry_latched(led.get(cid)) or c.get("s") in (None, "done", "running") or cid in started_ids:
            led.pop(cid, None)
    led.update(approved)  # no menu; mc-audit hands the card to Chief (kind "rig-approved")

    out: list[tuple[dict[str, Any], str, str, str]] = []
    for cid, (c, rule, reason, hit) in due_map.items():
        was = led.get(cid) or {}
        if was.get("approvedUrl") or (was.get("qid") and was["qid"] != _ask_qid(cid, rule, _host_key(c, rule, reason))):
            led.pop(cid)  # his yes does not cover this hold any more, or the old menu asked for another rig step
        e0 = led.get(cid) or {}
        has_terminal_latch = bool(e0.get("alreadyAnsweredMs") or e0.get("decidedMs"))
        if has_terminal_latch:
            latched_rule = e0.get("answeredRule") or e0.get("decidedRule") or e0.get("rule")
            if not latched_rule or latched_rule == rule:
                continue
            led.pop(cid, None)
            e0 = {}
        # If the card returned to a releasable state with no open q/action AFTER a real posted ask, allow re-surfacing.
        asked_ms = int(e0.get("askedMs") or 0)
        card_cts = int(c.get("cts") or 0)
        if asked_ms and _is_releasable_state(c, now_s) and not c.get("q") and not c.get("action") and card_cts > asked_ms:
            led.pop(cid, None)
        e = led.setdefault(cid, {"sinceMs": now_ms, "rule": rule, "reason": reason})
        if e.get("rule") != rule and not is_entry_latched(e):
            e.update({"sinceMs": now_ms, "rule": rule, "reason": reason})
        if is_entry_latched(e, rule=rule):
            continue
        if e.get("postFailedMs") and now_ms - int(e["postFailedMs"]) < ASK_BACKOFF_H * 3600_000:
            continue
        out.append((c, rule, reason, hit))
    return out


# ------------------------------------------------------------------ dark infographic renderer

def _clip(s: str, n: int) -> str:
    s = _ANSI_RE.sub("", str(s or ""))
    s = _XML_CTRL_RE.sub("", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s if len(s) <= n else s[: max(1, n - 1)].rstrip() + "…"


def _visual_dir(out_dir: str | None = None, *, dry_run: bool = False) -> str:
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
        return out_dir
    if dry_run:
        tmp_dir = "/tmp/mc-releasable-visuals"
        os.makedirs(tmp_dir, exist_ok=True)
        return tmp_dir
    env_dir = os.environ.get("MC_RELEASABLE_VISUAL_DIR")
    if env_dir:
        os.makedirs(env_dir, exist_ok=True)
        return env_dir
    docs_dir = os.path.join(HOME, "Documents", "reports", "autogrind")
    try:
        if os.path.isdir(os.path.join(HOME, "Documents", "reports")):
            os.makedirs(docs_dir, exist_ok=True)
            return docs_dir
    except OSError:
        pass
    tmp_dir = "/tmp/mc-releasable-visuals"
    os.makedirs(tmp_dir, exist_ok=True)
    return tmp_dir


# Card autodecide-routine-sandbox-release (owner 2026-12-23): menus say what the job does, never how it is held.
_PLAIN_RULE = {"isolate-off": "Needs the rig", "host-ro-path": "Needs the rig", "svc-release": "Service change",
               "ingest-release": "Data install"}


def _display_reason(reason: str) -> str:
    """Strip internal CLI/flag hints from gate reasons before rendering Discord menu copy or PNGs."""
    s = str(reason or "").strip()
    if not s:
        return s
    if re.match(r"(?i)^service deploy waits: autostart has no host release record", s):
        return "service deploy waits for a verified host release"
    if re.match(r"(?i)^service deploy waits for the owner's release \(autostart\)$", s):
        return "service deploy waits for your release"
    if re.match(r"(?i)^ingest install waits: set the card fields risk ingest-install and autostart 1$", s):
        return "rig ingest install waits for your release"
    if re.match(r"(?i)^ingest install waits for a release \(autostart\)$", s):
        return "rig ingest install waits for your release"
    if re.match(r"(?i)^needs (?:an )?unsandboxed host run|^edits a read-only host path|^needs host run:", s):
        return "it needs access on the rig that a normal job does not have"
    if _MAC_REASON.match(s):
        return "it needs access to the Mac that a normal job does not have"
    if _DESKTOP_REASON.match(s):
        return mc_gates.DESKTOP_NEED
    s = re.sub(r"\s*\((?:`?autostart(?:\s+1)?`?|(?:FIRSTMATE|Chief):\s*(?:fm|mc) field [^)]+)\)", "", s, flags=re.I).strip()
    return s or str(reason or "").strip()


def build_releasable_svg(
    card: dict[str, Any],
    rule: str,
    reason: str,
    matched: str = "",
    *,
    hard_gate: bool = False,
) -> str:
    """Dark-theme visual decision-flow SVG showing why a card surfaced an owner menu.
    When `hard_gate=True`, renders a red REQUIRED OWNER GATE banner (never green Required Gates: CLEAR)."""
    cid = html.escape(_clip(str(card.get("id") or "card"), 46))
    title = html.escape(_clip(str(card.get("t") or ""), 74))
    stack = html.escape(_clip(str(card.get("stack") or card.get("area") or "general"), 24))
    rule_s = html.escape(_clip(_PLAIN_RULE.get(rule, rule), 22))
    reason_s = html.escape(_clip(_display_reason(reason), 86))
    hit_s = html.escape(_clip(matched, 86)) if matched else ""
    if hard_gate:
        action_label = "Owner Approval"
        gate_stroke = "#f85149"
        gate_fill = "#3d1719"
        gate_text_color = "#ff7b72"
        gate_badge = "BLOCKED"
        hold_title = "Hard Owner Gate"
        hold_stroke = "#f85149"
        hold_fill = "#3d1719"
        hold_text_color = "#ff7b72"
        arrow_mid = "#f85149"
        banner_color = "#ff7b72"
        banner_text = "REQUIRED OWNER GATE — MANUAL APPROVAL ONLY"
    else:
        action_label = "Release &amp; Start" if rule in ("svc-release", "ingest-release", "isolate-off") else "Pick Repo / Action" if rule == "repo" else "Approve / Park"
        gate_stroke = "#238636"
        gate_fill = "#1b4721"
        gate_text_color = "#3fb950"
        gate_badge = "CLEAR"
        hold_title = "Automatic Hold"
        hold_stroke = "#d29922"
        hold_fill = "#3b2e10"
        hold_text_color = "#e3b341"
        arrow_mid = "#d29922"
        banner_color = "#e3b341"
        banner_text = "AUTOGRIND RELEASABLE-CARD CHECK — NOT STRANDED IN PLANNED"

    hit_row = (
        f'<text x="44" y="328" fill="#8b949e" font-family="DejaVu Sans, sans-serif" font-size="12">'
        f'Signal: <tspan fill="#c9d1d9">{hit_s}</tspan></text>'
        if hit_s else ""
    )

    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="840" height="360" viewBox="0 0 840 360">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0d1117"/>
      <stop offset="100%" stop-color="#131922"/>
    </linearGradient>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#58a6ff"/>
    </marker>
    <marker id="arrowWarn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="{arrow_mid}"/>
    </marker>
  </defs>

  <rect width="840" height="360" rx="14" fill="url(#bg)" stroke="#30363d" stroke-width="1.5"/>

  <!-- Header -->
  <rect x="24" y="20" width="792" height="62" rx="10" fill="#161b22" stroke="#30363d"/>
  <circle cx="48" cy="51" r="14" fill="#1f6feb" opacity="0.22"/>
  <path d="M43 51 L47 55 L54 46" fill="none" stroke="#58a6ff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="72" y="45" fill="#f0f6fc" font-family="DejaVu Sans, sans-serif" font-size="16" font-weight="bold">{cid}</text>
  <text x="72" y="67" fill="#8b949e" font-family="DejaVu Sans, sans-serif" font-size="12.5">{title}</text>
  <rect x="692" y="34" width="108" height="26" rx="13" fill="#21262d" stroke="#388bfd"/>
  <text x="746" y="51" text-anchor="middle" fill="#79c0ff" font-family="DejaVu Sans, sans-serif" font-size="11.5" font-weight="bold">{stack}</text>

  <!-- Flow pipeline -->
  <rect x="28" y="110" width="166" height="118" rx="12" fill="#161b22" stroke="#238636" stroke-width="1.8"/>
  <circle cx="111" cy="144" r="18" fill="#238636" opacity="0.22"/>
  <path d="M103 144 L109 150 L120 137" fill="none" stroke="#3fb950" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="111" y="182" text-anchor="middle" fill="#f0f6fc" font-family="DejaVu Sans, sans-serif" font-size="13" font-weight="bold">Calendar &amp; Deps</text>
  <rect x="62" y="194" width="98" height="22" rx="11" fill="#1b4721"/>
  <text x="111" y="209" text-anchor="middle" fill="#3fb950" font-family="DejaVu Sans, sans-serif" font-size="11" font-weight="bold">CLEAR</text>

  <line x1="194" y1="169" x2="226" y2="169" stroke="#58a6ff" stroke-width="2.5" marker-end="url(#arrow)"/>

  <rect x="234" y="110" width="166" height="118" rx="12" fill="#161b22" stroke="{gate_stroke}" stroke-width="1.8"/>
  <circle cx="317" cy="144" r="18" fill="{gate_stroke}" opacity="0.22"/>
  <path d="M317 132 L327 137 L327 146 C327 152 322 156 317 158 C312 156 307 152 307 146 L307 137 Z" fill="none" stroke="{gate_text_color}" stroke-width="2.3" stroke-linejoin="round"/>
  <text x="317" y="182" text-anchor="middle" fill="#f0f6fc" font-family="DejaVu Sans, sans-serif" font-size="13" font-weight="bold">Required Gates</text>
  <rect x="268" y="194" width="98" height="22" rx="11" fill="{gate_fill}"/>
  <text x="317" y="209" text-anchor="middle" fill="{gate_text_color}" font-family="DejaVu Sans, sans-serif" font-size="11" font-weight="bold">{gate_badge}</text>

  <line x1="400" y1="169" x2="432" y2="169" stroke="{arrow_mid}" stroke-width="2.5" marker-end="url(#arrowWarn)"/>

  <rect x="440" y="110" width="176" height="118" rx="12" fill="#161b22" stroke="{hold_stroke}" stroke-width="2"/>
  <circle cx="528" cy="144" r="18" fill="{hold_stroke}" opacity="0.22"/>
  <path d="M528 134 L528 147 M528 152 L528 154" fill="none" stroke="{hold_text_color}" stroke-width="3" stroke-linecap="round"/>
  <text x="528" y="182" text-anchor="middle" fill="#f0f6fc" font-family="DejaVu Sans, sans-serif" font-size="13" font-weight="bold">{hold_title}</text>
  <rect x="462" y="194" width="132" height="22" rx="11" fill="{hold_fill}"/>
  <text x="528" y="209" text-anchor="middle" fill="{hold_text_color}" font-family="DejaVu Sans, sans-serif" font-size="11" font-weight="bold">{rule_s}</text>

  <line x1="616" y1="169" x2="648" y2="169" stroke="#58a6ff" stroke-width="2.5" marker-end="url(#arrow)"/>

  <rect x="656" y="110" width="158" height="118" rx="12" fill="#161b22" stroke="#58a6ff" stroke-width="2"/>
  <circle cx="735" cy="144" r="18" fill="#1f6feb" opacity="0.25"/>
  <polygon points="730,136 744,144 730,152" fill="#58a6ff"/>
  <text x="735" y="182" text-anchor="middle" fill="#f0f6fc" font-family="DejaVu Sans, sans-serif" font-size="13" font-weight="bold">Owner Menu</text>
  <rect x="672" y="194" width="126" height="22" rx="11" fill="#132d4f"/>
  <text x="735" y="209" text-anchor="middle" fill="#79c0ff" font-family="DejaVu Sans, sans-serif" font-size="11" font-weight="bold">{action_label}</text>

  <!-- Footer reason bar -->
  <rect x="24" y="252" width="792" height="90" rx="10" fill="#161b22" stroke="#30363d"/>
  <text x="44" y="278" fill="{banner_color}" font-family="DejaVu Sans, sans-serif" font-size="12.5" font-weight="bold">{banner_text}</text>
  <text x="44" y="303" fill="#f0f6fc" font-family="DejaVu Sans, sans-serif" font-size="12.5">Hold: {reason_s}</text>
  {hit_row}
</svg>
'''


def render_releasable_infographic(
    card: dict[str, Any],
    rule: str,
    reason: str,
    matched: str = "",
    *,
    out_dir: str | None = None,
    dry_run: bool = False,
    hard_gate: bool = False,
) -> str | None:
    """Atomically render a dark PNG infographic for an owner ask menu.
    Uses a hash-only filename (`autogrind-rel-<sha1>.png`) so card IDs containing words like
    `token`/`secret`/`key` never trigger `src/attach.ts` `isSecretName` rejection."""
    vdir = _visual_dir(out_dir, dry_run=dry_run)
    digest = hashlib.sha1(f"{card.get('id') or ''}:{rule}:{reason}:{matched}:{'hard' if hard_gate else 'rel'}".encode("utf-8")).hexdigest()[:16]
    png_path = os.path.join(vdir, f"autogrind-rel-{digest}.png")
    svg = build_releasable_svg(card, rule, reason, matched, hard_gate=hard_gate)
    svg_tmp = None
    html_tmp = None
    png_tmp = None
    try:
        fd, svg_tmp = tempfile.mkstemp(prefix="autogrind-rel-", suffix=".svg", dir=vdir)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(svg)
        fd2, png_tmp = tempfile.mkstemp(prefix="autogrind-rel-", suffix=".png", dir=vdir)
        os.close(fd2)
        rsvg = shutil.which("rsvg-convert")
        conv = shutil.which("convert") or shutil.which("magick")
        chrome = shutil.which("chromium") or shutil.which("chromium-browser") or shutil.which("google-chrome")
        if rsvg:
            r = subprocess.run([rsvg, "-w", "840", "-h", "360", "-o", png_tmp, svg_tmp],
                               capture_output=True, text=True, timeout=20)
        elif conv:
            r = subprocess.run([conv, "-background", "#0d1117", svg_tmp, png_tmp],
                               capture_output=True, text=True, timeout=20)
        elif chrome:
            fd3, html_tmp = tempfile.mkstemp(prefix="autogrind-rel-", suffix=".html", dir=vdir)
            with os.fdopen(fd3, "w", encoding="utf-8") as hf:
                hf.write('<!doctype html><html><body style="margin:0;background:#0d1117;overflow:hidden">'
                         + svg + "</body></html>")
            r = subprocess.run(
                [chrome, "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
                 f"--screenshot={png_tmp}", "--window-size=840,360", pathlib.Path(html_tmp).resolve().as_uri()],
                capture_output=True, text=True, timeout=25,
            )
        else:
            return None
        if r.returncode != 0 or not os.path.isfile(png_tmp):
            return None
        with open(png_tmp, "rb") as pf:
            head = pf.read(8)
        if head != PNG_MAGIC:
            return None
        os.replace(png_tmp, png_path)
        png_tmp = None
        return os.path.abspath(png_path)
    except (OSError, subprocess.SubprocessError):
        return None
    finally:
        for p in (svg_tmp, html_tmp, png_tmp):
            if p and os.path.exists(p):
                try:
                    os.unlink(p)
                except OSError:
                    pass


# ------------------------------------------------------------------ owner ask menu builder & poster

def _ask_qid(cid: str, rule: str, key: str = "") -> str:
    """Stable question ID strictly <= 40 chars so `src/ask/ask-parse.ts` (.slice(0, 40)) never truncates the hash. `key`: what a
    rig access menu asks for (_host_key); src/ask/reask.ts gives an earlier answer back for the same id."""
    h = hashlib.sha1((f"rel:{cid}:{rule}" + (f":{key}" if key else "")).encode("utf-8")).hexdigest()[:8]
    # "rel-" (4) + safe (<=27) + "-" (1) + h (8) <= 40
    max_safe = 40 - 4 - 1 - len(h)
    safe = re.sub(r"[^a-z0-9-]", "-", str(cid or "card").lower())[:max_safe].strip("-") or "card"
    return f"rel-{safe}-{h}"

def _extract_ambiguous_repos(reason: str) -> list[str]:
    m = re.search(r"ambiguous:\s*([^;)]+)", str(reason or ""))
    if not m:
        return []
    out = []
    for part in m.group(1).split(","):
        p = part.strip()
        if p:
            out.append(p)
    return out[:3]


# The sentence that names a release menu. mc_autogrind_pickup reads the same two sentences in dashboard menus
# (src/main/card-ask.ts) to know which release the owner's pick grants, so both files change together.
PLAIN_WALL = {
    "svc-release": "It changes a running service, so it needs your yes.",
    "ingest-release": "It installs a market data service on the rig, so it needs your yes.",
}


def _visible(text: str) -> str:
    """One line of card text without characters or Discord markup (spoiler, strikethrough) that can hide the rest of the
    question from the owner. src/main/card-ask.ts visible() does the same."""
    s = "".join(ch for ch in str(text or "") if ch == "\u200d" or unicodedata.category(ch) != "Cf")
    return re.sub(r"\|{2,}", "|", re.sub(r"~{2,}", "~", re.sub(r"\s+", " ", s))).strip()


def _plain_question(card: dict[str, Any], need: str, why: str = "") -> str:
    cid = str(card.get("id") or "")
    why_line = f"\nWhy I ask: {_visible(mc_decisions.whole_note(why, cid, 240))}" if why else ""
    return f"🔓 May this job go ahead?\n**{_visible(card.get('t') or '') or cid}**\n{need}{why_line}\nCard: `{cid}`"


# src/main/card-ask.ts HOST_NEED is the same sentence. A host hold says which access is missing, never that a file changes.
HOST_NEED = "It needs access on the rig that a normal job does not have, so it needs your yes."
HOST_NEED_MAC = "It needs access to the Mac that a normal job does not have, so it needs your yes."
# Card ask-no-developer-detail: the same access in a decided line. His pick on its Reverse menu is an answer like on our own menu.
HOST_NEED_DEV = "It needs access on the rig that a normal job does not have."
HOST_NEEDS = (HOST_NEED, HOST_NEED_MAC, HOST_NEED_DEV)
_MAC_REASON = re.compile(r"(?i)^needs ssh to the Mac")
_DESKTOP_REASON = re.compile(r"(?i)^needs the signed-in Chrome or the desktop")
_JARGON = re.compile(r"(?i)sandbox|isolat|bwrap|autogrind|(?:fm|mc)-spawn|broker|FIRSTMATE|(?-i:\bChief\b)")
_JARGON_WORD = re.compile(r"[^\s(),;]*(?:" + _JARGON.pattern.replace("(?i)", "") + r")[^\s(),;]*", re.I)
STEP_CAP = 640  # `mc receipt` stores 600 characters, so the owner reads the whole step in almost every menu
_NEEDS_HOST = re.compile("|".join(f"(?:{r.pattern.replace('(?i)', '')})" for r in (
    mc_gates.HOST_RUN_WORDS_RE, mc_gates.ISOLATE_OFF_NOTE, mc_gates.AGENT_STEP_JOB_SANDBOX)), re.I)
_NO_SUBJECT = re.compile(r"(?i)^(?:it|this|that|they|these|the (?:job|card|step|rest))\b")
# The fixed words of a rig access need. Only these leave the step text: a path, "as root" or another profile says what the step does.
_FIXED_NEED = re.compile(r"(?i)\b(?:it|this|that|this (?:job|card|step))\s+(?=(?:needs?|requires?)\b[^.;]{0,12}\b(?:un|non))"
                         r"|\b(?:needs?|requires?)\s+(?:an?\s+)?(?:unsandboxed|unisolated|non[-\s]?isolated|non[-\s]?sandboxed)\b(?:\s+(?:host\s+|rig\s+)?(?:run|session)\b)?"
                         r"|\b(?:FIRSTMATE|Chief)\s*:|\b(?:fm|mc)-spawn\s+--isolate(?:=|\s+)off(?![\w-])|\boutside\s+(?:of\s+)?(?:the|this)\s+(?:job\s+)?sandbox\b(?!-)")
_LEFT = re.compile(r"(?i)^(?:left|remaining|still open|open|to do|next)\s*:\s*")
_HOST_LINE = re.compile(r"(?im)^Host:[ \t]*rig[ \t]*\((.+)\)[ \t]*$")


def _mc_dir() -> str:
    return os.environ.get("MC_DIR") or os.path.join(HOME, "Documents/reports/web/chief")


def _task_text(card: dict[str, Any]) -> str:
    path = mc_gates.task_file(card, _mc_dir())
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read(200_000)
    except (OSError, TypeError):
        return ""


def _blocked_receipt(card: dict[str, Any]) -> tuple[str, int]:
    """(summary, epoch ms) of the card's active blocked receipt, ("", 0) = none."""
    try:
        with open(os.path.join(_mc_dir(), "receipts", f"{card.get('id')}.json"), encoding="utf-8") as f:
            rec = mc_gates.active_blocked_receipt(card, json.load(f))
    except (OSError, ValueError):
        return "", 0
    text, version = str((rec or {}).get("summary") or ""), str((rec or {}).get("summaryVersion") or "")
    if version:  # `mc receipt` cut it: the end is not known here, but another end has another version
        text += f"… The report is longer than its stored text, version {version}."
    return text, int((mc_gates.receipt_ts_s(rec) or 0) * 1000)


def _step_rest(text: str) -> str:
    """The words of `text` that are not the fixed words of a rig access need ("It needs an unsandboxed host run: Chief: mc-spawn
    --isolate off"), "" when nothing else is left."""
    rest = re.sub(r"\(\s*\)", " ", _FIXED_NEED.sub(" ", text))
    rest = re.sub(r"\s+([.,;:)]+)(?=\s|$)", r"\1", re.sub(r"\s+", " ", rest)).strip()  # "rm ./old" keeps its space and its dot
    rest = re.sub(r"^(?:[.;:,–—-]+(?=\s|$)\s*)+|[ .;:,–—-]+$", "", rest)
    return rest if re.search(r"\w", rest) else ""


def _whole_step(step: str, rest: str, cid: str = "") -> str:
    """The step for the menu, with everything else that its report says about it: an owner yes on one step must not cover another
    step that starts with the same words. Text that is cut, or that loses its tool words, gets a hash of the whole text."""
    if not step or _JARGON.search(step):
        return ""
    whole = f"{step} ({rest})" if rest else step
    if _JARGON.search(rest):  # the tool words go, the rest stays readable, and the version still tells two texts apart
        version = hashlib.sha256(re.sub(r"\s+", " ", whole).encode()).hexdigest()[:8]
        whole = f"{step} ({re.sub(r'(?:…[ ,.;:]*)+', '… ', _JARGON_WORD.sub('…', rest)).strip()}) (tool words left out, version {version})"
    return _visible(mc_decisions.whole_note(whole, cid, STEP_CAP, version=True))


def _host_texts(card: dict[str, Any], matched: str, task: str) -> tuple[str, str, str]:
    """(step, first words of the step, what it uses) of a host hold in the card's own words; "" for a part that the card does not say plainly.
    Step: the sentence of the blocked receipt that needs the rig, or the one before it ("Left: <step>. It needs ..."), with
    everything else that the receipt says, else the sentence that holds the matched words. Uses: the task's `Host: rig (<what>)` line."""
    note = re.sub(r"\[[^\]\n]*\]", " ", str(card.get("n") or ""))
    in_note = re.sub(r"^\s*(?:\([^()\n]*\))?[^:\n]{0,80}?:\s*", "", note.rpartition("🧾 Receipt blocked")[2])  # " (wB:p404): <text>"
    receipt = _blocked_receipt(card)[0] or in_note  # the note is cut, and his answer replaces it
    cut = lambda t: [x.strip() for x in re.split(r"(?<=[.!?;])\s+|\n", t) if x.strip()]
    step, rest, parts = "", "", cut(receipt)
    for i, x in enumerate(parts):
        m = _NEEDS_HOST.search(x)
        if m:
            head = x[:m.start()].strip()
            first = next((j for j in range(i + 1) if _LEFT.match(parts[j])), 0)
            if len(head.split()) >= 3 and not _NO_SUBJECT.match(head):
                step, more = head, [*parts[first:i], x[m.start():], *parts[i + 1:]]
            elif i and _LEFT.match(parts[i - 1]):
                step, more = parts[i - 1], [*parts[first:i - 1], *parts[i:]]
            else:
                break
            rest = _step_rest(" ".join(_LEFT.sub("", y) for y in more))
            # Finished work, but "The script b.sh deletes the logs. Left: run it": no rule finds every such link, so it always counts.
            before = _step_rest(" ".join(parts[:first]))
            rest = "; ".join(x for x in (rest, f"before that: {before}" if before else "") if x)
            break
    hit = re.search(r"«([^»]+)»", str(matched or ""))
    if not step and hit:
        step = next((x for t in (note, str(card.get("t") or ""), task) for x in cut(t) if hit.group(1) in x), "")
        rest = _step_rest(_blocked_receipt(card)[0])  # the title and the task stay the same when a newer receipt asks for more
    step = _LEFT.sub("", re.sub(r"^(?:[-*#>\s]+|\d+[.)]\s+)+", "", step)).rstrip(" .;:,")
    m = _HOST_LINE.search("\n".join(task.splitlines()[:20]))
    uses = re.sub(r"(?i)^rig (?:files?|need)\s*:\s*", "", m.group(1).strip()) if m else ""
    return _whole_step(step, rest, str(card.get("id") or "")), _whole_step(step, ""), "" if _JARGON.search(uses) else _visible(mc_decisions.whole_note(uses, "", 240))


def host_step(card: dict[str, Any], matched: str = "", task_text: str | None = None) -> tuple[str, str]:
    """(whole step, what it uses) of a host hold: _host_texts."""
    step, _, uses = _host_texts(card, matched, _task_text(card) if task_text is None else task_text)
    return step, uses


def host_words(card: dict[str, Any], reason: str = "", matched: str = "", task_text: str | None = None) -> tuple[str, str]:
    """host_step, with every rig path and kind of access that the step needs named in the second text: his yes covers only
    what the menu names (mc_gates.host_run_approval)."""
    task = _task_text(card) if task_text is None else task_text
    step, first, uses = _host_texts(card, matched, task)
    needs, said = _host_needs(card, str(reason or ""), matched, task), f"{first}\n{uses}"
    more = [p for p in mc_gates.rig_paths(needs) if p not in mc_gates.rig_paths(said)]
    if mc_gates.HOST_ROOT_SYSTEM_RE.search(needs) and not mc_gates.HOST_ROOT_SYSTEM_RE.search(said):
        more.append("it needs root access")
    if mc_gates.MAC_NEED_RE.search(needs) and not re.search(r"(?i)\bmac\b", said):
        more.append("it needs the Mac")
    if mc_gates.DESKTOP_NEED in needs:  # always, and last: host_run_approval reads exactly this end of the line
        more.append(mc_gates.DESKTOP_NEED)
    return step, "; ".join(x for x in (uses, *more) if x)


def host_need(card: dict[str, Any], reason: str = "", matched: str = "") -> str:
    step, uses = host_words(card, reason, matched)
    return (HOST_NEED_MAC if _MAC_REASON.match(reason) else HOST_NEED) + (f"\nThe step: {step}." if step else "") + (f"\nWhat it uses on the rig: {uses}." if uses else "")


def _host_question(card: dict[str, Any], reason: str, matched: str = "") -> str:
    m = _OWN_STEP.match(str(reason or ""))
    if not m:
        return _plain_question(card, host_need(card, str(reason or ""), matched))
    # The button starts the job with all its access, so his own step names the signed-in Chrome too (src/main/card-ask.ts does the same).
    desktop = f"\nWhat it uses on the rig: {mc_gates.DESKTOP_NEED}." if mc_gates.card_needs_desktop(card, _task_text(card)) else ""
    return _plain_question(card, HOST_NEED + desktop, m.group(1))


def host_reason(gates: list[dict[str, Any]]) -> str:
    """The reasons of every host hold in one text: one menu asks for all of them. An owner step asks for itself only."""
    if gates and _OWN_STEP.match(str(gates[0].get("reason") or "")):
        return str(gates[0]["reason"])
    return "\n".join(dict.fromkeys(str(g.get("reason") or "") for g in gates if g.get("rule") in HOST_RULES))


def _host_needs(card: dict[str, Any], reason: str, matched: str, task: str) -> str:
    """Every text that says what the step needs on the rig. Not in it: the queue notices of mc-spawn (they name its own files),
    the fixed example paths of a host-ro-path reason, and `matched` (a cut snippet; host_step finds its whole sentence)."""
    host = _HOST_LINE.search("\n".join(task.splitlines()[:20]))
    return "\n".join([*(x for x in reason.splitlines() if not x.startswith("edits a read-only host path")), host_step(card, matched, task)[0],
                      str(card.get("t") or ""), mc_gates._own_note(str(card.get("n") or "")), _blocked_receipt(card)[0], host.group(1) if host else "",
                      mc_gates.DESKTOP_NEED if mc_gates.card_needs_desktop(card, task) else ""])


def host_approval(card: dict[str, Any], gates: list[dict[str, Any]]) -> str:
    """The menu on which the owner allowed the step that holds `card`, or "" (mc_gates.host_run_approval)."""
    reason, hit, task = host_reason(gates), str(gates[0].get("matched") or ""), _task_text(card)
    return mc_gates.host_run_approval(card, _host_needs(card, reason, hit, task), host_step(card, hit, task)[0],
                                      HOST_NEEDS, _blocked_receipt(card)[1])


# The hold texts that only say "this needs the rig" (mc_autogrind_rules.py). Any other reason can be another access.
_DEV_REASON = re.compile(r"^(?:needs unsandboxed host run \(Chief: mc-spawn --isolate off\)|edits (?:a read-only host path in the job sandbox|~/\S+, which the job sandbox cannot write) ?\(.*\))$")


def _receipt_unreadable(card: dict[str, Any]) -> bool:
    try:
        with open(os.path.join(_mc_dir(), "receipts", f"{card.get('id')}.json"), encoding="utf-8") as f:
            return not isinstance(json.load(f), dict)
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        return True


def _dev_version(card: dict[str, Any]) -> str:
    return mc_dev_detail.version(mc_dev_detail.card_text(card, _blocked_receipt(card)[0], _task_text(card)))


def dev_decision(card: dict[str, Any], gates: list[dict[str, Any]], now_s: float | None = None) -> str:
    """Card ask-no-developer-detail (owner 2026-12-29): the rig step of `card` is a developer detail (mc_dev_detail) that code
    decides. "" = it is not, or the owner decides it; "post" = no decided line yet; else the link of that line."""
    if not gates or not all(g.get("rule") in HOST_RULES and _DEV_REASON.match(str(g.get("reason") or "")) for g in gates):
        return ""
    (receipt, held_ms), task = _blocked_receipt(card), _task_text(card)
    if (card.get("task") and not task) or (not held_ms and _receipt_unreadable(card)) or mc_gates.card_needs_desktop(card, task):
        return ""
    if not mc_dev_detail.card_is_dev_detail(card, receipt, task) or mc_gates.answered_other_than_yes(card):
        return ""
    if len(dev_decided(card)["question"]) > 1100:  # /post keeps 1200 characters
        return ""
    return mc_dev_detail.decision(card, HOST_NEED_DEV, _dev_version(card), held_ms, (time.time() if now_s is None else now_s) * 1000)


def rig_approval(card: dict[str, Any], gates: list[dict[str, Any]], now_s: float | None = None) -> tuple[str, str]:
    """(link, who allowed it) of what lets Chief start the rig step of `card`: the owner's answer, or our decided line."""
    url = host_approval(card, gates)
    if url:
        return url, "the owner already allowed"
    dev = dev_decision(card, gates, now_s)
    return (dev, "the rule for developer details allowed") if dev.startswith("https://") else ("", "")


def dev_decided(card: dict[str, Any]) -> dict[str, Any]:
    """The `decided` body for /post. Reverse posts `question` with `options` as the owner's menu. It shows each sentence that
    names the work, so Chief starts exactly that."""
    title = _visible(card.get("t") or "")
    work = [x for x in dict.fromkeys(mc_dev_detail.work_of(mc_dev_detail.card_text(card, _blocked_receipt(card)[0], _task_text(card)))) if x != title]
    return {"question": "\n".join(["🔓 Let this job do its step on the rig?", *(_visible(x) for x in [title, *work]), HOST_NEED_DEV, f"Card: `{card.get('id')}`"]),
            "choice": RELEASE_LABEL, "why": "it only cleans up test files or runs tests on the rig", "sources": [f"card {card.get('id')}", _dev_version(card)],
            "options": [RELEASE_LABEL, PARK[0], DROP[0]]}


def _host_key(card: dict[str, Any], rule: str, reason: str) -> str:
    """Which block a rig access menu asks about: a newer blocked receipt, a start outside the sandbox since, a yes that did not
    cover the need (`vainYes` of classify_card: else the bot gives that answer back and no menu goes out), or another host reason
    is another question. A yes cannot end a card's other holds, so there it makes no new question. The words of the menu are no part of it: his answer changes the note they come from."""
    if rule not in HOST_RULES:  # a typed yes with more words releases nothing: the next menu is another question
        return f"typed|{card['vainYes']}" if card.get("vainYes") else ""
    own = _OWN_STEP.match(str(reason or ""))
    cid = str(card.get("id") or "")
    return f"{_blocked_receipt(card)[1]}|{mc_gates.last_host_run_ms(cid)}|{card.get('vainYes') or 0}|{own.group(1) if own else ''}"


RELEASE_LABEL = "Release: start it"
OTHER_LABEL = "✏️ Other (type or dictate a reply)"
# What that button says below its label (_plain_options, and src/main/card-ask.ts with the market window).
RELEASE_DESCRIPTION = re.compile(r"Yes\. The job starts (?:and does what the title says|when the market is closed \([^()|~\n]{1,80}\))\.")


def plain_question_rule(text: str, cid: str) -> str:
    """The PLAIN_WALL rule that question `text` asks card `cid` for, or "". The whole text must be the release question of
    _plain_question (or src/main/card-ask.ts). A job can post its own menu with any id, so only what the owner read counts."""
    for rule, need in PLAIN_WALL.items():
        m = re.fullmatch(r"🔓 May this job go ahead\?\n\*\*([^\n]+)\*\*\n" + re.escape(need)
                         + r"(?:\nWhy I ask: ([^\n]{0,500}))?\nCard: `" + re.escape(cid) + "`", str(text or "").strip())
        if m and all(x == _visible(x) for x in (m.group(1), (m.group(2) or "").strip())):
            return rule
    return ""


PARK, DROP = ("Keep it parked", "Not now. Nothing happens until you say so."), ("Drop the card", "No. This work is not needed any more.")


def release_question_rule(q: dict[str, Any], cid: str) -> str:
    """plain_question_rule of a stored menu question, or "" when its buttons are not exactly those of a release menu."""
    said = q.get("descriptions")
    if q.get("options") != [RELEASE_LABEL, PARK[0], DROP[0], OTHER_LABEL] or not isinstance(said, list) or len(said) != 4 \
            or not RELEASE_DESCRIPTION.fullmatch(str(said[0])) or said[1:] != [PARK[1], DROP[1], ""]:
        return ""
    return plain_question_rule(q.get("question"), cid)


def _plain_options(start: str = "The job starts and does what the title says.") -> list[Any]:
    return [
        {"label": RELEASE_LABEL, "description": f"Yes. {start}"},
        {"label": PARK[0], "description": PARK[1]},
        {"label": DROP[0], "description": DROP[1]},
        OTHER_LABEL,
    ]


def releasable_ask_payload(
    card: dict[str, Any],
    rule: str,
    reason: str,
    matched: str = "",
) -> tuple[str, dict[str, Any]]:
    """Build (text, ask_dict) for ONE card-bound owner ask menu."""
    cid = str(card.get("id") or "")
    title = str(card.get("t") or "")
    qid = _ask_qid(cid, rule, _host_key(card, rule, reason))
    hit_part = f"\nMatched: {mc_decisions.whole_note(matched, cid, 240)}" if matched else ""

    clean_reason = _display_reason(reason)

    if rule in ("svc-release", "ingest-release"):
        q_text = _plain_question(card, PLAIN_WALL[rule], matched)
        options: list[Any] = _plain_options()
        gate = "risk"
    elif rule in HOST_RULES:
        # The raw hit ("--isolate off", a path) stays in the picture; a host step's own reason is plain already.
        q_text = _host_question(card, reason, matched)
        options = _plain_options("Chief starts the job with that access.")
        gate = "owner-fact"
    elif rule == "repo":
        cands = _extract_ambiguous_repos(reason)
        q_text = (
            f"🧭 `{cid}`: {title}\n"
            f"Card cleared all blockers and owner gates, but autogrind could not pick a single repo ({clean_reason}).{hit_part}\n"
            "Pick how to start it:"
        )
        options = []
        if cands:
            for repo in cands[:2]:
                name = os.path.basename(repo.rstrip("/")) or repo
                options.append({
                    "label": f"Start in {name}",
                    "description": f"Set target repo to `{repo}` and start the card immediately.",
                })
        options.append({
            "label": "Start repoless (/tmp)",
            "description": "Run in a shared workspace without a single repo worktree so the job can touch multiple repos.",
        })
        options.append({
            "label": "Keep it parked",
            "description": "Leave the card parked in backlog for now.",
        })
        options.append("✏️ Other (type or dictate a reply)")
        gate = "owner-fact"
    else:
        q_text = (
            f"🤖 `{cid}`: {title}\n"
            f"Card is unblocked and has no future calendar wait or required owner gate, but an automatic hold (`{rule}`) paused it: {clean_reason}.{hit_part}\n"
            "Pick one: release and start it now, keep parked, or drop it?"
        )
        options = [
            {"label": "Release: start it",
             "description": "Clear this automatic hold and start the card automatically."},
            {"label": "Keep it parked",
             "description": "Leave the card parked in backlog until you want it."},
            {"label": "Drop the card",
             "description": "Close the card if this work is no longer needed."},
            "✏️ Other (type or dictate a reply)",
        ]
        gate = "risk" if rule in RISK_MENU_RULES else "owner-fact"

    ask = {
        "questions": [{
            "id": qid,
            "question": q_text,
            "options": options,
            "recommended": 0,
            "multi": False,
            "gate": gate,
        }]
    }
    head = (f"🔓 A job is ready and waits only for your yes (`{cid}`)." if rule in _PLAIN_RULE
            else f"🔓 Releasable card ready (`{cid}`): held only by automatic hold `{rule}`.")
    text = f"{head}\n```ask\n{json.dumps(ask, ensure_ascii=False)}\n```"
    return text, ask


def _safe_mc(mc_bin: str, argv: list[str], log_fn: Any) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run([mc_bin, *argv], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        log_fn(f"releasable mc {' '.join(argv[:3])} failed: {str(e)[:200]}")
        return None


def ask_releasable(
    due: list[tuple[dict[str, Any], str, str, str]],
    led: dict[str, Any],
    *,
    dry_run: bool = False,
    post_url: str = "http://127.0.0.1:47821/post",
    channel_id: str = "1450000000054525952",
    mc_bin: str = "mc",
    now_ms_fn: Any = None,
    log_fn: Any = None,
    visual_dir: str | None = None,
    limit: int = 5,
    opener: Any = None,
) -> list[dict[str, Any]]:
    """Surface card-bound owner ask menus (each with a dark PNG infographic) for up to `limit`
    releasable cards held by non-required guards."""
    now_ms_fn = now_ms_fn or (lambda: int(time.time() * 1000))
    log_fn = log_fn or (lambda _m: None)
    opener = opener or urllib.request.urlopen
    results: list[dict[str, Any]] = []

    for card, rule, reason, matched in due[:limit]:
        cid = str(card.get("id") or "")
        text, ask = releasable_ask_payload(card, rule, reason, matched)
        if dry_run and card.get("devDetail"):
            print(f"releasable-card decision (dry run) for {cid} [{rule}]:\n{json.dumps(dev_decided(card), ensure_ascii=False)}")
            continue
        if dry_run:
            print(f"releasable-card ask (dry run) for {cid} [{rule}]:\n{text}")
            results.append({"id": cid, "rule": rule, "reason": reason, "png": None, "dryRun": True, "ask": ask})
            continue
        if card.get("devDetail") and int((led.get(cid) or {}).get("devPosts") or 0) < mc_dev_detail.MAX_PER_DAY:  # no menu: the bot posts a decided line with Reverse, and the next run hands the card to Chief
            try:
                req = urllib.request.Request(
                    post_url,
                    data=json.dumps({"channel": channel_id, "card": cid, "decided": dev_decided(card)}, ensure_ascii=False).encode("utf-8"),
                    headers={"content-type": "application/json"},
                )
                with opener(req, timeout=60) as resp:
                    entry = led.setdefault(cid, {})
                    entry.pop("devFailed", None)
                    entry["devPosts"] = int(entry.get("devPosts") or 0) + 1  # an entry that goes on counting: the line is not in the bot's log
                    log_fn(f"releasable {cid} [{rule}]: developer detail, decided without a menu -> {json.loads(resp.read()).get('url')}")
                continue
            except Exception as e:  # noqa: BLE001 - a lost reply is found in the bot's log on the next run
                refused = isinstance(e, urllib.error.HTTPError) and e.code < 500
                entry = led.setdefault(cid, {})
                if not refused and not entry.get("devFailed"):
                    entry["devFailed"] = int(now_ms_fn())
                    log_fn(f"releasable {cid}: decided line failed ({str(e)[:200]}); one more try on the next run")
                    continue
                log_fn(f"releasable {cid}: no decided line ({str(e)[:200]}); posting the menu")
        png = render_releasable_infographic(card, rule, reason, matched, out_dir=visual_dir, dry_run=False)
        body: dict[str, Any] = {"channel": channel_id, "card": cid, "text": text}
        if png:
            body["files"] = [png]
        try:
            req = urllib.request.Request(
                post_url,
                data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                headers={"content-type": "application/json"},
            )
            with opener(req, timeout=60) as resp:
                res = json.loads(resp.read())
        except Exception as e:  # noqa: BLE001
            log_fn(f"releasable ask post FAILED for {cid}: {str(e)[:200]}")
            _set_ledger_state(led, cid, postFailedMs=int(now_ms_fn()), rule=rule, reason=reason, qid=ask["questions"][0]["id"])
            continue

        qid = ask["questions"][0]["id"]
        url, kind = _extract_menu_url(res, qid)
        if kind == "alreadyAnswered":
            aa = res.get("alreadyAnswered") or []
            aa0 = aa[0] if aa and isinstance(aa[0], dict) else {}
            _set_ledger_state(
                led,
                cid,
                alreadyAnsweredMs=int(now_ms_fn()),
                answeredRule=rule,
                answeredUrl=_valid_msg_url(aa0.get("url")),
                rule=rule,
                reason=reason,
                qid=ask["questions"][0]["id"],
            )
            log_fn(f"releasable ask {cid} [{rule}]: already answered; latched without setting waiting")
            continue
        if kind == "decided":
            _set_ledger_state(
                led,
                cid,
                decidedMs=int(now_ms_fn()),
                decidedRule=rule,
                rule=rule,
                reason=reason,
                qid=ask["questions"][0]["id"],
            )
            log_fn(f"releasable ask {cid} [{rule}]: auto-decided by bot; latched without setting waiting")
            continue
        if not url:
            _set_ledger_state(led, cid, postFailedMs=int(now_ms_fn()), rule=rule, reason=reason, qid=ask["questions"][0]["id"])
            log_fn(f"releasable ask {cid} [{rule}]: /post returned no valid menu URL; card NOT set waiting")
            continue

        rq = _safe_mc(mc_bin, ["q", cid, url], log_fn)
        mark = f"[autogrind: releasable-card menu open ({rule})]"
        old_note = str(card.get("n") or "").strip()
        note = mc_gates.cut_note(old_note if mark in old_note else old_note + " " + mark)
        action = "Answer the autogrind releasable-card menu: release/start, park or drop"
        rs = (
            _safe_mc(mc_bin, ["set", cid, "waiting", note, "--action", action, "--from", "planned,backlog,partial"], log_fn)
            if rq is not None and rq.returncode == 0
            else None
        )
        if rs is None or rs.returncode != 0:
            if rq is not None and rq.returncode == 0:
                _safe_mc(mc_bin, ["q", cid, "-"], log_fn)
            _set_ledger_state(led, cid, postFailedMs=int(now_ms_fn()), rule=rule, reason=reason, qid=ask["questions"][0]["id"])
            log_fn(f"releasable ask {cid}: card NOT set waiting")
            continue
        _set_ledger_state(led, cid, askedMs=int(now_ms_fn()), url=url, rule=rule, reason=reason, png=png, qid=qid)
        log_fn(f"releasable ask {cid} [{rule}]: {reason} -> {url} ({kind})")
        results.append({"id": cid, "rule": rule, "reason": reason, "url": url, "png": png, "dryRun": False, "kind": kind})
    return results
