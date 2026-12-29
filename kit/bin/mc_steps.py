"""Live owner steps: the same Needs-you gate as src/needsyou.ts needsYouGroup, for mc needs and mc-needs-ntfy.

Card needs-ntfy-live-step (owner rule 2026-10-30: ntfy pushes mirror Needs you; card needsyou-no-dead-links
2026-11-07: a Needs-you card needs q = a live owner step). A live owner step is an open, unanswered ask menu, a
pending Approve request or a waiting secret drop. The bot writes their message ids to needs-you-steps.json each
board refresh (the only source that knows secret drops); without a fresh file this falls back to asks.json plus the
approval queue, which covers menus and Approve requests.
"""
import json, os, re, time

HOME = os.path.expanduser("~")
# Same folder as the bot's STATE_DIR (src/config.ts: OMP_BOT_STATE_DIR); MC_BOT_STATE_DIR overrides it here.
_INIT_BOT_DIR = os.environ.get("MC_BOT_STATE_DIR") or os.environ.get("OMP_BOT_STATE_DIR") or os.path.join(HOME, ".local/share/omp-discord-bot")
BOT_DIR = _INIT_BOT_DIR
FRESH_S = 600  # an older steps file means the bot is down or paused; use the fallback
MSG = re.compile(r"^https://discord\.com/channels/\d+/\d+/(\d+)$")
MSG_ANY = re.compile(r"^https://discord\.com/channels/\d+/\d+/(\d+)/?(?:[?#].*)?$")
OWNER_STATES = ("waiting", "open", "blocked")


def bot_state_dir():
    """Resolve bot state directory dynamically (respects runtime env changes and test BOT_DIR overrides)."""
    if BOT_DIR != _INIT_BOT_DIR:
        return BOT_DIR
    return (
        os.environ.get("MC_BOT_STATE_DIR")
        or os.environ.get("OMP_BOT_STATE_DIR")
        or os.path.join(os.path.expanduser("~"), ".local/share/omp-discord-bot")
    )


def _load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return None


def open_menus():
    """The ask sets with a question that still waits for the owner, each cut to its waiting questions (`questions`, `messageIds`,
    `standsFor`). [] when asks.json is missing or unreadable."""
    asks = _load(os.path.join(bot_state_dir(), "asks.json"))
    out = []
    for s in _iter_ask_sets(asks.get("sets") if isinstance(asks, dict) else None):
        if not isinstance(s, dict) or s.get("answered") or s.get("cancelled"):
            continue
        maps = [s.get(k) or {} for k in ("answers", "responded", "messageIds", "standsFor")]
        if not all(isinstance(m, dict) for m in maps) or not isinstance(s.get("questions") or [], list):
            continue  # a damaged record: no menu, and no crash of the tools that read all menus
        done, responded, mids, stood = maps
        waiting = {str(i): q for i, q in enumerate(s.get("questions") or [])
                   if isinstance(q, dict) and not done.get(q.get("id")) and not responded.get(str(i))}
        if waiting:
            qids = {q.get("id") for q in waiting.values()}
            out.append({**s, "questions": list(waiting.values()), "messageIds": {k: v for k, v in mids.items() if k in waiting},
                        "standsFor": {k: v for k, v in stood.items() if k in qids and isinstance(v, list)}})
    return out


