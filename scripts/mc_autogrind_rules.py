"""Hold list, gate evaluation, skip_reason, after_risk, and pick for mc-autogrind (P0-3)."""
import bisect
import datetime
import json
import os
import re
import sys
import time

_KIT_BIN = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "kit", "bin")
if os.path.isdir(_KIT_BIN) and _KIT_BIN not in sys.path:
    sys.path.append(_KIT_BIN)

import mc_boat
import mc_disk
import mc_flow
from mc_autogrind_template import strip_template_text
import mc_gates
import mc_host_steps
import mc_releasable
import mc_release_store
import mc_start_policy

from mc_autogrind_text import (
    ARM_ANY,
    DEPLOY,
    DESTRUCTIVE,
    DESTRUCTIVE_RAIL_RE,
    ENGINE,
    ENGINE_ACTION,
    ENGINE_ONLY,
    GUARD_RE,
    HOST_ONLY_RIGNEED,
    HOST_ONLY_TITLE,
    HOST_RO_EDIT,
    IBKR,
    INSTALLED_CMD_CHECK,
    ISOLATE_OFF_NOTE,
    MANUAL_TAGS,
    MANUAL_TEXT,
    NON_VERTEX_TRADING_CTX,
    OWNER_INPUT,
    OWNER_NOTE,
    PARKED_TEXT,
    REMOTEVPS,
    QUOTE_KEEP,
    QVPS,
    RELEASE_NOTE,
    RISK_SKIP,
    SECRETS,
    TASK_DEPLOY,
    TASK_RISK,
    TIME_GATE,
    TRADING_ACTION,
    TRADING_ORDERS,
    VERTEX_DEPLOY,
    VERTEX_ORDERS,
    _ABOUT_CARDS,
    _ADJ_HOST_RO_MOD,
    _ARM_RAW_NON_VERTEX,
    _DEPLOY_CORE,
    _NEG_EDIT,
    _SINGLE_QUOTED,
    _TRADING_ORDERS_NON_VERTEX,
    _flat,
    _hit,
    _hit_arm_ref,
    _hit_cond_gate,
    _hit_vertex_arm_or_order,
    _sub_outside_limits_blocks,
    affirmative,
    cut_links,
    limit_line_cut,
    login_error_cut,
    named_note_cut,
    named_text_cut,
    on_task_note_copy,
    quoted_cut,
    risk_text,
    status_cut,
    strip_limits_and_rails,
    strip_limits_and_rails_lines,
    strip_limits_block,
    strip_self_holds,
    that_choice_cut,
)

# The note that mc-spawn writes on a queued card which a park note holds (mc_spawn_queue.py). Only at the start: "⏪ before:" quotes an old one.
PARK_HOLD_NOTE = re.compile(r"^\W*mc-spawn queue did not start this sweep hand-off \([^\n]{0,200}?\): autogrind's owner/risk rule holds it: "
                            r"owner gate in a park note: ([^\n]{1,120}?)( \(record it: [^)\n]*\))?\. Start it by hand ")
_TRADING_LABELS = {mc_gates.GATE_LABEL[k] for k in ("live-orders", "risk", "trading")}


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


# ---------------------------------------------------------------- full hold list (card flow-unblock-engine, 2026-11-26)
# Owner 2026-11-26 (https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001149239296): every hold
# of a card, not only the first, with evidence. Each `return "<reason>"` of skip_reason/after_risk is guarded by
# `_gate(ctx, "<rule id>")`. In a normal run ctx has no "waive" key: _gate is always True and the start decision is the
# same as before. gates_of() runs skip_reason again with the rule ids found so far waived ("peel"): the list is the
# code's own answer to "what holds the card next if this hold clears". Rule ids -> kinds: config/gate-kinds.json.
PEEL_MAX = 12

# "the site needs a sign-in" says why the job uses the signed-in Chrome; it asks for no login.
_SITE_SIGN_IN = re.compile(r"\b(?:needs?|requires?|behind)\s+(?:a|the)\s+(?:sign-?in|log-?in)\b", re.I)
def _gate(ctx, rid):
    """False when rule `rid` is waived (gates_of only) or a trading rule that is not for this card (mc_gates.trading_exempt,
    set by skip_reason); else records it as the rule that fires and returns True."""
    w = ctx.get("waive")
    if (w and rid in w) or rid in ctx.get("tradingExempt", ()):
        if isinstance(ctx.get("explain"), dict):
            ctx["explain"]["hit"] = ""  # the waived rule's phrase is no evidence for the next hold (review r1 #4)
        return False
    ctx["fired"] = rid
    return True

