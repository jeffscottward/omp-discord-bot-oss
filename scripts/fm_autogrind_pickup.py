"""Card metadata helpers, receipts, blocked/pickup/release evaluation for fm-autogrind (P0-3)."""
import datetime
import glob
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time

_KIT_BIN = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "kit", "bin")
if os.path.isdir(_KIT_BIN) and _KIT_BIN not in sys.path:
    sys.path.append(_KIT_BIN)

import fm_gates
import fm_releasable
import fm_release_store
import fm_retarget
import fm_start_policy

from fm_autogrind_text import (
    HOST_ONLY_RIGNEED,
    _SPAWNQ_CLEAN_PREFIX,
    migrate_limits,
    strip_self_holds,
)


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


def migrate_tasks(dry_run, *, deps):
    """One-time migration of tasks/*.md (card autogrind-limits-block). Prints changed files; returns 0."""
    n = 0
    for f in sorted(glob.glob(os.path.join(deps.FMDIR, "tasks", "*.md"))):
        old = getattr(deps, "open", open)(f, encoding="utf-8").read()
        new = migrate_limits(old)
        if new != old:
            n += 1
            print(f)
            if not dry_run:
                shutil.copy2(f, f"{f}.pre-limits-{int(time.time())}")
                with getattr(deps, "open", open)(f + ".tmp", "w", encoding="utf-8") as h:
                    h.write(new)
                os.replace(f + ".tmp", f)
    print(f"{'would migrate' if dry_run else 'migrated'} {n} task files")
    return 0

