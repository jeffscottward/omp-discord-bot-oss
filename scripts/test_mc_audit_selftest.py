"""Extracted self-test suite for scripts/mc-audit (card arch-f8x9-py-monolith-split, P0-3).

Run standalone: python3 -B scripts/test_mc_audit_selftest.py
Or via CLI shim: python3 -B scripts/mc-audit --test
"""
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

_HERE = os.path.dirname(os.path.realpath(__file__))
_SCRIPT_PATH = os.path.join(_HERE, "mc-audit")


def run_selftest(mod, script_path=None):
    if script_path is None:
        script_path = os.path.realpath(getattr(mod, "__file__", _SCRIPT_PATH))
    pass  # global bound via mod
    import atexit, shutil, tempfile
    tmp = tempfile.mkdtemp(prefix="mc-audit-test-")
    atexit.register(shutil.rmtree, tmp, True)  # card test-tmp-leak: removed also when a check fails (sys.exit)
    mod.LOG = os.path.join(tmp, "audit.log")  # never the real log
    n = [0]

    def ok(cond, msg=""):
        n[0] += 1
        if not cond:
            sys.exit(f"FAIL {n[0]}: {msg}")

    now = 1_800_000_000.0
    old = int((now - 3 * 86400) * 1000)
    mk = lambda iid, s, **kw: {"id": iid, "t": iid.upper(), "s": s, "area": kw.pop("area", "ops"), "cts": kw.pop("cts", old), "hist": [{"by": "pane:x", "cts": kw.pop("h", old)}], **kw}
    items = [
        mk("a-done", "done"),
        mk("unb", "partial", blockedBy=["a-done"]),                         # F1
        mk("unb-blocked-src", "blocked", blockedBy=["a-done"], src="https://discord.com/channels/1/2/3"),  # F1, incident PR #411
        mk("unb-blocked-act", "blocked", blockedBy=["a-done"], src="https://discord.com/channels/1/2/3", action="Answer"),
        mk("unb-planned", "planned", blockedBy="a-done"),                   # F1 (planned)
        mk("unb-fresh", "partial", blockedBy=["a-done"], cts=int(now * 1000), h=int(now * 1000)),  # grace: changed just now
        mk("unb-job", "partial", blockedBy=["a-done"], job="wB:p1"),        # working pane
        mk("nojob", "running"),                                             # F2
        mk("daemon", "running", job="omp-discord-bot.service"),             # F3
        mk("timerjob", "running", job="x-check.timer"),                     # timer: fine
        mk("chk", "partial", n="foo [job ended; no receipt; needs check]"),  # F4
        mk("ans", "partial", queued=int((now - 3600) * 1000)),             # F6
        mk("parked", "planned"),
        mk("waits-parked", "partial", blockedBy="parked"),                  # F5 parked
        mk("waits-missing", "partial", blockedBy="ghost-card"),             # F5 missing
        mk("waits-bot", "partial", blockedBy="nojob"),                      # nojob is in flow -> bot
        mk("waits-unb", "partial", blockedBy="unb"),                        # unb in flow -> bot
        mk("loop1", "partial", blockedBy="loop2"), mk("loop2", "partial", blockedBy="loop1"),
        mk("trade", "partial", area="trading", blockedBy="a-done"),        # owner 2026-10-31: trading flows too
        mk("held", "partial", area="trading", blockedBy="a-done"),         # on the owner hold list: never touched
        mk("waits-held", "partial", blockedBy="held"),                      # waits on the owner's review: not unclear
        mk("bl", "blocked"),                                                 # F5 no blocker
        mk("bl-owner", "blocked", q="https://discord.com/channels/1/2/3", action="do it"),
        mk("bl-r11", "blocked", src="https://discord.com/channels/1/2/9"),  # R11 blocked receipt: link, no action
        mk("waits-r11", "partial", blockedBy="bl-r11"),
        mk("back", "backlog", blockedBy="parked"),                          # backlog may stay idle
        mk("own", "waiting", q="https://discord.com/channels/1/2/4", action="answer"),
        mk("waits-own", "partial", blockedBy="own"),                        # owner leaf: fine
        mk("idle", "partial"),                                               # plain idle: R10's job, not ours
        mk("unb-auto", "partial", blockedBy=["a-done"], cts=int(now * 1000)),  # only mc-autoclear wrote it just now
        # boot gate (card fm-boot-gate): bootGate == current boot -> waits for next boot (external), no finding
        mk("boot-chk", "partial", n="x [job ended; no receipt; needs check]", bootGate="BOOT-1"),
        mk("boot-unb", "partial", blockedBy=["a-done"], bootGate="BOOT-1"),
        mk("boot-park", "planned", bootGate="BOOT-1"),
        mk("waits-boot", "partial", blockedBy="boot-park"),                 # waits on an external leaf: not unclear
        mk("boot-old", "partial", n="x [job ended; no receipt; needs check]", bootGate="BOOT-0"),  # rebooted: flows
        # mc-spawn queue (card fm-spawnq-not-idle): entries in the queue file below
        mk("sq-unb", "planned", blockedBy=["a-done"]),                      # F1 state, queued: no flow
        mk("sq-chk", "partial", n="x [job ended; no receipt; needs check]"),  # F4 state, queued: no flow
        mk("sq-ans", "partial", queued=int((now - 3600) * 1000)),          # F6 state, queued: no flow
        mk("sq-park", "planned"),                                           # queued, nothing before it
        mk("sq-run", "running"),                                            # running + entry: F2 still applies
        mk("sq-done", "done"),
        mk("sq-back", "backlog", blockedBy=["a-done"]),                    # backlog + entry: not listed as waiting
        mk("waits-sq-unb", "partial", blockedBy="sq-unb"),                  # F5: a queued F1 card still counts as moving
        mk("sq-bl", "blocked"),                                             # F5 unchanged: queued, but still unclear
        mk("waits-sq-park", "partial", blockedBy="sq-park"),                # F5 unchanged: a plain queued planned card is parked
    ]
    ctx = {"now": now, "holds": {"held": "owner review"}, "jobs": [{"id": "wB:p1", "status": "working", "active": mod.datetime.fromtimestamp(now - 60).isoformat()}],
           "item_jobs": {}, "item_units": {"daemon": ["rig:omp-discord-bot.service"]},
           "services": [{"host": "rig", "unit": "omp-discord-bot.service", "state": "running", "oneShot": False, "timer": None},
                        {"host": "rig", "unit": "x-check.service", "state": "waiting", "oneShot": True, "timer": "x-check.timer"}],
           "boot_id": "BOOT-1", "boot_age": 7200.0}
    qf = os.path.join(tmp, "queued.jsonl")
    with open(qf, "w", encoding="utf-8") as f:
        f.write("\n".join([json.dumps({"id": "q0", "stack": "kb", "card": "other-stack"}), "{not json", "[1, 2]",
                           *(json.dumps({"id": f"q{c}", "stack": "vertex", "card": c, "label": c})
                             for c in ("sq-unb", "sq-chk", "sq-ans", "sq-park", "sq-run", "sq-done", "sq-back", "sq-bl")),
                           json.dumps({"id": "qx", "stack": "vertex"}), ""]))
    ctx["spawnq"] = mod.spawn_queue(qf)
    found = mod.audit(items, ctx)
    k = {f["id"]: f for f in found}
    ok(k.get("unb", {}).get("kind") == "unblocked", k.get("unb"))
    ok(k.get("unb-blocked-src", {}).get("kind") == "unblocked", f"blocked + src with all blockers done flows: {k.get('unb-blocked-src')}")
    ok(k.get("unb-blocked-act", {}).get("kind") != "unblocked", "blocked with an owner action stays")
    ok(k.get("unb-planned", {}).get("kind") == "unblocked", "planned card with done blockers flows")
    ok("unb-fresh" not in k, "grace period")
    ok(k.get("unb-auto", {}).get("kind") == "unblocked", "autoclear writes do not restart the grace period")
    ok("unb-job" not in k, "a working pane means it moves")
    ok(k.get("nojob", {}).get("fix") == "partial+flow", k.get("nojob"))
    ok(k.get("daemon", {}).get("fix") == "unjob+flow", k.get("daemon"))
    ok("timerjob" not in k, "a waiting timer is a job")
    ok(k.get("chk", {}).get("kind") == "needs-check", k.get("chk"))
    ok(k.get("ans", {}).get("kind") == "answered", k.get("ans"))
    ok(k.get("waits-parked", {}).get("rootClass") == "parked" and k["waits-parked"]["root"] == "parked", k.get("waits-parked"))
    ok(k.get("waits-missing", {}).get("rootClass") == "missing", k.get("waits-missing"))
    ok("waits-bot" not in k and "waits-unb" not in k, "a flow card is bot work, not unclear")
    ok(k.get("loop1", {}).get("rootClass") == "loop" and k.get("loop2", {}).get("rootClass") == "loop", "loop")
    ok(k.get("trade", {}).get("kind") == "unblocked", "a trading card flows like any card")
    ok("held" not in k and "waits-held" not in k, "held cards are never changed; a card behind one waits on the owner")
    ok(k.get("bl", {}).get("rootClass") == "none", k.get("bl"))
    ok("bl-r11" not in k and "waits-r11" not in k, "a blocked card with a q/src link is an owner step, not unclear")
    ok("bl-owner" not in k and "back" not in k and "own" not in k and "waits-own" not in k and "idle" not in k, sorted(k))
    by = {i["id"]: i for i in items}
    # F5 one menu per blocker (card ask-one-menu-per-blocker)
    two = [k["waits-parked"], {**k["waits-parked"], "id": "w2"}]
    blk = json.loads(mod.ask_text(two).split("```ask\n", 1)[1].rsplit("\n```", 1)[0])
    ok(len(blk["questions"]) == 1 and blk["questions"][0]["options"][-1] == mod.OTHER, blk)
    qq = blk["questions"][0]
    ok("[waits-parked]" in qq["question"] and "[w2]" in qq["question"] and "▶️ Start parked now" in qq["options"], qq)
    g = mod.group_asks([*two, k["waits-missing"], k["bl"]], {}, by)
    ok(sorted(len(x) for x in g) == [1, 1, 2], f"grouped by blocker: {g}")
    byr = {**by, "parked": {**by["parked"], "job": "wB:p9"}}
    ok(mod.ask_card(two, byr) == "parked", "blocker with a job gets the menu")
    bys = {**by, "parked": {k2: v for k2, v in by["parked"].items() if k2 not in ("job", "stack")},
           "waits-parked": {**by["waits-parked"], "stack": "bot"}}
    ok(mod.ask_card(two, bys) == "waits-parked", "blocker with no job/stack: a waiter with a stack gets it")
    ok(mod.ask_card([k["waits-missing"]], {}) is None, "no routable card: None")
    nop = []
    ok(mod.post_asks([k["waits-missing"]], {}, {}, {}, now, False, lambda t, c: nop.append(c), lambda a, w: (True, "")) == [] and not nop,
       "no route: nothing posted")
    ok(mod.group_asks(two, {"blk:parked": {"at": 0, "url": "U"}}, by) == [], "an asked blocker is never asked again")
    ok(mod.group_asks(two, {"waits-parked:parked": {"at": 0, "url": ""}}, by) == [], "old per-card keys still count")
    by2 = {**by, "parked": {**by["parked"], "n": "Chief order: after X"}}
    ok(mod.group_asks(two, {}, by2) == [], "Chief already decided: no ask")
    by3 = {**by, "parked": {**by["parked"], "s": "backlog"}}
    ok(mod.group_asks(two, {}, by3) == [], "backlog blocker: no ask")
    by4 = {**by, "w2": {**k["waits-parked"], "id": "w2", "s": "partial", "n": "Intentionally deferred"}}
    ok(mod.group_asks(two, {}, by4) == [], "waiting card marked deferred: no ask")
    calls, posts, st, asked = [], [], {}, {}
    fake = lambda text, card: (posts.append(card), {"asks": [{"questions": [{"id": "b1", "url": "U1"}]}]})[1]
    by5 = {**by, "parked": {**by["parked"], "stack": "bot"}, "w2": {**k["waits-parked"], "id": "w2", "s": "partial"}}
    got = mod.post_asks(two, st, asked, by5, now, False, fake, lambda argv, why: (calls.append(argv), (True, ""))[1])
    ok(got == ["waits-parked", "w2"] and posts == ["parked"], (got, posts))
    ok(["q", "w2", "U1"] in calls and ["q", "waits-parked", "U1"] in calls and asked == {"blk:parked": {"at": now, "url": "U1"}}, (calls, asked))
    def boom(text, card):
        raise TimeoutError("read timed out")
    asked2 = {}
    ok(mod.post_asks(two, {}, asked2, by5, now, False, boom, lambda a, w: (True, "")) == [] and "blk:parked" in asked2, "a post that may have reached Discord is not repeated")
    def refused(text, card):
        raise urllib.error.URLError(ConnectionRefusedError(111, "refused"))
    asked3 = {}
    ok(mod.post_asks(two, {}, asked3, by5, now, False, refused, lambda a, w: (True, "")) == [] and not asked3, "bot down: retry later")
    # boot gate
    ok(not {"boot-chk", "boot-unb", "boot-park", "waits-boot"} & set(k), f"boot-gated cards (and cards behind one) have no finding: {sorted(k)}")
    ok(k.get("boot-old", {}).get("kind") == "needs-check", "after a reboot the card flows again")
    bw = mod.boot_waits(items, ctx)
    ok({x["id"] for x in bw} == {"boot-chk", "boot-unb", "boot-park"} and all(x["class"] == "external" and x["why"] == mod.BOOT_WHY for x in bw), bw)
    young = {**ctx, "boot_age": 60.0}
    ok("boot-old" not in {f["id"] for f in mod.audit(items, young)}, "a new boot younger than 30 min keeps the gate")
    # F7 (card heal-failed-finished): a failed card flows twice per cause, then waits for the owner
    rc = {"chk": {"result": "failed", "summary": "CI job 4512 failed at abc1234f"}}
    cause = mod.fail_cause(rc["chk"])
    ok(cause == mod.fail_cause({"result": "failed", "summary": "CI job 4600 failed at 99ffee00"}), "ids/digits do not split a cause")
    ok(mod.fail_cause({"result": "done", "summary": "x"}) is None, "only failed receipts have a cause")
    f1 = {f["id"]: f for f in mod.audit(items, {**ctx, "receipts": rc, "fail_tries": {"chk": {cause: 1}}})}
    ok(f1["chk"]["kind"] == "needs-check" and f1["chk"]["cause"] == cause, f"try 2 still flows: {f1.get('chk')}")
    f2 = {f["id"]: f for f in mod.audit(items, {**ctx, "receipts": rc, "fail_tries": {"chk": {cause: 2}}})}
    ok(f2["chk"]["kind"] == "retry-cap" and f2["chk"]["fix"] == "needs-you", f"after 2 tries -> needs you: {f2.get('chk')}")
    f3 = {f["id"]: f for f in mod.audit(items, {**ctx, "receipts": rc, "fail_tries": {"chk": {"other cause": 5}}})}
    ok(f3["chk"]["kind"] == "needs-check", "a new cause gets its own 2 tries")
    # Card audit-medic-failed-restart: Desktop Medic ends its own incidents; F4, F7 and the sweep never start one again
    fail_n = "🧾 Receipt failed (12-30 07:55): not repaired. (job was wB:p1) [needs check]"
    lost_n = "mc-spawn: tab x [job ended; no receipt; needs check]"
    med = lambda iid="medic-mac-crash-chrome", s="partial", n=fail_n, tags=("desktop-medic", "machines"), **kw: mk(iid, s, n=n, tags=list(tags), **kw)

    def med_find(it, tries=0, res="failed", rec=None, rev=False, **c):
        r = {"card": it["id"], "result": res, "tsMs": 5, "summary": "not repaired: the page runs out of memory", **(rec or {})}
        cx = {**ctx, "receipts": {it["id"]: r}, "fail_tries": {it["id"]: {mod.fail_cause({**r, "result": "failed"}): tries}}, **c}
        fs = mod.audit([it, mk("dep", "partial", blockedBy=[it["id"]]), mk("a-done", "done"), mk("b-done", "done", blocks=[it["id"]] if rev else [])], cx)
        b = mod.buckets([it], fs, cx, {})
        return {f["id"]: f for f in fs}, next(k_ for k_, v_ in b.items() if v_)

    for task in (False, True):
        for tries in (0, 2, 5):
            f, b = med_find(med(), tries, plannable=lambda _it, t=task: t)
            ok("medic-mac-crash-chrome" not in f and b == "gated", f"a failed Desktop Medic incident is left alone (tries {tries}, task {task}): {f} {b}")
            ok(f["dep"]["kind"] == "unclear", f"nothing moves it, so a card that waits for it gets a question: {f}")
    f, _ = med_find(med("fix-medic", tags=("desktop-medic", "autogrind")))
    ok(f["fix-medic"]["kind"] == "needs-check", f"a follow-up card for a developer has the tag too; it flows: {f}")
    f, _ = med_find(med(tags=("machines",)))
    ok(f["medic-mac-crash-chrome"]["kind"] == "needs-check", f"no tag: a normal card: {f}")
    # A new crash still starts a job: only the partial card of the last failed job is left alone, not the job of a new crash.
    f, _ = med_find(med(n=lost_n))
    ok(f["medic-mac-crash-chrome"]["kind"] == "needs-check" and "without a receipt" in f["medic-mac-crash-chrome"]["why"],
       f"a later job that ended without a receipt flows; the old failed receipt is not its result: {f}")
    f, _ = med_find(med(receipt="9"))
    ok("without a receipt" in f["medic-mac-crash-chrome"]["why"], f"a receipt older than the applied one is no result: {f}")
    f, _ = med_find(med(s="running", n="x"))
    ok(f["medic-mac-crash-chrome"]["kind"] == "no-job", f"a running incident card keeps its rules: {f}")
    _, b = med_find(med(s="planned"))
    ok(b == "moving", f"a planned incident card waits for its start, no gate: {b}")
    f, _ = med_find(med(n="📨 answered 08:30: try again", queued=int((now - 3600) * 1000)))
    ok(f["medic-mac-crash-chrome"]["kind"] == "answered", f"an owner answer still goes on: {f}")
    # A start that broke before its job wrote a receipt is no failed receipt (mc-spawn, its queue, mc-stallheal, the JEV judge)
    broke = ("[prompt not submitted; needs check] mc-spawn: tab x: herdr timed out", "📥 mc-spawn queue: the queued start failed 3 times; left the queue; needs check",
             "❌ Turn crashed: x; dead pane wB:p1 closed; needs check (mc-stallheal)", "mc-spawn: tab x [JEV: job stopped; needs check]")
    for n_ in broke:
        f, _ = med_find(med(n=n_))
        ok("without a receipt" in f.get("medic-mac-crash-chrome", {}).get("why", ""), f"the job of a new crash that never got going flows: {n_} {f}")
    for n_ in ("⛔ mc-spawn could not start the job: the disk is low", "mc-spawn: tab x (wB:p1)"):
        f, b = med_find(med(n=n_))
        ok(b == "unclassified" and "dep" not in f, f"a start that was refused is no failed receipt; the 30 min alert and the sweep see it: {n_} {f} {b}")
    f, _ = med_find(med(n=fail_n + " [JEV: job stopped; needs check]"))
    ok("without a receipt" in f["medic-mac-crash-chrome"]["why"], f"the mark of a later job behind the old receipt text: {f}")
    f, _ = med_find(med(), spawnq={"medic-mac-crash-chrome": {"stack": "machines", "position": 1}})
    ok(not f, f"a queued start is coming: no question about a card that waits for it: {f}")
    f, b = med_find(med(n="⛔ External: waits on Instagram. Receipt failed 2026-12-30 08:11."))
    ok("medic-mac-crash-chrome" not in f and b == "gated", f"a note that Chief wrote after the failure changes nothing: {f} {b}")
    # F1/F8 start it only for something new since the failed receipt; a done blocker must not start it after each failure
    after, before = {"tsMs": old + 60_000}, {"tsMs": old - 60_000}
    for rev in (False, True):
        it_ = lambda **kw: med(**({} if rev else {"blockedBy": ["a-done"]}), **kw)
        f, _ = med_find(it_(), rec=before, rev=rev)
        ok(f["medic-mac-crash-chrome"]["kind"] == "unblocked" and "dep" not in f, f"a fix that is done after the failure starts it (reverse link {rev}): {f}")
        f, _ = med_find(it_(), rec=after, rev=rev)
        ok("medic-mac-crash-chrome" not in f, f"a fix that was done before the failure does not (reverse link {rev}): {f}")
        f, _ = med_find(it_(cts=int(now * 1000), h=int(now * 1000)), rec=before, rev=rev)
        ok(not f, f"F1 starts it after the grace period: no question about a card that waits for it (reverse link {rev}): {f}")
    f = {x["id"]: x for x in mod.audit([med(blockedBy=["gate"]), mk("gate", "planned", until="2026-06-01")],
                                       {**ctx, "receipts": {"medic-mac-crash-chrome": {"result": "failed", "tsMs": 5, "summary": "x"}}})}
    ok(f["medic-mac-crash-chrome"]["kind"] == "unblocked", f"a blocker whose wait ended after the failure counts too: {f}")
    for bad in ("abc", "1.5", [1], {"x": 1}):
        fs = mod.audit([med(blockedBy=["odd"]), mk("odd", "done", doneAt=bad)], {**ctx, "receipts": {"medic-mac-crash-chrome": {"result": "failed", "tsMs": 5, "summary": "x"}}})
        ok(isinstance(fs, list), f"a bad doneAt stops no audit: {bad!r}")
    f, b = med_find(med(blockedBy=["ghost"]), rec=after)
    ok(f["medic-mac-crash-chrome"]["kind"] == "unclear", f"an unknown blocker is still a question: {f}")
    ss0, mod.mc_gates.time_gate = mod.mc_gates.time_gate, lambda *_a, **_k: None  # the window is open
    try:
        f, _ = med_find(med(window="market-closed"))
        ok("medic-mac-crash-chrome" not in f, f"F8: an old window does not start it: {f}")
    finally:
        mod.mc_gates.time_gate = ss0
    f, _ = med_find(med(until="2026-01-01"))
    ok(f["medic-mac-crash-chrome"]["kind"] == "gate-passed" and f.get("dep", {}).get("kind") != "unclear", f"F8: an until set after the failure is an order to start it: {f}")
    # The needs-check text names the failed receipt when the last job wrote one.
    f, _ = med_find(med("plain", tags=()))
    ok("(failed receipt)" in f["plain"]["why"] and "without a receipt" not in f["plain"]["why"], f"failed receipt is named: {f}")
    for n_ in (lost_n, "x [job stopped; no receipt; needs check]", "x [silent 30 min; no receipt; needs check]", "x [running with no job; needs check]",
               "x [job was the always-on a.service; needs check]", "x [job ended without a report; needs check]", fail_n + " [job ended; no receipt; needs check]", *broke):
        f, _ = med_find(med("plain", tags=(), n=n_))
        ok("without a receipt" in f["plain"]["why"], f"no receipt from the last job: {n_} {f}")
    f, _ = med_find(med("plain", tags=()), res="done")
    ok("without a receipt" in f["plain"]["why"], f"only a failed receipt counts: {f}")
    ok(mod.menu_urls({"stillOpen": [{"question": "q", "url": "U-open"}]}) == ["U-open"], "a linked open menu is the card's menu (ux-one-menu-per-card)")
    ok(mod.menu_urls({"asks": [{"questions": [{"url": "U-new"}]}], "stillOpen": [{"url": "U-open"}]}) == ["U-new"] and mod.menu_urls({}) == [], "a posted menu wins; none: no url")
    # Card ux-audit-c: non-owner decided takes precedence over asks (by id, url, or unkeyed) and suppresses stillOpen; owner kind keeps asks.
    ok(mod.menu_urls({"asks": [{"questions": [{"id": "q1", "url": "U-dec"}]}], "decided": [{"id": "q1", "kind": "pick", "url": "U-dec"}], "stillOpen": [{"url": "U-open"}]}) == [], "menu_urls: decided id wins over asks + stillOpen")
    ok(mod.menu_urls({"asks": [{"questions": [{"url": "U-dec"}]}], "decided": [{"kind": "delegate", "url": "U-dec"}]}) == [], "menu_urls: decided url wins on id-less asks")
    ok(mod.menu_urls({"asks": [{"questions": [{"id": "q1", "url": "U-1"}, {"id": "q2", "url": "U-2"}]}], "decided": [{"id": "q1", "kind": "pick", "url": "U-1"}]}) == ["U-2"], "menu_urls: mixed asks keeps undecided question")
    ok(mod.menu_urls({"asks": [{"questions": [{"id": "q1", "url": "U-own"}]}], "decided": [{"id": "q1", "kind": "owner", "url": "U-own"}]}) == ["U-own"], "menu_urls: kind=owner keeps asks")
    mcdir = os.path.join(tmp, "mc")
    os.makedirs(mcdir)
    json.dump({"items": [{"id": "cap1", "t": "x", "s": "partial", "n": "x [job ended; needs check]", "cts": 1}]}, open(os.path.join(mcdir, "items.json"), "w"))
    env0 = dict(os.environ)
    os.environ["MC_DIR"] = mcdir
    os.environ.pop("MC_ITEMS", None)  # mc reads MC_ITEMS before MC_DIR: never the live tracker
    pass  # global bound via mod
    mc0, mod.MC = mod.MC, os.path.join(os.path.dirname(os.path.realpath(script_path)), "..", "kit", "bin", "mc")  # this checkout's mc (CI has no ~/.local/bin/mc)
    try:
        fake = lambda text, card: {"asks": [{"questions": [{"url": "https://discord.com/channels/1/2/3"}]}]}
        okc, errc = mod.retry_cap_ask({"id": "cap1", "cause": cause}, {"id": "cap1", "s": "partial", "n": "x"}, False, post_fn=fake)
        card = next(i for i in json.load(open(os.path.join(mcdir, "items.json")))["items"] if i["id"] == "cap1")
        ok(okc and card.get("s") == "waiting" and card.get("q"), f"real mc: retry-cap card waits with its menu: {errc} {card}")
        posts, asked7 = [], {}
        bad_mc = lambda argv, why: (False, "card moved")
        def count_post(text, card):
            posts.append(card)
            return fake(text, card)
        for _ in range(3):
            mod.retry_cap_ask({"id": "cap2", "cause": cause}, {"id": "cap2", "s": "partial"}, False, post_fn=count_post, mc_fn=bad_mc, asked=asked7)
        ok(posts == ["cap2"] and asked7["cap2"][cause], f"a failed mc write never posts the menu again: {posts}")
        # Card ux-audit-c: auto-decided and alreadyAnswered F7 responses return True without linking q/waiting or retrying.
        dec_calls, dec_asked = [], {}
        dec_post = lambda text, card: {
            "asks": [{"questions": [{"id": f"retry-cap-{card}", "url": "https://discord.com/channels/1/2/777"}]}],
            "decided": [{"id": f"retry-cap-{card}", "kind": "pick", "choice": "Fix root cause", "url": "https://discord.com/channels/1/2/777"}],
        }
        okd, errd = mod.retry_cap_ask({"id": "cap-dec", "cause": cause}, {"id": "cap-dec", "s": "partial"}, False,
                                  post_fn=dec_post, mc_fn=lambda a, w: (dec_calls.append(a), (True, ""))[1], asked=dec_asked)
        ok(okd and not errd and not dec_calls and dec_asked["cap-dec"][cause] == "https://discord.com/channels/1/2/777",
           f"F7 auto-decided returns ok without mc waiting/q or retry: {okd} {errd} {dec_calls} {dec_asked}")
        aa_calls, aa_asked = [], {}
        aa_post = lambda text, card: {"url": "https://discord.com/channels/1/2/prose", "alreadyAnswered": [{"answer": ["Fix"], "url": "https://discord.com/channels/1/2/888"}]}
        oka, erra = mod.retry_cap_ask({"id": "cap-aa", "cause": cause}, {"id": "cap-aa", "s": "partial"}, False,
                                  post_fn=aa_post, mc_fn=lambda a, w: (aa_calls.append(a), (True, ""))[1], asked=aa_asked)
        ok(oka and not erra and not aa_calls and aa_asked["cap-aa"][cause] == "https://discord.com/channels/1/2/888",
           f"F7 alreadyAnswered returns ok without mc waiting/q: {oka} {erra} {aa_calls} {aa_asked}")
        # Card backlog-burndown-autodecide: a card with cts 0 is repaired by real `mc repair-cts` in main().
        pass  # global bound via mod
        it0, run0, log0 = mod.ITEMS, mod.RUNNING, mod.LOG
        mod.ITEMS, mod.RUNNING, mod.LOG = os.path.join(mcdir, "items.json"), os.path.join(mcdir, "no-running.json"), os.path.join(mcdir, "audit.log")
        d0 = json.load(open(mod.ITEMS))
        d0["items"].append({"id": "cts0", "t": "restored", "s": "done", "cts": 0, "by": "pre-sweep (restored)",
                            "src": "https://discord.com/channels/1/2/1450000000998244352"})
        json.dump(d0, open(mod.ITEMS, "w"))
        try:
            mod.main(False, False)
        finally:
            mod.ITEMS, mod.RUNNING, mod.LOG = it0, run0, log0
        c0 = next(i for i in json.load(open(os.path.join(mcdir, "items.json")))["items"] if i["id"] == "cts0")
        ok(c0.get("cts") == 1765777339935 and c0.get("ctsSrc") == "src" and c0.get("doneAt") == c0["cts"]
           and c0.get("by") == "pre-sweep (restored)", f"cts 0 -> Discord time of src, by kept: {c0}")
        # Card autogrind-never-park: main() blocks a card that failed twice the same way on a cause card; no menu, no park.
        os.makedirs(os.path.join(mcdir, "receipts"))
        json.dump({"card": "f7", "tsMs": 1, **rc["chk"]}, open(os.path.join(mcdir, "receipts", "f7.json"), "w"))
        json.dump({"items": [{"id": "f7", "t": "Do it", "area": "x", "stack": "chief", "s": "partial", "n": "x [job ended; needs check]", "cts": 1},
                             {"id": "medic-rig-crash-x", "t": "Desktop error", "area": "machines", "stack": "machines", "s": "partial", "n": fail_n, "cts": 1,
                              "tags": ["desktop-medic", "machines"]}]}, open(os.path.join(mcdir, "items.json"), "w"))
        json.dump({"card": "medic-rig-crash-x", "tsMs": 1, **rc["chk"]}, open(os.path.join(mcdir, "receipts", "medic-rig-crash-x.json"), "w"))
        json.dump({"jobsOk": True, "jobs": []}, open(os.path.join(mcdir, "running.json"), "w"))
        keep7 = {k: getattr(mod, k) for k in ("ITEMS", "RUNNING", "LOG", "HERE", "STATE", "SPAWN_QUEUE", "CI_LEDGER", "IDLE", "post", "notify", "OUT", "jev_pass")}
        mod.HERE, mod.STATE, mod.SPAWN_QUEUE = mcdir, os.path.join(mcdir, "audit-state.json"), os.path.join(mcdir, "spawn", "queued.jsonl")
        mod.ITEMS, mod.RUNNING, mod.LOG = (os.path.join(mcdir, x) for x in ("items.json", "running.json", "audit.log"))
        mod.OUT = os.path.join(mcdir, "audit.json")
        # not the real idle.json and no JEV call: on the rig this test could start a real sweep (card idle-skip-ci-wait)
        mod.IDLE, mod.CI_LEDGER, mod.jev_pass = os.path.join(mcdir, "idle.json"), os.path.join(mcdir, "ci-wait.json"), lambda *_a, **_k: None
        menus = []
        mod.post, mod.notify = (lambda *x: menus.append(x) or {}), (lambda *x: None)
        json.dump({"failTries": {"f7": {cause: 2}, "medic-rig-crash-x": {cause: 2}}}, open(mod.STATE, "w"))
        try:
            mod.main(False, False)
            mod.main(False, False)  # the next pass asks nothing about the cause card that waits for its start
        finally:
            for k7, v7 in keep7.items():
                setattr(mod, k7, v7)
        by7 = {i["id"]: i for i in json.load(open(os.path.join(mcdir, "items.json")))["items"]}
        ok(by7["f7"]["s"] == "blocked" and by7["f7"].get("blockedBy") == "retry-cause-f7" and by7["retry-cause-f7"]["s"] == "planned" and not menus,
           f"F7 blocks the card on its cause card: {by7} {menus}")
        ok(by7["medic-rig-crash-x"]["s"] == "partial" and by7["medic-rig-crash-x"]["n"] == fail_n and "retry-cause-medic-rig-crash-x" not in by7,
           f"main() starts and blocks no failed Desktop Medic incident (card audit-medic-failed-restart): {by7}")
        asks = [mod.question([{"id": "w", "t": "T", "root": r, "rootTitle": "R", "rootClass": rcl}]) for r, rcl in (("", "none"), ("x", "missing"), ("x", "parked"))]
        ok(not any("park" in str(o).lower() for q7 in asks for o in q7["options"]), f"no auditor menu offers a park: {asks}")
    finally:
        os.environ.clear(); os.environ.update(env0)
        mod.MC = mc0
    ok(mod.boot_held({"bootGate": "BOOT-0"}, {**ctx, "boot_id": ""}) and not mod.boot_held({}, ctx), "unknown boot keeps the gate; no gate, no hold")
    # no area is protected by default; time gates and held cards are
    ok(not mod.protected({"id": "x", "area": "Trading"}) and mod.protected({"id": "x", "until": "2030-01-01"}) and mod.protected({"id": "h"}, {"h": "r"}))
    # mc-spawn queue (card fm-spawnq-not-idle): F1/F4/F6 only
    sq = ctx["spawnq"]
    ok(sq.get("sq-unb", {}).get("position") == 1 and sq["sq-back"]["position"] == 7 and sq["other-stack"]["position"] == 1
       and sq["sq-unb"]["stack"] == "vertex", sq)
    ok(not {"sq-unb", "sq-chk", "sq-ans"} & set(k), f"queued F1/F4/F6 cards have no finding: {sorted(k)}")
    ok(k.get("sq-run", {}).get("kind") == "no-job", "an entry for a running card hides nothing (F2 unchanged)")
    ok({"unb", "unb-planned", "chk", "ans"} <= set(k), "the same states with no queue entry still flow")
    ok("waits-sq-unb" not in k, "F5: a card behind a queued F1 card is not unclear")
    ok(k.get("sq-bl", {}).get("rootClass") == "none" and k.get("waits-sq-park", {}).get("rootClass") == "parked",
       "F5 does not read the queue otherwise (unchanged)")
    sw = mod.spawnq_waits(items, ctx)
    ok({x["id"] for x in sw} == {"sq-unb", "sq-chk", "sq-ans", "sq-park", "sq-bl"}, f"done/running/backlog entries are not listed: {sw}")
    ok(next(x for x in sw if x["id"] == "sq-park")["why"] == "waits in mc-spawn queue (stack vertex, position 4)", sw)
    with open(os.path.join(tmp, "bad.jsonl"), "wb") as f:
        f.write(b"\xff\xfe\x00garbage\n" + b"[" * 200000 + b"\n" + json.dumps({"id": "g", "card": "good"}).encode() + b"\n")
    ok(mod.spawn_queue(os.path.join(tmp, "missing.jsonl")) == {} and mod.spawn_queue(tmp) == {}, "missing file or a directory = empty queue")
    ok(mod.spawn_queue(os.path.join(tmp, "bad.jsonl")) == {"good": {"stack": "chief", "position": 1, "label": ""}},
       "bad bytes or a too-deep line lose only that line; no stack = chief")
    k0 = {f["id"]: f["kind"] for f in mod.audit(items, {**ctx, "spawnq": {}})}
    ok(k0.get("sq-unb") == "unblocked" and k0.get("sq-chk") == "needs-check" and k0.get("sq-ans") == "answered"
       and "waits-sq-unb" not in k0, f"no queue entry: the same cards flow: {k0}")
    # Card idle-skip-ci-wait: a card whose CI mc-spawn ci_watch watches has a resume coming: no sweep, no move to planned
    ci_items = [mk("a-done", "done"), mk("parked", "backlog"), mk("ci-unb", "partial", blockedBy=["a-done"]), mk("ci-plan", "planned", blockedBy=["a-done"]),
                mk("ci-task", "blocked", blockedBy=["a-done"], task="/t/x.md"), mk("ci-chk", "partial", n="x [job ended; no receipt; needs check]"),
                mk("ci-held", "partial", blockedBy=["a-done", "parked"])]
    ci_ids = [i["id"] for i in ci_items if i["id"].startswith("ci-")]
    ci_ctx = {**ctx, "plannable": lambda it: bool(it.get("task")),
              "receipts": {i: {"card": i, "result": "blocked", "tsMs": 5, "summary": "waiting on CI: PR #7"} for i in ci_ids}}
    ci_led = lambda age: {f"{i}:5": {"card": i, "first": (now - 3000) * 1000, "pr": 7, "ci": "pending", "checked": (now - age) * 1000} for i in ci_ids}
    kinds = lambda led: {f["id"]: (f["kind"], f["fix"]) for f in mod.audit(ci_items, {**ci_ctx, "ci_ledger": led})}
    ok(kinds(ci_led(60)) == {"ci-held": ("unclear", "ask")}, f"a watched CI wait: only the parked blocker is asked about: {kinds(ci_led(60))}")
    ok(kinds(ci_led(1800)) == kinds({}) == {
        "ci-unb": ("unblocked", "flow"), "ci-plan": ("unblocked", "flow"), "ci-task": ("unblocked", "plan"), "ci-chk": ("needs-check", "flow"),
        "ci-held": ("unclear", "ask")}, f"a CI wait that nobody watches flows as before: {kinds(ci_led(1800))}")
    # The wiring: the whole program reads ci-wait.json in the default mc-spawn state folder (mc-audit)
    for ledger, want in (({"w1:5": {"first": int(time.time() * 1000), "checked": int(time.time() * 1000), "pr": 7, "ci": "pending"}}, False), ({}, True)):
        with tempfile.TemporaryDirectory(prefix="mc-ci-wiring-") as d:
            os.makedirs(os.path.join(d, ".local/state/mc-spawn")), os.mkdir(os.path.join(d, "receipts"))
            for path, data in (("items.json", {"items": [{"id": "d1", "s": "done", "t": "D", "cts": 1},
                                                       {"id": "w1", "s": "partial", "t": "W", "changed": "2026-01-01 00:00", "cts": 1, "blockedBy": ["d1"], "receipt": "5"}]}),
                               ("running.json", {"jobsOk": True, "jobs": []}), (".local/state/mc-spawn/ci-wait.json", ledger),
                               ("receipts/w1.json", {"card": "w1", "result": "blocked", "tsMs": 5, "summary": "waiting on CI: PR #7"})):
                with open(os.path.join(d, path), "w") as f:
                    json.dump(data, f)
            env = {**{k: v for k, v in os.environ.items() if not k.startswith("MC_")}, "HOME": d, "MC_DIR": d, "MC_ITEMS": os.path.join(d, "items.json"),
                   "OMP_KIT_ENV": os.path.join(d, "none"), "OMP_BOT_ENV": os.path.join(d, "none")}
            r = subprocess.run([sys.executable, "-B", mod.__file__, "--dry-run"], env=env, capture_output=True, text=True, timeout=60)
            ok(r.returncode == 0 and ("NEW unblocked:w1" in r.stdout) == want, f"the whole program, flow expected {want}: {r.stdout[:600]} {r.stderr}")
    ok(mod.sweep_candidates(["f1"], ["f1", "i1", "sq-unb", "held", "boot"], {"held": "r"}, {"sq-unb", "boot"}) == ["f1", "i1"],
       "a queued or boot-gated card in idle.json is not sent to a sweep")
    # Card fm-stuck-states-forensic (c, f): deterministic resume. A card with a task file moves to planned ("plan");
    # without one it still goes to the sweep ("flow"). F8: a past until / an open window ends the wait, also when the
    # only job is a recurring timer. A future until, a closed window, an owner question or a blocker still holds.
    past = "2020-01-01T00:00:00+00:00"
    items2 = [
        mk("d1", "done"),
        mk("p-unb", "partial", blockedBy=["d1"], task="/t/p-unb.md"),
        mk("b-unb", "blocked", blockedBy=["d1"], task="/t/b-unb.md"),                 # blocked, no owner link: moves
        mk("b-unb-q", "blocked", blockedBy=["d1"], task="/t/x.md", q="https://discord.com/channels/1/2/3"),  # owner step
        mk("p-unb-notask", "partial", blockedBy=["d1"]),                              # no task file: sweep as before
        mk("pl-unb", "planned", blockedBy=["d1"], task="/t/pl.md"),                    # mc-autogrind's already
        mk("wait-past", "partial", until=past, task="/t/g.md"),                       # F8
        mk("wait-timer", "partial", until=past, job="x-check.timer", task="/t/gt.md"),  # F8 + unjob (RC10)
        mk("wait-future", "blocked", until="2099-01-01T00:00:00+00:00", task="/t/gf.md"),
        mk("wait-bad", "partial", until="next week", task="/t/gb.md"),                # unreadable: holds
        mk("wait-q", "partial", until=past, q="https://discord.com/channels/1/2/4", task="/t/gq.md"),
        mk("chk2", "partial", n="x [job ended; no receipt; needs check]", task="/t/c.md"),
        mk("ans2", "partial", queued=int((now - 3600) * 1000), task="/t/a.md"),                      # F6 -> plan
        mk("ans-heal", "partial", queued=int((now - 3600) * 1000), task="/t/h.md",
           n="[autogrind: retry cap 1+ h: auto-started 2 times already (needs a person)]"),         # F6 -> flow (R2-m1)
        mk("ans-heal2", "partial", queued=int((now - 3600) * 1000), task="/t/h2.md", n="📨 answered 20:10: Try once more",
           action="Answer the autogrind retry question: try once more, park or drop"),               # the bot's real note
        mk("ans-heal4", "partial", queued=int((now - 3600) * 1000), task="/t/h4.md", n="📨 answered 20:10: yes"),  # ledger only
        mk("ans-heal3", "partial", queued=int((now - 3600) * 1000), task="/t/h3.md", n="📨 answered 20:10: Park it in backlog"),
        mk("ans-heal-new", "partial", queued=int((now - 3600) * 1000), task="/t/hn.md", n="📨 answered 12:30: Clear check: start it",
           action="Answer the autogrind safety check: clear check (start it), keep parked, or drop"),
        mk("ans-heal-legacy", "partial", queued=int((now - 3600) * 1000), task="/t/hl.md", n="📨 answered 12:31: Mistake: start it",
           action="Answer the autogrind skip question: mistake (start it), real (keep parked) or drop"),
        mk("ans-iso", "partial", queued=int((now - 3600) * 1000), task="/t/iso.md",
           n="📨 answered 00:09: Release (outside sandbox)", receipt=str(int((now - 5000) * 1000))),
        mk("unb-iso", "partial", blockedBy=["d1"], task="/t/iso2.md",
           n="waits for host step", receipt=str(int((now - 5000) * 1000))),
        mk("win", "blocked", window="remotevps-deploy", task="/t/w.md"),
    ]
    iso_rec_ts = int((now - 5000) * 1000)
    ctx2 = {**ctx, "spawnq": [], "plannable": lambda it: bool(it.get("task")), "skipheal": {"ans-heal4": {"askedMs": 1}},
            "receipts": {
                "ans-iso": {"card": "ans-iso", "result": "blocked", "tsMs": iso_rec_ts,
                            "summary": "Needs Chief: start outside the job sandbox (mc-spawn --isolate off)"},
                "unb-iso": {"card": "unb-iso", "result": "blocked", "tsMs": iso_rec_ts,
                            "summary": "Needs Chief: start outside the job sandbox (mc-spawn --isolate off)"},
            }}
    k2 = {f["id"]: f for f in mod.audit(items2, ctx2)}
    ok(k2.get("p-unb", {}).get("fix") == "plan", f"partial unblocked with task -> plan: {k2.get('p-unb')}")
    ok(k2.get("b-unb", {}).get("fix") == "plan", f"blocked unblocked -> plan: {k2.get('b-unb')}")
    ok("b-unb-q" not in k2 or k2["b-unb-q"]["fix"] != "plan", "blocked card with an owner question is not planned")
    ok(k2.get("p-unb-notask", {}).get("fix") == "flow", "no task file -> flow (sweep)")
    ok("pl-unb" not in k2, "a planned card with a task file is left to mc-autogrind")
    ok(k2.get("wait-past", {}).get("kind") == "gate-passed" and k2["wait-past"].get("clear_until"), k2.get("wait-past"))
    ok(k2.get("wait-timer", {}).get("unjob") is True, f"timer-only job is unlinked: {k2.get('wait-timer')}")
    ok("wait-future" not in k2, "future until holds")
    ok("wait-bad" not in k2, "unreadable until holds")
    ok("wait-q" not in k2, "owner question holds")
    ok(k2.get("chk2", {}).get("fix") == "plan", "needs-check with task -> plan")
    ok(k2.get("ans2", {}).get("fix") == "plan", f"answered with task -> plan: {k2.get('ans2')}")
    ok(k2.get("ans-heal2", {}).get("fix") == "flow" and k2.get("ans-heal3", {}).get("fix") == "flow",
       f"answered autogrind ask with the bot's note -> flow: {k2.get('ans-heal2')} {k2.get('ans-heal3')}")
    ok(k2.get("ans-heal4", {}).get("fix") == "flow", f"answered card with a skip-heal ledger ask -> flow: {k2.get('ans-heal4')}")
    ok(k2.get("ans-heal", {}).get("fix") == "flow", f"answered autogrind ask -> flow, an agent reads it (R2-m1): {k2.get('ans-heal')}")
    ok(k2.get("ans-heal-new", {}).get("fix") == "flow", f"new safety-check answer -> flow: {k2.get('ans-heal-new')}")
    ok(k2.get("ans-heal-legacy", {}).get("fix") == "flow", f"legacy Mistake answer -> flow: {k2.get('ans-heal-legacy')}")
    ok(bool(mod.AUTOGRIND_ACTION.match("Answer the autogrind safety check: clear check (start it), keep parked, or drop")), "new safety-check action matches")
    ok(bool(mod.AUTOGRIND_ACTION.match("Answer the autogrind skip question: mistake (start it), real (keep parked) or drop")), "legacy skip action matches")
    ok(bool(mod.AUTOGRIND_ANSWER.search("📨 answered 12:30: Clear check: start it")), "new Clear check answer matches")
    ok(bool(mod.AUTOGRIND_ANSWER.search("📨 answered 12:30: Mistake: start it")), "legacy Mistake answer matches")
    ok(bool(mod.AUTOGRIND_ANSWER.search("📨 answered 12:30: Real: keep it parked")), "legacy Real answer matches")
    ok(bool(mod.AUTOGRIND_ANSWER.search("📨 answered 12:30: Keep it parked")), "Keep it parked answer matches")
    ok(k2.get("ans-iso", {}).get("fix") == "flow", f"answered card with isolate-off blocked receipt -> flow, never plan: {k2.get('ans-iso')}")
    ok(k2.get("unb-iso", {}).get("fix") == "flow", f"unblocked card with isolate-off blocked receipt -> flow, never plan: {k2.get('unb-iso')}")
    bk = mod.buckets(items2 + [mk("r1", "running", job="wB:p1"), mk("lost", "partial"), mk("bk2", "backlog", priority="p2"),
                           mk("bk1", "backlog", priority="p1"), mk("w1", "waiting", q="https://discord.com/channels/1/2/9")],
                 list(k2.values()), ctx2, {"bk1": "trading stack (never auto-started)"})
    where = {c["id"]: b for b, cs in bk.items() for c in cs}
    ok(where.get("r1") == "running" and where.get("w1") == "asked" and where.get("bk1") == "gated", where)
    ok(where.get("wait-future") == "gated" and where.get("p-unb") == "moving", where)
    ok(where.get("lost") == "unclassified" and "bk2" not in where, f"unclassified/backlog scope: {where}")
    open_now = mod.mc_gates.service_start_ok(now)
    ok(("win" in k2) == open_now, f"window card moves only while the window is open ({open_now})")
    # 91c5725 F8 + card fix-queued-already-running-limbo: move first, then clear job/wait fields with lock-side CAS
    calls = []
    fake_run = lambda argv, why: calls.append(argv) or (True, "")  # noqa: E731
    f8 = {"id": "w8", "kind": "gate-passed", "clear_until": True, "unjob": True, "seen": {"until": "2026-01-01", "job": "x.timer"}}
    ok(mod.apply_plan(f8, {"id": "w8"}, {}, fake_run, lambda cid: {"until": "2026-01-01", "job": "x.timer"}) == (True, ""), calls)
    ok(calls[0][:3] == ["set", "w8", "planned"]
       and ["field", "w8", "job", "-", "--from", "planned", "--expect", "x.timer"] in calls
       and ["field", "w8", "until", "-", "--from", "planned", "--expect", "2026-01-01"] in calls,
       f"F8 move then CAS clear: {calls}")
    calls.clear()
    mod.apply_plan(f8, {"id": "w8"}, {}, fake_run, lambda cid: {"until": "2027-01-01", "job": "x.timer"})
    ok(not any(c[:3] == ["field", "w8", "until"] for c in calls)
       and ["field", "w8", "job", "-", "--from", "planned", "--expect", "x.timer"] in calls, f"F8 keeps a new until: {calls}")
    calls.clear()
    mod.apply_plan(f8, {"id": "w8"}, {}, fake_run, lambda cid: {"s": "running", "until": "2026-01-01", "job": "x.timer"})
    ok(len(calls) == 1, f"apply_plan refuses field clear when card already moved to running: {calls}")
    calls.clear()
    def bad_get(cid):
        raise ValueError("no json")
    mod.apply_plan(f8, {"id": "w8"}, {}, fake_run, bad_get)
    ok(len(calls) == 1 and calls[0][0] == "set", f"F8 failed mc get keeps the fields: {calls}")
    calls.clear()
    mod.apply_plan(f8, {"id": "w8"}, {}, lambda argv, why: calls.append(argv) or (False, "skipped: card moved"),
               lambda cid: {"until": "2026-01-01", "job": "x.timer"})
    ok(len(calls) == 1, f"F8 failed move clears nothing: {calls}")

    # Card fix-queued-already-running-limbo: F1/F4/F6/F8 plan findings clear stale pane jobs (preserving units)
    items_limbo = [
        mk("done-dep", "done"),
        mk("f4-pane", "partial", job="wB:p46J", task="/t/f4.md",
           n="🧭 needs check (overseer): pane wB:p46J blocked on input 16 min, no receipt"),
        mk("f4-mixed", "partial", job=["wB:p454", "watch.timer"], task="/t/f4m.md",
           n="🧭 needs check (overseer): pane wB:p454 done 28 min, no receipt"),
        mk("f4-unit", "partial", job="watch.timer", task="/t/f4u.md", n="needs check"),
        mk("f1-pane", "partial", blockedBy=["done-dep"], job="wB:p11", task="/t/f1.md"),
        mk("f6-pane", "partial", queued=int((now - 3600) * 1000), job="wB:p12", task="/t/f6.md"),
        mk("f8-pane", "partial", until=past, job="wB:p13", task="/t/f8.md"),
    ]
    old_act = mod.datetime.fromtimestamp(now - 1800).astimezone().isoformat()
    ctx_limbo = {**ctx2, "jobs": [{"id": "wB:p46J", "status": "blocked", "active": old_act}], "services": []}
    kl = {f["id"]: f for f in mod.audit(items_limbo, ctx_limbo)}
    ok(kl.get("f4-pane", {}).get("unjob") is True and kl["f4-pane"].get("seen", {}).get("job") == "wB:p46J",
       f"F4 [reconcile: resume -> planned] flags stale pane job for unlink: {kl.get('f4-pane')}")
    ok(kl.get("f4-mixed", {}).get("unjob") is True and kl["f4-mixed"].get("keep_units") == ["watch.timer"],
       f"F4 mixed [pane, unit] preserves unit tag: {kl.get('f4-mixed')}")
    ok(not kl.get("f4-unit", {}).get("unjob"), f"F4 unit-only job stays intact: {kl.get('f4-unit')}")
    ok(kl.get("f1-pane", {}).get("unjob") is True, f"F1 unblocked clears stale pane job: {kl.get('f1-pane')}")
    ok(kl.get("f6-pane", {}).get("unjob") is True, f"F6 answered clears stale pane job: {kl.get('f6-pane')}")
    ok(kl.get("f8-pane", {}).get("unjob") is True, f"F8 gate-passed clears stale pane job: {kl.get('f8-pane')}")
    calls.clear()
    mod.apply_plan(kl["f4-mixed"], items_limbo[2], {"needs-check": "[reconcile: resume -> planned]"},
               fake_run, lambda cid: {"s": "planned", "job": ["wB:p454", "watch.timer"]})
    ok(["field", "f4-mixed", "job", "watch.timer", "--from", "planned", "--expect", "wB:p454,watch.timer"] in calls,
       f"apply_plan keeps unit tag with lock-side CAS: {calls}")

    # Card boat-auth-audit-circuit-breaker: fail_cause normalizes Boat sandbox IDs
    fc_a = mod.fail_cause({"result": "failed", "summary": "Boat bx_c4c2eme4: omp exited after 4 s: No API key found for antigravity-cli."})
    fc_b = mod.fail_cause({"result": "failed", "summary": "Boat bx_k22bbhry: omp exited after 5 s: No API key found for antigravity-cli."})
    ok(fc_a == fc_b and "bx_#" in fc_a, f"boat sandbox id normalized in fail_cause: {fc_a!r} vs {fc_b!r}")

    # Card boat-auth-audit-circuit-breaker: fleet-auth circuit breaker tests
    fa_now = 1_800_000_000.0
    fa_old_cts = int((fa_now - 20 * 60) * 1000)
    fa_rec_ms = int((fa_now - 12 * 60) * 1000)
    fa_base_ctx = {"now": fa_now, "jobs": [], "item_jobs": {}, "item_units": {}, "services": [], "holds": {},
                   "plannable": lambda it: True, "receipts": {}}
    # Single Boat auth failure does NOT trip breaker (threshold is 2)
    fa_one_items = [{"id": "b1", "s": "partial", "t": "T1", "n": "error: No API key found for antigravity-cli. [needs check]",
                     "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]}]
    fa_one_ctx = dict(fa_base_ctx, receipts={"b1": {"card": "b1", "result": "failed", "host": "boat", "tsMs": fa_rec_ms,
                      "summary": "Boat bx_aaa11111: omp exited after 4 s (< 120 s). error: No API key found for antigravity-cli."}})
    f_one = {f["id"]: f for f in mod.audit(fa_one_items, fa_one_ctx)}
    ok(f_one["b1"]["kind"] == "needs-check" and f_one["b1"]["fix"] == "plan", f"single boat auth failure flows normally: {f_one}")

    # Multiple (2+) rapid Boat auth failures + collateral truncated Boat fast exit + unrelated rig card
    fa_multi_items = [
        {"id": "b1", "s": "partial", "t": "T1", "n": "exited after 4 s [needs check]", "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]},
        {"id": "b2", "s": "partial", "t": "T2", "n": "exited after 5 s [needs check]", "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]},
        {"id": "b3-trunc", "s": "partial", "t": "T3", "n": "Warning: MCP timeout [needs check]", "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]},
        {"id": "rig1", "s": "partial", "t": "Rig", "n": "failed [needs check]", "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]},
    ]
    fa_multi_ctx = dict(fa_base_ctx, receipts={
        "b1": {"card": "b1", "result": "failed", "host": "boat", "tsMs": fa_rec_ms,
               "summary": "Boat bx_aaa11111: omp exited after 4 s (< 120 s) without /tmp/mc-boat-receipt.json (rc=1). error: No API key found for antigravity-cli."},
        "b2": {"card": "b2", "result": "failed", "host": "boat", "tsMs": fa_rec_ms + 1000,
               "summary": "Boat bx_bbb22222: omp exited after 3 s (< 120 s) without /tmp/mc-boat-receipt.json (rc=1). error: No API key found for antigravity-cli."},
        "b3-trunc": {"card": "b3-trunc", "result": "failed", "host": "boat", "tsMs": fa_rec_ms + 2000,
                     "summary": "Boat bx_ccc33333: omp exited after 33 s (< 120 s) without /tmp/mc-boat-receipt.json (rc=1). Last output: Warning: MCP server planetscale not ready"},
        "rig1": {"card": "rig1", "result": "failed", "host": "rig", "tsMs": fa_rec_ms,
                 "summary": "unit test assertion failed"},
    })
    fa_found = mod.audit(fa_multi_items, fa_multi_ctx)
    fa_by_id = {f["id"]: f for f in fa_found}
    ok(fa_by_id["b1"]["fix"] == "fleet-auth-hold" and fa_by_id["b2"]["fix"] == "fleet-auth-hold", f"boat auth cards held: {fa_by_id}")
    ok(fa_by_id["b3-trunc"]["fix"] == "fleet-auth-hold", f"collateral truncated boat fast-exit held: {fa_by_id}")
    ok(fa_by_id["rig1"]["fix"] == "plan", f"unrelated rig card not held by boat breaker: {fa_by_id}")
    fa_bk = mod.buckets(fa_multi_items, fa_found, fa_multi_ctx, {})
    fa_where = {x["id"]: b for b, xs in fa_bk.items() for x in xs}
    ok(fa_where.get("b1") == "gated" and fa_where.get("b3-trunc") == "gated" and fa_where.get("rig1") == "moving",
       f"fleet-auth-hold bucketed as gated: {fa_where}")

    # Auto-reset when cards move to running or have a newer heartbeat past startup window
    fa_rec_items = [dict(x) for x in fa_multi_items]
    fa_rec_items[0]["beat"] = fa_rec_ms + 120_000
    fa_rec_items[1]["s"] = "running"
    det_reset = mod.detect_fleet_auth_crash(fa_rec_items, fa_multi_ctx)
    ok(not det_reset["groups"] and not det_reset["cards"], f"breaker auto-resets after recovery: {det_reset}")

    # Auto-reset when receipts age past FLEET_AUTH_WINDOW_S
    fa_stale_ctx = dict(fa_multi_ctx, now=fa_now + mod.FLEET_AUTH_WINDOW_S + 100)
    ok(not mod.detect_fleet_auth_crash(fa_multi_items, fa_stale_ctx)["groups"], "breaker auto-resets after window")

    # fleet_auth_ask posts ONE deduplicated ask menu with OTHER option and respects dry=True
    fa_posts = []
    fa_grp = mod.detect_fleet_auth_crash(fa_multi_items, fa_multi_ctx)["groups"][0]
    fa_asked = {}
    ok(mod.fleet_auth_ask(fa_grp, True, post_fn=lambda t, c: fa_posts.append((t, c)) or {}, asked=fa_asked) == (True, ""), "dry fleet_auth_ask")
    ok(len(fa_posts) == 0 and not fa_asked, f"dry posts nothing: {fa_posts}")
    ok(mod.fleet_auth_ask(fa_grp, False, post_fn=lambda t, c: fa_posts.append((t, c)) or {"asks": [{"questions": [{"url": "https://d/m/1"}]}]}, asked=fa_asked) == (True, ""), "live fleet_auth_ask")
    ok(len(fa_posts) == 1 and "```ask" in fa_posts[0][0] and mod.OTHER in fa_posts[0][0] and fa_asked.get(fa_grp["key"]) == "https://d/m/1", f"fleet_auth_ask payload: {fa_posts}")
    ok(mod.fleet_auth_ask(fa_grp, False, post_fn=lambda t, c: fa_posts.append((t, c)) or {}, asked=fa_asked) == (True, ""), "deduped fleet_auth_ask")
    ok(len(fa_posts) == 1, f"fleet_auth_ask deduplicated: {len(fa_posts)}")

    # Review MAJOR #1: Boat auth-failing card with done blockedBy refs (unblocked path) is held, not promoted to planned, and does not emit F5 unclear
    fa_bb_items = [
        {"id": "dep-done", "s": "done", "t": "Done dep"},
        {"id": "bb1", "s": "partial", "t": "BB1", "blockedBy": ["dep-done"], "n": "failed [needs check]", "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]},
        {"id": "bb2", "s": "blocked", "t": "BB2", "blockedBy": ["dep-done"], "n": "failed [needs check]", "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]},
    ]
    fa_bb_ctx = dict(fa_base_ctx, receipts={
        "bb1": {"card": "bb1", "result": "failed", "host": "boat", "tsMs": fa_rec_ms,
                "summary": "Antigravity auth bundle uses schema > 8 and `omp auth export` failed (rc=1)"},
        "bb2": {"card": "bb2", "result": "failed", "host": "boat", "tsMs": fa_rec_ms + 500,
                "summary": "Antigravity auth bundle uses schema > 8 and `omp auth export` failed (rc=1)"},
    })
    fa_bb_found = mod.audit(fa_bb_items, fa_bb_ctx)
    fa_bb_kinds = [(f["id"], f["kind"], f["fix"]) for f in fa_bb_found]
    ok(("bb1", "fleet-auth-breaker", "fleet-auth-hold") in fa_bb_kinds and ("bb2", "fleet-auth-breaker", "fleet-auth-hold") in fa_bb_kinds,
       f"done-blocker boat auth cards held: {fa_bb_kinds}")
    ok(not any(f["kind"] in ("unblocked", "unclear") for f in fa_bb_found), f"no unblocked/unclear emitted while held: {fa_bb_kinds}")

    # Review MINOR #2: stale auth error in card note must NOT poison a newer non-auth failed receipt
    fa_stale_note_items = [
        {"id": "sn1", "s": "partial", "t": "SN1", "n": "old error: No API key found for antigravity-cli. [needs check]", "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]},
        {"id": "sn2", "s": "partial", "t": "SN2", "n": "old error: No API key found for antigravity-cli. [needs check]", "cts": fa_old_cts, "hist": [{"by": "manual", "cts": fa_old_cts}]},
    ]
    fa_stale_note_ctx = dict(fa_base_ctx, receipts={
        "sn1": {"card": "sn1", "result": "failed", "host": "boat", "tsMs": fa_rec_ms, "summary": "Boat bx_aaa11111: pytest failed with assertion error"},
        "sn2": {"card": "sn2", "result": "failed", "host": "boat", "tsMs": fa_rec_ms, "summary": "Boat bx_bbb22222: pytest failed with assertion error"},
    })
    ok(not mod.detect_fleet_auth_crash(fa_stale_note_items, fa_stale_note_ctx)["groups"], "stale note must not poison fresh non-auth receipt")

    print(f"mc-audit self-test: {n[0]} checks passed")
    return 0


def _load_target():
    loader = importlib.machinery.SourceFileLoader("mc_audit_selftest_target", _SCRIPT_PATH)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


if __name__ == "__main__":
    sys.exit(run_selftest(_load_target(), _SCRIPT_PATH))