def _gate_eta(rid, reason, c, ctx, *, deps):
    """ISO time when the hold clears by itself, or None when no time is known."""
    now_ms = ctx.get("now") or time.time() * 1000
    try:
        if rid == "until":
            eff = deps._effective_time_card(c, (ctx.get("receipts") or {}).get(c.get("id")))
            return str(eff.get("until") or "") or None
        if rid == "window":
            return getattr(deps, "mc_gates", mc_gates).next_window_open(str(c.get("window") or ""), now_ms / 1000)
        if rid == "svc-window" and reason == AFTER_DEPLOY_HOLD:
            return next_check_window(now_ms / 1000)
        if rid == "svc-window":
            return getattr(deps, "mc_gates", mc_gates).next_window_open("remotevps-deploy", now_ms / 1000)
        if rid == "date-text":  # date_gate holds until the parsed time-of-day, or local midnight for date-only (review r1 #2)
            m_dt = re.search(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?", reason)
            if m_dt:
                return datetime.datetime.fromisoformat(m_dt.group(0)).astimezone().isoformat(timespec="minutes")
            m = re.search(r"\d{4}-\d{2}-\d{2}", reason)
            return datetime.datetime.combine(datetime.date.fromisoformat(m.group(0)), datetime.time()).astimezone().isoformat(timespec="minutes") if m else None
        m = re.search(r"(\d+) min ago \(cooldown (\d+) min\)", reason) if rid == "cooldown" else None
        if m:
            return datetime.datetime.fromtimestamp(now_ms / 1000 + (int(m.group(2)) - int(m.group(1))) * 60).astimezone().isoformat(timespec="minutes")
        last = (ctx.get("recent") or {}).get(c.get("id"))
        if rid == "recent" and last:
            hrs = float((ctx.get("cfg") or {}).get("retryHours") or 24)
            return datetime.datetime.fromtimestamp(last[0] / 1000 + hrs * 3600).astimezone().isoformat(timespec="minutes")
    except (ValueError, OSError, OverflowError):
        return None
    return None

def gates_of(c, ctx, kinds=None, max_iter=PEEL_MAX, *, deps):
    """Every hold of card c in skip_reason order: [{rule, kind, clears, reason, matched, eta}] (empty = no hold).
    Hold 1 is the wall (= skip_reason). A rule found a second time ends the list (no progress). `cut` marks a list
    that may miss holds: the rule found twice, or a hold still left after max_iter (card
    start-now-unreleased-ingest-profile: the Start press refuses a cut list). Pure: no card or file is written."""
    kinds = kinds or getattr(deps, "mc_gates", mc_gates).load_gate_kinds()
    out, waive = [], set()
    for _ in range(max_iter):
        sub = {**ctx, "waive": frozenset(waive), "explain": {}, "fired": None}
        why = _call(deps, "skip_reason", skip_reason, c, sub)
        if not why:
            return out
        rid = sub.get("fired") or "unknown"
        kind, clears = getattr(deps, "mc_gates", mc_gates).gate_kind(rid, kinds)
        out.append({"rule": rid, "kind": kind, "clears": clears, "reason": why,
                    "matched": (sub["explain"].get("hit") or "")[:240], "eta": _call(deps, "_gate_eta", _gate_eta, rid, why, c, ctx)})
        if rid in waive:
            out[-1]["cut"] = True
            return out
        if rid == "unknown":
            return out
        waive.add(rid)
    if out and _call(deps, "skip_reason", skip_reason, c, {**ctx, "waive": frozenset(waive), "explain": {}, "fired": None}):
        out[-1]["cut"] = True
    return out

def card_gates(cards, ctx, starts, skipped, *, deps):
    """{card id: {"stack", "s", "start", "gates", "wait"}} for every autogrind candidate: the full hold list from
    gates_of, then the pick() hold (repo) and the pick() wait (slot, lane, run budget)."""
    kinds = getattr(deps, "mc_gates", mc_gates).load_gate_kinds()
    receipts, by_id = ctx.get("receipts") or {}, ctx.get("byId")
    started = {c["id"] for c, _ in starts}
    skipped_why = dict(skipped)
    waits = ctx.get("waits") or {}
    out = {}
    for c in cards:
        cid = c.get("id")
        is_cand = bool(deps.is_candidate(c, receipts, by_id, now=ctx.get("now")))
        if not cid or not (is_cand or c.get("s") in deps.START_NOW_STATES):
            continue
        stack = ctx["stackOf"](c)
        tp = deps.task_path(c)
        try:
            text = getattr(deps, "open", open)(tp, encoding="utf-8", errors="replace").read(200_000) if tp else ""
        except OSError:
            text = ""
        try:
            gs = _call(deps, "gates_of", gates_of, c, {**ctx, "stack": stack, "taskText": text}, kinds)
            # Run-time conformance: the wall must be pick()'s own skip reason (same code, same inputs).
            why0 = skipped_why.get(cid)
            if gs and why0 and not why0.startswith("no repo") and gs[0]["reason"] != why0:
                deps.log(f"gates_of wall differs for {cid}: {gs[0]['reason'][:80]!r} vs {why0[:80]!r}")
        except Exception as e:  # a trace error must never stop the run (the start path above is done)
            gs = [{"rule": "unknown", "kind": "stuck", "clears": "heal", "reason": f"trace error: {e}"[:200],
                   "matched": "", "eta": None}]
        rel = getattr(deps, "mc_releasable", mc_releasable)
        for g in gs:  # the dashboard menu (src/main/card-ask.ts) shows the step in the card's own words
            if g["rule"] in rel.HOST_RULES:
                g["step"], g["uses"] = rel.host_words(c, rel.host_reason(gs), g["matched"], text)
        why = skipped_why.get(cid) or ""
        if why.startswith("no repo"):
            kind, clears = getattr(deps, "mc_gates", mc_gates).gate_kind("repo", kinds)
            gs.append({"rule": "repo", "kind": kind, "clears": clears, "reason": why, "matched": "", "eta": None})
        wait = None
        if cid in waits:
            rid, reason = waits[cid]
            kind, clears = getattr(deps, "mc_gates", mc_gates).gate_kind(rid, kinds)
            wait = {"rule": rid, "kind": kind, "clears": clears, "reason": reason, "matched": "", "eta": None}
            gs.append(wait)
        out[cid] = {"stack": stack, "s": c.get("s"), "candidate": is_cand, "start": cid in started, "gates": gs, "wait": wait}
    return out

def write_gates(cards_out, run_info, path=None, *, deps):
    """~/.local/state/mc-spawn/gates.json for scripts/mc-unblock: {"v", "updatedMs", "run", "cards"}. cards_out None =
    keep the cards of the last file (a run-level stop changes only `run`)."""
    path = path or os.path.join(deps.STATE, "gates.json")  # read STATE at call time: tests patch it (a test once wrote here)
    now = deps.SP._now_ms()
    cards_ms = now
    if cards_out is None:  # a run-level stop: keep the last cards and the time they were computed (review r1 #1)
        old = deps.SP._json(path, {}) or {}
        cards_out, cards_ms = old.get("cards") or {}, int(old.get("cardsUpdatedMs") or old.get("updatedMs") or 0)
    d = {"v": 1, "updatedMs": now, "cardsUpdatedMs": cards_ms, "run": run_info, "cards": cards_out}
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with getattr(deps, "open", open)(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
        os.replace(path + ".tmp", path)
    except OSError as e:
        deps.log(f"gates.json not written: {e}")
    return d

NEIGHBOR = re.compile(r"\b(gateway|trader|the node(?!\s*(\d|runtime|version|\.?js\b|_modules)))\b", re.I)  # not "engine"

# A strategy counts in the deploy word's own clause only ("Deploy apps/web and the strategies"; not "strategy_id").
STRATEGY = re.compile(r"\bstrateg(y|ies)\b", re.I)

HISTORY_ROUTE = re.compile(r"\bvertex-history\b|\bhistory service\b|\binstall-history\b", re.I)

WEB_ROUTE = re.compile(
    HISTORY_ROUTE.pattern + r"|\bvertex-web\b|\bapps/web\b"
    r"|\binfra/remote-vps/web(?:/|(?![\w-]|\.\w))|\binfra/remotevps(?:/|(?![\w-]|\.\w))|\bcaddy(file)?\b|"
    r"\bweb[- ](app|apps|build|deploy\w*|dist|bundle|server|ui|route)\b|\.wrangler\b|\bdist(/|\.bak)|"
    r"\brestart-when-idle\b",
    re.I,
)

NEGATION = re.compile(r"\b(not|without|except|separate\w*|untouched|besides|other than|apart from)\b", re.I)

_ROUTE_STOP = re.compile(r"[,;(&+]|\b(and|then|or|plus|also|with)\b", re.I)

# Rule D: a deploy word that points back: "redeploy it", "restart them", "deploy right after it fills", "ship that."
# (this/that only before punctuation, so "deploy this change" is not a back-reference).
DEPLOY_BACKREF = re.compile(r"\b(" + _DEPLOY_CORE + r")\s+([\w-]+\s+){0,3}?(it|them|(this|that)(?=\s*([.;,!?)]|$)))\b", re.I)

# Rule E: a deploy verb with no object, used as an order: at the start of its clause (or after then/and/to/must/should/
# will/please/now) and followed by the end of the unit, punctuation, a time/order word or a version; or a deploy script.
# Nouns ("Live check after deploy:", "the ibapi release", "Found by ... deploy 2026-11-08") do not count.
_BARE_START = (r"(?:^|(?<=\n)|(?<=[.;:,!?|()*#>-] )|(?<=\bthen )|(?<=\band )|(?<=\bto )|(?<=\bmust )|(?<=\bshould )|(?<=\bwill )|"
               r"(?<=\bplease )|(?<=\bnow ))")

DEPLOY_BARE = re.compile(_BARE_START + r"(re-?deploy|deploy|restart|roll out|ship)(?=\s*$|\s*[.;,!?)|](?:\s|$)|\s+(after|once|"
                         r"when|right|again|now|tonight|today|later|then|first|afterwards?|before|until|v\d)\b)|"
                         r"\bdeploy[\w-]*\.(sh|py|ts|js|mjs)\b", re.I)

_FENCE = re.compile(r"^[ \t]*(```|~~~)[^\n]*\n.*?^[ \t]*\1[ \t]*$", re.M | re.S)

_ITEM = re.compile(r"[ \t]*([-*+]|\d+[.)]|#+|\|)[ \t]")

# No sentence end after an abbreviation (any case) or before a digit ("approx. 3", "No. 4", "Nov. 16").
_ABBR = "".join(r"(?<!(?i:%s)\.)" % a for a in (r"e\.g", r"i\.e", r"a\.m", r"p\.m") + tuple(
    r"\b" + w for w in ("vs", "incl", "etc", "no", "approx", "ver", "sec", "fig", "cf", "st", "dr", "mr", "est", "min", "max",
                        "nr", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec")))

_SENT_END = re.compile(r"(?<=[.!?])" + _ABBR + r"\s+(?=[A-Z`\"'(*\[<])")

# Card orphan-followup-pr-heal (added scope): rule A ignores an ENGINE_ONLY word that only names the engine as a cause
# or data source ("where the cause is the IBKR gateway", "reads from the exec node") in a unit with no deploy/action word.
# Any other mention, or one in a unit with a deploy word, still skips.
ENGINE_REF = re.compile(r"\b(the cause is|caused by|cause:|because of)\s+(the\s+)?$", re.I)

def _prose_units(text, *, deps):
    """Units of prose. A blank line, or a new list item / heading / table row after a line that ends a sentence (. ! ? |)
    or is itself an item, ends a unit; a line ending in ':' (a lead-in) never does. Then sentences inside a unit. Line
    breaks stay in the unit, so a line start counts as a clause start for rule 4."""
    units, cur, prev = [], [], ""
    for line in text.split("\n"):
        p = prev.rstrip()
        lead_in = p.endswith(":")
        if not line.strip():
            if cur and not lead_in:
                units.append("\n".join(cur))
                cur = []
            if not lead_in:
                prev = ""
            continue
        if cur and _ITEM.match(line) and not lead_in and (p[-1:] in (".", "!", "?", "|") or _ITEM.match(prev)):
            units.append("\n".join(cur))
            cur = []
        cur.append(line)
        prev = line
    if cur:
        units.append("\n".join(cur))
    out: list[str] = []
    for u in units:
        if "." in u or "!" in u or "?" in u:
            for s in _SENT_END.split(u):
                st = s.strip()
                if st:
                    out.append(st)
        else:
            st = u.strip()
            if st:
                out.append(st)
    return out

def _units(cut, *, deps):
    """Sentences, list items and whole fenced code blocks of cut. A cut guard rail (¦) ends a unit; a prose line ending
    in ':' joins the fenced block after it ("On the exec-node:\\n```\\nsudo systemctl restart x\\n```")."""
    out, pos = [], 0
    for m in _FENCE.finditer(cut):
        before = cut[pos:m.start()]
        out += [u for part in before.split("¦") for u in _call(deps, "_prose_units", _prose_units, part)]
        fence = [p.strip() for p in m.group(0).split("¦") if p.strip()]
        if fence and out and before.rstrip().endswith(":"):
            fence[0] = out.pop() + "\n" + fence[0]
        out += fence
        pos = m.end()
    return out + [u for part in cut[pos:].split("¦") for u in _call(deps, "_prose_units", _prose_units, part)]

_WIN_AFTER_RE = re.compile(r"(?:\s*\S+){0,3}")

_STRAT_STOP_RE = re.compile(r"[,;(.]")

def _route_window(s, dm, *, deps):
    """(start, end) of the text around deploy word dm in unit s that can name its target: 2 words before and 3 after
    it, not past a _ROUTE_STOP."""
    a, b = max(0, dm.start() - 300), dm.end() + 300
    tail = s[dm.end():b]
    stop = _ROUTE_STOP.search(tail)
    after = _WIN_AFTER_RE.match(tail[:stop.start()] if stop else tail).group(0)
    head = _ROUTE_STOP.split(s[a:dm.start()])[-1]
    before = " ".join(head.split(" ")[-3:])
    return dm.start() - len(before), dm.end() + len(after)

def _route_attached(s, dm, route, *, deps):
    """True when deploy word dm in unit s names `route` in its window (see _route_window)."""
    a, b = _call(deps, "_route_window", _route_window, s, dm)
    return bool(route.search(s[a:b]))

_PLACE = re.compile(r"\b(on|at|to|onto|from|via)\s+(the\s+)?$", re.I)  # "... on RemoteVPS": the place, not a second object

def _weak_excused(s, dep, weak, route, *, deps):
    """Rule C: every deploy word of unit s names `route`, every `weak` word stands inside such a window or is the place
    ("on RemoteVPS"), and the unit has no negation."""
    if NEGATION.search(s):
        return False
    wins = []
    for dm in dep.finditer(s):
        a, b = _call(deps, "_route_window", _route_window, s, dm)
        if not route.search(s[a:b]):
            return False
        wins.append((a, b))
    starts = [a for a, _ in wins]  # windows are in text order and at most ~600 characters wide
    for w in weak.finditer(s):
        if _PLACE.search(s[max(0, w.start() - 12):w.start()]):
            continue
        i = bisect.bisect_right(starts, w.start()) - 1
        while i >= 0 and starts[i] >= w.start() - 700 and not wins[i][1] >= w.end():
            i -= 1
        if i < 0 or starts[i] < w.start() - 700:
            return False
    return True

def _unit_engine(s, dep, *, deps):
    """Rules B and C for one unit that has a deploy word: the engine word, or None."""
    m = ENGINE.search(s)
    if m:
        return m
    if STRATEGY.search(s):
        for dm in dep.finditer(s):
            tail = s[dm.end():dm.end() + 300]
            stop = _STRAT_STOP_RE.search(tail)
            m = STRATEGY.search(tail[:stop.start()] if stop else tail)
            if m:
                return m

    for weak, route in ((REMOTEVPS, WEB_ROUTE), (IBKR, HISTORY_ROUTE)):
        m = weak.search(s)
        if m and not _call(deps, "_weak_excused", _weak_excused, s, dep, weak, route):
            return m
    return None

# Card explain-autogrind-isolation-bwrap (2026-11-26): two note texts are no deploy by this card and held a harness
# card as "trading engine deploy": (1) a sentence that sends a deploy to ANOTHER card ("… the web deploy of a merged PR
# needs a card with risk service-deploy"), (2) an echo of autogrind's own skip reason in quotes ("held as 'trading
# engine deploy'"). Only those clauses are cut, only from the note; the title and task file are read as before, and a
# clause that names a real engine (ENGINE_ONLY) is kept (fail closed).
REFERRAL = re.compile(r"[^.;,\n]*\bneeds? (?:a|its own|a separate|another) card with risk service-deploy\b[^.;,\n]*|"
                      r"['‘\"“«]\s*trading engine deploy(?: \(RemoteVPS deploy in a code/research card: set risk service-deploy\))?\s*['’\"”»]", re.I)

def cut_referrals(note, *, deps):
    def cut(m):  # an exact echo of the skip reason is cut; a referral clause naming any risky action stays
        s = re.sub(r"trading engine deploy", " ", m.group(0), flags=re.I)
        fs = _flat(s)
        risky = (ENGINE.search(s) or ENGINE_ONLY.search(s) or ARM_ANY.search(s) or _hit_arm_ref({}, s) or QUOTE_KEEP.search(s)
                 or _hit_vertex_arm_or_order({}, s)
                 or TRADING_ORDERS.search(s) or TRADING_ACTION.search(fs)
                 or ((REMOTEVPS.search(s) or IBKR.search(s)) and (DEPLOY.search(s) or ENGINE_ACTION.search(s))))
        return m.group(0) if risky else " ¦ "
    return REFERRAL.sub(cut, note or "")

def engine_deploy(ctx, raw, stack, seen=None, *, deps):
    """The engine word of a trading-engine deploy (rules A-E at ENGINE_ONLY), or None. raw = title, note and task file.
    Exact guard rails are cut as in risk_text(); a cut rail that names the engine leaves ⚙ (rule E only)."""
    dep = VERTEX_DEPLOY if stack in deps.VERTEX_STACKS else DEPLOY
    marked = limit_line_cut(strip_limits_block(raw), seen, lambda line: " ⚙. " if ENGINE.search(line) else " ¦ ")
    marked = _sub_outside_limits_blocks(
        marked, lambda s: GUARD_RE.sub(lambda m: (" ⚙" + (m.group(0)[-1] if m.group(0)[-1] in ".;" else "") + " ")
                                       if ENGINE.search(m.group(0)) else " ¦ ", s))
    units = [_flat(u) for u in _call(deps, "_units", _units, marked.replace("⚙", "¦"))]  # rules A-C: rails cut
    act = re.compile(dep.pattern + "|" + ENGINE_ACTION.pattern, re.I)
    only = next((m for u in units if not act.search(u) for m in ENGINE_ONLY.finditer(u) if not ENGINE_REF.search(u[:m.start()])), None) \
        or next((m for u in units if act.search(u) for m in [ENGINE_ONLY.search(u)] if m), None)
    if only and any(_hit(ctx, act, s) for s in units):  # rule A (fail closed, no route excuse)
        return only.group(0)
    for i, s in enumerate(units):
        if not act.search(s):
            continue
        eng = _call(deps, "_unit_engine", _unit_engine, s, act) or NEIGHBOR.search(" ".join(units[max(0, i - 1):i + 2]))  # rules B, C
        if eng and _hit(ctx, act, s):
            return eng.group(0)
    eng = ENGINE.search(raw or "") or REMOTEVPS.search(raw or "") or IBKR.search(raw or "")
    if eng and _hit(ctx, DEPLOY_BACKREF, " ".join(units)):  # rule D
        return eng.group(0)
    eunits = _call(deps, "_units", _units, marked)  # rule E: ⚙ kept, line breaks kept (clause starts)
    for i, u in enumerate(eunits):
        if not DEPLOY_BARE.search(u.replace("⚙", "¦")):
            continue
        near = " ".join(eunits[max(0, i - 1):i + 2])
        eng = "⚙" in near and "engine guard rail" or ENGINE.search(near.replace("⚙", " "))
        if eng and _hit(ctx, DEPLOY_BARE, u.replace("⚙", "¦")):
            return eng if isinstance(eng, str) else eng.group(0)
    return None

# Up to the line end: the task text behind the note is never a part of the receipt (card autogrind-false-holds).
RECEIPT_NOTE = re.compile(r"🧾 Receipt blocked \([^)\n]*\):[^|\n]*")

SECRET_TAGS = re.compile(r"^(api-keys|secrets?|credentials|sign-in)$", re.I)

# Card trace-start-owner-gate: a sentence that names secrets or sign-in only as a thing to block, filter or deny
# ("filter loopback services: ... logged-in tabs, bot /secret-drop") asks for no secret. The guard verb must stand
# before the secret word in the same sentence, with no secret-need verb between them ("block old keys, then rotate
# the API keys" still holds). A negated secret word (affirmative(), card autogrind-skip-negated-trading) holds neither.
SECRET_GUARD = re.compile(r"\b(block|blocks|blocking|filter|filters|filtering|deny|denies|denying|forbid|forbids|"
                          r"refuse|refuses|reject|rejects|redact|redacts|redacting|hide|hides|hiding|strip|strips|"
                          r"firewall|firewalls|wall off|cut off|keep out)\b", re.I)

SECRET_NEED = re.compile(r"\b(rotat\w*|reset\w*|add|adds|enter\w*|paste\w*|provid\w*|creat\w*|generat\w*|issu\w*|renew\w*|"
                         r"re-?auth\w*|log ?in|sign ?in|authori[sz]\w*|store|save|set ?up|need\w*|requir\w*|get|fetch\w*|"
                         r"change\w*|updat\w*|use|uses|using|type|send\w*|move\w*|pass|missing|waits?|from the owner|owner|install\w*|"
                         r"cop(y|ies|ying)|configur\w*|import\w*|put|sign ?up|load\w*|inject\w*|wire|connect\w*|drop|plug\w*|hand\w*|behind)\b", re.I)

SECRET_VIA = re.compile(r"\b(with|using|via|from|by)\s+(the\s+|a\s+|an\s+|its\s+|our\s+)?([\w.-]+\s+){0,2}$", re.I)

SECRET_GUARD_SPAN = 140  # the secret word must follow its guard verb closely (its object list), not anywhere later

# Card autogrind-explain-on-rig: the owner request in the tasks of gr-e2e-docuseal, gr-e2e-messages and gr-e2e-run says
# that the test people of a LOCAL test log in to our own app. It asks for no secret. Only this exact sentence start is
# cut (a general "test step" pattern let real logins pass in review); each other login or secret word still holds.
LOGIN_TEST_STEP = ("Test one John Barbera style deal end to end, locally: seller and buyer (assignor/assignee, and any other "
                   "required signer) log in to Example Org, sign and counter-sign with a self-hosted DocuSeal using John "
                   "Barbera's contracts; text conversation on Sendblue")

# Card autogrind-holds-quoted-rule-words: a task about this rule names the words of the rule. Only these exact texts of the real
# tasks are no hit. General patterns let real orders pass in review ("the vault entry that matches the word «password»",
# "A real sign-in step must still hold. Do it first."), so the second text ends with the heading that follows it.
SECRET_RULE_TEXTS = (
    "matched by the words «log in to» in a local test step and in this card's own note",
    "A real sign-in or secret step must still hold.\n\n## Acceptance check",
    "Do not loosen the money, trading, risk, credential, destructive or paid-cost holds.")

def _mask_rule_texts(text):
    """`text` with the letters of each SECRET_RULE_TEXTS entry as "¦": same length, same spaces and sentence ends."""
    for t in SECRET_RULE_TEXTS:
        text = text.replace(t, re.sub(r"\w", "¦", t))
    return text

def secrets_hit(ctx, text, *, deps):
    """SECRETS.search over text, skipping hits that a guard verb governs or a negation cuts (see SECRET_GUARD) and sentences
    whose only secret words stand in a SECRET_RULE_TEXTS entry. A sentence with one more secret word is read as a whole."""
    text = (text or "").replace(LOGIN_TEST_STEP, "\n¦\n")  # the line breaks keep a guard verb before the cut away from a secret word after it
    split = re.compile(r"(?<=[.;!?])\s+|\n+").split
    for unit, masked in zip(split(text), split(_mask_rule_texts(text)), strict=True):
        if not SECRETS.search(masked):
            continue
        for m in SECRETS.finditer(unit):
            g = None
            for gm in SECRET_GUARD.finditer(unit[:m.start()]):
                g = gm
            if (g and m.start() - g.end() <= SECRET_GUARD_SPAN and not SECRET_NEED.search(unit[g.end():m.start()] + " ¦ " + unit[m.end():])
                    and not SECRET_NEED.match(m.group(0)) and not SECRET_VIA.search(unit[max(0, m.start() - 40):m.start()])):
                continue
            if not SECRETS.search(affirmative(unit)):
                continue
            return _hit(ctx, SECRETS, unit[m.start():])
    return None

KB = re.compile(r"^kb(-|$)", re.I)

MONTHS = {m: i + 1 for i, m in enumerate(("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"))}

DATE_GATE = re.compile(
    r"\b(after|on|from|until|once|starting|not before|post|(?:do not|don['’]t|never)\s+(?:start|run|begin)(?:\s+(?:it|this|by hand|manually))*\s+before)\s+(?:the\s+)?(?:"
    r"(\d{4})-(\d{2})-(\d{2})|"
    r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?)"
    r"(?:(?:[T\s]+(?:at\s+)?)(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(am|pm))?(?:\s*(ET|EST|EDT|CT|CST|CDT|PT|PST|PDT|UTC|GMT|Z|[+-]\d{2}:?\d{2}))?)?\b",
    re.I,
)

def _tz_for_token(tok, *, deps):
    """Resolve a timezone token from DATE_GATE to a tzinfo (defaulting to local timezone)."""
    if not tok:
        return datetime.datetime.now().astimezone().tzinfo
    u = tok.upper()
    if u in ("UTC", "GMT", "Z"):
        return datetime.timezone.utc
    fixed = {"EST": -5, "EDT": -4, "CST": -6, "CDT": -5, "PST": -8, "PDT": -7}
    if u in fixed:
        return datetime.timezone(datetime.timedelta(hours=fixed[u]))
    zones = {"ET": ("America/New_York", -5), "CT": ("America/Chicago", -6), "PT": ("America/Los_Angeles", -8)}
    if u in zones:
        name, fb = zones[u]
        try:
            from zoneinfo import ZoneInfo
            return ZoneInfo(name)
        except Exception:
            return datetime.timezone(datetime.timedelta(hours=fb))
    m = re.fullmatch(r"([+-])(\d{2}):?(\d{2})", u)
    if m:
        sign = 1 if m.group(1) == "+" else -1
        return datetime.timezone(datetime.timedelta(minutes=sign * (int(m.group(2)) * 60 + int(m.group(3)))))
    return datetime.datetime.now().astimezone().tzinfo

def date_gate(text, today, now=None, *, deps):
    """The latest future date or date-time the card says it waits for ("after Nov 10 earnings",
    "on 2026-11-11", "Not before 2026-11-27 10:30 ET"), or None."""
    if isinstance(now, datetime.datetime):
        now_dt = now if now.tzinfo else now.astimezone()
    elif isinstance(now, (int, float)):
        ts = now / 1000.0 if now > 1e11 else float(now)
        now_dt = datetime.datetime.fromtimestamp(ts, tz=datetime.timezone.utc).astimezone()
    elif today == datetime.date.today():
        now_dt = datetime.datetime.now().astimezone()
    else:
        now_dt = datetime.datetime.combine(today, datetime.time()).astimezone()
    best_key = None
    best_val = None
    for m in DATE_GATE.finditer(text or ""):
        try:
            if m.group(2):
                d = datetime.date(int(m.group(2)), int(m.group(3)), int(m.group(4)))
            else:
                d = datetime.date(int(m.group(7) or today.year), MONTHS[m.group(5).lower()[:3]], int(m.group(6)))
                if not m.group(7) and d.month <= 3 and today.month >= 10:
                    d = d.replace(year=today.year + 1)  # "after Jan 5" written in November means next January
            dt = None
            if m.group(8) is not None:
                try:
                    hh, mm, ss = int(m.group(8)), int(m.group(9)), int(m.group(10) or 0)
                    ampm = (m.group(11) or "").lower()
                    if ampm:
                        if not (1 <= hh <= 12):
                            raise ValueError("hour out of 12h range")
                        hh = 0 if (ampm == "am" and hh == 12) else (hh + 12 if (ampm == "pm" and hh != 12) else hh)
                    dt = datetime.datetime(d.year, d.month, d.day, hh, mm, ss, tzinfo=_call(deps, "_tz_for_token", _tz_for_token, m.group(12)))
                except ValueError:
                    dt = None
            if dt is not None:
                if dt > now_dt and (best_key is None or dt > best_key):
                    best_key, best_val = dt, dt
            elif d > today:
                key = datetime.datetime.combine(d, datetime.time()).astimezone()
                if best_key is None or key > best_key:
                    best_key, best_val = key, d
        except ValueError:
            continue
    return best_val

def owner_gate_words(title, note, ctx, card_id=None, vertex=False, example_org=False, *, deps):
    """First six-gate word (mc_gates.gate_in_text, trading family excluded) in the card title, note and the affirmative
    task text (review r1: a gate named only in the task file must hold a parked card too; review r2: quoted text
    counts, so no quoted_cut). ("unknown", ...) = the word list is unreadable.
    Card autogrind-vertex-only-block-live-arm: on Vertex cards, broad `live-orders`/`risk` park-note words ("drawdown",
    "sizing", "armed pill") hold only when the text actually triggers live-arm / live-order / risk-cap rules; money,
    security, deletion, database and paid-cost gates still come straight from mc_gates.gate_in_text."""
    clean_note = strip_self_holds(note, is_note=True, card_id=card_id)
    clean_task = strip_self_holds(strip_template_text(ctx.get("taskText"), card_id), is_note=False)
    combined = cut_links(title + "\n" + clean_note) + "\n" + risk_text(affirmative(cut_links(clean_task)))
    if example_org:  # card gr-no-trading-gates
        return getattr(deps, "mc_gates", mc_gates).example_org_gate(combined)
    if not vertex:
        return getattr(deps, "mc_gates", mc_gates).gate_in_text(combined)
    words = getattr(deps, "mc_gates", mc_gates).gate_words()
    if words is None:
        return ("unknown", "gate word list unreadable (src/ask/decider.ts)")
    for kind, rx in words:
        m = rx.search(getattr(deps, "mc_gates", mc_gates).gate_target(kind, combined))
        if not m:
            continue
        if kind in ("live-orders", "risk"):
            if (_hit_arm_ref({}, combined) or _hit_vertex_arm_or_order({}, combined)
                    or _call(deps, "engine_deploy", engine_deploy, {}, combined, "vertex")):
                return (kind, m.group(0))
            continue
        return (kind, m.group(0))
    return None

_HERDR_ID_RE = re.compile(r"^w[A-Za-z0-9]+:[pt][A-Za-z0-9]+$")

_JOB_RECENT_S = 600

def _read_running_snapshot(now_s=None, *, deps):
    """Fresh running.json snapshot -> (dict, snapshot_ms) when present, < 300 s old, and jobsOk; else (None, 0)."""
    path = os.environ.get("MC_SPAWN_RUNNING") or os.path.join(os.path.dirname(deps.SP.ITEMS), "running.json")
    try:
        mt = os.path.getmtime(path)
        cur_s = time.time() if now_s is None else float(now_s)
        if cur_s - mt >= 300:
            return None, 0
        with getattr(deps, "open", open)(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None, 0
    if not isinstance(data, dict) or not data.get("jobsOk"):
        return None, 0
    snap_ms = 0
    for k in ("jobsAt", "generated"):
        try:
            snap_ms = int(datetime.datetime.fromisoformat(str(data.get(k)).replace("Z", "+00:00")).timestamp() * 1000)
            break
        except Exception:
            continue
    return data, snap_ms

def _iso_epoch_s(val, *, deps):
    try:
        return datetime.datetime.fromisoformat(str(val).replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0

def classify_card_jobs(c, ctx, *, deps):
    """Read-only job liveness classifier (card fix-queued-already-running-limbo) -> (state, refs).
    state in {'none', 'unit', 'unknown', 'live', 'stale'}. Fails closed ('unknown') when Herdr pane telemetry is
    unavailable or a non-ID job tag (tab label/code) cannot be resolved via fresh running.json."""
    jobs = deps.links(c.get("job"))
    if not jobs:
        return "none", []
    if c.get("s") == "running":
        return "live", jobs
    pane_tags, unit_tags = getattr(deps, "mc_gates", mc_gates).split_job_tags(jobs)
    if unit_tags:
        return "unit", jobs
    cid = c.get("id") or ""
    for r in (ctx.get("reservations") or ()):
        if isinstance(r, dict) and r.get("card") == cid:
            return "live", jobs
    all_panes = ctx.get("allPanes")
    running = ctx.get("running")
    panes_ok = bool(ctx["panesOk"]) if "panesOk" in ctx else bool(all_panes)
    # Fail closed whenever live Herdr pane telemetry is unavailable (even if running.json is < 5 min old).
    if not panes_ok:
        return "unknown", jobs
    running_ok = isinstance(running, dict) and bool(running.get("jobsOk"))
    panes_ms = int(ctx.get("panesAtMs") or 0)
    run_ms = int(ctx.get("runMs") or 0)
    try:
        c_cts = int(c.get("cts") or 0)
    except (TypeError, ValueError):
        c_cts = 0
    if panes_ms > 0 and c_cts > panes_ms:
        return "live", jobs
    now_ms = float(ctx.get("now") or (time.time() * 1000))
    now_s = now_ms / 1000.0
    try:
        beat_sec = float(c.get("beat") or 0) / 1000.0
    except (TypeError, ValueError):
        beat_sec = 0.0
    worker_panes = set(ctx.get("workerPanes") or ())
    spawned = ctx.get("spawned") or ()
    launch_hold_ms = float(getattr(deps.SP, "LAUNCH_HOLD_S", 180)) * 1000.0
    dead_fn = ctx.get("deadPaneFn") or deps.SP.dead_pane
    pm = deps.SP.panes_mod()

    panes_list = [p for p in (all_panes or ()) if isinstance(p, dict)]
    by_pane = {p.get("pane_id"): p for p in panes_list if p.get("pane_id")}
    by_tab = {}
    for p in panes_list:
        tid = p.get("tab_id")
        if tid:
            by_tab.setdefault(tid, []).append(p)
    run_jobs = [j for j in ((running or {}).get("jobs") or ()) if isinstance(j, dict)] if running_ok else []
    run_by_id = {j.get("id"): j for j in run_jobs if j.get("id")}

    def _spawn_recent(ref):
        for e in spawned:
            if isinstance(e, dict) and ref in (e.get("pane"), e.get("tab")) and (not cid or e.get("card") in (None, "", cid)):
                try:
                    ts = int(e.get("tsMs") or 0)
                except (TypeError, ValueError):
                    ts = 0
                if ts > 0 and now_ms - ts < launch_hold_ms:
                    return True
        return False

    def _pane_active_s(p):
        pid = p.get("pane_id")
        best = beat_sec
        rj = run_by_id.get(pid)
        if rj:
            best = max(best, _call(deps, "_iso_epoch_s", _iso_epoch_s, rj.get("active")))
        sp = pm.session_path(p)
        if sp:
            try:
                best = max(best, os.path.getmtime(sp))
            except OSError:
                pass
        return best

    def _herdr_pane_live(p):
        pid = p.get("pane_id")
        if pid and pid in worker_panes:
            return True
        if pid and _spawn_recent(pid):
            return True
        active = p.get("agent_status") == "working" or bool(pm.SPINNER.search(p.get("terminal_title") or ""))
        if active and not dead_fn(p):
            return True
        st = p.get("agent_status")
        if st == "done":
            return False
        if dead_fn(p):
            return False
        if st in ("idle", "blocked"):
            act_s = _pane_active_s(p)
            if act_s <= 0:
                return st == "idle"  # fail closed on unverified idle OMP pane; stale blocked without activity is not live
            return (now_s - act_s) < _JOB_RECENT_S
        return False

    live_refs = []
    for t in pane_tags:
        if t in worker_panes or _spawn_recent(t):
            live_refs.append(t)
            continue
        if _HERDR_ID_RE.match(t):
            matched_panes = ([by_pane[t]] if t in by_pane else []) or list(by_tab.get(t) or ())
            if matched_panes and any(_herdr_pane_live(p) for p in matched_panes):
                live_refs.append(t)
            continue
        # Non-ID job tag (tabLabel or code): requires fresh running.json to resolve safely; fail closed otherwise.
        if not running_ok:
            return "unknown", jobs
        if run_ms > 0 and c_cts > run_ms:
            return "live", jobs
        tl = t.lower()
        r_hits = [j for j in run_jobs if tl in {str(j.get(k) or "").lower() for k in ("id", "tab", "tabLabel", "code") if j.get(k)}]
        for rj in r_hits:
            rid = rj.get("id")
            if rid and (rid in worker_panes or _spawn_recent(rid)):
                live_refs.append(t)
                break
            p = by_pane.get(rid)
            if p is not None:
                if _herdr_pane_live(p):
                    live_refs.append(t)
                    break
            elif rj.get("status") == "working" and rj.get("turn") != "crashed" and not rj.get("crashedToShell"):
                live_refs.append(t)
                break
            elif rj.get("status") == "idle":
                act_s = max(_call(deps, "_iso_epoch_s", _iso_epoch_s, rj.get("active")), beat_sec)
                if act_s <= 0 or (now_s - act_s) < _JOB_RECENT_S:
                    live_refs.append(t)
                    break
    return ("live", live_refs) if live_refs else ("stale", jobs)

AFTER_DEPLOY_HOLD = "the deploy is done; its check starts only 10:00-13:00 ET on a trading day"
# The note that a job adds to the end of the task file when its deploy is live. Its first line also tells the next job what not to do.
_RESUME_NOTE = re.compile(r"(?m)^## Resume note[^\n]*\n+- Do NOT deploy again\.(?=\s)")
_CHECK_LEFT = re.compile(r"\bLeft: (?:only )?(?:the |a )?(?:same )?read-only (?:\w+ )?(?:probe|check)\b")
_IS_LIVE = re.compile(r"\bis live\b")
_NOT_LIVE = re.compile(r"\b(?:not|never) (?:yet )?(?:\w+ )?(?:deployed|live|installed|released)\b|\brefus\w*|\broll(?:ed|s)? back\b", re.I)
# Every word that can change the service. "start(?!s)": "a timer starts the job" is no step of this job.
_CHANGE_STEP = re.compile(r"(?<![\w/.-])(?:(?:re-?|un)?deploy(?:s|ed|ing|ment)?|(?:re-?|un)?install\w*|re-?start\w*|start(?!s)\w*|stop\w*|roll\w*|revert\w*|"
                          r"restor\w*|updat\w*|upgrad\w*|downgrad\w*|promot\w*|push\w*|ship\w*|swap\w*|appl(?:y|ies)|re-?load\w*|bounce|kill\w*|re-?boot\w*|"
                          r"activat\w*|enabl\w*|disabl\w*|replac\w*|put|merge|switch\w*|bump\w*|publish\w*|copy|scp|rsync|set|go(?:es)? back|patch\w*|delet\w*|remov\w*|chang\w*|modif\w*|add|edit\w*|write|migrat\w*|recycl\w*|"
                          r"(?:re-?)?launch\w*|cut-?over|cut over|upload\w*|turn(?:s|ed|ing)? (?:on|off)|re-?set\w*|overwrit\w*|(?:take|bring|get)s?|again|steps|systemctl|compose|docker|nssm|sc\.exe|\w+-Service)(?![\w/-])"
                          r"|(?<![\w-])(?=[\w-]*(?:install|update|deploy|upgrade|release|restart|rollback))[\w-]++\.(?:sh|ps1|py|ts)\b", re.I)
_RELEASE_STEP = re.compile(r"(?<![\w/.-])releas(?:e|es|ing)(?![\w/-])", re.I)
AFTER_DEPLOY_DAYS = 7
_TASK_GRACE_MS = 60_000  # the job writes the task note and the receipt one after the other
# The only card notes that say nothing new after the receipt: the text that mc-autoclear R11 writes from it, the hold note of the
# mc-spawn queue, or this plain sentence.
_NOTE_FLAG = re.compile(r"\[(?:waits until|reconcile:)[^\[\]\n]{0,300}\]")
_NOTE_RECEIPT = re.compile(r"🧾 Receipt blocked(?: \([^()\n]*\))?: ")
_NOTE_JOB = re.compile(r" \(job was [\w:, -]{1,200}\)$")
_NOTE_QUEUE = re.compile(r"🛡️ mc-spawn queue did not start this sweep hand-off \([^()\n]{0,120}\): ¦")
_NOTE_PLAIN = re.compile(r"Deploy is live\. Only the read-only (?:\w+ )?(?:probe|check) is left\."
                         r"(?: It needs market hours(?:: timer [\w-]+ starts the job [\d: -]+ New York time)?\.)?")

def note_adds_nothing(note, rec, card_id=None):
    """True for an empty note, _NOTE_PLAIN, the queue's own hold note, or the R11 text of receipt `rec` (cut or whole)."""
    s = " ".join(_NOTE_FLAG.sub(" ", strip_self_holds(note, is_note=True, card_id=card_id)).split())
    m = _NOTE_RECEIPT.match(s)
    if not m:
        return not s or bool(_NOTE_PLAIN.fullmatch(s) or _NOTE_QUEUE.fullmatch(s))
    said = " ".join(str(rec.get("summary") or "").split()).rstrip(". ")
    ev = "; ".join(str(x) for x in (rec.get("evidence") or []) if x)
    full = " ".join((said + "." + (f" Evidence: {ev}." if ev else "") + " Verified: live run.").split())
    s = s[m.end():]
    if s.endswith("…"):
        cut = s[:-1].rstrip()
        return bool(cut) and full.startswith(cut)
    return _NOTE_JOB.sub("", s) in (full, said, said + ".")

def after_deploy_check(c, ctx, *, deps):
    """_deploy_is_done(), or False when a field cannot be read: a damaged receipt must not stop the run."""
    try:
        return _deploy_is_done(c, ctx, deps)
    except (ValueError, OverflowError, TypeError, AttributeError):
        return False

def _deploy_is_done(c, ctx, deps):
    """True when the deploy of a released service-deploy card is done and only a read-only check in the open market is left
    (card autogrind-deploy-done-probe-left). All must be true, else the usual deploy window applies:
    1. the host release record is older than the active blocked receipt, and the receipt is at most AFTER_DEPLOY_DAYS old;
    2. the receipt was verified live, says "is live" and "Left: ... read-only probe|check", names no step that changes the
       service, and waits for a time in a regular session (09:30 to the close);
    3. the task file ends with a resume note that opens with "- Do NOT deploy again.", and nobody changed the file after the
       receipt (a newer order would be there);
    4. the resume note and the title name no step that changes the service, and the card note says nothing new."""
    g = getattr(deps, "mc_gates", mc_gates)
    cid = str(c.get("id") or "")
    recs = ctx.get("receipts")  # the mc-spawn queue and the Start press give none: read the file
    rec = g.active_blocked_receipt(c, recs.get(cid) if recs is not None else deps._read_receipt_file(cid))
    if not rec or str(rec.get("verified") or "").strip().lower() != "live":
        return False
    said, ts, now_ms = str(rec.get("summary") or ""), deps._valid_ts_ms(rec), ctx.get("now") or time.time() * 1000
    if not (_IS_LIVE.search(said) and _CHECK_LEFT.search(said)) or _NOT_LIVE.search(said) or _CHANGE_STEP.search(said) or _RELEASE_STEP.search(said):
        return False
    released = getattr(deps, "mc_release_store", mc_release_store).granted_at(cid)
    if not released or not released < ts <= now_ms or now_ms - ts > AFTER_DEPLOY_DAYS * 86_400_000:
        return False
    until = datetime.datetime.fromisoformat(str(rec.get("until") or ""))  # no time: ValueError
    t = g._et(until) if until.tzinfo else None  # a time without a zone is unclear
    if t is None or not g.is_trading_day(t.date()) or not 9 * 60 + 30 <= t.hour * 60 + t.minute < g.close_min(t.date()):
        return False
    task = str(ctx.get("taskText") or "")
    marks = list(_RESUME_NOTE.finditer(task))
    if len(marks) != 1:
        return False
    rest = task[marks[0].end():]
    if re.search(r"(?m)^#{1,6}[ \t]", rest) or _CHANGE_STEP.search(rest) or _RELEASE_STEP.search(rest) \
            or _CHANGE_STEP.search(str(c.get("t") or "")) or not note_adds_nothing(str(c.get("n") or ""), rec, cid):
        return False
    try:
        return os.stat(deps.task_path(c)).st_mtime * 1000 <= ts + _TASK_GRACE_MS
    except OSError:
        return False

def check_window_open(now=None):
    """10:00-13:00 ET on an NYSE trading day: the market is open, also on an early-close day. Only for a read-only check: the
    job must not deploy then (market_hours). No ET clock = closed."""
    t = mc_gates._et(now)
    return t is not None and mc_gates.is_trading_day(t.date()) and 10 * 60 <= t.hour * 60 + t.minute < 13 * 60

def next_check_window(now_s):
    """ISO time of the next check_window_open (now, when it is open)."""
    t = mc_gates._et(now_s)
    if t is None or check_window_open(now_s):
        return t.replace(microsecond=0).isoformat() if t else None
    for k in range(0, 11):
        d = (t + datetime.timedelta(days=k)).replace(hour=10, minute=0, second=0, microsecond=0)
        if d > t and mc_gates.is_trading_day(d.date()):
            return d.isoformat()
    return None

def skip_reason(c, ctx, *, deps):
    """Why this planned/backlog card must not start automatically, or None. ctx: byId, holds, cfg, queued (card ids in
    the mc-spawn queue), recent ({card: (tsMs, result)} autogrind starts), now (ms), freeze (reason or None), stack."""
    cid = c.get("id") or ""
    text = " ".join(str(c.get(k) or "") for k in ("id", "t"))
    note = str(c.get("n") or "")
    tg = deps.tags(c)
    conf = ctx["cfg"]
    stack = ctx.get("stack") or c.get("stack") or ""
    declared = _call(deps, "declared_risk", declared_risk, c, ctx.get("taskText") or "")
    ctx["tradingExempt"] = exempt = mc_gates.trading_exempt(c, ctx.get("taskText") or "", stack)
    example_org = bool(exempt)
    if declared in exempt:
        # A trading risk says nothing about Example Org work: read the card without it. Another risk (field or task line) still
        # counts, with its own release and window rules.
        field = str(c.get("risk") or "").strip().lower()
        rest = {**c, "risk": "" if field in exempt else field}
        declared = _call(deps, "declared_risk", declared_risk, rest, ctx.get("taskText") or "")
        if declared in exempt:
            declared = _call(deps, "declared_risk", declared_risk, rest, "")
    # Card fm-stuck-states-forensic (a): a card with a declared code/research risk is a structured card. Its time waits
    # come from the `until`/`window` fields, and the noisy topic regexes (order/arm/deploy/secret/time words) do not run.
    structured = declared in getattr(deps, "mc_gates", mc_gates).SAFE
    if not cid and _gate(ctx, "id"):
        return "no card id"
    if c.get("owner") in (True, "true", "1", 1) and _gate(ctx, "owner-field"):
        return "owner task (owner field)"
    # Card zero-idle-pickup: the owner answered after the blocked receipt, so its question link and owner action are
    # stale (AGENTS.md: auto-clear them); main() clears both when it starts the card.
    pick_why = deps.pickup_reason(c, ctx.get("receipts"), ctx.get("byId"), now=ctx.get("now"))
    is_armed_card = getattr(deps, "mc_start_policy", mc_start_policy).is_armed(c)
    armed_approved = set(getattr(deps, "mc_start_policy", mc_start_policy).armed_info(c).get("approved") or []) if is_armed_card else set()
    # Card gate-menu-auto-approve (owner 2026-12-23): the card's own gate question was approved, so the risk it declares
    # and its secrets/destructive words do not hold it. Orders, arming, risk settings and engine deploys still do.
    gate_approved = getattr(deps, "mc_gates", mc_gates).gate_auto_approved(c)
    if gate_approved:
        armed_approved |= {"secrets", "destructive"}
    answered = (pick_why in ("answered", "agent step")) or is_armed_card
    if c.get("action") and not answered and _gate(ctx, "owner-action"):
        return "owner action open"
    if c.get("q") and not answered and _gate(ctx, "owner-question"):
        return "open question (q)"
    # Card fm-spawnq-risk-gate: riskOnly = the mc-spawn queue (spawnq) asks only for the owner and risk gates before it
    # starts a queued card. Time waits, blockers and the retry/task-file gates of after_risk() are autogrind scheduling
    # rules: the job that queued the card already chose to start it.
    ro = bool(ctx.get("riskOnly"))
    rec_c = (ctx.get("receipts") or {}).get(cid)
    eff_c = {k: v for k, v in c.items() if k != "until"} if ro else deps._effective_time_card(c, rec_c)
    now_s = ctx.get("now", time.time() * 1000) / 1000
    gate = getattr(deps, "mc_gates", mc_gates).time_gate(eff_c, now_s)
    # Card autogrind-releasable-auto-check: once a card's structured `until` has passed (or mc-audit F8 reconciled
    # wait-over -> planned), stale elapsed-time prose ("24h dry-run", "after 24h") must not strand it forever.
    reconciled_wait_over = getattr(deps, "mc_releasable", mc_releasable).has_wait_over_mark(note)
    time_wait_cleared = (
        (not ro and getattr(deps, "mc_releasable", mc_releasable).until_expired(eff_c, now_s))
        or pick_why == "time gate passed"
        or (pick_why == "blockers done" and deps.time_gate_blocked_candidate(c, ctx.get("receipts")))
    )
    # (riskOnly keeps the `window` field: the remotevps-deploy window is the owner's no-deploy-in-market-hours rule)
    if gate and _gate(ctx, "window" if gate.startswith("waits for the ") else "until"):
        return gate
    if c.get("bootGate") and not ro and _gate(ctx, "boot"):
        return "time/boot gate"
    if cid in ctx.get("holds", ()) and _gate(ctx, "hold"):
        return "owner hold (hold.json)"
    job_state, job_refs = _call(deps, "classify_card_jobs", classify_card_jobs, c, ctx)
    # Only `planned` cards bypass the job gate on a verified stale pane; `partial`/`backlog`/`blocked` keep
    # existing protection (e.g. card sweep-dup-live-job) until reconciled to `planned`. mc-autoclear R5/R8 take the ended
    # job off a backlog card within minutes (card autoclear-parked-r20-stale-job).
    if (job_state in ("unit", "unknown", "live") or (job_state == "stale" and c.get("s") != "planned")) and not ro and _gate(ctx, "job"):
        return "already running" if c.get("s") == "running" else f"already has a job ({', '.join(job_refs[:3])})"
    # Card autogrind-dup-of-bot-run: a Discord bot run has no pane. The mc-spawn queue makes this check itself. own="":
    # an autogrind pass inside a bot run does not start that run's card either.
    bot_run = None if ro else deps.SP.bot_run(cid, [c], own="")
    if bot_run and _gate(ctx, "job"):
        return f"a Discord bot run works on it now ({bot_run['id']})"
    ext_val = c.get("ext")
    if not ro and ((ext_val is not False and bool(str(ext_val or "").strip())) or _hit(ctx, deps.EXTERNAL_NOTE, note)) and _gate(ctx, "external"):
        return "external wait"
    if cid in ctx.get("queued", ()) and _gate(ctx, "spawn-queue"):
        return "already in the mc-spawn queue"
    active_rec = getattr(deps, "mc_gates", mc_gates).active_blocked_receipt(c, rec_c) if (not ro and c.get("s") in ("partial", "blocked")) else None
    bb_refs = [] if ro else list(dict.fromkeys(deps.links(c.get("blockedBy")) + (deps.links(active_rec.get("blockedBy")) if active_rec else [])))
    open_bb = [b for b in bb_refs if (ctx["byId"].get(b) or {}).get("s") != "done"]
    if not open_bb and bb_refs:
        pending_bb = deps._pending_done_blockers(bb_refs, ctx["byId"], receipts=ctx.get("receipts"), now=ctx.get("now"))
        if pending_bb:
            open_bb = [pending_bb[b] for b in bb_refs if b in pending_bb]
    if open_bb and _gate(ctx, "blocked-by"):
        return f"blocked by {', '.join(open_bb[:3])}"
    for gate, g in (conf.get("pauseGates") or {}).items():
        gc = ctx["byId"].get(gate)
        if not gc or gc.get("s") == "done" or cid in (g.get("allow") or []):
            continue
        if (stack in (g.get("stacks") or []) or gate in deps.links(c.get("blockedBy")) or cid in deps.links(gc.get("blocks"))) and _gate(ctx, "pause-gate"):
            return f"paused ({gate})"
    auto_ok = str(c.get("autostart") or "").strip().lower() in ("1", "true", "yes", "on") or "autostart" in [t.lower() for t in tg]
    # Card autogrind-starve-1116: `autostart` (the owner's release, e.g. held27-sort-1115) IS the owner decision, so the
    # owner-HOLD text guards (the word "paused", parked/deferral/owner-answer phrases, owner/deferral note) do not read
    # the old title and note of a released card. Kept for every card: the stop markers (STOPNOTE: ⏹️ Stopped/Paused from
    # `mc stop`, ⏸️ frozen), pause gates, hold.json, owner-manual, condition waits (COND_GATE), time/date gates and
    # every risk rule below. A release does not expire: to hold a released card again use `mc stop`/`mc set <id>
    # paused`, hold.json or `mc field <id> autostart -`; new hold words in its note are not read.
    clean_note = strip_self_holds(note, is_note=True, card_id=cid or None)
    if gate_approved:  # "needs the owner's approval ..." is answered; it is no owner errand
        clean_note = getattr(deps, "mc_gates", mc_gates).OWNER_GATE_NOTE.sub(" ¦ ", clean_note)
    clean_task = strip_self_holds(strip_template_text(ctx.get("taskText"), cid), is_note=False)
    # Card autogrind-false-holds: a login error of our own Boat worker in a failed receipt is no secrets word.
    secrets_note, secrets_task = status_cut(clean_note), on_task_note_copy(status_cut, clean_task)
    if (_hit(ctx, deps.STOPNOTE, note) or (not auto_ok and _hit(ctx, re.compile(r"(?<![\w-])paused(?![\w-])", re.I), clean_note[:200]))) and _gate(ctx, "paused"):
        return "paused/stopped by owner"
    if (any(MANUAL_TAGS.match(t) for t in tg) or _hit(ctx, MANUAL_TEXT, text + " " + named_note_cut(clean_note, cid)) or re.match(r"owner-", cid)) and _gate(ctx, "owner-manual"):
        return "owner-manual"
    unquoted_note = _SINGLE_QUOTED.sub(" ¦ ", quoted_cut(clean_note))
    iso_note = unquoted_note
    elevated = deps.card_elevated_profile(c)
    if elevated:
        # Card blocked-receipt-isolate-elevation: past receipt text in note (R11 summary / tag) must not poison a released card
        iso_note = re.sub(r"(?i)🧾\s*Receipt\s+blocked\b[^|\n]*", " ¦ ", iso_note)
        iso_note = re.sub(r"\[waits\s+for\s+host\s+run\s+outside\s+sandbox\]", " ¦ ", iso_note)
    # Card boat-gitlab-ci-boundary-setup (2026-12-02): when an owner answers a blocked isolate-off card, the bot
    # replaces `n` with "📨 answered ...", removing the R11 receipt summary from the note while `c['receipt']` still
    # points to the active blocked receipt. Check that active receipt here too so mc-autogrind never loops in bwrap.
    active_iso_rec = getattr(deps, "mc_gates", mc_gates).active_blocked_receipt(c, rec_c) if (not ro and not elevated) else None
    rec_iso_hit = (getattr(deps, "mc_gates", mc_gates).receipt_needs_isolate_off(active_iso_rec)
                   and bool(_hit(ctx, getattr(deps, "mc_gates", mc_gates).RECEIPT_ISOLATE_OFF_RE,
                                 getattr(deps, "mc_gates", mc_gates)._SINGLE_QUOTED_RE.sub(" ¦ ", str(active_iso_rec.get("summary") or ""))) or True))
    # Card autodecide-routine-sandbox-release (owner 2026-12-23): host code decides and does a routine step (mc_host_steps).
    # The job itself always starts in the plain sandbox, so a done step gives it no access; it only ends the hold that
    # waited for that step. A receipt that is newer than the step asks for something else and holds the card again.
    hs_state, hs_rec = getattr(deps, "mc_host_steps", mc_host_steps).step_state(c)
    if hs_state == "pending" and not ro and not elevated and _gate(ctx, "host-step"):
        return getattr(deps, "mc_host_steps", mc_host_steps).HOLD
    hs_fresh = hs_state == "done" and (deps._valid_ts_ms(active_iso_rec) if active_iso_rec else 0) <= float(hs_rec.get("at") or 0) * 1000
    hs_why = "" if hs_state not in ("owner", "failed", "undone", "invalid") or elevated else (
        str(hs_rec.get("why") or "it is not routine") if hs_state == "owner"
        else f"its step on the rig did not go through: {hs_rec.get('why') or hs_state}")
    # A service-deploy or ingest-install card asks with its own release menu below (that pick is wired to its profile).
    if hs_why and not ro and str(c.get("risk") or "").strip().lower() not in getattr(deps, "mc_gates", mc_gates).ELEVATED and _gate(ctx, "isolate-off"):
        return f"needs your yes: {hs_why}"
    # "Nothing to do" is no step, so it ends no hold; a release wait ends only with the deploy that the card names.
    hs_done = hs_fresh and getattr(deps, "mc_host_steps", mc_host_steps).deploys_card(c, hs_rec)
    if not ro and not (hs_fresh and not hs_rec.get("noop")) and (_hit(ctx, ISOLATE_OFF_NOTE, iso_note)
                   or (not elevated and _hit(ctx, HOST_ONLY_RIGNEED, str(c.get("rigNeed") or "")))
                   or _hit(ctx, HOST_ONLY_TITLE, str(c.get("t") or ""))
                   or (not elevated and _hit(ctx, deps.AGENT_STEP_JOB_SANDBOX, iso_note))
                   or rec_iso_hit) and _gate(ctx, "isolate-off"):
        c_risk = str(c.get("risk") or "").strip().lower()
        if c_risk == "ingest-install":  # never point an ingest card at --isolate off
            return "needs host run: ingest install (Chief: release first, then mc-spawn --isolate ingest-install)"
        if c_risk == "service-deploy":
            return "needs host run: service deploy (Chief: release first, then mc-spawn --isolate service-deploy)"
        return "needs unsandboxed host run (Chief: mc-spawn --isolate off)"
    check_sandbox = (not ro) or bool(ctx.get("checkSandbox"))
    ro_text = _ADJ_HOST_RO_MOD.sub(
        " ¦ ",
        _NEG_EDIT.sub(" ¦ ", _ABOUT_CARDS.sub(" ¦ ", INSTALLED_CMD_CHECK.sub(" ¦ ", " ".join((text, unquoted_note, _SINGLE_QUOTED.sub(" ¦ ", clean_task)))))),
    )
    ingest_released = str(c.get("risk") or "").strip().lower() == "ingest-install" and \
        str(c.get("autostart") or "").strip().lower() in ("1", "true", "yes", "on")
    if check_sandbox and not ingest_released and _hit(ctx, HOST_RO_EDIT, ro_text) and _gate(ctx, "host-ro-path"):
        return "edits a read-only host path in the job sandbox (~/.omp/agent/lessons, AGENTS.md, ...; Chief starts it)"
    # Card autogrind-host-rig-taskwriter: work no job sandbox can do is checked LAST (sandbox_reach at the returns
    # below), so an owner, trading or secrets gate always names the hold first and never gets a Chief
    # "start it outside the sandbox" hand-off.
    reach = (lambda: None) if not check_sandbox else (lambda: _call(deps, "sandbox_reach", sandbox_reach, c, ctx, clean_note, clean_task, ingest_released))
    # Card backlog-burndown-autodecide (owner 2026-11-20, auto-decider rule 2026-11-19): a park or deferral note holds a
    # card only for one of the six owner gates (gate words from src/decider.ts, mc_gates.gate_in_text) or for an input
    # only the owner can give ("owner will send ..."). Any other park is decided by the agent: the card goes on to the
    # risk rules below. A gate hold names the risk value that records it structurally.
    title = str(c.get("t") or "")
    area_root = str(c.get("area") or "").strip().lower().split(":", 1)[0].strip()
    trading_stack = (stack == "trading") or (stack not in deps.VERTEX_STACKS and area_root == "trading")
    vertex_stack = (not trading_stack) and (stack in deps.VERTEX_STACKS or area_root in deps.VERTEX_STACKS)
    # Card gate-label-title-orders: mc-spawn replaces the park note with the hold reason, so the reason itself must hold the card again.
    # An approval cuts its words "owner gate" above; the trading labels hold by their own words below.
    held = None if auto_ok else _hit(ctx, PARK_HOLD_NOTE, clean_note)
    if held and held.group(1) not in _TRADING_LABELS and _gate(ctx, "park-gate"):
        return f"owner gate in a park note: {held.group(1)}{held.group(2) or ''}"
    if not auto_ok and (_hit(ctx, PARKED_TEXT, clean_note) or _hit(ctx, PARKED_TEXT, title)
                        or (c.get("s") == "backlog" and _hit(ctx, OWNER_NOTE, clean_note))):
        if _hit(ctx, OWNER_INPUT, title + "\n" + clean_note) and _gate(ctx, "owner-input"):
            return "owner-manual (waits for an input only the owner gives)"
        park_time_src = getattr(deps, "mc_releasable", mc_releasable).strip_reconciled_wait_prefix(clean_note) if reconciled_wait_over else (title + " " + clean_note)
        if not ro and not time_wait_cleared and _hit(ctx, TIME_GATE, park_time_src) and _gate(ctx, "park-time"):  # review r2: a park note's time wait holds every card
            return "time gate in the card (waits for elapsed time)"
        g = _call(deps, "owner_gate_words", owner_gate_words, title, clean_note, ctx, card_id=cid or None, vertex=vertex_stack, example_org=example_org)
        if g and g[0] == "security":  # card IDs stay in this text: another gate word can be in them
            g = _call(deps, "owner_gate_words", owner_gate_words, title, login_error_cut(clean_note),
                {**ctx, "taskText": on_task_note_copy(login_error_cut, ctx.get("taskText"))}, card_id=cid or None, vertex=vertex_stack, example_org=example_org)
        if g and g[0] == "unknown" and _gate(ctx, "park-unreadable"):
            return "park note held: the gate word list (src/ask/decider.ts) is unreadable (fail closed)"
        if g and _gate(ctx, "park-gate"):
            if isinstance(ctx.get("explain"), dict):
                ctx["explain"]["hit"] = f"park note + gate word «{g[1][:60]}»"
            if g[0] == "public-contact":  # no risk value holds this one, so the reason names none
                return f"owner gate in a park note: {mc_gates.PUBLIC_CONTACT_LABEL}"
            gates = getattr(deps, "mc_gates", mc_gates)
            risk = "arming" if g[0] == "trading" else gates.GATE_RISK.get(g[0])
            return (f"owner gate in a park note: {gates.GATE_LABEL.get(g[0], g[0])}"
                    + (f" (record it: mc field {cid} risk {risk})" if risk else ""))
    if not ro:
        if reconciled_wait_over and not time_wait_cleared:
            pre_wait, post_wait = getattr(deps, "mc_releasable", mc_releasable).split_reconciled_wait_note(clean_note)
            cond_hit = _hit_cond_gate(ctx, str(c.get("t") or "") + " " + pre_wait, True) or _hit_cond_gate(ctx, post_wait, False)
        else:
            cond_hit = _hit_cond_gate(ctx, str(c.get("t") or "") + " " + clean_note, time_wait_cleared)
        if cond_hit and _gate(ctx, "cond-wait"):
            return "condition wait in the card (hold until ...)"  # only released cards get here: PARKED_TEXT has these words
    if reconciled_wait_over:
        time_text_target = getattr(deps, "mc_releasable", mc_releasable).strip_reconciled_wait_prefix(clean_note)
    elif pick_why == "time gate passed" or (pick_why == "blockers done" and deps.time_gate_blocked_candidate(c, ctx.get("receipts"))):
        time_text_target = str(c.get("t") or "")
    else:
        time_text_target = str(c.get("t") or "") + " " + clean_note
    if not ro and not structured and not time_wait_cleared and _hit(ctx, TIME_GATE, time_text_target) and _gate(ctx, "text-time"):
        return "time gate in the card (waits for elapsed time)"
    if (stack in (conf.get("skipStacks") or [])
            and not _is_agent_skip_stack_work(c, stack, declared, auto_ok, text, clean_note, tg, ctx, deps=deps)
            and _gate(ctx, "skip-stack")):
        return f"owner's own errand ({stack} stack)"
    if (declared == "kb-build" or (declared != "code" and (stack == "kb" or KB.match(cid) or str(c.get("area") or "").lower() == "kb"))) and _gate(ctx, "kb"):
        return "KB builds (parked)"
    # Risk checks read the raw title, note and task file (review finding 2). No negation filter (re-review 2,
    # blockers 1-2): any filter of "never/no ..." sentences can be gamed by an instruction that opens with such a
    # word. The trading-order and engine-deploy ACTION checks read risk_text(): only the exact GUARD_RAILS strings are
    # cut (card autogrind-overskip-1114); the topic checks, secrets and destructive work read the raw text.
    # Card autogrind-starve-1116: released (`autostart`) cards too. Measured 11-16: reading only the task file freed 1
    # card but dropped the real reason for vertex-close-live-recheck ("the owner does a test trade himself" is only in
    # its note); a note holds newer owner answers that an older task file lacks, so the risk rules keep reading it.
    # Card autogrind-vertex-only-block-live-arm (owner 2026-12-02): Vertex cards (including those tagged #trading)
    # are not blocked by default via trading-stack; only non-Vertex trading cards inherit the default stack hold.
    trading = trading_stack or (not vertex_stack and "trading" in [t.lower() for t in tg])
    # Owner 2026-11-20 (card backlog-burndown-autodecide): a trading research card (risk research: no orders, no arming)
    # is no trading-stack hold; the order, arming, engine-deploy and secrets rules below still run.
    if trading and not auto_ok and declared not in getattr(deps, "mc_gates", mc_gates).ELEVATED and (declared != "research" or _call(deps, "owner_gate_words", owner_gate_words, str(c.get("t") or ""), clean_note, ctx, card_id=cid or None)) and _gate(ctx, "trading-stack"):
        return "trading stack (never auto-started)"  # no regex can list every order phrase (re-review 2.3)
    # Card fm-stuck-states-forensic (a) (owner p0 2026-11-19): the structured risk decides. `declared` = the card's
    # `risk` field, else the task file's `Risk:` line (declared_risk). A dangerous value always skips. A service deploy
    # needs the owner's release (autostart) and the deploy window. A code/research card ("structured") and a released
    # service deploy skip the noisy topic regexes below (order/arm/deploy/secret/destructive words matched guard rails,
    # nouns and card ids: 16 false positives on 11-19). Kept for every card: ARM_REF (an /arm command), and an
    # engine target on the task's `Deploy:` line. Who set the risk is in riskBy (mc refuses to lower a dangerous value
    # without the owner's answer); the job itself still runs under the hard rails (no orders, arming, risk settings or
    # exec-engine deploys).
    # Owner 2026-12-24 (card gate-menu-auto-approve): an approval without a menu starts no card that names a trading
    # control or an unknown gate, also when the words came later or the approval has ended (`autostart` can still be on).
    if c.get("autoApproved") and auto_ok and not gate_approved:
        # The approval ended (his no, a Reverse, a new gate question), and the release it wrote is still on the card.
        g_ = getattr(deps, "mc_gates", mc_gates)
        if ("owner-no" in (c.get("gateSeen") or []) or g_.answer_is_no(note) or g_.answer_has_words(note) or not g_.OWNER_ANSWERED.search(note)) and _gate(ctx, "owner-input"):
            return "the approval without a menu has ended (waits for the owner)"
    if c.get("autoApproved"):
        g_ = getattr(deps, "mc_gates", mc_gates)  # a queued brief or resume text can be older than the task file: read both
        blocks = (g_.approval_block(c, ctx.get("taskText") or ""), g_.card_approval_block(c, deps.MCDIR))
        if any(b and b[0] in ("harness", "database") and not b[1].startswith(g_.HARNESS_MENTION) for b in blocks) and _gate(ctx, "owner-input"):
            return "the approval without a menu has ended (waits for the owner)"
        block = next((b for b in blocks if b and b[0] not in ("harness", "database")), None)
        # Example Org: still his menu (mc-autoclear R20), but no trading hold. Real money and an unknown gate stay a hard hold.
        hard = any(b and b[0] == "unknown" for b in blocks) or re.search(r"(?i)\b(?:real|live)[-\s]money\b", "\n".join((title, note, ctx.get("taskText") or "")))
        if block and example_org and _gate(ctx, "risk-declared" if hard else "owner-input"):
            return "the approval without a menu has ended (waits for the owner)"
        if block and _gate(ctx, "arming"):
            if isinstance(ctx.get("explain"), dict):
                ctx["explain"]["hit"] = f"approved without a menu, but the card names «{block[1][:60]}»"
            return "trading orders/arming"
    if declared in RISK_SKIP and not (gate_approved and declared in getattr(deps, "mc_gates", mc_gates).APPROVED_RISKS) \
            and _gate(ctx, "risk-declared"):
        return RISK_SKIP[declared]
    # Owner 2026-11-16 (https://discord.com/channels/1450000000033554432/1450000000889192448/1450000000897581056):
    # non-engine RemoteVPS service deploys (risk service-deploy, released) may auto-start, but never a restart or deploy
    # in market hours: start such a job only when mc_gates.service_start_ok says so (after the close, early morning
    # after a trading day, any time on a weekend or NYSE holiday; card flow-unblock-engine).
    # Card bwrap-elevated-profile-release-store: a sandboxed job can write the card fields (items.json), so the release
    # also needs the host-only record (mc_release_store, written by host `mc field`); fields alone start nothing.
    svc_rec = getattr(deps, "mc_release_store", mc_release_store).card_profile_released(c, "service-deploy")  # the autostart FIELD + the record
    if declared == "service-deploy" and not svc_rec and not hs_done and _gate(ctx, "svc-release"):
        if hs_why and isinstance(ctx.get("explain"), dict):
            ctx["explain"]["hit"] = hs_why
        return "service deploy waits for the owner's release (autostart)" if not auto_ok else \
            "service deploy waits: autostart has no host release record (Chief: mc field <id> autostart 1 on the host)"
    # Owner 2026-11-26 (card fm-isolate-rig-ingest-profile, https://discord.com/channels/1450000000033554432/1450000001132462080/1450000001136656384):
    # a rig OpenBB ingest install (risk ingest-install) runs in the ingest-install sandbox (openbb.env, openbb-key,
    # ssh remotevps). Like a service deploy it needs a release (autostart: the owner, or an agent decision with a 🤖 line
    # under that owner answer), so a risk word alone grants no RemoteVPS access. Security review: only the card's own
    # `risk` and `autostart` FIELDS count (a tag or a task line does not; mc_isolate.profile_for_card reads the same
    # fields). No market-hours window: it changes only rig units. It is no RemoteVPS deploy: a `Deploy:` line or a
    # sentence that deploys/restarts on RemoteVPS skips it below.
    field_risk = str(c.get("risk") or "").strip().lower()
    line_risk = _call(deps, "declared_risk", declared_risk, {}, ctx.get("taskText") or "")
    if field_risk != line_risk and {field_risk, line_risk} <= set(getattr(deps, "mc_gates", mc_gates).ELEVATED) and _gate(ctx, "risk-conflict"):
        return f"risk conflict: card risk {field_risk}, task Risk: {line_risk} (the owner decides)"
    ingest_ok = field_risk == "ingest-install" and getattr(deps, "mc_release_store", mc_release_store).card_profile_released(c, "ingest-install")
    if declared == "ingest-install" and not ingest_ok and _gate(ctx, "ingest-release"):
        return "ingest install waits for a release (autostart)" if field_risk == "ingest-install" else \
            "ingest install waits: set the card fields risk ingest-install and autostart 1"
    waived = ctx.get("waive") or ()
    service = declared == "service-deploy" and svc_rec
    ingest = declared == "ingest-install" and ingest_ok
    service_peeled = declared == "service-deploy" and (svc_rec or hs_done or "svc-release" in waived)
    ingest_peeled = declared == "ingest-install" and (ingest_ok or "ingest-release" in waived)
    svc_now = ctx.get("nowDt")
    if svc_now is None and ctx.get("now"):
        svc_now = ctx["now"] / 1000
    # Card autogrind-deploy-done-probe-left: the deploy is live and only a check in the open market is left. The deploy window
    # is the wrong time for it: a start at night can never do the check.
    checks_only = service_peeled and _call(deps, "after_deploy_check", after_deploy_check, c, ctx)
    if checks_only and not check_window_open(svc_now) and _gate(ctx, "svc-window"):
        return AFTER_DEPLOY_HOLD
    if service_peeled and not checks_only and (svc_rec or not hs_done) and not deps.service_start_ok(svc_now) and _gate(ctx, "svc-window"):
        return "service deploy starts only after the close until 04:00 ET or on days the market is closed (owner 11-16: no deploy in market hours)"
    trusted = (declared in ("code", "research") or service or ingest) and auto_ok
    raw = text + " " + clean_note + "\n" + clean_task
    # Card owner-gate-false-positives-1127: the card ID is a slug ("portfolio-member-orders-403",
    # "vertex-restart-when-idle-flake"), not an instruction, so the action rules read the title, note and task only.
    # Card autogrind-deploy-done-probe-left: exact text of this one card that only names an order, a flag or a code folder.
    act_note, act_task = named_note_cut(clean_note, cid), named_text_cut(clean_task, cid)
    # Card sandbox-relay-hold-release: what the job does in the signed-in Chrome can stand only in its declared need. No owner
    # menu shows that need any more, so the risk rules below read it too.
    need = "\n" + "\n".join(mc_boat.declared_rig_needs(c)) if getattr(deps, "mc_gates", mc_gates).card_needs_desktop(c) else ""
    raw, act_note, secrets_note = raw + need, act_note + need, secrets_note + _SITE_SIGN_IN.sub(" ¦ ", need)
    seen = title + "\n" + act_note + "\n" + act_task
    risk = cut_links(title + "\n" + RELEASE_NOTE.sub(" ¦ ", _call(deps, "cut_referrals", cut_referrals, act_note)) + "\n" + quoted_cut(that_choice_cut(act_task)))
    # Owner 2026-11-15 (https://discord.com/channels/1450000000033554432/1450000000054525952/1450000000876609536):
    # trading code/research cards with `autostart` may start; orders, arming, engine deploys, secrets and
    # destructive work still skip below. Such cards get the strict Vertex order, arming and deploy checks.
    # Card autogrind-starve-1116 (review round 5): a trusted card (released + risk code/research) skips ONLY the
    # VERTEX_ORDERS noun rule ("user orders" text in UI code); every order/arm verb and deploy rule still runs.
    cut = risk_text(risk, seen)
    # The same text for the secrets rule, without our own worker's login errors (card autogrind-false-holds).
    secrets_text = cut_links(title + "\n" + RELEASE_NOTE.sub(" ¦ ", _call(deps, "cut_referrals", cut_referrals, secrets_note)) + "\n" + quoted_cut(secrets_task))
    # Card autogrind-vertex-only-block-live-arm: ARM_REF reads uncut title+note+task (catching quoted/tabled scripts & endpoints)
    # without matching harmless card ID slugs (e.g. id="vertex-arm-live-badge") when a title is present.
    raw_no_id = (title if title.strip() else cid) + "\n" + clean_note + need + "\n" + clean_task
    if ((("arm" in risk.lower()) and _hit_arm_ref(ctx, strip_limits_and_rails(risk)))
            or (("arm" in raw_no_id.lower()) and _hit_arm_ref(ctx, strip_limits_and_rails(raw_no_id)))) and _gate(ctx, "arming"):
        return "trading orders/arming"
    dep = _call(deps, "deploy_line", deploy_line, ctx.get("taskText") or "")
    if dep and ENGINE_ONLY.search(_flat(dep)) and _gate(ctx, "engine-deploy"):
        if isinstance(ctx.get("explain"), dict):
            ctx["explain"]["hit"] = f"Deploy: «{dep[:120]}»"
        return "trading engine deploy"
    if structured or service_peeled or ingest_peeled:
        # Card start-it-button-gate-parity: when the owner explicitly classified the card's own `risk` field as safe
        # (code/research) with riskBy=owner, skip prose-regex heuristics (arming, engine_sentence,
        # destructive prose) while keeping explicit structural rails (ARM_REF, Deploy: header, SECRET_TAGS,
        # and explicit gate cards via mc_gates.is_gate; card fm-gate-prefix-id-collision removed bare gate-* ID prefix).
        owner_safe = structured and field_risk in getattr(deps, "mc_gates", mc_gates).SAFE and str(c.get("riskBy") or "").strip().lower() == "owner"
        # Declared card: the action rules read affirmative text only (no card id, links, negated sentences or limit
        # sections); the topic-only rules (bare deploy/secret/order nouns, elapsed-time phrases, kb stack) do not run.
        aff = affirmative(strip_limits_and_rails_lines(limit_line_cut(cut_links(str(c.get("t") or "") + "\n" + RELEASE_NOTE.sub(" ¦ ", _call(deps, "cut_referrals", cut_referrals, act_note)) + "\n"
                                    + quoted_cut(that_choice_cut(act_task))), seen)))
        acut = risk_text(aff)
        if not owner_safe:
            if vertex_stack:
                if _hit_vertex_arm_or_order(ctx, acut) and _gate(ctx, "arming"):
                    return "trading orders/arming"
            elif trading:
                if (_hit(ctx, ARM_ANY, acut) or _hit(ctx, TRADING_ACTION, _flat(acut))) and _gate(ctx, "arming"):
                    return "trading orders/arming"
            elif ((NON_VERTEX_TRADING_CTX.search(_flat(aff)) and _hit(ctx, _TRADING_ORDERS_NON_VERTEX, _flat(acut)))
                  or _hit(ctx, _ARM_RAW_NON_VERTEX, acut)) and _gate(ctx, "arming"):
                return "trading orders/arming"
        # Engine deploy: an engine word (exec-node, Nautilus, IB gateway, ...) and a deploy/restart word in the SAME
        # affirmative sentence. "RemoteVPS" alone is no engine (it hosts the non-engine services), so a code card about
        # the RemoteVPS deploy window or a read-only vertex-history check is no engine deploy.
        # A code/research card must not deploy to RemoteVPS at all (that is risk service-deploy: owner release + window).
        # With a `Deploy:` line the line decides ("Deploy: none" = the job deploys nothing); without one, a sentence
        # that names RemoteVPS (or an engine) with a deploy/restart word skips the card.
        eng = None
        if dep and (structured or ingest_peeled) and QVPS.search(dep) and not NO_DEPLOY.match(dep):
            eng = QVPS.search(dep).group(0)
            if isinstance(ctx.get("explain"), dict):
                ctx["explain"]["hit"] = f"Deploy: «{dep[:120]}» (a RemoteVPS deploy needs risk service-deploy)"
        # The body is always read for an engine deploy (review B1: a `Deploy: none` line must not hide "restart the
        # exec-node"); a code/research card with a Deploy: line that names no RemoteVPS target may name RemoteVPS in prose.
        if not owner_safe:
            eng = eng or _call(deps, "engine_sentence", engine_sentence, ctx, acut, qvps=structured or ingest_peeled)  # review r2 N2: a Deploy: line does not hide the body
        if eng and _gate(ctx, "qvps-in-code" if QVPS.fullmatch(eng) and not ENGINE_ONLY.search(eng) and not _call(deps, "engine_sentence", engine_sentence, {}, acut) else "engine-deploy"):
            if isinstance(ctx.get("explain"), dict):
                ctx["explain"]["hit"] += f" + «{eng}»"
            if QVPS.fullmatch(eng) and not ENGINE_ONLY.search(eng) and not _call(deps, "engine_sentence", engine_sentence, {}, acut):
                # The job deploys a RemoteVPS service: that is risk service-deploy (owner release + window), not code.
                # Post-review m2: no hint when the card also names the engine with a deploy word (the hint cannot free it).
                return ("trading engine deploy (RemoteVPS deploy in an ingest-install card: set risk service-deploy)" if ingest_peeled
                        else "trading engine deploy (RemoteVPS deploy in a code/research card: set risk service-deploy)")
            return "trading engine deploy"
        # Fail-closed (review B2): peeled unreleased service-deploy/ingest-install never waives prose secrets_hit.
        unreleased_peel = not (structured or service or ingest)
        if (any(SECRET_TAGS.match(t) for t in tg) or (unreleased_peel and _call(deps, "secrets_hit", secrets_hit, ctx, RECEIPT_NOTE.sub(" ¦ ", secrets_text)))) and "secrets" not in armed_approved and _gate(ctx, "secrets"):
            return "needs secrets/sign-in not on the rig"
        if getattr(deps, "mc_gates", mc_gates).is_gate(c) and _gate(ctx, "gate-card"):
            return "gate card (the owner's own gate)"
        if not owner_safe and _hit(ctx, DESTRUCTIVE, DESTRUCTIVE_RAIL_RE.sub(" ¦ ", aff)) and "destructive" not in armed_approved and _gate(ctx, "destructive"):
            return "destructive/irreversible work (archive, delete, reset, force-push, wipe, prod migration)"
        return reach() if ro else (_call(deps, "after_risk", after_risk, c, ctx, cid, note, stack, conf) or reach())
    if vertex_stack:
        if _hit_vertex_arm_or_order(ctx, cut) and _gate(ctx, "arming"):
            return "trading orders/arming"
    elif trading:
        if (_hit(ctx, ARM_ANY, cut) or _hit(ctx, TRADING_ACTION, _flat(cut))
                or (_hit(ctx, TRADING_ORDERS, _flat(cut)) if trusted else _hit(ctx, VERTEX_ORDERS, _flat(cut)))) and _gate(ctx, "arming"):
            return "trading orders/arming"
    elif ((NON_VERTEX_TRADING_CTX.search(_flat(risk)) and _hit(ctx, _TRADING_ORDERS_NON_VERTEX, _flat(cut)))
          or _hit(ctx, _ARM_RAW_NON_VERTEX, cut)) and _gate(ctx, "arming"):
        return "trading orders/arming"
    if trading and not service and _hit(ctx, VERTEX_DEPLOY, _flat(cut)) and _gate(ctx, "engine-deploy"):
        return "trading engine deploy"  # a trading-stack card: any deploy word skips (eb880b4, kept)
    eng = _call(deps, "engine_deploy", engine_deploy, ctx, risk, "vertex" if (vertex_stack or trading) else stack, seen)  # (service deploys returned above)
    if eng and _gate(ctx, "engine-deploy"):
        if isinstance(ctx.get("explain"), dict):
            ctx["explain"]["hit"] += f" + «{eng}»"
        return "trading engine deploy"
    # Owner 2026-11-26 (https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001182793728): a
    # worker's own blocked receipt in the note ("no anthropic credentials exist here" on Boat) reports where the last
    # run failed; it is no request for a secret, so the secrets rule skips that receipt text.
    if (any(SECRET_TAGS.match(t) for t in tg) or _call(deps, "secrets_hit", secrets_hit, ctx, RECEIPT_NOTE.sub(" ¦ ", secrets_text))) and "secrets" not in armed_approved and _gate(ctx, "secrets"):
        return "needs secrets/sign-in not on the rig"
    if getattr(deps, "mc_gates", mc_gates).is_gate(c) and _gate(ctx, "gate-card"):
        return "gate card (the owner's own gate)"
    if _hit(ctx, DESTRUCTIVE, DESTRUCTIVE_RAIL_RE.sub(" ¦ ", risk)) and "destructive" not in armed_approved and _gate(ctx, "destructive"):
        return "destructive/irreversible work (archive, delete, reset, force-push, wipe, prod migration)"
    return reach() if ro else (_call(deps, "after_risk", after_risk, c, ctx, cid, note, stack, conf) or reach())

def sandbox_reach(c, ctx, clean_note, clean_task, ingest_released=False, *, deps):
    """Card autogrind-host-rig-taskwriter: why no job sandbox can do card `c`, else None (skip_reason, last rule).
    Boat has no ssh; mc-isolate strips the Mac hosts from every profile, keeps lessons read-only and writes only
    HOME_RW_RELS. lessons-calendar-checklist-job ("append the lessons ... to dev-practice.md on both hosts") failed
    4 times for this. The rules live in mc_gates, so the Start press refuses the same cards (mc_start_policy)."""
    seen = {"t": c.get("t"), "n": clean_note, "rigNeed": c.get("rigNeed")}
    if _hit(ctx, getattr(deps, "mc_gates", mc_gates).MAC_NEED_RE, getattr(deps, "mc_gates", mc_gates).mac_need_text(seen)) and _gate(ctx, "isolate-off"):
        c_risk = str(c.get("risk") or "").strip().lower()
        if c_risk in ("ingest-install", "service-deploy"):  # never point an elevated-profile card at --isolate off
            return f"needs ssh to the Mac (no job sandbox reaches it, also not the {c_risk} profile; Chief decides)"
        return "needs ssh to the Mac (no job sandbox reaches it; Chief: mc-spawn --isolate off)"
    # Card autogrind-desktop-job-sandbox: the sandbox hides the desktop session and the Chrome sockets. It reaches the tabs of
    # the signed-in Chrome through the browser relay, so such a need holds no card (card sandbox-relay-hold-release).
    gates = getattr(deps, "mc_gates", mc_gates)
    words = gates.card_needs_beyond_relay(c, clean_task)
    if words and _gate(ctx, "isolate-off"):
        if isinstance(ctx.get("explain"), dict):
            ctx["explain"]["hit"] = f"declared need: {words}"  # no «»: the menu would show the Host: line as the step
        c_risk = str(c.get("risk") or "").strip().lower()
        if c_risk in ("ingest-install", "service-deploy"):
            return f"{gates.BEYOND_RELAY_HOLD} (no job sandbox reaches it, also not the {c_risk} profile; Chief decides)"
        return f"{gates.BEYOND_RELAY_HOLD} (no job sandbox reaches it; Chief: mc-spawn --isolate off)"
    # A released ingest-install card installs through the host broker; the Mac stays out of reach for it too.
    why = None if ingest_released else getattr(deps, "mc_gates", mc_gates).card_sandbox_write_ro(seen, clean_task)
    if why and _gate(ctx, "host-ro-path"):
        if isinstance(ctx.get("explain"), dict):
            ctx["explain"]["hit"] = why
        return why
    return None

def queue_gate(c, task_text, stack, by_id, conf=None, now_ms=None, *, deps):
    """Card fm-spawnq-risk-gate (Chief 2026-11-20): the owner and risk gate reason that holds a QUEUED card, or None.
    mc-spawn --drain-queue (mc-tick spawnq) calls it before it starts a queued entry, so a card that autogrind would
    never start (credentials, deletion, orders/arming, engine deploys, owner-manual, open owner question ...)
    cannot start from the queue either. Scheduling gates (time waits, blockers, retry budget) are not applied."""
    now_ms = now_ms if now_ms is not None else time.time() * 1000
    ctx = {"byId": by_id, "holds": deps.holds(), "cfg": conf if conf is not None else deps.cfg(), "now": now_ms,
           "today": datetime.date.today(), "riskOnly": True, "stack": stack, "taskText": task_text or ""}
    return _call(deps, "skip_reason", skip_reason, c, ctx)

def after_risk(c, ctx, cid, note, stack, conf, *, deps):
    """The gates after the risk rules: date in the card, dev freeze, retry budget, recent start, task file."""
    gate = _call(deps, "date_gate", date_gate, str(c.get("t") or "") + " " + note, ctx.get("today") or datetime.date.today(), now=ctx.get("now"))
    if gate and _gate(ctx, "date-text"):
        return f"waits until {gate.isoformat()} (date in the card)"
    if ctx.get("freeze") and stack not in deps.SP.FREEZE_ALLOWED and _gate(ctx, "freeze"):
        return f"dev freeze ({ctx['freeze']})"
    tries = (ctx.get("tries") or {}).get(cid, 0)
    if tries >= int(conf.get("maxTries") or 2) and _gate(ctx, "tries"):
        return f"auto-started {tries} times already (needs a person)"
    last = (ctx.get("recent") or {}).get(cid)
    # Card fm-stuck-states-forensic (c): progress after the last start (a done/blocked receipt, an owner answer) ends
    # the retry wait: a job that reported "blocked until 16:00" is resumed at 16:00, not 24 h after its start.
    if last and (ctx.get("progress") or {}).get(cid, 0) > last[0]:
        last = None
    rec = (ctx.get("receipts") or {}).get(cid)
    rec_ts = deps.receipt_ts_ms(rec) if (deps.is_transient_blocked(rec) and not deps.time_gate_blocked_candidate(c, ctx.get("receipts"))) else 0
    has_ms = deps._valid_ts_ms(rec) > 0
    rec_after_last = (not last) or (rec_ts >= last[0]) or (not has_ms and rec_ts + 1000 >= last[0])
    if rec_ts > 0 and rec_ts > (ctx.get("progress") or {}).get(cid, 0) and rec_after_last:
        # Card autogrind-auto-resume-blocked: bounded cooldown for transient/Boat blocked receipts instead of 24 h hold.
        bmin = 15.0 if conf.get("blockedRetryMin") is None else float(conf.get("blockedRetryMin"))
        wait_min = min(bmin * 2 ** min(max(1, tries) - 1, 10),
                       float(conf.get("retryHours") or 24) * 60)
        if ctx["now"] - rec_ts < wait_min * 60_000 and _gate(ctx, "cooldown"):
            age_min = max(0, int((ctx["now"] - rec_ts) // 60_000))
            return f"blocked receipt {age_min} min ago (cooldown {int(wait_min)} min)"
    elif last and last[1] == "refused":
        # card autogrind-launch-refusal-unseen: mc-spawn refused and created nothing; a short wait, not retryHours. The
        # wait doubles with each refusal in a row (30, 60, 120 ... min), at most retryHours: a claim held for hours
        # (rc 8) or a live job (rc 7) is not retried every 30 min all day.
        age = ctx["now"] - last[0]
        streak = max(1, int(last[3]) if len(last) > 3 else 1)
        wait_min = min(float(conf.get("refusedRetryMin", 30)) * 2 ** min(streak - 1, 10),
                       float(conf.get("retryHours") or 24) * 60)
        if age < wait_min * 60_000 and _gate(ctx, "refused"):
            why = str(last[2] if len(last) > 2 else "")[:80]
            return f"mc-spawn refused it {int(age // 60_000)} min ago ({why})"
    elif last and ctx["now"] - last[0] < float(conf.get("retryHours") or 24) * 3600_000 and _gate(ctx, "recent"):
        return f"auto-started {round((ctx['now'] - last[0]) / 3600_000, 1)} h ago ({last[1]})"
    tp = deps.task_path(c)
    if tp:
        gaps = deps.flow_lint(getattr(deps, "open", open)(tp, encoding="utf-8", errors="replace").read(200_000))
        if gaps and _gate(ctx, "task-lint"):
            return f"task file has no {' and no '.join(gaps)}"
    elif not deps.clear_enough(c) and _gate(ctx, "unclear"):
        return "no task file and the title/note are not clear enough"
    return None

ENGINE_VERB = re.compile(VERTEX_DEPLOY.pattern + "|" + ENGINE_ACTION.pattern, re.I)

QVPS_VERB = re.compile(VERTEX_DEPLOY.pattern + r"|\b(reboot\w*|reload\w*|bounce\w*|power-?cycl\w*|stop/start|compose up|"
                       r"systemctl\s+(--\S+\s+)*(re)?start|systemctl\s+(--\S+\s+)*(stop|enable|disable|reload))\b", re.I)

NO_DEPLOY = re.compile(r"\s*`?(none|no|nothing|n/?a|-)\b", re.I)

_QVPS_DEPLOY_NOUN = re.compile(
    r"\bremote-?vps-deploy\s+(?:skip|reason|rule|window|guard|gate|label|note|message)s?\b", re.I
)

def engine_sentence(ctx, text, qvps=False, *, deps):
    """The engine (or, with qvps, RemoteVPS) word of the first sentence (one line of affirmative()) that names that
    target AND a deploy or restart action, else None (card fm-stuck-states-forensic (a))."""
    for part in (text or "").splitlines():
        flat = _flat(part)
        only = ENGINE_ONLY.search(flat)
        verb = ENGINE_VERB
        if not only and qvps:  # RemoteVPS (not in paths) with a deploy/restart verb; a read-only `systemctl status` is no deploy
            qflat = _QVPS_DEPLOY_NOUN.sub("RemoteVPS ¦ ", flat)
            only = QVPS.search(" ".join(w for w in qflat.split() if "/" not in w))
            verb = QVPS_VERB
            if only and verb.search(qflat):
                if isinstance(ctx.get("explain"), dict):
                    ctx["explain"]["hit"] = part.strip()[:200]
                return only.group(0)
            continue
        if only and verb.search(flat):
            if isinstance(ctx.get("explain"), dict):
                ctx["explain"]["hit"] = part.strip()[:200]
            return only.group(0)
    return None

_SKIP_STACK_NON_REPO = frozenset({"none", "n/a", "na", "-", "tbd", "null", "unknown"})


def _has_valid_fun_task_header(c, ctx, *, deps):
    """True when a planned `fun` card has an on-disk task file declaring both Flow and a real Repo in its header."""
    if c.get("s") != "planned":
        return False
    tp_fn = getattr(deps, "task_path", None)
    if not callable(tp_fn) or not tp_fn(c):
        return False
    hdr = "\n".join((ctx.get("taskText") or "").splitlines()[:25])
    if not mc_flow.task_flow(hdr):
        return False
    repos = [tok for tok, _inferred in mc_flow._task_repos(hdr)
             if tok and tok.strip().lower() not in _SKIP_STACK_NON_REPO]
    return bool(repos)


def _is_agent_skip_stack_work(c, stack, declared, auto_ok, text, clean_note, tg, ctx, *, deps):
    """Card autogrind-unblocked-card-stall: distinguish explicit agent coding tasks from owner errands in skipStacks.

    Fail closed on explicit owner/manual signals (preserving skip-stack even when gates_of() waives owner-manual).
    Does NOT shadow downstream risk/secrets/trading/kb gates: those fire with their own real rule IDs.
    """
    cid = c.get("id") or ""
    if c.get("owner") in (True, "true", "1", 1):
        return False
    if any(MANUAL_TAGS.match(t) for t in tg) or MANUAL_TEXT.search(text + " " + named_note_cut(clean_note, cid)) or re.match(r"owner-", cid):
        return False
    if auto_ok or declared == "code":
        return True
    if stack == "fun" and _has_valid_fun_task_header(c, ctx, deps=deps):
        return True
    return False


def declared_risk(c, task_text="", *, deps):
    """The card's declared risk word: the `risk` field, else the task file's `Risk:` line; "" when none is known
    (unknown counts as none). Card fm-stuck-states-forensic (a)."""
    r = str(c.get("risk") or "").strip().lower()
    r = r if r in getattr(deps, "mc_gates", mc_gates).RISKS and r != "unknown" else ""
    m = TASK_RISK.search("\n".join((task_text or "").splitlines()[:20]))  # like mc-spawn: the header only
    t = m.group(1).lower() if m and m.group(1).lower() in getattr(deps, "mc_gates", mc_gates).RISKS and m.group(1).lower() != "unknown" else ""
    # Review B1: when the field and the task line disagree, the more dangerous value wins (dangerous > service-deploy
    # > kb-build > code/research). EGM review (catalyst 5): the task line may only RAISE the risk; a safe value
    # (code/research) counts only from the card field, which records who set it (riskBy).
    rank = getattr(deps, "mc_gates", mc_gates).risk_rank  # dangerous 3 > elevated (service-deploy, ingest-install) 2 > kb-build 1 > code/research 0
    t = t if rank(t) > 0 else ""
    return max((r, t), key=rank) if r and t else (r or t)

def deploy_line(task_text, *, deps):
    """The task file's `Deploy:` target (first line), or "" (card fm-stuck-states-forensic (a))."""
    m = TASK_DEPLOY.search(task_text or "")
    return m.group(1).strip() if m else ""

def pick(cards, ctx, free, *, deps):
    """(starts, skipped): starts = [(card, stack)] in order, at most ctx['budget']; skipped = [(card id, reason)].
    `free` = {stack: free slots}; a stack with no free slot just waits (not listed as skipped)."""
    free = dict(free)
    starts, skipped = [], []
    receipts = ctx.get("receipts") or {}
    for c in sorted((c for c in cards if deps.is_candidate(c, receipts, ctx.get("byId"), now=ctx.get("now"))), key=deps.order_key):
        stack = ctx["stackOf"](c)
        tp = deps.task_path(c)
        task_text = getattr(deps, "open", open)(tp, encoding="utf-8", errors="replace").read(200_000) if tp else ""
        ex = {}
        # Card flow-unblock-engine (review DS7 B1): a waived rule must never reach a real start decision; fail closed.
        assert not ctx.get("waive"), "waive set in a start decision"
        why = _call(deps, "skip_reason", skip_reason, c, {**ctx, "stack": stack, "taskText": task_text, "explain": ex})
        if why:
            skipped.append((c.get("id"), why))
            ctx.setdefault("explained", {})[c.get("id")] = ex.get("hit") or ""
            continue
        if len(starts) >= ctx["budget"] or free.get(stack, 0) <= 0:
            # Card flow-unblock-engine: the wait is recorded for gates.json (was not listed anywhere).
            ctx.setdefault("waits", {})[c.get("id")] = (
                ("budget", f"run budget used ({ctx['budget']} start(s) per run)") if len(starts) >= ctx["budget"]
                else ("slot", f"no free job slot in the {stack} stack"))
            continue
        # Owner rule (AGENTS.md autogrind): the job runs in a worktree of the repo the card names; no repo (or two
        # repos tie) = skipped only when a repo is required (KB, Example Org, Vertex, or an explicit broken Repo: line).
        if ctx.get("repo"):
            repo, how = deps.resolve_run_cwd(c, task_text, stack, repo_fn=lambda c_, t_, s_: ctx["repo"](c_, s_, t_))
            if not repo:
                skipped.append((c.get("id"), f"no repo ({how}; add a `Repo: ~/Github/<repo>` line to the task)"))
                continue
        # Card parked-card-trace-autostart (review): a card for another machine (host mac, remotevps ...) must not start a
        # local job on the rig; only rig hosts (or none/boat/any) are auto-started.
        host = str(c.get("host") or "").strip().lower()
        if host and host not in ("rig", "omarchy-rig", "boat", "any"):
            skipped.append((c.get("id"), f"host {host}: runs on another machine, not auto-started"))
            continue
        lanes = (ctx.get("lanes") or {}).get(stack)
        # Card boat-only-guard-and-watchdog (owner 2026-11-28, "Boat servers ONLY"): a boat-only card (boatOnly 1) starts
        # only on Boat. No Boat route now (kill switch, repo env map, a local-only card field) or no free Boat lane slot
        # = it waits; it never takes the rig Claude lane or a rig Neon slot.
        boat_only = getattr(deps, "mc_boat", mc_boat).card_boat_only(c)
        # Card autogrind-host-rig-taskwriter: a card with no task file yet is routed by the header run() will write
        # (a `Host: rig (rig files …)` line keeps it off the Boat lanes, as mc-spawn will).
        # The header lacks the note, so the rig signs of the note are added: the written task will contain them.
        route_text = task_text or deps.task_preview(c) + getattr(deps, "mc_boat", mc_boat).note_rig_signs(c.get("n"))
        boat = bool((lanes is not None or boat_only) and ctx.get("boatOk") and ctx["boatOk"](c, stack, route_text))
        rig_need = getattr(deps, "mc_boat", mc_boat).rig_gitlab_need(
            card=c, task_text=route_text, cwd=repo if ctx.get("repo") else None) if boat_only and not boat else None
        if boat_only and not boat and not rig_need and getattr(deps, "mc_boat", mc_boat).hidden_desktop_need(c, route_text):
            rig_need = "signed-in Chrome or desktop"
        if rig_need:  # card autogrind-ciconfig-route: no Boat slot can ever run it, so the reason names the conflict
            ctx.setdefault("waits", {})[c.get("id")] = (
                "external", f"boat-only card needs the rig ({rig_need}); remove boatOnly or change its repo")
            continue
        if boat_only and not boat:
            ctx.setdefault("waits", {})[c.get("id")] = (
                "external", "boat-only card: no Boat route now (kill switch, repo env map or a local-only card field); "
                            "it waits for Boat and never runs on the rig")
            continue
        disk_st = ctx.get("disk")
        disk_active = isinstance(disk_st, dict) and not disk_st.get("guardDisabled")
        disk_bypass = getattr(deps, "mc_disk", mc_disk).allow_low_disk(c, route_text) if disk_active else False
        if disk_active and disk_st.get("level") == "hard_floor" and not disk_bypass:
            ctx.setdefault("waits", {})[c.get("id")] = (
                "external", f"rig root disk at hard_floor ({disk_st.get('reason')}); all non-cleanup starts wait")
            continue
        disk_crit = bool(disk_active and disk_st.get("level") == "critical" and not disk_bypass)
        if lanes is not None:  # card autogrind-dual-model-throughput: pick the lane by load
            # A Neon-capable card takes a free Neon slot first, then Boat Claude. A Claude-only card (not neon_eligible,
            # e.g. lane=claude, research/review/evals) never uses Boat Neon (0 anthropic rows in agent.db): it takes Boat
            # Claude first, then falls back to rig Claude, else waits (card autogrind-claude-lane-pin-for-anthropic-evals).
            # When both Boat lanes have 0 free slots (full, zero cap, or closed), any card—including a Boat-routable
            # card—falls back to an idle rig Claude slot; run() forces boat_mode="off" with a Boat fallback rig_need so
            # it runs locally on the rig instead of starting a sandbox without a lane model (card autogrind-boat-claude-fallback-guard).
            # A boat-only card never takes that rig Claude fallback: it waits for a Boat lane slot.
            # On critical rig disk headroom, non-cleanup cards cannot take the local rig Claude lane (Boat/Mac stay eligible).
            can_rig = (not boat_only) and (not disk_crit)
            if lanes.get("neon", 0) > 0 and deps.neon_eligible(c, route_text) and (boat or not disk_crit):
                lane = "neon"
            elif boat and lanes.get("boatclaude", 0) > 0:
                lane = "boatclaude"
            elif lanes.get("claude", 0) > 0 and can_rig and (ctx.get("rigThreshRem") is None or ctx["rigThreshRem"] > 0):
                lane = "claude"
            elif lanes.get("mac", 0) > 0 and not boat_only and ctx.get("macOk") and ctx["macOk"](c, stack, route_text):
                lane = "mac"
            elif lanes.get("claude", 0) > 0 and can_rig:
                lane = "claude"
            else:
                if disk_crit and not boat_only and (lanes.get("claude", 0) > 0 or (not boat and lanes.get("neon", 0) > 0)):
                    ctx.setdefault("waits", {})[c.get("id")] = (
                        "external", f"rig root disk critical ({disk_st.get('reason')}); local rig starts paused (Boat/Mac/cleanup still eligible)")
                else:
                    ctx.setdefault("waits", {})[c.get("id")] = (
                        "lane", ("boat-only card: no free Boat lane slot" if boat_only else "no free slot in a lane this card may use")
                        + f" ({stack}: {json.dumps(lanes, sort_keys=True)})")
                continue  # no slot in a lane this card may use: it waits
            if lane == "mac":
                # Global omarchy-mac concurrency cap applies across all stacks.
                for s_name, s_lanes in (ctx.get("lanes") or {}).items():
                    if isinstance(s_lanes, dict) and s_lanes.get("mac", 0) > 0:
                        s_lanes["mac"] -= 1
                        if s_name != stack:
                            free[s_name] = max(0, free.get(s_name, 0) - 1)
            else:
                lanes[lane] -= 1
                if lane == "claude" and ctx.get("rigThreshRem") is not None:
                    ctx["rigThreshRem"] = max(0, ctx["rigThreshRem"] - 1)
            ctx.setdefault("laneOf", {})[c.get("id")] = lane
        elif disk_crit and not boat:
            ctx.setdefault("waits", {})[c.get("id")] = (
                "external", f"rig root disk critical ({disk_st.get('reason')}); local rig starts paused")
            continue
        starts.append((c, stack))
        free[stack] = max(0, free.get(stack, 0) - 1)
    return starts, skipped

_PURE_EXPORTS = ('AFTER_DEPLOY_HOLD', 'note_adds_nothing', 'check_window_open', 'next_check_window', 'PEEL_MAX', '_gate', 'NEIGHBOR', 'STRATEGY', 'HISTORY_ROUTE', 'WEB_ROUTE', 'NEGATION', '_ROUTE_STOP', 'DEPLOY_BACKREF', '_BARE_START', 'DEPLOY_BARE', '_FENCE', '_ITEM', '_ABBR', '_SENT_END', 'ENGINE_REF', '_WIN_AFTER_RE', '_STRAT_STOP_RE', '_PLACE', 'REFERRAL', 'RECEIPT_NOTE', 'SECRET_TAGS', 'SECRET_GUARD', 'SECRET_NEED', 'SECRET_VIA', 'SECRET_GUARD_SPAN', 'LOGIN_TEST_STEP', 'KB', 'MONTHS', 'DATE_GATE', '_HERDR_ID_RE', '_JOB_RECENT_S', 'ENGINE_VERB', 'QVPS_VERB', 'NO_DEPLOY', '_QVPS_DEPLOY_NOUN')
_STATEFUL_EXPORTS = ('_gate_eta', 'gates_of', 'card_gates', 'write_gates', '_prose_units', '_units', '_route_window', '_route_attached', '_weak_excused', '_unit_engine', 'cut_referrals', 'engine_deploy', 'secrets_hit', '_tz_for_token', 'date_gate', 'owner_gate_words', '_read_running_snapshot', '_iso_epoch_s', 'classify_card_jobs', 'after_deploy_check', 'skip_reason', 'sandbox_reach', 'queue_gate', 'after_risk', 'engine_sentence', 'declared_risk', 'deploy_line', 'pick')
