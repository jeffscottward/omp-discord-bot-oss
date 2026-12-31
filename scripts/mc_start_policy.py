"""Holds the owner's ▶️ Start press never waives (card start-now-unreleased-ingest-profile, 2026-11-27).

scripts/mc-autogrind start_now (the Start endpoint) refuses them; scripts/mc-unblock (trace pages) shows the refusal
instead of the Start button and leaves the card out of the "Ready for you to start" list. One module, so the endpoint
and the page decide the same.

Why: the press is no release. The card-start endpoint is forgeable from sandboxed jobs (card
card-start-loopback-header-forge). An unreleased ingest-install card gets only the autogrind sandbox
(mc_isolate.profile_for_card), so its job cannot run its install; an unreleased service-deploy card would get RemoteVPS
access without the owner's release. The deploy window is the owner's no-deploy-in-market-hours rule (2026-11-16,
https://discord.com/channels/1450000000033554432/1450000000889192448/1450000000897581056).

Release (same rule as mc-autogrind skip_reason and mc_isolate.profile_for_card): the card field `autostart`
(1/true/yes/on) plus the host-only release record (mc_release_store; card bwrap-elevated-profile-release-store).
"""
import json

import mc_gates

# rule id -> refusal class. The rule `window` counts only when the card's `window` field is remotevps-deploy.
START_REFUSE_RULES = {
    "svc-release": "release",
    "ingest-release": "release",
    "svc-window": "window",
    "isolate-off": "isolate-off",
    "host-ro-path": "isolate-off",
}
_ON = ("1", "true", "yes", "on")

# Card trace-start-owner-gate (owner 2026-11-28, https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001203765248):
# hard (`unsafe`) holds the owner may approve himself with "▶️ Start anyway (I approve)". Keyed by the hold reason
# (skip_reason text), so a rule hold and the same declared risk (risk-declared) match alike. Every other hard hold
# (trading orders/arming, risk settings, money movement, trading engine deploys, trading stack, risk conflict,
# gate cards, unknown) never gets that button: it keeps its own approval flow.
APPROVABLE = {"needs secrets/sign-in not on the rig": "secrets",
              "destructive/irreversible work (archive, delete, reset, force-push, wipe, prod migration)": "destructive",
              "owner gate: new paid costs": "paid-cost"}


def hard_gates(gates):
    """The holds a plain Start press refuses: kind unsafe, or an unknown rule."""
    return [g for g in gates or () if g.get("kind") == "unsafe" or g.get("rule") == "unknown"]


NEVER_APPROVE_RISKS = {"orders", "arming", "engine-deploy", "risk-settings", "money"}


def declared_risks(c, task_text=""):
    """Every risk word the card declares: its `risk` field and the task file's `Risk:` header line (first 20 lines).
    Review blocker: a tie in declared_risk() hides the task line, so both are read here."""
    import re
    vals = re.split(r"[|,\s]+", str((c or {}).get("risk") or "").strip().lower())
    m = mc_gates.TASK_RISK_RE.search("\n".join((task_text or "").splitlines()[:20]))
    if m:
        vals.append(m.group(1).lower())
    return {v for v in vals if v}


def never_approve_risks(c, task_text=""):
    """The declared risks of card c that no Start press or pre-approval covers. A trading risk word is none on Example Org
    work (mc_gates.trading_exempt, card gr-no-trading-gates); money stays one."""
    return declared_risks(c, task_text) & NEVER_APPROVE_RISKS - mc_gates.trading_exempt(c or {}, task_text)


def is_armed(c):
    """Card fm-armed-jobs-preapproval: true when the card has a valid armed pre-approval record."""
    val = (c or {}).get("armed")
    if not val:
        return False
    if isinstance(val, dict):
        return bool(val.get("owner") or val.get("at") or val.get("armed"))
    if isinstance(val, str):
        v = val.strip()
        if not v or v in ("-", "0", "false", "no", "off"):
            return False
        if v.startswith("{"):
            try:
                d = json.loads(v)
                return bool(d.get("owner") or d.get("at") or d.get("armed") or d)
            except Exception:
                pass
        return True
    return bool(val)