def live_step_ids(now=None, union=False):
    """Message ids of live owner steps (set). union=True adds the asks.json/approval fallback to a fresh steps file
    (a menu posted since the bot's last board refresh is live already: mc q right after /post)."""
    now = time.time() if now is None else now
    bdir = bot_state_dir()
    d = _load(os.path.join(bdir, "needs-you-steps.json"))
    fresh = isinstance(d, dict) and isinstance(d.get("ids"), list) and now - (d.get("at") or 0) / 1000 < FRESH_S
    if fresh and not union:
        return {str(x) for x in d["ids"]}
    ids = {str(x) for x in d["ids"]} if fresh else set()
    asks = _load(os.path.join(bdir, "asks.json")) or {}
    sets = asks.get("sets") or []
    for s in sets.values() if isinstance(sets, dict) else sets:
        if not isinstance(s, dict) or s.get("answered"):
            continue
        for i, q in enumerate(s.get("questions") or []):
            mid = (s.get("messageIds") or {}).get(str(i))
            if mid and not (s.get("answers") or {}).get(q.get("id")) and not (s.get("responded") or {}).get(str(i)):
                ids.add(str(mid))
    ad = os.path.join(bdir, "approvals")
    try:
        posted = os.listdir(os.path.join(ad, "posted"))
    except Exception:
        posted = []
    for f in posted:
        p, e = _load(os.path.join(ad, "posted", f)), _load(os.path.join(ad, "pending", f))
        if not p or not e or p.get("resultPosted") or (e.get("expiresAt") or 0) < now * 1000:
            continue
        m = MSG.match(p.get("url") or "")
        mid = p.get("msgId") or (m.group(1) if m else None)
        if mid:
            ids.add(str(mid))
    return ids


def q_warning(url):
    """Card needs-you-state-e2e (owner 2026-11-08): text to print when a card's q is no live owner step, else ""."""
    m = MSG.match(url or "")
    if not m or m.group(1) in live_step_ids(union=True):
        return ""
    return (f"⚠️ {url} is no live owner step (no open ask menu, Approve request or secret drop), so the card's row opens "
            "no buttons. Post the question as an ask block (bot /post) and mc q the menu message; for a card with an --action "
            "the bot posts a basic menu itself.")


def live_q(q, ids):
    m = MSG.match(q or "")
    return bool(m) and m.group(1) in ids


# Card needsyou-stale-answered (2026-11-26): agent-directed or already-answered receipts are no owner step.
AGENT_STEP = re.compile(r"(?i)🧾 Receipt blocked(?: \([^)\n]*\))?:\s*(?:Needs|For) (?:FIRSTMATE\b|Chief(?=\s*(?:[:.,;(\[]|to\b|$)|[^\S\n]*\n|\s+[-–—]\s|\s+review\b))(?![\s\S]*🧾 Receipt blocked)")


def _iter_ask_sets(val):
    if isinstance(val, dict):
        return val.values()
    if isinstance(val, list):
        return val
    return ()


def _fmt_answer_val(val):
    """The whole answer in one line. Never cut: a condition or a no can stand at its end, and a "…" at a cut makes
    mc_gates.answer_is_no read a go-ahead as a no (card owner-answer-condition-dropped)."""
    if isinstance(val, str):
        val = [val]
    parts = [re.sub(r"\s+", " ", str(x or "")).strip() for x in val] if isinstance(val, list) else []
    return "; ".join(p for p in parts if p)


