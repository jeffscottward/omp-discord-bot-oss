#!/usr/bin/env python3
"""Card autogrind-auto-decider (owner 2026-11-19): kit/bin/mc treats a bot auto-decision as no owner answer.

- `mc set <id> waiting|open` on a card whose q is a 🤖 auto-decision line becomes partial (no owner step);
- `mc field <id> risk <v> --owner-answer <🤖 url>` is refused;
- a normal menu link keeps today's behaviour.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.realpath(__file__))
MC = os.path.join(HERE, "..", "kit", "bin", "mc")
G = "1450000000033554432"
AUTO = f"https://discord.com/channels/{G}/111/900000000000000001"
TURN = f"https://discord.com/channels/{G}/222/900000000000000002"
MENU = f"https://discord.com/channels/{G}/111/900000000000000003"
OWNERV = f"https://discord.com/channels/{G}/111/900000000000000004"


def run(env, *args):
    return subprocess.run([sys.executable, MC, *args], env=env, capture_output=True, text=True, timeout=60)


def main():
    d = tempfile.mkdtemp(prefix="mc-autodec-")
    state = os.path.join(d, "bot")
    os.makedirs(state)
    with open(os.path.join(state, "decisions.jsonl"), "w") as f:
        f.write(json.dumps({"id": "s1", "kind": "pick", "messageId": "900000000000000001", "question": "Q", "choice": "A"}) + "\n")
        f.write(json.dumps({"id": "s1", "kind": "pick", "messageId": "900000000000000001", "otherIds": ["900000000000000002"], "question": "Q", "choice": "A"}) + "\n")
        f.write(json.dumps({"id": "o-1", "kind": "owner", "messageId": "900000000000000004", "question": "G", "choice": ""}) + "\n")
        f.write(json.dumps({"id": "s5", "kind": "pick", "messageId": "900000000000000005", "question": "R", "choice": "A"}) + "\n")
        f.write(json.dumps({"id": "s5", "kind": "pick", "messageId": "900000000000000005", "question": "R", "choice": "A", "reversedAt": 5}) + "\n")
        f.write("{torn line\n")
    items = os.path.join(d, "items.json")
    with open(items, "w") as f:
        json.dump({"items": [
            {"id": "c-auto", "t": "auto card", "s": "planned", "q": AUTO},
            {"id": "c-turn", "t": "turn card", "s": "planned", "q": TURN},
            {"id": "c-menu", "t": "menu card", "s": "planned", "q": MENU},
            {"id": "c-risk", "t": "risk card", "s": "backlog", "risk": "orders"},
            {"id": "c-svc", "t": "service deploy card", "s": "backlog", "risk": "service-deploy"},
            {"id": "c-ing", "t": "ingest install card", "s": "backlog", "risk": "code"},
            {"id": "c-ing2", "t": "released code card", "s": "backlog", "risk": "code", "autostart": "1"},
            {"id": "c-ing3", "t": "ingest install card", "s": "backlog", "risk": "ingest-install"},
            {"id": "c-q1", "t": "answered card", "s": "partial", "queued": "1700000000000", "queuedFrom": "waiting",
             "action": "Answer the autogrind retry question: try once more, park or drop"},
            {"id": "c-q2", "t": "answered card", "s": "partial", "queued": "1700000000000", "queuedFrom": "waiting"},
            {"id": "c-q3", "t": "answered card", "s": "partial", "queued": "1700000000000", "queuedFrom": "waiting"},
            {"id": "c-q4", "t": "answered card", "s": "partial", "queued": "99999999999999", "queuedFrom": "waiting"},
            {"id": "c-rev", "t": "reversed card", "s": "planned", "q": f"https://discord.com/channels/{G}/111/900000000000000005"},
        ]}, f)
    env = {**os.environ, "MC_ITEMS": items, "MC_DIR": d, "OMP_BOT_STATE_DIR": state, "MC_BY": "test"}
    env.pop("MC_AUTO", None)
    env.pop("MC_ISOLATE_ACTIVE", None)  # the tests may run inside a job sandbox; the sandbox case sets it below
    fails = []

    def check(cond, what):
        print(("ok   " if cond else "FAIL ") + what)
        if not cond:
            fails.append(what)

    def card(cid):
        with open(items) as f:
            return next(i for i in json.load(f)["items"] if i["id"] == cid)

    r = run(env, "set", "c-auto", "waiting", "--action", "tap the menu")
    check(r.returncode == 0 and card("c-auto")["s"] == "partial", f"waiting on a 🤖 line becomes partial ({r.stderr.strip()[:120]})")
    check("auto-decided" in card("c-auto").get("n", ""), "the note says auto-decided")
    r = run(env, "set", "c-turn", "open", "--action", "answer")
    check(r.returncode == 0 and card("c-turn")["s"] == "partial", "open on the answer-turn message becomes partial")
    r = run(env, "set", "c-menu", "waiting", "--action", "tap the menu")
    check(r.returncode == 0 and card("c-menu")["s"] == "waiting", "a normal menu link stays waiting")
    r = run(env, "set", "c-rev", "waiting", "--action", "tap the menu")
    check(r.returncode == 0 and card("c-rev")["s"] == "waiting", "a reversed auto-decision is an owner step again (waiting stays)")
    r = run(env, "field", "c-risk", "risk", "code", "--owner-answer", AUTO)
    check(r.returncode != 0 and "auto-decision" in (r.stderr + r.stdout) and card("c-risk")["risk"] == "orders", "--owner-answer refuses a 🤖 line")
    r = run(env, "field", "c-risk", "risk", "code", "--owner-answer", f"https://discord.com/channels/{G}/111/900000000000000005")
    check(r.returncode != 0 and card("c-risk")["risk"] == "orders", "--owner-answer refuses a reversed 🤖 line too")
    r = run(env, "field", "c-risk", "risk", "code", "--owner-answer", OWNERV)
    check("auto-decision" not in (r.stderr + r.stdout), "an owner-gate verdict line is no auto-decision")
    # 91c5725 (post-review m4): service-deploy is not lowered to -, unknown, kb-build or code without the owner's answer;
    # raising it (orders) is allowed
    for low in ("-", "unknown", "kb-build", "code"):
        r = run(env, "field", "c-svc", "risk", low)
        check(r.returncode != 0 and card("c-svc").get("risk") == "service-deploy", f"service-deploy -> {low} refused")
    r = run(env, "field", "c-svc", "risk", "orders")
    check(r.returncode == 0 and card("c-svc").get("risk") == "orders", "service-deploy -> orders allowed")
    # Card fm-isolate-rig-ingest-profile: ingest-install (own sandbox profile) is raised by anyone, and lowered or swapped
    # for service-deploy only with the owner's answer
    r = run(env, "field", "c-ing", "risk", "ingest-install")
    check(r.returncode == 0 and card("c-ing").get("risk") == "ingest-install", "code -> ingest-install allowed")
    for low in ("-", "code", "research", "kb-build", "unknown"):
        r = run(env, "field", "c-ing", "risk", low)
        check(r.returncode != 0 and card("c-ing").get("risk") == "ingest-install", f"ingest-install -> {low} refused")
    r = run(env, "field", "c-ing", "risk", "service-deploy")  # raises the gate (market-hours window)
    check(r.returncode == 0 and card("c-ing").get("risk") == "service-deploy", "ingest-install -> service-deploy allowed")
    r = run(env, "field", "c-ing", "risk", "ingest-install")  # drops the window: owner only
    check(r.returncode != 0 and card("c-ing").get("risk") == "service-deploy", "service-deploy -> ingest-install refused")
    r = run(env, "field", "c-ing", "risk", "secrets")
    check(r.returncode == 0 and card("c-ing").get("risk") == "secrets", "service-deploy -> secrets allowed")
    # security review: a job inside the sandbox cannot make the pair risk ingest-install + autostart itself
    senv = {**env, "MC_ISOLATE_ACTIVE": "1"}
    r = run(senv, "field", "c-ing2", "risk", "ingest-install")
    check(r.returncode != 0 and card("c-ing2").get("risk") == "code", "sandbox: raise a released card to ingest-install refused")
    r = run(senv, "field", "c-ing3", "autostart", "1")
    check(r.returncode != 0 and not card("c-ing3").get("autostart"), "sandbox: release an ingest-install card refused")
    r = run(senv, "field", "c-ing3", "autostart", " 1")
    check(r.returncode != 0 and not card("c-ing3").get("autostart"), "sandbox: release with a padded value refused")
    r = run(senv, "field", "c-ing2", "risk", "ingest-install", "--owner-answer", OWNERV)
    check(r.returncode != 0 and card("c-ing2").get("risk") == "code", "sandbox: --owner-answer does not exempt the pair")
    r = run(senv, "field", "c-ing2", "risk", "research")
    check(r.returncode == 0 and card("c-ing2").get("risk") == "research", "sandbox: other risk writes still work")
    r = run(env, "field", "c-ing3", "autostart", "1")
    check(r.returncode == 0 and card("c-ing3").get("autostart") == "1", "outside the sandbox: release allowed")
    # post-review M2: a person/agent moving an answered card to planned ("Try once more") keeps the answer time as
    # triesFrom; an automated writer (MC_AUTO, e.g. mc-audit's 30-min reconcile) and parking in backlog do not
    r = run(env, "set", "c-q1", "planned", "try once more")
    check(r.returncode == 0 and card("c-q1").get("triesFrom") == 1700000000000 and "queued" not in card("c-q1"),
          "mc set planned keeps the answer time as triesFrom")
    r = run({**env, "MC_AUTO": "mc-audit answered -> planned"}, "set", "c-q2", "planned", "reconcile")
    check(r.returncode == 0 and "triesFrom" not in card("c-q2"), "MC_AUTO set planned writes no triesFrom")
    r = run(env, "set", "c-q3", "backlog", "parked", "--owner-answer", OWNERV)
    check(r.returncode == 0 and "triesFrom" not in card("c-q3"), "park in backlog writes no triesFrom")
    # post-review R2-M1: the answer ended the owner step, so the ask's action leaves with the queued badge
    check("action" not in card("c-q1"), "the retry ask's action ends with the answer")
    # post-review R2-m3: triesFrom takes now, past epoch ms or -; text and future values are refused
    for bad in ("2026-11-20T10:00", "99999999999999", "soon"):
        r = run(env, "field", "c-q3", "triesFrom", bad)
        check(r.returncode != 0 and "triesFrom" not in card("c-q3"), f"triesFrom {bad} refused")
    r = run(env, "field", "c-q3", "triesFrom", "now")
    check(r.returncode == 0 and str(card("c-q3").get("triesFrom", "")).isdigit(), "triesFrom now accepted")
    # post-review R3-m2: a future queued value never becomes triesFrom (it would turn the retry cap off)
    r = run(env, "set", "c-q4", "planned", "try once more")
    check(r.returncode == 0 and "triesFrom" not in card("c-q4"), "future queued is not copied to triesFrom")
    # Card ux-audit-c: answered_ask guard, stale q/action clearing, MC_AUTO+queued guard order, mc add & mc q -
    ANS_CLOSED = f"https://discord.com/channels/{G}/111/900000000000000010"
    ANS_PART = f"https://discord.com/channels/{G}/111/900000000000000011"
    ANS_OPEN_TEXTLESS = f"https://discord.com/channels/{G}/111/900000000000000012"
    ANS_CLARIFY = f"https://discord.com/channels/{G}/111/900000000000000013"
    MULTI_Q0_ANS = f"https://discord.com/channels/{G}/111/900000000000000014"
    MULTI_Q1_OPEN = f"https://discord.com/channels/{G}/111/900000000000000015"
    CANCELLED_MENU = f"https://discord.com/channels/{G}/111/900000000000000016"
    with open(os.path.join(state, "asks.json"), "w") as f:
        json.dump({
            "closed": [
                {
                    "setId": "s-closed", "answered": True,
                    "questions": [{"id": "q-rel", "question": "Release?"}],
                    "messageIds": {"0": "900000000000000010"},
                    "partIds": ["900000000000000011"],
                    "answers": {"q-rel": ["Release: start it"]},
                },
                {
                    "setId": "s-cancel", "answered": False, "cancelled": True,
                    "questions": [{"id": "q-c", "question": "Cancelled"}],
                    "messageIds": {"0": "900000000000000016"},
                },
            ],
            "sets": [
                {
                    "setId": "s-open-react", "answered": True, "answerVia": "reaction",
                    "questions": [{"id": "q-r", "question": "React?"}],
                    "messageIds": {"0": "900000000000000012"},
                    "answers": {}, "responded": {"0": {"at": 1, "via": "reaction"}},
                },
                {
                    "setId": "s-open-clarify", "answered": True,
                    "questions": [{"id": "q-cl", "question": "Clarify?"}],
                    "messageIds": {"0": "900000000000000013"},
                    "answers": {}, "clarify": {"q-cl": True}, "responded": {"0": {"at": 1, "via": "reply"}},
                },
                {
                    "setId": "s-multi", "answered": False,
                    "questions": [{"id": "q0", "question": "Q0"}, {"id": "q1", "question": "Q1"}],
                    "messageIds": {"0": "900000000000000014", "1": "900000000000000015"},
                    "partIds": ["900000000000000014", "900000000000000015"],
                    "answers": {"q0": ["Pick A"]},
                },
            ],
        }, f)
    # Seed cards for ux-audit-c invariants
    d_cur = json.load(open(items))
    d_cur["items"].extend([
        {"id": "uc-auto-act", "t": "auto with stale action", "s": "waiting", "q": AUTO, "action": "Old action"},
        {"id": "uc-ans-closed", "t": "answered closed", "s": "planned", "q": ANS_CLOSED, "action": "Old action"},
        {"id": "uc-ans-part", "t": "answered partId", "s": "planned", "q": ANS_PART},
        {"id": "uc-ans-react", "t": "answered textless", "s": "planned", "q": ANS_OPEN_TEXTLESS},
        {"id": "uc-ans-clarify", "t": "answered clarify", "s": "planned", "q": ANS_CLARIFY},
        {"id": "uc-multi-q0", "t": "multi q0 answered", "s": "planned", "q": MULTI_Q0_ANS},
        {"id": "uc-multi-q1", "t": "multi q1 open", "s": "planned", "q": MULTI_Q1_OPEN},
        {"id": "uc-cancelled", "t": "cancelled menu", "s": "planned", "q": CANCELLED_MENU},
        {"id": "uc-queued-auto", "t": "queued mc_auto", "s": "partial", "q": ANS_CLOSED, "queued": 1700000000000, "n": "📨 Queued: owner reply"},
        {"id": "uc-queued-manual", "t": "queued manual", "s": "partial", "q": ANS_CLOSED, "queued": 1700000000000, "action": "Old", "n": "📨 Queued: owner reply"},
        {"id": "uc-done", "t": "done clears action", "s": "waiting", "q": MENU, "action": "Tap button"},
        {"id": "uc-run", "t": "running clears action", "s": "waiting", "q": MENU, "action": "Tap button", "job": "tab-1"},
        {"id": "uc-plan", "t": "waiting->planned clears action", "s": "waiting", "q": MENU, "action": "Tap button"},
        {"id": "uc-part", "t": "waiting->partial clears action", "s": "waiting", "q": MENU, "action": "Tap button"},
        {"id": "uc-back", "t": "waiting->backlog clears action", "s": "waiting", "q": MENU, "action": "Tap button"},
        {"id": "uc-errand", "t": "errand keeps action", "s": "waiting", "q": MENU, "action": "Call doctor", "owner": True},
        {"id": "uc-qclear", "t": "mc q - clears non-owner action", "s": "planned", "q": MENU, "action": "Stale menu action"},
    ])
    json.dump(d_cur, open(items, "w"))
    # Verify MC_BOT_STATE_DIR works even without OMP_BOT_STATE_DIR
    mcb_env = {k: v for k, v in env.items() if k != "OMP_BOT_STATE_DIR"}
    mcb_env["MC_BOT_STATE_DIR"] = state
    mcb_env["MC_FOUND_BY_GUARD"] = "0"
    r = run(mcb_env, "set", "uc-auto-act", "waiting", "wait", "--action", "Tap")
    c_aa = card("uc-auto-act")
    check(r.returncode == 0 and c_aa["s"] == "partial" and "q" not in c_aa and "action" not in c_aa and AUTO in c_aa["n"], f"auto_decision clears q & action: {c_aa}")
    for cid, expect_sub in (
        ("uc-ans-closed", "Release: start it"),
        ("uc-ans-part", "Release: start it"),
        ("uc-ans-react", "via reaction"),
        ("uc-ans-clarify", "clarify requested"),
        ("uc-multi-q0", "Pick A"),
    ):
        r = run(mcb_env, "set", cid, "waiting", "wait", "--action", "Tap")
        cc = card(cid)
        check(r.returncode == 0 and cc["s"] == "partial" and "q" not in cc and "action" not in cc and expect_sub in cc["n"], f"answered_ask {cid}: {cc}")
    # Sibling unanswered question in multi-question open set stays allowed in waiting
    r = run(mcb_env, "set", "uc-multi-q1", "waiting", "still open", "--action", "Pick Q1")
    check(r.returncode == 0 and card("uc-multi-q1")["s"] == "waiting" and card("uc-multi-q1").get("action") == "Pick Q1", f"multi q1 stays waiting: {card('uc-multi-q1')}")
    # Cancelled set does not trigger answered_ask
    r = run(mcb_env, "set", "uc-cancelled", "waiting", "wait", "--action", "Pick")
    check(r.returncode == 0 and card("uc-cancelled")["s"] == "waiting", f"cancelled set stays waiting: {card('uc-cancelled')}")
    # MC_AUTO + queued guard still runs BEFORE answered_ask downgrade and preserves Queued note
    r = run({**mcb_env, "MC_AUTO": "mc-autoclear"}, "set", "uc-queued-auto", "waiting", "overwrite", "--action", "Tap")
    check(r.returncode != 0 and card("uc-queued-auto")["n"] == "📨 Queued: owner reply", f"MC_AUTO queued refused before answered_ask: rc={r.returncode} {card('uc-queued-auto')}")
    # Non-auto caller hitting answered_ask on queued card preserves Queued note while clearing stale q/action
    r = run(mcb_env, "set", "uc-queued-manual", "waiting", "overwrite", "--action", "Tap")
    cqm = card("uc-queued-manual")
    check(r.returncode == 0 and cqm["s"] == "partial" and cqm["n"] == "📨 Queued: owner reply" and "q" not in cqm and "action" not in cqm, f"queued manual preserves note: {cqm}")
    # done --action refused; done / running / waiting->planned|partial|backlog clear stale action; errand keeps action
    r = run(mcb_env, "set", "uc-done", "done", "shipped", "--action", "Nope")
    check(r.returncode != 0 and card("uc-done")["s"] == "waiting", "done --action refused")
    r = run(mcb_env, "set", "uc-done", "done", "shipped")
    check(r.returncode == 0 and "q" not in card("uc-done") and "action" not in card("uc-done"), f"done pops q & action: {card('uc-done')}")
    r = run(mcb_env, "set", "uc-run", "running", "working")
    check(r.returncode == 0 and "action" not in card("uc-run"), f"running pops action: {card('uc-run')}")
    for cid, dst in (("uc-plan", "planned"), ("uc-part", "partial"), ("uc-back", "backlog")):
        r = run(mcb_env, "set", cid, dst, "moved", *(["--owner-answer", OWNERV] if dst == "backlog" else []))
        check(r.returncode == 0 and card(cid)["s"] == dst and "action" not in card(cid), f"waiting->{dst} pops action: {card(cid)}")
    r = run(mcb_env, "set", "uc-errand", "backlog", "parked")
    check(r.returncode == 0 and card("uc-errand").get("action") == "Call doctor", f"owner errand keeps action: {card('uc-errand')}")
    r = run(mcb_env, "q", "uc-qclear", "-")
    check(r.returncode == 0 and "q" not in card("uc-qclear") and "action" not in card("uc-qclear"), f"mc q - clears non-owner action: {card('uc-qclear')}")
    # mc add waiting with answered or auto-decided q creates partial with no q/action and preserves downgrade note over -- note
    r = run(mcb_env, "add", "uc-add-ans", "waiting", "discord", "Add answered", "--q", ANS_CLOSED, "--action", "Tap", "--", "custom note")
    caa = card("uc-add-ans")
    check(r.returncode == 0 and caa["s"] == "partial" and "q" not in caa and "action" not in caa and "Release: start it" in caa["n"], f"mc add answered -> partial: {caa}")
    r = run(mcb_env, "add", "uc-add-auto", "waiting", "discord", "Add auto", "--q", AUTO, "--action", "Tap", "--", "custom note")
    cau = card("uc-add-auto")
    check(r.returncode == 0 and cau["s"] == "partial" and "q" not in cau and "action" not in cau and "auto-decided" in cau["n"], f"mc add auto -> partial: {cau}")
    print("FAILED" if fails else "all passed")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