def armed_info(c):
    """Returns parsed armed dict or None."""
    val = (c or {}).get("armed")
    if not val:
        return None
    if isinstance(val, dict):
        return val
    if isinstance(val, str):
        v = val.strip()
        if not v or v in ("-", "0", "false", "no", "off"):
            return None
        if v.startswith("{"):
            try:
                return json.loads(v)
            except Exception:
                pass
        return {"at": v, "owner": True}
    return {"owner": True}


def time_gate_holds(c, gates=None, now=None):
    """Every time/window hold on the card from gates or field_press_holds."""
    holds = []
    for g in list(gates or ()) + field_press_holds(c, now):
        rid = g.get("rule")
        if rid in ("svc-window", "until", "window"):
            holds.append(g)
    return holds


def armable(gates, c=None, task_text="", now=None):
    """Sorted approval keys (e.g. ['secrets'] or []) if this card can be armed (pre-approved for clock/window).
    None if not armable.
    Armable criteria:
    1. Card is not already armed.
    2. Card has a time hold (from gates or field_press_holds: svc-window, until, window).
    3. Every hard gate is approvable (approvable(gates, c, task_text) is not None).
    4. No unapprovable declared risks (orders, arming, etc.).
    """
    if is_armed(c):
        return None
    if never_approve_risks(c, task_text):
        return None
    th = time_gate_holds(c, gates, now)
    if not th:
        return None
    if mc_gates.card_needs_isolate_off(c) or mc_gates.card_needs_beyond_relay(c, task_text) or any(g.get("rule") in ("isolate-off", "host-ro-path")
                                                 for g in list(gates or ()) + field_press_holds(c, now, task_text=task_text)):
        return None
    risk = str((c or {}).get("risk") or "").strip().lower()
    if not (risk == "ingest-install" and released(c, risk)) and mc_gates.card_sandbox_write_ro(c, task_text):
        return None  # card autogrind-host-rig-taskwriter: an armed start would still be held by the sandbox rule
    hard = hard_gates(gates)
    app = approvable(gates, c, task_text)
    if hard and app is None:
        return None
    return app if app is not None else []


def approvable(gates, c=None, task_text=""):
    """Sorted approval keys (secrets, destructive, paid-cost) when EVERY hard hold of `gates` is one the owner may
    approve himself; [] when there is no hard hold; None when any hard hold is not approvable, or the card's field or
    task file declares a risk that is never approvable (orders, arming, engine deploy, risk settings, money)."""
    if never_approve_risks(c, task_text):
        return None
    keys = set()
    for g in hard_gates(gates):
        k = APPROVABLE.get(str(g.get("reason") or ""))
        if not k or g.get("rule") == "unknown":
            return None
        keys.add(k)
    return sorted(keys)


def card_tags(c):
    """Card tags as mc-autogrind tags() reads them: a list, a JSON list string, or a comma/space separated string."""
    v = (c or {}).get("tags")
    if isinstance(v, str) and v.startswith("["):
        try:
            v = json.loads(v.replace("'", '"'))
        except ValueError:
            pass
    items = v if isinstance(v, list) else str(v or "").replace(" ", ",").split(",")
    return [str(t).strip() for t in items if str(t).strip()]


def released(c, risk):
    """Release = the `autostart` field AND the host-only release record (card bwrap-elevated-profile-release-store:
    a sandboxed job can write the card fields and tags, never the record). The `autostart` tag no longer releases."""
    import mc_release_store

    return mc_release_store.card_profile_released(c, risk)