def answered_ask(url, bot_dir=None):
    """Card ux-audit-c: non-empty answer summary when `url` is an already-answered ask menu in asks.json, else ''.

    Inspects both `closed` and `sets` (list or dict), skipping cancelled sets. Whole-set answered entries match
    messageIds, partIds, and answerIds; partially-answered open sets match only per-question messageIds so sibling
    unanswered questions stay open. Always returns a non-empty fallback summary for textless answers (e.g. reaction,
    late tap, or ask-back clarify) so callers never fail open.
    """
    m = MSG_ANY.match(str(url or "").strip())
    if not m:
        return ""
    mid = m.group(1)
    asks = _load(os.path.join(bot_dir or bot_state_dir(), "asks.json"))
    if not isinstance(asks, dict):
        return ""
    for s in (*_iter_ask_sets(asks.get("closed")), *_iter_ask_sets(asks.get("sets"))):
        if not isinstance(s, dict):
            continue
        if s.get("cancelled") or str(s.get("status") or "").lower() == "cancelled":
            continue
        mids = s.get("messageIds") if isinstance(s.get("messageIds"), dict) else {}
        qs = s.get("questions") if isinstance(s.get("questions"), list) else []
        answers = s.get("answers") if isinstance(s.get("answers"), dict) else {}
        responded = s.get("responded") if isinstance(s.get("responded"), dict) else {}
        clarify = s.get("clarify") if isinstance(s.get("clarify"), dict) else {}

        if s.get("answered"):
            all_ids = {str(v) for v in mids.values() if v}
            for k in ("partIds", "answerIds"):
                for v in (s.get(k) or []):
                    if v:
                        all_ids.add(str(v))
            if mid not in all_ids:
                continue
            matched_idx, matched_qid = None, ""
            for i, q in enumerate(qs):
                qid = str((q or {}).get("id") or "")
                q_mid = str(mids.get(str(i)) or (mids.get(qid) if qid else "") or "")
                if q_mid == mid:
                    matched_idx, matched_qid = i, qid
                    break
            summary = _fmt_answer_val(answers.get(matched_qid)) if matched_qid else ""
            if not summary:
                for v in answers.values():
                    summary = _fmt_answer_val(v)
                    if summary:
                        break
            if not summary:
                summary = _fmt_answer_val(s.get("answer"))
            if not summary and matched_qid and clarify.get(matched_qid):
                summary = "clarify requested"
            if not summary and clarify and any(clarify.values()):
                summary = "clarify requested"
            if not summary:
                via = ""
                if matched_idx is not None and isinstance(responded.get(str(matched_idx)), dict):
                    via = str(responded[str(matched_idx)].get("via") or "").strip()
                if not via:
                    via = str(s.get("answerVia") or "").strip()
                summary = f"via {via}"[:160] if via else "answered"
            return summary

        for i, q in enumerate(qs):
            qid = str((q or {}).get("id") or "")
            q_mid = str(mids.get(str(i)) or (mids.get(qid) if qid else "") or "")
            if q_mid != mid:
                continue
            ans_val = answers.get(qid) if qid else None
            resp_entry = responded.get(str(i))
            if _fmt_answer_val(ans_val) or resp_entry:
                summary = _fmt_answer_val(ans_val)
                if not summary and qid and clarify.get(qid):
                    summary = "clarify requested"
                if not summary and isinstance(resp_entry, dict) and resp_entry.get("via"):
                    summary = f"via {str(resp_entry.get('via')).strip()}"[:160]
                return summary or "answered"
    return ""


def extract_post_menu(res, qid=None):
    """Card ux-audit-c: canonical /post menu-URL parser shared across Python callers.

    Returns (urls, is_still_open, outcome) where outcome is one of:
    'asks', 'stillOpen', 'decided', 'alreadyAnswered', 'empty'.
    Never falls back to bare prose res['url']. Non-owner res['decided'] takes precedence over res['asks']
    because src/main.ts autoDecide can populate both.
    """
    if not isinstance(res, dict):
        return [], False, "empty"
    non_owner = [
        d for d in (res.get("decided") or [])
        if isinstance(d, dict) and str(d.get("kind") or "").lower() != "owner"
    ]
    decided_ids = {str(d["id"]) for d in non_owner if d.get("id")}
    decided_urls = {str(d["url"]) for d in non_owner if d.get("url")}
    has_unkeyed = any(not d.get("id") and not d.get("url") for d in non_owner)

    if has_unkeyed or (qid and str(qid) in decided_ids):
        return [], False, "decided"

    exact_urls = []
    other_urls = []
    for a in (res.get("asks") or []):
        if not isinstance(a, dict):
            continue
        for q in (a.get("questions") or []):
            if not isinstance(q, dict):
                continue
            q_id = str(q.get("id") or "")
            q_url = str(q.get("url") or "")
            if not q_url:
                continue
            if (q_id and q_id in decided_ids) or (q_url in decided_urls):
                continue
            if qid and q_id == str(qid):
                exact_urls.append(q_url)
            else:
                other_urls.append(q_url)

    posted = exact_urls + other_urls if qid else other_urls
    if posted:
        return posted, False, "asks"
    if non_owner:
        return [], False, "decided"
    if res.get("alreadyAnswered"):
        return [], False, "alreadyAnswered"

    still_open = [
        str(so["url"])
        for so in (res.get("stillOpen") or [])
        if isinstance(so, dict) and so.get("url") and str(so["url"]) not in decided_urls
    ]
    if still_open:
        return still_open, True, "stillOpen"
    return [], False, "empty"