def log(msg, *, deps):
    os.makedirs(deps.STATE, exist_ok=True)
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}"
    with getattr(deps, "open", open)(deps.LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")

def cfg(*, deps):
    c = dict(deps.DEFAULTS)
    d = deps.SP._json(deps.CONFIG, None)
    if isinstance(d, dict):
        c.update({k: v for k, v in d.items() if k in deps.DEFAULTS})
        deps.SP.apply_neon_overrides(c, d)
    return c

def tags(c, *, deps):
    v = c.get("tags")
    if isinstance(v, str) and v.startswith("["):
        try:
            v = json.loads(v.replace("'", '"'))
        except ValueError:
            pass
    if isinstance(v, str):
        v = v.replace(" ", ",")  # "owner-manual macos" is two tags (review finding 8)
    return deps.SP._tags(v)

def links(v, *, deps):
    return [x for x in deps.SP._tags(v) if x and x != "-"]

def priority(c, *, deps):
    v = str(c.get("priority") or "").strip().lower()
    if v in deps.PRIORITY:
        return deps.PRIORITY[v]
    if re.fullmatch(r"\d", v):
        return min(int(v), 3)
    return 2

def created_ms(c, *, deps):
    for k in ("cts",):
        try:
            return int(str(c.get(k)))
        except (TypeError, ValueError):
            pass
    try:
        return int(datetime.datetime.strptime(str(c.get("changed"))[:16], "%Y-%m-%d %H:%M").timestamp() * 1000)
    except ValueError:
        return 0

EXTERNAL_NOTE = re.compile(r"⛔\s*external\b", re.I)

CHECK_NOTE_RE = re.compile(r"🔧\s*Needs a check:|\[(?:needs check|blocker done|job ended|job stopped)", re.I)

def _valid_ts_ms(rec, *, deps):
    """Positive finite epoch ms from rec['tsMs'], or 0 when absent/invalid."""
    if not isinstance(rec, dict):
        return 0
    raw_ms = rec.get("tsMs")
    if raw_ms is not None and not isinstance(raw_ms, bool):
        if isinstance(raw_ms, (int, float)) and math.isfinite(raw_ms) and raw_ms > 0:
            return int(raw_ms)
        s_ms = str(raw_ms).strip()
        if s_ms.isdigit() and int(s_ms) > 0:
            return int(s_ms)
    return 0

def receipt_ts_ms(rec, *, deps):
    """Epoch ms of a worker receipt (tsMs, else ISO ts), or 0 when missing/invalid."""
    if not isinstance(rec, dict):
        return 0
    ms = _call(deps, "_valid_ts_ms", _valid_ts_ms, rec)
    if ms > 0:
        return ms
    raw = str(rec.get("ts") or "").strip()
    if not raw:
        return 0
    try:
        return int(datetime.datetime.strptime(raw, "%Y-%m-%dT%H:%M:%S%z").timestamp() * 1000)
    except ValueError:
        try:
            return int(datetime.datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            return 0

def _read_receipt_file(cid, receipts_dir=None, *, deps):
    """Read one card's receipt file safely; None when missing, invalid, or mismatched."""
    cid = str(cid or "")
    if not cid or "/" in cid or "\\" in cid or ".." in cid or cid.startswith("."):
        return None
    rdir = receipts_dir or os.environ.get("FM_SPAWN_RECEIPTS") or os.path.join(os.environ.get("FM_DIR") or deps.FMDIR, "receipts")
    try:
        with getattr(deps, "open", open)(os.path.join(rdir, cid + ".json"), encoding="utf-8") as f:
            rec = json.load(f)
    except (OSError, ValueError, TypeError):
        return None
    if not isinstance(rec, dict):
        return None
    if rec.get("card") and str(rec.get("card")) != cid:
        return None
    return rec

def receipts_map(cards, receipts_dir=None, *, deps):
    """{card id: receipt dict} for non-done cards plus any done card referenced in a non-done card's blockedBy."""
    rdir = receipts_dir or os.environ.get("FM_SPAWN_RECEIPTS") or os.path.join(os.environ.get("FM_DIR") or deps.FMDIR, "receipts")
    out = {}
    by_id = {str((c or {}).get("id") or ""): c for c in (cards or ()) if (c or {}).get("id")}
    done_refs = set()
    for c in cards or ():
        cid = str((c or {}).get("id") or "")
        if not cid or (c or {}).get("s") == "done":
            continue
        rec = _call(deps, "_read_receipt_file", _read_receipt_file, cid, rdir)
        if rec is not None:
            out[cid] = rec
        for b in _call(deps, "links", links, c.get("blockedBy")) + (_call(deps, "links", links, rec.get("blockedBy")) if isinstance(rec, dict) else []):
            if (by_id.get(b) or {}).get("s") == "done":
                done_refs.add(b)
    for bid in done_refs:
        if bid not in out:
            rec = _call(deps, "_read_receipt_file", _read_receipt_file, bid, rdir)
            if rec is not None:
                out[bid] = rec
    return out

def is_ci_wait_blocked(rec, *, deps):
    """True for an fm-spawn CI-wait blocked receipt (owned exclusively by fm-spawn ci_watch)."""
    return isinstance(rec, dict) and rec.get("result") == "blocked" and bool(deps.SP.CI_WAIT.search(str(rec.get("summary") or "")))

def is_structured_blocked(rec, *, deps):
    """True for a blocked receipt that carries a structured wait (until, window, or blockedBy)."""
    if not isinstance(rec, dict) or rec.get("result") != "blocked":
        return False
    return bool(str(rec.get("until") or "").strip() or str(rec.get("window") or "").strip() or _call(deps, "links", links, rec.get("blockedBy")))

# Card fm-isolate-rig-ingest-profile gap (b): a receipt that says autogrind must not start the card again, or that names a
# sandbox block, is no transient block (fm_gates.NO_AUTO_RESUME; fm-audit reads the same rule).
NO_AUTO_RESUME = fm_gates.NO_AUTO_RESUME

def _effective_time_card(c, rec, *, deps):
    """Card dict with an active blocked receipt's unsynced (or strictly later) structured until attached.
    Never re-imposes a stale receipt time gate on planned/backlog or superseded cards."""
    if not isinstance(c, dict):
        return {}
    cid = str(c.get("id") or "")
    if not cid or not isinstance(rec, dict) or not _call(deps, "time_gate_blocked_candidate", time_gate_blocked_candidate, c, {cid: rec}):
        return c
    return getattr(deps, "fm_gates", fm_gates).effective_time_card(c, rec)

def is_transient_blocked(rec, *, deps):
    """True for a non-owner, non-CI-wait, unstructured blocked receipt eligible for bounded auto-resume."""
    if not isinstance(rec, dict) or rec.get("result") != "blocked":
        return False
    if _call(deps, "is_structured_blocked", is_structured_blocked, rec) or _call(deps, "is_ci_wait_blocked", is_ci_wait_blocked, rec):
        return False
    if str(rec.get("q") or "").strip() or str(rec.get("src") or "").strip():
        return False
    summ = str(rec.get("summary") or "")
    if NO_AUTO_RESUME.search(summ) or getattr(deps, "fm_gates", fm_gates).RECEIPT_CI_OR_EXT_RE.search(summ) or getattr(deps, "fm_gates", fm_gates).receipt_needs_isolate_off(rec):
        return False
    return True

def time_gate_blocked_candidate(c, receipts, *, deps):
    """Card blocked-receipt-structured-autoresume (2026-11-27): True when a partial/blocked card waits ONLY on a
    structured time gate from its card fields (until/window) or current blocked receipt (fm_gates.receipt_time_gate),
    with no live job, pause, external wait, CI wait, NO_AUTO_RESUME, isolate-off need, or open unanswered q."""
    if not isinstance(c, dict) or c.get("s") not in ("partial", "blocked") or _call(deps, "links", links, c.get("job")):
        return False
    cid = str(c.get("id") or "")
    note = str(c.get("n") or "")
    if not cid or re.match(r"\s*⏹️ Paused:", note):
        return False
    ext_val = c.get("ext")
    if (ext_val is not False and bool(str(ext_val or "").strip())) or EXTERNAL_NOTE.search(note):
        return False
    rec = getattr(deps, "fm_gates", fm_gates).active_blocked_receipt(c, (receipts or {}).get(cid))
    if not rec or _call(deps, "is_ci_wait_blocked", is_ci_wait_blocked, rec):
        return False
    summ = str(rec.get("summary") or "")
    if (NO_AUTO_RESUME.search(summ) or getattr(deps, "fm_gates", fm_gates).RECEIPT_CI_OR_EXT_RE.search(summ)
            or getattr(deps, "fm_gates", fm_gates).receipt_needs_isolate_off(rec)):
        return False
    if _call(deps, "receipt_ts_ms", receipt_ts_ms, rec) <= 0:
        return False
    ans_ids = None
    for q_url in (c.get("q"), rec.get("q")):
        if q_url:
            qid = _call(deps, "_discord_msg_id", _discord_msg_id, q_url)
            if ans_ids is None:
                ans_ids = _call(deps, "answered_menu_ids", answered_menu_ids)
            if not qid or qid not in ans_ids:
                return False
    return bool(
        str(c.get("until") or "").strip()
        or str(c.get("window") or "").strip()
        or getattr(deps, "fm_gates", fm_gates).receipt_time_gate(rec)[0]
    )

def transient_blocked_candidate(c, receipts, *, deps):
    """Strict gate (card autogrind-auto-resume-blocked): True only when a partial/blocked card reflects an active
    transient blocked receipt (never arbitrary partial cards, R5/R8/R15/R19 check states, failed receipts, or CI waits)."""
    if not isinstance(c, dict) or c.get("s") not in ("partial", "blocked"):
        return False
    cid = str(c.get("id") or "")
    if not cid:
        return False
    rec = (receipts or {}).get(cid)
    if not _call(deps, "is_transient_blocked", is_transient_blocked, rec):
        return False
    if rec.get("card") not in (None, "", cid):
        return False
    rec_ts = _call(deps, "receipt_ts_ms", receipt_ts_ms, rec)
    if rec_ts <= 0:
        return False
    raw_cr = str(c.get("receipt") or "").strip()
    if raw_cr:
        if not raw_cr.isdigit() or int(raw_cr) != rec_ts:
            return False
    note = str(c.get("n") or "")
    if CHECK_NOTE_RE.search(note):
        return False
    return note.lstrip().startswith("🧾 Receipt blocked") and "[blocked; not an owner step]" in note

def answered_menu_ids(path=None, *, deps):
    """Message ids of answered owner menus: the Python twin of src/needsyou.ts answeredMenuIds() (open + closed sets,
    cancelled sets and asked-back questions do not count). Cached per file mtime."""
    path = path or deps.ASKS_FILE
    try:
        mt = os.stat(path).st_mtime_ns
    except OSError:
        return set()
    if deps._ANSWERED_CACHE.get(path, (None,))[0] == mt:
        return deps._ANSWERED_CACHE[path][1]
    out = set()
    try:
        with getattr(deps, "open", open)(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        d = {}
    d = d if isinstance(d, dict) else {}
    for s in [*(d.get("sets") or []), *(d.get("closed") or [])]:
        if not isinstance(s, dict) or not isinstance(s.get("questions"), list) or s.get("cancelled"):
            continue
        mids, answers = s.get("messageIds") or {}, s.get("answers") or {}
        for i, q in enumerate(s["questions"]):
            qid = str((q or {}).get("id") or "")
            mid = mids.get(str(i)) or mids.get(qid)
            if not mid or (s.get("clarify") or {}).get(qid):
                continue
            if answers.get(qid) or (s.get("responded") or {}).get(str(i)) or s.get("answered"):
                out.add(str(mid))
    deps._ANSWERED_CACHE[path] = (mt, out)
    return out

_APPROVE_ANSWER = re.compile(
    r"(?i)^(?:yes\b|yep\b|yeah\b|approve(?:d)?\b|start\b|go\b|run\b|proceed\b|continue\b|confirm(?:ed)?\b|ok(?:ay)?\b|do\s+it\b|ship\b|allow\b|accept\b)"
)

_DECLINE_ANSWER = re.compile(
    r"(?i)\b(?:no\b|nope\b|cancel|decline|reject|deny|denied|stop\b|don['’]?t\b|do\s+not\b"
    r"|skip\b|drop\b|close\b|hold\b|wait\b|defer\b|pause\b|keep\s+blocked\b|not\s+now\b|later\b|park\b)"
)

_OTHER_PREFIX = re.compile(r"^\s*(?:[^\w]*\s*)?other\s*:", re.I)

_ANSWER_PREFIX = re.compile(r"^(?:[^\w]+|\d+[.)]\s*)+")

def _answer_texts(raw, *, deps):
    """Normalize asks.json answers[qid] (string[] in src/ask.ts, or legacy str/dict) to non-empty strings."""
    items = raw if isinstance(raw, list) else ([raw] if raw is not None else [])
    out = []
    for it in items:
        if isinstance(it, dict):
            t = str(it.get("label") or it.get("text") or it.get("value") or "").strip()
        else:
            t = str(it or "").strip()
        if t:
            out.append(t)
    return out

def _is_approved_answer(txt, *, deps):
    """Allowlist check: require an explicit approval/start option and reject any 'Other:' free-text or decline words."""
    s = txt.strip()
    if not s or _OTHER_PREFIX.match(s):
        return False
    s = _ANSWER_PREFIX.sub("", s).strip()
    if not s or _DECLINE_ANSWER.search(s):
        return False
    return bool(_APPROVE_ANSWER.match(s))

def _is_agent_step_sandbox_receipt(rec, *, deps):
    """True when a blocked receipt asks FIRSTMATE to start outside the job/Boat sandbox."""
    if not isinstance(rec, dict) or rec.get("result") != "blocked":
        return False
    s = str(rec.get("summary") or "")
    return bool(AGENT_STEP_START.search(s) and AGENT_STEP_SANDBOX.search(s))

def approved_menu_ids(path=None, *, deps):
    """Message ids of answered owner menus whose recorded chosen option(s) are non-empty and NOT a decline/stop/cancel/hold.
    Used by card needsyou-agent-step-autostart so a declined menu never auto-starts a card."""
    path = path or deps.ASKS_FILE
    try:
        mt = os.stat(path).st_mtime_ns
    except OSError:
        return set()
    if deps._APPROVED_CACHE.get(path, (None,))[0] == mt:
        return deps._APPROVED_CACHE[path][1]
    out = set()
    try:
        with getattr(deps, "open", open)(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        d = {}
    d = d if isinstance(d, dict) else {}
    for s, qid, mid in _call(deps, "_answered_questions", _answered_questions, d):
        texts = _call(deps, "_answer_texts", _answer_texts, (s.get("answers") or {}).get(qid))
        if texts and all(_call(deps, "_is_approved_answer", _is_approved_answer, t) for t in texts):
            out.add(mid)
    deps._APPROVED_CACHE[path] = (mt, out)
    return out

# Card needsyou-agent-step-autostart: blocked receipts asking FIRSTMATE to start a card (e.g. outside the job sandbox)
# after an owner approval. Never trust the text alone: pickup_reason() also requires a verified answered menu in asks.json.
AGENT_STEP_START = re.compile(r"(?i)^\s*(?:Needs|For)\s+(?:FIRSTMATE|Chief)\s*:\s*start\b")

AGENT_STEP_SANDBOX = re.compile(r"(?i)\boutside\s+(?:the\s+)?(?:job\s+|boat(?:\.dev)?\s+|cloud\s+)?sandbox\b")

# Card fm-isolate-rig-ingest-profile: "outside the job sandbox" means the fm-isolate sandbox. An autogrind restart always
# runs in it (only --boat turns off), so such a start is an agent step only when the card itself selects an elevated
# profile (service-deploy, or ingest-install with the autostart field); else the restart would hit the same block
# and loop. FIRSTMATE starts it by hand (fm-spawn --isolate off).
AGENT_STEP_JOB_SANDBOX = fm_gates.AGENT_STEP_JOB_SANDBOX

def card_elevated_profile(c, *, deps):
    """True when the card selects an elevated sandbox profile (same rule as fm_isolate.profile_for_card): the card's
    own risk/autostart fields AND the host-only release record (card bwrap-elevated-profile-release-store)."""
    risk = str((c or {}).get("risk") or "").strip().lower()
    return risk in getattr(deps, "fm_release_store", fm_release_store).ELEVATED_PROFILES and getattr(deps, "fm_release_store", fm_release_store).card_profile_released(c, risk)

def _discord_msg_id(url, *, deps):
    m = re.match(r"^https://discord\.com/channels/\d+/\d+/(\d+)$", str(url or "").strip())
    return m.group(1) if m else ""

# Card ingest-release-answer-to-autostart (2026-11-27): an owner menu pick of "Release" on a risk ingest-install card
# becomes `fm field <id> autostart 1` here on the host. Only a verified pick counts: the asks.json set is bound to the
# card (set.card), answered by a button pick (answerVia "pick"), not cancelled, the question not asked back, every
# chosen option starts with "Release" and has no decline word, and the menu asked for exactly this release in autogrind's
# fixed words (current_release_picks). The card's q and src links prove nothing: a job can write them. A pick older than the last host
# `fm field <id> autostart -` never counts (fm_release_store.held_at): the owner took the release back. A pick older than
# the host release record never counts again either (granted_at): that release used it.
# A ▶️ Start press is never a release (it writes no asks.json answer, and a "Start" option does not match).
# "Release", "Release (…)", "Release: …", "Release and rerun", "Release it/now/the card"; never "Release build" (review).
_RELEASE_ANSWER = re.compile(r"(?i)^release(?:\s*$|\s*[(:—–-]|\s+(?:it|now|and|the\s+(?:card|install|job))\b)")

_RELEASE_MENU_RULES = {"svc-release": "service-deploy", "ingest-release": "ingest-install"}  # fm_releasable rule -> profile

INGEST_RELEASE_LEDGER = "ingest-releases.json"  # {card id: [applied menu message ids]} in STATE

RELEASE_MOVES = "release-moves.json"  # next to it: {card id: {"menu", "s"[, "why"]}} of cards not yet moved to planned

_RELEASE_APPROVE_ANSWER = re.compile(
    r"(?i)^(?:yes\b|yep\b|yeah\b|approve(?:d)?\b|proceed\b|continue\b|confirm(?:ed)?\b|ok(?:ay)?\b|do\s+it\b|ship\b|allow\b|accept\b)"
)

def _is_release_answer(txt, *, deps):
    s = str(txt or "").strip()
    if not s or _OTHER_PREFIX.match(s):
        return False
    s = _ANSWER_PREFIX.sub("", s).strip()
    return bool(s) and (bool(_RELEASE_ANSWER.match(s)) or bool(_RELEASE_APPROVE_ANSWER.match(s))) and not _DECLINE_ANSWER.search(s)

def _answered_questions(d, *, deps):
    """(set, question id, menu message id) of every non-cancelled asks.json set (open + closed) whose question was not
    asked back: the walk approved_menu_ids and release_pick_menu_ids share."""
    for s in [*(d.get("sets") or []), *(d.get("closed") or [])]:
        if not isinstance(s, dict) or not isinstance(s.get("questions"), list) or s.get("cancelled"):
            continue
        mids = s.get("messageIds") or {}
        for i, q in enumerate(s["questions"]):
            qid = str((q or {}).get("id") or "")
            mid = mids.get(str(i)) or mids.get(qid)
            if mid and not (s.get("clarify") or {}).get(qid):
                yield s, qid, str(mid)

def release_pick_menu_ids(path=None, *, deps):
    """{card id: {menu message ids}} of card-bound owner menus answered by a button pick of a Release option.
    set.card and answerVia are written by the bot (src/ask.ts) into its state dir, which every fm-isolate profile
    mounts read-only (fm_isolate HOME_RW_RELS lists no ~/.local/share/omp-discord-bot)."""
    path = path or deps.ASKS_FILE
    try:
        with getattr(deps, "open", open)(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return {}
    out = {}
    store = getattr(deps, "fm_release_store", fm_release_store)
    for s, qid, mid in _call(deps, "_answered_questions", _answered_questions, d if isinstance(d, dict) else {}):
        cid = str(s.get("card") or "").strip()
        if not cid or s.get("answerVia") != "pick":
            continue
        at = _call(deps, "_decided_ms", _decided_ms, s)
        used = max(store.held_at(cid), store.granted_at(cid))
        if used and at <= used:
            continue
        texts = _call(deps, "_answer_texts", _answer_texts, (s.get("answers") or {}).get(qid))
        if texts and all(_call(deps, "_is_release_answer", _is_release_answer, t) for t in texts):
            out.setdefault(cid, set()).add(mid)
    return out

def _ms(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else 0

def _decided_ms(s, *, deps):
    """Epoch ms of the owner's answer to an asks.json set, 0 when there was none. A ✅ or a reply sets answeredAt and
    leaves the menu open; a later button pick keeps that time and closes the set, so closedAt is the pick time of a set
    closed with answers (src/ask/ask.ts answer())."""
    closed = s.get("closedAt") if s.get("reason") == "closed" and s.get("answers") else 0
    return max(_ms(s.get("answeredAt")), _ms(s.get("cancelledAt")), _ms(closed))

def _release_menu_profile(cid, q, *, deps):
    """The elevated profile that question q asked the owner to release card cid for, or "". Only autogrind's
    releasable-card menu and the dashboard's "Ask me in Discord" menu (src/main/card-ask.ts) ask that, in fixed words."""
    return _RELEASE_MENU_RULES.get(fm_releasable.release_question_rule(q, cid), "")

def _owner_ms(s, *, deps):
    """Epoch ms of the owner's last action of any kind on asks.json set s, 0 when there was none. The bot records it as
    `ownerAt` (src/ask/ask.ts). A set from before that field falls back to its answer and cancel times."""
    if _ms(s.get("ownerAt")):
        return s["ownerAt"]
    if s.get("answerVia") in ("auto", "copy"):
        return 0  # the bot wrote this answer
    responded = s.get("responded")
    return max([_call(deps, "_decided_ms", _decided_ms, s), *(_ms(r.get("at")) for r in (responded.values() if isinstance(responded, dict) else ())
                                                             if isinstance(r, dict))])

def current_release_picks(path=None, cards=(), *, deps):
    """The Release picks that count. A q/src link proves nothing: the bot clears an answered q before autogrind reads it
    (card autogrind-release-link-cleared), and a job can write both links (card autogrind-linked-pick-profile-check).
    Returns (current, replaced, other): current = {card: {profile: (menu id, epoch ms of the pick)}}, replaced =
    {card: {menu ids}} of picks that no longer stand, other = {card: (menu id, profile it
    asked for or "")} when his last action on the card is a Release or yes that is not in current. The rule reads times, never the later answers:
    - the menu must ask for that profile (_release_menu_profile). A Release or a "yes" on any other menu, also one that a
      job wrote, only answers that menu;
    - the pick must be the owner's last action on any menu of the card. Any later one, whatever it says, undoes the pick;
    - a newer release menu undoes it too, or only pauses it while the owner has not touched that menu;
    - a job's menu often does not name its card. So a menu that the card links or linked before (`asked`, written by fm)
      counts as the card's menu, and another question link that the card got after the pick (`qAt`) undoes the pick."""
    path = path or deps.ASKS_FILE
    try:
        with getattr(deps, "open", open)(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return {}, {}, {}
    d = d if isinstance(d, dict) else {}
    yes = {}  # card -> [(ms, set no, profile, menu id)] of every Release or yes, whatever the menu asked
    picks, acts, asked = {}, {}, {}  # card -> [(ms, set no, profile, menu id)] / [(ms, set no)] / ms of its open release menu
    linked = {}  # menu message id -> cards that link it, or linked it before (`asked`, written by fm)
    for c in cards or ():
        ids = (c or {}).get("asked")
        for mid in {*(x for x in (ids if isinstance(ids, list) else ()) if isinstance(x, str)), *(_call(deps, "_discord_msg_id", _discord_msg_id, (c or {}).get(k)) for k in ("q", "src"))}:
            linked.setdefault(str(mid), set()).add(str((c or {}).get("id") or ""))
    rows = [*((True, x) for x in d.get("sets") or []), *((False, x) for x in d.get("closed") or [])]
    for n, (is_open, s) in enumerate(rows):
        if not isinstance(s, dict) or not isinstance(s.get("questions"), list):
            continue
        cid = str(s.get("card") or "").strip()
        owner = _call(deps, "_owner_ms", _owner_ms, s)
        mids = [*(s["messageIds"].values() if isinstance(s.get("messageIds"), dict) else ()), *(s["partIds"] if isinstance(s.get("partIds"), list) else ())]
        for other in {x for mid in mids for x in linked.get(str(mid), ())} - {cid}:
            acts.setdefault(other, []).append((owner, n))
        if not cid:
            continue
        qs = [q if isinstance(q, dict) else {} for q in s["questions"]]
        # Both release menus that count have exactly one question.
        profile = _call(deps, "_release_menu_profile", _release_menu_profile, cid, qs[0]) if len(qs) == 1 else ""
        if profile:
            for _s, qid, mid in _call(deps, "_answered_questions", _answered_questions, {"closed": [s]}):
                texts = _call(deps, "_answer_texts", _answer_texts, (s.get("answers") or {}).get(qid))
                if texts and all(_ANSWER_PREFIX.sub("", t).strip() == fm_releasable.RELEASE_LABEL for t in texts):
                    at = _call(deps, "_decided_ms", _decided_ms, s)
                    if s.get("answerVia") == "pick" and at:
                        picks.setdefault(cid, []).append((at, n, profile, mid))
                    elif s.get("answerVia") == "copy" and not owner:
                        profile = None  # the bot's copy of the same Release in another channel is no new decision
        if profile is None:
            continue
        if s.get("answerVia") == "pick" and _call(deps, "_decided_ms", _decided_ms, s):
            said = [(mid, _call(deps, "_answer_texts", _answer_texts, (s.get("answers") or {}).get(qid)))
                    for _s, qid, mid in _call(deps, "_answered_questions", _answered_questions, {"closed": [s]})]
            if len(said) == len(qs) and all(texts and all(_call(deps, "_is_release_answer", _is_release_answer, t) for t in texts) for _m, texts in said):
                yes.setdefault(cid, []).append((_call(deps, "_decided_ms", _decided_ms, s), n, profile, said[0][0]))
        acts.setdefault(cid, []).append((owner, n))
        options = [o for q in qs for o in _call(deps, "_answer_texts", _answer_texts, q.get("options"))]
        if profile or any(_RELEASE_ANSWER.match(_ANSWER_PREFIX.sub("", o).strip()) for o in options):
            made = _ms(s.get("createdAt"))
            if is_open and not owner:
                asked[cid] = max(asked.get(cid, 0), made)
            else:
                acts[cid].append((made, n))
    asked_at = {}  # card -> (ms of its newest question link, that menu)
    for c in cards or ():
        asked_at[str((c or {}).get("id") or "")] = (_ms((c or {}).get("qAt")), str((c or {}).get("qAtMenu") or ""))
    current, replaced, other = {}, {}, {}

    def undone(cid, at, n, mid):
        # The pick's own menu counts as touched again only after the pick; any other menu also at the same ms.
        # A link to the pick's own menu that fm wrote after a fast pick is no later question.
        return any(ms > at or (ms == at and m != n) for ms, m in acts[cid]) or (asked_at.get(cid, (0, ""))[0] >= at and asked_at[cid][1] != mid)

    for cid, found in yes.items():
        at, n, prof, mid = max(found)
        if not undone(cid, at, n, mid):
            other[cid] = (mid, prof)
    for cid, found in picks.items():
        for at, n, prof, mid in found:
            if undone(cid, at, n, mid):
                replaced.setdefault(cid, set()).add(mid)
            elif at > asked.get(cid, 0):
                current[cid] = {prof: (mid, at)}
    return current, replaced, other

def elevated_release_due(c, rel_ids, applied=None, current=None, *, deps):
    """(menu id, epoch ms) of the Release pick that releases card c now (risk in ELEVATED_PROFILES, not released, not
    done), else None. `current` = the picks that count (current_release_picks). `applied` = {card: [menu ids]} already
    turned into autostart 1: a pick applies once, so `fm field <id> autostart -` after it holds the card again (review: no
    silent re-release). A q that names another menu is an open question and holds the pick."""
    if not isinstance(c, dict) or c.get("s") == "done":
        return None
    risk = str(c.get("risk") or "").strip().lower()
    store = getattr(deps, "fm_release_store", fm_release_store)
    if risk not in store.ELEVATED_PROFILES or store.card_profile_released(c, risk):
        return None
    cid = str(c.get("id") or "")
    mid, at = ((current or {}).get(cid) or {}).get(risk) or (None, 0)
    if not mid or mid not in ((rel_ids or {}).get(cid) or ()) or mid in ((applied or {}).get(cid) or ()):
        return None
    if _call(deps, "links", links, c.get("q")) and _call(deps, "_discord_msg_id", _discord_msg_id, c.get("q")) != mid:
        return None
    return mid, at

def _other_pick(c, rel_ids, other, applied, *, deps):
    """The id of the menu whose Release or yes is the owner's last word on card c (`other` of current_release_picks), while
    that menu did not ask for the elevated profile the card needs. It releases nothing. The card goes back to planned
    (once), so autogrind can post its own release menu: fm_releasable takes no waiting or partial card. Not a paused or
    stopped card, an errand of the owner, a card with a job, or one with another question or owner step."""
    cid, risk = str(c.get("id") or ""), str(c.get("risk") or "").strip().lower()
    store = getattr(deps, "fm_release_store", fm_release_store)
    gates = getattr(deps, "fm_gates", fm_gates)
    mid, prof = (other or {}).get(cid) or (None, "")
    if not mid or prof == risk or mid not in ((rel_ids or {}).get(cid) or ()) or mid in ((applied or {}).get(cid) or ()) or c.get("s") not in ("waiting", "partial") \
            or risk not in store.ELEVATED_PROFILES or store.card_profile_released(c, risk):
        return None
    q = _call(deps, "links", links, c.get("q"))
    if gates.is_errand_step(c) or gates.is_owner_errand(c) or gates._STOPPED.search(str(c.get("n") or "")) \
            or (not q and (c["s"] == "waiting" or c.get("action"))) or not _call(deps, "_move_due", _move_due, c, mid):
        return None
    return mid

def _write_release_ledger(ledger_path, applied, *, deps):
    """Write the once-only ledger. False (logged) when it cannot be written: the tick goes on for the other cards."""
    try:
        os.makedirs(os.path.dirname(ledger_path), exist_ok=True)
        tmp = ledger_path + ".tmp"
        with getattr(deps, "open", open)(tmp, "w", encoding="utf-8") as f:
            json.dump(applied, f)
        os.replace(tmp, ledger_path)
        return True
    except OSError as e:
        print(f"autogrind: release ledger not written: {e}", file=sys.stderr)
        return False

def _spend_replaced_picks(cards, rel, replaced, applied, *, deps):
    """Record in `applied` each pick that a later owner decision undid, so it stays undone when the bot drops the later
    menu from asks.json, and each unused pick of a done card, so it does not release the card when that is reopened.
    The picks of a card that is released already (`fm field <id> autostart 1` on the host came first) are used too: a
    sandboxed job that clears autostart cannot write the take-back time (held_at), so an unused pick would release again.
    Returns [(card id, menu id)] added."""
    store = getattr(deps, "fm_release_store", fm_release_store)
    out = []
    for c in cards or ():
        cid = str((c or {}).get("id") or "")
        old = set(replaced.get(cid) or ())
        if (c or {}).get("s") == "done" or store.card_profile_released(c, str((c or {}).get("risk") or "").strip().lower()):
            old |= set(rel.get(cid) or ())
        for mid in sorted(old - set(applied.get(cid) or ())):
            applied.setdefault(cid, []).append(mid)
            out.append((cid, mid))
    return out

ingest_release_due = elevated_release_due

def _apply_release(c, at, *, deps):
    """Release card c after the owner's pick at epoch ms `at`: host risk, then autostart 1. False when a step failed."""
    cid = c["id"]
    risk = str(c.get("risk") or "").strip().lower()
    try:
        # RELEASE_STEP_ENV: a record of an older profile that these commands drop must not hold this pick (held_at), or a
        # failed step could never be tried again.
        store = getattr(deps, "fm_release_store", fm_release_store)
        # PICK_AT_ENV: fm refuses both steps when the host took the release back after this pick.
        env = {**os.environ, store.RELEASE_STEP_ENV: "1", store.PICK_AT_ENV: str(int(at))}
        if store.host_risk(cid) != risk:
            r = subprocess.run([deps.SP.FM, "field", cid, "risk", risk, "--expect", risk], capture_output=True, text=True,
                               timeout=30, env=env)
            if r.returncode != 0:  # for example the owner changed the risk since this tick read the card
                print(f"autogrind: {cid}: Release pick seen, but fm field risk {risk} failed: "
                      f"{(r.stderr or r.stdout).strip()[:200]}", file=sys.stderr)
                return False
        p = subprocess.run([deps.SP.FM, "field", cid, "autostart", "1"], capture_output=True, text=True, timeout=30, env=env)
    except Exception as e:
        print(f"autogrind: {cid}: fm field autostart 1 failed: {e}", file=sys.stderr)
        return False
    if p.returncode != 0:
        print(f"autogrind: {cid}: Release pick seen, but fm field autostart 1 failed: "
              f"{(p.stderr or p.stdout).strip()[:200]}", file=sys.stderr)
        return False
    # fm exits 0 also when the release record could not be written: try again. Not when the host changed the risk since
    # the step above: the pick stays used, so a job that writes the old risk back cannot release the card with it.
    if store.host_risk(cid) == risk and not store.is_released(cid, risk):
        print(f"autogrind: {cid}: Release pick seen, but no release record: {(p.stderr or p.stdout).strip()[:200]}", file=sys.stderr)
        return False
    c["autostart"] = "1"
    c.pop("autoApproved", None)  # fm did the same: this release is his
    return True

def _finish_release(c, mid, why="owner Release pick", *, deps):
    """Card autogrind-releasable-auto-check: after a Release pick on menu mid, move the waiting/partial card to
    planned and clear the answered q/action, so it launches on this tick. False when a step failed."""
    cid = c["id"]
    steps = []
    if c.get("s") in ("waiting", "partial"):
        note = getattr(deps, "fm_gates", fm_gates).cut_note(str(c.get("n") or "").strip() + f" [autogrind: {why} -> planned]")
        steps.append(("move to planned", ["set", cid, "planned", note, "--from", "waiting,partial"], lambda: c.update(s="planned")))
    same_q = _call(deps, "_discord_msg_id", _discord_msg_id, c.get("q")) == mid
    if same_q:
        steps.append(("clearing answered q", ["q", cid, "-"], lambda: c.pop("q", None)))
    if c.get("action") and (same_q or "releasable-card menu" in str(c.get("action") or "")):
        steps.append(("clearing answered action", ["action", cid, "-"], lambda: c.pop("action", None)))
    for what, args, done in steps:
        try:
            r = subprocess.run([deps.SP.FM, *args], capture_output=True, text=True, timeout=30)
            err = (r.stderr or r.stdout).strip()[:160] if r.returncode != 0 else None
        except Exception as e:  # noqa: BLE001
            err = str(e)
        if err is not None:
            print(f"autogrind: {cid}: {why}, but {what} failed: {err}", file=sys.stderr)
            return False
        done()
    return True

def _move_due(c, mid, *, deps):
    """True when released card c may still move to planned for its pick on menu mid. Never with a live job or while the
    card links another question."""
    q = c.get("q")
    return c.get("s") in ("waiting", "partial", "planned") and not _call(deps, "links", links, c.get("job")) \
        and (not q or _call(deps, "_discord_msg_id", _discord_msg_id, q) == mid)

def _save_move(path, cid, move, *, deps):
    """Keep (`move`) or drop (None) the pending move of card cid in the RELEASE_MOVES file."""
    moves = deps.SP._json(path, {}) or {}
    moves = dict(moves) if isinstance(moves, dict) else {}
    if move is None and cid not in moves:
        return
    moves.pop(cid, None)
    _call(deps, "_write_release_ledger", _write_release_ledger, path, {**moves, **({cid: move} if move else {})})

def _retry_moves(cards, path, asks=None, *, deps):
    """Finish the moves that failed on an earlier tick (card autogrind-risk-lowering-holds-pick): the release record is
    newer than the pick, so the pick itself never comes back. A move ends when the card is no longer released, or a
    person changed its state or question. A move with `why` belongs to a card that was not released: every rule of _other_pick must still hold."""
    moves = deps.SP._json(path, {}) or {}
    if not isinstance(moves, dict) or not moves:
        return
    store = getattr(deps, "fm_release_store", fm_release_store)
    by_id = {str(c.get("id") or ""): c for c in cards or () if isinstance(c, dict)}
    left = {}
    for cid, m in moves.items():
        c = by_id.get(cid)
        mid, state, why = (m.get("menu"), m.get("s"), m.get("why")) if isinstance(m, dict) else (None, None, None)
        if not c or not mid or c.get("s") not in (state, "planned") or not _call(deps, "_move_due", _move_due, c, mid) \
                or not (why or store.card_profile_released(c, str(c.get("risk") or "").strip().lower())):
            continue
        if c["s"] != "planned":
            if getattr(deps, "fm_gates", fm_gates)._STOPPED.search(str(c.get("n") or "")):
                continue
            if why:
                rel = _call(deps, "release_pick_menu_ids", release_pick_menu_ids, asks)
                others = _call(deps, "current_release_picks", current_release_picks, asks, cards)[2]
                if _call(deps, "_other_pick", _other_pick, c, rel, others, {}) != mid:
                    continue
        if not _call(deps, "_finish_release", _finish_release, c, mid, why or "owner Release pick"):
            left[cid] = m
    if left != moves:
        _call(deps, "_write_release_ledger", _write_release_ledger, path, left)

def apply_releases(cards, dry_run=False, path=None, ledger_path=None, *, deps):
    """Set `autostart 1` on every card with a due Release pick (elevated_release_due) and record the pick in the
    ledger, so it never applies twice. Also ensures host risk is synced so the release record is created. Returns the released card ids."""
    ledger_path = ledger_path or os.path.join(deps.STATE, INGEST_RELEASE_LEDGER)
    moves_path = os.path.join(os.path.dirname(ledger_path), RELEASE_MOVES)
    if not dry_run:
        _call(deps, "_retry_moves", _retry_moves, cards, moves_path, path)
    rel = _call(deps, "release_pick_menu_ids", release_pick_menu_ids, path)
    if not rel:
        return []
    applied = deps.SP._json(ledger_path, {}) or {}
    applied = applied if isinstance(applied, dict) else {}
    current, replaced, others = _call(deps, "current_release_picks", current_release_picks, path, cards)
    spent = _call(deps, "_spend_replaced_picks", _spend_replaced_picks, cards, rel, replaced, applied)
    for cid, mid in spent:
        print(f"autogrind: {cid}: Release pick on menu {mid} not used: a later owner decision undid it, or the card is done or released already")
    if spent and not dry_run:
        _call(deps, "_write_release_ledger", _write_release_ledger, ledger_path, applied)
    done = []
    for c in cards or ():
        if not isinstance(c, dict) or not c.get("id"):
            continue
        due = _call(deps, "elevated_release_due", elevated_release_due, c, rel, applied, current)
        cid = c["id"]
        if not due:
            other = None if dry_run else _call(deps, "_other_pick", _other_pick, c, rel, others, applied)
            if other:
                print(f"autogrind: {cid}: the pick on menu {other} did not ask for {c.get('risk')}: no release; back to planned for autogrind's own release menu")
                applied.setdefault(cid, []).append(other)
                if _call(deps, "_write_release_ledger", _write_release_ledger, ledger_path, applied):
                    why = "the answered menu did not ask for this release"
                    _call(deps, "_save_move", _save_move, moves_path, cid, {"menu": other, "s": c["s"], "why": why})
                    if _call(deps, "_finish_release", _finish_release, c, other, why):
                        _call(deps, "_save_move", _save_move, moves_path, cid, None)
            continue
        mid, at = due
        if not dry_run:
            # The ledger comes first: a pick that cannot be recorded could release the card again later.
            applied.setdefault(cid, []).append(mid)
            if not _call(deps, "_write_release_ledger", _write_release_ledger, ledger_path, applied):
                applied[cid].remove(mid)
                continue
            move = c.get("s") in ("waiting", "partial") and _call(deps, "_move_due", _move_due, c, mid)
            if move:  # before the release: a crash after it must not lose the move
                _call(deps, "_save_move", _save_move, moves_path, cid, {"menu": mid, "s": c["s"]})
            if not _call(deps, "_apply_release", _apply_release, c, at):
                applied[cid].remove(mid)  # the next tick tries again
                if not applied[cid]:
                    del applied[cid]
                _call(deps, "_write_release_ledger", _write_release_ledger, ledger_path, applied)
                if move:
                    _call(deps, "_save_move", _save_move, moves_path, cid, None)
                continue
            if move and _call(deps, "_finish_release", _finish_release, c, mid):
                _call(deps, "_save_move", _save_move, moves_path, cid, None)
        done.append(cid)
    return done

apply_ingest_releases = apply_releases

def approved_sandbox_profile_for(c, text="", *, deps):
    """The fm-isolate profile an owner-approved start of card c gets. A risk ingest-install card always maps to
    ingest-install, never to off, even when `text` (receipt or note) has host-run words (systemctl --user, outside the
    job sandbox, --isolate off): its broker op does the host install. "off" means FIRSTMATE starts it by hand;
    fm-autogrind never launches with it."""
    risk = str((c or {}).get("risk") or "").strip().lower()
    if risk == "ingest-install":
        return "ingest-install"
    if risk == "service-deploy":
        return "service-deploy"
    t = str(text or "")
    if getattr(deps, "fm_gates", fm_gates).RECEIPT_ISOLATE_OFF_RE.search(t) or AGENT_STEP_JOB_SANDBOX.search(t) or HOST_ONLY_RIGNEED.search(t):
        return "off"
    return "autogrind"

def _pending_done_blockers(refs, by_id, receipts=None, now=None, *, deps):
    """Card autoclear-boat-mr-retarget-race: {done_blocker_id: label} for done blockers held by active orphan-pr-* or pending Boat MR."""
    if not refs or not by_id:
        return {}
    done_refs = [b for b in refs if (by_id.get(b) or {}).get("s") == "done"]
    if not done_refs:
        return {}
    items = list(by_id.values())
    rdict = receipts if isinstance(receipts, dict) else {}

    def _rc_fn(bid):
        if bid in rdict:
            return rdict[bid]
        return _call(deps, "_read_receipt_file", _read_receipt_file, bid)

    now_ms = deps.SP._now_ms() if now is None else now
    omap = getattr(deps, "fm_retarget", fm_retarget).active_orphan_map(items, receipt_fn=_rc_fn, candidates=done_refs)
    pending = getattr(deps, "fm_retarget", fm_retarget).boat_mr_pending_blockers(
        items, receipt_fn=_rc_fn, now_ms=now_ms, candidates=done_refs, orphan_map=omap
    )
    out = {}
    for b in done_refs:
        if omap.get(b):
            out[b] = ", ".join(omap[b][:2])
        elif b in pending:
            out[b] = f"{b} (awaiting Boat MR / orphan-pr)"
    return out

def pickup_reason(c, receipts, by_id=None, now=None, *, deps):
    """Card zero-idle-pickup + blocked-receipt-structured-autoresume: a partial/blocked card whose blocked receipt is
    cleared needs no person. Returns "answered", "blockers done", "agent step", "time gate passed", or None. CI waits,
    live jobs, and unapproved job-sandbox blocks never qualify."""
    if not isinstance(c, dict) or c.get("s") not in ("partial", "blocked") or _call(deps, "links", links, c.get("job")):
        return None
    cid = str(c.get("id") or "")
    rec = (receipts or {}).get(cid)
    if not cid or not isinstance(rec, dict) or rec.get("result") != "blocked" or _call(deps, "is_ci_wait_blocked", is_ci_wait_blocked, rec):
        return None
    if rec.get("card") not in (None, "", cid):
        return None
    is_tg_cand = _call(deps, "time_gate_blocked_candidate", time_gate_blocked_candidate, c, receipts)
    if _call(deps, "is_transient_blocked", is_transient_blocked, rec) and not is_tg_cand:
        return None  # transient receipts without a card time gate keep bounded auto-resume (transient_blocked_candidate)
    rec_ts = _call(deps, "receipt_ts_ms", receipt_ts_ms, rec)
    if rec_ts <= 0:
        return None
    if re.match(r"\s*⏹️ Paused:", str(c.get("n") or "")):
        return None  # Pause all: only ▶️ Resume all restores it
    summary = str(rec.get("summary") or "")
    if (getattr(deps, "fm_gates", fm_gates).receipt_needs_isolate_off(rec)
            or (AGENT_STEP_START.search(summary) and AGENT_STEP_JOB_SANDBOX.search(summary))) and not _call(deps, "card_elevated_profile", card_elevated_profile, c):
        return None  # an autogrind restart is sandboxed again: FIRSTMATE starts it outside the sandbox
    q = str(c.get("queued") or "")
    if q.isdigit() and int(q) > rec_ts:
        return "answered"
    # Same rule as the Master queue row (src/masterqueue.ts `pickup`): the card's question menu was answered.
    ans_ids = _call(deps, "answered_menu_ids", answered_menu_ids)
    cq_id = _call(deps, "_discord_msg_id", _discord_msg_id, c.get("q"))
    if cq_id and cq_id in ans_ids:
        return "answered"
    refs = list(dict.fromkeys(_call(deps, "links", links, rec.get("blockedBy")) + _call(deps, "links", links, c.get("blockedBy"))))
    pending_bb = _call(deps, "_pending_done_blockers", _pending_done_blockers, refs, by_id, receipts=receipts, now=now) if (refs and by_id is not None) else {}
    refs_clear = (not refs) or (by_id is not None and all((by_id.get(b) or {}).get("s") == "done" and b not in pending_bb for b in refs))
    if refs and refs_clear:
        return "blockers done"
    # Card needsyou-agent-step-autostart: blocked receipt asking FIRSTMATE to start the card with a verified
    # non-declined owner menu answer in asks.json (never trusts free-text "(owner approved)" alone; never bypasses an open q).
    if AGENT_STEP_START.search(summary):
        ok_ids = _call(deps, "approved_menu_ids", approved_menu_ids)
        rq_id = _call(deps, "_discord_msg_id", _discord_msg_id, rec.get("q"))
        if (rec.get("q") and rq_id not in ok_ids) or (c.get("q") and cq_id not in ok_ids):
            return None
        if any(_call(deps, "_discord_msg_id", _discord_msg_id, u) in ok_ids for u in (rec.get("src"), c.get("src"), rec.get("q"), c.get("q"))) \
                and _call(deps, "approved_sandbox_profile_for", approved_sandbox_profile_for, c, summary) != "off":  # an approval never maps to --isolate off
            return "agent step"
    # Card blocked-receipt-structured-autoresume (2026-11-27): structured time-gated blocked receipt after expiry.
    if is_tg_cand:
        now_ms = deps.SP._now_ms() if now is None else now
        eff = _call(deps, "_effective_time_card", _effective_time_card, c, rec)
        if not getattr(deps, "fm_gates", fm_gates).time_gate(eff, now_ms / 1000) and refs_clear:
            return "time gate passed"
    return None

def is_candidate(c, receipts=None, by_id=None, now=None, *, deps):
    """True when fm-autogrind considers the card: planned, backlog, a strict transient-blocked partial/blocked card,
    a structured time-gated blocked card, an armed card, or a blocked card cleared via pickup_reason."""
    if getattr(deps, "fm_start_policy", fm_start_policy).is_armed(c) and c.get("s") in ("planned", "backlog", "waiting", "partial"):
        return True
    return c.get("s") in ("planned", "backlog") or _call(deps, "transient_blocked_candidate", transient_blocked_candidate, c, receipts) or \
        _call(deps, "time_gate_blocked_candidate", time_gate_blocked_candidate, c, receipts) or bool(_call(deps, "pickup_reason", pickup_reason, c, receipts, by_id, now=now))

def order_key(c, *, deps):
    """Planned and transient-blocked partial/blocked before backlog, then priority (p0 first), then age (oldest first), then id."""
    return (0 if c.get("s") in ("planned", "partial", "blocked") else 1, _call(deps, "priority", priority, c), _call(deps, "created_ms", created_ms, c), c.get("id", ""))

def task_path(c, *, deps):
    """The card's task file (fm_gates.task_file: one rule with fm-audit)."""
    return getattr(deps, "fm_gates", fm_gates).task_file(c, deps.FMDIR)

def clear_enough(c, *, deps):
    """A card without a task file may get one written from the card: a real title (4+ words) and a note or src.
    R11 blocked-receipt notes and machine-written self-hold notices are not task specs."""
    title = re.sub(r"\s+", " ", str(c.get("t") or "")).strip()
    note = str(c.get("n") or "").strip()
    spec_note = strip_self_holds(note, is_note=True, card_id=c.get("id") or None)
    spec_note = _SPAWNQ_CLEAN_PREFIX.sub("", spec_note)
    spec_note = re.sub(r"\[reconcile:[^\]]*\]", "", spec_note)
    spec_note = re.sub(r"[¦\s]+", " ", spec_note).strip()
    usable_note = len(spec_note) >= 40 and not note.startswith("🧾 Receipt blocked")
    return len(title.split(" ")) >= 4 and (usable_note or bool(_call(deps, "links", links, c.get("src"))))

def flow_lint(text, *, deps):
    sys.path.insert(0, deps.HERE)
    import fm_flow
    return fm_flow.task_lint(text)

_PURE_EXPORTS = ('EXTERNAL_NOTE', 'CHECK_NOTE_RE', 'NO_AUTO_RESUME', '_APPROVE_ANSWER', '_DECLINE_ANSWER', '_OTHER_PREFIX', '_ANSWER_PREFIX', 'AGENT_STEP_START', 'AGENT_STEP_SANDBOX', 'AGENT_STEP_JOB_SANDBOX', '_RELEASE_ANSWER', 'INGEST_RELEASE_LEDGER', 'RELEASE_MOVES', '_RELEASE_APPROVE_ANSWER')
_STATEFUL_EXPORTS = ('migrate_tasks', 'log', 'cfg', 'tags', 'links', 'priority', 'created_ms', '_valid_ts_ms', 'receipt_ts_ms', '_read_receipt_file', 'receipts_map', 'is_ci_wait_blocked', 'is_structured_blocked', '_effective_time_card', 'is_transient_blocked', 'time_gate_blocked_candidate', 'transient_blocked_candidate', 'answered_menu_ids', '_answer_texts', '_is_approved_answer', '_is_agent_step_sandbox_receipt', 'approved_menu_ids', 'card_elevated_profile', '_discord_msg_id', '_is_release_answer', '_answered_questions', 'release_pick_menu_ids', '_decided_ms', '_release_menu_profile', '_owner_ms', 'current_release_picks', '_other_pick', 'elevated_release_due', '_write_release_ledger', '_spend_replaced_picks', '_apply_release', '_finish_release', '_move_due', '_save_move', '_retry_moves', 'ingest_release_due', 'apply_releases', 'apply_ingest_releases', 'approved_sandbox_profile_for', '_pending_done_blockers', 'pickup_reason', 'is_candidate', 'order_key', 'task_path', 'clear_enough', 'flow_lint')
