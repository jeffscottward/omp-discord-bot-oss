"""Extracted self-test suite for kit/bin/mc-autoclear (card arch-f8x9-py-monolith-split, P0-3).

Run standalone: python3 -B kit/bin/test_mc_autoclear_selftest.py
Or via CLI shim: python3 -B kit/bin/mc-autoclear --test
"""
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import time

_HERE = os.path.dirname(os.path.realpath(__file__))
_SCRIPT_PATH = os.path.join(_HERE, "mc-autoclear")


def run_selftest(mod, script_path=None):
    if script_path is None:
        script_path = os.path.realpath(getattr(mod, "__file__", _SCRIPT_PATH))
    now = time.time()
    iso = lambda t: mod.datetime.fromtimestamp(t).astimezone().isoformat()
    files = {os.path.join(mod.WEB, "x/a-status.md"): (now, "# A\nResult: done and live.\n"),
             os.path.join(mod.WEB, "x/b-status.md"): (now, "Result: still running\n")}
    jobs = [{"id": "p1", "tab": "t1", "code": "W", "tabLabel": "🔧 Work", "status": "working", "active": iso(now)},
            {"id": "p2", "code": "IDL", "tabLabel": "💤 Idle", "status": "idle", "active": iso(now - 3600)},
            {"id": "p3", "code": "JUST", "tabLabel": "Just done", "status": "done", "active": iso(now - 60)},
            {"id": "p4", "code": "SIL", "tabLabel": "🤫 Silent", "status": "working", "active": iso(now - 3600)},
            {"id": "p5", "code": "NOACT", "tabLabel": "No data", "status": "working", "active": None}]
    svcs = [{"host": "rig", "unit": "market-watch-slow.service", "state": "running"},
            {"host": "rig", "unit": "kb-ig-daily-retry.service", "state": "waiting"},
            {"host": "remotevps", "unit": "market-watch-leaps-golive.service", "state": "waiting"}]
    q = "https://discord.com/channels/1/2/3"
    ctx = {"jobs": jobs, "jobs_ok": True, "item_jobs": {"w1": ["p1"], "w2": ["p1"]}, "services": svcs, "file": files.get, "now": now,
           "answer": lambda u: ("2", "Start review") if u == q else None, "unit": lambda u: "failed" if u == "bad.timer" else "active"}
    ms = lambda t: int(t * 1000)
    R = lambda card, res, at=now, **k: {"card": card, "result": res, "summary": "built it.", "evidence": ["commit abc"],
                                        "ts": "x", "tsMs": ms(at), "pane": "wB:p1", **k}
    recs = {c: R(c, r) for c, r in (("rc1", "done"), ("rc2", "failed"), ("rc3", "blocked"), ("rc3q", "blocked"),
                                     ("rcT", "done"), ("rcA", "done"), ("rcW", "done"))}
    recs["rc3l"] = R("rc3l", "blocked", q=q)
    recs["rc3s"] = R("rc3s", "blocked", src="https://discord.com/channels/1/2/7")
    recs["rc3b"] = R("rc3b", "blocked", blockedBy=["card-a", "card-b"])
    recs["rc3u"] = R("rc3u", "blocked", until="2026-11-20T16:05-05:00")  # card fm-stuck-states-forensic (b)
    recs["rc3w"] = R("rc3w", "blocked", window="remotevps-deploy")
    recs["rc3x"] = R("rc3x", "blocked", summary="long " * 150, blockedBy=["rc3x", "cyc-b", "card-a", "ghost-z"])
    recs["rc3ql"] = R("rc3ql", "blocked", q=q)
    recs["rcX"] = R("other-card", "done")  # a receipt must name its own card
    recs["rcB"] = R("rcB", "maybe")  # unknown result: ignored
    recs["rcO"] = R("rcO", "done", at=now - 3 * 3600)  # applied 3 h ago, card restarted since
    ctx["receipt"] = recs.get
    base = {"area": "Tools", "changed": "2026-01-01 00:00", "n": ""}
    D = lambda **k: mod.decide({**base, **k}, ctx)
    n = 0
    def ok(cond, msg=""):
        nonlocal n
        n += 1
        assert cond, msg
    a = D(id="r1", s="partial", l="/reports/x/a-status.md"); ok(a[0][0] == "set" and a[0][1][1] == "done", a)
    ctx["l_count"] = {"/reports/x/a-status.md": 2}
    ok(D(id="r1s", s="partial", l="/reports/x/a-status.md") == [], "shared report must not close")
    ctx["l_count"] = {}
    ok(D(id="r1b", s="partial", l="/reports/x/b-status.md") == [])
    ok(D(id="r1c", s="partial", l="/reports/x/a-status.md", changed="2999-01-01 00:00") == [])
    # R2: answered question never stays waiting/open
    a = D(id="r2", s="waiting", q=q); ok(("q", ["r2", "-"]) == a[0][:2] and a[1][1][1] == "partial" and "answered 2" in a[1][1][2], a)
    a = D(id="r2o", s="open", q=q); ok(a[0][0] == "q" and a[1][1][1] == "partial" and "Queued" in a[1][1][2], a)
    a = D(id="w2", s="open", q=q); ok(a[0][0] == "q" and a[1] == ("field", ["w2", "job", "p1"], "R3 job link") and a[2][1][1] == "running", a)
    a = D(id="r2b", s="planned", q=q); ok(len(a) == 1 and a[0][0] == "q", a)
    ok(D(id="r2c", s="waiting", q="https://discord.com/channels/1/2/9") == [])
    ok(D(id="r2d", s="open", q="https://discord.com/channels/1/2/9") == [], "unanswered open question stays open")
    # R18 (card needsyou-no-dead-links): a stale owner action goes once the menu is answered or a job runs the card
    a = D(id="r18a", s="waiting", q=q, action="Answer the open question menu")
    ok(a[-1] == ("action", ["r18a", "-"], "R18 stale owner action (no open menu)") and a[1][1][1] == "partial", f"R18 answered: {a}")
    a = D(id="r18b", s="running", action="Answer the open question menu"); ok(("action", ["r18b", "-"], "R18 stale owner action (no open menu)") in a, f"R18 running: {a}")
    ok(not any(x[0] == "action" for x in D(id="r18c", s="waiting", q="https://discord.com/channels/1/2/9", action="Pick")), "R18 keeps an open menu's action")
    ok(not any(x[0] == "action" for x in D(id="r18d", s="partial", q="https://discord.com/channels/1/2/9", action="Optional: x")), "R18 leaves partial cards with a menu link alone")
    # Card fm-needsyou-dead-link-audit: an owner action without a menu link (q) goes (src only or nothing)
    for st in ("partial", "blocked", "planned", "backlog"):
        a = D(id="r18e", s=st, src="https://discord.com/channels/1/2/9", action=mod.ACT_SRC, n="x")
        ok(("action", ["r18e", "-"], "R18 owner action without a menu link") in a, f"R18 no menu link ({st}): {a}")
    # Card owner-gate-false-positives-1127: an owner errand keeps its action without a menu link.
    a = D(id="r18err", s="backlog", owner=True, action="Download the DNA file")
    ok(not any(x[0] == "action" for x in a), f"R18 owner errand keeps its action: {a}")
    a = D(id="r18tag", s="planned", tags=["owner-manual"], action="Start it by hand")
    ok(not any(x[0] == "action" for x in a), f"R18 owner-manual errand keeps its action: {a}")
    ok(mod.mb_ok({"id": "e9", "s": "backlog", "owner": True, "action": "Download the DNA file"}), "R17 owner errand with action is fine")
    ok(not mod.mb_ok({"id": "e8", "s": "backlog", "owner": True}), "R17 owner errand without action still flagged")
    ok(not any(x[0] == "action" for x in D(id="r18f", s="waiting", action="Pick", n="x")), "R18 leaves waiting cards to R7/R19")
    # R3: live job -> running (job field filled in)
    a = D(id="w1", s="partial"); ok(a[0] == ("field", ["w1", "job", "p1"], "R3 job link") and a[1][1][1] == "running" and "working: 🔧 Work" in a[1][1][2], a)
    ok(D(id="w1", s="partial", n="⏹️ Stopped: owner") == [], "a stopped card with no job is never relinked or promoted (itemJobs)")
    a = D(id="w1", s="waiting", src="https://discord.com/channels/1/2/3"); ok(len(a) == 1 and a[0][1][1] == "waiting" and mod.NOMENU in a[0][1][2], a)  # owner 2026-10-25: waiting needs a menu q
    a = D(id="r8u", s="running", job="kb-ig-daily-retry.timer", n="working: kb-ig-daily-retry.timer. keep this"); ok(a[0][1][2] == f"keep this [{mod.STOPPED}]", a)
    a = D(id="r3x", s="partial", job="market-watch-slow.service", n="working: market-watch-slow.service. keep"); ok(a[0][1][2] == "working: market-watch-slow.service. keep", a)
    a = D(id="r3", s="partial", job="W", n="old"); ok(len(a) == 1 and a[0][1][1] == "running" and a[0][1][2] == "working: 🔧 Work. old", a)
    ok(D(id="r3tab", s="running", job="t1", n="working: 🔧 Work. x") == [], "a tab-id job tag resolves to its live pane")
    a = D(id="r3tp", s="partial", job="t1", n="old"); ok(a and a[0][1][1] == "running", a)
    a = D(id="r3u", s="partial", job="market-watch-slow.service"); ok(a[0][1][1] == "running" and "market-watch-slow.service" in a[0][1][2], a)
    ok(D(id="r3t", s="partial", job="kb-ig-daily-retry.timer") == [], "a waiting timer is queued, not running")
    ok(D(id="r3h", s="partial", job="rig:market-watch-leaps-golive.service")[0][1][2].endswith(f"[{mod.ENDED}]"), "host prefix must match")
    ok(D(id="r3r", s="running", job="W", n="working: 🔧 Work. x") == [], "running card with live job stays")
    a = D(id="r4", s="waiting", n="Proposal ready: /reports/loan/"); ok(a[0][1][1] == "done" and a[1] == ("field", ["r4", "l", "/reports/loan/"], "R4 link"), a)
    # R5 job gone
    a = D(id="r5", s="partial", job="GONE"); ok(mod.ENDED in a[0][1][2] and a[0][1][1] == "partial", a)
    a = D(id="r5r", s="running", job="GONE", n="working: X. y"); ok(a[0][1][1] == "partial" and a[0][1][2] == f"y [{mod.ENDED}]", a)
    ok(D(id="r5b", s="partial", job="IDL") == [])
    ok(D(id="r5c", s="partial", job="GONE", n=f"x [{mod.ENDED}]") == [])
    a = D(id="r5u", s="running", job="GONE"); ok(("field", ["r5u", "job", "-"], "R5 job unlinked") in a, a)
    ok(D(id="r5d", s="partial", job="remotevps:market-watch-leaps-golive.service") == [])
    ctx["run_ms"] = 1000
    ok(D(id="r5n", s="running", job="GONE", cts=2000) == [], "R5 waits when the card changed after the running.json snapshot")
    a = D(id="r5o", s="running", job="GONE", cts=500, n="working: X. y"); ok(a and a[0][1][1] == "partial", a)
    ctx["run_ms"] = 0
    # R13 stop-sync
    a = D(id="r13", s="partial", job="IDL", n="⏹️ Stopped by owner 11-01"); ok(("field", ["r13", "job", "-"], "R13 stopped job unlinked") in a, a)
    a = D(id="r13f", s="planned", job="W", n="⏸️ frozen by dev-freeze-gate"); ok(("field", ["r13f", "job", "-"], "R13 stopped job unlinked") in a, a)
    ok(not any(x[0] == "field" for x in D(id="r13r", s="running", job="W", n="⏹️ Stopped earlier")), "a running card keeps its job")
    a = D(id="r13w", s="partial", job="W", n="⏹️ Stopped: owner"); ok(not any(x[1][1:2] == ["running"] for x in a if x[0] == "set"), ("R3 must not promote a stopped card", a))
    ctx["run_ms"] = 1000
    ok(D(id="r13n", s="partial", job="IDL", n="⏹️ Stopped x", cts=2000) == [], "R13 waits when the card changed after the snapshot")
    ctx["run_ms"] = 0
    # R8 job stopped (+ stallheal/quota_watch dead-zone regression tests)
    a = D(id="r8", s="running", job="IDL", n="working: 💤 Idle. y"); ok(a[0][1][1] == "partial" and a[0][1][2] == f"y [{mod.STOPPED_NR}]", a)
    ok(D(id="r8b", s="running", job="JUST") == [], "a pane active in the last 10 min still counts")
    jobs.extend([
        {"id": "p6", "code": "STALL20", "tabLabel": "Stalled 20m", "status": "idle", "active": iso(now - 20 * 60), "turn": "ended"},
        {"id": "p7", "code": "EXIT20", "tabLabel": "Exited 20m", "status": "done", "active": iso(now - 20 * 60), "turn": "exited"},
        {"id": "p8", "code": "STALL45", "tabLabel": "Stalled 45m", "status": "idle", "active": iso(now - 45 * 60), "turn": "ended"},
    ])
    ok(D(id="r8_stall", s="running", job="STALL20") == [], "R8 holds off during 10-40 min stallheal/quota_watch window for non-exited pane")
    ok(D(id="r8_beat", s="running", job="IDL", beat=ms(now - 20 * 60)) == [], "R8 holds off when recent beat is inside stallheal window")
    a_ex = D(id="r8_exit", s="running", job="EXIT20", n="working: Exited 20m. z")
    ok(a_ex and a_ex[0][1][1] == "partial" and a_ex[0][1][2] == f"z [{mod.STOPPED_NR}]", f"R8 demotes cleanly exited session after 10 min: {a_ex}")
    a_45 = D(id="r8_45", s="running", job="STALL45", n="working: Stalled 45m. z")
    ok(a_45 and a_45[0][1][1] == "partial" and a_45[0][1][2] == f"z [{mod.STOPPED_NR}]"
       and ("field", ["r8_45", "job", "-"], "R8 stopped pane unlinked") in a_45, f"R8 backstops pane past 40 min grace and unlinks job: {a_45}")
    a = D(id="r8t", s="running", job="kb-ig-daily-retry.timer")
    ok(a[0][1][1] == "partial" and a[0][1][2] == f"[{mod.STOPPED}]" and not any(x[0] == "field" for x in a), f"R8 timer keeps job: {a}")
    # Card fix-queued-already-running-limbo: planned cards with live working vs dead/done/blocked/mixed jobs
    jobs.extend([
        {"id": "p_blk16", "code": "BLK16", "tabLabel": "Blocked 16m", "status": "blocked", "active": iso(now - 16 * 60), "turn": "ended"},
        {"id": "p_done5", "code": "DONE5", "tabLabel": "Done 5m", "status": "done", "active": iso(now - 5 * 60), "turn": "ended"},
        {"id": "p_idle2", "code": "IDLE2", "tabLabel": "Idle 2m", "status": "idle", "active": iso(now - 120), "turn": "ended"},
    ])
    a_pl_live = D(id="pl-live", s="planned", job="W", n="reconciled")
    ok(a_pl_live and a_pl_live[0][1][1] == "running" and "working: 🔧 Work" in a_pl_live[0][1][2],
       f"R3 promotes planned card with live working pane to running: {a_pl_live}")
    # Card boat-404-recurs: a job that left Boat waits in the mc-spawn queue as `planned`. Its old pane still works for some
    # seconds; `running` would make the queue drop the new start.
    ctx["moved"] = {("mv", "p1")}
    for job in ("p1", "t1", "W"):
        ok(D(id="mv", s="planned", job=job, n="📥 Queued by mc-spawn: x") == [], f"R3 leaves a card with a moved pane in the queue (job={job})")
    ctx["item_jobs"]["mv"] = ["p1"]
    ok(D(id="mv", s="planned", n="📥 Queued by mc-spawn: x") == [], "a moved pane is not linked as the job again")
    ok(D(id="mv", s="running", job="p1", n="x") == [], "no R5/R8 while mc-spawn starts the job again")
    a = D(id="other", s="planned", job="p1", n="x"); ok(a and a[0][1][1] == "running", f"the pane still counts for another card: {a}")
    del ctx["item_jobs"]["mv"], ctx["moved"]
    # Card autoclear-parked-r20-stale-job: backlog too, because autogrind starts a released backlog card without a move to planned.
    for st in ("planned", "backlog"):
        gone_why, stop_why = f"R5 stale job on {st} card unlinked", f"R8 stale stopped job on {st} card unlinked"
        a = D(id="pl-gone", s=st, job="GONE", n="reconciled [reconcile: resume -> planned]")
        ok(a == [("field", ["pl-gone", "job", "-"], gone_why)], f"R5 unlinks gone pane on {st} card: {a}")
        a = D(id="pl-blk", s=st, job="BLK16", n="overseer blocked 16 min [reconcile: resume -> planned]")
        ok(a == [("field", ["pl-blk", "job", "-"], stop_why)], f"R8 unlinks blocked pane > 10m on {st} card without 40m stall_wait: {a}")
        a = D(id="pl-done", s=st, job="DONE5", n="reconciled")
        ok(a == [("field", ["pl-done", "job", "-"], stop_why)], f"R8 unlinks done pane on {st} card immediately: {a}")
        ok(D(id="pl-idle2", s=st, job="IDLE2") == [], f"{st} card with recently active idle pane is NOT unlinked")
        ok(D(id="pl-unit", s=st, job="kb-ig-daily-retry.timer") == [], f"{st} card with unit/timer keeps job")
        a = D(id="pl-mix", s=st, job=["GONE", "kb-ig-daily-retry.timer"])
        ok(a == [("field", ["pl-mix", "job", "kb-ig-daily-retry.timer"], stop_why)], f"{st} card with mixed [stale pane, timer] preserves timer: {a}")
        a = D(id="pl-stop", s=st, job="GONE", n="⏹️ Stopped by owner")
        ok(len([x for x in a if x[0] == "field" and x[1][1] == "job"]) == 1, f"stopped {st} card emits only one job unlink (R13, no duplicate): {a}")
        ctx["run_ms"] = 1000
        ok(D(id="pl-new", s=st, job="GONE", cts=2000) == [], f"{st} stale-job unlink waits when card changed after snapshot")
        ctx["run_ms"] = 0
    ok(D(id="bl-live", s="backlog", job="W") == [], "a backlog card whose pane works keeps its job and its state")
    a = D(id="bl-silent", s="backlog", job="W", n=f"later [{mod.SILENT}]")
    ok(a == [("set", ["bl-silent", "backlog", "later"], "R12 activity resumed")], f"the silent flag goes when the pane of a backlog card works again: {a}")
    for extra in ({}, {"autostart": "1"}):
        a = D(id="bl-park", s="backlog", job="GONE", parkedBy=q, **extra)
        ok(a == [("field", ["bl-park", "job", "-"], "R5 stale job on backlog card unlinked")], f"parked card {extra}: the ended job goes, nothing else: {a}")
    a_pt_stop = D(id="pt-stop", s="partial", job="GONE", n="⏹️ Stopped by owner")
    ok(len([x for x in a_pt_stop if x[0] == "field" and x[1][1] == "job"]) == 1,
       f"stopped partial card with gone job emits only one job unlink (R13, no R5 duplicate): {a_pt_stop}")
    # Lock-side --expect CAS test on real kit/bin/mc
    import tempfile
    with tempfile.TemporaryDirectory() as td_cas:
        cas_items = os.path.join(td_cas, "items.json")
        json.dump({"items": [{"id": "cas1", "t": "CAS test", "s": "planned", "job": "wB:pNEW", "area": "meta-dev"}]}, open(cas_items, "w"))
        cas_env = {**os.environ, "MC_DIR": td_cas}
        r_miss = subprocess.run([mod.MC, "field", "cas1", "job", "-", "--from", "planned", "--expect", "wB:pOLD"],
                                env=cas_env, capture_output=True, text=True)
        ok(r_miss.returncode == mod.MOVED, f"mc field --expect refuses stale job unlink (rc={r_miss.returncode}): {r_miss.stderr}")
        ok(json.load(open(cas_items))["items"][0].get("job") == "wB:pNEW", "new job preserved on --expect mismatch")
        r_hit = subprocess.run([mod.MC, "field", "cas1", "job", "-", "--from", "planned", "--expect", "wB:pNEW"],
                               env=cas_env, capture_output=True, text=True)
        ok(r_hit.returncode == 0 and "job" not in json.load(open(cas_items))["items"][0],
           f"mc field --expect clears exact matched job: rc={r_hit.returncode} {r_hit.stderr}")
    ctx["jobs_ok"] = False
    ok(D(id="r8x", s="running", job="GONE") == [], "no job decisions when running.json is stale")
    ctx["jobs_ok"] = True
    # R6 units
    a = D(id="r6", s="partial", t="watch bad.timer"); ok(a[0][1][2] == "⟨unit bad.timer: failed⟩", a)
    ok(D(id="r6b", s="partial", t="watch bad.timer", n="⟨unit bad.timer: failed⟩") == [])
    a = D(id="r6c", s="partial", t="watch ok.timer", n="x ⟨unit ok.timer: failed⟩"); ok(a[0][1][2] == "x", a)
    # Owner 2026-10-31: trading cards get the same decisions as any other card; time gates and done cards untouched
    ok(D(id="t1", s="waiting", area="Trading", q=q) == D(id="t1", s="waiting", area="ops", q=q))
    t3 = D(id="t3", s="partial", area="Trading", job="GONE", src="https://discord.com/channels/1/2/3")
    ok(t3 and t3 == D(id="t3", s="partial", area="ops", job="GONE", src="https://discord.com/channels/1/2/3"), t3)
    ok(D(id="t4", s="partial", until="2099-01-01T00:00:00Z", job="GONE") == [], "a time gate is never touched")
    ok(D(id="t4p", s="partial", until="2020-01-01T00:00:00Z", job="GONE") != [] and D(id="t4d", s="partial", until="2020-01-01", job="GONE") != [], "a past time gate (ISO or date-only) is handled like any card")
    ok(D(id="d1", s="done", q=q) == [])
    # R19 dead owner link (card needs-you-state-e2e)
    ctx19 = {**ctx, "live_ids": {"5"}, "deadq": {}, "now": 1000.0}
    w19 = {**base, "id": "d1", "s": "waiting", "q": "https://discord.com/channels/1/2/9", "action": mod.ACT_Q, "n": "x"}
    ok(not [x for x in mod.decide(w19, ctx19) if "R19" in x[2]], "R19 grace: nothing in the first 10 min")
    ctx19["now"] = 1000.0 + mod.DEADQ_S + 1
    a19 = mod.decide(w19, ctx19)
    ok(any(x[0] == "set" and x[1][1] == "partial" and mod.CHECK_FLAG in x[1][2] for x in a19) and any(x[0] == "q" and x[1][1] == "-" for x in a19)
       and any(x[0] == "action" for x in a19), a19)
    ok(not [x for x in mod.decide({**w19, "id": "d2", "q": "https://discord.com/channels/1/2/5"}, {**ctx19, "deadq": {"d2|5": 0}}) if "R19" in x[2]], "R19: a live q stays")
    ok(not [x for x in mod.decide(w19, {**ctx19, "live_ids": None}) if "R19" in x[2]], "R19: unknown steps -> no change")
    # Card needsyou-catch-all-questions: a named owner step stays in its owner state with its action (R18, R19).
    for st in ("waiting", "open", "blocked"):
        for qq in ("", "https://discord.com/channels/1/2/9"):
            step = {**base, "id": "st1", "s": st, "q": qq, "action": "Pay the invoice", "n": "x"}
            got = mod.decide(step, {**ctx19, "deadq": {"st1|9": 0}, "now": 9e9})
            ok(not any(x[0] == "action" or (x[0] == "set" and x[1][1] != st) for x in got), f"owner step kept ({st}, q={qq!r}): {got}")
    # R19 blocked cards with dead q (alone -> partial; with real open blocker -> only dead q/menu action dropped)
    ctx19b = {**ctx, "live_ids": {"5"}, "deadq": {}, "now": 2000.0, "items": [{"id": "dep-open", "s": "running"}]}
    b19_only = {**base, "id": "b19a", "s": "blocked", "q": "https://discord.com/channels/1/2/9", "action": mod.ACT_Q, "n": "x"}
    ok(not [x for x in mod.decide(b19_only, ctx19b) if "R19" in x[2]], "R19 blocked grace: nothing in first 10 min")
    ctx19b["now"] = 2000.0 + mod.DEADQ_S + 1
    a19b = mod.decide(b19_only, ctx19b)
    ok(any(x[0] == "set" and x[1][1] == "partial" and mod.CHECK_FLAG in x[1][2] for x in a19b)
       and any(x[0] == "q" and x[1][1] == "-" for x in a19b)
       and any(x[0] == "action" and x[1][1] == "-" for x in a19b), f"R19 clears dead-q-only blocked card: {a19b}")
    b19_ext = {**base, "id": "b19b", "s": "blocked", "q": "https://discord.com/channels/1/2/9", "action": mod.ACT_Q, "blockedBy": ["ext:remotevps"], "n": "x"}
    ctx19b["deadq"] = {"b19b|9": 2000.0}
    a19e = mod.decide(b19_ext, ctx19b)
    ok(not any(x[0] == "set" for x in a19e) and ("q", ["b19b", "-"], "R19 dead owner link") in a19e
       and any(x[0] == "action" and x[1][1] == "-" for x in a19e), f"R19 drops only dead q on ext-blocked card: {a19e}")
    # R19 unit-down cards: respected for 60 min (unitheal window), then backstopped by R19 so they cannot stick forever
    ctx19u = {**ctx, "live_ids": {"5"}, "deadq": {}, "now": 3000.0}
    u19 = {**base, "id": "u19a", "s": "waiting", "tags": ["unit-down"], "q": "https://discord.com/channels/1/2/9", "action": mod.ACT_Q, "n": "unit down"}
    ok(not [x for x in mod.decide(u19, ctx19u) if "R19" in x[2]], "R19 unit-down: records first seen")
    ctx19u["now"] = 3000.0 + mod.DEADQ_S + 60  # 11 min: inside unitheal's 60-min window
    ok(not [x for x in mod.decide(u19, ctx19u) if "R19" in x[2]], "R19 unit-down: yields to unitheal inside 60 min")
    ctx19u["now"] = 3000.0 + mod.DEADQ_UNIT_DOWN_S + 1  # > 60 min: backstop fires
    a19u = mod.decide(u19, ctx19u)
    ok(any(x[0] == "set" and x[1][1] == "partial" and mod.CHECK_FLAG in x[1][2] for x in a19u)
       and any(x[0] == "q" and x[1][1] == "-" for x in a19u), f"R19 unit-down backstop after 60 min: {a19u}")
    # R7 links
    a = D(id="n1", s="waiting", area="Trading"); ok(a[0][0] == "set" and mod.NOLINK in a[0][1][2], a)
    a = D(id="n5", s="waiting", n="keep me"); ok(a[0][1][2] == "keep me " + mod.NOLINK, a)
    ok(D(id="n6", s="waiting", n="keep me " + mod.NOLINK) == [])
    ok(mod.NOMENU in D(id="n2", s="waiting", src="https://discord.com/channels/1/2/4")[0][1][2])
    a = D(id="n3", s="blocked", src="https://discord.com/channels/1/2/3", n="y " + mod.NOLINK); ok(a[0][1][2] == "y", a)
    a = D(id="n4", s="planned", owner=True); ok(mod.NOLINK in a[0][1][2], a)
    a = D(id="o1", s="open", src="https://discord.com/channels/1/2/3", n="q?"); ok(a[0][1][2] == "q? " + mod.NOQ, a)
    a = D(id="o2", s="partial", src="https://discord.com/channels/1/2/3", n="q? " + mod.NOQ); ok(a[0][1][2] == "q?", a)
    ok(D(id="o3", s="open", q="https://discord.com/channels/1/2/9") == [])
    a = D(id="o4", s="open", area="Trading", src="https://discord.com/channels/1/2/3"); ok(a[0][0] == "set" and mod.NOQ in a[0][1][2], a)
    ok(mod.parse_answer("❓ Q\n1️⃣ Keep **⭐ (Recommended)**\n2️⃣ Start review\n\n✅ **2**") == ("2", "Start review"))
    ok(mod.parse_answer("❓ Q\n1️⃣ Yes\n2️⃣ Later\n\n✅ ✏️ *already answered*") == ("Other", "already answered"), "typed Other answer counts")
    ok(not mod.msg_link("https://discord.com/channels/1/2") and mod.msg_link("https://discord.com/channels/1/2/3"), "a bare channel URL is not an owner link")
    ok(mod.parse_answer("❓ Q\n1️⃣ a\n2️⃣ b") is None)
    ok(mod.unit_key("remotevps:X.timer") == ("remotevps", "x") and mod.unit_key("kb-a.service") == (None, "kb-a"))
    # R9 queued: never back to waiting/open/blocked (stale read before the bot's mc set partial)
    ok(D(id="q1", s="waiting", queued="1", n="x") == [], "R7 must not re-set a queued card to waiting")
    ok(D(id="q2", s="open", queued="1", src="https://discord.com/channels/1/2/3") == [], "R7 must not re-set a queued card to open")
    ok(D(id="q3", s="blocked", queued="1", t="watch bad.timer") == [], "R6 must not re-set a queued card to blocked")
    a = D(id="q4", s="waiting", queued="1", q=q); ok(a[0][0] == "q" and a[1][1][1] == "partial", a)
    a = D(id="w1", s="partial", queued="1"); ok(a[1][1][1] == "running", "a live job may still take a queued card")
    a = D(id="q5", s="partial", queued="1", t="watch bad.timer"); ok(a[0][1][1] == "partial", a)
    # R10 idle list (pure idle_scan)
    old, recent = "2026-01-01 00:00", mod.datetime.fromtimestamp(now - 3600).strftime("%Y-%m-%d %H:%M")
    P = lambda **k: {"area": "Tools", "s": "partial", "changed": old, "n": "", **k}
    its = [P(id="i1"), P(id="i2a", by="autoclear", cts=now * 1000), P(id="i2m", by="manual", cts=now * 1000),
           P(id="i3", changed=recent), {"id": "open1", "s": "planned"}, {"id": "done1", "s": "done"},
           P(id="i4o", blockedBy="open1"), P(id="i4d", blockedBy=["done1"]), P(id="i4u", blockedBy="no-such-card"),
           P(id="i5t", job="kb-ig-daily-retry.timer"), P(id="i5r", job="market-watch-slow.service"),
           P(id="i5i", job="IDL"), P(id="i5g", job="GONE"), P(id="i5j", job="JUST"), P(id="w1"),
           P(id="i5h", job="rig:market-watch-leaps-golive.service"), P(id="i5q", job="remotevps:market-watch-leaps-golive.timer"),
           P(id="i6", area="Trading"), P(id="i6g", area="trading", t="LEAPS go-live"), P(id="i7", s="running"), P(id="i8", queued="1"),
           P(id="i9h"), P(id="i9g", until="2099-01-01T00:00:00Z")]
    ctx["holds"] = {"i9h": "owner review"}
    idl, skp = mod.idle_scan(its, ctx)
    ok(D(id="i9h", s="running", job="GONE") == [], "a held card is never edited")
    ctx.pop("holds")
    got, sk = {i["id"] for i in idl}, {s["id"] for s in skp}
    ok(got == {"i1", "i2a", "i4d", "i4u", "i5i", "i5g", "i5h", "i8", "i6", "i6g"}, sorted(got))
    ok(sk == {"i4o", "i9h", "i9g"}, sorted(sk))
    ok(all(i["mark"] == "⏳ idle" and i["idleH"] > 2 for i in idl), idl)
    ms = lambda t: int(t * 1000)
    its2 = [P(id="h1", changed=recent, hist=[{"by": "pane:x", "cts": ms(now - 3 * 3600)}, {"by": "autoclear", "cts": ms(now - 60)}]),
            P(id="h2", hist=[{"by": "manual", "cts": ms(now - 3600)}, {"by": "autoclear", "cts": ms(now - 60)}]),
            P(id="h3", changed=recent, hist=[{"by": "autoclear", "cts": ms(now - 5 * 3600)}, {"by": "autoclear", "cts": ms(now - 60)}])]
    got2 = {i["id"] for i in mod.idle_scan(its2, ctx)[0]}
    ok(got2 == {"h1", "h3"}, f"only autoclear wrote recently -> still idle: {sorted(got2)}")
    # R10 + Desktop Medic (card audit-medic-failed-restart): the 2 h sweep never starts an incident that ended with a failed receipt
    med = {"tags": ["desktop-medic", "machines"], "n": "🧾 Receipt failed (12-30 07:55): not repaired. [needs check]"}
    its_m = [P(id="medic-mac-crash-a", **med), P(id="medic-mac-crash-b", **{**med, "n": "x [job ended; no receipt; needs check]"}),
             P(id="medic-mac-crash-c", **med), P(id="medic-mac-crash-d", **med, queued="1"), P(id="fix-medic", **med),
             P(id="medic-mac-crash-e", **{**med, "n": "📥 mc-spawn queue: the queued start failed 3 times; left the queue; needs check"}),
             P(id="medic-mac-crash-f", **{**med, "n": "⛔ mc-spawn could not start the job: the disk is low"}),
             P(id="medic-mac-crash-g", **{**med, "n": "⛔ External: the vendor has the fix. " + med["n"]}, until="2026-01-01"),  # its wait is over
             P(id="medic-mac-crash-h", **med, until="2099-01-01")]
    recs_m = {i["id"]: {"card": i["id"], "result": "blocked" if i["id"].endswith("-c") else "failed", "tsMs": 5, "summary": "x"} for i in its_m}
    idl_m, skp_m = mod.idle_scan(its_m, {**ctx, "receipt": recs_m.get})
    ok({i["id"] for i in idl_m} == {"medic-mac-crash-b", "medic-mac-crash-c", "medic-mac-crash-d", "medic-mac-crash-e", "medic-mac-crash-f", "medic-mac-crash-g", "fix-medic"}
       and [s for s in skp_m if s["id"] != "medic-mac-crash-h"] == [{"id": "medic-mac-crash-a", "reason": mod.mc_gates.MEDIC_ENDED}], f"R10 Desktop Medic: idle={idl_m} skipped={skp_m}")
    # R10 + mc-spawn queue (card fm-spawnq-not-idle): a queued card is not idle; the same card without an entry is
    import tempfile
    with tempfile.TemporaryDirectory(prefix="mc-autoclear-sq-") as td:
        qf = os.path.join(td, "queued.jsonl")
        with open(qf, "w", encoding="utf-8") as f:
            f.write("\n".join([json.dumps({"id": "a", "stack": "kb", "card": "x"}), "{bad", "[1]",
                               *(json.dumps({"id": c, "stack": "vertex", "card": c}) for c in ("sq1", "sq2", "sq-run", "sq-done")),
                               json.dumps({"id": "nocard", "stack": "vertex"}), ""]))
        sq = mod.spawn_queue(qf)
        ok(sq.get("sq1") == {"stack": "vertex", "position": 1} and sq["sq-done"]["position"] == 4 and sq["x"]["position"] == 1, sq)
        with open(os.path.join(td, "bad.jsonl"), "wb") as f:
            f.write(b"\xff\xfe\x00junk\n" + b"[" * 200000 + b"\n" + json.dumps({"id": "g", "card": "good"}).encode() + b"\n")
        ok(mod.spawn_queue(os.path.join(td, "missing.jsonl")) == {} and mod.spawn_queue(td) == {}, "missing file or a directory = empty queue")
        ok(mod.spawn_queue(os.path.join(td, "bad.jsonl")) == {"good": {"stack": "chief", "position": 1}},
           "bad bytes or a too-deep line lose only that line")
    its4 = [P(id="sq1", blockedBy=["done1"]), P(id="sq2", n="x [job ended; no receipt; needs check]"), P(id="nq1", blockedBy=["done1"]),
            P(id="sq-run", s="running"), {"id": "sq-done", "s": "done"}, {"id": "done1", "s": "done"}]
    idl4, skp4 = mod.idle_scan(its4, {**ctx, "spawnq": sq})
    ok({i["id"] for i in idl4} == {"nq1"}, f"queued partial cards are not idle: {sorted(i['id'] for i in idl4)}")
    ok({s["id"]: s["reason"] for s in skp4} == {"sq1": "waits in mc-spawn queue (stack vertex, position 1)",
                                                "sq2": "waits in mc-spawn queue (stack vertex, position 2)"}, skp4)
    ok({i["id"] for i in mod.idle_scan(its4, {**ctx, "spawnq": {}})[0]} == {"sq1", "sq2", "nq1"}, "no queue entry: the same cards are idle")
    # R10 + CI wait (card idle-skip-ci-wait): a card is not idle while mc-spawn ci_watch watches its CI
    ci_now = 1798458993  # 2026-12-28 06:56:33 -0500, the second needless sweep of mac-takes-file-jobs
    ago = lambda s: (ci_now - s) * 1000
    ci_rec = {"card": "ci1", "result": "blocked", "tsMs": 1798458154132, "summary": "waiting on CI: PR #365, run https://x/-/pipelines/3646"}
    ci_led = {"card": "ci1", "first": 1798458185617, "pr": 365, "ci": "pending", "detail": "MR pipeline 3646 pending", "checked": ago(60)}

    def ci_scan(led=None, rec=None, key="ci1:1798458154132", ledger=None, **card):
        c = {**ctx, "now": ci_now, "receipt": lambda i: {**ci_rec, **(rec or {})} if i == "ci1" else None,
             "ci_ledger": {key: {**ci_led, **(led or {})}} if ledger is None else ledger}
        idl_, skp_ = mod.idle_scan([P(id="ci1", **card), P(id="ci2"), {"id": "open1", "s": "planned"}], c)
        ok("ci2" in {i["id"] for i in idl_}, "a card without a CI wait stays idle")
        return "idle" if "ci1" in {i["id"] for i in idl_} else next(s["reason"] for s in skp_ if s["id"] == "ci1")

    for why, led in {
            "read 1 min ago": {}, "read 29:59 min ago": {"checked": ago(1799)}, "one failed read": {"ci": "unknown", "stuck": ago(3599)},
            "readable again after an alert": {"alertedStuck": 1}, "11:59:59 h old": {"first": ago(43199)},
            "an old wait whose blockers ended lately": {"first": ago(9 * 86400), "heldAt": ago(43199)}}.items():
        ok(ci_scan(led=led) == "waits on CI of PR #365", f"R10 CI wait, {why}: skipped, got {ci_scan(led=led)}")
    ok(ci_scan(blockedBy="open1") == "blocked by open1", "an open blocker keeps its own reason")
    for why, kw in {
            "stale read": {"led": {"checked": ago(1800)}}, "never read": {"led": {"checked": None}},
            "a read in the future": {"led": {"checked": ago(-1800)}}, "bad read time": {"led": {"checked": "x"}},
            "no PR to watch": {"led": {"cannot": 1}}, "no checks for 1 h": {"led": {"stuck": ago(3600)}},
            "unreadable for 1 h": {"led": {"ci": "unknown", "stuck": ago(3600)}}, "hangs for 12 h": {"led": {"first": ago(43200)}},
            "finished without a resume": {"led": {"ci": "green"}}, "ended by hand": {"led": {"ciDone": 1}},
            "record of an older receipt": {"key": "ci1:1"}, "no record": {"ledger": {}}, "bad record": {"ledger": {"ci1:1798458154132": "x"}},
            "receipt is not blocked": {"rec": {"result": "failed"}}, "owner answer not taken": {"queued": "1"}}.items():
        ok(ci_scan(**kw) == "idle", f"R10 CI wait, {why}: the card is idle")
    with tempfile.TemporaryDirectory(prefix="mc-autoclear-ci-") as td:
        for name, raw, want in (("good", json.dumps({"a:1": ci_led}).encode(), {"a:1": ci_led}), ("bad", b"{bad", {}), ("bytes", b"\xff\xfe", {}),
                                ("list", b"[1]", {}), ("deep", b"[" * 200000, {})):
            with open(os.path.join(td, name), "wb") as f:
                f.write(raw)
            ok(mod.mc_gates.ci_ledger(os.path.join(td, name)) == want, f"CI ledger file: {name}")
        ok(mod.mc_gates.ci_ledger(os.path.join(td, "missing")) == {} and mod.mc_gates.ci_ledger(td) == {}, "missing ledger or a directory = no CI waits")
    # The wiring: the whole program reads ci-wait.json in the default mc-spawn state folder (mc-autoclear)
    for ledger, want in (({"w1:5": {"first": int(time.time() * 1000), "checked": int(time.time() * 1000), "pr": 7, "ci": "pending"}}, ([], ["waits on CI of PR #7"])), ({}, (["w1"], []))):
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
            r = subprocess.run([sys.executable, "-B", "-c", "import importlib.machinery as m, importlib.util as u, sys; l = m.SourceFileLoader('fa', sys.argv[1]); "
                                "mod = u.module_from_spec(u.spec_from_loader('fa', l)); l.exec_module(mod); mod.main(False)", script_path], env=env, capture_output=True, text=True, timeout=60)
            ok(r.returncode == 0, r.stderr)
            with open(os.path.join(d, "idle.json")) as f:
                got_w = json.load(f)
            ok(([i["id"] for i in got_w["items"]], [i["reason"] for i in got_w["skipped"]]) == want, f"idle.json of the whole program: {got_w}")
    # R11 receipts (Orca #3)
    a = D(id="rc1", s="running", job="W", n="working: 🔧 Work. x")
    ok(a[0][0] == "set" and a[0][1][1] == "done" and a[0][1][2].startswith("🧾 Receipt done (") and "pane wB:p1): built it. Evidence: commit abc." in a[0][1][2], a)
    ok(a[1][0] == "append-answer" and a[2] == ("field", ["rc1", "receipt", str(ms(now))], "R11 receipt applied") and len(a) == 3, a)
    # card fix-finished-jobs-truncated-link: R11 receipt done never slices a URL mid-string (including right after '.')
    long_url = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/mc-dashboard/-/pipelines/2540"
    dot_pad = "x" * (587 - len("🧾 Receipt done (12-11 10:46): . Evidence: https://omarchy-rig."))
    rec_dot = {"card": "rc1dot", "result": "done", "ts": "2026-12-11T10:46:00-0500", "tsMs": ms(now),
               "summary": dot_pad, "evidence": [long_url], "verified": "tests"}
    a_dot = mod.decide({"id": "rc1dot", "s": "running"}, {**ctx, "receipt": lambda cid: rec_dot if cid == "rc1dot" else None})
    note_dot = a_dot[0][1][2]
    ok("https://omarchy-rig." not in note_dot and "https://omarch" not in note_dot and len(note_dot) <= 588,
       f"R11 receipt done must not slice URL at dot boundary: {note_dot!r}")
    a = D(id="rc1", s="partial", job="W", receipt=str(ms(now)))
    ok(a == [], f"an applied receipt is not applied twice, and R3 does not reopen the card: {a}")
    a = D(id="rc2", s="running", job="W", n="x")
    ok(a[0][1][1] == "partial" and a[0][1][2].endswith("(job was W) [needs check]") and a[0][2] == "R11 receipt failed", a)
    ok(a[1][0] == "field" and a[1][1][1] == "receipt" and a[2] == ("field", ["rc2", "job", "-"], "R11 job ended"), a)
    a = D(id="rc3", s="running", job="W", src="https://discord.com/channels/1/2/3")
    ok(a[0][1][1] == "partial" and a[0][1][2].endswith("[blocked; not an owner step]") and a[2] == ("field", ["rc3", "job", "-"], "R11 job ended"), f"blocked without a link is not an owner step: {a}")
    a = D(id="rc3l", s="running", job="W")
    ok(a[0] == ("q", ["rc3l", q], "R11 receipt link") and a[1][1][1] == "waiting" and "🧾 Receipt blocked" in a[1][1][2] and a[1][1][3:5] == ["--action", mod.ACT_Q], f"blocked-question-surfacing: receipt --q -> waiting + action: {a}")
    a = D(id="rc3s", s="running"); ok(a[0] == ("field", ["rc3s", "src", "https://discord.com/channels/1/2/7"], "R11 receipt link") and a[1][1][1] == "blocked" and len(a[1][1]) == 3 and "no open menu" in a[1][1][2] and len(a) == 3, f"fm-needsyou-dead-link-audit: src-only receipt with no live menu -> blocked, no owner action: {a}")
    ctx["live_ids"] = {"7"}
    a = D(id="rc3s", s="running"); ok(("q", ["rc3s", "https://discord.com/channels/1/2/7"], "R11 receipt link") in a and any(x[0] == "set" and x[1][1] == "waiting" and x[1][3:5] == ["--action", mod.ACT_Q] for x in a), f"src that is a live menu becomes the q: {a}")
    ctx["live_ids"] = None
    # R16 audit (card blocked-question-surfacing): owner-blocked cards without an action reach Needs you.
    a = D(id="bq1", s="blocked", q="https://discord.com/channels/1/2/9", n="waits")
    ok(a == [("set", ["bq1", "waiting", "waits", "--action", mod.ACT_Q], "R16 owner-blocked card to Needs you")], f"R16 q: {a}")
    a = D(id="bq2", s="blocked", src="https://discord.com/channels/1/2/9", n="🧾 Receipt blocked (x): w")
    ok(not any("--action" in x[1] for x in a), f"R16 src that is no live menu: no owner action: {a}")
    ctx["live_ids"] = {"9"}
    a = D(id="bq2", s="blocked", src="https://discord.com/channels/1/2/9", n="🧾 Receipt blocked (x): w")
    ok(a[0] == ("q", ["bq2", "https://discord.com/channels/1/2/9"], "R16 live src menu") and a[1][1][1] == "waiting" and a[1][1][3:] == ["--action", mod.ACT_Q], f"R16 live src: {a}")
    a = D(id="bq3", s="blocked", src="https://discord.com/channels/1/2/9", n="🧾 Receipt blocked (11-26 19:20): Needs Chief: start this card outside the job sandbox (owner approved, answer 2)")
    ok(not any("--action" in x[1] for x in a), f"needsyou-stale-answered: agent-step receipt stays off Needs you: {a}")
    ctx["live_ids"] = None
    a = D(id="bq2a", s="blocked", src="https://discord.com/channels/1/2/9", n="progress post")
    ok(not any(len(x[1]) > 3 and "--action" in x[1] for x in a), f"R16: an alert/progress src never becomes an owner action: {a}")
    a = D(id="r2bl", s="blocked", q=q, src="https://discord.com/channels/1/2/9")
    ok(a[0][0] == "q" and a[1][1][1] == "partial", f"R2: an answered blocked card leaves Needs you: {a}")
    ok(not any(x[0] == "set" for x in D(id="bq3", s="blocked", q="https://discord.com/channels/1/2/9", action="do x")), "R16 keeps an existing action")
    ok(not any(x[1][1:2] == ["waiting"] for x in D(id="bq4", s="blocked", q="https://discord.com/channels/1/2/9", queued="1")), "R16 never moves a queued card")
    ok(not any(x[0] == "set" for x in D(id="bq5", s="blocked", src="https://discord.com/channels/1/2/9", blockedBy=["ext:remotevps"], n="w")), "R16 leaves an ext:-blocked card in Blocked")
    a = D(id="rc3u", s="running")
    ok(a[0] == ("field", ["rc3u", "until", "2026-11-20T16:05-05:00", "--expect", "-"], "R11 receipt until") and a[1][1][1] == "partial"
       and a[1][1][2].endswith("[waits until 2026-11-20T16:05-05:00]"), a)
    # Card infra-autoclear-done-over-until: a new receipt applies while an old until wait is active (early resume).
    FUT = "2099-01-01T00:00:00Z"
    a = D(id="rc1", s="running", job="W", until=FUT)
    ok(a and a[1][1][1] == "done" and a[1][2] == "R11 receipt done", f"done receipt beats an active until: {a}")
    a = D(id="rc2", s="running", job="W", until=FUT)
    ok(a and a[1][1][1] == "partial" and a[1][2] == "R11 receipt failed", f"failed receipt beats an active until: {a}")
    ok(D(id="rc1", s="partial", job="GONE", until=FUT, receipt=str(ms(now))) == [], "an applied receipt leaves the active time gate alone")
    a = D(id="rcT", s="partial", until=FUT, cts=str(ms(now) + 3_600_000))
    ok(a == [("field", ["rcT", "receipt", str(ms(now))], "R11 stale receipt skipped (card changed after it)")], f"a receipt older than the wait never closes the card: {a}")
    a = D(id="rc3u", s="running", until=FUT)
    ok(a[0] == ("field", ["rc3u", "until", "2026-11-20T16:05-05:00", "--expect", FUT], "R11 receipt until"), f"a blocked receipt's own wait replaces the old one: {a}")
    # Review of c4aa047: a wait that was set after the receipt is a newer hold; the later of the two waits stays.
    unt = lambda acts: [x[1][2] for x in acts if x[0] == "field" and x[1][1] == "until"]
    note = lambda acts: next(x[1][2] for x in acts if x[0] == "set")
    a = D(id="rc3u", s="running", until=FUT, cts=ms(now) + 1000)
    ok(unt(a) == [] and note(a).endswith(f"[waits until {FUT}]"), f"a later wait set after the receipt stays: {a}")
    a = D(id="rc3w", s="running", until=FUT, cts=ms(now) + 1000)
    ok(unt(a) == [] and note(a).endswith(f"[waits until {FUT}]"), f"a later wait beats the receipt's window, and the note has no window name: {a}")
    a = D(id="rc3u", s="running", until="garbage", cts=ms(now) + 1000)
    ok(unt(a) == [], f"an unreadable newer wait stays: {a}")
    recs["rc3far"] = R("rc3far", "blocked", until="2099-06-01T00:00:00Z")
    a = D(id="rc3far", s="running", until=FUT, cts=ms(now) + 1000)
    ok(unt(a) == ["2099-06-01T00:00:00Z"], f"the receipt's own later wait wins: {a}")
    a = D(id="rc3u", s="running", t="Gate: Monday", until=FUT, window="market-closed", cts=ms(now) + 1000)
    ok(unt(a) == [] and any(x[1][1] == "window" for x in a if x[0] == "field"), f"a gate card keeps its newer date: {a}")
    recs["rc3qu"] = R("rc3qu", "blocked", q=q, until="2026-11-20T16:05-05:00")
    a = D(id="rc3qu", s="running", until=FUT, cts=ms(now) + 1000)
    ok(unt(a) == ["2026-11-20T16:05-05:00"], f"an owner question ends the newer wait also when the receipt has its own wait: {a}")
    a = D(id="rc2", s="running", until=FUT, cts=ms(now) - 1000)
    ok([x[1][1] for x in a[:3]] == ["until", "partial", "receipt"], f"a failed receipt ends the wait before the card moves: {a}")
    clr = lambda acts, i: ("field", [i, "until", "-", "--expect", FUT], "R11 receipt clears until") in acts
    ok(clr(D(id="rc3b", s="running", until=FUT, cts=ms(now) - 1000), "rc3b"), "a blocked receipt replaces an older wait")
    ok(not clr(D(id="rc3b", s="running", until=FUT, cts=ms(now) + 1000), "rc3b"), "a wait set after the blocked receipt stays")
    a = D(id="rc3l", s="running", until=FUT, cts=ms(now) + 1000)
    ok(clr(a, "rc3l") and any(x[0] == "set" and x[1][1] == "waiting" for x in a), f"an owner question always ends the wait: {a}")
    ok(clr(D(id="rc3l", s="running", until=FUT, queued=ms(now), cts=ms(now) + 1000), "rc3l"), "an owner question that is already answered (queued) ends the wait too")
    ok(not clr(D(id="rc3b", s="running", t="Gate: Monday", until=FUT, cts=ms(now) - 1000), "rc3b"), "a blocked receipt never makes a dated gate card undated")
    ok(clr(D(id="rc1", s="running", until=FUT), "rc1") and clr(D(id="rc2", s="running", until=FUT, cts=ms(now) - 1000), "rc2"), "a done or failed receipt ends the wait")
    ok(not clr(D(id="rc2", s="running", until=FUT, cts=ms(now) + 1000), "rc2"), "a wait set after the failed receipt stays")
    ok(not clr(D(id="rc1", s="running", t="Gate: Monday", until=FUT), "rc1") and not clr(D(id="rc2", s="running", t="Gate: Monday", until=FUT), "rc2"), "a done or failed receipt never makes a dated gate card undated")
    clw = lambda acts, i: ("field", [i, "window", "-", "--expect", "market-closed"], "R11 receipt clears window") in acts
    ok(not clw(D(id="rc3b", s="running", t="Gate: close", window="market-closed"), "rc3b"), "a blocked receipt never makes a window-dated gate card undated")
    a = D(id="rc3u", s="running", t="Gate: close", window="market-closed")
    ok([x[1][1] for x in a[:2]] == ["until", "window"], f"the new until is written before the window goes: {a}")
    ok(clw(a, "rc3u") and clw(D(id="rc3b", s="running", window="market-closed"), "rc3b"), "the receipt's own wait replaces a gate's window; a normal card loses its old window")
    # A run can stop after any write (step timeout). Each write moves cts; the next run must reach the same wait and receipt.
    recs["rc3sw"] = R("rc3sw", "blocked", src="https://discord.com/channels/1/2/7", until="2098-01-01T00:00:00Z")
    late = [1000]  # ms from the receipt to the writes; a late receipt (over 120 s) must survive its own run's writes too
    def write(card, act):
        cmd, args, why = act
        if cmd == "field":
            if "--expect" in args:
                exp = args[args.index("--expect") + 1]
                assert str(card.get(args[1]) or "") == ("" if exp == "-" else exp), f"refused write {act} on {card}"
            card.pop(args[1], None) if args[2] == "-" else card.__setitem__(args[1], args[2])
        elif cmd in ("set", "decisions"):
            card["s"] = args[1] if cmd == "set" else "waiting"
        elif cmd == "q":
            card["q"] = args[1]
        card["cts"] = ms(now) + late[0]
        card["by"] = "autoclear"
        if cmd != "append-answer":  # as kit/bin/mc: every MC_AUTO write of set/field/q/action stamps its reason
            card["auto"] = f"2026-12-27 17:00 {why}"
    def finish(card):
        rms = str(ms(now))
        for _ in range(3):
            if card.get("receipt") == rms:
                break
            for x in D(**card):
                write(card, x)
        # A done card is never read again, so a stop right after `set done` leaves it without the receipt mark (harmless).
        return {k: card.get(k) for k in ("until", "window", "s", "q", "src", *(() if card["s"] == "done" else ("receipt",)))}
    def stops(**card):
        card["cts"] = ms(now) - 1000
        want = finish(dict(card))
        acts = D(**card)
        for k in range(1, len(acts)):
            c = dict(card)
            for x in acts[:k]:
                write(c, x)
            got = finish(c)
            ok(got == want, f"a stop after write {k} of {acts}: {got} != {want}")
        return want
    for late[0] in (1000, 600_000):
        for i in ("rc1", "rc2", "rc3b", "rc3s", "rc3l"):
            ok(stops(id=i, s="running", job="W", until=FUT)["until"] is None, f"{i}: the old wait ends")
        for i in ("rc3sw", "rc3u"):
            ok(stops(id=i, s="running", job="W", until=FUT, window="market-closed")["until"] == recs[i]["until"], f"{i}: the receipt's own wait replaces the old one")
            ok(stops(id=i, s="running", t="Gate: close", window="market-closed")["until"] == recs[i]["until"], f"{i}: a gate card stays dated")
        ok(stops(id="rc3l", s="running", job="W")["s"] == "waiting", "a question receipt whose first write is the link still applies")
        ctx["decisions"] = lambda _r: ["Pick A or B"]
        ok(stops(id="rc1", s="running", job="W")["receipt"] == str(ms(now)), "a decisions menu without a wait applies after a stop too")
        ok(stops(id="rc1", s="running", job="W", until=FUT)["until"] is None, "a decisions menu ends the wait after a stop too")
        ctx.pop("decisions")
    skipped = lambda **k: D(id="rc1", s="running", cts=ms(now) + 600_000, **k)[0][2] == "R11 stale receipt skipped (card changed after it)"
    ok(not skipped(by="autoclear", auto="2026-12-27 17:00 R11 receipt clears until"), "R11's own write never makes the receipt stale")
    ok(skipped(by="autoclear", auto="2026-12-27 17:00 mc-coord") and skipped(by="manual", auto="2026-12-27 17:00 R11 receipt clears until"), "another writer's later change still makes the receipt stale")
    ctx["decisions"] = lambda _r: ["Pick A or B"]
    a = D(id="rc1", s="running", until=FUT)
    ok([x[0] for x in a] == ["field", "decisions", "field"] and clr(a[:1], "rc1") and a[2][1][1] == "receipt", f"a decisions menu ends the wait, so R2 sees the answer: {a}")
    a = D(id="rc1", s="running")
    ok([x[0] for x in a] == ["decisions", "field"], f"no until, nothing to clear: {a}")
    ctx.pop("decisions")
    a = D(id="rc3w", s="running")
    ok(a[0][0] == "field" and a[0][1][:2] == ["rc3w", "until"] and "(remotevps-deploy window)]" in a[1][1][2], a)
    a = D(id="rc3b", s="running")
    ok(a[0] == ("field", ["rc3b", "blockedBy", "card-a,card-b"], "R11 receipt blockedBy") and a[1][1][1] == "partial" and a[1][1][2].endswith("[blocked by card-a, card-b]"), a)
    ctx["items"] = [{"id": "rc3x"}, {"id": "card-a"}, {"id": "cyc-b", "blockedBy": ["rc3x"]}]
    a = D(id="rc3x", s="running"); ctx.pop("items")
    ok(a[0] == ("field", ["rc3x", "blockedBy", "card-a"], "R11 receipt blockedBy") and "[dropped receipt blockedBy: rc3x (is the card itself), cyc-b (closes a cycle" in a[1][1][2] and "ghost-z (not a card)" in a[1][1][2], f"fm-blockedby-sanity: self/cyclic/unknown receipt blockers dropped: {a}")
    a = D(id="rc3q", s="waiting", queued="1", src="https://discord.com/channels/1/2/3"); ok(a[0][1][1] == "partial" and len(a) == 2, f"R9: queued blocked -> partial {a}")
    a = D(id="rc3ql", s="waiting", queued="1"); ok(a[0][1][1] == "partial" and len(a) == 2, f"queued + link -> partial, no link copy {a}")
    a = D(id="rcT", s="running", area="Trading", job="W"); ok(a and a[0][1][1] == "done" and a[0][2] == "R11 receipt done", f"a receipt also closes a trading card (owner 2026-10-22): {a}")
    ok(not mod.skip_card({"id": "x", "area": "tools", "t": "trading tables image-only"}), "title words never skip a card")
    a = D(id="rcT", s="running", area="Trading", job="W", cts=str(ms(now) + 3_600_000)); ok(a == [("field", ["rcT", "receipt", str(ms(now))], "R11 stale receipt skipped (card changed after it)")], f"stale receipt: {a}")
    ok(not mod.skip_card({"id": "x", "area": "Trading", "t": "anything"}), "owner 2026-10-31: area trading is not skipped")
    ok(not mod.skip_card({"id": "gate-fp-fix", "area": "ops", "t": "Normal card"}), "bare gate- id prefix is not skipped")
    ok(mod.skip_card({"id": "x", "gate": True, "area": "ops"}) and mod.skip_card({"id": "x", "t": "Gate: pause"}) and mod.skip_card({"id": "x", "until": "2099-01-01"}), "explicit gates and active time gates are skipped")
    ok(not mod.skip_card({"id": "gate-dated", "t": "Gate: Mon 10-19", "until": "2020-01-01T00:00:00Z"}), "expired dated gate card is not skipped")
    recs["gate-fp-fix"] = R("gate-fp-fix", "done", verified="tests")
    a = D(id="gate-fp-fix", s="running", t="Redesign autogrind FP fix", job="W")
    ok(a and a[0][1][1] == "done" and a[0][2] == "R11 receipt done", f"bare gate- id receives R11 receipt: {a}")
    recs["gate-real"] = R("gate-real", "done", verified="tests")
    ok(D(id="gate-real", s="running", gate=True, job="W") == [], "explicit gate=True card is still skipped by _decide")
    ok(not mod.skip_card({"id": "x", "until": "2020-01-01T00:00:00Z"}) and not mod.skip_card({"id": "x", "until": "2020-01-01"}), "a past time gate expires")
    ok(mod.until_active({"until": "2026-11-08"}, now=1794095999) and not mod.until_active({"until": "2026-11-08"}, now=1794096000) and mod.until_active({"until": "garbage"}), "date-only = midnight UTC (as Date.parse); unreadable holds")
    # receipt --verified level (pstack ledger verdict, 2026-10-25)
    recs["rcV1"] = R("rcV1", "done", verified="tests")
    recs["rcV2"] = R("rcV2", "done", evidence=[])
    recs["rcV3"] = R("rcV3", "done", verified="none")
    recs["rcV4"] = R("rcV4", "done", verified="bogus")
    a = D(id="rcV1", s="running", job="W"); ok(a[0][1][1] == "done" and a[0][1][2].endswith("Evidence: commit abc. Verified: tests.") and "[unverified]" not in a[0][1][2], a)
    a = D(id="rcV2", s="running", job="W"); ok(a[0][1][1] == "done" and a[0][1][2].endswith("[unverified]"), f"no evidence + no level -> unverified, still done: {a}")
    a = D(id="rcV3", s="running", job="W"); ok(a[0][1][1] == "done" and a[0][1][2].endswith("Verified: not verified. [unverified]"), a)
    a = D(id="rcV4", s="running", job="W"); ok(a[0][1][1] == "done" and "Verified:" not in a[0][1][2] and "[unverified]" not in a[0][1][2], f"unknown level ignored: {a}")
    ok(D(id="rcA", s="done") == [], "done cards stay as they are")
    a = D(id="rcW", s="waiting", src="https://discord.com/channels/1/2/3"); ok(a[0][1][1] == "done", f"a done receipt closes a waiting card too: {a}")
    a = D(id="rcX", s="partial", job="W"); ok(a[-1][2] == "R3 job working", f"a receipt for another card is ignored: {a}")
    a = D(id="rcB", s="partial", job="W"); ok(a[-1][2] == "R3 job working", f"unknown result is ignored: {a}")
    a = D(id="rcO", s="partial", job="W", receipt=str(ms(now - 3 * 3600)), hist=[{"by": "run:x", "cts": ms(now - 600)}])
    ok(a[-1][2] == "R3 job working", f"a restarted card (real change after the receipt) may run again: {a}")
    ok(mod.receipt_ms({"ts": "2026-10-19T11:00:00-0400"}) == ms(mod.datetime(2026, 10, 19, 15, 0).replace(tzinfo=__import__("datetime").timezone.utc).timestamp()))
    ok(mod.receipt_ms({"ts": "garbage"}) == 0)
    # R12 heartbeat / silence
    a = D(id="s1", s="running", job="SIL", n="working: 🤫 Silent. z")
    ok(a == [("set", ["s1", "running", f"working: 🤫 Silent. z [{mod.SILENT}]"], "R12 job silent")], a)
    ok(D(id="s1", s="running", job="SIL", n=f"z [{mod.SILENT}]") == [], "flag once")
    ok(D(id="s2", s="running", job="SIL", beat=ms(now - 60)) == [], "a recent mc beat keeps a working pane from being silent")
    ok(D(id="s3", s="running", job="NOACT") == [], "no activity data -> not silent")
    ok(D(id="s4", s="running", job=["SIL", "market-watch-slow.service"]) == [], "a running unit is never silent")
    a = D(id="s5", s="running", job="W", n=f"working: 🔧 Work. z [{mod.SILENT}]")
    ok(a == [("set", ["s5", "running", "working: 🔧 Work. z"], "R12 activity resumed")], a)
    a = D(id="s6", s="partial", job="W", n=f"z [{mod.SILENT}]"); ok(a[-1][1] == ["s6", "running", "working: 🔧 Work. z"], a)
    ok(D(id="s7", s="running", job="IDL", beat=ms(now - 120)) == [], "R8: a recent beat counts as activity")
    ok(D(id="r5o", s="partial", job="GONE", n=f"x [{mod.ENDED_OLD}]") == [], "the old ended mark is not rewritten")
    a = D(id="r5p", s="running", job="GONE", n=f"working: X. y [{mod.SILENT}]"); ok(a[0][1] == ["r5p", "partial", f"y [{mod.ENDED}]"], a)
    its3 = [P(id="b1", job="IDL", beat=ms(now - 60)), P(id="b2", job="IDL", beat=ms(now - 3 * 3600))]
    ok({i["id"] for i in mod.idle_scan(its3, ctx)[0]} == {"b2"}, "R10: a recent beat is activity")
    ok(abs(mod.snapshot_ms({"jobsAt": iso(now - 5), "generated": iso(now)}) - ms(now - 5)) < 2, "R5 uses the pane snapshot time (jobsAt)")
    ok(abs(mod.snapshot_ms({"generated": iso(now)}) - ms(now)) < 2 and mod.snapshot_ms({}) == 0, "R5 falls back to generated, then 0")
    # Owner decisions in a done receipt (card decisions-to-firstmate, 2026-10-28)
    pass  # global bound via mod
    recs["dc1"] = R("dc1", "done"); recs["dc2"] = R("dc2", "done", decisionsNone=True); recs["dc3"] = R("dc3", "done", q=q)
    ctx["decisions"] = lambda r: ["Use R2?"] if r["card"] in ("dc1", "dc2", "dc3") else []
    a = D(id="dc1", s="running"); ok(a[0][0] == "decisions" and a[1][1][1] == "receipt" and len(a) == 2, a)
    ok(D(id="dc2", s="running")[0][1][1] == "done", "--decisions-none closes the card")
    ok(D(id="dc3", s="running")[0][1][1] == "done", "a receipt with --q (menu already posted) closes the card")
    import tempfile
    mod.DECISION_LEDGER = os.path.join(tempfile.mkdtemp(), "l.json")
    posts, calls = [], []
    fake_post = lambda ch, text: (posts.append(text), {"url": "u0", "asks": [{"questions": [{"url": "https://discord.com/channels/1/2/77"}]}]})[1]
    class Rr: returncode = 0; stderr = ""
    fake_run = lambda argv: (calls.append(argv), Rr())[1]
    pass  # global bound via mod
    mod.chief_channel = lambda: "123"
    r1 = mod.apply_decisions({"t": "T"}, "dc1", "n", '["Use R2?"]', post=fake_post, run=fake_run)
    r2 = mod.apply_decisions({"t": "T"}, "dc1", "n", '["Use R2?"]', post=fake_post, run=fake_run)
    ok(r1 == (True, "https://discord.com/channels/1/2/77") and r2 == r1 and len(posts) == 1, (r1, r2, len(posts)))
    ok("```ask" in posts[0] and calls[0] == ["q", "dc1", "https://discord.com/channels/1/2/77"] and calls[1][2] == "waiting", calls)
    calls2 = []
    ok2, u2 = mod.apply_decisions({"t": "x"}, "dc9", "n", json.dumps(["Choose: delete old artifacts?"]),
                              post=lambda ch, text: {"url": "u1", "alreadyAnswered": [{"question": "q", "answer": ["Allow deleting old CI artifacts"], "url": "https://discord.com/channels/1/2/5"}]},
                              run=lambda argv: (calls2.append(argv), subprocess.CompletedProcess(argv, 0, "", ""))[1])
    ok((ok2 and calls2 and calls2[0][:3] == ["set", "dc9", "partial"] and "Allow deleting" in calls2[0][3]), ("already-answered", calls2))
    # Card ux-audit-q: stillOpen links the open menu; decided sets partial cleanly without writing led[h] = "".
    calls_so = []
    ok_so, u_so = mod.apply_decisions({"t": "x"}, "dc-so", "n", json.dumps(["Pick stillOpen?"]),
                                  post=lambda ch, text: {"url": "https://discord.com/channels/1/2/9", "stillOpen": [{"question": "q", "url": "https://discord.com/channels/1/2/79"}]},
                                  run=lambda argv: (calls_so.append(argv), subprocess.CompletedProcess(argv, 0, "", ""))[1])
    ok((ok_so and u_so == "https://discord.com/channels/1/2/79" and calls_so[0] == ["q", "dc-so", "https://discord.com/channels/1/2/79"] and calls_so[1][2] == "waiting"), ("stillOpen", ok_so, u_so, calls_so))
    calls_dec = []
    for _ in range(2):
        ok_dec, u_dec = mod.apply_decisions({"t": "x"}, "dc-dec", "n", json.dumps(["Pick decided?"]),
                                        post=lambda ch, text: {"url": "u2", "decided": [{"setId": "d1", "id": "q1", "question": "q", "choice": "Use recommended", "kind": "pick", "url": "https://discord.com/channels/1/2/81"}]},
                                        run=lambda argv: (calls_dec.append(argv), subprocess.CompletedProcess(argv, 0, "", ""))[1])
        ok((ok_dec and u_dec == "https://discord.com/channels/1/2/81"), ("decided", ok_dec, u_dec))
    ok((len(calls_dec) == 2 and all(c[:3] == ["set", "dc-dec", "partial"] and "Use recommended" in c[3] for c in calls_dec)), ("decided calls", calls_dec))
    # Card needs-you-state-e2e (MR !94 review): a post without a menu is never q and never reposted.
    # 3 consecutive runs = exactly 1 post; each run sets the card partial "needs a check", never q/waiting.
    for case, res in (("no menu", {"url": "https://discord.com/channels/1/2/88"}), ("no url", {})):
        nposts, ncalls, outs = [], [], []
        for _ in range(3):
            outs.append(mod.apply_decisions({"t": "T"}, "dcn", "n", json.dumps([f"Pick {case}?"]), frm="running",
                                        post=lambda ch, text: (nposts.append(text), res)[1],
                                        run=lambda argv: (ncalls.append(argv), subprocess.CompletedProcess(argv, 0, "", ""))[1]))
        h = __import__("mc_decisions").bullets_hash("dcn", [f"Pick {case}?"])
        ok(len(nposts) == 1 and outs == [(True, "")] * 3 and mod.DECISION_STATE[0] == "partial"
           and json.load(open(mod.DECISION_LEDGER)).get(h) == ""
           and ncalls == [["set", "dcn", "partial", "🔧 needs a check (post had no menu)", "--from", "running"]] * 3,
           (f"R11 {case}: 3 runs = 1 post, partial, no q", len(nposts), outs, ncalls))
    gone = []
    okm, _ = mod.apply_decisions({"t": "T"}, "dcm", "n", '["Moved?"]', post=lambda ch, text: {},
                             run=lambda argv: (gone.append(argv), subprocess.CompletedProcess(argv, mod.MOVED, "", "moved"))[1])
    ok(okm == mod.MOVED and len(gone) == 1, ("R11 no menu: a moved card is skipped", okm, gone))
    # R14 boot gate (card fm-boot-gate, 2026-11-02)
    ctx.update(boot_id="BOOT-1", boot_age=7200.0)
    ok(mod.boot_gate({"id": "x"}, ctx) is None and mod.boot_gate({"id": "x", "bootGate": "BOOT-1"}, ctx) == "held", "no gate / same boot")
    ok(D(id="g1", s="partial", bootGate="BOOT-1", job="GONE") == [], "a gated card (same boot) is left alone (no R5 flag)")
    a = D(id="g2", s="partial", bootGate="BOOT-0"); ok(a == [("field", ["g2", "bootGate", "-"], "R14 boot gate passed (rebooted)")], f"new boot clears the gate: {a}")
    a = D(id="g2n", s="partial", bootGate="BOOT-0", n=f"x [{mod.ENDED}]", job="GONE"); ok(a and a[0][1][1] == "bootGate", "passed gate is cleared first; the card flows from the next pass")
    recs["g3"] = R("g3", "done")
    a = D(id="g3", s="partial", bootGate="BOOT-1"); ok(a and a[0][1][1] == "done" and a[0][2] == "R11 receipt done", f"a receipt applies while gated: {a}")
    recs["g3f"] = R("g3f", "failed")
    a = D(id="g3f", s="partial", bootGate="BOOT-1"); ok(a and a[0][1][1] == "partial" and "[needs check]" in a[0][1][2], f"a failed receipt applies while gated: {a}")
    gits = [P(id="gi1", bootGate="BOOT-1"), P(id="gi2", bootGate="BOOT-0"), P(id="gi3")]
    idl, skp = mod.idle_scan(gits, ctx)
    ok({i["id"] for i in idl} == {"gi2", "gi3"}, f"same boot -> not idle; new boot -> idle again: {sorted(i['id'] for i in idl)}")
    ok({"id": "gi1", "reason": "waits for next boot (boot gate)"} in skp, skp)
    ctx["boot_age"] = 60.0  # rebooted 1 min ago: the boot check may still write its receipt
    ok(D(id="g4", s="partial", bootGate="BOOT-0") == [] and "gi2" not in {i["id"] for i in mod.idle_scan(gits, ctx)[0]}, "a young new boot keeps the gate")
    ctx.update(boot_id="", boot_age=7200.0)  # boot id unreadable: never clear a gate by mistake
    ok(D(id="g5", s="partial", bootGate="BOOT-0") == [] and mod.boot_gate({"bootGate": "BOOT-0"}, ctx) == "held", "unknown boot keeps the gate")
    # R15 blocker done (card mq-blocked-reason-full)
    ctx["items"] = [{"id": "bd-a", "s": "done"}, {"id": "bd-b", "s": "done"}, {"id": "bd-o", "s": "running"}]
    a = D(id="bd1", s="partial", blockedBy=["bd-a", "bd-b"], n="🧾 Receipt blocked (11-03 10:00): waits. [blocked by bd-a, bd-b]")
    ok(a == [("set", ["bd1", "partial", "🧾 Receipt blocked (11-03 10:00): waits. [blocker done; needs check]"], "R15 blocker done")], f"R15 all blockers done: {a}")
    a = D(id="bd2", s="partial", blockedBy="bd-a,bd-o", n="x [blocked by bd-a, bd-o]")
    ok(not any(x[2] == "R15 blocker done" for x in a), f"R15 one blocker open: {a}")
    a = D(id="bd3", s="partial", blockedBy=["bd-a", "ghost"], n="x [blocked by bd-a, ghost]")
    ok(not any(x[2] == "R15 blocker done" for x in a), f"R15 unknown blocker is not done: {a}")
    a = D(id="bd4", s="partial", blockedBy=["bd-a"], n="x [blocker done; needs check]")
    ok(not any(x[2] == "R15 blocker done" for x in a), f"R15 idempotent: {a}")
    a = D(id="bd5", s="partial", blockedBy=["bd-a"], n="y" * 700 + " [blocked by bd-a]")
    ok(a[0][1][2].endswith(" [blocker done; needs check]") and len(a[0][1][2]) <= 600, f"R15 long note keeps the flag: {len(a[0][1][2])}")
    # R15 orphan-PR retarget (card autoclear-retarget-blockedby-to-orphan-pr): done blocker whose PR/MR is owned by
    # an active orphan-pr-* card retargets blockedBy + note instead of firing R15 blocker done.
    mr257 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/257"
    ctx["items"] = [
        {"id": "bd-mr", "s": "done", "l": mr257},
        {"id": "orphan-pr-omp-discord-bot-257", "s": "planned", "l": mr257,
         "t": "Finish PR #257 (omp-discord-bot): left open after card bd-mr ended"},
        {"id": "bd-clean", "s": "done"},
        {"id": "dep-p", "s": "partial", "blockedBy": "bd-mr", "n": "🧾 Receipt blocked: waits. [blocked by bd-mr]"},
        {"id": "dep-stale", "s": "partial", "blockedBy": "bd-mr", "n": "🧾 Receipt blocked: waits. [blocker done; needs check]"},
        {"id": "dep-plan", "s": "planned", "blockedBy": ["bd-mr", "bd-clean"], "n": "planned card"},
        {"id": "dep-r11", "s": "running", "n": "working"},
    ]
    a = D(**ctx["items"][3])
    ok(len(a) == 2 and a[0][:2] == ("field", ["dep-p", "blockedBy", "orphan-pr-omp-discord-bot-257"])
       and a[1][:2] == ("set", ["dep-p", "partial", "🧾 Receipt blocked: waits. [blocked by orphan-pr-omp-discord-bot-257]"])
       and a[0][2].startswith("R15 retarget"), f"R15 retarget partial before blocker done: {a}")
    a = D(**ctx["items"][4])
    ok(len(a) == 2 and a[0][:2] == ("field", ["dep-stale", "blockedBy", "orphan-pr-omp-discord-bot-257"])
       and a[1][:2] == ("set", ["dep-stale", "partial", "🧾 Receipt blocked: waits. [blocked by orphan-pr-omp-discord-bot-257]"]),
       f"R15 retarget recovers premature blocker-done marker: {a}")
    a = D(**ctx["items"][5])
    ok(len(a) == 1 and a[0][:2] == ("field", ["dep-plan", "blockedBy", "orphan-pr-omp-discord-bot-257,bd-clean"]),
       f"R15 retarget planned updates blockedBy only: {a}")
    # R11 blocked receipt naming done blocker with active orphan-pr-* immediately writes orphan-pr-*
    recs["dep-r11"] = R("dep-r11", "blocked", summary="waits on bd-mr", blockedBy=["bd-mr"])
    a = D(**ctx["items"][6])
    ok(any(c == "field" and ar == ["dep-r11", "blockedBy", "orphan-pr-omp-discord-bot-257"] for c, ar, _ in a)
       and any(c == "set" and "[blocked by orphan-pr-omp-discord-bot-257]" in ar[2] and "[dropped receipt blockedBy:" not in ar[2] for c, ar, _ in a),
       f"R11 blocked receipt retargets to active orphan-pr-*: {a}")
    # R11 with precomputed ctx["orphan_map"]={} and Signal-4-only (done receipt followup) + --until still retargets
    ctx["items"].append({"id": "bd-rec-only", "s": "done"})
    ctx["items"].append({"id": "orphan-pr-omp-discord-bot-501", "s": "planned"})
    ctx["items"].append({"id": "dep-r11-sig4", "s": "running", "n": "working"})
    recs["bd-rec-only"] = R("bd-rec-only", "done", summary="done", followup=["orphan-pr-omp-discord-bot-501"])
    recs["dep-r11-sig4"] = R("dep-r11-sig4", "blocked", summary="waits", blockedBy=["bd-rec-only"], until="2099-01-01T12:00-05:00")
    ctx["orphan_map"] = {}  # simulates main()'s precomputed map when no prior card blockedBy bd-rec-only
    a_sig4 = D(**ctx["items"][-1])
    ok(any(c == "field" and ar == ["dep-r11-sig4", "blockedBy", "orphan-pr-omp-discord-bot-501"] for c, ar, _ in a_sig4)
       and any(c == "set" and "[blocked by orphan-pr-omp-discord-bot-501]" in ar[2] and "[dropped receipt blockedBy:" not in ar[2] for c, ar, _ in a_sig4),
       f"R11 precomputed orphan_map + Signal-4 receipt-only + until retargets: {a_sig4}")
    # R11 with precomputed ctx["orphan_map"] containing a Signal-2/3 orphan still merges Signal-4 followup orphans
    mr501 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/501"
    ctx["items"][-2]["l"] = mr501  # orphan-pr-omp-discord-bot-501 matches bd-multi via Signal 2
    ctx["items"].append({"id": "bd-multi", "s": "done", "l": mr501})
    ctx["items"].append({"id": "orphan-pr-omp-discord-bot-502", "s": "planned"})
    ctx["items"].append({"id": "dep-r11-multi", "s": "running", "n": "working"})
    recs["bd-multi"] = R("bd-multi", "done", summary="done", followup=["orphan-pr-omp-discord-bot-502"])
    recs["dep-r11-multi"] = R("dep-r11-multi", "blocked", summary="waits", blockedBy=["bd-multi"])
    ctx["orphan_map"] = {"bd-multi": ["orphan-pr-omp-discord-bot-501"]}  # simulates main() without prior dependent
    a_multi = D(**ctx["items"][-1])
    ok(any(c == "field" and ar == ["dep-r11-multi", "blockedBy", "orphan-pr-omp-discord-bot-501,orphan-pr-omp-discord-bot-502"] for c, ar, _ in a_multi),
       f"R11 precomputed Signal-2 orphan_map still merges Signal-4 followup orphan: {a_multi}")
    ctx.pop("orphan_map", None)
    ctx["items"] = ctx["items"][:-6]
    recs.pop("dep-r11", None); recs.pop("bd-rec-only", None); recs.pop("dep-r11-sig4", None); recs.pop("bd-multi", None); recs.pop("dep-r11-multi", None)
    # Once orphan-pr-* is done, normal R15 blocker done resumes
    ctx["items"][1]["s"] = "done"
    a = D(**ctx["items"][3])
    ok(a == [("set", ["dep-p", "partial", "🧾 Receipt blocked: waits. [blocker done; needs check]"], "R15 blocker done")],
       f"R15 fires normally once orphan-pr-* is done: {a}")
    # R17 must not resume a card whose done blocker still has an active orphan-pr-* card
    ctx["items"][1]["s"] = "running"
    r17_items = [
        {"id": "pg-dep", "s": "done", "l": mr257},
        {"id": "orphan-pr-omp-discord-bot-257", "s": "running", "l": mr257},
        {"id": "pg-wait", "s": "blocked", "blockedBy": ["pg-dep"], "n": "waits"},
    ]
    r17_mb = {"generated": ms(now), "blockers": [{"key": "card:pg-wait", "kind": "card"}]}
    r17_pg = {"pg-wait": {"pr": "https://github.com/o/r/pull/99", "class": "none"}}
    r17_acts, _ = mod.r17(r17_items, r17_mb, {}, now, r17_pg)
    ok(not any(x[0] == "pg-wait" and x[1] == "set" and x[2][1] == "planned" for x in r17_acts),
       f"R17 holds resume while done blocker has active orphan-pr-*: {r17_acts}")
    # Card autoclear-boat-mr-retarget-race: R15, R17, and R10 idle_scan hold unblock while Boat done blocker awaits MR/orphan-pr
    _prev_hold = os.environ.pop("MC_BOAT_MR_HOLD_S", None)
    try:
        boat_items = [
            {"id": "boat-done", "s": "done", "boatMrPending": str(ms(now - 60)), "doneAt": ms(now - 60), "beatNote": "Boat bx_1 running",
             "n": "Receipt done (branch mc-boat/boat-done/work)"},
            {"id": "dep-boat", "s": "partial", "blockedBy": ["boat-done"], "n": "🧾 Receipt blocked: waits. [blocked by boat-done]",
             "changed": mod.datetime.fromtimestamp(now - 3 * 3600).strftime("%Y-%m-%d %H:%M")},
        ]
        ctx["items"] = boat_items
        ctx["now"] = now
        ok(D(**boat_items[1]) == [], f"R15 holds blocker-done while Boat blocker has boatMrPending: {D(**boat_items[1])}")
        idle_b, skip_b = mod.idle_scan(boat_items, ctx)
        ok(not idle_b and any(s["id"] == "dep-boat" and "awaiting Boat MR" in s["reason"] for s in skip_b),
           f"R10 idle_scan skips dependent while Boat blocker awaits MR: idle={idle_b} skip={skip_b}")
        r17_boat_items = [
            {"id": "pg-boat", "s": "done", "boatMrPending": str(ms(now - 60)), "doneAt": ms(now - 60), "beatNote": "Boat bx_1 running"},
            {"id": "pg-wait", "s": "blocked", "blockedBy": ["pg-boat"], "n": "waits"},
        ]
        r17_boat_acts, _ = mod.r17(r17_boat_items, r17_mb, {}, now, r17_pg)
        ok(not any(x[0] == "pg-wait" and x[1] == "set" and x[2][1] == "planned" for x in r17_boat_acts),
           f"R17 holds resume while Boat blocker awaits MR/orphan-pr: {r17_boat_acts}")
        # Once hold TTL expires (> 15 min), R15 unblocks cleanly (never deadlocks)
        boat_items[0]["boatMrPending"] = str(ms(now - 1000))
        boat_items[0]["doneAt"] = ms(now - 1000)
        ok(D(**boat_items[1]) == [("set", ["dep-boat", "partial", "🧾 Receipt blocked: waits. [blocker done; needs check]"], "R15 blocker done")],
           f"R15 unblocks once Boat MR hold TTL expires: {D(**boat_items[1])}")
        # Rig-run done card with its own merged MR (host=rig) never triggers Boat hold
        rig_items = [
            {"id": "rig-done", "s": "done", "l": mr257, "doneAt": ms(now - 60)},
            {"id": "dep-rig", "s": "partial", "blockedBy": ["rig-done"], "n": "🧾 Receipt blocked: waits. [blocked by rig-done]"},
        ]
        recs["rig-done"] = R("rig-done", "done", summary="merged on rig", host="rig")
        ctx["items"] = rig_items
        ok(D(**rig_items[1]) == [("set", ["dep-rig", "partial", "🧾 Receipt blocked: waits. [blocker done; needs check]"], "R15 blocker done")],
           f"R15 does not hold rig-run done blocker: {D(**rig_items[1])}")
        # R15b planned blocker done (card autogrind-unblocked-card-stall)
        import tempfile as _r15b_tf
        with _r15b_tf.TemporaryDirectory() as _r15b_td:
            r15b_task = os.path.join(_r15b_td, "r15b-task.md")
            open(r15b_task, "w").write("Flow: full\nRepo: ~/Games/eleanor\n## Acceptance check\n- ok\n")
            r15b_items = [
                {"id": "p-done-1", "s": "done"},
                {"id": "p-done-2", "s": "done"},
                {"id": "p-open", "s": "running"},
                {"id": "p-rev", "s": "running", "blocks": ["plan-rev"]},
                {"id": "plan-str", "s": "planned", "blockedBy": "p-done-1", "task": r15b_task, "n": "waits [blocked by p-done-1]"},
                {"id": "plan-arr", "s": "planned", "blockedBy": ["p-done-1", "p-done-2"], "task": r15b_task, "n": "ready"},
                {"id": "plan-notask", "s": "planned", "blockedBy": "p-done-1", "n": "no task file"},
                {"id": "plan-job", "s": "planned", "blockedBy": "p-done-1", "task": r15b_task, "job": "wB:p9", "n": "has job"},
                {"id": "plan-stop", "s": "planned", "blockedBy": "p-done-1", "task": r15b_task, "n": "⏹️ Stopped: owner"},
                {"id": "plan-ext", "s": "planned", "blockedBy": ["p-done-1", "ext:dns"], "task": r15b_task, "n": "ext wait"},
                {"id": "plan-rev", "s": "planned", "blockedBy": "p-done-1", "task": r15b_task, "n": "rev blocked"},
                {"id": "plan-retarget", "s": "planned", "blockedBy": "bd-mr", "task": r15b_task, "n": "ok [unblocked: old done]"},
                {"id": "bd-mr", "s": "done", "l": mr257},
                {"id": "orphan-pr-omp-discord-bot-257", "s": "planned", "l": mr257},
            ]
            ctx["items"] = r15b_items
            a_str = D(**r15b_items[4])
            ok(len(a_str) == 2 and a_str[0] == ("set", ["plan-str", "planned", "waits [unblocked: p-done-1 done]"], "R15 planned unblocked note")
               and a_str[1] == ("field", ["plan-str", "blockedBy", "-", "--expect", "p-done-1"], "R15 planned blockers done"),
               f"R15b string blockedBy clears with CAS: {a_str}")
            a_arr = D(**r15b_items[5])
            ok(len(a_arr) == 2 and a_arr[0][1][2] == "ready [unblocked: p-done-1, p-done-2 done]"
               and a_arr[1] == ("field", ["plan-arr", "blockedBy", "-", "--expect", "p-done-1,p-done-2"], "R15 planned blockers done"),
               f"R15b list blockedBy clears with CAS: {a_arr}")
            ok(D(**r15b_items[6]) == [], f"R15b skips task-less planned (preserves mc-audit F1): {D(**r15b_items[6])}")
            ok(not any("R15 planned" in x[2] for x in D(**r15b_items[7])), f"R15b skips planned with job: {D(**r15b_items[7])}")
            ok(not any("R15 planned" in x[2] for x in D(**r15b_items[8])), f"R15b skips stopped planned: {D(**r15b_items[8])}")
            ok(not any("R15 planned" in x[2] for x in D(**r15b_items[9])), f"R15b skips ext: blocker: {D(**r15b_items[9])}")
            ok(not any("R15 planned" in x[2] for x in D(**r15b_items[10])), f"R15b skips open reverse blocks edge: {D(**r15b_items[10])}")
            a_rt = D(**r15b_items[11])
            ok(len(a_rt) == 2 and a_rt[0][:2] == ("field", ["plan-retarget", "blockedBy", "orphan-pr-omp-discord-bot-257"])
               and a_rt[1][:2] == ("set", ["plan-retarget", "planned", "ok"]),
               f"R15 retarget strips stale [unblocked: ...] on planned: {a_rt}")
    finally:
        if _prev_hold is not None:
            os.environ["MC_BOAT_MR_HOLD_S"] = _prev_hold
        recs.pop("rig-done", None)
        ctx.pop("now", None)
        ctx.pop("items", None)
        ctx.pop("boot_id", None); ctx.pop("boot_age", None)
    # R17 main blocker audit (card mainblocker-backlog)
    src = "https://discord.com/channels/1/2/9"
    mbf = lambda *ids, gen=ms(now): {"generated": gen, "blockers": [{"key": f"card:{i}", "kind": "card"} for i in ids] + [{"key": "ci:x/y", "kind": "ci"}]}
    its = [{"id": "mb-act", "s": "blocked", "action": "Pick", "q": q},
           {"id": "mb-job", "s": "planned", "job": "wB:p1"},
           {"id": "mb-gate", "s": "backlog", "t": "Gate: UI paused", "src": src},
           {"id": "mb-park", "s": "backlog", "t": "Mac part"},
           {"id": "mb-bare", "s": "planned", "n": "waits"},
           {"id": "mb-old", "s": "partial", "n": f"x {mod.MB_FLAG}"}]
    acts, led = mod.r17(its, mbf("mb-act", "mb-job", "mb-gate", "mb-park", "mb-bare", "ghost"), {}, now)
    w = {(a[0], a[3]) for a in acts}
    ok(("mb-bare", "R17 main blocker without owner action link or live job") in w, f"R17 bare row flagged: {acts}")
    ok(any(a[0] == "mb-park" and a[1] == "set" and a[2] == ["mb-park", "backlog"] for a in acts), f"R17 parked row fixed: {acts}")
    ok(not any(a[0] in ("mb-act", "mb-job", "mb-gate") for a in acts), f"R17 owner action / live job / gate with link pass: {acts}")
    ok(("ghost", "R17 main blocker is not a card") in w, f"R17 missing card logged: {acts}")
    ok(any(a[0] == "mb-old" and a[2] == ["mb-old", "partial", "x"] for a in acts), f"R17 stale flag removed: {acts}")
    ok(set(led) == {"mb-bare", "mb-park"}, f"R17 ledger: {led}")
    # R17 + PR guard (card pr-lifecycle-guard, incident PR #411): blockers all done and an open PR -> planned, not flagged
    pits = [{"id": "pg-b", "s": "blocked", "blockedBy": ["pg-dep"], "n": "waits"},
            {"id": "pg-act", "s": "blocked", "blockedBy": ["pg-dep"], "action": "Answer the menu", "n": "w"},
            {"id": "pg-dep", "s": "done"}, {"id": "pg-open", "s": "blocked", "blockedBy": ["pg-run"], "n": "w"},
            {"id": "pg-run", "s": "running", "job": "wB:p9"}, {"id": "pg-nopr", "s": "blocked", "blockedBy": ["pg-dep"], "n": "w"}]
    pgc = {"pg-b": {"pr": "https://github.com/o/r/pull/1", "class": "none"}, "pg-open": {"pr": "https://github.com/o/r/pull/2", "class": "blocker"},
           "pg-act": {"pr": "https://github.com/o/r/pull/3", "class": "none"}}
    pacts, _l = mod.r17(pits, mbf("pg-b", "pg-open", "pg-nopr", "pg-act"), {}, now, pgc)
    ok([(a[1], a[2][1]) for a in pacts if a[0] == "pg-b"] == [("set", "planned")],
       f"R17 PR guard: blocked card with done blockers and open PR resumed: {pacts}")
    ok(not any(a[0] == "pg-act" and a[1] == "set" and a[2][1] == "planned" for a in pacts), f"R17 PR guard: owner action kept: {pacts}")
    ok(not any(a[0] == "pg-open" and a[1] == "set" and a[2][1] == "planned" for a in pacts), f"R17 PR guard: open blocker keeps the card: {pacts}")
    ok(not any(a[0] == "pg-nopr" and a[1] == "set" and a[2][1] == "planned" for a in pacts), f"R17 PR guard: no open PR, no resume: {pacts}")
    pacts, _l = mod.r17(pits, mbf("pg-b"), {}, now, None)
    ok(not any(a[1] == "set" and a[2][1] == "planned" for a in pacts), f"R17 PR guard: no/stale prguard.json, no resume: {pacts}")
    flagged = [a for a in acts if a[0] == "mb-bare"][0][2]
    ok(flagged == ["mb-bare", "planned", f"waits {mod.MB_FLAG}"], f"R17 flag text: {flagged}")
    acts2, led2 = mod.r17(its, mbf("mb-bare", "mb-park"), led, now)
    ok(not any(a[0] in ("mb-bare", "mb-park") for a in acts2) and set(led2) == {"mb-bare", "mb-park"}, f"R17 flags once per incident: {acts2}")
    its_f = [dict(i, n=f"waits {mod.MB_FLAG}") if i["id"] == "mb-bare" else i for i in its]
    acts3, led3 = mod.r17(its_f, mbf(), led2, now + 60)
    ok(set(led3) == {"mb-bare", "mb-park"} and not any(a[0] == "mb-bare" for a in acts3), f"R17 left the rows < 30 min ago: same incident, flag kept: {led3} {acts3}")
    acts3b, _ = mod.r17(its_f, mbf("mb-bare"), led3, now + 120)
    ok(not any(a[0] == "mb-bare" for a in acts3b), f"R17 back in the rows within the grace: no second flag: {acts3b}")
    acts4, led4 = mod.r17(its_f, mbf(gen=ms(now + mod.MB_GRACE_S + 61)), led3, now + mod.MB_GRACE_S + 61)
    ok(led4 == {} and any(a[0] == "mb-bare" and a[2] == ["mb-bare", "planned", "waits"] for a in acts4), f"R17 incident over: ledger cleared, flag removed: {led4} {acts4}")
    owner = [{"id": "mb-w", "s": "waiting", "q": q}, {"id": "mb-qb", "s": "blocked", "queued": 1, "n": "x"}, {"id": "mb-o", "s": "waiting", "q": q, "n": f"y {mod.MB_FLAG}"}]
    a5, l5 = mod.r17(owner, mbf("mb-w", "mb-qb", "ext:vendor", "time:2026-12-01", "kb.timer"), {}, now)
    ok(all(a[1] == "log" for a in a5 if a[0] in ("mb-w", "mb-qb")) and {a[0] for a in a5} == {"mb-w", "mb-qb"} and l5 == {},
       f"R17 owner-state / queued rows: log only (mc would refuse the write); outside refs and the unwritable flag: nothing: {a5}")
    a6 = mod.r17([{"id": "mb-o2", "s": "partial", "n": f"a {mod.MB_FLAG} b"}], mbf(), {}, now)[0]
    ok(a6 == [("mb-o2", "set", ["mb-o2", "partial", "a b"], "R17 main blocker flag cleared")], f"R17 flag cleared without a double space: {a6}")
    fx = lambda **k: [{"id": "rf", "s": "partial", "n": "w", **k}]
    a7, l7 = mod.r17(fx(), mbf("rf"), {}, now)
    a8, l8 = mod.r17(fx(n=f"w {mod.MB_FLAG}", job="wB:p1"), mbf("rf"), l7, now + 60)
    ok(any(a[0] == "rf" and a[3] == "R17 main blocker flag cleared" for a in a8) and "rf" not in l8, f"R17 a pass ends the incident: {a8} {l8}")
    a9, _ = mod.r17(fx(), mbf("rf"), l8, now + 120)
    ok(any(a[0] == "rf" and a[3].startswith("R17 main blocker without") for a in a9), f"R17 fails again after a pass: flagged again: {a9}")
    ok(mod.r17(its, mbf("mb-bare", gen=ms(now - 3600)), {}, now) == ([], {}), "R17 stale mainblocker.json: nothing")
    ok(mod.r17(its, None, {"a": 1}, now) == ([], {"a": 1}), "R17 no file: nothing, ledger kept")
    ok(mod.r17([{"id": "mb-ug", "s": "partial", "until": "2099-01-01T00:00:00Z"}], mbf("mb-ug"), {}, now)[0] == [], "R17 time gate passes")
    ok(mod.r17([{"id": "mb-up", "s": "partial", "until": "2020-01-01T00:00:00Z"}], mbf("mb-up"), {}, now)[0] != [] and mod.r17([{"id": "mb-ud", "s": "partial", "until": "2020-01-01"}], mbf("mb-ud"), {}, now)[0] != [], "R17 a past time gate is flagged")
    ok(mod.is_gate({"id": "x", "gate": True}) and mod.is_gate({"id": "x", "gate": 1}) and mod.is_gate({"id": "x", "t": " gate: y"}) and not mod.is_gate({"id": "gate-x"}) and not mod.is_gate({"id": "x", "t": "JEV gate on re-entry"}), "R17 gate rule (no bare gate- id prefix)")
    # run_r17 end to end with a stand-in mc: dry run writes nothing; MOVED drops the ledger entry, other failures keep it.
    import tempfile
    td = tempfile.mkdtemp(prefix="r17-")
    saved = {k: vars(mod)[k] for k in ("ITEMS", "MAINBLOCKER", "MB_LEDGER", "MC", "LOG")}
    try:
        vars(mod).update(ITEMS=os.path.join(td, "items.json"), MAINBLOCKER=os.path.join(td, "mb.json"), MB_LEDGER=os.path.join(td, "led.json"),
                         MC=os.path.join(td, "mc"), LOG=os.path.join(td, "log"))
        json.dump({"items": [{"id": "e1", "s": "planned", "n": "w"}]}, open(mod.ITEMS, "w"))
        json.dump(mbf("e1"), open(mod.MAINBLOCKER, "w"))
        for code, kept in ((None, None), (3, False), (1, True), (0, True)):
            if os.path.exists(mod.MB_LEDGER):
                os.remove(mod.MB_LEDGER)
            with open(mod.MC, "w") as f:
                f.write(f"#!/bin/sh\necho \"$@\" >> '{td}/calls'\nexit {code or 0}\n")
            os.chmod(mod.MC, 0o755)
            mod.run_r17(dry=code is None)
            got = json.load(open(mod.MB_LEDGER)) if os.path.exists(mod.MB_LEDGER) else None
            if code is None:
                ok(got is None and not os.path.exists(os.path.join(td, "calls")), "R17 dry run: no mc call, no ledger")
            else:
                ok(("e1" in (got or {})) == kept, f"R17 mc exit {code}: ledger entry kept={kept}: {got}")
        calls = open(os.path.join(td, "calls")).read().splitlines()
        ok(calls and all(c.startswith("set e1 planned w [🚧") and c.endswith("--from planned") for c in calls), f"R17 writes through mc with --from: {calls}")
        os.remove(os.path.join(td, "calls"))
        json.dump({"items": [{"id": "e1", "s": "backlog", "n": "w"}]}, open(mod.ITEMS, "w"))  # he can park it after this read
        os.remove(mod.MB_LEDGER)
        mod.run_r17(dry=False)
        calls = open(os.path.join(td, "calls")).read().splitlines()
        ok(calls == ["set e1 backlog --from backlog --unless-parked"], f"R17 on a backlog card has the park guard: {calls}")
    finally:
        vars(mod).update(saved)
        __import__("shutil").rmtree(td, ignore_errors=True)
    # R20 (card needs-you-owner-gate-detector): owner-gate in note + six-gate hit without action/q -> posts ask menu + sets action.
    r20_base = {"jobs": [], "jobs_ok": False, "item_jobs": {}, "services": [], "file": lambda _: False, "holds": set(),
                "l_count": {}, "answer": lambda _: None, "unit": lambda _: None, "receipt": lambda _: None, "items": []}
    a20 = mod.decide({"id": "og-1", "s": "backlog", "risk": "secrets", "n": "Not fixed on the spot (owner-gate): needs new API key."}, r20_base)
    ok(len(a20) == 1 and a20[0][0] == "decisions" and "R20" in a20[0][2], f"R20 backlog owner-gate + six-gate: {a20}")
    a20_w = mod.decide({"id": "og-2", "s": "waiting", "n": "Needs owner approval before arming live orders."}, r20_base)
    ok(len(a20_w) == 1 and a20_w[0][0] == "decisions" and "R20" in a20_w[0][2], f"R20 waiting without q/action skips R7: {a20_w}")
    a20_b = mod.decide({"id": "og-3", "s": "blocked", "risk": "paid-cost", "n": "Waiting on owner decision for paid plan."}, r20_base)
    ok(len(a20_b) == 1 and a20_b[0][0] == "decisions", f"R20 blocked without q/action: {a20_b}")
    # Card fm-menu-real-options (owner 2026-11-29, msg 1450000001237319680): the posted R20 menu shows the choices the
    # note names, else options that name the gate and what a tap does; never "Accept as written". Marked as a gate.
    import tempfile
    mod.DECISION_LEDGER = os.path.join(tempfile.mkdtemp(), "l20.json")
    mod.chief_channel = lambda: "123"

    class R20r: returncode = 0; stderr = ""

    def r20_menu(card):
        acts20 = mod.decide(card, r20_base)
        d20 = next((x[1] for x in acts20 if x[0] == "decisions"), None)
        sent = []
        if d20:
            mod.apply_decisions(card, *d20, post=lambda ch, text: (sent.append(text), {"asks": [{"questions": [{"url": "https://discord.com/channels/1/2/9"}]}]})[1],
                            run=lambda argv: R20r())
        text = sent[0] if sent else ""
        q = json.loads(text.split("```ask\n", 1)[1].rsplit("\n```", 1)[0])["questions"][0] if text else {}
        return text, q
    text, q = r20_menu({"id": "og-3c", "s": "blocked", "risk": "paid-cost", "n": "Not fixed on the spot (owner-gate): KB chat "
                        "returns 403. Owner decision: approve it for the chat service or keep it local."})
    ok(q.get("options", [])[:2] == ["Approve it for the chat service", "Keep it local"] and q.get("gate") == "paid-cost"
       and "as written" not in text, f"R20 real choices: {q}")
    text, q = r20_menu({"id": "og-3d", "s": "backlog", "risk": "secrets", "n": "Not fixed on the spot (owner-gate): needs new API key."})
    labels = [o["label"] if isinstance(o, dict) else o for o in q.get("options", [])]
    ok(labels[:2] == ["Approve: go ahead (owner gate: security, credentials and access)", "Keep it parked"]
       and all(isinstance(o, dict) and o["description"] for o in q["options"][:2]) and q.get("gate") == "security"
       and "recommended" not in q and "as written" not in text, f"R20 no-choice gate options: {q}")
    ok(mod.decide({"id": "og-4", "s": "done", "risk": "secrets", "n": "Not fixed on the spot (owner-gate): x"}, r20_base) == [], "R20 ignores done")
    ok(mod.decide({"id": "og-5", "s": "running", "risk": "secrets", "n": "Not fixed on the spot (owner-gate): x"}, r20_base) == [], "R20 ignores running")
    ok(not any("R20" in x[2] for x in mod.decide({"id": "og-6", "s": "backlog", "risk": "secrets", "action": "Approve", "n": "Not fixed on the spot (owner-gate): x"}, r20_base)), "R20 ignores card with action")
    ok(mod.decide({"id": "og-7", "s": "backlog", "risk": "secrets", "q": "https://discord.com/channels/1/2/3", "n": "Not fixed on the spot (owner-gate): x"}, r20_base) == [], "R20 ignores card with q")
    ok(mod.decide({"id": "og-8", "s": "backlog", "risk": "secrets", "queued": True, "n": "Not fixed on the spot (owner-gate): x"}, r20_base) == [], "R20 ignores queued")
    ok(mod.decide({"id": "og-9", "s": "backlog", "risk": "secrets", "until": "2099-01-01", "n": "Not fixed on the spot (owner-gate): x"}, r20_base)[0][0] == "log", "R20 logs only on future until")
    ok(mod.decide({"id": "og-10", "s": "planned", "risk": "secrets", "n": "Owner approved https://discord.com/channels/1/2/3: owner-gate cleared"}, r20_base) == [], "R20 ignores owner approved")
    ok(mod.decide({"id": "og-11", "s": "partial", "risk": "secrets", "n": "Secret-drop form posted in auth-drops (owner-gate)"}, r20_base) == [], "R20 ignores secret-drop form")
    ok(mod.decide({"id": "og-12", "s": "backlog", "risk": "secrets", "n": "Found by sweep: credential helper fails on private clone"}, r20_base) == [], "R20 ignores normal security bug note without owner-gate phrase")
    # Non-six-gate negatives (auto-decider rule 2026-11-19): routing/external/scope notes must not post owner menus.
    ok(mod.decide({"id": "vertex-status-v2-orders-ibkr-monitor-deploy", "s": "backlog",
               "n": "Not fixed on the spot (owner-gate): Boat.dev cloud sandbox lacks RemoteVPS SSH access and deploy is restricted to off-hours"}, r20_base) == [],
       "R20 ignores Boat SSH routing note (no six-gate)")
    ok(mod.decide({"id": "vertex-charts-legend-overlap-375-deploy", "s": "backlog",
               "n": "Not fixed on the spot (owner-gate): Boat cloud sandbox has no RemoteVPS SSH access; exact-SHA full CI"}, r20_base) == [],
       "R20 ignores Boat SSH routing note 2 (no six-gate)")
    ok(mod.decide({"id": "remotevps-kernel-watch", "s": "partial",
               "n": "Waiting on Ubuntu fix release; remotevps-kernel-watch.timer active. Alerts when released; then apt upgrade + reboot needs owner approval."}, r20_base) == [],
       "R20 ignores external Ubuntu release wait (no six-gate)")
    ok(mod.decide({"id": "portfolio-member-orders-403", "s": "backlog",
               "n": "Not fixed on the spot (owner-gate): PortfolioTabs/DraftsAndOrders touches order-screen gating; left out of UI feature-flags PR to preserve strict non-order scope"}, r20_base) == [],
       "R20 ignores scope note (no six-gate)")
    # Card autoclear-r20-park-during-run: the owner parks a backlog card while a run is busy; no later write of that run
    # takes the park back. main runs twice with the real mc on a fixture tracker; the bot's /post reply is a stand-in.
    # Each case: card fields, bot reply, and when he parks: after the rules read the card ("read"), while the bot posts
    # ("post"), just before mc call number N for the card, or never (None: the control, which must be written).
    ok(mod.unless_parked({"s": "backlog"}, "backlog") == mod.unless_parked({"s": "backlog"}, "backlog", "field") == ["--unless-parked"], "an unparked backlog card gets the guard")
    ok(mod.unless_parked({"s": "backlog", "parkedBy": "x", "autostart": "1"}, "backlog") == ["--unless-parked"], "a released card gets it too")
    ok(mod.unless_parked({"s": "backlog", "parkedBy": "x"}, "backlog") == [], "a rule that reads a parked card decides about it as before")
    ok(mod.unless_parked({"s": "backlog"}, "partial") == mod.unless_parked({"s": "planned"}, "planned") == mod.unless_parked({"s": "backlog"}, "backlog", "action") == [],
       "no guard after this run moved the card, for another state, or for mc action")
    at20 = "https://discord.com/channels/123456789012345678/223456789012345678/"
    park20, menu20, line20 = at20 + "323456789012345678", at20 + "423456789012345678", at20 + "523456789012345678"
    gate20 = {"s": "backlog", "risk": "paid-cost", "n": "Not fixed on the spot (owner-gate): needs owner approval for the paid plan."}
    says = {"menu": {"asks": [{"questions": [{"url": menu20}]}]}, "none": {},
            "approve": {"asks": [{"questions": [{"url": line20}]}], "decided": [{"kind": "pick", "choice": "Approve", "url": line20}]},
            "decided": {"decided": [{"kind": "pick", "choice": "Keep it local", "url": line20}]},
            "answered": {"alreadyAnswered": [{"answer": "Yes", "url": menu20}]}}
    cases20 = {f"{say}-{when}": (gate20, say, when) for say, whens in (("menu", (None, "read", "post", 2)), ("approve", (None, "post", 2, 3)),
                                                                       ("answered", (None, "post")), ("none", (None, "post"))) for when in whens}
    # A real choice in the note gives a menu without an approval, and the bot can still decide it.
    cases20["decided-None"], cases20["decided-post"] = (({**gate20, "n": "Not fixed on the spot (owner-gate): KB chat returns 403. Owner decision: approve it for the "
                                                          "chat service or keep it local."}, "decided", w) for w in (None, "post"))
    # R11 writes links and waits before the state; a refused state write takes them back. The receipt is 30 min old, so the
    # next run marks it as stale (a receipt that is newer than the park: MR 351). `blockedBy` names a card that is gone.
    # "after-N": he parks the card right after mc call N, so the next `parked_now` check of R11 sees it before mc does.
    for when in ("after-1", "after-3"):
        cases20[f"receipt-{when}"] = ({"s": "backlog", "n": "x", "src": park20 + "2", "blockedBy": "gone-card"}, "none", when)
    for when in (None, 4):
        cases20[f"receipt-{when}"] = ({"s": "backlog", "n": "x", "src": park20 + "2", "blockedBy": "gone-card"}, "none", when)
        cases20[f"question-{when and 3}"] = ({"s": "backlog", "n": "x", "until": FUT}, "menu", when and 3)
    # `q` or `src` was an old channel link: mc does not take it back, so the undo clears the field.
    cases20["oldlink-2"] = ({**gate20, "q": at20.rstrip("/")}, "menu", 2)
    cases20["oldsrc-4"] = ({"s": "backlog", "n": "x", "src": at20.rstrip("/")}, "none", 4)
    cases20["released-2"] = ({**gate20, "autostart": "1", "parkedBy": park20 + "1"}, "menu", 2)
    cases20["errand-None"] = ({**gate20, "tags": ["owner-manual"]}, "none", None)
    cases20["errand-1"] = ({**gate20, "tags": ["owner-manual"]}, "none", 1)
    # The second pass of a run: `done-a` closes in this run, so blockedBy of the card moves to the card that owns its open PR.
    pr20 = "https://github.com/o/r/pull/7"
    for when in (None, 1):
        cases20[f"retarget-{when}"] = ({"s": "backlog", "n": "x", "blockedBy": "done-a"}, "none", when)
    extra20 = [{**base, "id": "done-a", "t": "A", "area": "tools", "s": "partial", "l": pr20}, {**base, "id": "orphan-pr-r-7", "t": "Finish PR #7", "area": "tools", "s": "planned", "l": pr20}]
    driver20 = """if 1:
        import importlib.machinery as m, importlib.util as u, io, json, os, subprocess, sys, tempfile
        l = m.SourceFileLoader("fa", sys.argv[1]); mod = u.module_from_spec(u.spec_from_loader("fa", l)); l.exec_module(mod)
        cases, says, link, out = json.loads(sys.argv[2]), json.loads(sys.argv[3]), sys.argv[4], sys.argv[5]
        calls, posts, got, decide, run = {}, [], [], mod.decide, subprocess.run
        code = compile(open(mod.MC).read(), mod.MC, "exec")
        def mc(argv, env):  # the real mc in a forked process: no new interpreter and no compile for each call
            with tempfile.TemporaryFile("w+") as o, tempfile.TemporaryFile("w+") as e:
                sys.stdout.flush()
                pid = os.fork()
                if pid == 0:
                    rc = 0
                    try:
                        sys.argv, sys.stdout, sys.stderr = argv, o, e
                        os.environ.update(env)
                        exec(code, {"__name__": "__main__", "__file__": mod.MC})
                    except SystemExit as x:
                        rc = x.code if isinstance(x.code, int) else int(bool(x.code and [print(x.code, file=e)]))
                    except BaseException as x:
                        print(repr(x), file=e)
                        rc = 99
                    o.flush(), e.flush()
                    os._exit(rc)
                rc = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
                o.seek(0), e.seek(0)
                return subprocess.CompletedProcess(argv, rc, o.read(), e.read())
        def park(iid, at):
            if iid in cases and cases[iid][1] == at:
                cases[iid][1] = None
                r = mc([mod.MC, "set", iid, "backlog", "Parked by him", "--owner-answer", link], {})
                assert r.returncode == 0, r.stderr
        def decide2(it, ctx):
            acts = decide(it, ctx)
            park(it["id"], "read")
            return acts
        def run2(argv, **k):
            if argv[0] == mod.MC:
                calls[argv[2]] = calls.get(argv[2], 0) + 1
                nth = calls[argv[2]]
                park(argv[2], nth)
                r = mc(argv, k["env"])
                park(argv[2], f"after-{nth}")
                return r
            return run(argv, **k)
        def post(req, timeout=0):
            text = json.loads(req.data)["text"]
            iid = next(i for i in cases if f"card {i} (" in text)
            posts.append(iid)
            park(iid, "post")
            return io.BytesIO(json.dumps(says[cases[iid][0]]).encode())
        mod.decide, subprocess.run, mod.urllib.request.urlopen, mod.chief_channel = decide2, run2, post, lambda: "2"
        for _ in range(2):
            mod.main(False)
            got.append({i["id"]: i for i in json.load(open(mod.ITEMS))["items"]})
        json.dump([got, posts, [i for i, c in cases.items() if c[1] is not None]], open(out, "w"))
    """
    with tempfile.TemporaryDirectory(prefix="mc-autoclear-r20-park-") as d:
        with open(os.path.join(d, "items.json"), "w") as f:
            json.dump({"items": [*({**base, "area": "tools", "t": "Gate", **c, "id": i} for i, (c, _s, _w) in cases20.items()), *extra20]}, f)
        os.mkdir(os.path.join(d, "receipts"))
        with open(os.path.join(d, "receipts", "done-a.json"), "w") as f:
            json.dump(R("done-a", "done", evidence=[pr20]), f)
        for i in [i for i in cases20 if i.startswith(("receipt-", "question-", "oldsrc-"))]:
            with open(os.path.join(d, "receipts", i + ".json"), "w") as f:
                json.dump(R(i, "blocked", now - 1800, q=menu20, src=line20, blockedBy=["orphan-pr-r-7"]) if i.startswith(("receipt-", "oldsrc-"))
                          else R(i, "done", now - 1800, summary="Owner decision: use R2 or use Pages?"), f)
        env = {**{k: v for k, v in os.environ.items() if not k.startswith("MC_")}, "HOME": d, "MC_DIR": d, "MC_ITEMS": os.path.join(d, "items.json"),
               "MC_BIN": os.path.join(os.path.dirname(script_path), "mc"), "OMP_BOT_STATE_DIR": d, "OMP_KIT_ENV": os.path.join(d, "none"), "OMP_BOT_ENV": os.path.join(d, "none")}
        r = subprocess.run([sys.executable, "-c", driver20, script_path, json.dumps({i: [s_, w] for i, (_c, s_, w) in cases20.items()}), json.dumps(says), park20, os.path.join(d, "out")],
                           env=env, capture_output=True, text=True, timeout=120)
        ok(r.returncode == 0, r.stderr)
        with open(os.path.join(d, "out")) as f:
            (one20, two20), posts20, late20 = json.load(f)
        for argv in (["q", "menu-2", menu20], ["q", "menu-None", "-", "--expect", line20], ["field", "menu-2", "autostart", "1"], ["set", "menu-2", "planned"]):
            r = subprocess.run([sys.executable, env["MC_BIN"], *argv, "--unless-parked"], env=env, capture_output=True, text=True)
            ok(r.returncode == mod.MOVED and "nothing written" in r.stderr, f"mc {argv[0]}: refused on a parked card, or when the link is another one: {r}")
    ok(late20 == [], f"he parked every race card: {late20}")
    ok(len(posts20) == len(set(posts20)) and "menu-read" not in posts20 and "menu-post" in posts20, f"one post per card, none when he parked before it: {posts20}")
    for i, (c, _s, when) in cases20.items():
        for run_no, got in (("first", one20[i]), ("second", two20[i])):
            if when is not None:
                ok(got["s"] == "backlog" and got.get("parkedBy") == park20 and got["n"] == "Parked by him"
                   and (run_no == "second" or got.get("blockedBy") == c.get("blockedBy"))  # the next run may point a parked card at the PR's new card
                   and got.get("src") == (None if i == "oldsrc-4" else c.get("src")) and got.get("until") == c.get("until") and not {"q", "action", "autostart", "autoApproved"} & set(got), f"{i}, {run_no} run: his park stays, nothing else is written: {got}")
    want20 = {"menu": "waiting", "approve": "planned", "answered": "partial", "none": "partial", "errand": "waiting", "retarget": "backlog", "decided": "partial", "question": "waiting"}
    ok({k: one20[f"{k}-None"]["s"] for k in want20} == want20, f"controls: a card that he does not park is written: {one20}")
    ok(one20["receipt-None"]["s"] != "backlog" and one20["receipt-None"]["q"] == menu20 and one20["receipt-None"]["blockedBy"] == "orphan-pr-r-7", f"control: the receipt applies: {one20['receipt-None']}")
    ok(one20["menu-None"]["q"] == menu20 and one20["approve-None"].get("autostart") == "1" and "orphan-pr-r-7" in one20["retarget-None"]["blockedBy"], f"controls: {one20}")
    # Card job-stall-sigbus-zombie-pane-audit: crashed panes never trigger R3, demote at CRASH_GRACE_S (5 min)
    # instead of 40 min, and R8 never flaps a card whose cts is newer than the running.json snapshot.
    crashed_jobs = [
        {"id": "pC1", "status": "idle", "turn": "crashed", "crashedToShell": True, "active": iso(now - 240)},
        {"id": "pC2", "status": "idle", "turn": "crashed", "crashedToShell": True, "active": iso(now - 360)},
        {"id": "pC3", "status": "working", "turn": "crashed", "crashedToShell": True, "active": iso(now - 360)},
        {"id": "pNEW", "status": "idle", "active": None},
    ]
    c_ctx = {**ctx, "jobs": crashed_jobs, "item_jobs": {}, "run_ms": ms(now - 30)}
    ok(mod.decide({**base, "id": "cr-r3", "s": "partial", "job": "pC3"}, c_ctx) == [], "R3 never promotes crashed pane")
    ok(mod.decide({**base, "id": "cr-wait", "s": "running", "job": "pC1", "cts": ms(now - 300)}, c_ctx) == [], "crashed pane inside 5m CRASH_GRACE_S stays running for mc-stallheal")
    cr_demote = mod.decide({**base, "id": "cr-demote", "s": "running", "job": "pC2", "cts": ms(now - 400), "beat": ms(now - 350)}, c_ctx)
    ok(cr_demote and cr_demote[0][0] == "set" and cr_demote[0][1][1] == "partial" and mod.STOPPED_NR in cr_demote[0][1][2], f"crashed pane past 5m (even with 350s beat) demotes via R8: {cr_demote}")
    ok(mod.decide({**base, "id": "cr-newer", "s": "running", "job": "pNEW", "cts": ms(now - 5)}, c_ctx) == [], "R8 skips card changed after running.json snapshot (no early-spawn flap)")
    # Owner 2026-12-23: a new job is not flagged in its first 10 min (false flag 26 s after an mc-spawn Boat start).
    n_jobs = [{"id": "pN", "status": "idle", "active": None, "started": None},
              {"id": "pS2", "status": "done", "turn": "exited", "active": None, "started": iso(now - 120)},
              {"id": "pS11", "status": "done", "turn": "exited", "active": None, "started": iso(now - 660)}]
    def new_job(age, job="pN", **k):
        c = {**ctx, "now": now, "jobs": n_jobs, "item_jobs": {}, "run_ms": ms(now - 5), "spawned": {} if age is None else {"nj": now - age}}
        return mod.decide({**base, "id": "nj", "s": "running", "job": job, "cts": ms(now - 20), **k}, c)
    flagged = lambda a, mark: any(x[0] == "set" and x[1][1] == "partial" and mark in x[1][2] for x in a)
    ok(new_job(26) == [] and new_job(599) == [], f"R8 waits 10 min after mc-spawn started the job: {new_job(26)}")
    ok(flagged(new_job(601), mod.STOPPED_NR), "R8 flags a stopped job after 10 min")
    ok(new_job(26, job="GONE") == [], "R5 waits 10 min for a new job whose pane is not listed yet")
    ok(flagged(new_job(601, job="GONE"), mod.ENDED), "R5 flags a gone job after 10 min")
    ok(new_job(None, job="pS2") == [], "R8 uses the pane start time without an mc-spawn record")
    ok(flagged(new_job(None, job="pS11"), mod.STOPPED_NR), "R8 flags a hand-started pane after 10 min")
    ok(flagged(new_job(None), mod.STOPPED_NR), "R8 flags a job with no known start time as before")
    # The same 10 min hold for a planned or parked card: a job that is not in the snapshot yet keeps its link.
    for st in ("planned", "backlog"):
        for job, age, why in (("GONE", 26, None), ("GONE", 599, None), ("GONE", 601, "R5 stale job"), ("GONE", None, "R5 stale job"),
                              ("pN", 26, None), ("pN", 601, "R8 stale stopped job"), ("pS2", None, None), ("pS11", None, "R8 stale stopped job")):
            a = new_job(age, job=job, s=st)
            ok(a == ([("field", ["nj", "job", "-"], f"{why} on {st} card unlinked")] if why else []), f"{st} card, job {job} started {age} s ago: {a}")
    with tempfile.TemporaryDirectory() as d:
        sp = os.path.join(d, "spawned.jsonl")
        with open(sp, "w") as f:
            f.write('{"card": "a", "tsMs": 2000}\nbroken\n[1]\n{"card": "a", "tsMs": 9000}\n{"card": null, "tsMs": 1}\n{"card": "b"}\n')
        ok(mod.spawn_times(sp) == {"a": 9.0}, "spawn_times keeps the newest start per card and skips bad lines")
        ok(mod.spawn_times(sp + ".missing") == {}, "spawn_times: missing file")
    # Card autoclear-late-receipt-unparks: a late failed or blocked receipt never takes back a card that the owner parked.
    park = "https://discord.com/channels/123456789012345678/223456789012345678/323456789012345678"
    menu = "https://discord.com/channels/123456789012345678/223456789012345678/423456789012345678"
    late_recs = {"failed": R("pk", "failed"), "blocked": R("pk", "blocked"), "q": R("pk", "blocked", q=menu), "src": R("pk", "blocked", src=menu),
                 "blocked-by": R("pk", "blocked", blockedBy=["card-a"]), "until": R("pk", "blocked", until="2098-01-01T00:00:00Z"),
                 "window": R("pk", "blocked", window="remotevps-deploy")}
    parked = {**base, "id": "pk", "s": "backlog", "parkedBy": park, "n": "later", "q": park, "src": park, "until": FUT, "window": "market-closed",
              "blockedBy": ["card-z"], "job": "W"}
    mod.has_menu = lambda _u: None  # R7: no Discord call for the fixture links
    pk_mark = ("field", ["pk", "receipt", str(ms(now))], "R11 receipt applied")
    pk_acts = lambda card, rec: mod.decide(card, {**ctx, "answer": lambda _u: None, "receipt": lambda i: rec if i == "pk" else None})
    for name, rec in late_recs.items():
        a = pk_acts(parked, rec)
        ok([x[:2] for x in a] == [pk_mark[:2]] and a[0][2].startswith("R11 "), f"parked card + {name} receipt: only the mark: {a}")
        ok(pk_acts({**parked, "receipt": str(ms(now)), "by": "autoclear", "auto": "2026-12-28 01:00 R11 x"}, rec) == [], f"{name}: a second pass writes nothing")
        for why, card in (("autostart field", {**parked, "autostart": "1"}), ("autostart tag", {**parked, "tags": ["autostart"]}),
                          ("not parked", {k: v for k, v in parked.items() if k != "parkedBy"}), ("not in backlog", {**parked, "s": "planned"})):
            a = pk_acts(card, rec)
            ok(any(x[0] == "set" and x[1][1] != "backlog" for x in a) and pk_mark in a, f"{why} + {name} receipt: applied as before: {a}")
    a = pk_acts(parked, R("pk", "done"))
    ok(any(x[0] == "set" and x[1][1] == "done" for x in a) and pk_mark in a, f"a done receipt closes a parked card as before: {a}")
    a = pk_acts({**parked, "parkedBy": "the note says that the owner parked it"}, late_recs["failed"])
    ok([x[:2] for x in a] == [pk_mark[:2]], f"`parkedBy` can be text, as mc writes it: {a}")
    ok(mod.is_parked({**parked, "tags": "autostart"}), "tags as a string release nothing, as in mc")
    a = pk_acts({**parked, "cts": ms(now) + 3_600_000}, late_recs["failed"])
    ok(a == [(*pk_mark[:2], "R11 stale receipt skipped (card changed after it)")], f"a stale receipt on a parked card: {a}")
    # The whole program with the real mc: one fixture tracker with a card per case and two runs of main, so it stays fast
    # (each mc call starts a process; the rule checks above have every receipt form).
    # `when`: the owner parks the card after the rules read it ("read"), or just before mc call number `when` for the card.
    base = {**base, "area": "tools"}  # as mc writes it
    whole = {**parked, **base, "n": "later", "t": "Parked", "blockedBy": "card-a", "q": menu, "src": park}
    race = {**base, "t": "Race", "n": "x", "src": park, "until": FUT}
    no_wait = {k: v for k, v in race.items() if k != "until"}
    cases = {f"parked-{k}": (whole, late_recs[k], None) for k in ("failed", "q", "until")}
    cases["done"] = (whole, R("pk", "done"), None)
    for st in ("backlog", "partial"):
        cases[f"{st}-read"] = ({**race, "s": st}, late_recs["q"], "read")
    cases["set"] = ({**no_wait, "s": "backlog"}, late_recs["failed"], 1)
    cases["free"] = ({**no_wait, "s": "backlog"}, late_recs["failed"], None)
    cases["field"] = ({**race, "s": "partial"}, late_recs["blocked-by"], 1)
    cases["mark"] = ({**no_wait, "s": "partial", "job": "W"}, late_recs["failed"], 2)
    driver = """if 1:
        import importlib.machinery as m, importlib.util as u, json, os, subprocess, sys
        l = m.SourceFileLoader("fa", sys.argv[1]); mod = u.module_from_spec(u.spec_from_loader("fa", l)); l.exec_module(mod)
        when, owner, calls, got = json.loads(sys.argv[2]), json.loads(sys.argv[3]), {}, []
        read = lambda: json.load(open(mod.ITEMS))
        def park(iid):
            d = read()
            next(i for i in d["items"] if i["id"] == iid).update(owner)
            json.dump(d, open(mod.ITEMS, "w"))
        decide, run = mod.decide, subprocess.run
        def decide2(it, ctx):
            acts = decide(it, ctx)
            if when.get(it["id"]) == "read" and it["id"] not in calls:
                park(it["id"])
            calls.setdefault(it["id"], 0)
            return acts
        def run2(argv, **k):
            if argv[0] == mod.MC:
                calls[argv[2]] = calls.get(argv[2], 0) + 1
                if when.get(argv[2]) == calls[argv[2]]:
                    park(argv[2])
            return run(argv, **k)
        mod.decide, subprocess.run = decide2, run2
        for _ in range(2):
            mod.main(False)
            got.append({i["id"]: i for i in read()["items"]})
        json.dump(got, open(sys.argv[4], "w"))
    """
    by_owner = {"s": "backlog", "parkedBy": park, "cts": ms(now) + 3_600_000}
    def whole_program(cards, recs, when, change, running=None):
        """Two runs of main on a fixture tracker; returns the cards after each run. `change` is written at the `when` point."""
        with tempfile.TemporaryDirectory(prefix="mc-autoclear-park-") as d:
            at = lambda *x: os.path.join(d, *x)
            os.mkdir(at("receipts"))
            for path, data in [(at("items.json"), {"items": cards}), *([(at("running.json"), running)] if running else []),
                               *((at("receipts", i + ".json"), {**rec, "card": i}) for i, rec in recs.items())]:
                with open(path, "w") as f:
                    json.dump(data, f)
            env = {**os.environ, "HOME": d, "MC_DIR": d, "MC_ITEMS": at("items.json"), "MC_BIN": os.path.join(os.path.dirname(script_path), "mc"),
                   "OMP_KIT_ENV": at("none"), "OMP_BOT_ENV": at("none")}  # no bot token: no Discord call
            r = subprocess.run([sys.executable, "-c", driver, script_path, json.dumps(when), json.dumps(change), at("out")],
                               env=env, capture_output=True, text=True, timeout=120)
            ok(r.returncode == 0, r.stderr)
            with open(at("out")) as f:
                return json.load(f)

    one, two = whole_program([*({**c, "id": i} for i, (c, _r, _w) in cases.items()), {**base, "id": "card-a", "t": "A", "s": "planned"}],
                             {i: r for i, (_c, r, _w) in cases.items()}, {i: w for i, (_c, _r, w) in cases.items() if w}, by_owner)
    # A new job is linked between the read and the unlink (`--expect`): it stays. Without the race the old job goes.
    links = [{**base, "id": f"{k}-{st}", "t": "Link", "s": st, "job": "wB:pOLD"} for st in ("planned", "backlog") for k in ("race", "free")]
    first, _ = whole_program(links, {}, {"race-planned": 1, "race-backlog": 1}, {"job": "wB:pNEW"}, {"jobsOk": True, "jobs": [], "generated": iso(now)})
    for st in ("planned", "backlog"):
        ok(first[f"race-{st}"].get("job") == "wB:pNEW", f"{st}: main keeps a job that was linked after the read: {first[f'race-{st}']}")
        ok("job" not in first[f"free-{st}"], f"{st}: main removes the ended job: {first[f'free-{st}']}")
    stamps = ("id", "receipt", "auto", "by", "cts", "changed", "hist", "asked", "askedQ")  # the bookkeeping of any mc write
    keep = lambda c: {k: v for k, v in c.items() if k not in stamps}
    owner_park = {"s": "backlog", "parkedBy": park}
    for i, (c, _r, w) in cases.items():
        ok(str(two[i].get("receipt")) == str(ms(now)), f"{i}: the receipt is marked: {two[i]}")
        if i == "done":
            ok(one[i]["s"] == "done" and not one[i].get("until"), f"a done receipt closes a parked card with a wait: {one[i]}")
        elif i == "free":
            ok(one[i]["s"] == "partial" and "🧾 Receipt failed" in one[i]["n"], f"{i}: not parked: the receipt applies: {one[i]}")
        elif i == "mark":
            ok(keep(two[i]) == {**keep(c), **owner_park, "n": two[i]["n"]}, f"parked between the state write and the mark: the job stays: {two[i]}")
        else:
            ok(keep(two[i]) == {**keep(c), **owner_park}, f"{i}: a parked card keeps every field: {two[i]}")
        if w is None:
            ok(two[i] == one[i], f"{i}: the second run writes nothing: {two[i]}")
        elif w in ("read", 1):
            ok("receipt" not in one[i], f"{i}: the run that met the park wrote no mark: {one[i]}")
    print(f"all tests passed ({n})")
    return 0


def _load_target():
    loader = importlib.machinery.SourceFileLoader("mc_autoclear_selftest_target", _SCRIPT_PATH)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


if __name__ == "__main__":
    sys.exit(run_selftest(_load_target(), _SCRIPT_PATH))