def receipt_src(it, ids):
    """A blocked card's src counts only when a worker's blocked receipt set it (mc-autoclear R11 mark)
    AND that src message is a live owner step (parity with src/board/needsyou.ts and kit/dashboard/web/app.js)."""
    blockers = it.get("blockedBy") or []
    blockers = blockers if isinstance(blockers, list) else [blockers]
    return (live_q(it.get("src"), ids) and "🧾 Receipt blocked" in (it.get("n") or "")
            and not AGENT_STEP.search(it.get("n") or "") and not it.get("ext")
            and not any(re.match(r"(?i)(ext|time):", str(b)) for b in blockers))


# The generated actions that only point at a menu or message name no step of their own (src/board/needsyou.ts MENU_ONLY_STEP).
MENU_ONLY_STEP = re.compile(r"(?i)^\s*(?:answer the (?:open question|decision|discord(?: [\w-]+)?) menu(?: (?:\(link\)|in (?:firstmate|chief)|for [\w-]+))?"
                            r"|read the linked message and reply(?: in discord)?)\s*\.?\s*$")


def _step_done(it):
    """The bot found that the owner did or answered this step (needs-you-steps.json `done`), and the card did not change since."""
    d = _load(os.path.join(bot_state_dir(), "needs-you-steps.json"))
    return isinstance(d, dict) and it.get("id") in (d.get("done") or []) and (it.get("cts") or 0) <= (d.get("at") or 0)


def open_card_step(it):
    """Card needsyou-catch-all-questions (owner 2026-12-23): the card names a step only the owner can do and it is still
    open, with or without a live menu. Same rule as src/board/needsyou.ts openCardStep. The bot posts the menu; no rule
    or sweep may take such a card out of its owner state or drop its action."""
    action, s = str(it.get("action") or "").strip(), it.get("s")
    if not action or it.get("queued") or MENU_ONLY_STEP.search(action) or AGENT_STEP.search(it.get("n") or ""):
        return False
    blockers = it.get("blockedBy") or []
    if s == "blocked":  # a card that waits on another open card is listed through that card
        if it.get("ext") or any(re.match(r"(?i)(ext|time):", str(b)) for b in (blockers if isinstance(blockers, list) else [blockers])):
            return False
    elif s not in ("waiting", "open"):
        return False
    return not _step_done(it)


def before_until(it, now=None):
    """A future `until`: not the owner's turn yet."""
    from datetime import datetime, timezone
    try:
        t = datetime.fromisoformat(str(it.get("until") or "").strip().replace("Z", "+00:00"))
    except ValueError:
        return False
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return t.timestamp() > (time.time() if now is None else now)


def needs_group(it, ids):
    """Mirror of needsYouGroup: waiting/open/blocked when the owner has an open step on the card, else None."""
    s = it.get("s")
    if s not in OWNER_STATES or it.get("queued"):
        return None
    if live_q(it.get("q"), ids) and (s == "blocked" or str(it.get("action") or "").strip()) or s == "blocked" and receipt_src(it, ids):
        return s
    return s if open_card_step(it) and not before_until(it) else None


def published():
    """The list the bot shows on Needs you: {"at": ms, "rows": [{key, kind, label, link, createdAt, card?, group?}]}, or None
    when this bot never published one. An old list stays valid while the bot is down (no question is lost)."""
    d = _load(os.path.join(bot_state_dir(), "needs-you-steps.json"))
    return d if isinstance(d, dict) and isinstance(d.get("rows"), list) else None


def step_link(it, ids):
    """The link a push or row opens: the live q, else the blocked receipt's question message."""
    return it.get("q") if live_q(it.get("q"), ids) else (it.get("src") if receipt_src(it, ids) else "")