def field_press_holds(c, now=None, task_text=""):
    """The START_REFUSE_RULES holds read from the card's own fields (risk, autostart, tags, window) as
    [{rule, reason, eta}]. now = epoch seconds or an aware datetime (None = now). The reasons are skip_reason's."""
    c = c or {}
    risk = str(c.get("risk") or "").strip().lower()
    if risk == "ingest-install" and not released(c, risk):
        return [{"rule": "ingest-release", "reason": "ingest install waits for a release (autostart)", "eta": None}]
    if risk == "service-deploy" and not released(c, risk):
        return [{"rule": "svc-release", "reason": "service deploy waits for the owner's release (autostart)", "eta": None}]
    if risk == "service-deploy" and not mc_gates.service_start_ok(now):
        return [{"rule": "svc-window", "eta": _next_open(now),
                 "reason": "service deploy starts only after the close until 04:00 ET or on days the market is closed "
                           "(owner 11-16: no deploy in market hours)"}]
    if str(c.get("window") or "").strip().lower() == "remotevps-deploy" and mc_gates.window_closed(c, _secs(now)):
        return [{"rule": "window", "reason": "waits for the remotevps-deploy window", "eta": _next_open(now)}]
    if mc_gates.card_needs_isolate_off(c) or mc_gates.card_needs_beyond_relay(c, task_text):
        return [{"rule": "isolate-off", "reason": "needs unsandboxed host run", "eta": None}]
    # Card autogrind-host-rig-taskwriter: a press starts the job in the same sandbox, which cannot write a lessons file
    # or a read-only rig path (mc_gates.card_sandbox_write_ro, read from card + task text when supplied, so the trace
    # page and Start endpoint refuse alike). A released ingest-install card installs through the host broker.
    if not (risk == "ingest-install" and released(c, risk)):
        ro = mc_gates.card_sandbox_write_ro(c, task_text)
        if ro:
            return [{"rule": "isolate-off", "reason": ro, "eta": None}]
    return []


def _secs(now):
    return now.timestamp() if hasattr(now, "timestamp") else now


def _next_open(now):
    return mc_gates.next_window_open("remotevps-deploy", _secs(now))


def press_refusal(c, gates, now=None, task_text=""):
    """{"class": release|window|cut, "reason", "eta"} when a Start press must not start card c with hold list `gates`
    (mc-autogrind gates_of), else None. The card's own fields count too (field_press_holds), so a hold list that is
    short (not an autogrind candidate, an early stop) cannot hide them; a list marked `cut` refuses."""
    if any(g.get("cut") for g in gates or ()):
        return {"class": "cut", "reason": "the hold list may miss holds (a rule found twice, or more than 12 holds)",
                "eta": None}
    for g in list(gates or ()) + field_press_holds(c, now, task_text=task_text):
        rid = g.get("rule")
        what = START_REFUSE_RULES.get(rid)
        if rid == "window" and str((c or {}).get("window") or "").strip().lower() == "remotevps-deploy":
            what = "window"
        if what:
            reason = str(g.get("reason") or rid)
            if what == "isolate-off":
                reason = "needs unsandboxed host run"
            return {"class": what, "reason": reason, "eta": g.get("eta")}
    return None


def endpoint_text(r, cid):
    """The refusal text of the Start endpoint (mc-autogrind start_now)."""
    if not r:
        return None
    if r["class"] == "release":
        return (f"release first: {r['reason']}. A Start press is no release: the owner answers the card's release "
                f"question, then an agent runs `mc field {cid} autostart 1`")
    if r["class"] == "window":
        return (f"{r['reason']}. A Start press waits for the deploy window too: press it again when the window opens"
                + (f" ({r['eta']})" if r.get("eta") else ""))
    if r["class"] == "isolate-off":
        return "needs unsandboxed host run: start it from Chief after a check"
    return f"{r['reason']}: start it from Chief after a check"


def page_text(r):
    """The trace page text that replaces the ▶️ Start button (mc-unblock start_block)."""
    if not r:
        return None
    if r["class"] == "release":
        return (f"🔐 Release first: {r['reason']}. A Start press is no release: answer the card's release question or "
                "tell Chief; an agent then sets autostart 1.")
    if r["class"] == "window":
        return (f"⏳ {r['reason']}. Start is off until the window opens" + (f" ({r['eta']})." if r.get("eta") else "."))
    if r["class"] == "isolate-off":
        return "⛔ needs unsandboxed host run: Chief starts it after a check."
    return f"⛔ {r['reason']}: Chief starts it after a check."
