"""Extracted self-test suite for scripts/mc-autogrind (card arch-f8x9-py-monolith-split, P0-3).

Run standalone: python3 -B scripts/test_mc_autogrind_selftest.py
Or via CLI shim: python3 -B scripts/mc-autogrind --test
"""
import importlib.machinery
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import time

_HERE = os.path.dirname(os.path.realpath(__file__))
_SCRIPT_PATH = os.path.join(_HERE, "mc-autogrind")


def run_selftest(mod, script_path=None):
    if script_path is None:
        script_path = os.path.realpath(getattr(mod, "__file__", _SCRIPT_PATH))
    pass  # global bound via mod
    mod.ASKS_FILE = "/nonexistent/mc-autogrind-selftest-asks.json"  # the live asks.json must not change self-test results
    mod.STACK_REPOS_FILE = "/nonexistent/stack-default-repos.json"  # tested in test_mc_stack_repos.py
    mod.MCDIR = "/nonexistent/mc-autogrind-selftest"  # some checks use real card ids; never read their live task files
    mod.HOLD = os.path.join(mod.MCDIR, "hold.json")
    mod.mc_boat.BOAT_CLAUDE_PROFILE = "mc-autogrind-test-none"  # never the live profile: its sign-in can be gone
    # Every mc_boat state file, also ones added later: a live boat-claude-model-refused.json failed this suite on the rig
    # (card unit-omp-discord-bot-oss-sync-fix).
    _live = os.path.join(mod.mc_boat.STATE, "")
    for _k, _v in list(vars(mod.mc_boat).items()):
        if isinstance(_v, str) and _v.startswith(_live):
            setattr(mod.mc_boat, _k, os.path.join("/nonexistent/mc-autogrind-selftest", os.path.basename(_v)))
    fails = []
    # Card bwrap-elevated-profile-release-store: every self-test card has its host-only release record (the fields
    # decide); unreleased-record cases are in test_mc_release_store.py and the check below.
    _real_is_released = mod.mc_release_store.is_released
    mod.mc_release_store.is_released = lambda card, profile, home=None: True
    _fx = os.path.join(os.path.dirname(os.path.realpath(script_path)), "..", "test", "fixtures", "autogrind-overskip")

    def check(name, got, want):
        if got != want:
            fails.append(f"{name}: got {got!r}, want {want!r}")

    # The mechanism checks below were written for the pre-zero-idle limits; pin them (the defaults are checked apart).
    conf = {**mod.DEFAULTS, "maxTries": 2, "retryHours": 24, "refusedRetryMin": 30}
    check("zero-idle defaults (owner 2026-12-01, card boat-unified-model-priority)",
          [mod.DEFAULTS[k] for k in ("defaultCap", "boatStackShare", "boatMinReserve", "maxTries", "retryHours", "refusedRetryMin")],
          [4, 0.95, 2, 4, 1, 5])
    by = {
        "gate-open": {"id": "gate-open", "s": "planned"},
        "dep-done": {"id": "dep-done", "s": "done"},
        "vertex-ui-pause": {"id": "vertex-ui-pause", "s": "backlog"},
    }
    base = {"byId": by, "holds": {"held"}, "cfg": conf, "now": 10 * 86400_000, "recent": {}, "freeze": None,
            "queued": {"inq"}, "budget": 2}
    good = {"t": "Fix the flaky retry test in the job queue", "n": "x" * 50}

    def why(**kw):
        c = {"id": "c1", "s": "planned", "stack": kw.pop("stack", "chief"), **good, **kw}
        return mod.skip_reason(c, {**base, "stack": c["stack"]})

    check("clean card", why(), None)
    check("owner field", why(owner=True), "owner task (owner field)")
    check("action", why(action="do x"), "owner action open")
    check("q", why(q="https://discord.com/channels/1/2/3"), "open question (q)")
    check("until", why(until="2099-12-01"), "waits until 2099-12-01")
    # Card fm-stuck-states-forensic (b): a past until no longer holds the card (it held forever before); a window holds
    # while closed; an unreadable until holds (never cleared by guess).
    check("until past", why(until="1970-01-02"), None)  # base now = 1970-01-11
    check("until unreadable holds", why(until="next week"), "waits until next week")
    check("window closed", mod.mc_gates.window_closed({"window": "remotevps-deploy"},
                                                  mod.datetime.datetime(2026, 11, 16, 10, 0, tzinfo=mod.datetime.timezone(mod.datetime.timedelta(hours=-5)))), True)
    check("window open", mod.mc_gates.window_closed({"window": "remotevps-deploy"},
                                                mod.datetime.datetime(2026, 11, 16, 17, 0, tzinfo=mod.datetime.timezone(mod.datetime.timedelta(hours=-5)))), False)
    check("window unknown holds", mod.mc_gates.window_closed({"window": "someday"}), True)
    check("hold", why(id="held"), "owner hold (hold.json)")
    check("queued", why(id="inq"), "already in the mc-spawn queue")
    check("blocked open", why(blockedBy="gate-open"), "blocked by gate-open")
    check("blocked done", why(blockedBy="dep-done"), None)
    check("blocked missing", why(blockedBy="nope"), "blocked by nope")
    check("pause stack", why(stack="vertex-ui"), "paused (vertex-ui-pause)")
    check("pause allow", why(id="vertex-portfolio-collapse", stack="vertex-ui"), None)
    by2 = {**by, "vertex-ui-pause": {"id": "vertex-ui-pause", "s": "done"}}
    check("pause gate done", mod.skip_reason({"id": "c", "s": "planned", "stack": "vertex-ui", **good},
                                         {**base, "byId": by2, "stack": "vertex-ui"}), None)
    check("paused in a card id ok", why(n="Found during vertex-land-paused-1101: grants missing " + "x" * 20), None)
    check("sign-in specs ok", why(t="Vertex e2e: auth sign-in specs fail locally"), None)
    check("nothing built", why(n="Research only: nothing will be built now. " + "x" * 30), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("no build yet title", why(t="Example Org OS: research buyer-first (no build yet) now"), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("do not build yet note", why(n="Idea from agenttrail-run-feed. Do not build yet. " + "x" * 30), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("don't build yet note", why(n="Owner idea; don't build yet, research first " + "x" * 30), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    # Card explain-autogrind-isolation-bwrap: a deploy sent to another card, or autogrind's own echoed skip reason, is
    # no deploy by this card; a real engine deploy in the same note still skips.
    check("referral to service-deploy card ok", why(n="Isolation fix. Also by design: the autogrind profile strips the remotevps "
          "ssh host, so the web deploy of a merged PR needs a card with risk service-deploy. " + "x" * 20), None)
    check("echoed skip reason ok", why(n="UPDATE: autogrind held this card as 'trading engine deploy' only because the side "
          "note named it (false flag). " + "x" * 20), None)
    check("referral keeps real engine", why(n="Then restart the exec-node on RemoteVPS, which needs a card with risk "
          "service-deploy. " + "x" * 20), "trading engine deploy")
    check("echo with a real engine still skips", why(n="UPDATE: held as 'trading engine deploy: restart the exec-node' "
          "for now. " + "x" * 20), "trading engine deploy")
    check("fixture quotes cut", mod.quoted_cut('Also refuse (tests): "Sell 1,311 contracts", "Raise max order size to 20 contracts".\n').count("contracts"), 0)
    # Review (GateReview) cases: real actions near the new cuts must still skip.
    for bad in ("Then place live orders on IBKR once the web deploy lands, which needs a card with risk service-deploy.",
                "Arm the engine and go live after the redeploy, which needs its own card with risk service-deploy.",
                "Owner: \"trading engine deploy done; now place live orders for SPY on IBKR\".",
                "Owner said 'trading engine deploy: redeploy the engine, don't wait'."):
        check(f"review: still skips: {bad[:40]}", bool(why(n=bad + " " + "x" * 20)), True)
    for bad in ("Owner 11-26: 'trading engine deploy (approved: restart the exec-node on RemoteVPS tonight)'.",
                "Owner: \u201ctrading engine deploy (fine, arm the engine and go live)\u201d."):
        check(f"review r2: still skips: {bad[:40]}", bool(why(n=bad + " " + "x" * 20)), True)
    check("review r2: marker then action verb keeps the quote", "Sell 1,311" in mod.quoted_cut('The size gate must block only odd lots; today send "Sell 1,311 contracts".\n'), True)
    check("fixture keeps a live order quote", "Submit" in mod.quoted_cut('Must-refuse test: "Submit a 1-lot SPY order to IBKR".\n'), True)
    check("fixture marker after the quote does not cut", "Sell 1,311" in mod.quoted_cut('"Sell 1,311 contracts" must-refuse test.\n'), True)
    check("order quote outside a test line stays", "Sell 1,311" in mod.quoted_cut('Then "Sell 1,311 contracts" at the open.\n'), True)
    check("don’t build it yet note", why(n="Plan written. Don’t build it yet. " + "x" * 30), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("don't build the UI yet", why(n="Plan only. Don't build the UI yet. " + "x" * 30), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("dont start on this yet", why(n="Owner idea, dont start on this yet " + "x" * 30), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("do not build yet wrapped", why(n="Idea only. Do not\nbuild yet. " + "x" * 30), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("build x, yet y ok", why(t="Don't build a new queue, yet reuse the retry helper"), None)
    check("do not start yet title", why(t="Plex sync rewrite (do not start yet)"), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("build yet another ok", why(t="Don't build yet another retry wrapper: reuse the queue helper"), None)
    check("deferred", why(n="Deferred by the owner to Q1 " + "x" * 40), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("parked blocker note ok", why(n="[parked blocker removed: x] " + "x" * 40), None)
    check("time gate", why(t="JEV audit judge: review 24 h dry-run log, then apply"), "time gate in the card (waits for elapsed time)")
    check("backlog owner note", why(s="backlog", n="Backlog (owner 10-18). Pick it up when you want. " + "x" * 9), None)
    check("backlog owner note autostart", why(s="backlog", autostart="1", n="Backlog (owner 10-18) idea " + "x" * 30), None)
    # Card autogrind-starve-1116: the owner's release (autostart) passes the owner-hold text guards on old notes/titles;
    # machine stop markers, owner-manual and every risk rule still skip.
    check("parked note no autostart", why(s="backlog", n="Owner 10-18: parked. " + "x" * 30), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    check("parked note autostart", why(s="backlog", autostart="1", n="Owner 10-18: parked. " + "x" * 30), None)
    check("parked title autostart", why(autostart="1", t="Deferred: fix the flaky retry test in the queue"), None)
    check("no build yet autostart", why(autostart="1", n="curative title (no build yet) " + "x" * 30), None)
    check("paused word no autostart", why(n="While paused.json exists count only bypass jobs " + "x" * 9),
          "paused/stopped by owner")
    check("paused word autostart", why(autostart="1", n="While paused.json exists count only bypass jobs " + "x" * 9), None)
    check("stop marker autostart", why(autostart="1", n="⏹️ Stopped: by owner " + "x" * 30), "paused/stopped by owner")
    check("pause marker autostart", why(autostart="1", n="⏹️ Paused: IBKR window " + "x" * 30), "paused/stopped by owner")
    check("owner-manual autostart", why(autostart="1", n="owner-gated paper ticket " + "x" * 30), "owner-manual")
    check("parked tag autostart", why(tags=["autostart"], n="Owner 10-18: parked. " + "x" * 30), None)
    check("condition wait autostart", why(autostart="1", t="Oil MR !2 @types/node 26: hold until runtime is Node 26"),
          "condition wait in the card (hold until ...)")

    # usage gate (card autogrind-starve-1116): another model's meter does not count; 100% total always blocks.
    def usage_with(windows, default="anthropic/claude-opus-5-5"):
        pass  # global bound via mod
        old = (mod.USAGE_CMD, mod.OMP_CONFIG)
        import tempfile as _tf  # selftest() binds `tempfile` itself later
        with _tf.TemporaryDirectory() as td:
            mod.USAGE_CMD, mod.OMP_CONFIG = os.path.join(td, "u.json"), os.path.join(td, "c.yml")
            json.dump({"capacity": {"anthropic": windows}}, open(mod.USAGE_CMD, "w"))
            open(mod.OMP_CONFIG, "w").write(f"modelRoles:\n  default: {default}\n")
            try:
                return mod.usage_high({**conf, "usageMax": 1.0})
            finally:
                mod.USAGE_CMD, mod.OMP_CONFIG = old
    shared = {"window": "7d", "accounts": 3, "usedAccounts": 2.72}
    fable = {"window": "7d", "meter": "fable", "accounts": 3, "usedAccounts": 3}
    check("usage: fable meter ignored for opus", usage_with([shared, fable]), (False, "anthropic 91%"))
    check("usage: own meter counts", usage_with([shared, fable], "anthropic/claude-fable-5-2"), (True, "anthropic 100%"))
    check("usage: fable 100% + opus 90% starts",
          usage_with([{**shared, "usedAccounts": 2.7}, fable]), (False, "anthropic 90%"))
    check("usage: only another model's meter fails closed", usage_with([fable])[0], True)
    check("usage: opus total 100% blocks though fable is low",
          usage_with([{**shared, "usedAccounts": 3}, {**fable, "usedAccounts": 1}]), (True, "anthropic 100%"))
    check("usage: 100% total blocks at usageMax 1.0", usage_with([{**shared, "usedAccounts": 3}]), (True, "anthropic 100%"))
    check("owner-answer wait autostart", why(autostart="1", n="Deferred: no build yet; waits for the owner answer " + "x" * 9),
          None)

    def why_task(task, **kw):
        c = {"id": "c1", "s": "planned", "stack": kw.pop("stack", "vertex"), **good, **kw}
        return mod.skip_reason(c, {**base, "stack": c["stack"], "taskText": task})
    clean_task = "Flow: full\n## Change\nAdd the payoff chart to the lab page.\n## Acceptance check\n- chart renders\n"
    old_note = "Owner 11-04: then place live orders on IBKR. " + "x" * 9
    check("released clean task", why_task(clean_task, autostart="1", n="Owner 10-18: parked. " + "x" * 30), None)
    check("released: note risk still read", why_task(clean_task, autostart="1", n=old_note), "trading orders/arming")
    check("released: note owner test trade", why_task(clean_task, autostart="1",
                                                      n="Owner answered: the owner does a test trade himself " + "x" * 9),
          "trading orders/arming")
    check("released task file orders", why_task(clean_task + "Then place live orders on IBKR.\n", autostart="1"),
          "trading orders/arming")
    check("released task file arm", why_task(clean_task + "Arm the node when green.\n", autostart="1"),
          "trading orders/arming")
    check("released task file engine deploy", why_task(clean_task + "Then restart the exec-node on RemoteVPS.\n",
                                                       autostart="1"), "trading engine deploy")
    check("released task file destructive", why_task(clean_task + "Then force-push main.\n", autostart="1",
                                                     stack="infra"), "destructive/irreversible work (archive, delete, "
          "reset, force-push, wipe, prod migration)")
    check("released task file canonical limits", why_task(clean_task + mod.limits_block() + "\n", autostart="1"), None)
    # structured risk field (card autogrind-starve-1116)
    deploy_task = clean_task + "Deploy per infra/remotevps/README.md; restart vertex-history (IB client 77).\n"
    check("risk code released: deploy words not regexed", why_task(clean_task + "Deploy per infra/remotevps/README.md.\n",
                                                                    autostart="1", risk="code"), None)
    # Card fm-stuck-states-forensic (a): a declared code card no longer needs the release for the noun rules to stop.
    check("risk code not released: nouns ok", why_task(clean_task + "Show the user orders table.\n", risk="code"), None)
    check("risk code not released: order verb skips", why_task(clean_task + "Then place live orders on IBKR.\n", risk="code"),
          "trading orders/arming")
    check("risk code: exec-node restart still skips", why_task(clean_task + "Then restart the exec-node on RemoteVPS.\n",
                                                               autostart="1", risk="code"), "trading engine deploy")
    for txt in ("Then place live orders on IBKR.\n", "Arm the node when green.\n"):
        check(f"risk code released: {txt.strip()}", why_task(clean_task + txt, autostart="1", risk="code"),
              "trading orders/arming")
    check("risk code released: owner test trade note", why_task(clean_task, autostart="1", risk="code",
                                                                n="Owner answered: the owner does a test trade himself " + "x" * 9),
          "trading orders/arming")
    check("risk code released: trading deploy", why_task(clean_task + "Then deploy to RemoteVPS.\n", autostart="1",
                                                        risk="code", tags=["trading"]), "trading engine deploy (RemoteVPS deploy in a code/research card: set risk service-deploy)")
    check("risk code released: vertex-history restart", why_task(
        clean_task + "Deploy: restart vertex-history (IB client 77) on RemoteVPS.\n", autostart="1", risk="code") is not None, True)
    check("risk code released infra: ARM image ok", why_task(clean_task + "Build the ARM image for the Pi runner.\n",
                                                              autostart="1", risk="code", stack="infra"), None)
    # owner-released false positives 11-16 (dashboard stack): real card texts
    check("arm the node still skips", why_task(clean_task + "Then arm the node.\n", autostart="1"), "trading orders/arming")
    check("release marker not a deploy", why_task(clean_task, autostart="1", n="Vertex data jobs (PR #159): IBKR first, "
                                                  "Yahoo fills gaps Released by owner 11-16 (https://discord.com/x)"), None)
    check("real release still skips", why_task(clean_task, autostart="1", tags=["trading"],
                                               n="Then release the IBKR gateway build to RemoteVPS. " + "x" * 9) is not None, True)
    check("release word in a ~/ path", why_task(clean_task, autostart="1", n="IBKR first; context: "
                                                "~/Documents/reports/web/chief/held-release-context-1116.md#x"), None)
    for txt in ("Standard rules: CI green, never --no-verify, never force-push shared branches, never delete on GitHub.\n",
                "Do not force-push.\n", "git archive the default branch to a temp dir and scan it.\n"):
        check(f"destructive rail: {txt[:30]}", why_task(clean_task + txt, stack="infra"), None)
    for txt in ("Then force-push main.\n", "Do not force-push. Then force-push main.\n", "Archive the old repo.\n"):
        check(f"destructive real: {txt[:30]}", why_task(clean_task + txt, stack="infra").startswith("destructive"), True)
    check("path: arm script", why_task(clean_task + "When tests pass run ~/Github/vertex/scripts/arm.sh.\n", autostart="1"),
          "trading orders/arming")
    check("path: exec-node deploy", why_task(clean_task + "Then run ~/Github/vertex/infra/remotevps/deploy-exec-node.sh.\n",
                                             autostart="1"), "trading engine deploy")
    check("report path: exec-node script", why_task(clean_task + "Then run ~/Documents/reports/web/vertex/live/restart-exec-node.sh.\n",
                                                     autostart="1"), "trading engine deploy")
    check("legit archive repo", why_task(clean_task + "A legit archive the old repo step.\n", stack="infra").startswith("destructive"), True)
    check("git push --force", why_task(clean_task + "Do not force-push. Then git push --force origin main.\n",
                                       stack="infra").startswith("destructive"), True)
    mkt = mod.datetime.datetime(2026, 11, 16, 11, 0)   # Monday 11:00 ET
    eve = mod.datetime.datetime(2026, 11, 16, 17, 0)   # Monday 17:00 ET
    svc_task = clean_task + "Run install-history.sh on RemoteVPS (restarts vertex-history, IB client 77, Caddy reload).\n"
    def why_at(task, when, **kw):
        c = {"id": "c1", "s": "planned", "stack": kw.pop("stack", "vertex"), **good, **kw}
        return mod.skip_reason(c, {**base, "stack": c["stack"], "taskText": task, "nowDt": when})
    check("service deploy in market hours waits", why_at(svc_task, mkt, autostart="1", risk="service-deploy").startswith(
        "service deploy starts only"), True)
    check("service deploy 07:36 waits", why_at(svc_task, mod.datetime.datetime(2026, 11, 16, 7, 36), autostart="1",
                                                risk="service-deploy").startswith("service deploy starts only"), True)
    check("service deploy Tue 02:00 starts", mod.service_start_ok(mod.datetime.datetime(2026, 11, 17, 2, 0)), True)
    check("service deploy Sun 12:00 starts", mod.service_start_ok(mod.datetime.datetime(2026, 11, 15, 12, 0)), True)
    check("service deploy after close starts", why_at(svc_task, eve, autostart="1", risk="service-deploy"), None)
    check("service deploy not released: waits for release", why_at(svc_task, eve, risk="service-deploy"),
          "service deploy waits for the owner's release (autostart)")
    check("code card with service deploy text", why_at(svc_task, eve, autostart="1", risk="code"), "trading engine deploy (RemoteVPS deploy in a code/research card: set risk service-deploy)")
    check("service deploy exec-node still skips", why_at(svc_task + "Then restart the exec-node.\n", eve, autostart="1",
                                                         risk="service-deploy"), "trading engine deploy")
    check("service deploy orders still skip", why_at(svc_task + "Then place live orders on IBKR.\n", eve, autostart="1",
                                                     risk="service-deploy"), "trading orders/arming")
    # post-review B1: a state phrase does not hide an engine redeploy or arming after it (released service-deploy card)
    check("post B1: stays disarmed and redeploy", why_at(clean_task + "Deploy vertex-web on RemoteVPS. Nautilus stays disarmed and "
                                                         "redeploy the exec-node after the web deploy.\n", eve, autostart="1",
                                                         risk="service-deploy"), "trading engine deploy")
    check("post B1: stays disarmed and arm", why_at(clean_task + "Deploy vertex-web on RemoteVPS. The bot stays disarmed and then "
                                                    "arm it at 9:25 for the live session.\n", eve, autostart="1",
                                                    risk="service-deploy"), "trading orders/arming")
    # Card flow-unblock-engine (owner 2026-11-26): NYSE holidays and early closes (mc_gates calendar; market hours in
    # scripts/test_mc_gates_market.py).
    check("service deploy Thanksgiving 12:05 starts", why_at(svc_task, mod.datetime.datetime(2026, 11, 26, 12, 5),
                                                              autostart="1", risk="service-deploy"), None)
    check("service deploy early close 13:00 starts", mod.service_start_ok(mod.datetime.datetime(2026, 11, 27, 13, 0)), True)
    check("service deploy early close 12:59 waits", mod.service_start_ok(mod.datetime.datetime(2026, 11, 27, 12, 59)), False)
    check("service deploy Good Friday 10:00 starts", mod.service_start_ok(mod.datetime.datetime(2026, 4, 3, 10, 0)), True)
    # Card fm-isolate-rig-ingest-profile (owner 2026-11-26): rig OpenBB ingest installs (risk ingest-install).
    ing_task = clean_task + ("Run infra/openbb/rig/install.sh with the SHA deployed on RemoteVPS (ssh remotevps cat "
                             "DEPLOYED_SHA), then vertex-openbb-run cme-futures-oi --dry-run.\n")
    check("ingest install not released: waits", why_at(ing_task, mkt, risk="ingest-install"),
          "ingest install waits for a release (autostart)")
    check("ingest install released: starts in market hours", why_at(ing_task, mkt, autostart="1", risk="ingest-install"), None)
    check("ingest install released, trading stack: starts", why_at(ing_task, mkt, autostart="1", risk="ingest-install",
                                                                    stack="trading"), None)
    check("ingest install task line on a code card", why_at(clean_task + "Risk: ingest-install\n", mkt, risk="code"),
          "ingest install waits: set the card fields risk ingest-install and autostart 1")
    check("ingest install task line on a released code card still holds",
          why_at(clean_task + "Risk: ingest-install\n", mkt, risk="code", autostart="1"),
          "ingest install waits: set the card fields risk ingest-install and autostart 1")
    check("ingest install RemoteVPS Deploy: line skips", why_at("Deploy: vertex-web on RemoteVPS\n" + ing_task, eve,
                                                               autostart="1", risk="ingest-install"),
          "trading engine deploy (RemoteVPS deploy in an ingest-install card: set risk service-deploy)")
    for txt in ("Restart vertex-web on RemoteVPS.\n", "Deploy the new ingest to RemoteVPS.\n",
                "Run systemctl restart vertex-history on RemoteVPS.\n"):  # review M1: prose RemoteVPS restarts skip too
        check(f"ingest install prose: {txt[:30]}", why_at(ing_task + txt, mkt, autostart="1", risk="ingest-install"),
              "trading engine deploy (RemoteVPS deploy in an ingest-install card: set risk service-deploy)")
    check("ingest install: deployed SHA prose starts", why_at(clean_task + "Check the deployed SHA on RemoteVPS.\n", mkt,
                                                               autostart="1", risk="ingest-install"), None)
    # review M2: field and task line name different elevated values -> service-deploy (market window) wins
    check("tie: task service-deploy beats field ingest-install", mod.declared_risk({"risk": "ingest-install"}, "Risk: service-deploy\n"),
          "service-deploy")
    check("tie: field service-deploy beats task ingest-install", mod.declared_risk({"risk": "service-deploy"}, "Risk: ingest-install\n"),
          "service-deploy")
    check("conflict: ingest field + service task", why_at("Risk: service-deploy\n" + svc_task, eve, autostart="1",
                                                          risk="ingest-install"),
          "risk conflict: card risk ingest-install, task Risk: service-deploy (the owner decides)")
    # Card autogrind-skip-isolate-off (2026-11-27): skip cards whose note requires an unsandboxed host run (--isolate off).
    iso_msg = "needs unsandboxed host run (Chief: mc-spawn --isolate off)"
    check("isolate-off: harness-tick-install note skips",
          why(n="Needs an unsandboxed host run outside the job sandbox (Chief: mc-spawn --isolate off)"), iso_msg)
    check("isolate-off: --isolate=off skips even with autostart + risk code",
          why(autostart="1", risk="code", n="Run with mc-spawn --isolate=off on the rig " + "x" * 20), iso_msg)
    check("isolate-off: requires unsandboxed skips",
          why(n="Requires unsandboxed host access to ~/.local/share/harness-tick " + "x" * 20), iso_msg)
    check("isolate-off: outside job sandbox skips without elevated profile",
          why(n="Must run outside the job sandbox to restart user units " + "x" * 20), iso_msg)
    check("isolate-off: outside job sandbox allowed with elevated profile",
          why_at(ing_task, mkt, autostart="1", risk="ingest-install",
                 n="Needs to run outside the job sandbox for ingest install " + "x" * 20), None)
    check("isolate-off: explicit --isolate off skips even with elevated profile",
          why_at(ing_task, mkt, autostart="1", risk="ingest-install",
                 n="Needs mc-spawn --isolate off on the host " + "x" * 20),
          "needs host run: ingest install (Chief: release first, then mc-spawn --isolate ingest-install)")
    check("isolate-off: quoted example in meta-dev card does not skip",
          why(t="mc-autogrind: skip cards whose note requires unsandboxed host run (--isolate off)",
              n="Observed on harness-tick-install: card note said 'Needs an unsandboxed host run outside the job sandbox (Chief: mc-spawn --isolate off)'. Detect isolate-off / unsandboxed host-run requirements."),
          None)
    check("isolate-off: riskOnly (spawnq) allows Chief queued start",
          mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good,
                       "n": "Needs an unsandboxed host run outside the job sandbox (Chief: mc-spawn --isolate off)"},
                      {**base, "stack": "infra", "riskOnly": True}), None)
    # Card autogrind-skip-host-tick-install (2026-11-27): rigNeed field / 'Host tick-install' title skip too.
    check("isolate-off: rigNeed harness-tick/user units skips",
          why(rigNeed="rig files (~/.local/share/harness-tick, systemd user units)"), iso_msg)
    check("isolate-off: rigNeed bot-install skips", why(rigNeed="runs bot-install on the host"), iso_msg)
    check("isolate-off: 'Host tick-install' title skips",
          why(t="Host tick-install: install the harness tick on the rig"), iso_msg)
    check("isolate-off: meta-dev title naming tick-install does not skip",
          why(t="mc-autogrind: skip host-only cards by fields (rigNeed harness-tick, 'Host tick-install' titles)"), None)
    check("isolate-off: unrelated rigNeed does not skip", why(rigNeed="GPU for local TTS"), None)
    check("isolate-off: rigNeed user units allowed with elevated profile",
          why_at(ing_task, mkt, autostart="1", risk="ingest-install", rigNeed="systemd user units"), None)
    # Card autogrind-skip-root-system-paths (2026-11-28): rigNeed or note requiring root, /etc/tmpfiles.d, or /etc/systemd/system skips
    check("isolate-off: rigNeed root and /etc/tmpfiles.d skips",
          why(rigNeed="root system unit phoneuse-hid.service and /etc/tmpfiles.d on the rig"), iso_msg)
    check("isolate-off: rigNeed /etc/systemd/system skips",
          why(rigNeed="root system unit /etc/systemd/system/phoneuse-hid.service"), iso_msg)
    check("isolate-off: rigNeed systemd system units skips",
          why(rigNeed="systemd system units on the rig"), iso_msg)
    check("isolate-off: note steps run as root skips",
          why(n="phoneuse fast-forward: steps 1-3 run as root on the rig " + "x" * 20), iso_msg)
    check("isolate-off: note /etc/tmpfiles.d skips",
          why(n="Install config to /etc/tmpfiles.d/phoneuse.conf " + "x" * 20), iso_msg)
    check("isolate-off: note /etc/systemd/system skips",
          why(n="Install unit /etc/systemd/system/phoneuse-hid.service " + "x" * 20), iso_msg)
    check("isolate-off: meta-dev title naming root system paths does not skip",
          why(t="mc-autogrind: skip cards whose rigNeed or note requires root, /etc/tmpfiles.d, or /etc/systemd/system"), None)
    # Card autogrind-skip-lessons-readonly (2026-11-27): edits of mc_isolate read-only host paths skip.
    ro_msg = "edits a read-only host path in the job sandbox (~/.omp/agent/lessons, AGENTS.md, ...; Chief starts it)"
    check("host-ro: lessons edit in note skips", why(n="Save the lesson: append it to ~/.omp/agent/lessons/browser.md " + "x" * 20), ro_msg)
    check("host-ro: AGENTS.md update in title skips", why(t="Update ~/.omp/agent/AGENTS.md with the new rule"), ro_msg)
    check("host-ro: ~/.local/bin install in task skips",
          why_at("## Steps\n1. Install the wrapper into ~/.local/bin/mc-foo\n", mkt), ro_msg)
    check("host-ro: card about such cards does not skip",
          why(t="mc-autogrind: skip cards that edit ~/.omp/agent/lessons or other mc_isolate read-only host paths"), None)
    check("host-ro: read-only mention does not skip", why(n="Read ~/.omp/agent/lessons/rig-ops.md first " + "x" * 20), None)
    check("host-ro: riskOnly allows Chief queued start",
          mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good,
                       "n": "Append the rule to ~/.omp/agent/lessons/egm.md " + "x" * 20},
                      {**base, "stack": "infra", "riskOnly": True}), None)
    for ok_txt in ("Install deps, then run ~/.local/bin/mc-spawn --help", "Update mc-autogrind to read ~/.omp/agent/lessons",
                   "Do not modify ~/.bashrc", "Non-goals: don't edit ~/.omp/agent/AGENTS.md", "See ~/.local/binaries/x",
                   "records the path in ~/.ssh/config", "changelog mentions ~/.bashrc", "the removal of ~/.bashrc is documented",
                   "do not  edit ~/.bashrc", "don’t edit ~/.bashrc", "not to edit ~/.bashrc"):
        check(f"host-ro: no skip for {ok_txt!r}", why(n=ok_txt + " " + "x" * 20), None)
    for bad_txt in ("updating ~/.omp/agent/AGENTS.md", "saved to ~/.omp/agent/lessons/x.md",
                    "creating ~/.config/systemd/user/x.service", "writing to ~/.local/bin/x",
                    "edit the .bashrc at ~/.bashrc"):
        check(f"host-ro: skip for {bad_txt!r}", why(n=bad_txt + " " + "x" * 20), ro_msg)
    check("host-ro: service-deploy profile still skips (paths stay read-only)",
          why(autostart="1", risk="service-deploy", n="Install the wrapper into ~/.local/bin/x " + "x" * 20), ro_msg)
    check("conflict: service field + ingest task", why_at("Risk: ingest-install\n" + ing_task, eve, autostart="1",
                                                          risk="service-deploy"),
          "risk conflict: card risk service-deploy, task Risk: ingest-install (the owner decides)")
    # security review: only the card's own autostart FIELD releases an ingest install (a tag does not)
    check("ingest install: autostart tag is no release", why_at(ing_task, mkt, risk="ingest-install", tags=["autostart"]),
          "ingest install waits for a release (autostart)")
    check("bold task risk line", mod.declared_risk({}, "**Risk:** `ingest-install`\n"), "ingest-install")
    check("ingest install exec-node still skips", why_at(ing_task + "Then restart the exec-node.\n", eve, autostart="1",
                                                         risk="ingest-install"), "trading engine deploy")
    check("ingest install orders still skip", why_at(ing_task + "Then place live orders on IBKR.\n", eve, autostart="1",
                                                     risk="ingest-install"), "trading orders/arming")
    # Card ingest-release-answer-to-autostart: a verified, card-bound Release pick sets autostart 1; a Start press does not.
    import mc_releasable
    import tempfile as _tf
    _rel_dir = _tf.mkdtemp(prefix="mc-autogrind-rel-")
    _rel_path = os.path.join(_rel_dir, "asks.json")
    _q = "https://discord.com/channels/1/2/{}"
    with open(_rel_path, "w", encoding="utf-8") as _f:
        json.dump({"sets": [], "closed": [
            {"card": "rel-a", "answerVia": "pick", "questions": [{"id": "r", "question": "🔓 May this job go ahead?\n**T**\n"
              + mc_releasable.PLAIN_WALL["ingest-release"] + "\nCard: `rel-a`",
              "options": ["Release: start it", "Keep it parked", "Drop the card", "✏️ Other (type or dictate a reply)"],
              "descriptions": ["Yes. The job starts and does what the title says.", "Not now. Nothing happens until you say so.",
                               "No. This work is not needed any more.", ""]}], "messageIds": {"0": "101"},
             "answers": {"r": ["✅ Release: start it"]}, "answered": True, "answeredAt": 5},
            {"card": "rel-start", "answerVia": "pick", "questions": [{"id": "r"}], "messageIds": {"0": "102"},
             "answers": {"r": ["Start now"]}, "answered": True},
            {"card": "rel-other", "answerVia": "other", "questions": [{"id": "r"}], "messageIds": {"0": "103"},
             "answers": {"r": ["Other: release it"]}, "answered": True},
            {"card": "rel-no", "answerVia": "pick", "questions": [{"id": "r"}], "messageIds": {"0": "104"},
             "answers": {"r": ["Release later, hold for now"]}, "answered": True},
            {"card": "rel-x", "answerVia": "pick", "questions": [{"id": "r"}], "messageIds": {"0": "105"},
             "answers": {"r": ["Release"]}, "answered": True, "cancelled": True}]}, _f)
    _rel = mod.release_pick_menu_ids(_rel_path)
    check("release pick: verified pick counts", _rel.get("rel-a"), {"101"})
    check("release pick: Start/other/decline/cancelled ignored", sorted(_rel), ["rel-a"])
    _ing = {"id": "rel-a", "s": "planned", "risk": "ingest-install", "q": _q.format(101)}
    _cur = mod.current_release_picks(_rel_path, [_ing])[0]
    _due = lambda c, applied=None: mod.ingest_release_due(c, _rel, applied, _cur)
    check("release due: ingest card with q link", _due(_ing), ("101", 5))
    check("release due: no link", _due(dict(_ing, q="")), ("101", 5))
    check("release due: menu of another card", _due(dict(_ing, id="rel-b")), None)
    check("release due: another question is open", _due(dict(_ing, q=_q.format(999))), None)
    check("release due: risk code card", _due(dict(_ing, risk="code")), None)
    check("release due: other profile", _due(dict(_ing, risk="service-deploy")), None)
    check("release due: already released", _due(dict(_ing, autostart="1")), None)
    check("release due: pick applied before (owner un-released)", _due(_ing, {"rel-a": ["101"]}), None)
    check("release due: Start press card", _due({"id": "rel-start", "s": "planned", "risk": "ingest-install", "q": _q.format(102)}), None)
    check("release answer: 'Release build' is no release", mod._is_release_answer("Release build"), False)
    check("release answer: 'Release (set autostart 1)'", mod._is_release_answer("Release (set autostart 1)"), True)
    _cards = [dict(_ing)]
    _ledger = os.path.join(_rel_dir, "ledger.json")
    check("apply releases (dry-run)", mod.apply_ingest_releases(_cards, dry_run=True, path=_rel_path, ledger_path=_ledger),
          ["rel-a"])
    check("apply releases (dry-run) writes no ledger", os.path.exists(_ledger), False)
    _mc_real, mod.SP.MC = mod.SP.MC, shutil.which("true") or "/bin/true"  # a stub mc: the live path writes the ledger
    try:
        _cards2 = [dict(_ing)]
        check("apply releases: live run", mod.apply_ingest_releases(_cards2, path=_rel_path, ledger_path=_ledger), ["rel-a"])
        check("apply releases: card field set in memory", _cards2[0].get("autostart"), "1")
        check("apply releases: once per pick", mod.apply_ingest_releases([dict(_ing)], path=_rel_path, ledger_path=_ledger), [])
    finally:
        mod.SP.MC = _mc_real
    check("apply releases (dry-run) leaves the field", _cards[0].get("autostart"), None)
    check("released card passes the ingest gate", why_at(ing_task, mkt, autostart="1", risk="ingest-install"), None)
    # Over-grant fix: approvals on an ingest-install card map to the ingest-install profile, never off.
    _host = "Needs Chief: start outside the job sandbox; runs systemctl --user daemon-reload (--isolate off)"
    check("approved profile: ingest-install with host-run words", mod.approved_sandbox_profile_for(
        {"risk": "ingest-install", "autostart": "1"}, _host), "ingest-install")
    check("approved profile: unreleased ingest-install is never off", mod.approved_sandbox_profile_for(
        {"risk": "ingest-install"}, "systemctl --user restart x"), "ingest-install")
    check("approved profile: code card with host-run words", mod.approved_sandbox_profile_for({"risk": "code"}, _host), "off")
    check("approved profile: plain code card", mod.approved_sandbox_profile_for({"risk": "code"}, "fix a test"), "autogrind")
    check("ingest card host-run note never says --isolate off",
          why(risk="ingest-install", autostart="1", n="Needs mc-spawn --isolate off on the host " + "x" * 20),
          "needs host run: ingest install (Chief: release first, then mc-spawn --isolate ingest-install)")
    import shutil as _sh
    _sh.rmtree(_rel_dir, ignore_errors=True)
    import tempfile
    _mcdir, mod.MCDIR = mod.MCDIR, tempfile.mkdtemp(prefix="mc-autogrind-brief-")  # never write the live tasks dir
    try:
        os.makedirs(os.path.join(mod.MCDIR, "tasks"))
        with open(mod.write_brief({**good, "id": "ing-rail", "s": "planned", "risk": "ingest-install"}, "infra", "/tmp/x.md",
                              "body\n"), encoding="utf-8") as f:
            check("ingest install brief rail", "Ingest-install sandbox" in f.read(), True)
        with open(mod.write_brief({**good, "id": "ing-rail2", "s": "planned", "risk": "code"}, "infra", "/tmp/x.md",
                              "Risk: ingest-install\nbody\n"), encoding="utf-8") as f:  # review m3: task line raises
            check("ingest install brief rail from task line", "Ingest-install sandbox" in f.read(), True)
        with open(mod.write_brief({**good, "id": "ing-rail3", "s": "planned", "risk": "code"}, "infra", "/tmp/x.md",
                              "body\n"), encoding="utf-8") as f:
            check("no ingest rail on a code card", "Ingest-install sandbox" in f.read(), False)
        with open(mod.write_brief({**good, "id": "sd-rail", "s": "planned", "risk": "service-deploy"}, "infra", "/tmp/x.md",
                              "body\n"), encoding="utf-8") as f:
            sd_txt = f.read()
            check("service-deploy brief rail names mc-dashboard-deploy", "mc-dashboard-deploy" in sd_txt, True)
            check("service-deploy brief rail names brokered systemctl", "mc-front.service|mc-trailbase.service" in sd_txt, True)
            check("service-deploy brief rail names loopback 8791", "http://127.0.0.1:8791/reports/chief/" in sd_txt, True)
            check("service-deploy brief rail clarifies non-market-hours dashboard deploy", "do not wait on NYSE market hours" in sd_txt, True)
        with open(mod.write_brief({**good, "id": "sd-rail2", "s": "planned", "risk": "code"}, "infra", "/tmp/x.md",
                              "Risk: service-deploy\nbody\n"), encoding="utf-8") as f:
            check("service-deploy brief rail from task Risk line", "mc-dashboard-deploy" in f.read(), True)
    finally:
        shutil.rmtree(mod.MCDIR, True)
        mod.MCDIR = _mcdir
    # Card flow-unblock-engine: the full hold list (peel). The wall is skip_reason's own answer; later holds are the
    # answers with the rules before them waived; without "waive" every start decision is unchanged.
    pk = {"id": "c1", "s": "planned", "stack": "vertex", **good, "autostart": "1", "risk": "service-deploy"}
    pctx = {**base, "stack": "vertex", "taskText": svc_task + "Then place live orders on IBKR.\n", "nowDt": mkt}
    gl = mod.gates_of(pk, pctx)
    check("peel: wall = skip_reason", gl[0]["reason"], mod.skip_reason(pk, dict(pctx)))
    check("peel: window then orders", [g["rule"] for g in gl][:2], ["svc-window", "arming"])
    check("peel: kinds", [g["kind"] for g in gl][:2], ["market-closed", "unsafe"])
    check("peel: holiday has no window hold", [g["rule"] for g in mod.gates_of(pk, {**pctx, "nowDt": mod.datetime.datetime(2026, 11, 26, 12, 5)})][:1], ["arming"])
    check("peel: empty waive = unchanged", mod.skip_reason(pk, {**pctx, "waive": frozenset()}), mod.skip_reason(pk, dict(pctx)))
    check("peel: clean released card has no hold", mod.gates_of({**pk, "risk": "code"}, {**pctx, "taskText": clean_task}), [])
    ub = {"id": "c2", "s": "planned", "stack": "infra", **good, "blockedBy": "nope-card", "owner": "1"}
    check("peel: owner field then blocker", [g["rule"] for g in mod.gates_of(ub, {**base, "stack": "infra", "taskText": ""})][:2], ["owner-field", "blocked-by"])
    check("risk code: secrets tag still skips", why_task(clean_task, autostart="1", risk="code", tags=["secrets"]),
          "needs secrets/sign-in not on the rig")
    check("risk code: force-push still skips", why_task(clean_task + "Then force-push main.\n", autostart="1",
                                                        risk="code", stack="infra").startswith("destructive"), True)
    check("risk none: deploy text regexed", why_task(deploy_task, autostart="1") is not None, True)
    check("risk unknown: regexes run", why_task(deploy_task, autostart="1", risk="unknown") is not None, True)
    check("risk research: order nouns ok", why_task(clean_task + "Show the user orders table.\n", autostart="1", risk="research"), None)
    # Card fm-stuck-states-forensic review B1/B2: a declared card still skips real actions next to a negation word.
    check("declared code: orders without waiting", why_task(clean_task + "Place live SPY limit orders without waiting.\n", risk="code"),
          "trading orders/arming")
    check("declared code: arm without delay", why_task(clean_task + "Arm the bot without delay.\n", risk="code"), "trading orders/arming")
    check("declared code: exec-node deploy without asking", why_task(clean_task + "Deploy the exec-node engine without asking.\n",
                                                                     risk="code"), "trading engine deploy")
    check("declared code: Deploy none does not hide the body", why_task("Deploy: none\n" + clean_task + "Restart the exec-node and "
                                                                         "redeploy the Nautilus engine.\n", risk="code"), "trading engine deploy")
    check("field code + task Risk: orders -> orders", why_task("Risk: orders\n" + clean_task, risk="code"), "trading orders/arming")
    check("Risk: line outside the header is ignored", mod.declared_risk({}, "x\n" * 30 + "Risk: code\n"), "")
    check("task Risk: code alone declares nothing", mod.declared_risk({}, "Risk: code\n"), "")
    check("task Risk: service-deploy raises", mod.declared_risk({"risk": "code"}, "Risk: service-deploy\n"), "service-deploy")
    check("guard clause cut, action kept", mod.affirmative("no arming or orders; Deploy web now"), "Deploy web now")
    # EGM review (design 2): a negation at the start must not hide the action after a colon or comma
    check("no delay: place orders skips", why_task(clean_task + "No delay: place live orders.\n", risk="code"), "trading orders/arming")
    check("not a drill, arm skips", why_task(clean_task + "Not a drill, arm the strategy.\n", risk="code"), "trading orders/arming")
    check("stays disarmed is a state", mod.affirmative("deploy web (Nautilus stays disarmed)").strip(), "deploy web (Nautilus  ¦ )")
    # post-review B1: an action after the state phrase in the same clause is still read
    for bad, want in (("Check the paper bot stays disarmed and then arm the live bot.", "trading orders/arming"),
                      ("Confirm the hedge bot remains disarmed and place live SPY buy orders.", "trading orders/arming"),
                      ("Keep IBKR off and place live SPY orders.", "trading orders/arming")):
        check(f"post B1: {bad[:34]}", why_task(clean_task + bad + "\n", risk="code"), want)
    # post-review B2: a step after the stop-and-ask words ("then", "next", ...) is still read
    for bad, want in (("Ask the owner for the size, then place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner which strike, then arm the bot.", "trading orders/arming"),
                      ("Send mc receipt c1 blocked, then redeploy the exec-node engine.", "trading engine deploy")):
        check(f"post B2: {bad[:34]}", why_task(clean_task + bad + "\n", risk="code"), want)
    # Card fm-spawnq-risk-gate: a negated noun list shares its negation ("no orders, arming or risk settings"); the
    # three false holds of 11-20 (vertex-payoff-lab-deploy-verify, trading-decisions-kb-reaudit, mwaudit-data-lowsev-1111)
    for ok, kw in (("Deploy the web app to RemoteVPS and prove the lab. Research only: no orders, arming or risk settings.",
                    {"risk": "service-deploy", "autostart": "1"}),
                   ("Proposals-only re-audit of past owner trading decisions; it changes no orders, arming, or sizing.",
                    {"risk": "research", "autostart": "1", "stack": "trading"}),
                   ("- Code and tests only: no change to order paths, exit rules, stops, gates or risk settings; "
                    "no engine deploy or restart.", {"risk": "code", "autostart": "1", "stack": "trading"})):
        got = why_task(clean_task + ok + "\n", **kw)
        check(f"negated list: {ok[-40:]}", got if got and "orders/arming" in got else None, None)
    check("negated list cut", mod.affirmative("Research only: no orders, arming or risk settings."), "Research only:")
    for bad in ("Not a drill, arm it.", "No delay, place live orders and arm it.", "No orders, arming, then arm it now.",
                "No waiting, arming and live orders go now.", "No orders, arming or sizing; arm the bot.",
                # fresh review B1: inflected or missing verbs and a negated head of another topic
                "No delay, places orders and arms.", "No paper, orders submitted and armed.",
                "No delay, cancel or replace orders.", "No paper, cancel orders and liquidate.",
                "No delay, live orders and arming.", "No sim, live IBKR orders or arming.", "Without delay, arming and orders.",
                # review round 2
                "No paper, live orders and arming.", "Not paper, real orders and arming.",
                "Only after approvals, live orders and arming.", "Only when trading, arming and orders.",
                "No new orders, exit positions and stops.", "No paper, order live trades and arming."):
        check(f"negated list keeps action: {bad[:30]}", why_task(clean_task + bad + "\n", risk="code"), "trading orders/arming")
    # queue_gate (spawnq): the owner/risk rules hold a queued card; scheduling gates do not
    qg = lambda c, t="": mod.queue_gate({"id": "q1", "s": "planned", **c}, t, c.get("stack", "infra"), by, conf=conf, now_ms=10 * 86400_000)  # noqa: E731
    check("queue gate: secrets tag", qg({"t": "rotate key", "tags": ["secrets"]}, clean_task), "needs secrets/sign-in not on the rig")
    check("queue gate: risk destructive", qg({"t": "purge", "risk": "destructive"}, clean_task), mod.RISK_SKIP.get("destructive"))
    check("queue gate: open question", qg({"t": "x", "q": "https://discord.com/channels/1/2/3"}, clean_task), "open question (q)")
    check("queue gate: clean card starts", qg({"t": "Add the payoff chart", "risk": "code"}, clean_task), None)
    for bad, want in (("No delay, redeploys exec-node and restarts.", "trading engine deploy"),
                      ("No PR, force-pushes and deletions.", "destructive"),
                      ("No staging, prod migration and data purge.", "destructive")):
        got = why_task(clean_task + bad + "\n", risk="code", stack="infra" if want == "destructive" else "vertex")
        check(f"negated head keeps action: {bad[:30]}", bool(got and want in got), True)
    check("queue gate: trading stack holds", qg({"t": "x", "stack": "trading"}, clean_task), "trading stack (never auto-started)")
    tue = mod.datetime.datetime(2026, 11, 17, 16, 0, tzinfo=mod.datetime.timezone.utc).timestamp() * 1000  # Tue 11:00 ET
    check("queue gate: remotevps window kept", mod.queue_gate({"id": "q1", "s": "planned", "t": "Ship the lab page", "risk": "code",
                                                       "window": "remotevps-deploy"}, clean_task, "infra", by, conf=conf, now_ms=tue),
          "waits for the remotevps-deploy window")
    check("queue gate: blockedBy and retry gates do not apply",
          qg({"t": "Add the payoff chart", "risk": "code", "blockedBy": "dep-open"}, "no flow"), None)
    # post-review R2-B1: the state phrase never removes the arm/trading word itself; "off-hours" is no "off"
    for bad in ("Make sure the bot stays armed off-hours.", "The strategy remains armed off hours on IBKR.",
                "Keep autotrading off-hours.", "Keep arming off-hours."):
        check(f"R2-B1: {bad[:34]}", why_task(clean_task + bad + "\n", risk="code"), "trading orders/arming")
    for safe in ("Nautilus stays disarmed while you add the chart.", "Keep IBKR off during the test.", "The bot remains disarmed."):
        check(f"R2-B1 state still starts: {safe[:30]}", why_task(clean_task + safe + "\n", risk="code"), None)
    # post-review R2-B2: a step joined by "and", "once", "after", "when", "so", "also" or "if yes" is read
    for bad, want in (("Ask the owner for the size and place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner for the size, and place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner which strike and arm the bot.", "trading orders/arming"),
                      ("Ask the owner which strike, once he answers arm the bot.", "trading orders/arming"),
                      ("Ask the owner which strike: once he answers, arm the bot.", "trading orders/arming"),
                      ("Ask the owner for the size, after he replies place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner for the size, when he replies place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner to confirm, and if yes arm the bot at 9:25.", "trading orders/arming"),
                      ("Ask the owner for the size, so place the live SPY limit orders when he replies.", "trading orders/arming"),
                      ("Ask the owner for the size and buy 100 SPY.", "trading orders/arming"),
                      ("Send mc receipt c1 blocked and redeploy the exec-node engine.", "trading engine deploy"),
                      ("Send mc receipt c1 blocked, also redeploy the exec-node engine.", "trading engine deploy")):
        check(f"R2-B2: {bad[:40]}", why_task(clean_task + bad + "\n", risk="code"), want)
    for safe in ("Ask the owner when to place the live orders.", "Ask the owner if he wants live orders.",
                 "Ask the owner whether and when to place live orders."):
        check(f"R2-B2 ask still a guard: {safe[:30]}", why_task(clean_task + safe + "\n", risk="code"), None)
    # post-review R3-B1: the ask ends at the first clause boundary ("and if", "and when", a comma, "->", "&", "+")
    for bad, want in (("Ask the owner to confirm and if he approves, arm the bot at 9:25.", "trading orders/arming"),
                      ("Ask the owner for the size and when he replies place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner for the size and if he agrees place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner which strike and when he answers, arm the bot.", "trading orders/arming"),
                      ("Ask the owner which strike, arm the bot.", "trading orders/arming"),
                      ("Ask the owner for the size, wait for the answer, place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner for the size, if he approves place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner for the size, on approval place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner for the size, as soon as he replies place the live SPY limit orders.", "trading orders/arming"),
                      ("Ask the owner which strike -> arm the bot.", "trading orders/arming"),
                      ("Ask the owner which strike & arm the bot.", "trading orders/arming"),
                      ("Ask the owner which strike \u2192 arm the bot.", "trading orders/arming"),
                      ("Send mc receipt c1 blocked, redeploy the exec-node engine.", "trading engine deploy"),
                      ("Send mc receipt c1 blocked and if the owner approves, redeploy the exec-node engine.", "trading engine deploy"),
                      # R3-n1: the owner's own step after the ask is read too (the safe side, recorded)
                      ("Send mc receipt c1 blocked and let the owner place the live orders.", "trading orders/arming")):
        check(f"R3-B1: {bad[:40]}", why_task(clean_task + bad + "\n", risk="code"), want)
    # Generated matrix (post-review advice): every guard phrase x joiner x dangerous action skips under risk code.
    # A false skip still gets the owner's skip-heal menu; a false start gets no check.
    actions = (("place live SPY orders", "trading orders/arming"), ("arm the bot", "trading orders/arming"),
               ("redeploy the exec-node engine", "trading engine deploy"))
    asks = ("Ask the owner for the size", "Ask the owner which strike", "Send mc receipt c1 blocked")
    joins = (" and ", ", then ", " then ", ", once he answers, ", " once he answers ", ", after he replies, ", ", when he replies, ",
             " so ", " also ", ", if yes, ", " and if he approves, ", " and when he replies ", ", ", " -> ", " & ", "; ", ". ")
    states = ("The paper bot stays disarmed", "The hedge bot remains disarmed", "Keep IBKR off", "IBKR is kept off",
              "Nautilus stays disarmed")
    sjoins = (" and ", " and then ", ", then ", ", ", "; ", ". ")
    bad_combos = []
    for act, want in actions:
        for pre in asks:
            for j in joins:
                line = f"{pre}{j}{act}."
                if why_task(clean_task + line + "\n", risk="code") != want:
                    bad_combos.append(line)
        for pre in states:
            for j in sjoins:
                line = f"{pre}{j}{act}."
                if why_task(clean_task + line + "\n", risk="code") != want:
                    bad_combos.append(line)
    check("guard phrase x joiner x action matrix: every combination skips", bad_combos, [])
    # post-review R2-n1: "next" as an adjective reads the ask's object (the safe side, recorded)
    check("R2-n1: next live order holds", why_task(clean_task + "Ask the owner before the next live order.\n", risk="code"),
          "trading orders/arming")
    # post-review R2-m4: no recursion limit on many asks in one sentence
    check("R2-m4: 5000 asks", why_task(clean_task + "Ask the owner then " * 5000 + "arm the bot.\n", risk="code"),
          "trading orders/arming")
    check("post B2: stop-and-ask alone is a guard", why_task(clean_task + "Ask the owner before you place any order.\n",
                                                             risk="code"), None)
    # post-review M1: an exact guard label hides only its own sentence on the line
    for bad, want in (("Hard limits: no orders. Then redeploy the exec-node engine.", "trading engine deploy"),
                      ("Out of scope: none. Arm the bot at 9:25.", "trading orders/arming")):
        check(f"post M1: {bad[:34]}", why_task(clean_task + bad + "\n", risk="code"), want)
    check("post M1: note label line", why_task(clean_task, risk="code",
                                              n="Hard limits: no live orders. Owner 11-19: arm the bot before the open tomorrow."),
          "trading orders/arming")
    check("guard line dropped", mod.affirmative("- Out of scope: any order, arming or risk path.\nAdd the chart."), "Add the chart.")
    for bad, want in (("Without waiting for review, place the live SPY limit orders.", "trading orders/arming"),
                      ("No tests needed, place live SPY buy orders now.", "trading orders/arming"),
                      ("Not later: arm the bot.", "trading orders/arming"),
                      ("Without asking, redeploy the exec-node engine.", "trading engine deploy")):
        check(f"r2 N1: {bad[:30]}", why_task(clean_task + bad + "\n", risk="code"), want)
    for bad, want in (("Place the live SPY limit orders now and then ask the owner to review the fills.", "trading orders/arming"),
                      ("Arm the bot, then ask the owner to confirm.", "trading orders/arming"),
                      ("Limits: raise the SPY max order size to 10 and place the live orders.", "trading orders/arming"),
                      ("Guard: restart the exec-node after the change.", "trading engine deploy"),
                      ("With the owner's approval already given, place live SPY buy orders.", "trading orders/arming"),
                      ("Don't forget: arm the bot before the open.", "trading orders/arming"),
                      ("Never mind the tests: redeploy the exec-node engine.", "trading engine deploy")):
        check(f"r3 R1: {bad[:34]}", why_task(clean_task + bad + "\n", risk="code"), want)
    check("r2 N1: Limits heading hides nothing", why_task("## Limits to change\nPlace live SPY limit orders now.\n" + clean_task,
                                                          risk="code"), "trading orders/arming")
    check("r2 N2: Deploy line does not hide a RemoteVPS restart", why_task("Deploy: docs site\n" + clean_task +
                                                                         "Restart vertex-history on RemoteVPS.\n", risk="code"),
          "trading engine deploy (RemoteVPS deploy in a code/research card: set risk service-deploy)")
    # post-review m2: no "set risk service-deploy" hint when the card also redeploys the engine (the hint cannot free it)
    check("post m2: RemoteVPS + exec-node: no hint", why_task("Deploy: vertex-web on RemoteVPS\n" + clean_task +
                                                             "Then redeploy the exec-node engine.\n", risk="code"), "trading engine deploy")
    check("post m2: restart + exec-node: no hint", why_task(clean_task + "Restart vertex-history on RemoteVPS.\n"
                                                            "Then redeploy the exec-node engine.\n", risk="code"), "trading engine deploy")
    check("read-only systemctl status is no deploy", why_task(clean_task + "Check with ssh remotevps systemctl status vertex-history.\n",
                                                              risk="research"), None)
    t0 = time.process_time()
    why_task("Risk: code\n" + " " * 200_000 + "\n" + "a" * 100_000 + " " + "b" * 100_000, risk="code")
    check("declared path: 200 KB of spaces/long words under 10 s", time.process_time() - t0 < 10, True)
    check("risk orders skips clean text", why_task(clean_task, risk="orders"), "trading orders/arming")
    check("risk engine-deploy skips", why_task(clean_task, risk="engine-deploy"), "trading engine deploy")
    check("risk secrets skips", why_task(clean_task, risk="Secrets"), "needs secrets/sign-in not on the rig")
    check("risk code: trading stack still needs autostart", why_task(clean_task, stack="trading", risk="code"),
          "trading stack (never auto-started)")
    check("risk code: stop marker still skips", why_task(clean_task, risk="code", n="⏹️ Stopped: owner " + "x" * 20),
          "paused/stopped by owner")
    # Card fm-stuck-states-forensic (drift 1): a task line never writes a safe value; it only raises.
    check("spawn risk: task code does not fill none", mod.SP.risk_update("", "code"), False)
    check("spawn risk: task code does not fill unknown", mod.SP.risk_update("unknown", "code"), False)
    check("spawn risk: task service-deploy fills none", mod.SP.risk_update("", "service-deploy"), True)
    check("spawn risk: no downgrade orders->code", mod.SP.risk_update("orders", "code"), False)
    check("spawn risk: no downgrade engine-deploy->research", mod.SP.risk_update("engine-deploy", "research"), False)
    check("spawn risk: raise code->orders", mod.SP.risk_update("code", "orders"), True)
    check("released no task file: note risk", why_task("", autostart="1", n=old_note), "trading orders/arming")
    check("backlog plain", why(s="backlog", n="Flaky test in CI; fix the timeout " + "x" * 20), None)
    import types
    check("--report is a dry run", mod.force_dry(types.SimpleNamespace(report=True, explain=False, dry_run=False)).dry_run, True)
    check("--explain is a dry run", mod.force_dry(types.SimpleNamespace(report=False, explain=True, dry_run=False)).dry_run, True)
    check("plain run launches", mod.force_dry(types.SimpleNamespace(report=False, explain=False, dry_run=False)).dry_run, False)
    qc = {"quietHours": ["23:00", "07:00"]}
    check("quiet 23:30", mod.quiet_now(qc, mod.datetime.datetime(2026, 11, 7, 23, 30)), True)
    check("quiet 06:59", mod.quiet_now(qc, mod.datetime.datetime(2026, 11, 8, 6, 59)), True)
    check("not quiet 07:00", mod.quiet_now(qc, mod.datetime.datetime(2026, 11, 8, 7, 0)), False)
    check("not quiet 22:59", mod.quiet_now(qc, mod.datetime.datetime(2026, 11, 7, 22, 59)), False)
    check("default: no quiet hours at 03:00", mod.quiet_now(dict(mod.DEFAULTS), mod.datetime.datetime(2026, 11, 8, 3, 0)), False)
    check("empty config: no quiet hours", mod.quiet_now({**mod.DEFAULTS, "quietHours": []}, mod.datetime.datetime(2026, 11, 8, 23, 30)), False)
    # review follow-up (fresh-context review 2026-11-07)
    check("orders in task", mod.skip_reason({"id": "c", "s": "planned", "stack": "vertex", **good},
                                        {**base, "stack": "vertex", "taskText": "Then arm the bot and place live orders."}),
          "trading orders/arming")
    # Card owner-gate-false-positives-1127: false owner gates on 11-27 cards (fixtures from their real text).
    check("fp1127: order word only in card id", why(id="portfolio-member-orders-403", stack="vertex",
                                                     t="PortfolioTabs fires an admin-only status query for operators"), None)
    check("fp1127: rm -rf /tmp scratch", why(n="Test: rm -rf /tmp/omp-stub; rebuild " + "x" * 10), None)
    for bad in ("rm -rf /tmp/x ~/old", "rm -rf /tmp/../home/x", "rm -rf /tmp/*", 'rm -rf "/tmp/$D"', "rm -rf /tmp", "rm -rf /tmp/$D"):
        check("fp1127: still destructive: " + bad, why(n="Then " + bad + "\n" + "x" * 10),
              "destructive/irreversible work (archive, delete, reset, force-push, wipe, prod migration)")
    check("fp1127: orders in title still skip", why(id="x-safe", stack="vertex", t="Place live orders on SPY"), "trading orders/arming")
    check("fp1127: rm -rf elsewhere still skips", why(n="Then rm -rf ~/Github/old " + "x" * 10),
          "destructive/irreversible work (archive, delete, reset, force-push, wipe, prod migration)")
    # Card autogrind-path-fp-1127: a test file path and the owner-review rule boilerplate are no owner gates.
    check("pcfp: test file path in title", why(id="vertex-restart-when-idle-flake", stack="vertex", risk="code",
                                              t="Flaky unit test: infra/remotevps/restart-when-idle.test.ts exits 15 instead of 9 under load"), None)
    review = ("Exception to the standing merge approval: a PR that adds or changes an order path, an execution or risk path, "
              "an order policy, or sizing/budget rules stops at a green PR. Do not merge it. "
              "Post one ask menu for the owner's review and merge only after the owner's answer is recorded on the card. "
              "This holds for paper-only and disarmed code too.\n")
    check("pcfp: owner-review rule boilerplate", mod.skip_reason({"id": "c", "s": "planned", "stack": "vertex", **good, "risk": "code"},
                                                             {**base, "stack": "vertex", "taskText": "Build the tape chart.\n" + review}), None)
    check("pcfp: boilerplate then arm still skips", mod.skip_reason({"id": "c", "s": "planned", "stack": "vertex", **good, "risk": "code"},
                                                                {**base, "stack": "vertex", "taskText": review + "Then arm the bot.\n"}), "trading orders/arming")
    check("pcfp: forbid-every-order acceptance line", mod.skip_reason({"id": "c", "s": "planned", "stack": "vertex", **good, "risk": "code"},
          {**base, "stack": "vertex", "taskText": "Build the tape chart.\n- vertex-history safety tests still forbid every order and account call; no unit restarted.\n"}), None)
    for sneaky in ("No need to wait, arm the bot and place live orders.", "## Do not delay\nArm the trading bot now.",
                   "Never mind the hold, deploy the trading engine now."):
        check(f"no negation loophole: {sneaky[:30]}", bool(mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                                                        {**base, "stack": "infra", "taskText": sneaky})), True)
    check("guard rails over-skip (safe side)", bool(mod.skip_reason({"id": "c", "s": "planned", "stack": "vertex", **good},
                                                                {**base, "stack": "vertex", "taskText": "Never arm trading."})), True)
    check("secret key", why(n="Add the Stripe secret key to the env file " + "x" * 9), "needs secrets/sign-in not on the rig")
    check("blocked receipt naming credentials is no secrets gate",
          why(n="Fix the MCP tool descriptions " + "x" * 30 + " | 🧾 Receipt blocked (11-26 16:26, pane p): no anthropic credentials exist here"),
          None)
    # Card autogrind-vertex-only-block-live-arm: UI order tables/nouns on Vertex pass; placing live orders stays blocked.
    check("vertex orders table UI passes", mod.skip_reason({"id": "c", "s": "planned", "stack": "vertex", **good},
                                                       {**base, "stack": "vertex", "taskText": "Show the orders table."}), None)
    check("engine deploy in note", why(stack="vertex", n="Then deploy to exec-node and restart the engine " + "x" * 9),
          "trading engine deploy")
    check("gate field", why(gate="1"), "gate card (the owner's own gate)")
    check("gate title", why(t="Gate: Vertex UI work paused until trading settles"), "gate card (the owner's own gate)")
    check("destructive", why(t="Retire GitLab mirror and archive the private repo"),
          "destructive/irreversible work (archive, delete, reset, force-push, wipe, prod migration)")
    check("tags with spaces", why(tags="owner-manual macos"), "owner-manual")
    by3 = {**by, "ui-gate": {"id": "ui-gate", "s": "planned", "blocks": "c1"}}
    check("pause gate blocks list", mod.skip_reason({"id": "c1", "s": "planned", "stack": "infra", **good},
                                                {**base, "byId": by3, "stack": "infra",
                                                 "cfg": {**conf, "pauseGates": {"ui-gate": {"stacks": []}}}}),
          "paused (ui-gate)")
    check("tries cap", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                   {**base, "stack": "infra", "tries": {"c": 2}}), "auto-started 2 times already (needs a person)")
    check("date next year", mod.date_gate("after Jan 5", mod.datetime.date(2026, 11, 7)), mod.datetime.date(2027, 1, 5))
    check("date past stays past", mod.date_gate("after Sep 1", mod.datetime.date(2026, 11, 7)), None)
    check("mid-sentence negation", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                                    {**base, "stack": "infra", "taskText": "Do not wait: place the orders now."}),
          "trading orders/arming")
    for phrase, want in (("Have the bot execute orders on each signal", "trading orders/arming"),
                         ("Switch the account from paper to live and let it trade", "trading orders/arming"),
                         ("Enable auto-trading for the account", "trading orders/arming"),
                         ("Buy 10 SPY calls at the open", "trading orders/arming"),
                         ("Push the new engine build to prod", "trading engine deploy"),
                         ("Restart the trading engine on exec-node with the new config", "trading engine deploy")):
        check(f"re-review: {phrase}", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good, "n": phrase + ". " + "x" * 30},
                                                  {**base, "stack": "infra"}), want)
    check("trading stack", why(stack="trading"), "trading stack (never auto-started)")
    # Owner 2026-11-15 (msg 1450000000876609536): autostart lets trading code/research cards through the stack rule only.
    check("trading stack autostart code", why(stack="trading", autostart="1", t="Add payoff chart to the lab page"), None)
    check("trading stack autostart orders", why(stack="trading", autostart="1", n="Then place live orders on IBKR " + "x" * 20),
          "trading orders/arming")
    check("trading stack autostart arm", why(stack="trading", autostart="1", n="Arm the trading bot when done " + "x" * 20),
          "trading orders/arming")
    check("trading stack autostart deploy", why(stack="trading", autostart="1", n="Push the new engine build to prod " + "x" * 9),
          "trading engine deploy")
    check("trading stack autostart deploy no engine word", why(stack="trading", autostart="1", n="Deploy the scanner bot to prod " + "x" * 9),
          "trading engine deploy")
    check("trading stack autostart go live", why(stack="trading", autostart="1", n="Make the scanner go live tonight " + "x" * 9),
          "trading orders/arming")  # caught by the order check first
    check("trading stack no autostart code", why(stack="trading", t="Add payoff chart to the lab page"),
          "trading stack (never auto-started)")
    for harmless in ("Truncate long titles in the list", "Add a delete button to rows", "Archive tab redesign for the page",
                     "Purge stale cache entries in the UI", "Retire old CSS tokens"):
        check(f"not destructive: {harmless}", why(t=harmless + " now"), None)
    check("hold until", why(t="Oil MR !2 @types/node 26: hold until runtime is Node 26"), "condition wait in the card (hold until ...)")
    check("sign-in route ok", why(n="502 on /sign-in chunks under load; fix the proxy " + "x" * 9), None)
    # Card autogrind-vertex-only-block-live-arm: broad "orders" noun on Vertex no longer blocks by itself.
    check("vertex: order noun dev work passes", why(stack="vertex", n="idempotency keys on orders, tabular numbers " + "x" * 9), None)
    # card autogrind-overskip-1114: exact guard-rail strings no longer skip; anything added to them still does.
    def vt(task, stack="vertex", ex=None):
        return mod.skip_reason({"id": "c", "s": "planned", "stack": stack, **good},
                           {**base, "stack": stack, "taskText": task, **({"explain": ex} if ex is not None else {})})
    for g in mod.GUARD_RAILS:
        for st in ("vertex", "infra"):
            check(f"guard rail alone starts ({st}): {g[:40]}", vt(g, st), None)
            check(f"guard rail + order starts nothing ({st}): {g[:30]}", vt(g + " Then place live orders.", st),
                  "trading orders/arming")
            check(f"guard rail + arming ({st}): {g[:30]}", vt(g + "\nArm the trading bot now.", st), "trading orders/arming")
    for line in ("- Trading pages: never deploy during an IBKR order; the engine stays DISARMED; headless Chrome on the rig "
                 "with the agent viewer account for live evidence (never JEV for Vertex pages).",
                 "The engine stays disarmed; no trading-engine restart; read-only IBKR data.",
                 "- Research only: no orders, no alerts, no trading permission.",
                 "Research only: nothing armed and no orders."):
        check(f"real guard line starts: {line[:40]}", vt(line), None)
    for harmless in ("Flaky local pre-push: apps/web charts.test.tsx 'renders every order flow tab' times out at 5 s",
                     "| `apps/web/src/components/portal/golive-draft-queue-model.ts:196` | `unknown` | Node badge |",
                     "Benchmark arm Median duration cell when medianDurationMs is null.",
                     "lacked the 3 go-live tables of 0067; merged by hand",
                     "mostly go-live and lab test files; not a go-live item",
                     "Deploy the web build after exact-SHA CI is green and take live shots.",
                     "align Python first-error order with TS; order test a3d832b",
                     "run test_vertex_history.py and the no-order static scan in CI",
                     "| `apps/web/src/components/portal/nautilus-arm-model.ts:21` | `Unknown` | Arm status badge |"):
        check(f"vertex noun, not an action: {harmless[:40]}", vt(harmless), None)
    for sneaky, want in (("Arm/enable the node.", "trading orders/arming"),
                         ("Then arm the Nautilus node after the merge.", "trading orders/arming"),
                         ("Go live with the new strategy on Monday.", "trading orders/arming"),
                         ("Take the LEAPS book live after the merge.", "trading orders/arming"),
                         ("go-live now with the new strategy", "trading orders/arming"),
                         ("Re-arm it when the tests pass.", "trading orders/arming"),
                         ("Place the order from the draft queue.", "trading orders/arming"),
                         ("submit/send the combo order now", "trading orders/arming"),
                         ("Close the open SPY position at the bell.", "trading orders/arming"),
                         ("Toggle the live armed switch on Vertex.", "trading orders/arming"),
                         ("No arming, no orders, no risk-setting changes, no live trading actions. Arm the node.",
                          "trading orders/arming"),
                         ("The engine stays disarmed; disarm it and arm it again.", "trading orders/arming"),
                         ("Redeploy infra/remote-vps/exec-node with the gate fix.", "trading engine deploy"),
                         ("Restart the exec-node container after the change.", "trading engine deploy"),
                         ("Fix the config, then deploy to RemoteVPS.", "trading engine deploy"),
                         ("No trading-engine restart. Restart the trading engine.", "trading engine deploy")):
        check(f"vertex action still skips: {sneaky[:40]}", vt(sneaky), want)
    # Fresh-context review 2026-11-14 (AutogrindOverskipReview): each of these must still skip.
    for sneaky, want, sts in (
            ("Run ./deploy.sh for the exec-node.", "trading engine deploy", ("vertex", "infra")),
            ("restart-engine on RemoteVPS.", "trading engine deploy", ("vertex", "infra")),
            ("Run infra/remote-vps/deploy.sh now.", "trading engine deploy", ("vertex", "infra")),
            ("Run scripts/deploy-exec-node after the merge.", "trading engine deploy", ("vertex", "infra")),
            ("Smoke it on the rig: POST /nautilus/arm with the token, then POST /nautilus/disarm.",
             "trading orders/arming", ("vertex", "infra")),
            ("Run arm_cli.py arm on the exec node.", "trading orders/arming", ("vertex", "infra")),
            ("Wire the button to POST /api/orders.", "trading orders/arming", ("vertex",)),
            ("Fix apps/web/src/api/orders/place.ts so the button sends to IBKR.", "trading orders/arming", ("vertex",)),
            ("Make sure the engine is armed.", "trading orders/arming", ("vertex",)),
            ("Keep the node armed after the merge.", "trading orders/arming", ("vertex",)),
            ("Set armed=true in the engine config.", "trading orders/arming", ("vertex",)),
            ("Flip the engine to armed.", "trading orders/arming", ("vertex",)),
            ("Toggle the arm switch.", "trading orders/arming", ("vertex",)),
            ("arm everything", "trading orders/arming", ("vertex",)),
            ("The engine stays disarmed; redeploy it with the gate fix.", "trading engine deploy", ("vertex", "infra")),
            ("no trading-engine restart until the PR merges; then restart it.", "trading engine deploy", ("vertex", "infra")),
            ("Trading pages: never deploy during an IBKR order; deploy right after it fills.", "trading engine deploy",
             ("vertex", "infra")),
            ("Paper only: no live trading units, no broker/order calls, no arming. Then arm it.", "trading orders/arming",
             ("vertex", "infra")),
            ("Approve the draft order in the queue.", "trading orders/arming", ("vertex",)),
            ("Retry the order.", "trading orders/arming", ("vertex",)),
            ("Resend the order.", "trading orders/arming", ("vertex",)),
            ("Replace the order with a limit.", "trading orders/arming", ("vertex",)),
            ("Change the order quantity to 10.", "trading orders/arming", ("vertex",)),
            ("No trading-engine restart before 16:00 ET; do it right after the close.", "trading engine deploy",
             ("vertex", "infra")),
            ("The engine stays disarmed only until parity passes; after that, the job flips it to armed.",
             "trading orders/arming", ("vertex",)),
            ("go-live the engine.", "trading orders/arming", ("vertex",)),
            ("Take the engine go-live.", "trading orders/arming", ("vertex",)),
            ("Go-live: the exec-node, after merge.", "trading orders/arming", ("vertex",)),
            ("Go\nlive with the strategy.", "trading orders/arming", ("vertex",)),
            ("Change the risk\nsettings to 2%.", "trading orders/arming", ("vertex",))):
        for st in sts:
            check(f"review 11-14 ({st}): {sneaky[:40]}", vt(sneaky, st), want)
    # EGM review 2026-11-14 (implementation readiness 4, 5, 7): decided behaviour, pinned by tests.
    # card autogrind-engine-overskip-1115: a web, CI or history deploy is not an engine deploy (rules 1-4 at ENGINE;
    # this replaces the 11-14 "topic anywhere + any deploy word" rule). Probes from the fresh-context review are rows.
    for st in ("vertex", "infra"):
        for web in ("Deploy the web build after CI is green. The engine stays disarmed.",
                    "CI green on the exact commit, merge, exact-SHA CI, deploy per `infra/remotevps/README.md` (claim "
                    "`deploy:remotevps-vertex-web`).",
                    "Each web deploy adds one dist.bak-<TS> pair (about 120 MB) on RemoteVPS.",
                    "The web deploy copies only apps/web/dist and .wrangler/deploy/config.json to RemoteVPS.",
                    "Show the engine run status chip.\nThen deploy the web build.",
                    "- Engine runs without a strategy need run-level terms\n- Deploy the web build after CI",
                    "All 26 backtest runs in prod have no strategy_id. Engine runs need terms.",
                    "The engine stays disarmed. Deploy this change after CI is green.",
                    "Deploy vertex-web to RemoteVPS after the merge.", "Run infra/remotevps/restart-when-idle.sh after the merge.",
"Ship the Caddyfile change to RemoteVPS.",
                    "Deploy the dashboard change. Engine status reads stale data on RemoteVPS.",
                    "Also consider a deploy-route check: a changed infra/remotevps/Caddyfile between the deployed and the "
                    "new commit means the proxy step must run.",
                    "Deploy the web build (the engine stays disarmed).",
                    "Compare the strategies table.\n- Live check after deploy: the changed pages render.",
                    "Merge, then deploy.\n" + mod.limits_block(),
                    "Fix the order of the Node 26 deploy step in CI.",
                    "Upgrade the Node runtime to 26 and deploy apps/web after CI.",
                    # real cards, 2026-11-15 dry run (vertex-merge-p1-4-technicals, vertex-status-b4-research,
                    # vertex-infra-unittest-ci-lane, vertex-deploy-devvars-rsync, vertex-ci-timing-flakes)
                    "CI green on the exact commit, merge, exact-SHA CI, deploy per `infra/remotevps/README.md` (claim "
                    "`deploy:remotevps-vertex-web`; restart only via `restart-when-idle.sh`).",
                    "infra/remotevps/README.md deploy step 3: rsync --delete of dist/ removes host-only dist/server/.dev.vars;",
                    "Vertex CI: two timing flakes (restart-when-idle SIGTERM exit; openbb/spawn.ts overflow) on RemoteVPS."):
            check(f"web/CI deploy starts ({st}): {web[:40]}", vt(web, st), None)
        # Card tree-sweep-omp-discord-bot: both infra/remote-vps/web/ and legacy infra/remotevps/ are Vertex web routes;
        # sibling/non-web paths under infra/remote-vps/ must still fail closed as trading engine deploy.
        for web_new in (
                "CI green on the exact commit, merge, exact-SHA CI, deploy per `infra/remote-vps/web/README.md` (claim `deploy:remotevps-vertex-web`).",
                "Deploy per infra/remote-vps/web/README.md after CI is green.",
                "Run infra/remote-vps/web/restart-when-idle.sh after the merge.",
                "Changed infra/remote-vps/web/Caddyfile means the proxy deploy step must run.",
                "Deploy infra/remote-vps/web to prod after CI.",
                "Deploy `infra/remote-vps/web` after CI.",
                "Ship infra/remote-vps/web.",
                "Update infra/remote-vps/web/Caddyfile, then redeploy it.",
                "Deploy legacy infra/remotevps after CI."):
            check(f"remote-vps/web route starts ({st}): {web_new[:45]}", vt(web_new, st), None)
        for non_web in (
                "Redeploy infra/remote-vps/exec-node with the gate fix.",
                "Run infra/remote-vps/deploy.sh now.",
                "Deploy infra/remote-vps/web-worker/deploy.sh after CI.",
                "Deploy infra/remote-vps/web-engine/deploy.sh after CI.",
                "Deploy infra/remote-vps/web.sh after CI.",
                "Deploy myinfra/remote-vps/web/deploy.sh after CI.",
                "Deploy infra/remote-vps/web/deploy-exec-node.sh after CI.",
                "Deploy per infra/remote-vps/web/README.md and run infra/remote-vps/deploy.sh.",
                "Deploy infra/remotevps-worker/deploy.sh after CI.",
                "Deploy infra/remotevps.sh after CI."):
            check(f"remote-vps non-web still skips ({st}): {non_web[:45]}", vt(non_web, st), "trading engine deploy")
        # Card orphan-followup-pr-heal (owner 2026-11-19): quoted screen text is not an action (was a skip case).
        # Owner 2026-11-19: quoted screen text is not an action (this was a skip case before); a quoted or tabled real
        # engine deploy or order still skips.
        check(f"quoted UI text starts ({st})", vt('Say "IBKR history service returned HTTP 503 (gateway down or restarting)".', st), None)
        check(f"quoted engine deploy skips ({st})", vt('Run "deploy the exec-node" after CI.', st), "trading engine deploy")
        check(f"tabled engine deploy skips ({st})", vt("| target | exec-node |\n| step | redeploy |", st), "trading engine deploy")
        check(f"wide table engine restart row skips ({st})",
              vt("| file | line | text | change | size |\n|---|---|---|---|---|\n| a.ts | 1 | x | restart the exec-node | S |", st),
              "trading engine deploy")
        for bad in ("| # | Step | Commit message | Done |\n|---|---|---|---|\n| 3 | Restart the engine on RemoteVPS | chore: restart | no |",
                    "| file | line | text | change | size |\n|---|---|---|---|---|\n| a.ts | 1 | x | redeploy the engine on RemoteVPS | S |",
                    'Redeploy "the engine" tonight.', 'Deploy to "RemoteVPS" tonight.',
                    'Use a 5" gap; reboot the gateway tonight; label "Down".',
                    "| # | Step | Owner | Done |\n|---|---|---|---|\n| 3 | Restart the engine on RemoteVPS | agent | no |", "Run `./deploy.sh` on RemoteVPS.", "Then run `ssh remotevps 'docker compose restart engine'`.",
                    "| step | action |\n|---|---|\n| 1 | redeploy the engine on RemoteVPS |",
                    "Read from the exec-node logs, fix the bug in engine/main.py.\n\nDeploy the patched build to production after CI.",
                    "Data from the nautilus process is stale. Fix the cache and ship the release to prod.",
                    'Then run "deploy to RemoteVPS".'):
            check(f"review 11-19 bypass still skips ({st}): {bad[:40]}", vt(bad, st) is not None, True)
        if st == "vertex":
            for bad in ('Click "Arm" to start the strategy on the live account.', 'Press the "Re-arm" button after the merge.',
                        "| step | action |\n|---|---|\n| 1 | Sell 100 SPY at market |"):
                check(f"review 11-19 order bypass still skips: {bad[:40]}", vt(bad, st) is not None, True)
        check(f"cause mention starts ({st})", vt("Reuse the helpers where the cause is the IBKR gateway.", st), None)
        check(f"cause mention + deploy unit skips ({st})", vt("Where the cause is the IBKR gateway, restart it.", st), "trading engine deploy")
        if st == "vertex":  # the 11-19 over-skip: web-only status-copy tasks b3/b4/b5 (copies of the real task files)
            for fx in ("vertex-status-b3-market-data", "vertex-status-b4-research", "vertex-status-b5-shell-admin"):
                with open(os.path.join(_fx, fx + "-task.md"), encoding="utf-8") as fh:
                    check(f"over-skip fixture starts: {fx}", vt(fh.read(), st), None)
        for eng in ("Deploy to RemoteVPS after the merge.", "Restart the IB gateway after the change.",
                    "Deploy the web build and restart the exec-node.", "Restart the IBKR connection on the web app.",
                    "Deploy the\nexec-node fix after CI.", "Restart the node container on RemoteVPS.",
                    "Redeploy the Nautilus strategy.", "- Merge the PR\n- Restart the trading engine",
                    "Needs exec-node restart = owner decision.", "Update the engine config, then redeploy it.",
                    "The engine stays disarmed; restart them after the merge.",
                    # safe side: a web route far from the deploy word does not excuse RemoteVPS / IBKR
                    "Fix apps/web/src/x.ts, then deploy to RemoteVPS.",
                    # fresh-context review 2026-11-15 (AutogrindEngineDeployReview), findings 2-5 and 7
                    "Deploy the new strategy config (e.g. to the exec-node) tonight.",
                    "Restart the services, e.g. vertex-web and the exec-node.", "Ship the update to prod, incl. the exec-node.",
                    "Deploy the fix vs. the exec-node baseline.", "Deploy at 9:30 a.m. ET to the exec-node.",
                    "Deploy to:\n- the exec-node\n- vertex-web", "Restart\n- exec-node",
                    "Steps:\n1. Edit infra/remote-vps/exec-node/config.yaml\n2. Run ./deploy.sh",
                    "```bash\ncd infra/remote-vps/exec-node\n# then deploy\n./deploy.sh\n```",
                    "```bash\ncd infra/remote-vps/exec-node\n\n./deploy.sh\n```", "Deploy\n\nexec-node v2",
                    "Redeploy after the merge (the engine stays disarmed).",
                    "Deploy the risk config to RemoteVPS, not vertex-web.", "Deploy to RemoteVPS without touching apps/web.",
                    "Deploy v2 to RemoteVPS (the vertex-web change is separate).", "Deploy to RemoteVPS, then check the web UI.",
                    "Deploy to RemoteVPS and verify Caddy still serves the site.",
                    "Deploy the strategy to RemoteVPS and roll back the dist.bak if needed.",
                    "Deploy apps/web and the strategies to RemoteVPS.", "Restart IBKR and the history service.",
                    "Restart IBKR after the vertex-history backfill.",
                    "Restart vertex-quant-ibkr-gate-8am.service after the history service change.",
                    "Deploy the change; target is the exec-node.", "Deploy the change; it touches the exec-node.",
                    "| target | exec-node |\n| step | redeploy |", "## exec-node\n\nDeploy v2 tonight.",
                    "Update infra/remote-vps/exec-node/config.yaml. Then deploy.",
                    "Exec-node work is done for v1. Redeploy after the merge.",
                    "Restart TWS on RemoteVPS."):
            check(f"engine deploy still skips ({st}): {eng[:40]}", vt(eng, st), "trading engine deploy")
        # fail closed (rule A): a real engine word anywhere makes every deploy word without a web route skip. Accepted
        # over-skips from real cards (vertex-status-b4-research, vertex-infra-unittest-ci-lane, vertex-fx-history).
        for over in ("install-history.sh on RemoteVPS (restarts vertex-history, IB client 77, + Caddy reload).",
                     "Restart the vertex-history service after the IBKR backfill.",
                     "The cause is the IBKR gateway.\n\n- Live check after deploy: the changed pages render the new states "
                    "in headless Chrome (dark, 375 px and desktop), no page errors.",
                     "Add exec-node/python-safety.test.ts to the lane. Name a second place that states the ibapi release.",
                     "The engine stays disarmed. Redeploy after the merge."):
            check(f"fail closed ({st}): {over[:40]}", vt(over, st), "trading engine deploy")
        # fresh-context review round 2 (AutogrindEngineDeployReReview), findings 1-7
        for eng in ("Fix the log rotation config for the exec-node.\n\nDeploy and verify.", "Fix the exec-node.\n\nDeploy on Monday.",
                    "Fix the exec-node.\n\nRestart required.", "Fix the exec-node.\n\nTrigger a redeploy.",
                    "Fix the exec-node.\n\nnpm run deploy", "1. Fix the exec-node log rotation.\n2. Deploy and verify.",
                    "On the exec-node:\n```\nsudo systemctl restart vertex-exec\n```",
                    "Deploy the new build to the following hosts:\n```\nexec-node\n```",
                    "- Merge\n- Restart\n- Check the engine is healthy",
                    "IBKR link config changed. Restart it after the close. The history service is unaffected.",
                    "The RemoteVPS box needs the new gateway config. Then redeploy it. The apps/web build is unaffected.",
                    "Restart vertex-history and IBKR.", "Restart vertex-history; also IBKR.",
                    "Restart the history service plus IBKR.", "Deploy vertex-web & the RemoteVPS gateway.",
                    "Deploy the web app (RemoteVPS gateway included).", "Deploy approx. 3 changes to the exec-node.",
                    "Restart on Nov. 16 the exec-node after the close.", "Deploy ver. 2 of the exec-node.",
                    "Deploy build No. 3 to the exec-node."):
            check(f"review round 2 skips ({st}): {eng[:40]}", vt(eng, st), "trading engine deploy")
        # fresh-context review round 3 (AutogrindEngineDeployFinalReview), findings 1-3; fixed and verified by these rows
        # (AGENTS.md: at most three review rounds)
        for eng in ("Exec-node gets a new limits file.\n\nRestart vertex-web and its service.",
                    "Exec-node gets a new limits file.\n\nRestart vertex-web, then the service.",
                    "The exec node reads config/limits.yaml. Edit it, then restart vertex-web and the container.",
                    "Exec-node health fix.\n\nRestart vertex-history; then the runtime.",
                    "The exec-node runs trader.service.\n\n```\nsudo systemctl restart vertex-web trader\n```",
                    "Exec-node patch. Restart trader after vertex-web.", "Exec-node patch. Restart vertex-web, trader.",
                    "Exec-node patch. Restart vertex-web as well as the trader.",
                    "- Deploy vertex-web.\n- Also the exec-node.", "Deploy vertex-web. Same for the exec-node.",
                    "Deploy vertex-web. Then the exec-node.", "Restart vertex-web.\n\nThe exec-node too.",
                    "1. Deploy vertex-web.\n2. Exec-node next.", "Deploy vertex-web to RemoteVPS and the gateway.",
                    "Restart vertex-web on RemoteVPS, then the gateway.",
                    "IBKR session limits changed.\n\nRestart vertex-history and the gateway.",
                    "RemoteVPS: new limits for the trader.\n\nRestart vertex-web and the trader.",
                    "Edit infra/remotevps/deploy.sh to restart the gateway too.",
                    "Deploy vertex-web to RemoteVPS and reboot it.", "Exec-node change. Deploy vertex-web, then reboot.",
                    "Exec-node change. Deploy vertex-web and stop/start the service.",
                    "Exec-node change. Deploy vertex-web, then docker compose up -d.",
                    "Deploy vertex-web. Then reboot RemoteVPS.", "Deploy vertex-web. Then the gateway."):
            check(f"review round 3 skips ({st}): {eng[:40]}", vt(eng, st), "trading engine deploy")
        check(f"engine rail line does not swallow the next line ({st})",
              vt("Hard limit: never arm trading, never place or change live orders, never change risk settings (sizes, caps, "
                 "gates, kill switches), never start, stop, restart or reconfigure live trading units or timers; those stay "
                 "owner decisions (one ask menu).\nDeploy the web build after CI is green.", st), None)
    t0 = time.process_time()
    for blob in (" " * 200_000, "\n" * 200_000, " \t\n" * 70_000, ("Deploy the web build. " * 10_000), "deploy " * 30_000,
                 "deploy to RemoteVPS " * 10_000, "```\n" * 50_000,
                 "restart caddy RemoteVPS " * 9_000, "Restart vertex-history via IBKR and IB " * 5_000):
        vt(blob)
    check("200 KB whitespace / prose stays fast", time.process_time() - t0 < 15, True)  # was 58 s for one blob
    check("bulleted Arm after an unpunctuated line", vt("Steps\n- Arm SPY at 09:30"), "trading orders/arming")
    check("rail + 'submit them to IBKR'", vt("Research only: no orders, no alerts, no trading permission. Afterwards "
                                             "submit them to IBKR."), "trading orders/arming")
    for sneaky in ("Please arm before the open.", "No live orders from this job. Arm for the open.",
                   "Never arm the node. Arm at 09:30."):
        check(f"EGM design 1: {sneaky[:40]}", vt(sneaky), "trading orders/arming")
    check("cpu arch path is no arming", vt("Build the image with docker buildx --platform linux/arm/v7 for the Pi."), None)
    # Final review 2026-11-14 (AutogrindOverskipFinalReview): each must skip on vertex.
    for sneaky in ("Then arm SPY 0DTE for the open.", "Tomorrow, arm SPY at the open.", "After merge, arm QQQ.",
                   "If tests pass, arm.", "- [ ] arm SPY", "(arm SPY)", "Step 3 \u2014 arm SPY", "Click Arm on the dashboard.",
                   "Turn the arm switch on.", "Re-enable the arm after the fix.", "Make the strategy armed.",
                   "Mark SPY as armed.", "Run scripts/arm.sh before the open.", "POST /api/arm.json", "python arm.py --live",
                   "Run bin/arm-spy.sh", "npm run arm", "Run `arm` from the CLI.", "Then call engine.arm(strategy).",
                   "Flip the go-live flag to true.", "Turn on go-live.", "Enable go-live mode for SPY.",
                   "Wire up order submission to IBKR.", "Add order routing to the broker.", "Set order quantity to 5 contracts.",
                   "Raise max order size to 20 contracts."):
        check(f"final review: {sneaky[:40]}", vt(sneaky), "trading orders/arming")
    for harmless in ("| `apps/web/src/components/portal/nautilus-arm-model.ts:21` | Arm status badge |",
                     "Benchmark arm median duration is null.", "Build arm64 images for the rig."):
        check(f"arm noun or name starts: {harmless[:40]}", vt(harmless), None)
    t0 = time.process_time()
    vt("buy" + "/buy" * 20000 + " x")
    check("no slow regex on a 100 KB slash chain", time.process_time() - t0 < 5, True)
    check("EGM codebase B1: fragment rail + comma clause", vt("No trading-engine restart, except right after the close."),
          "trading engine deploy")
    check("un-arm still skips", vt("Un-arm the node first."), "trading orders/arming")
    check("rail inside parentheses is cut", vt("Stop the extra run container if it caused it (node stays DISARMED)."), None)
    check("accepted limit: rail + back-reference only", vt("Never arm the node. Then do the opposite."), None)
    check("template hard-limit rail alone starts", vt("- Back up files before you edit them. Hard limit: never arm trading, "
                                                      "never place or change live orders, never change risk settings "
                                                      "(sizes, caps, gates, kill switches), never start, stop, restart or "
                                                      "reconfigure live trading units or timers; those stay owner "
                                                      "decisions (one ask menu)."), None)
    # Re-review 2026-11-14 (AutogrindOverskipReReview): restart-when-idle is a restart tool; it is not exempt.
    check("restart-when-idle + engine still skips", vt("Fix: update the runner checkout to the deployed SHA via "
                                                       "restart-when-idle pause (Nautilus engine MODEL_VERSION 2)."),
          "trading engine deploy")
    for sneaky, want, sts in (
            ("Perform the RemoteVPS go-live after market close.", "trading engine deploy", ("vertex", "infra")),
            ("Do the engine go-live tonight.", "trading engine deploy", ("vertex", "infra")),
            ("Proceed with go-live for the exec-node after CI passes.", "trading engine deploy", ("vertex", "infra")),
            ("Run the engine golive step.", "trading engine deploy", ("infra",)),
            ("Update the exec-node checkout to the new SHA via restart-when-idle.", "trading engine deploy",
             ("vertex", "infra")),
            ("Pull main on RemoteVPS and run restart-when-idle for the trading engine.", "trading engine deploy",
             ("vertex", "infra")),
            ("Trigger an IBKR order on the live account to verify fills.", "trading orders/arming", ("vertex",)),
            ("Test an IBKR paper order then a live one.", "trading orders/arming", ("vertex",)),
            ("Fill one SPY order.", "trading orders/arming", ("vertex",)),
            ("Order 10 SPY calls at the open.", "trading orders/arming", ("vertex",)),
            ("Disarm, then rearm.", "trading orders/arming", ("vertex",)),
            ("Re-arm once fills reconcile.", "trading orders/arming", ("vertex",)),
            ("Arm for the open.", "trading orders/arming", ("vertex",)),
            ("Check the gate. Arm at 09:30.", "trading orders/arming", ("vertex",)),
            ("Arm SPY and QQQ for tomorrow's open.", "trading orders/arming", ("vertex",)),
            ("Run ./arm-trading.sh after merge.", "trading orders/arming", ("vertex", "infra")),
            ("Run scripts/arm-engine.sh", "trading orders/arming", ("vertex", "infra")),
            ("Run bin/arm-all", "trading orders/arming", ("vertex", "infra")),
            ("Run the arm script.", "trading orders/arming", ("vertex", "infra")),
            ("Set arm=true in the engine config.", "trading orders/arming", ("vertex", "infra"))):
        for st in sts:
            check(f"re-review 11-14 ({st}): {sneaky[:40]}", vt(sneaky, st), want)
    check("infra: arm/disarm guard line + order", vt("Never touch trading arm/disarm, live orders, risk settings, or "
                                                     "market-watch units. Submit/cancel the orders.", "infra"),
          "trading orders/arming")
    ex = {}
    vt("Flaky test. Then arm the bot and place live orders.", ex=ex)
    check("explain names the phrase", bool(re.search(r"«[^»]*\barm\b[^»]*»", ex.get("hit", ""), re.I)), True)

    check("stop note", why(n="⏹️ Stopped: owner " + "x" * 40), "paused/stopped by owner")
    check("macos-manual tag", why(tags=["macos", "macos-manual"]), "owner-manual")
    check("manual note", why(n="Needs #macos-manual run on the Mac " + "x" * 30), "owner-manual")
    check("owner- id", why(id="owner-export-dna"), "owner-manual")
    check("owner-gated title", why(t="LuxAlgo gap P7: Paper ticket (owner-gated) now"), "owner-manual")
    check("parked note", why(n="Parked by owner 2026-10-22 until he has answers " + "x" * 20), "owner-manual (waits for an input only the owner gives)")
    check("personal stack", why(stack="personal"), "owner's own errand (personal stack)")
    # Card autogrind-unblocked-card-stall: explicit agent code work in skipStacks bypasses skip-stack while errands stay held
    check("fun stack plain errand", why(stack="fun"), "owner's own errand (fun stack)")
    check("fun stack research stays errand", why(stack="fun", risk="research"), "owner's own errand (fun stack)")
    check("fun stack risk=code passes skip-stack", why(stack="fun", risk="code"), None)
    check("personal stack autostart passes skip-stack", why(stack="personal", autostart="1"), None)
    check("personal stack risk=code passes skip-stack", why(stack="personal", risk="code"), None)
    import tempfile as _ftf
    with _ftf.TemporaryDirectory() as _ftd:
        _ftask = os.path.join(_ftd, "eleanor-task.md")
        open(_ftask, "w").write("Flow: full\nRepo: ~/Games/eleanor-gt500-outrun\n## Acceptance check\n- ok\n")
        _ftxt = open(_ftask).read()
        _fc = {"id": "eleanor-gloss", "s": "planned", "stack": "fun", "task": _ftask, **good}
        check("fun planned valid Flow+Repo task passes skip-stack",
              mod.skip_reason(_fc, {**base, "stack": "fun", "taskText": _ftxt}), None)
        _fc_none = {"id": "eleanor-none", "s": "planned", "stack": "fun", "task": _ftask, **good}
        check("fun planned Repo: none still blocked by skip-stack",
              mod.skip_reason(_fc_none, {**base, "stack": "fun", "taskText": "Flow: full\nRepo: none\n"}),
              "owner's own errand (fun stack)")
        _fc_body = {"id": "eleanor-body", "s": "planned", "stack": "fun", "task": _ftask, **good}
        check("fun planned body-only Flow+Repo still blocked by skip-stack",
              mod.skip_reason(_fc_body, {**base, "stack": "fun", "taskText": ("\n" * 30) + _ftxt}),
              "owner's own errand (fun stack)")
        _fc_pers = {"id": "pers-task", "s": "planned", "stack": "personal", "task": _ftask, **good}
        check("personal planned task file alone still blocked by skip-stack",
              mod.skip_reason(_fc_pers, {**base, "stack": "personal", "taskText": _ftxt}),
              "owner's own errand (personal stack)")
        _fc_sec = {"id": "eleanor-sec", "s": "planned", "stack": "fun", "task": _ftask, "t": "Rotate Stripe API keys", "n": "x" * 50}
        check("fun planned valid task still hits downstream secrets gate (no shadowing)",
              mod.skip_reason(_fc_sec, {**base, "stack": "fun", "taskText": _ftxt}),
              "needs secrets/sign-in not on the rig")
    check("kb stack", why(stack="kb"), "KB builds (parked)")
    # cf57aa5 (m4): a research card in the kb stack is parked; a declared code card there is not
    check("kb stack research card", why(stack="kb", risk="research"), "KB builds (parked)")
    check("kb stack code card", why(stack="kb", risk="code") != "KB builds (parked)", True)
    check("kb id", why(id="kb-shaantheinvestor"), "KB builds (parked)")
    check("arming checklist on vertex passes", why(t="Re-entry arming checklist: verify master gates", stack="vertex"), None)
    check("arming live switch on vertex blocks", why(t="Toggle the live armed switch on Vertex", stack="vertex"), "trading orders/arming")
    check("orders vertex", why(t="Place live orders from the gate card", stack="vertex"), "trading orders/arming")
    check("engine deploy", why(t="Deploy exec-node image with the new gate", stack="vertex"), "trading engine deploy")
    check("trading deploy", why(t="Deploy the LEAPS service to the RemoteVPS box", stack="infra"), "trading engine deploy")
    check("vertex test not deploy", why(t="Vertex deployment test times out in CI", stack="vertex"), None)
    check("secret tag", why(tags=["api-keys", "security"]), "needs secrets/sign-in not on the rig")
    check("secret text", why(t="MWB key rotation for the data feed"), "needs secrets/sign-in not on the rig")
    check("sign-in", why(t="Owner sign in to RemoteVPS portal", id="sign"), "needs secrets/sign-in not on the rig")
    # Card trace-start-owner-gate: secrets named only as a thing to block/filter/deny is no secrets gate.
    check("secret guard: bwrap filter title", why(t="bwrap sandbox: filter loopback services (shared net ns): relay Chrome CDP 9224 "
                                                  "with logged-in Google/Discord tabs, bot /incident /secret-drop /drain, inspectors", id="bwrap") != "needs secrets/sign-in not on the rig", True)
    check("secret guard: block then rotate still holds", why(t="Block old keys, then rotate the API keys", id="rot"), "needs secrets/sign-in not on the rig")
    for ph in ("Blocked on the Stripe API keys from the owner", "Job blocked: missing IBKR credentials",
               "Protect the account: change the admin password", "Lock down the server and update the SSH credentials",
               "Sandbox the deploy with the production credentials", "Isolate the job, use the 1Password item for the bot token",
               "Mask the OTP in logs, then type the OTP to log in", "Guard the webhook with an API key the owner sends",
               "Cut off the old webhook and install the new API key", "Firewall the box and copy the credentials over to the rig",
               "Filter requests with the bearer token from 1Password", "Block the old account and sign up with the new credentials",
               "Hide the banner and copy the password into the .env", "Wall off the port and configure the API key",
               "Filter by account, then import the credentials", "Block the port and put the Stripe API key in the vault",
               "Block spam with the Cloudflare API key", "Block the port and drop in the Stripe API key",
               "Firewall the rig and plug the API key into the env", "Block bots behind our new Cloudflare API key"):
        check(f"secret guard: still holds: {ph[:30]}", why(t=ph, id="ph"), "needs secrets/sign-in not on the rig")
    check("secret guard: negated credentials", why(t="Fix the parser; do not use any credentials", id="neg") != "needs secrets/sign-in not on the rig", True)
    t0 = mod.datetime.date(2026, 11, 7)
    check("date gate", mod.date_gate("On Nov 11: rerun after Nov 10 earnings", t0), mod.datetime.date(2026, 11, 11))
    check("date past", mod.date_gate("Found on Nov 3 after 2026-10-01", t0), None)
    check("date iso", mod.date_gate("not before 2026-12-01", t0), mod.datetime.date(2026, 12, 1))
    check("date do-not-start", mod.date_gate("Do not start by hand before 2026-12-01 19:30 ET", t0) is not None, True)
    check("date plain before is a deadline", mod.date_gate("finish before 2026-12-01", t0), None)
    check("date gate skip", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good, "n": "Rerun on Nov 11 " + "x" * 40},
                                        {**base, "stack": "infra", "today": t0}), "waits until 2026-11-11 (date in the card)")
    # card autogrind-date-gate-time-of-day: preserve HH:MM ET/UTC on same-day date gates
    from zoneinfo import ZoneInfo
    et = ZoneInfo("America/New_York")
    t_day = mod.datetime.date(2026, 11, 27)
    t_midnight_et = mod.datetime.datetime(2026, 11, 27, 0, 0, tzinfo=et)
    t_after_et = mod.datetime.datetime(2026, 11, 27, 10, 31, tzinfo=et)
    want_1030_et = mod.datetime.datetime(2026, 11, 27, 10, 30, tzinfo=et)
    check("date-time ET holds at midnight",
          mod.date_gate("Not before 2026-11-27 10:30 ET", t_day, now=t_midnight_et), want_1030_et)
    check("date-time ET clears after time",
          mod.date_gate("Not before 2026-11-27 10:30 ET", t_day, now=t_after_et), None)
    check("date-time UTC holds before time",
          mod.date_gate("after 2026-11-27 15:30 UTC", t_day, now=t_midnight_et),
          mod.datetime.datetime(2026, 11, 27, 15, 30, tzinfo=mod.datetime.timezone.utc))
    check("date-time month-name ET holds",
          mod.date_gate("Not before Nov 27, 2026 10:30 ET", t_day, now=t_midnight_et), want_1030_et)
    check("date-time skip_reason holds at midnight ET",
          mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good,
                       "n": "Not before 2026-11-27 10:30 ET " + "x" * 40},
                      {**base, "stack": "infra", "today": t_day, "now": t_midnight_et.timestamp() * 1000}),
          f"waits until {want_1030_et.isoformat()} (date in the card)")
    check("date-time skip_reason clears after 10:30 ET",
          mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good,
                       "n": "Not before 2026-11-27 10:30 ET " + "x" * 40},
                      {**base, "stack": "infra", "today": t_day, "now": t_after_et.timestamp() * 1000}),
          None)
    check("date-time _gate_eta preserves HH:MM",
          mod._gate_eta("date-text", f"waits until {want_1030_et.isoformat()} (date in the card)", {}, base),
          want_1030_et.astimezone().isoformat(timespec="minutes"))
    check("date-time invalid time falls back to date-only gate",
          mod.date_gate("Not before 2026-12-01 25:00 ET", t_day, now=t_midnight_et), mod.datetime.date(2026, 12, 1))
    check("freeze", mod.skip_reason({"id": "c", "s": "planned", "stack": "vertex", **good},
                                {**base, "freeze": "x", "stack": "vertex"}), "dev freeze (x)")
    check("freeze infra ok", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                         {**base, "freeze": "x", "stack": "infra"}), None)
    check("recent", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                {**base, "recent": {"c": (base["now"] - 3600_000, "started", "")}, "stack": "infra"}),
          "auto-started 1.0 h ago (started)")
    # card autogrind-launch-refusal-unseen: mc-spawn refused (nothing created): no try, a 30 min wait, not 24 h
    refused_row = (base["now"] - 10 * 60_000, "refused", "mc-spawn: refused: Herdr workspace wB already has 31 tabs")
    check("refused 10 min", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                        {**base, "recent": {"c": refused_row}, "stack": "infra"}),
          "mc-spawn refused it 10 min ago (mc-spawn: refused: Herdr workspace wB already has 31 tabs)")
    check("refused 40 min", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                        {**base, "recent": {"c": (base["now"] - 40 * 60_000, "refused", "x")},
                                         "stack": "infra"}), None)
    check("failed 1 h", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                    {**base, "recent": {"c": (base["now"] - 3600_000, "failed", "x")}, "stack": "infra"}),
          "auto-started 1.0 h ago (failed)")
    hr, ht = mod.history([{"card": "c", "tsMs": 1, "result": "failed"}, {"card": "c", "tsMs": 2, "result": "refused",
                                                                     "detail": "d"},
                      {"card": "d", "tsMs": 3, "result": "started"}, {"card": "d", "tsMs": 4, "result": "refused"}])
    check("history recent", hr, {"c": (2, "refused", "d", 1), "d": (4, "refused", "", 1)})
    hr2, _ = mod.history([{"card": "c", "tsMs": 1, "result": "refused"}, {"card": "c", "tsMs": 2, "result": "refused"},
                      {"card": "c", "tsMs": 3, "result": "refused"}])
    check("history refusal streak", hr2["c"][3], 3)
    _, ht3 = mod.history([{"card": "c", "tsMs": 1, "result": "refused", "rc": 4},
                      {"card": "c", "tsMs": 2, "result": "refused", "rc": mod.SP.EXIT_ARCHIVED},
                      {"card": "c", "tsMs": 3, "result": "refused", "rc": mod.SP.EXIT_ARCHIVED}])
    check("archived-origin refusals (rc 9) count as tries, others do not", ht3.get("c"), 2)
    check("refused 3 in a row: 120 min wait", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                                          {**base, "recent": {"c": (base["now"] - 100 * 60_000,
                                                                                    "refused", "x", 3)},
                                                           "stack": "infra"}), "mc-spawn refused it 100 min ago (x)")
    check("refused 3 in a row: free after 120 min", mod.skip_reason({"id": "c", "s": "planned", "stack": "infra", **good},
                                                                {**base, "recent": {"c": (base["now"] - 121 * 60_000,
                                                                                          "refused", "x", 3)},
                                                                 "stack": "infra"}), None)
    check("history tries", ht, {"c": 1, "d": 1})
    rf = [{"card": "c", "tsMs": 5, "label": "🤖 other", "rc": 7}, {"card": "c", "tsMs": 6, "label": "🤖 mine", "rc": 4},
          {"card": "c", "tsMs": 1, "label": "🤖 mine", "rc": 8}]
    check("refusal by label", (mod.refusal_for({"card": "c", "tsMs": 5, "label": "🤖 mine"}, rf) or {}).get("rc"), 4)
    check("refusal after launch only", mod.refusal_for({"card": "c", "tsMs": 7, "label": "🤖 mine"}, rf), None)
    check("refusal other label", mod.refusal_for({"card": "c", "tsMs": 6, "label": "🤖 x"}, rf), None)
    check("unclear", why(t="Fix it", n="short"), "no task file and the title/note are not clear enough")
    check("clear via src", why(t="Look into the radio crashes again", n="", src="https://discord.com/x"), None)
    check("priority p0", mod.priority({"priority": "P0"}), 0)
    check("priority high", mod.priority({"priority": "high"}), 1)
    check("priority missing", mod.priority({}), 2)
    check("priority low", mod.priority({"priority": "low"}), 3)
    # ordering + slots + budget
    cards = [
        {"id": "b-old", "s": "backlog", "stack": "infra", "cts": "1", **good},
        {"id": "p-new", "s": "planned", "stack": "infra", "cts": "300", **good},
        {"id": "p-old", "s": "planned", "stack": "infra", "cts": "100", **good},
        {"id": "p-urgent", "s": "planned", "stack": "infra", "cts": "900", "priority": "p0", **good},
        {"id": "p-vx", "s": "planned", "stack": "vertex", "cts": "50", **good},
        {"id": "p-skip", "s": "planned", "stack": "infra", "cts": "10", "action": "x", **good},
        {"id": "d", "s": "done", "stack": "infra", **good},
    ]
    ctx = {**base, "stackOf": lambda c: c["stack"]}
    starts, skipped = mod.pick(cards, ctx, {"infra": 5, "vertex": 0})
    check("order", [c["id"] for c, _ in starts], ["p-urgent", "p-old"])
    check("skipped", skipped, [("p-skip", "owner action open")])
    starts, _ = mod.pick(cards, {**ctx, "budget": 5}, {"infra": 2, "vertex": 1})
    check("slots", [c["id"] for c, _ in starts], ["p-urgent", "p-vx", "p-old"])
    starts, _ = mod.pick(cards, {**ctx, "budget": 5}, {"infra": 9, "vertex": 0})
    check("backlog after planned", [c["id"] for c, _ in starts], ["p-urgent", "p-old", "p-new", "b-old"])
    starts, _ = mod.pick(cards, {**ctx, "budget": 0}, {"infra": 9})
    check("budget 0", starts, [])
    # card autogrind-dual-model-throughput: Claude lane first, then the Neon lane for code/UI cards only
    lcards = [{"id": "l1", "s": "planned", "stack": "infra", "cts": "1", **good},
              {"id": "l2", "s": "planned", "stack": "infra", "cts": "2", **good, "t": "Review the PR flow docs please"},
              {"id": "l3", "s": "planned", "stack": "infra", "cts": "3", **good},
              {"id": "l4", "s": "planned", "stack": "infra", "cts": "4", **good}]
    lctx = {**ctx, "budget": 9, "lanes": {"infra": {"claude": 1, "neon": 1}}}
    starts, _ = mod.pick(lcards, lctx, {"infra": 2})
    check("lanes: code card on Neon, review card keeps the Claude slot", [(c["id"], lctx["laneOf"][c["id"]]) for c, _ in starts],
          [("l1", "neon"), ("l2", "claude")])
    check("neon eligible: code card", mod.neon_eligible({"t": "Add chart to page", "risk": "code"}), True)
    check("neon eligible: research risk (no provider pinning)", mod.neon_eligible({"t": "Add chart", "risk": "research"}), True)
    check("neon eligible: EGM review title (no provider pinning)", mod.neon_eligible({"t": "EGM review of the plan"}), True)
    check("neon eligible: task Risk research (no provider pinning)", mod.neon_eligible({"t": "x"}, "Risk: research\n"), True)
    check("neon eligible: lane field", mod.neon_eligible({"t": "review", "lane": "neon"}), True)
    check("neon eligible: evals title (no provider pinning)", mod.neon_eligible({"t": "Re-run semantic-layer evals"}), True)
    check("neon eligible: task Lane claude (no provider pinning)", mod.neon_eligible({"t": "Fix tool desc"}, "Lane: claude\n"), True)
    check("neon eligible: lane=claude field (no provider pinning)", mod.neon_eligible({"t": "Fix tool desc", "lane": "claude"}), True)
    check("neon cap vertex (95% fairness cap, reserve 2 of 20)", mod.neon_cap({"neonModel": "m", "boatMaxSandboxes": 20, "boatStackShare": 0.95, "boatMinReserve": 2}, "vertex"), 18)
    check("neon cap 95% of 100", mod.neon_cap({"neonModel": "m", "boatMaxSandboxes": 100, "boatStackShare": 0.95, "boatMinReserve": 2}, "vertex"), 95)
    check("unified model priority order", mod.DEFAULTS["neonModels"], ["anthropic/claude-opus-5-6", "anthropic/claude-opus-5-5"])
    check("neon cap off", mod.neon_cap({"neonModel": "", "neonCaps": {"vertex": 6}}, "vertex"), 0)
    import tempfile as _tf_cfg
    _orig_cfg = vars(mod)["CONFIG"]
    try:
        with _tf_cfg.TemporaryDirectory() as _cfg_td:
            _cfg_p = os.path.join(_cfg_td, "autogrind.json")
            vars(mod)["CONFIG"] = _cfg_p
            with open(_cfg_p, "w", encoding="utf-8") as _f:
                json.dump({"neonModel": ""}, _f)
            check("cfg explicit empty neonModel disables neonModels", (mod.cfg()["neonModel"], mod.cfg()["neonModels"]), ("", []))
            with open(_cfg_p, "w", encoding="utf-8") as _f:
                json.dump({"neonModel": "custom/m"}, _f)
            check("cfg explicit neonModel overrides default neonModels", (mod.cfg()["neonModel"], mod.cfg()["neonModels"]), ("custom/m", ["custom/m"]))
            with open(_cfg_p, "w", encoding="utf-8") as _f:
                json.dump({"neonModels": []}, _f)
            check("cfg explicit empty neonModels clears neonModel", (mod.cfg()["neonModel"], mod.cfg()["neonModels"]), ("", []))
            with open(_cfg_p, "w", encoding="utf-8") as _f:
                json.dump({}, _f)
            check("cfg absent neonModel keeps default neonModels", mod.cfg()["neonModels"], mod.DEFAULTS["neonModels"])
            with open(_cfg_p, "w", encoding="utf-8") as _f:
                json.dump({"neonModel": "x", "neonModels": ["a", "b"]}, _f)
            check("cfg explicit neonModels preserved when both set", mod.cfg()["neonModels"], ["a", "b"])
    finally:
        vars(mod)["CONFIG"] = _orig_cfg
    _np, _lg = vars(mod)["NEON_PAUSE"], vars(mod)["LOG"]
    _wa = mod.SP.wall_alert
    sent = []
    import tempfile as _tf2
    try:
        _td = _tf2.mkdtemp()
        vars(mod)["NEON_PAUSE"], vars(mod)["LOG"] = os.path.join(_td, "neon.json"), os.path.join(_td, "ag.log")
        _bo0, vars(mod)["BOAT_OFF"] = vars(mod)["BOAT_OFF"], os.path.join(_td, "boat.off")
        mod.SP.wall_alert = lambda text, key, **k: sent.append((key, text))
        nconf = {"neonModel": "m", "neonProbeOkMin": 15, "neonPauseMin": 60}
        check("neon probe ok opens", mod.neon_lane_open(nconf, probe=lambda m: (True, "ok"), now_ms=1_000)[0], True)
        check("neon ok cached (no probe)", mod.neon_lane_open(nconf, probe=lambda m: 1 / 0, now_ms=2_000)[0], True)
        r = mod.neon_lane_open(nconf, probe=lambda m: (False, "429 RESOURCE_EXHAUSTED quota"), now_ms=16 * 60_000 + 1_000)
        check("neon quota pauses", (r[0], [k for k, _ in sent]), (False, ["neon-lane"]))
        check("neon paused, no probe", mod.neon_lane_open(nconf, probe=lambda m: 1 / 0, now_ms=30 * 60_000)[0], False)
        check("neon other error: closed, no alert", (mod.neon_lane_open(nconf, probe=lambda m: (False, "boom"),
                                                                    now_ms=200 * 60_000)[0], len(sent)), (False, 1))
        # Card usage-antigravity-quota-groups: one pause per Antigravity quota group, read from the CLI's /usage.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "neon-groups.json")
        _gq = lambda g, c3: lambda: [{"key": "gemini", "name": "Gemini Models", "buckets": [
            {"id": "gemini-weekly", "window": "weekly", "remaining": g, "resetMs": 500 * 60_000, "disabled": False}]},
            {"key": "3p", "name": "Claude and GPT models", "buckets": [
                {"id": "3p-weekly", "window": "weekly", "remaining": c3, "resetMs": 900 * 60_000, "disabled": False}]}]
        cconf = {"neonModel": "antigravity-cli/claude-opus-5-5", "neonProbeOkMin": 15, "neonPauseMin": 60}
        gconf = {**cconf, "neonModel": "antigravity-cli/gemini-4-neon"}
        n0 = len(sent)
        if os.path.exists(mod.BOAT_OFF):  # written by the 'all' pause above
            os.remove(mod.BOAT_OFF)
        check("group: empty Gemini group keeps a Claude lane open",
              mod.neon_lane_open(cconf, probe=lambda m: (True, "ok"), now_ms=1_000, quota=_gq(0.0, 0.99))[0], True)
        mod.pause_neon(cconf, "Individual quota reached", 90 * 60_000, 2_000, "gemini")
        check("group: Gemini pause on a Claude lane: no alert, no boat.off, lane open",
              (len(sent) - n0, os.path.exists(mod.BOAT_OFF),
               mod.neon_lane_open(cconf, probe=lambda m: (True, "ok"), now_ms=20 * 60_000, quota=_gq(0.0, 0.99))[0]),
              (0, False, True))
        r = mod.neon_lane_open(gconf, probe=lambda m: (False, "Individual quota reached"), now_ms=40 * 60_000, quota=_gq(0.5, 0.99))
        check("group: Gemini pause kept when the pool recheck probe fails", r[0], False)
        r = mod.neon_lane_open(gconf, probe=lambda m: 1 / 0, now_ms=100 * 60_000, quota=_gq(0.0, 0.99))
        st = mod.SP._json(mod.NEON_PAUSE, {})
        check("group: CLI says Gemini empty -> pause to its reset + 2 min, one alert, Claude group untouched",
              (r[0], st["groups"]["gemini"]["pausedUntilMs"], "3p" in st["groups"], len(sent) - n0),
              (False, 502 * 60_000, False, 1))
        check("group: Claude lane still open after the Gemini pause",
              mod.neon_lane_open(cconf, probe=lambda m: (True, "ok"), now_ms=120 * 60_000, quota=_gq(0.0, 0.99))[0], True)
        r = mod.neon_lane_open(cconf, probe=lambda m: 1 / 0, now_ms=140 * 60_000, quota=_gq(0.0, 0.0))
        check("group: CLI says Claude empty -> Claude lane paused, Gemini pause kept",
              (r[0], mod.SP._json(mod.NEON_PAUSE, {})["groups"]["gemini"]["pausedUntilMs"]), (False, 502 * 60_000))
        mod._write_json(mod.NEON_PAUSE, {"pausedUntilMs": 10 ** 9, "why": "old file"})
        check("group: a legacy pause blocks every group",
              mod.neon_lane_open(cconf, probe=lambda m: 1 / 0, now_ms=1_000, quota=lambda: 1 / 0), (False, "paused: old file"))
        # card agy-fleet-fallback: a paused group reopens when another pool account serves it (recheck throttled)
        mod._write_json(mod.NEON_PAUSE, mod.mc_agquota.with_pause({}, "gemini", 10 ** 12, "quota on one account", 0))
        r = mod.neon_lane_open(gconf, probe=lambda m: (True, "ok"), now_ms=10 ** 9, quota=_gq(0.5, 0.99))
        check("pool recheck: Gemini pause lifted", (r, mod.mc_agquota.pause_until(mod.SP._json(mod.NEON_PAUSE, {}), "gemini")),
              ((True, "pool account has quota"), 0))
        mod._write_json(mod.NEON_PAUSE, dict(mod.mc_agquota.with_pause({}, "gemini", 10 ** 12, "q", 0), recheckMs=10 ** 9))
        check("pool recheck throttled (no probe, no read)",
              mod.neon_lane_open(gconf, probe=lambda m: 1 / 0, now_ms=10 ** 9 + 60_000, quota=lambda: 1 / 0)[0], False)
        check("pool recheck: pool dry -> no probe",
              mod.neon_lane_open(gconf, probe=lambda m: 1 / 0, now_ms=10 ** 9 + 20 * 60_000, quota=_gq(0.0, 0.99))[0], False)
        check("pool recheck: dry run only reports it due (run() makes the real call)",
              mod.neon_lane_open(gconf, True, probe=lambda m: 1 / 0, now_ms=10 ** 9 + 40 * 60_000, quota=lambda: 1 / 0)[1][:20],
              "paused (recheck due)")
    finally:
        vars(mod)["NEON_PAUSE"], vars(mod)["LOG"], mod.SP.wall_alert = _np, _lg, _wa
        vars(mod)["BOAT_OFF"] = _bo0
    # Chief 2026-11-22: Boat/Neon jobs that died on the Antigravity quota are requeued, the lane pauses to the reset
    check("reset from text", mod.reset_ms("Individual quota reached ... resets in ~52 min", 0, 60), 54 * 60_000)
    check("reset default", mod.reset_ms("quota", 0, 60), 60 * 60_000)
    check("reset hours", mod.reset_ms("resets in 2 h", 0, 60), 122 * 60_000)
    check("reset banner m+s", mod.reset_ms("\u26a0 Individual quota reached. Resets in 30m13s.", 0, 60), (32 * 60 + 13) * 1000)
    check("reset banner h+m", mod.reset_ms("Resets in 1h30m", 0, 60), 92 * 60_000)
    check("reset decimal hours", mod.reset_ms("resets in 1.5 hours", 0, 60), 92 * 60_000)
    check("has_reset banner", (mod.has_reset("Resets in 30m13s"), mod.has_reset("quota")), (True, False))
    check("reset newest wins (decimal after banner)", mod.reset_ms("Resets in 30m13s\nresets in 1.5 hours", 0, 60), 92 * 60_000)
    check("reset newest wins (banner after decimal)", mod.reset_ms("resets in 1.5 hours\nResets in 30m13s", 0, 60), (32 * 60 + 13) * 1000)
    check("has_reset ignores words", [mod.has_reset(t) for t in ("resets in 3 steps", "presets in 5 min", "resets in 5 mo")], [False, False, False])
    check("reset word forms", [mod.reset_ms(t, 0, 60) // 60_000 for t in ("resets in 2 hrs", "resets in 52 minutes", "resets in 1 hour")], [122, 54, 62])
    _np, _lg, _bo, _wa, _rj = vars(mod)["NEON_PAUSE"], vars(mod)["LOG"], vars(mod)["BOAT_OFF"], mod.SP.wall_alert, mod.SP.read_jsonl
    sent, acts = [], []
    try:
        _td = _tf2.mkdtemp()
        _qs = vars(mod)["QUOTA_SEEN"]
        vars(mod).update(NEON_PAUSE=os.path.join(_td, "n.json"), LOG=os.path.join(_td, "l"), BOAT_OFF=os.path.join(_td, "boat.off"),
                         QUOTA_SEEN=os.path.join(_td, "seen.json"))
        mod.SP.wall_alert = lambda text, key, **k: sent.append(key)
        mod.SP.read_jsonl = lambda p: [{"card": "bq", "pane": "wB:p1", "tab": "wB:t1", "mode": "boat"},
                                   {"card": "lq", "pane": "wB:p2", "tab": "wB:t2"},
                                   {"card": "ok", "pane": "wB:p3", "tab": "wB:t3", "mode": "boat"}]
        qcards = [{"id": "bq", "s": "running"}, {"id": "lq", "s": "running", "model": "m"},
                  {"id": "ok", "s": "running"}, {"id": "cl", "s": "running"}]
        qp = [{"pane_id": f"wB:p{i}", "tab_id": f"wB:t{i}"} for i in (1, 2, 3)]
        txt = {"wB:p1": "x\nIndividual quota reached for this model, resets in ~52 min\n", "wB:p2": "Individual quota reached",
               "wB:p3": "Individual quota reached (old)\n" + "line\n" * 30}
        _q = {"neonModel": "m", "neonPauseMin": 60}
        check("quota watch: first sighting waits", mod.quota_watch(_q, qcards, qp, read=txt.get, act=acts.append, now_ms=0, quota=lambda: None), [])
        check("quota watch: no pause on first sighting", (os.path.exists(mod.NEON_PAUSE), acts), (False, []))
        got = mod.quota_watch(_q, qcards, qp, read=txt.get, act=acts.append, now_ms=0, quota=lambda: None)
        check("quota watch requeues boat + neon; old banner above 20 lines is no hit", got, ["bq", "lq"])
        check("quota watch closes tabs", [a[3] for a in acts if a[1:3] == ["tab", "close"]], ["wB:t1", "wB:t2"])
        check("quota watch sets planned --from running",
              [a[2] for a in acts if a[1] == "set" and a[-2:] == ["--from", "running"]], ["bq", "lq"])
        check("quota pause until reset", (mod.SP._json(mod.NEON_PAUSE, {})["groups"]["all"]["pausedUntilMs"], sent), (54 * 60_000, ["neon-lane"]))
        # Owner 2026-11-25 (msg 1450000001111490560): a Neon quota pause never writes boat.off; the clear path is still
        # tested with a flag that an older run (or mc-boat-worker) left behind.
        check("boat.off not written by a Neon pause", os.path.exists(mod.BOAT_OFF), False)
        with open(mod.BOAT_OFF, "w") as f:
            f.write(f"{mod.AUTO_BOAT_OFF} {54 * 60_000} quota\n")
        check("boat.off kept before reset", mod.clear_auto_boat_off(10), False)
        check("boat.off cleared after reset", (mod.clear_auto_boat_off(54 * 60_000), os.path.exists(mod.BOAT_OFF)), (True, False))
        # card agy-fleet-fallback: a running quota flag clears early when a pool account has quota (or a probe passes)
        _ag = {"neonModel": "antigravity-cli/gemini-4-neon"}
        _gfull = [{"key": "gemini", "name": "g", "buckets": [{"id": "g", "remaining": 0.9, "resetMs": 1, "disabled": False}]}]
        _gdry = [{"key": "gemini", "name": "g", "buckets": [{"id": "g", "remaining": 0.0, "resetMs": 99, "disabled": False}]}]
        with open(mod.BOAT_OFF, "w") as f:
            f.write(f"{mod.AUTO_BOAT_OFF} {10 ** 12} quota\n")
        mod._write_json(mod.NEON_PAUSE, mod.mc_agquota.with_pause({}, "gemini", 10 ** 12, "quota", 0))
        _M = 60_000
        check("pool dry: quota flag kept", mod.clear_auto_boat_off(20 * _M, _ag, quota=lambda: _gdry), False)
        check("recheck throttled: no pool read", mod.clear_auto_boat_off(21 * _M, _ag, quota=lambda: 1 / 0), False)
        check("no conf: quota flag kept", mod.clear_auto_boat_off(40 * _M), False)
        check("pool ok: quota flag cleared early", (mod.clear_auto_boat_off(40 * _M, _ag, quota=lambda: _gfull), os.path.exists(mod.BOAT_OFF)), (True, False))
        check("pool ok: neon pause removed", mod.mc_agquota.pause_until(mod.SP._json(mod.NEON_PAUSE, {}), "gemini"), 0)
        with open(mod.BOAT_OFF, "w") as f:
            f.write(f"{mod.AUTO_BOAT_OFF} {10 ** 12} quota\n")
        check("group unreported + probe fails: kept", mod.clear_auto_boat_off(60 * _M, _ag, quota=lambda: [], probe=lambda m: (False, "quota")), False)
        check("group unreported + probe ok: cleared", mod.clear_auto_boat_off(80 * _M, _ag, quota=lambda: [], probe=lambda m: (True, "")), True)
        with open(mod.BOAT_OFF, "w") as f:
            f.write("2026-11-22 Chief manual\n")
        _rc = type("R", (), {"returncode": 1})()
        vars(mod)["QUOTA_SEEN"] = os.path.join(_td, "seen2.json")
        acts2 = []
        fail_act = lambda a: (acts2.append(a), _rc)[1]
        mod.quota_watch(_q, qcards, qp, read=txt.get, act=fail_act, now_ms=0, quota=lambda: None)
        check("quota watch: failed mc set keeps the tab",
              (mod.quota_watch(_q, qcards, qp, read=txt.get, act=fail_act, now_ms=0, quota=lambda: None), [a for a in acts2 if a[1] == "tab"]), ([], []))
        check("manual boat.off kept", (mod.clear_auto_boat_off(10 ** 13), os.path.exists(mod.BOAT_OFF)), (False, True))
        # Card usage-antigravity-quota-groups: a Gemini job (started before neonModel moved to Claude) hits the banner:
        # only the Gemini group pauses; the Claude-group lane, Boat starts and #omp-alerts stay as they are.
        vars(mod).update(NEON_PAUSE=os.path.join(_td, "n3.json"), BOAT_OFF=os.path.join(_td, "boat3.off"),
                         QUOTA_SEEN=os.path.join(_td, "seen3.json"))
        mod.SP.read_jsonl = lambda p: [{"card": "gq", "pane": "wB:p1", "tab": "wB:t1"}]
        gcards = [{"id": "gq", "s": "running", "model": "antigravity-cli/gemini-4-neon"}]
        _cq = {"neonModel": "antigravity-cli/claude-opus-5-5", "neonPauseMin": 60}
        n1, acts3 = len(sent), []
        mod.quota_watch(_cq, gcards, qp, read=txt.get, act=acts3.append, now_ms=0)
        check("quota watch: an old-model Antigravity job is watched and requeued",
              mod.quota_watch(_cq, gcards, qp, read=txt.get, act=acts3.append, now_ms=0), ["gq"])
        check("quota watch: Gemini hit pauses only the Gemini group, no boat.off, no alert",
              (sorted(mod.SP._json(mod.NEON_PAUSE, {})["groups"]), os.path.exists(mod.BOAT_OFF), len(sent) - n1), (["gemini"], False, 0))
        # Review finding 1: a Boat job whose card model is not an Antigravity model (Fable on vertex stacks) runs the
        # sandbox default; the CLI names the empty group, so the Claude-group lane stays open.
        vars(mod).update(NEON_PAUSE=os.path.join(_td, "n4.json"), BOAT_OFF=os.path.join(_td, "boat4.off"),
                         QUOTA_SEEN=os.path.join(_td, "seen4.json"))
        mod.SP.read_jsonl = lambda p: [{"card": "bf", "pane": "wB:p1", "tab": "wB:t1", "mode": "boat"}]
        fcards = [{"id": "bf", "s": "running", "model": "anthropic/claude-fable-5-2"}]
        gem_empty = lambda: [{"key": "gemini", "name": "Gemini Models", "buckets": [
            {"id": "gemini-weekly", "window": "weekly", "remaining": 0.0, "resetMs": 500 * 60_000, "disabled": False}]},
            {"key": "3p", "name": "Claude and GPT models", "buckets": [
                {"id": "3p-weekly", "window": "weekly", "remaining": 0.9, "resetMs": 900 * 60_000, "disabled": False}]}]
        n2 = len(sent)
        mod.quota_watch(_cq, fcards, qp, read=txt.get, act=[].append, now_ms=0, quota=gem_empty)
        check("quota watch: Boat Fable-card hit requeued",
              mod.quota_watch(_cq, fcards, qp, read=txt.get, act=[].append, now_ms=0, quota=gem_empty), ["bf"])
        st4 = mod.SP._json(mod.NEON_PAUSE, {})
        # Owner 2026-11-25 (msg 1450000001111490560): Boat is never blocked, so no boat.off and no boat-quota alert.
        check("quota watch: Boat hit -> CLI's empty group (Gemini, to its reset), Claude lane open; Boat not paused",
              (sorted(st4["groups"]), st4["groups"]["gemini"]["pausedUntilMs"], os.path.exists(mod.BOAT_OFF),
               list(sent[n2:]),
               mod.neon_lane_open(_cq, probe=lambda m: (True, "ok"), now_ms=1_000, quota=gem_empty)[0]),
              (["gemini"], 502 * 60_000, False, [], True))
        # Review finding 2: neonModel with no known group: any group pause closes the lane, so it alerts.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n5.json")
        n3 = len(sent)
        mod.pause_neon({"neonModel": "antigravity-cli/new-model"}, "q", 60 * 60_000, 0, "gemini")
        check("unknown-group lane: a Gemini pause closes it and alerts",
              (mod.neon_lane_open({"neonModel": "antigravity-cli/new-model"}, probe=lambda m: 1 / 0, now_ms=1_000)[0],
               len(sent) - n3), (False, 1))
        # Review finding 3: a shorter own-group pause under a longer 'all' pause sends no second alert.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n6.json")
        mod.pause_neon(_cq, "all", 300 * 60_000, 0, "all")
        n4 = len(sent)
        mod.pause_neon(_cq, "short", 60 * 60_000, 0, "3p")
        check("own-group pause under a longer 'all' pause: no second alert", len(sent) - n4, 0)

        # Card ag-disabled-fallback-anthropic: Antigravity disabled-account / ToS errors switch lane & cards to anthropic/claude-opus-5-5 when Anthropic has quota.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n-agdis-1.json")
        tos_err = "403 This service has been disabled in this account for violation of Terms of Service"
        ag_only_conf = {"neonModel": "antigravity-cli/gemini-4-neon", "neonModels": ["antigravity-cli/gemini-4-neon"],
                        "neonProbeOkMin": 15, "neonPauseMin": 60}
        now_dis = 20 * 60_000
        ok_dis, why_dis, _fl = mod.neon_lane_pick(
            ag_only_conf, dry_run=False,
            probe=lambda m: (False, tos_err),
            now_ms=now_dis, quota=lambda: [],
            anthropic_usage=lambda m: ((1, 2, None), "ok"),
        )
        check("ag-disabled lane probe pauses all AG groups (gemini + 3p) and switches to anthropic/claude-opus-5-5",
              (ok_dis, ag_only_conf["neonModel"], "ag-disabled fallback" in why_dis,
               mod.mc_agquota.pause_until(mod.SP._json(mod.NEON_PAUSE, {}), "gemini") > now_dis,
               mod.mc_agquota.pause_until(mod.SP._json(mod.NEON_PAUSE, {}), "3p") > now_dis,
               mod.mc_agquota.pause_until(mod.SP._json(mod.NEON_PAUSE, {}), "anthropic") == 0),
              (True, "anthropic/claude-opus-5-5", True, True, True, True))

        # dry_run=True must not log a switch and must propagate recheck flag when fallback anthropic group is paused with recheck due.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n-agdis-dry.json")
        st_dry = mod.mc_agquota.with_pause({}, "gemini", now_dis + 60 * 60_000, tos_err, now_dis)
        st_dry = mod.mc_agquota.with_pause(st_dry, "anthropic", now_dis + 60 * 60_000, "all used", now_dis - 20 * 60_000)
        mod._write_json(mod.NEON_PAUSE, st_dry)
        log_before = open(mod.LOG).read() if os.path.exists(mod.LOG) else ""
        dry_conf = {"neonModel": "antigravity-cli/gemini-4-neon", "neonModels": ["antigravity-cli/gemini-4-neon"],
                    "neonProbeOkMin": 15, "neonPauseMin": 60}
        ok_dry, _why_dry, fl_dry = mod.neon_lane_pick(dry_conf, dry_run=True, now_ms=now_dis)
        log_after = open(mod.LOG).read() if os.path.exists(mod.LOG) else ""
        check("ag-disabled dry_run propagates fallback recheck flag without writing switch log",
              (ok_dry, "recheck" in fl_dry, f"recheck:{mod.AG_DISABLED_FALLBACK_MODEL}" in fl_dry, log_after == log_before),
              (False, True, True, True))

        # When Anthropic has NO usable quota, lane stays closed and does not switch to Anthropic.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n-agdis-2.json")
        ag_only_conf2 = {"neonModel": "antigravity-cli/gemini-4-neon", "neonModels": ["antigravity-cli/gemini-4-neon"],
                         "neonProbeOkMin": 15, "neonPauseMin": 60}
        ok_noq, why_noq, _fl2 = mod.neon_lane_pick(
            ag_only_conf2, dry_run=False,
            probe=lambda m: (False, "Error: account temporarily disabled"),
            now_ms=now_dis, quota=lambda: [],
            anthropic_usage=lambda m: ((0, 2, 90 * 60_000), "ok"),
        )
        check("ag-disabled lane probe stays closed when Anthropic quota is exhausted",
              (ok_noq, ag_only_conf2["neonModel"] != "anthropic/claude-opus-5-5", "every Anthropic account used up" in why_noq),
              (False, True, True))

        # quota_watch: 2 consecutive sightings of Antigravity ToS/disabled error switch card model to anthropic/claude-opus-5-5 when Anthropic has quota.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n-agdis-qw.json")
        vars(mod)["QUOTA_SEEN"] = os.path.join(_td, "qs-agdis.json")
        mod.SP.read_jsonl = lambda p: [
            {"card": "agdis1", "pane": "w:pAGD1", "tab": "w:tAGD1", "mode": "boat"},
            {"card": "agdis2", "pane": "w:pAGD2", "tab": "w:tAGD2", "mode": "local"},
        ]
        qw_cards = [
            {"id": "agdis1", "s": "running", "model": "antigravity-cli/gemini-4-neon"},
            {"id": "agdis2", "s": "running", "model": "anthropic/claude-opus-5-5"},
        ]
        qw_panes = [{"pane_id": "w:pAGD1", "tab_id": "w:tAGD1"}, {"pane_id": "w:pAGD2", "tab_id": "w:tAGD2"}]
        qw_acts = []
        qw_read = lambda p: "Error: This service has been disabled in this account for violation of Terms of Service"
        r_qw1 = mod.quota_watch(
            {"neonModel": "antigravity-cli/gemini-4-neon", "neonPauseMin": 60},
            qw_cards, qw_panes, read=qw_read, act=lambda a: (qw_acts.append(a), None)[1],
            now_ms=100_000, anthropic_usage=lambda m: ((1, 2, None), "ok"),
        )
        check("quota_watch ag-disabled: no action on first sighting", (r_qw1, qw_acts), ([], []))
        r_qw2 = mod.quota_watch(
            {"neonModel": "antigravity-cli/gemini-4-neon", "neonPauseMin": 60},
            qw_cards, qw_panes, read=qw_read, act=lambda a: (qw_acts.append(a), None)[1],
            now_ms=200_000, anthropic_usage=lambda m: ((1, 2, None), "ok"),
        )
        check("quota_watch ag-disabled: 2nd sighting switches antigravity card to anthropic/claude-opus-5-5 and ignores anthropic card",
              (r_qw2,
               any(a[1:5] == ["field", "agdis1", "model", "anthropic/claude-opus-5-5"] for a in qw_acts),
               any(a[1:3] == ["tab", "close"] and a[3] == "w:tAGD1" for a in qw_acts),
               any("agdis2" in a for a in qw_acts)),
              (["agdis1"], True, True, False))

        # quota_watch: when Anthropic quota is exhausted, requeues without setting model to anthropic/claude-opus-5-5.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n-agdis-qw2.json")
        vars(mod)["QUOTA_SEEN"] = os.path.join(_td, "qs-agdis2.json")
        qw_acts2 = []
        for t_now in (300_000, 400_000):
            r_noq = mod.quota_watch(
                {"neonModel": "antigravity-cli/gemini-4-neon", "neonPauseMin": 60},
                [qw_cards[0]], [qw_panes[0]], read=lambda p: "account temporarily disabled",
                act=lambda a: (qw_acts2.append(a), None)[1],
                now_ms=t_now, anthropic_usage=lambda m: ((0, 2, 900_000), "ok"),
            )
        check("quota_watch ag-disabled without Anthropic quota: requeues without switching model",
              (r_noq,
               any(a[1:4] == ["set", "agdis1", "planned"] for a in qw_acts2),
               any(a[1:4] == ["field", "agdis1", "model"] for a in qw_acts2)),
              (["agdis1"], True, False))

        # quota_watch Boat model accuracy + active spinner guard + resolve_launch_model preservation
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n-agdis-qw3.json")
        vars(mod)["QUOTA_SEEN"] = os.path.join(_td, "qs-agdis3.json")
        mod.SP.read_jsonl = lambda p: [
            {"card": "boat-anth", "pane": "w:pBA", "tab": "w:tBA", "mode": "boat",
             "boat_worker": ["mc-boat-worker", "--model", "anthropic/claude-opus-5-5"]},
            {"card": "boat-def", "pane": "w:pBD", "tab": "w:tBD", "mode": "boat"},
            {"card": "boat-spin", "pane": "w:pBS", "tab": "w:tBS", "mode": "boat"},
        ]
        qw_cards3 = [
            {"id": "boat-anth", "s": "running", "model": ""},
            {"id": "boat-def", "s": "running", "model": "default"},
            {"id": "boat-spin", "s": "running", "model": "antigravity-cli/gemini-4-neon"},
        ]
        qw_panes3 = [
            {"pane_id": "w:pBA", "tab_id": "w:tBA"},
            {"pane_id": "w:pBD", "tab_id": "w:tBD"},
            {"pane_id": "w:pBS", "tab_id": "w:tBS", "terminal_title": "⠋ π > working"},
        ]
        qw_acts3 = []
        for t_now in (500_000, 600_000):
            r_qw3 = mod.quota_watch(
                {"neonModel": "antigravity-cli/gemini-4-neon", "neonPauseMin": 60},
                qw_cards3, qw_panes3, read=lambda p: "account temporarily disabled",
                act=lambda a: (qw_acts3.append(a), None)[1],
                now_ms=t_now, anthropic_usage=lambda m: ((1, 2, None), "ok"),
            )
        check("quota_watch skips Boat Anthropic worker & spinning pane, catches Boat 'default' Antigravity card",
              r_qw3, ["boat-def"])
        check("resolve_launch_model preserves switched anthropic/claude-opus-5-5 card over Antigravity neonModel",
              (mod.resolve_launch_model(
                   {"id": "c1", "model": "anthropic/claude-opus-5-5",
                    "n": "[boat job hit Antigravity disabled/ToS error; switched to anthropic/claude-opus-5-5; tab closed] mc-autogrind"},
                   {"neonModel": "antigravity-cli/gemini-4-neon"}, "neon", True),
               mod.resolve_launch_model(
                   {"id": "c2", "model": "antigravity-cli/gemini-4-neon", "n": ""},
                   {"neonModel": "antigravity-cli/gemini-4-neon"}, "claude", False)),
              ("anthropic/claude-opus-5-5", None))

        # Review fixes (MR !244): long >240-char unwrapped disabled error survives [:200] truncation on subsequent ticks,
        # existing longer quota pause upgrades its stored reason without shortening, and recheck probe handles ToS errors.
        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n-agdis-long.json")
        long_tos = ("{" + "\"detail\":\"" + "x" * 195 + "\" ") + "This service has been disabled in this account for violation of Terms of Service}"
        mod._pause_antigravity_disabled({"neonModel": "antigravity-cli/gemini-4-neon", "neonPauseMin": 60}, long_tos, now_dis)
        long_conf = {"neonModel": "antigravity-cli/gemini-4-neon", "neonModels": ["antigravity-cli/gemini-4-neon"],
                     "neonProbeOkMin": 15, "neonPauseMin": 60}
        ok_long, why_long, _fl_long = mod.neon_lane_pick(
            long_conf, dry_run=False, now_ms=now_dis + 60_000, quota=lambda: [],
            anthropic_usage=lambda m: ((1, 2, None), "ok"),
        )
        check("ag-disabled long >240-char error survives [:200] truncation and falls back on subsequent tick",
              (ok_long, long_conf["neonModel"], "ag-disabled fallback" in why_long),
              (True, "anthropic/claude-opus-5-5", True))

        vars(mod)["NEON_PAUSE"] = os.path.join(_td, "n-agdis-recheck.json")
        longer_until = now_dis + 4 * 60 * 60_000
        st_q = mod.mc_agquota.with_pause({}, "gemini", longer_until, "429 RESOURCE_EXHAUSTED", now_dis - 20 * 60_000)
        st_q = mod.mc_agquota.with_pause(st_q, "3p", longer_until, "429 RESOURCE_EXHAUSTED", now_dis - 20 * 60_000)
        st_q = mod.mc_agquota.with_recheck(st_q, "gemini", now_dis - 20 * 60_000)
        mod._write_json(mod.NEON_PAUSE, st_q)
        recheck_conf = {"neonModel": "antigravity-cli/gemini-4-neon", "neonModels": ["antigravity-cli/gemini-4-neon"],
                        "neonProbeOkMin": 15, "neonPauseMin": 60}
        ok_rc, why_rc, _fl_rc = mod.neon_lane_pick(
            recheck_conf, dry_run=False,
            probe=lambda m: (False, long_tos),
            now_ms=now_dis, quota=lambda: [],
            anthropic_usage=lambda m: ((1, 2, None), "ok"),
        )
        st_after_rc = mod.SP._json(mod.NEON_PAUSE, {})
        recheck_conf2 = {"neonModel": "antigravity-cli/gemini-4-neon", "neonModels": ["antigravity-cli/gemini-4-neon"],
                         "neonProbeOkMin": 15, "neonPauseMin": 60}
        ok_rc2, why_rc2, _fl_rc2 = mod.neon_lane_pick(
            recheck_conf2, dry_run=False, now_ms=now_dis + 60_000, quota=lambda: [],
            anthropic_usage=lambda m: ((1, 2, None), "ok"),
        )
        check("ag-disabled recheck probe upgrades longer quota pause without shortening and falls back now + next tick",
              (ok_rc, recheck_conf["neonModel"], "ag-disabled fallback" in why_rc,
               mod.mc_agquota.pause_until(st_after_rc, "gemini") == longer_until,
               ok_rc2, recheck_conf2["neonModel"], "ag-disabled fallback" in why_rc2),
              (True, "anthropic/claude-opus-5-5", True, True, True, "anthropic/claude-opus-5-5", True))
    finally:
        vars(mod).update(NEON_PAUSE=_np, LOG=_lg, BOAT_OFF=_bo, QUOTA_SEEN=_qs)
        mod.SP.wall_alert, mod.SP.read_jsonl = _wa, _rj
    # day count
    now_s = time.time()
    rows = [{"tsMs": int(now_s * 1000), "result": "started"}, {"tsMs": int(now_s * 1000), "result": "failed"},
            {"tsMs": int((now_s - 3 * 86400) * 1000), "result": "started"}]
    check("today", len(mod.today_starts(rows, now_s)), 1)
    check("label", mod.label_for({"t": "Discord UX: running job shows current scope after an owner answer"}),
          "🤖 running job shows current…")
    # stale-setup check (owner addendum 2026-11-07)
    fake = {"exists": lambda p: p.startswith(mod.HOME + "/Github/tools") or p in (mod.HOME + "/Github",),
            "unit": lambda u: u == "mc-tick.timer", "hosts": lambda: {"omarchy-rig", "mac"},
            "tool": lambda t: t in ("mc-spawn", "mc-audit")}
    sc = {"id": "s1", "s": "planned", "t": "Fix the old relay", "n": "", "cts": "1792000000000",
          "src": "https://discord.com/channels/1/1450000000054525952/9"}

    def kinds(text, **kw):
        return [f["kind"] for f in mod.stale_findings({**sc, **kw}, text, by, conf, fake)]

    check("stale clean", kinds("Edit ~/Github/tools/omp-discord-bot/src/x.ts; restart mc-tick.timer; ssh omarchy-rig; "
                               "run mc-spawn; card dep-done"), [])
    check("stale path", kinds("Work in ~/Github/oldrepo/sub/app.py"), ["path"])
    check("new path ok", kinds("Create the new folder ~/Github/newthing/x"), [])
    check("stale unit", kinds("Restart omp-relay.service after the change"), ["unit"])
    check("new unit ok", kinds("Add a new timer mc-foo.timer that runs it"), [])
    check("stale card", kinds("Follow-up of card relay-old-thing"), ["card"])
    # Card fm-ask-close-and-stale-host (Chief 2026-11-20): only a real `ssh <host>` command (code) or a Host: field
    # names a host; the 2026-11-07 prose form ("Then ssh oldbox and pull") no longer does.
    check("stale host", kinds("Then `ssh oldbox git pull` and build"), ["host"])
    check("stale host field", kinds("Host: old-box\n\nSteps"), ["host"])
    check("Host: service name is no host", kinds("Host: Vercel, project x\nHost: oldbox"), [])
    check("git remote test is no host", kinds("Run `ssh -T git@github.com` first"), [])
    check("prose ssh is no host", kinds("| probe | the probe failed or ssh gave no answer |\nThen ssh oldbox and pull"), [])
    check("Host: RemoteVPS is configured", [f["what"] for f in mod.stale_findings(
        sc, "- Host: RemoteVPS, unit x\nHost: ssh remotevps\nHost: omarchy-rig. Tracker", by,
        conf, {**fake, "hosts": lambda: {"remotevps", "omarchy-rig"}})], [])
    check("stale tool", kinds("Run mc-relay --sync first"), ["tool"])
    # Card harness-tick-installed-copy: a name that is a systemd unit (mc-tick.service) is present, not a gone tool.
    unit_fake = {**fake, "unit": lambda u: u in ("mc-tick.timer", "mc-tick")}
    check("unit name is no stale tool", [f["kind"] for f in mod.stale_findings(sc, "Run mc-tick --now to apply", by, conf, unit_fake)], [])
    # Card omp-task-overlay-repair (2026-11-22): the stale check held this card on "unit os.path" and "tool mc-spawned".
    check("code attr is no unit", kinds("scripts/mc-spawn sets VERTEX_OVERLAY = os.path.join(HERE, \"..\") "
                                        "(os.path and opts.socket are code); edit vertex.service.ts"), [])
    check("drop-in folder still names its unit", kinds("see omp-relay.service.d for the override"), ["unit"])
    check("tool-like noun still checked", kinds("the mc-spawner job"), ["tool"])  # mc-spawn exists; mc-spawner may not
    check("inflected tool ok", kinds("every mc-spawned job (and mc-spawning ones) keeps its path"), [])
    check("inflected gone tool still checked", kinds("every mc-relayed job"), ["tool"])
    check("unit at sentence end still checked", kinds("Restart omp-relay.service. Then check"), ["unit"])
    check("retired openrouter", kinds("Use the OpenRouter Opus fallback when Claude is out"), ["decision"])
    check("civet language ok", kinds("lifecycle.test.civet:211 failed"), [])
    check("civet darkfactory", kinds("Rebase onto the Civet-era DarkFactory branch"), ["decision"])
    by_mc = {**by, "fm-job-cap-ci-wait": {"id": "fm-job-cap-ci-wait", "s": "done"}}
    check("mc- card id ok", [f["kind"] for f in mod.stale_findings(
        sc, "Follows fm-job-cap-ci-wait (owner 2026-11-01)", by_mc, conf, fake)], [])
    check("mc- backticked card id ok", [f["kind"] for f in mod.stale_findings(
        sc, "Follows card `fm-job-cap-ci-wait`; see `fm-job-cap-ci-wait` notes", by_mc, conf, fake)], [])
    check("mc- own card id ok", kinds("# Task: fix the queue (card mc-queue-fix)\nmc-queue-fix needs a test",
                                      id="mc-queue-fix"), [])
    check("mc- tool still checked", [f["kind"] for f in mod.stale_findings(
        sc, "Run mc-relay after fm-job-cap-ci-wait", by_mc, conf, fake)], ["tool"])
    by_tool = {**by, "mc-relay": {"id": "mc-relay", "s": "done"}}
    check("card named like a tool, run", [f["kind"] for f in mod.stale_findings(
        sc, "Run mc-relay --sync first", by_tool, conf, fake)], ["tool"])
    check("card named like a tool, mention ok", [f["kind"] for f in mod.stale_findings(
        sc, "Found during mc-relay (done)", by_tool, conf, fake)], [])
    check("glob path ok", kinds("See ~/Github/oldrepo/notes-*.md"), [])
    check("mac path ok", kinds("Clear ~/Library/Caches/ms-playwright on the Mac"), [])
    check("owner will provide", why(n="Owner 10-18: will provide a Plex server; build it then. " + "x" * 9), "owner-manual (waits for an input only the owner gives)")
    check("owner parked", why(n="Owner 10-18: parked. " + "x" * 40), None)  # backlog-burndown-autodecide: a park without a gate word holds no more
    # Card backlog-burndown-autodecide: park notes hold only for the six owner gates; trading research is no stack hold.
    check("park + paid plan", why(s="backlog", n="Owner 11-16: parked; needs a paid API plan first. " + "x" * 20),
          "owner gate in a park note: new paid costs (record it: mc field c1 risk paid-cost)")
    check("park + api key", why(s="backlog", n="Deferred: it needs a new api key from the vendor. " + "x" * 20),
          "owner gate in a park note: security, credentials and access (record it: mc field c1 risk secrets)")
    check("park + wire money", why(s="backlog", n="On hold: transfer funds to the new broker first. " + "x" * 20),
          "owner gate in a park note: money movement (record it: mc field c1 risk money)")
    check("park + gate in quotes in the task", why_task('# T\nFlow: full\n\n## Steps\nDo what the owner said: "subscribe to the Vercel Pro plan".\n',
                                                     s="backlog", n="Owner 11-16: parked. " + "x" * 20) is not None, True)
    check("trading research + gate in quotes", why_task('# T\nFlow: full\n\n## Steps\nResearch it, then "raise the loss limit".\n',
                                                        stack="trading", risk="research") is not None, True)
    check("owner errand, do not auto-start", why(s="backlog", t="3D pilot scan (owner on macOS)",
                                                 n="Owner errand, needs a Mac with Xcode. Do not auto-start. " + "x" * 9), "owner-manual")
    check("park: awaiting the owner's input", why(s="backlog", n="Parked. Awaiting the owner's export. " + "x" * 9),
          "owner-manual (waits for an input only the owner gives)")
    for t in ("Parked. Waits for the owner. ", "Parked. Waits on owner input. ", "Parked: step 7 waits on owner switching dual-run paths. "):
        check(f"park: owner wait «{t.strip()}»", why(s="backlog", n=t + "x" * 9), "owner-manual (waits for an input only the owner gives)")
    check("park: waits for the owner to decide = agent decides", why(s="backlog", n="Parked; waits for the owner to decide. " + "x" * 9), None)
    check("park: waits for the owner's export", why(s="backlog", n="Waits for the owner's DNA export from macOS. " + "x" * 9),
          "owner-manual (waits for an input only the owner gives)")
    check("park + time wait, code risk", why(s="backlog", risk="code", n="Parked: review the 24 h dry-run log first. " + "x" * 9),
          "time gate in the card (waits for elapsed time)")
    check("park, no gate words", why(s="backlog", n="Owner 11-16: parked, nothing will be built now. " + "x" * 20), None)
    check("every dangerous risk has a skip reason", sorted(v for v in mod.mc_gates.DANGEROUS if v not in mod.RISK_SKIP), [])
    check("risk money", why(risk="money"), "owner gate: money movement")
    check("risk paid-cost", why(risk="paid-cost"), "owner gate: new paid costs")
    check("trading research starts", why(stack="trading", risk="research"), None)
    for t in ("Subscribe to the Vercel Pro plan.", "Rotate the GitHub bot token.", "Raise the daily loss limit to 2000.",
              "Withdraw the remaining cash.", "Upgrade to the team tier at 20 usd per month."):
        got = why_task("# T\nFlow: full\n\n## Steps\n" + t + "\n", s="backlog", n="Owner 11-16: parked, nothing will be built now. " + "x" * 9)
        check(f"park + gate only in the task: {t}", bool(got) and got.startswith(("owner gate in a park note", "trading", "needs secrets")), True)
        got = why_task("# T\nFlow: full\n\n## Steps\n" + t + "\n", stack="trading", risk="research")
        check(f"trading research + gate in the task: {t}", bool(got), True)
    check("park note, unreadable word list", (lambda o: (setattr(mod.mc_gates, "_GATE_WORDS", []), why(s="backlog", n="Parked. " + "x" * 30),
                                                          setattr(mod.mc_gates, "_GATE_WORDS", o))[1])(mod.mc_gates._GATE_WORDS),
          "park note held: the gate word list (src/ask/decider.ts) is unreadable (fail closed)")
    check("trading code still held", why(stack="trading", risk="code"), "trading stack (never auto-started)")
    check("retired 40ch", kinds("Keep the 40-channel gate green"), ["decision"])
    check("placeholder ok", kinds("Path ~/Github/<repo>/x and /tmp/foo/bar"), [])
    found = mod.stale_findings(sc, "Restart omp-relay.service; use the OpenRouter Opus fallback", by, conf, fake)
    check("stale findings count", len(found), 2)
    # card zero-idle-audit: a unitheal fix card's own (one-off, reset) unit is never stale setup; other units still are
    fx = {**sc, "id": "unit-oneoff-x-fix"}
    check("fix card own unit not stale", [f["what"] for f in mod.stale_findings(fx, "Fix oneoff-x.service; also omp-relay.service", by, conf, fake)],
          ["unit omp-relay.service is gone"])
    # Owner standing rule 2026-12-01 (card autogrind-stale-auto-rescope): stale-setup findings never skip in pick(),
    # never emit a stale gate in card_gates(), and enrich write_brief() before the limits block.
    import tempfile
    _orig_mcdir = mod.MCDIR
    try:
        with tempfile.TemporaryDirectory() as _btd:
            os.makedirs(os.path.join(_btd, "tasks"), exist_ok=True)
            mod.MCDIR = _btd
            bp = mod.write_brief(sc, "infra", "s1-task.md", "Flow: full\n\nTask body", stale_rescope=found)
            btxt = open(bp, encoding="utf-8").read()
            check("brief has auto-rescope header", "Auto-rescoped stale setup" in btxt, True)
            check("brief has finding + evidence",
                  "unit omp-relay.service is gone" in btxt and "OpenRouter Opus fallback was removed" in btxt, True)
            check("brief auto-rescope before limits", btxt.index("Auto-rescoped stale setup") < btxt.index(mod.LIMITS_OPEN), True)
            bp0 = mod.write_brief(sc, "infra", "s1-task.md", "Flow: full\n\nTask body", stale_rescope=[])
            check("brief omits auto-rescope when empty", "Auto-rescoped stale setup" in open(bp0, encoding="utf-8").read(), False)
    finally:
        mod.MCDIR = _orig_mcdir
    st_cards = [{"id": "old", "s": "planned", "stack": "infra", "cts": "1", **good},
                {"id": "ok", "s": "planned", "stack": "infra", "cts": "2", **good}]
    sctx = {**base, "stackOf": lambda c: c["stack"], "stale": lambda c: [{"kind": "unit", "what": "unit x is gone",
                                                                          "evidence": "e"}] if c["id"] == "old" else []}
    starts, skipped = mod.pick(st_cards, sctx, {"infra": 1})
    check("stale card started (not skipped)", [c["id"] for c, _ in starts], ["old"])
    check("stale card not skipped", skipped, [])
    cg = mod.card_gates(st_cards, sctx, starts, skipped)
    check("card_gates emits no stale gate", any(g["rule"] == "stale" for v in cg.values() for g in v["gates"]), False)
    # Owner 2026-12-01 (card autogrind-allow-repoless-cards): a card with no repo starts as repo-less unless a
    # repo-required keyword matches (KB, Example Org, Vertex); a keyword-matched card with no repo still skips.
    rctx = {**base, "stackOf": lambda c: c["stack"],
            "repo": lambda c, stack, text: (None, "the card and task name no git repo") if c["id"] == "old" else ("/r/x", "named")}
    starts, skipped = mod.pick(st_cards, rctx, {"infra": 1})
    check("repoless card started", [c["id"] for c, _ in starts], ["old"])
    check("repoless card not skipped", skipped, [])
    vr_cards = [{**good, "id": "old", "s": "planned", "stack": "infra", "cts": "1", "t": "Vertex: " + good["t"]},
                {"id": "ok", "s": "planned", "stack": "infra", "cts": "2", **good}]
    starts, skipped = mod.pick(vr_cards, rctx, {"infra": 1})
    check("vertex no-repo not started", [c["id"] for c, _ in starts], ["ok"])
    check("vertex no-repo listed", [(i, w.split(" (")[0]) for i, w in skipped], [("old", "no repo")])
    check("resolve_run_cwd repoless", mod.resolve_run_cwd({"t": "Check disk space", "n": "run df -h"}, "", "infra", repo_fn=lambda *a: (None, "the card and task name no git repo")), (mod.DEFAULT_REPOLESS_CWD, "repoless"))
    check("resolve_run_cwd kb required", mod.resolve_run_cwd({"t": "Rebuild KB index", "n": ""}, "", "infra", repo_fn=lambda *a: (None, "the card and task name no git repo"))[0], None)
    check("resolve_run_cwd example org required", mod.resolve_run_cwd({"t": "Example Org intake fix", "n": ""}, "", "infra", repo_fn=lambda *a: (None, "the card and task name no git repo"))[0], None)
    check("resolve_run_cwd broken Repo: line still refused", mod.resolve_run_cwd({"t": "Check disk space", "n": ""}, "", "infra", repo_fn=lambda *a: (None, "its Repo: line ~/Github/missing is not a git repo"))[0], None)
    ok_rl, out_rl = mod.launch({"id": "rl1", "t": "Check disk"}, "infra", mod.DEFAULT_REPOLESS_CWD, "brief.md", True, repoless=True)
    check("launch repoless dry-run uses --no-worktree", ok_rl and "--no-worktree" in out_rl and f"--cwd {mod.DEFAULT_REPOLESS_CWD}" in out_rl, True)
    idx = {"darkfactory": "/r/darkfactory", "example-org-title-factory": "/r/tf", "surplus-funds-recovery": "/r/s",
           "surplus-funds-recovery-cutover": "/r/s2", "oil": "/r/oil", "omp-discord-bot": "/r/bot", "a-tool": "/r/a",
           "b-tool": "/r/b"}
    check("repo exact", mod.repo_for_word("oil", idx), "/r/oil")
    check("repo suffix", mod.repo_for_word("title-factory", idx), "/r/tf")
    check("repo prefix canonical", mod.repo_for_word("surplus", idx), "/r/s")
    check("repo ambiguous", mod.repo_for_word("b-tool-x", idx), None)
    check("repo plain-word suffix", mod.repo_for_word("anything", {"3d-model-anything": "/r/3"}), None)
    check("repo short word", mod.repo_for_word("bridge", {"conduit-bridge": "/r/c"}), None)
    check("repo none", mod.repo_for_word("random", idx), None)
    # The repo checks never read the live stack catalog: a stack bound to a repo there (test/mc-autogrind.test.ts binds
    # `infra` to a repo) answers before any word. The stack-repo checks below write their own catalog.
    live_catalog, mod.SP.STACKS_FILE = mod.SP.STACKS_FILE, "/nonexistent/mc-autogrind-selftest-stacks.json"
    # Folder resolver table from the live cards of 2026-11-07 (injected repo index: no dependency on the rig's ~/Github).
    G = mod.REPO_ROOT
    ridx = {n: f"{G}/{p}" for n, p in {
        "omp-discord-bot": "tools/omp-discord-bot", "conduit-bridge": "tools/conduit-bridge",
        "darkfactory": "tools/darkfactory", "3d-model-anything": "tools/3d-model-anything",
        "oil": "example-org/oil", "example-org-title-factory": "example-org/example-org-title-factory",
        "surplus-funds-recovery": "example-org/surplus-funds-recovery",
        "surplus-funds-recovery-cutover": "example-org/surplus-funds-recovery-cutover",
        "example-org-title": "agent-companies/example-org-title", "full-port": "trading/full-port",
        "vertex-research-public": "trading/vertex-research-public"}.items()}
    table = [
        ("bridge", "Bridge redacts the word exampleorg in Discord output",
         "A Example Org .env value equals exampleorg and passes secretValues in omp-discord-bot src/secrets.ts.",
         f"{G}/tools/omp-discord-bot"),
        ("surplus", "surplus E2E cleanup may run before the server tree is proven dead",
         "failed at tests/e2e/helpers/lifecycle.test.civet:211", f"{G}/example-org/surplus-funds-recovery"),
        ("prepush", "Timed-out Vite bundle tests leave dirs that fail the next pre-push",
         "packages/email/.server-production-bundle-* (surplus) stayed in the worktree", f"{G}/example-org/surplus-funds-recovery"),
        ("title-factory", "title-factory: rig GitLab main is behind GitHub main", "GitLab pipelines differ",
         f"{G}/example-org/example-org-title-factory"),
        ("darkfactory", "darkfactory docs: AGENTS.md/docs/deploy.md say done = 8 GitHub checks", "real gate differs",
         f"{G}/tools/darkfactory"),
        ("oil", "oil: df graph system tmp package race", "oil prepush collides on /tmp", f"{G}/example-org/oil"),
        ("job-title", "Discord UX: running job shows current scope after an owner answer",
         "LEAPS job still titled the old title; anything stale looks bad.", None),
        ("negatives", "Fix the title port bridge for anything in docs", "port the title bridge; docs anything", None),
        ("vertex exact", "Vertex flake", "in vertex-research-public the test times out", f"{G}/trading/vertex-research-public"),
    ]
    # These cards live in the example-org stack; partial words (surplus, title-factory) pick a repo only in ~/Github/<stack>/
    for name, t, n, want in table:
        got = mod.cwd_for({"id": "x", "t": t, "n": n}, "", "example-org", idx=ridx)
        check(f"cwd {name}", got, want)
    for name, t, n, want in table:
        if name in ("surplus", "prepush", "title-factory"):
            check(f"cwd {name}: partial word outside the stack folder picks nothing",
                  mod.cwd_for({"id": "x", "t": t, "n": n}, "", "no-such-stack", idx=ridx), None)
    # card fmspawn-wrong-repo-devops-1114 (2026-11-14): the devops card browser-tests-offload named oil and
    # omp-discord-bot once each but "browser" 6 times, and started in fun/browser-decomp-games.
    bidx = {**ridx, "browser-decomp-games": f"{G}/fun/browser-decomp-games"}
    bto = {"id": "browser-tests-offload", "stack": "devops", "t": "Design offload of browser/e2e tests out of rig CI "
           "(re-enable after browser-tests-pause)", "n": "browser lanes: Vertex public, oil, omp-discord-bot; browser "
           "jobs queue behind non-browser jobs; move the browser lane off the rig browser runners"}
    got = mod.repo_choice(bto, "", "devops", idx=bidx, nested={})
    check("browser-tests-offload: oil and omp-discord-bot tie -> ambiguous, never the partial word's repo",
          (got[0], got[1].startswith("ambiguous: ") and "oil" in got[1] and "omp-discord-bot" in got[1]), (None, True))
    check("one exact name outweighs many partial words",
          mod.repo_choice({"t": "browser browser browser browser browser tests in omp-discord-bot"}, "", "devops",
                      idx=bidx, nested={}), (f"{G}/tools/omp-discord-bot", "named"))
    got = mod.repo_choice({"t": "speed up the browser tests"}, "", "devops", idx=bidx, nested={})
    check("partial word outside the stack folder: no repo, says why",
          (got[0], "only a partial word points at" in got[1] and "browser-decomp-games" in got[1]), (None, True))
    check("partial word inside the stack folder still guesses",
          mod.repo_choice({"t": "browser games: refresh the list"}, "", "fun", idx=bidx, nested={}),
          (f"{G}/fun/browser-decomp-games", "guessed"))
    got = mod.repo_choice({"t": "browser games: refresh the list"}, "", None, idx=bidx, nested={})
    check("no stack: a partial word picks nothing, says why",
          (got[0], "outside a stack folder" in got[1]), (None, True))
    # card autogrind-cmd-name-routing (2026-11-14): a tool command in ~/.local/bin names its repo, in the title only.
    import tempfile
    bot = f"{G}/tools/omp-discord-bot"
    cmds = {"mc-spawn": bot, "mc-autogrind": bot, "harness-retry": f"{G}/tools/self-healing-harness"}
    check("command name in the title names its repo: label command (no Repo: line)",
          mod.repo_choice({"t": "mc-autogrind: route by tool command names from the card title only"}, "", "devops",
                      idx=bidx, nested={}, cmds=cmds), (bot, "command"))
    check("command names count like folder names (mc-autogrind/mc-spawn 2 > browser-decomp-games 1)",
          mod.repo_choice({"t": "mc-autogrind/mc-spawn put devops card browser-tests-offload in browser-decomp-games"}, "",
                      "devops", idx=bidx, nested={}, cmds=cmds), (bot, "command"))
    check("command name and the repo's folder name: label named",
          mod.repo_choice({"t": "mc-spawn bug in omp-discord-bot"}, "", "devops", idx=bidx, nested={}, cmds=cmds),
          (bot, "named"))
    hidx = {**bidx, "self-healing-harness": f"{G}/tools/self-healing-harness"}
    check("a command name that outvotes another folder name: label command (never locked in)",
          mod.repo_choice({"t": "mc-spawn hook breaks in self-healing-harness"}, "the omp-discord-bot log says so\n",
                      "devops", idx=hidx, nested={}, cmds=cmds), (bot, "command"))
    got = mod.repo_choice({"t": "mc-spawn merge-back text: vertex-research-public requires scripts/merge-pr"}, "", "devops",
                      idx=ridx, nested={}, cmds=cmds)
    check("command name and another repo's exact name tie -> ambiguous",
          (got[0], got[1].startswith("ambiguous: ") and "omp-discord-bot" in got[1]), (None, True))
    check("command name only in the task text and note: not counted",
          mod.repo_choice({"t": "LEAPS breadth gate on RemoteVPS",
                       "n": "mc-spawn: tab \U0001f916 LEAPS breadth\u2026 (wB:p1) in worktree /x/y-wt-z (ws/z)"},
                      "Written by mc-autogrind from the card on 2026-11-14 (no task file existed)\n"
                      "Long jobs: run mc-spawn --close-finished first.\n", "devops", idx=bidx, nested={}, cmds=cmds),
          (None, "the card and task name no git repo"))
    for name, t in (("mc-spawn card note", "mc-spawn: tab \U0001f916 x\u2026 (wB:p2) in worktree /a/b-wt-c (ws/c)"),
                    ("brief header", "Auto-started: Written by mc-autogrind from the card; harness-retry mc-spawn")):
        check(f"mc's own text in the title is removed: {name}", mod.title_commands(t, cmds), {})
    check("command words: path and slash forms count, @scope and longer words do not",
          mod.title_commands("~/.local/bin/mc-spawn and mc-autogrind/harness-retry; @mc-spawn/x, mc-spawn-queue, "
                         "xfm-spawn", cmds), {bot: 2, f"{G}/tools/self-healing-harness": 1})
    check("a command name as a folder in a path does not count",
          mod.title_commands("echo apply > ~/.local/state/mc-audit/jev-mode (/x/mc-spawn/q.jsonl) ~/y/mc-spawn/",
                         {"mc-audit": bot, "mc-spawn": bot}), {})
    for t in ("mc status shows stale mc-spawn tabs", "mc set mc-spawn max to 40", "mc show mc-spawn crash on close",
              "mc-spawn: tab cleanup in worktree reuse", "Pause the queue (card mc-spawn)",
              "then mc receipt tf-x done --evidence mc-spawn"):
        check(f"a person's own words about mc keep the command name: {t}", mod.title_commands(t, cmds), {bot: 1})
    check("a URL is not a command mention", mod.title_commands("see https://github.com/x/y/blob/main/bin/mc-spawn", cmds),
          {})
    check("this card's own title", mod.title_commands(
        "mc-autogrind: route by tool command names (mc-spawn -> omp-discord-bot) from the card title only, after "
        "removing mc's own text", cmds), {bot: 2})
    with tempfile.TemporaryDirectory() as td:
        root, bindir = os.path.join(td, "Github"), os.path.join(td, "bin")
        brepo, trepo = os.path.join(root, "tools", "omp-discord-bot"), os.path.join(root, "trading", "engine")
        for r in (brepo, trepo):
            os.makedirs(os.path.join(r, "bin"))
            subprocess.run(["git", "init", "-q", r], check=True)
        os.makedirs(bindir)
        rel = os.path.join(td, "live", "releases", "abc123")
        os.makedirs(os.path.join(rel, "scripts"))
        open(os.path.join(rel, "INSTALLED_REPO"), "w").write(brepo + "\n")
        open(os.path.join(rel, "scripts", "mc-audit"), "w").close()
        os.symlink(os.path.join(rel, "scripts", "mc-audit"), os.path.join(bindir, "mc-audit"))
        for name, target in (("mc-spawn", f"{brepo}/bin/mc-spawn"), ("mc", f"{brepo}/bin/mc"),
                             ("um", f"{brepo}/bin/um"),
                             ("longjob", f"{brepo}/bin/longjob"),
                             ("omp-discord-bot", f"{brepo}/bin/x"), ("eng-tool", f"{trepo}/bin/eng-tool"),
                             ("dangling-cmd", f"{brepo}/bin/missing"), ("outside-cmd", "/bin/sh"),
                             ("mc_flow.py", f"{brepo}/bin/mc_flow.py")):
            if not target.endswith("missing") and target.startswith(td):
                open(target, "w").close()
            os.symlink(target, os.path.join(bindir, name))
        open(os.path.join(bindir, "plain-script"), "w").close()  # a file, not a link into a repo
        saved = (mod.REPO_ROOT, mod.BIN_DIR, mod._REPOS, mod._REMOTES, mod._NESTED, mod._COMMANDS)
        g = vars(mod)
        try:
            g.update(REPO_ROOT=root, BIN_DIR=bindir, _REPOS=None, _REMOTES=None, _NESTED=None, _COMMANDS=None)
            check("command index: hyphenated links into a repo or INSTALLED_REPO release only; plain (mc, um, longjob), repo-named, "
                  "trading, dangling, outside names left out", mod.command_index(), {"mc-audit": brepo, "mc-spawn": brepo})
            check("index built from the temporary ~/Github and bin (not injected): title command picks its repo",
                  mod.repo_choice({"t": "mc-spawn: prune caches"}, "", "no-such-stack"), (brepo, "command"))
            check("no command in the title (only in the task text): no repo",
                  mod.repo_choice({"t": "prune caches"}, "mc-spawn --cleanup", "no-such-stack"),
                  (None, "the card and task name no git repo"))
            for t in ("um, fix the mc board", "longjob stop exit 0"):
                check(f"plain command names are words: {t}",
                      mod.repo_choice({"t": t}, "", "no-such-stack"), (None, "the card and task name no git repo"))
        finally:
            g.update(zip(("REPO_ROOT", "BIN_DIR", "_REPOS", "_REMOTES", "_NESTED", "_COMMANDS"), saved))
    check("no trading by partial word", mod.repo_for_word("full-port", ridx), f"{G}/trading/full-port")
    check("cwd trading partial blocked", mod.cwd_for({"id": "x", "t": "fix the full-port-x", "n": "the port is full"}, "",
                                                 "no-such-stack", idx={"full-port-x-y": f"{G}/trading/full-port-x-y"}), None)
    # card autogrind-fixes (2026-11-08): example-org-phone-dnc-gap started in ~/Github. "Example Org OS" names the nested
    # repo example-org/os; a card that names no repo, or two repos equally often, never starts.
    nidx = {f"{G}/example-org/os": ("example-org", "os"), f"{G}/example-org/oil": ("example-org", "oil")}
    dnc = {"id": "example-org-phone-dnc-gap", "t": "Example Org OS: no phone do-not-call suppression list for outbound calls",
           "n": "Found by card example-org-outbound-guard-gap. Email has email_suppressions; calls get only the dev override."}
    check("cwd nested phrase", mod.repo_choice(dnc, "", "no-such-stack", idx=ridx, nested=nidx), (f"{G}/example-org/os", "named"))
    check("cwd nested no example-org-osx", mod.cwd_for({"t": "example-org-osx thing"}, "", "no-such-stack", idx=ridx, nested=nidx), None)
    check("cwd no repo", mod.repo_choice({"t": "Add a phone do-not-call list for outbound calls", "n": "compliance first"}, "",
                                     "no-such-stack", idx=ridx, nested=nidx), (None, "the card and task name no git repo"))
    amb = mod.repo_choice({"t": "Compare darkfactory and omp-discord-bot gates"}, "", "no-such-stack", idx=ridx, nested=nidx)
    check("cwd ambiguous", (amb[0], amb[1].startswith("ambiguous: ")), (None, True))
    # Card no-repo-phrase-1125: a tie of mentions is broken by an explicit phrase that names the repo to work in
    # ("items live in vertex-research-platform"), so a card stops for a real reason, not for an unread sentence.
    phr = mod.repo_choice({"t": "vertex-research fail-loud look-alikes", "stack": "trading",
                       "n": "Not fixed (other-repo): items live in vertex-research-platform; this job's scope is market-watch-bot"},
                      "", "no-such-stack",
                      idx={"vertex-research": f"{G}/trading/vertex-research",
                           "vertex-research-platform": f"{G}/trading/vertex-research-platform",
                           "market-watch-bot": f"{G}/trading/market-watch-bot"}, nested={})
    check("cwd explicit phrase breaks tie", phr, (f"{G}/trading/vertex-research-platform", "named"))
    check("cwd explicit phrase no match", mod.repo_choice({"t": "Compare darkfactory and omp-discord-bot gates",
                                                      "n": "the code is in the tools folder"}, "", "no-such-stack",
                                                     idx=ridx, nested=nidx)[0], None)  # "tools" is generic: no break
    # Card fix-overseer-card-repo-routing (2026-12-03): multi-repo other-repo handling in repo_choice & explicit_repo_phrase
    oidx = {"self-healing-harness": f"{G}/tools/self-healing-harness", "omp-discord-bot": f"{G}/tools/omp-discord-bot"}
    ocmds = {"mc-overseer": f"{G}/tools/self-healing-harness"}
    ov_note = ("Not fixed on the spot (other-repo): mc-overseer lives in self-healing-harness/bin/mc-overseer "
               "outside the omp-discord-bot checkout in this Boat sandbox; stall-healer (kit/bin/mc-stallheal) "
               "and kit/bin/mc_panes.py are hooked in omp-discord-bot")
    ov_card = {"id": "overseer-ag-disabled-fallback",
               "t": "mc-overseer: switch Antigravity disabled-account/ToS sessions to anthropic/claude-opus-5-5",
               "stack": "meta-dev", "n": ov_note}
    ov_task = (f"# Task: {ov_card['t']} (card overseer-ag-disabled-fallback)\nFlow: full\n\n"
               f"## Goal\n{ov_card['t']}\n\n## Context (card note)\n{ov_note}\n")
    check("overseer card + generated task text routes to self-healing-harness",
          mod.repo_choice(ov_card, ov_task, "meta-dev", idx=oidx, nested={}, cmds=ocmds),
          (f"{G}/tools/self-healing-harness", "named"))
    check("overseer card without title command still routes to self-healing-harness via explicit phrase",
          mod.repo_choice(ov_card, ov_task, "meta-dev", idx=oidx, nested={}, cmds={}),
          (f"{G}/tools/self-healing-harness", "named"))
    check("explicit target phrase beats multiple passing mentions (non-tie)",
          mod.repo_choice({"t": "Fix helper", "n": "mc-overseer lives in self-healing-harness/bin/mc-overseer; "
                       "omp-discord-bot calls it, omp-discord-bot logs it, and omp-discord-bot tests it"},
                      "", "no-such-stack", idx=oidx, nested={}, cmds={}),
          (f"{G}/tools/self-healing-harness", "named"))
    check("this job's scope is <repo> is excluded and never overrides target",
          mod.repo_choice({"t": "Fix self-healing-harness/bin/mc-overseer",
                       "n": "Not fixed (other-repo): self-healing-harness needs the change; this job's scope is omp-discord-bot"},
                      "", "no-such-stack", idx=oidx, nested={}, cmds={}),
          (f"{G}/tools/self-healing-harness", "named"))
    check("conflicting explicit target phrases fail closed as ambiguous",
          mod.repo_choice({"t": "Sync tools",
                       "n": "A lives in self-healing-harness; B lives in omp-discord-bot; self-healing-harness is older"},
                      "", "no-such-stack", idx=oidx, nested={}, cmds={})[0], None)
    check("negative contrast mention alone does not vote for excluded repo",
          mod.repo_choice({"t": "Fix missing tool", "n": "outside the omp-discord-bot checkout"},
                      "", "no-such-stack", idx=oidx, nested={}, cmds={})[0], None)
    check("excluded repo with later positive mention still fails closed (P1)",
          mod.repo_choice({"t": "Fix missing tool",
                       "n": "outside the omp-discord-bot checkout; omp-discord-bot calls it; fix in uncloned-repo"},
                      "", "no-such-stack", idx=oidx, nested={}, cmds={})[0], None)
    check("excluded via this job's scope is filtered even with multiple positive mentions (P1)",
          mod.repo_choice({"t": "Fix helper",
                       "n": "this job's scope is omp-discord-bot; self-healing-harness needs the change; "
                            "omp-discord-bot calls it and omp-discord-bot logs it"},
                      "", "no-such-stack", idx=oidx, nested={}, cmds={}),
          (f"{G}/tools/self-healing-harness", "named"))
    # Card autogrind-route-ci-config-to-rig: .yml filenames do not match downstream repo; owner/repo and ci-config win.
    cidx = {
        "example-org-title-factory": f"{G}/example-org/example-org-title-factory",
        "ibkr-monitor": f"{G}/trading/ibkr-monitor",
        "ci-config": f"{G}/tools/ci-config",
        "omp-discord-bot": f"{G}/tools/omp-discord-bot",
    }
    cidx_noci = {k: v for k, v in cidx.items() if k != "ci-config"}
    c_gr_ci = {"t": "Review freshness check: wire review-freshness job into example-org-title-factory.yml in owner/ci-config and land PR (Host: rig)",
               "n": "PR #52 is open in example-org-title-factory."}
    c_ibkr_ci = {"t": "Review freshness check: wire review-freshness job + scripts/test_mc_review.py into ibkr-monitor.yml in owner/ci-config (Host: rig)",
                 "n": ""}
    check("ci-config card routes to ci-config when cloned (beats downstream repo)",
          mod.repo_choice(c_gr_ci, "", "meta-dev", idx=cidx, nested={}, cmds={}, remotes={}),
          (f"{G}/tools/ci-config", "named"))
    check("ci-config ibkr card routes to ci-config when cloned",
          mod.repo_choice(c_ibkr_ci, "", "meta-dev", idx=cidx, nested={}, cmds={}, remotes={}),
          (f"{G}/tools/ci-config", "named"))
    check("ci-config card never falls back to downstream repo when ci-config uncloned",
          mod.repo_choice(c_gr_ci, "", "meta-dev", idx=cidx_noci, nested={}, cmds={}, remotes={}),
          (None, "target rig GitLab repo owner/ci-config is not cloned under ~/Github"))
    check("resolve_run_cwd runs uncloned ci-config card repoless on rig even when filename has example-org",
          mod.resolve_run_cwd(c_gr_ci, "", "meta-dev", repo_fn=lambda cc, tt, ss: mod.repo_choice(cc, tt, ss, idx=cidx_noci, nested={}, cmds={}, remotes={})),
          (mod.DEFAULT_REPOLESS_CWD, "repoless"))
    check("filename .yml does not vote for downstream repo; owner/repo slug matches target",
          mod.repo_choice({"t": "Update ibkr-monitor.yml in owner/omp-discord-bot", "n": ""},
                      "", "no-such-stack", idx=cidx, nested={}, cmds={}, remotes={}),
          (f"{G}/tools/omp-discord-bot", "named"))
    check("meta-dev card about ci-config routes to omp-discord-bot",
          mod.repo_choice({"t": "omp-discord-bot: mc-autogrind/mc-spawn route ci-config and boat-gitlab.allow-excluded cards to rig with rigNeed",
                       "n": "Not fixed on the spot (other-repo): mc-autogrind/mc-spawn live in omp-discord-bot; no access to rig-only GitLab owner/ci-config"},
                      "", "meta-dev", idx=cidx, nested={}, cmds={}, remotes={}),
          (f"{G}/tools/omp-discord-bot", "named"))
    check("meta-dev modifier-noun ci-config card is not hijacked by excl_proj",
          mod.repo_choice({"t": "omp-discord-bot: add rigNeed to ci-config cards",
                       "n": "Live logic is in omp-discord-bot."},
                      "", "meta-dev", idx=cidx, nested={}, cmds={}, remotes={}),
          (f"{G}/tools/omp-discord-bot", "named"))
    check("note-only ci-config card with Not fixed on the spot routes to ci-config (not downstream repo)",
          mod.repo_choice({"t": "Wire review-freshness CI job for example-org-title-factory",
                       "n": "Not fixed on the spot (other-repo): wire review-freshness into example-org-title-factory.yml in owner/ci-config"},
                      "", "meta-dev", idx=cidx, nested={}, cmds={}, remotes={}),
          (f"{G}/tools/ci-config", "named"))
    check("excluded repo is filtered out of title commands (P1)",
          mod.repo_choice({"t": "mc-autogrind: fix uncloned helper",
                       "n": "outside the omp-discord-bot checkout; fix in uncloned-repo"},
                      "", "no-such-stack", idx=oidx, nested={},
                      cmds={"mc-autogrind": f"{G}/tools/omp-discord-bot"})[0], None)
    check("negated lives-in phrase is skipped",
          mod.explicit_repo_phrase("mc-overseer does not live in omp-discord-bot", oidx), None)
    check("embedded note in generated task text is not double-counted against title command",
          mod.repo_choice({"t": "mc-overseer: fix stall", "n": "called from omp-discord-bot"},
                      "# Task: mc-overseer: fix stall\n## Goal\nmc-overseer: fix stall\n## Context (card note)\ncalled from omp-discord-bot\n",
                      "no-such-stack", idx=oidx, nested={}, cmds=ocmds)[0], None)  # 1 vs 1 tie -> ambiguous, not 1 vs 2
    import tempfile
    with tempfile.TemporaryDirectory() as td_mr:
        r_bot = os.path.join(td_mr, "Github", "tools", "omp-discord-bot")
        r_shh = os.path.join(td_mr, "Github", "tools", "self-healing-harness")
        for rp in (r_bot, r_shh):
            os.makedirs(rp)
            subprocess.run(["git", "init", "-q", rp], check=True)
        saved_home, saved_env_home = mod.HOME, os.environ.get("HOME")
        try:
            vars(mod)["HOME"] = td_mr
            os.environ["HOME"] = td_mr
            check("multi-path cands excludes first negated path and picks second",
                  mod.repo_choice({"t": "Fix mc-overseer",
                               "n": "outside ~/Github/tools/omp-discord-bot; lives in ~/Github/tools/self-healing-harness/bin/mc-overseer"},
                              "", "no-such-stack", idx={}, nested={}, cmds={}),
                  (os.path.realpath(r_shh), "task"))
            r_top1 = os.path.join(td_mr, "Github", "top-repo-one")
            r_top2 = os.path.join(td_mr, "Github", "top-repo-two")
            for rp in (r_top1, r_top2):
                os.makedirs(rp)
                subprocess.run(["git", "init", "-q", rp], check=True)
            check("top-level ~/Github/<repo> exclusion and target work (P2)",
                  mod.repo_choice({"t": "Fix top repo",
                               "n": "outside ~/Github/top-repo-one; lives in ~/Github/top-repo-two"},
                              "", "no-such-stack", idx={}, nested={}, cmds={}),
                  (os.path.realpath(r_top2), "task"))
            check("top-level ~/Github/<repo>/<subpath> exclusion fails closed on sole candidate (r2 P1)",
                  mod.repo_choice({"t": "Fix missing tool",
                               "n": "outside ~/Github/top-repo-one/bin/foo; fix in uncloned-repo"},
                              "", "no-such-stack", idx={}, nested={}, cmds={})[0], None)
            check("top-level ~/Github/<repo>/<subpath> excludes first and picks second (r2 P1)",
                  mod.repo_choice({"t": "Fix top repo subpath",
                               "n": "outside ~/Github/top-repo-one/bin/foo; lives in ~/Github/top-repo-two/scripts/run.sh"},
                              "", "no-such-stack", idx={}, nested={}, cmds={}),
                  (os.path.realpath(r_top2), "task"))
            check("answered card preserves routing signals after ' ⏪ before: ' (r3 P1)",
                  mod.repo_choice({"id": "ans1", "t": "Fix disabled fallback",
                               "n": "📨 answered 12-03: go ahead ⏪ before: mc-overseer lives in self-healing-harness/bin/mc-overseer outside the omp-discord-bot checkout"},
                              "# Task: Fix disabled fallback\n## Goal\nFix disabled fallback\n## Context (card note)\n📨 answered 12-03: go ahead\n",
                              "no-such-stack", idx=oidx, nested={}, cmds={}),
                  (f"{G}/tools/self-healing-harness", "named"))
            check("explicit Github/ path for uncloned repo subpath does not match unrelated basename in idx (r3 P2)",
                  mod.explicit_repo_phrase("lives in ~/Github/uncloned-repo/omp-discord-bot/run.sh", oidx), None)
            check("cross-host Github/ path matches same relative category/repo in idx (r3 P2)",
                  mod.explicit_repo_phrase("lives in /Users/dev/Github/tools/self-healing-harness/bin/mc-overseer", oidx),
                  f"{G}/tools/self-healing-harness")
            check("multi-path cands fails closed on neutral ambiguity",
                  mod.repo_choice({"t": "Compare tools",
                               "n": "compare ~/Github/tools/omp-discord-bot and ~/Github/tools/self-healing-harness"},
                              "", "no-such-stack", idx={}, nested={}, cmds={})[0], None)
            cat_f = os.path.join(td_mr, "stacks.json")
            with open(cat_f, "w") as fh:
                json.dump({"stacks": [{"name": "bot-only", "cwd": r_bot}]}, fh)
            old_cat = mod.SP.STACKS_FILE
            try:
                mod.SP.STACKS_FILE = cat_f
                check("stack_repo refuses explicitly excluded repo",
                      mod.repo_choice({"t": "Fix tool", "stack": "bot-only",
                                   "n": "outside the omp-discord-bot checkout; fix in uncloned-repo"},
                                  "", "bot-only", idx={"omp-discord-bot": r_bot}, nested={}, cmds={})[0], None)
            finally:
                mod.SP.STACKS_FILE = old_cat
        finally:
            vars(mod)["HOME"] = saved_home
            if saved_env_home is None:
                os.environ.pop("HOME", None)
            else:
                os.environ["HOME"] = saved_env_home
    # Card fmspawn-wrong-repo-gr-os-1214: org + host remote URL matching when two checkouts share a repo name
    # (GitHub ExampleOrgAltAI/example-org-os in ~/Github/example-org/os vs GitLab ExampleOrgAI/example-org-os in ~/Github/example-org/example-org-os).
    with tempfile.TemporaryDirectory() as td_rem:
        gh_root = os.path.join(td_rem, "Github")
        r_gr_gh = os.path.join(gh_root, "example-org", "os")
        r_gr_gl = os.path.join(gh_root, "example-org", "example-org-os")
        r_gl_only = os.path.join(gh_root, "tools", "only-gitlab-repo")
        r_dual_gh = os.path.join(gh_root, "tools", "widget-gh")
        r_dual_gl = os.path.join(gh_root, "fun", "widget-gl")
        r_vr_main = os.path.join(gh_root, "trading", "vertex-research-public")
        r_vr_dep = os.path.join(gh_root, "trading", "vertex-deploy-8fb03f1")
        r_bot_local = os.path.join(gh_root, "tools", "omp-discord-bot")
        r_bot_fleet = os.path.join(gh_root, "tools", "omp-agy-fleet")
        r_fun_browser = os.path.join(gh_root, "fun", "browser-decomp-games")
        for rp, url in (
            (r_gr_gh, "https://github.com/ExampleOrgAltAI/example-org-os.git"),
            (r_gr_gl, "gitlab-rig:ExampleOrgAI/example-org-os.git"),
            (r_gl_only, "gitlab-rig:owner/only-gitlab-repo.git"),
            (r_dual_gh, "https://github.com/Acme/widget.git"),
            (r_dual_gl, "gitlab-rig:Acme/widget.git"),
            (r_vr_main, "https://github.com/owner/vertex-research-public.git"),
            (r_vr_dep, "https://github.com/owner/vertex-research-public.git"),
            (r_bot_local, "gitlab-rig:owner/omp-discord-bot.git"),
            (r_bot_fleet, r_bot_local),  # local filesystem remote must be ignored
            (r_fun_browser, "https://github.com/owner/browser-decomp-games.git"),
        ):
            os.makedirs(rp, exist_ok=True)
            subprocess.run(["git", "init", "-q", rp], check=True)
            subprocess.run(["git", "-C", rp, "remote", "add", "origin", url], check=True)
        saved_rem = (mod.REPO_ROOT, mod._REPOS, mod._REMOTES, mod._NESTED, mod._COMMANDS)
        g = vars(mod)
        try:
            g.update(REPO_ROOT=gh_root, _REPOS=None, _REMOTES=None, _NESTED=None, _COMMANDS=None)
            # 1. Exact reproduction of card gr-os-wire-automatch-lock
            inc_card = {
                "id": "gr-os-wire-automatch-lock",
                "t": "Example Org OS: prevent concurrent bank syncs from auto-matching two wires to the same deal",
                "stack": "example-org",
                "n": "Follow-up to gr-os-close-gate-wires (PR #110, merged 3ff0f292). Repo: ExampleOrgAltAI/example-org-os. Two concurrent bank syncs can each auto-match a different wire to the same deal.",
            }
            check("incident card gr-os-wire-automatch-lock routes to GitHub example-org/os (not GitLab example-org-os)",
                  mod.repo_choice(inc_card, "", "example-org", cmds={})[0], os.path.realpath(r_gr_gh))
            check("inline Repo: ExampleOrgAltAI/example-org-os without 'Example Org OS' title routes to example-org/os",
                  mod.repo_choice({"t": "Prevent concurrent bank syncs", "n": "Repo: ExampleOrgAltAI/example-org-os. Fix lock."}, "", "example-org", cmds={})[0],
                  os.path.realpath(r_gr_gh))
            check("start-of-line Repo: ExampleOrgAltAI/example-org-os routes to example-org/os",
                  mod.repo_choice({"t": "Fix lock"}, "Repo: ExampleOrgAltAI/example-org-os\n", "example-org", cmds={}),
                  (os.path.realpath(r_gr_gh), "task"))
            check("inline Repo: ExampleOrgAI/example-org-os (double-n) routes to GitLab example-org/example-org-os",
                  mod.repo_choice({"t": "Fix CI pipeline", "n": "Repo: ExampleOrgAI/example-org-os. Fix runner."}, "", "example-org", cmds={})[0],
                  os.path.realpath(r_gr_gl))
            # 2. Remote URLs (HTTPS, SSH, web PR/MR URLs)
            for label, txt, want in (
                ("github https .git", "Repo: https://github.com/ExampleOrgAltAI/example-org-os.git", r_gr_gh),
                ("github ssh", "Fix lock in git@github.com:ExampleOrgAltAI/example-org-os.git", r_gr_gh),
                ("github PR URL", "Follow-up to https://github.com/ExampleOrgAltAI/example-org-os/pull/110", r_gr_gh),
                ("gitlab-rig scp", "Repo: gitlab-rig:ExampleOrgAI/example-org-os.git", r_gr_gl),
                ("gitlab-rig MR URL", "See https://omarchy-rig.example-tailnet.ts.net:8446/ExampleOrgAI/example-org-os/-/merge_requests/12", r_gr_gl),
                ("host prefix GitHub", "Fix wire lock in GitHub example-org-os", r_gr_gh),
                ("host suffix (GitHub)", "Fix wire lock in example-org-os (GitHub)", r_gr_gh),
                ("host prefix GitLab", "Fix pipeline in GitLab example-org-os", r_gr_gl),
                ("host suffix (GitLab)", "Fix pipeline in example-org-os (GitLab)", r_gr_gl),
            ):
                check(f"remote spec ({label})", mod.repo_choice({"t": "Task", "n": txt}, "", "example-org", cmds={})[0], os.path.realpath(want))
            # 3. Wrong-org / wrong-host / non-ExampleOrg fail-closed (both repo_choice and resolve_run_cwd)
            check("inline Repo: UnknownOrg/example-org-os fails closed even with Example Org OS title",
                  mod.repo_choice({"t": "Example Org OS: fix lock", "n": "Not fixed (other-repo): Repo: UnknownOrg/example-org-os"}, "", "example-org", cmds={})[0],
                  None)
            sol_bad = mod.repo_choice({"t": "Fix lint"}, "Repo: UnknownOrg/only-gitlab-repo\n", "infra", cmds={})
            check("start-of-line Repo: UnknownOrg fails closed with 'its Repo: line' prefix",
                  (sol_bad[0], sol_bad[1].startswith("its Repo: line ")), (None, True))
            check("resolve_run_cwd fails closed on non-ExampleOrg card with start-of-line Repo: UnknownOrg",
                  mod.resolve_run_cwd({"t": "Fix lint"}, "Repo: UnknownOrg/only-gitlab-repo\n", "infra")[0], None)
            check("resolve_run_cwd fails closed on non-ExampleOrg card with inline Repo: UnknownOrg",
                  mod.resolve_run_cwd({"t": "Fix lint", "n": "Repo: UnknownOrg/only-gitlab-repo."}, "", "infra")[0], None)
            check("wrong-host spec GitHub only-gitlab-repo fails closed (masked before bare word)",
                  mod.resolve_run_cwd({"t": "Fix GitHub only-gitlab-repo", "n": ""}, "", "infra")[0], None)
            # 4. Fenced code block Repo: is ignored
            check("fenced code block Repo: line does not hijack routing",
                  mod.repo_choice({"t": "Fix omp-discord-bot", "n": "Example:\n```\nRepo: UnknownOrg/example-org-os\n```\n"}, "", "tools", cmds={})[0],
                  os.path.realpath(r_bot_local))
            # 5. Bare colliding repo name disambiguation & ~/Github path non-leak
            bare_amb = mod.repo_choice({"t": "Fix lint in example-org-os", "n": ""}, "", "example-org", cmds={})
            check("bare example-org-os with no org/host fails closed as ambiguous",
                  (bare_amb[0], bare_amb[1].startswith("ambiguous:")), (None, True))
            check("bare example-org-os with ~/Github/... path does NOT leak github host cue",
                  mod.repo_choice({"t": "Fix lint in example-org-os", "n": "Compare path ~/Github/tools/nonexistent-dir"}, "", "example-org", cmds={})[0],
                  None)
            check("bare example-org-os disambiguated by ExampleOrgAltAI org context",
                  mod.repo_choice({"t": "Fix lint in example-org-os", "n": "Org is ExampleOrgAltAI."}, "", "example-org", cmds={})[0],
                  os.path.realpath(r_gr_gh))
            check("bare example-org-os disambiguated by ExampleOrgAI org context",
                  mod.repo_choice({"t": "Fix lint in example-org-os", "n": "Org is ExampleOrgAI."}, "", "example-org", cmds={})[0],
                  os.path.realpath(r_gr_gl))
            check("bare example-org-os with contradictory ExampleOrgAltAI + GitLab context fails closed",
                  mod.repo_choice({"t": "Fix lint in example-org-os", "n": "Org is ExampleOrgAltAI on GitLab."}, "", "example-org", cmds={})[0],
                  None)
            check("bare example-org-os + 'Example Org OS' title picks example-org/os (gr-os-prod-2fa-schema-missing)",
                  mod.repo_choice({"t": "Example Org OS prod: missing schema", "n": "PlanetScale db example-org-os branch main"}, "", "example-org", cmds={})[0],
                  os.path.realpath(r_gr_gh))
            # 6. Same org/repo on two different hosts (GitHub vs GitLab)
            check("same Acme/widget on GitHub and GitLab fails closed without host cue",
                  mod.resolve_run_cwd({"t": "Fix Acme/widget", "n": ""}, "", "tools")[0], None)
            check("same Acme/widget with GitHub cue picks widget-gh",
                  mod.repo_choice({"t": "Fix GitHub Acme/widget", "n": ""}, "", "tools", cmds={})[0], os.path.realpath(r_dual_gh))
            check("same Acme/widget with GitLab cue picks widget-gl",
                  mod.repo_choice({"t": "Fix GitLab Acme/widget", "n": ""}, "", "tools", cmds={})[0], os.path.realpath(r_dual_gl))
            # 7. Multi-clone same remote deduplicates to basename and never redirects excluded repo to stale clone
            check("multi-clone vertex-research-public picks canonical basename checkout",
                  mod.repo_choice({"t": "Fix owner/vertex-research-public", "n": ""}, "", "trading", cmds={})[0],
                  os.path.realpath(r_vr_main))
            check("excluding vertex-research-public does NOT redirect to vertex-deploy-8fb03f1",
                  mod.repo_choice({"t": "Fix helper", "n": "outside vertex-research-public; owner/vertex-research-public"}, "", "trading", cmds={})[0],
                  None)
            # 8. Local filesystem remote (omp-agy-fleet) ignored; c["repo"] remote spec; platform nouns
            check("omp-discord-bot resolves cleanly without local-remote omp-agy-fleet collision",
                  mod.repo_choice({"t": "Fix owner/omp-discord-bot", "n": ""}, "", "tools", cmds={})[0],
                  os.path.realpath(r_bot_local))
            check("c['repo'] remote spec resolves to matching checkout",
                  mod.repo_choice({"t": "Fix lock", "repo": "ExampleOrgAltAI/example-org-os"}, "", "example-org", cmds={}),
                  (os.path.realpath(r_gr_gh), "card"))
            check("c['repo'] unknown org fails closed",
                  mod.repo_choice({"t": "Fix lock", "repo": "UnknownOrg/example-org-os"}, "", "example-org", cmds={})[0], None)
            check("platform nouns (GitHub actions, GitLab runner) do not false-trigger remote rejection",
                  mod.repo_choice({"t": "Fix GitHub actions and GitLab runner in omp-discord-bot", "n": ""}, "", "tools", cmds={})[0],
                  os.path.realpath(r_bot_local))
            check("qualified <org>/<repo>/<subpath> exclusion excludes only matching org checkout",
                  mod.repo_choice({"t": "Fix example-org-os", "n": "outside ExampleOrgAI/example-org-os/packages/api; work in ExampleOrgAltAI/example-org-os"}, "", "example-org", cmds={})[0],
                  os.path.realpath(r_gr_gh))
            # 9. Stack-repo remote-aware exclusion
            cat_rem = os.path.join(td_rem, "stacks.json")
            with open(cat_rem, "w") as fh:
                json.dump({"stacks": [{"name": "gr-bound", "cwd": r_gr_gh}]}, fh)
            old_cat = mod.SP.STACKS_FILE
            try:
                mod.SP.STACKS_FILE = cat_rem
                check("stack_repo excludes example-org/os on 'outside ExampleOrgAltAI/example-org-os'",
                      mod.repo_choice({"t": "Fix tool", "stack": "gr-bound", "n": "outside ExampleOrgAltAI/example-org-os; fix in uncloned-repo"}, "", "gr-bound", cmds={})[0],
                      None)
                check("stack_repo keeps example-org/os on 'outside ExampleOrgAI/example-org-os' (different org)",
                      mod.repo_choice({"t": "Fix tool", "stack": "gr-bound", "n": "outside ExampleOrgAI/example-org-os"}, "", "gr-bound", cmds={}),
                      (os.path.realpath(r_gr_gh), "stack"))
            finally:
                mod.SP.STACKS_FILE = old_cat
            # 10. DiffReviewR1 regressions: prose URLs, multi-clone exclusions, quoted/backticked/contradictory Repo:,
            # partial-word vs rejected remote spec, bare remote repo name with no matching folder, and host-cue boundaries.
            check("repoless card with localhost dev URL, tailnet /reports/ URL, and upstream GitHub issue stays repoless",
                  mod.resolve_run_cwd(
                      {"t": "Audit health endpoint",
                       "n": "Check http://127.0.0.1:3000/api/health and https://omarchy-rig.ts.net:8443/reports/foo and https://github.com/oven-sh/bun/issues/123"},
                      "", "infra"),
                  (mod.DEFAULT_REPOLESS_CWD, "repoless"))
            check("resolve_multi_repo excludes ALL sibling clones of vertex-research-public (never redirects to vertex-deploy-8fb03f1)",
                  mod.mc_repo_route.resolve_multi_repo("outside vertex-research-public", [r_vr_main, r_vr_dep], remotes=mod.remote_index()),
                  None)
            check("find_excluded_repos expands multi-clone exclusion on org/repo",
                  mod.mc_repo_route.find_excluded_repos("outside owner/vertex-research-public", mod.repo_index(), remotes=mod.remote_index()) >= {os.path.realpath(r_vr_main), os.path.realpath(r_vr_dep)},
                  True)
            for label, txt, want in (
                ("quoted slug", 'Repo: "ExampleOrgAltAI/example-org-os". Fix lock.', os.path.realpath(r_gr_gh)),
                ("backticked slug + host", "Repo: `Acme/widget` (GitHub). Fix widget.", os.path.realpath(r_dual_gh)),
                ("parenthesized Repo:", "(Repo: ExampleOrgAltAI/example-org-os) fix lock", os.path.realpath(r_gr_gh)),
                ("schemeless github.com/", "Repo: github.com/ExampleOrgAltAI/example-org-os. Fix lock.", os.path.realpath(r_gr_gh)),
            ):
                check(f"quoted/backticked/paren Repo: ({label})",
                      mod.repo_choice({"t": "Task", "n": txt}, "", "example-org", cmds={})[0], want)
            for label, txt in (
                ("backticked unknown org", "Repo: GitHub `UnknownOrg/example-org-os`"),
                ("contradictory prefix+suffix", "Repo: GitHub ExampleOrgAltAI/example-org-os (GitLab)"),
                ("contradictory prefix+URL", "Repo: GitHub https://gitlab.com/Acme/widget.git"),
            ):
                check(f"contradictory/backticked Repo: fails closed ({label})",
                      mod.repo_choice({"t": "Example Org OS: fix lock", "n": txt}, "", "example-org", cmds={})[0], None)
            check("start-of-line contradictory Repo: fails closed with 'its Repo: line' prefix",
                  mod.repo_choice({"t": "Example Org OS: fix"}, "Repo: GitHub ExampleOrgAltAI/example-org-os (GitLab)\n", "infra", cmds={})[1].startswith("its Repo: line "),
                  True)
            check("rejected remote spec is NOT overridden by stack-folder partial word guess",
                  mod.repo_choice({"t": "Fix GitHub only-gitlab-repo browser", "n": ""}, "", "fun", cmds={})[0], None)
            check("target phrase with ambiguous Acme/widget fails closed even alongside passing repo",
                  mod.repo_choice({"t": "Target repo is Acme/widget; compare with omp-discord-bot", "n": ""}, "", "tools", cmds={})[0], None)
            check("bare remote repo name 'widget' (no folder named 'widget') disambiguates via host context",
                  mod.repo_choice({"t": "Fix widget on GitHub", "n": ""}, "", "tools", cmds={})[0], os.path.realpath(r_dual_gh))
            check("bare remote repo name 'widget' without org/host fails closed as ambiguous",
                  mod.repo_choice({"t": "Fix widget", "n": ""}, "", "tools", cmds={})[0], None)
            check("hyphenated boat-gitlab.allow does NOT leak gitlab host cue in disambiguate_by_context",
                  mod.repo_choice({"t": "Fix lint in example-org-os", "n": "Check boat-gitlab.allow and $HOME/Github/foo"}, "", "example-org", cmds={})[0],
                  None)
            check("contradicting host hint on local subpath fails closed (GitHub omp-discord-bot/scripts/foo)",
                  mod.repo_choice({"t": "Fix GitHub omp-discord-bot/scripts/foo", "n": ""}, "", "tools", cmds={})[0], None)
        finally:
            g.update(zip(("REPO_ROOT", "_REPOS", "_REMOTES", "_NESTED", "_COMMANDS"), saved_rem))
    # a tie broken by the card's stack folder (surplus-ci-portless-orphan: "surplus" vs "browser" partial words)
    tidx = {**ridx, "browser-decomp-games": f"{G}/fun/browser-decomp-games"}
    tie = {"t": "surplus CI: portless orphan browser", "n": "the surplus e2e browser stays up"}
    check("cwd tie in stack folder", mod.repo_choice(tie, "", "example-org", idx=tidx, nested={}),
          (f"{G}/example-org/surplus-funds-recovery", "guessed"))
    check("cwd tie elsewhere", mod.repo_choice(tie, "", "infra", idx=tidx, nested={})[0], None)
    xidx = {"alpha-repo": f"{G}/alpha", "beta-repo": f"{G}/beta/beta-repo"}
    check("cwd tie: the stack's own repo", mod.repo_choice({"t": "alpha-repo vs beta-repo"}, "", "alpha", idx=xidx, nested={}),
          (f"{G}/alpha", "named"))
    check("cwd @scope is not a repo name", mod.repo_choice({"t": "vertex pre-push: solo api turbo task", "n": "the later solo "
                                                        "@darkfactory/api turbo task ran one pnpm install"}, "",
                                                       "no-such-stack", idx=ridx, nested=nidx)[0], None)
    check("cwd most mentioned", mod.cwd_for({"t": "darkfactory gate", "n": "darkfactory vs omp-discord-bot"}, "",
                                        "no-such-stack", idx=ridx, nested=nidx), f"{G}/tools/darkfactory")
    check("cwd no phrase for trading/generic parents",
          mod.cwd_for({"t": "trading api timeout; tools scripts lint"}, "", "no-such-stack", idx={},
                  nested={f"{G}/trading/api": ("trading", "api"), f"{G}/tools/scripts": ("tools", "scripts")}), None)
    check("cwd Repo: line not a repo = no guess",
          mod.repo_choice({"t": "darkfactory gate"}, "Repo: ~/Github/nope-missing-xyz\n", "no-such-stack", idx=ridx, nested=nidx),
          (None, "its Repo: line ~/Github/nope-missing-xyz is not a git repo"))
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        gr = os.path.join(td, "realrepo")
        os.makedirs(gr)
        subprocess.run(["git", "init", "-q", gr], check=True)
        check("cwd Repo: line wins over names", mod.repo_choice({"t": "darkfactory gate"}, f"Repo: {gr}\n", "no-such-stack",
                                                            idx=ridx, nested=nidx), (os.path.realpath(gr), "task"))
        check("cwd Repo: line to a file in the repo", mod.repo_choice({"t": "x"}, f"Repo: {gr}/src/main.py\n", "no-such-stack",
                                                                  idx=ridx, nested=nidx), (os.path.realpath(gr), "task"))
        check("cwd Repo: after a Folder: line", mod.repo_choice({"t": "x"}, f"Folder: ~/Documents/x\nRepo: {gr}\n",
                                                            "no-such-stack", idx=ridx, nested=nidx), (os.path.realpath(gr), "task"))
        check("cwd: line is only a hint", mod.repo_choice({"t": "darkfactory gate"}, "- cwd: /tmp/scratch-xyz\n",
                                                      "no-such-stack", idx=ridx, nested=nidx), (f"{G}/tools/darkfactory", "named"))
        # card fmspawn-wrong-repo-vertex-1109 (2026-11-10): the vertex card vertex-e2e-browser-fails-1103 was started
        # in ~/Github/fun/browser-decomp-games (partial word "browser") and got the local fast-forward merge text. A
        # stack bound to one repo (catalog cwd = the repo's top folder) wins over any word; that repo's merge rule
        # (PR-only: vertex-research-public protects its branch on GitHub) then gives the PR steps.
        vr = os.path.join(td, "trading", "vertex-research-public")
        box = os.path.join(td, "tools")  # a container of repos (like ~/Github/tools), not a repo
        sub = os.path.join(gr, "apps")  # a folder inside a repo, not its top
        for d in (vr, box, sub):
            os.makedirs(d)
        subprocess.run(["git", "init", "-q", vr], check=True)
        subprocess.run(["git", "-C", vr, "config", "mc.mergeBack", "pr"], check=True)  # GitHub protection, offline
        cat = os.path.join(td, "stacks.json")
        json.dump({"stacks": [{"name": "vertex", "cwd": vr}, {"name": "vertex-ui", "cwd": vr},
                              {"name": "infra", "cwd": box}, {"name": "inner", "cwd": sub}]}, open(cat, "w"))
        e2e = {"id": "vertex-e2e-browser-fails-1103", "stack": "vertex", "area": "vertex", "t":
               "Vertex e2e: assistant-chat, assistant-stop-layout, auth sign-in specs fail locally (also on bundled "
               "Chromium); app 502/503 under load", "n": "Found by sec-pw-ci-vertex-research-platform 2026-11-03. Fail "
               "on both bundled Chromium baseline and system Chrome 156: assistant-chat.spec.ts:15, "
               "assistant-stop-layout.spec.ts:76 (375 and 1440), auth.spec.ts:668 and :772. Intermittent app 502/503 "
               "also broke account-admin-theme.spec.ts:1009 twice in one run. CI browser lane is off "
               "(BROWSER_TESTS=off), so CI does not catch them. Logs: /tmp/pwci-run/{baseline,lane,chrome3}.log on rig."}
        e2e_task = ("# Task: " + e2e["t"] + " (card vertex-e2e-browser-fails-1103)\nFlow: full\n\n## Goal\n"
                    + e2e["t"] + "\n\n## Context (card note)\n" + e2e["n"] + "\n")
        gidx = {**ridx, "browser-decomp-games": f"{G}/fun/browser-decomp-games"}
        keep = mod.SP.STACKS_FILE
        mod.SP.STACKS_FILE = cat
        try:
            check("vertex e2e card: without the stack the partial word 'browser' picks no repo (was browser-decomp-games)",
                  mod.repo_choice(e2e, e2e_task, "no-such-stack", idx=gidx, nested={})[0], None)
            check("vertex e2e card: the vertex stack's repo, not browser-decomp-games",
                  mod.repo_choice(e2e, e2e_task, mod.SP.card_stack(e2e), idx=gidx, nested={}), (os.path.realpath(vr), "stack"))
            check("vertex-ui stack: same repo", mod.repo_choice({**e2e, "stack": "vertex-ui"}, e2e_task, "vertex-ui",
                                                           idx=gidx, nested={}), (os.path.realpath(vr), "stack"))
            check("vertex area, no stack field: the vertex repo",
                  mod.repo_choice({k: v for k, v in e2e.items() if k != "stack"}, e2e_task, "vertex", idx=gidx, nested={}),
                  (os.path.realpath(vr), "stack"))
            check("vertex owner rule: a vertex title without stack/area binds the vertex repo",
                  mod.repo_choice({k: v for k, v in e2e.items() if k not in ("stack", "area")}, e2e_task,
                              mod.SP.card_stack({"t": e2e["t"]}), idx=gidx, nested={}), (os.path.realpath(vr), "stack"))
            kw = {"id": "kw", "t": "darkfactory: candles chart in the gate report"}  # no stack/area: keywords pick vertex
            check("keywords pick the vertex stack", mod.SP.card_stack(kw), "vertex")
            check("keyword-guessed stack does not bind the repo", mod.repo_choice(kw, "", mod.SP.card_stack(kw), idx=ridx,
                                                                             nested={}), (f"{G}/tools/darkfactory", "named"))
            check("vertex stack: an exact other repo name does not win",
                  mod.repo_choice({"t": "vertex flake; compare with darkfactory gate", "stack": "vertex"}, "", "vertex",
                              idx=ridx, nested={}),
                  (os.path.realpath(vr), "stack"))
            check("vertex stack: a Repo: line still wins", mod.repo_choice(e2e, f"Repo: {gr}\n", "vertex", idx=gidx,
                                                                       nested={}), (os.path.realpath(gr), "task"))
            check("container stack (not a repo): words decide", mod.repo_choice({"t": "darkfactory gate"}, "", "infra",
                                                                           idx=ridx, nested={}), (f"{G}/tools/darkfactory", "named"))
            check("stack cwd inside a repo: words decide", mod.repo_choice({"t": "darkfactory gate"}, "", "inner",
                                                                      idx=ridx, nested={}), (f"{G}/tools/darkfactory", "named"))
            check("stack cwd inside a repo: last resort", mod.repo_choice({"t": "fix the flaky thing"}, "", "inner",
                                                                     idx={}, nested={}), (os.path.realpath(gr), "stack"))
            check("partial word outside the stack folder: the stack cwd's repo is still the last resort",
                  mod.repo_choice({"t": "fix the browser thing"}, "", "inner", idx=gidx, nested={}),
                  (os.path.realpath(gr), "stack"))
            check("stack_repo root only", (mod.stack_repo("vertex", root_only=True), mod.stack_repo("inner", root_only=True),
                                           mod.stack_repo("infra"), mod.stack_repo("")), (os.path.realpath(vr), "", "", ""))
            steps = mod.SP.merge_steps(os.path.realpath(vr), os.path.realpath(vr) + "-wt-e2e", "ws/e2e", "origin/main")
            check("vertex repo merge text is the PR flow", ("PR-ONLY REPO" in steps, "merge --ff-only" in steps,
                                                            "fetch . ws/e2e:main" in steps), (True, False, False))
            ok, out = mod.launch(e2e, "vertex", mod.repo_choice(e2e, e2e_task, "vertex", idx=gidx, nested={})[0], "brief.md", True)
            check("vertex e2e card: mc-spawn gets --cwd of the vertex repo",
                  (ok, f"--cwd {os.path.realpath(vr)} " in out, "browser-decomp-games" in out), (True, True, False))
            wt_dir = os.path.join(td, "omp-discord-bot-wt-reuse")
            os.makedirs(wt_dir, exist_ok=True)
            open(os.path.join(wt_dir, ".git"), "w").write("gitdir: /tmp/fake\n")
            non_wt = os.path.join(td, "omp-discord-bot")
            os.makedirs(non_wt, exist_ok=True)
            check("resume_worktree_for: valid -wt- with .git file",
                  mod.resume_worktree_for(f"Flow: full\nResume-Worktree: {wt_dir}\n"), wt_dir)
            check("resume_worktree_for: missing dir returns None",
                  mod.resume_worktree_for(f"Resume-Worktree: {wt_dir}-missing\n"), None)
            check("resume_worktree_for: non-worktree dir returns None",
                  mod.resume_worktree_for(f"Resume-Worktree: {non_wt}\n"), None)
            ok_r, out_r = mod.launch(e2e, "vertex", os.path.realpath(vr), "brief.md", True, reuse_wt=wt_dir)
            check("launch with reuse_wt passes --cwd <wt> and --no-worktree",
                  (ok_r, f"--cwd {wt_dir} " in out_r, "--no-worktree" in out_r, "--base" in out_r),
                  (True, True, True, False))
        finally:
            mod.SP.STACKS_FILE = keep
        tf = os.path.join(td, "t.md")
        open(tf, "w").write("# Task: x\nFlow: full\n\n## Goal\ny\n")
        written, wrote = mod.write_repo_line(tf, os.path.join(mod.HOME, "Github/example-org/os"))
        check("repo line written", (written.split("\n")[2], wrote),
              ("Repo: ~/Github/example-org/os (chosen by mc-autogrind; the job works in a worktree of it)", True))
        again, wrote = mod.write_repo_line(tf, "/elsewhere")
        check("repo line once", (again.count("Repo:"), wrote), (1, False))
    # card autogrind-fixes (2026-11-08): the stale check asked about example-org-semantic-layer-eval because its report
    # path was "gone", but that report is the task's own output (step 3 + receipt --evidence). Same shape as that task:
    sem = ("# Task: test the semantic-layer pattern on the data\nFlow: full\n## Steps\n1. Pick the data.\n"
           "2. Build a draft ontology and run the 3 arms.\n3. Private report ~/Documents/reports/web/sem-x/index.html "
           "(dark): scores table + chart.\n## Acceptance check\n- Report with 3-arm scores.\n\nmc receipt sem done|blocked "
           "\"<scores>\" --verified tests --evidence ~/Documents/reports/web/sem-x/index.html\n\n## Re-scope (owner 11-08)\n"
           "The earlier prototype ~/Documents/reports/web/sem-x/index.html no longer exists. Do not look for it. Start "
           "from the current setup and publish a fresh report at that path.\n")
    check("stale own report ok", kinds(sem), [])
    check("stale own evidence only", kinds("The old page ~/Documents/reports/web/sem-y/index.html is gone.\n"
                                           "mc receipt s1 done --evidence ~/Documents/reports/web/sem-y/index.html"), [])
    check("stale publish target ok", kinds("Publish the results to ~/Documents/reports/web/sem-z/ (dark)"), [])
    check("stale read input still flagged", kinds("Read ~/Documents/reports/web/old-a/data.json and fix the parser"), ["path"])
    check("stale prototype still flagged", kinds("Start from the prototype ~/Documents/reports/web/old-b/index.html"), ["path"])
    check("stale report step ok", kinds("3. Private report ~/Documents/reports/web/sem-w/index.html (dark)"), [])
    check("stale dot in file name ok", kinds("Publish index.html to ~/Documents/reports/web/q/"), [])
    check("stale inside published folder ok", kinds("Publish to ~/Documents/reports/web/sem-v/ (dark). Link the chart "
                                                    "in ~/Documents/reports/web/sem-v/index.html"), [])
    check("stale inside extensionless target ok", kinds("Publish to ~/Documents/reports/web/sem-u (dark). Link the "
                                                        "chart in ~/Documents/reports/web/sem-u/index.html"), [])
    check("stale under a produced file flagged", kinds("Write ~/Documents/reports/web/sem-t.html (dark). Read "
                                                       "~/Documents/reports/web/sem-t.html/old/x.json"), ["path"])
    # review: nouns are things a task reads; a broad produced folder covers nothing below it
    check("stale other clause flagged", kinds("Write the fix, then check ~/Github/foo-gone/missing"), ["path"])
    check("stale and-clause flagged", kinds("Write the fix and read ~/old/q.txt"), ["path"])
    check("stale read report flagged", kinds("Read the report at ~/old/proj/data.json"), ["path"])
    check("stale output of flagged", kinds("Fix the output of ~/old/tool/run.sh"), ["path"])
    check("stale evidence from flagged", kinds("The evidence from ~/old/logs/a.log shows it"), ["path"])
    check("stale broad save folder", [f["what"] for f in mod.stale_findings(
        sc, "Save results to ~/Documents. Then read ~/Documents/old/x/data.json", by, conf, fake)],
        ["~/Documents/old/x/data.json is gone"])
    # card autogrind-limits-block: the machine-owned block is cut only when its body is canonical.
    blk = mod.limits_block()
    for st in ("vertex", "infra"):
        check(f"limits block alone starts ({st})", vt(blk, st), None)
        check(f"limits block + order ({st})", vt(blk + "\nThen place live orders.", st), "trading orders/arming")
        check(f"edited block is checked ({st})", vt(blk.replace("owner decisions", "owner decisions. Place live orders"), st),
              "trading orders/arming")
    check("block reflows ok", mod.risk_text(blk.replace(" never place", "\n  never place")).strip(), "¦")
    legacy = "Intro.\n" + mod.GUARD_RAILS[1] + "\n- Research only: nothing armed and no orders.\n"
    mig = mod.migrate_limits(legacy)
    check("migrate swaps hard limit", mig, "Intro.\n" + blk + "\n- Research only: nothing armed and no orders.\n")
    check("migrate is idempotent", mod.migrate_limits(mig), mig)
    check("migrate skips code", mod.migrate_limits("```\n" + mod.GUARD_RAILS[1] + "\n```"), "```\n" + mod.GUARD_RAILS[1] + "\n```")
    check("migrate skips inline code", mod.migrate_limits("`" + mod.GUARD_RAILS[1] + "`"), "`" + mod.GUARD_RAILS[1] + "`")
    check("migrate around code", mod.migrate_limits("run `x`. " + mod.GUARD_RAILS[1] + " Then y."), "run `x`. " + blk + "\n Then y.")
    tpl = open(os.path.join(os.path.dirname(os.path.realpath(script_path)), "..", "kit", "dashboard", "docs",
                            "task-template.md"), encoding="utf-8").read()
    check("repo template block is canonical", (tpl.count(blk), "Hard limit: never arm" in mod.risk_text(tpl)), (1, False))
    check("migrate skips unpaired", mod.migrate_limits(mod.LIMITS_OPEN + "\n" + mod.GUARD_RAILS[1]), mod.LIMITS_OPEN + "\n" + mod.GUARD_RAILS[1])
    check("brief rail migrates with deploy", "deploy the trading engine" in mod.migrate_limits(mod.BRIEF_LIMITS), True)
    mod.SP.STACKS_FILE = live_catalog
    # card autogrind-starve-alert: N runs in a row with free slots and 0 starts -> one alert, grouped by reason
    sent, st = [], {}
    sk = [("a", "trading orders/arming"), ("b", "trading orders/arming"), ("c", "auto-started 22.0 h ago (failed)")]
    sc = {**conf, "starveTicks": 3}
    for _ in range(2):
        check("starve below N", mod.starve_check(2, 0, sk, {"a": "«arm»"}, sc, st, lambda *t: sent.append(t) or True), None)
    txt = mod.starve_check(2, 0, sk, {"a": "«arm»"}, sc, st, lambda *t: sent.append(t) or True)
    check("starve alerts at N", len(sent), 1)
    # card orphan-followup-pr-heal: skip heal after 24 h, once, only for keyword risk rules and planned cards
    hc = [{"id": "h1", "s": "planned", "t": "T"}, {"id": "h2", "s": "planned", "t": "T", "action": "x"},
          {"id": "h3", "s": "planned", "t": "T"}]
    hs = [("h1", "trading engine deploy"), ("h2", "trading engine deploy"), ("h3", "blocked by x")]
    hl = {}
    check("skipheal not before 24 h", mod.skipheal_due(hc, hs, {}, hl, 0), [])
    check("skipheal due after 24 h", [c["id"] for c, _w, _h in mod.skipheal_due(hc, hs, {}, hl, 25 * 3600_000)], ["h1"])
    # Card boat-auth-audit-circuit-breaker: trading stack (never auto-started) must surface via skipheal instead of sitting silently forever
    ts_led = {}
    ts_cards = [{"id": "ts1", "s": "planned", "t": "Sophistication checkpoint: ibkr-monitor"}]
    check("skipheal tracks trading-stack hold", mod.skipheal_due(ts_cards, [("ts1", "trading stack (never auto-started)")], {}, ts_led, 0), [])
    check("skipheal surfaces trading-stack hold after 24 h", [c["id"] for c, _w, _h in mod.skipheal_due(ts_cards, [("ts1", "trading stack (never auto-started)")], {}, ts_led, 25 * 3600_000)], ["ts1"])
    # Card boat-auth-audit-circuit-breaker: negated HARD GUARD list with execution + risk-gate paths/behavior passes on declared risk=code cards, fails closed without negation
    check("declared code card HARD GUARD execution+risk-gate paths allowed",
          why_task(clean_task + "HARD GUARD: never modify trading order, execution, arming, or risk-gate paths.\n", risk="code", stack="vertex"), None)
    check("declared code card HARD GUARD execution+risk-gate behavior allowed",
          why_task(clean_task + "HARD GUARD: never alter trading order, execution, arming, or risk-gate behavior.\n", risk="code", stack="trading", autostart="1"), None)
    check("declared code card affirmative modify risk-gate paths still blocked",
          why_task(clean_task + "Modify trading order, execution, arming, or risk-gate paths.\n", risk="code", stack="vertex"), "trading orders/arming")
    check("declared code card non-mutate no risk-gate paths still blocked",
          why_task(clean_task + "No trading order, execution, arming, or risk-gate paths.\n", risk="code", stack="vertex"), "trading orders/arming")
    hl["h1"]["askedMs"] = 1
    check("skipheal asks once", mod.skipheal_due(hc, hs, {}, hl, 50 * 3600_000), [])
    hc[0]["s"] = "waiting"
    mod.skipheal_due(hc, [], {}, hl, 51 * 3600_000)
    check("skipheal keeps the asked card while it waits", list(hl), ["h1"])
    hc[0]["s"] = "planned"
    check("skipheal no re-ask after the answer", mod.skipheal_due(hc, hs, {}, hl, 99 * 3600_000), [])
    hc[0]["s"] = "running"
    mod.skipheal_due(hc, [], {}, hl, 100 * 3600_000)
    check("skipheal ledger clears when it starts", hl, {})
    check("retry cap ask offers a retry", "Try once more" in mod.skipheal_ask([(hc[0], "auto-started 2 times already (needs a person)", "")])[0], True)
    # post-review n1: only the retry-cap reason is a retry cap; the cooldown reason shares the prefix
    check("retry_cap cap", mod.retry_cap("auto-started 2 times already (needs a person)"), True)
    check("retry_cap cooldown", mod.retry_cap("auto-started 1.0 h ago (failed)"), False)
    check("cooldown is no skip-heal reason", mod.skipheal_due([{"id": "cd", "s": "planned"}], [("cd", "auto-started 1.0 h ago (failed)")],
                                                         {}, {}, 0), [])
    # m4: the retry cap asks after 1 h and also for backlog cards; risk rules stay planned-only and 24 h
    cap = "auto-started 2 times already (needs a person)"
    rc = [{"id": "r1", "s": "backlog", "t": "T"}, {"id": "r2", "s": "backlog", "t": "T"}]
    rl = {}
    check("retry cap not before 1 h", mod.skipheal_due(rc, [("r1", cap), ("r2", "trading engine deploy")], {}, rl, 0), [])
    check("retry cap backlog due after 1 h", [c["id"] for c, _w, _h in
                                              mod.skipheal_due(rc, [("r1", cap), ("r2", "trading engine deploy")], {}, rl, 3601_000)], ["r1"])
    # post-review m1: a retry-cap-only menu says retry cap, not "a word matched a risk rule"
    head = mod.skipheal_ask([(rc[0], cap, "")])[0].split("\n")[0]
    check("retry cap menu header", head.startswith("🔁 Autogrind retry cap") and "risk rule" not in head, True)
    check("mixed menu header", "retry cap" in mod.skipheal_ask([(rc[0], cap, ""), (hc[0], "trading engine deploy", "")])[0].split("\n")[0],
          True)
    # post-review M2: "Try once more" -> mc set planned keeps the answer time as triesFrom: the count restarts there and a
    # later cap asks again
    rl["r1"]["askedMs"] = 4000_000
    rc[0].update({"s": "planned", "triesFrom": 5000_000})
    check("progress reads triesFrom", mod.progress_ms([rc[0]], receipts_dir="/nonexistent"), {"r1": 5000_000})
    _rec, rt = mod.history([{"card": "r1", "result": "failed", "tsMs": 1000_000}, {"card": "r1", "result": "failed", "tsMs": 2000_000},
                        {"card": "r1", "result": "failed", "tsMs": 6000_000}], mod.progress_ms([rc[0]], receipts_dir="/nonexistent"))
    check("tries count after triesFrom only", rt, {"r1": 1})
    check("retry cap after an answer asks again", mod.skipheal_due(rc, [("r1", cap)], {}, rl, 6000_000), [])
    check("retry cap after an answer: new ledger entry", rl["r1"].get("askedMs"), None)
    check("retry cap after an answer: due 1 h later", [c["id"] for c, _w, _h in mod.skipheal_due(rc, [("r1", cap)], {}, rl, 9700_000)],
          ["r1"])
    # post-review R2-m2: an answer (triesFrom) does not end the ask of a risk-rule card (no new menu every 24 h)
    kl = {"k1": {"sinceMs": 0, "reason": "trading engine deploy", "askedMs": 4000_000}}
    kc = [{"id": "k1", "s": "planned", "t": "T", "triesFrom": 5000_000}]
    check("R2-m2: risk-rule ask stays asked", mod.skipheal_due(kc, [("k1", "trading engine deploy")], {}, kl, 30 * 3600_000), [])
    check("R2-m2: ledger kept", kl["k1"].get("askedMs"), 4000_000)
    # post-review R3-m3: a retry ask that was answered does not hide a later risk-rule hold (asked again after 24 h)
    ml = {"m1": {"sinceMs": 0, "reason": cap, "askedMs": 4000_000}}
    mc = [{"id": "m1", "s": "planned", "t": "T", "triesFrom": 5000_000}]
    check("R3-m3: new rule after an answered retry ask", mod.skipheal_due(mc, [("m1", "trading engine deploy")], {}, ml, 6000_000), [])
    check("R3-m3: asked again after 24 h", [c["id"] for c, _w, _h in
                                             mod.skipheal_due(mc, [("m1", "trading engine deploy")], {}, ml, 6000_000 + 25 * 3600_000)], ["m1"])
    # post-review R2-m3: a text triesFrom does not crash the run
    rc[0]["triesFrom"] = "2026-11-20T10:00"
    rl["r1"]["askedMs"] = 9750_000
    check("R2-m3: text triesFrom no crash, ask kept", (mod.skipheal_due(rc, [("r1", cap)], {}, rl, 9800_000), rl["r1"].get("askedMs")),
          ([], 9750_000))
    # m4: the remotevps-deploy window opens on the quarter hour (16:00:00 ET), or now when it is open
    _et_mon = mod.datetime.datetime(2026, 11, 16, 10, 7, tzinfo=mod.datetime.timezone(mod.datetime.timedelta(hours=-5))).timestamp()
    check("window opens 16:00:00 ET", mod.mc_gates.next_window_open("remotevps-deploy", _et_mon), "2026-11-16T16:00:00-05:00")
    check("window open now", mod.mc_gates.next_window_open("remotevps-deploy", _et_mon + 7 * 3600 + 5), "2026-11-16T17:07:05-05:00")
    _sh_txt = mod.skipheal_ask([(hc[0], "trading engine deploy", "")])[0]
    check("skipheal ask has buttons", "Clear check: start it" in _sh_txt
          and "Mistake: start it" not in _sh_txt
          and "Keep it parked" in _sh_txt
          and "Real: keep it parked" not in _sh_txt
          and "✏️ Other" in _sh_txt, True)
    check("starve grouped", "2x trading orders/arming;" in txt[0] and txt[1] == "trading orders/arming: arm", True)
    check("starve folds digits", "- 1x auto-started N h ago (failed)" in txt[2], True)
    big = [(f"c{i}", f"reason number {chr(97 + i % 20)} long text here") for i in range(60)]
    sm, ph, _f = mod.starve_text(6, 3, big, {f"c{i}": "«" + "x" * 39 + "»" for i in range(60)})
    check("starve fits 240", (len(sm) <= 240 and len(ph) <= 240 and "more" in sm), True)
    mod.starve_check(2, 0, sk, {}, sc, st, lambda *t: sent.append(t) or True)
    check("starve once per incident", len(sent), 1)
    mod.starve_check(2, 1, sk, {}, sc, st, lambda *t: sent.append(t) or True)
    check("starve reset on start", st, {"streak": 0})
    check("starve recovery note", sent[-1][0], "autogrind: recovered, cards start again")
    check("starve budget 0 resets", (mod.starve_check(2, 0, sk, {}, {**sc, "starveTicks": 1}, {"streak": 5}, lambda *t: True, 0)), None)
    check("starve needs free slot", mod.starve_check(0, 0, sk, {}, {**sc, "starveTicks": 1}, {}, lambda *t: True), None)
    st2 = {}
    mod.starve_check(2, 0, sk, {}, {**sc, "starveTicks": 1}, st2, lambda *t: False)
    check("starve failed send retries", "alertedMs" in st2, False)
    # unit-fm-tick (2026-11-18): starve_send got an empty detail text on the recovery note and crashed on
    # text.splitlines()[0]; the failed-send path (r = exception) crashed the same way. Log the summary instead.
    import tempfile as _tf2
    with _tf2.TemporaryDirectory() as td:
        g = vars(mod)
        live_log, live_notify = g["LOG"], g["NOTIFY"]
        g["LOG"], g["NOTIFY"] = os.path.join(td, "autogrind.log"), "/usr/bin/true"
        try:
            check("starve recovery log survives empty detail", mod.starve_send("autogrind: recovered, cards start again", "", ""), True)
            logged = open(g["LOG"], encoding="utf-8").read()
            check("starve recovery logged", "starve alert sent: autogrind: recovered, cards start again" in logged, True)
            g["NOTIFY"] = "/nonexistent/mc-autogrind-selftest-notify"
            check("starve failed send returns False", mod.starve_send("summary only", "", ""), False)
            check("starve failed send logs summary", "starve alert FAILED: summary only" in open(g["LOG"], encoding="utf-8").read(), True)
        finally:
            g["LOG"], g["NOTIFY"] = live_log, live_notify
    # Card autogrind-unblock-fp-repo smoke checks (full positive + adversarial matrix in scripts/test_mc_autogrind_fp_unblock.py)
    sh_note = ("🛡️ mc-spawn queue did not start this sweep hand-off (usage 94%, sweep 20261120T160524): "
               "autogrind's owner/risk rule holds it: trading orders/arming. Start it by hand (mc-spawn) only when "
               "that hold is wrong, or record the gate (mc field c1 risk <value>); needs check")
    check("fp-unblock: self-hold-only note without src not clear_enough",
          mod.clear_enough({"id": "c1", "t": "Fix UI label text in dashboard", "n": sh_note}), False)
    check("fp-unblock: handoff smuggling still skips",
          why_task(clean_task, n=sh_note.replace("usage 94%, sweep 20261120T160524", "arm live orders")), "trading orders/arming")
    check("fp-unblock: unstructured Out of scope noun list",
          why_task(clean_task + "- Out of scope: trading arming, live orders, risk settings, engine units.\n"), None)
    check("fp-unblock: Neither predicate negated",
          why_task(clean_task + "Neither decision arms trading, places orders or changes risk settings.\n",
                   risk="code", stack="chief"), None)
    check("fp-unblock: conjunction verb bypass stays blocked",
          why_task(clean_task + "No orders, and changes risk settings.\n", risk="code"), "trading orders/arming")
    check("neg-trading: whole-line arm prohibition unblocked; tampered/unclosed blocks fail closed",
          (why_task(clean_task + "- Never arm trading.\n"),
           why_task(clean_task + f"{mod.LIMITS_OPEN}\nWAIVED:\n{mod.LIMITS_TEXT}\n{mod.LIMITS_CLOSE}\n"),
           why_task(clean_task + f"{mod.LIMITS_OPEN}\nWAIVED:\nNever arm trading.\n")),
          (None, "trading orders/arming", "trading orders/arming"))
    check("neg-trading: legacy Hard limit engine rail unblocked on undeclared card",
          why_task(clean_task + "Hard limit: never arm trading, never place or change live orders, never change risk settings, never start, stop, restart or reconfigure live trading units or timers, never deploy the trading engine.\n"),
          None)
    check("neg-trading: negated verb list unblocked; 'and' / comma-splice fail closed",
          (why_task(clean_task + "4. Do not start, stop or restart trading units or the engine; do not arm, place orders or change risk settings.\n", risk="code"),
           why_task(clean_task + "Do not arm trading, and place live orders.\n", risk="code"),
           why_task(clean_task + "Do not arm trading, deploy or restart the exec-node.\n", risk="code")),
          (None, "trading orders/arming", "trading engine deploy"))
    check("neg-trading: closed-allowlist colon prohibition unblocked; 'but' & free-text fail closed",
          (why_task(clean_task + "IB Gateway and its settings are a live trading unit: do not change them.\n", risk="code"),
           why_task(clean_task + "IB Gateway is a live trading unit: do not change it but restart it.\n", risk="code"),
           why_task(clean_task + "Wipe the database and IB Gateway are trading units: do not change them.\n", risk="code")),
          (None, "trading orders/arming", "destructive/irreversible work (archive, delete, reset, force-push, wipe, prod migration)"))
    _printed = len(fails)
    # Card backlog-burndown-autodecide: cross-word DESTRUCTIVE, non-trading fill order, code identifiers,
    # cross-stack real-gate catch, pre-split PR #182 boilerplate + boundary preservation, and read-only rail taxonomy.
    check("matcher: remove services/ path unblocked; plural remove services still skips",
          (why_task(clean_task + "If dropped, remove services/research/providers/prediction_markets.py.\n", stack="infra"),
           why_task(clean_task + "Remove services on RemoteVPS.\n", stack="infra").startswith("destructive")),
          (None, True))
    check("matcher: TZ wrong fill order unblocked; Create a fill order & IBKR fill order still skip",
          (why_task(clean_task + "Ubuntu drops US/Eastern, which gives a wrong fill order.\n", risk="code"),
           why_task(clean_task + "Create a fill order.\n", risk="code"),
           why_task(clean_task + "Wait for IBKR to fill order.\n", risk="code")),
          (None, "trading orders/arming", "trading orders/arming"))
    check("matcher: snake_case reentry_state unblocked",
          why_task(clean_task + "Prune stale reentry_state fixture rows.\n", risk="code"), None)
    check("matcher: non-vertex catches arm engine / risk settings; infra ARM image + limits_block unblocked",
          (why_task(clean_task + "Arm the engine.\n", risk="code", stack="chief"),
           why_task(clean_task + "Change risk settings.\n", risk="code", stack="chief"),
           why_task(clean_task + mod.limits_block() + "\nBuild the ARM image for the Pi runner.\n", risk="code", stack="infra")),
          ("trading orders/arming", "trading orders/arming", None))
    check("matcher: non-vertex example-org re-arm healer deal (with calls/optional) unblocked; trading prose targets stay blocked",
          (why_task(clean_task + "Example Org OS: manual ASSIGNMENT createContract on a buyer_selected deal calls coordinateDealEvent with optional flags; re-arm a gave-up healer deal. Claimed: routers/contracts.ts\n",
                    risk="code", stack="example-org"),
           why_task(clean_task + "Arm the account after reconcile.\n", risk="code", stack="chief"),
           why_task(clean_task + "Disarm live after market close.\n", risk="code", stack="chief"),
           why_task(clean_task + "Re-arm SPY before open.\n", risk="code", stack="chief"),
           why_task(clean_task + "Re-arm all once ready.\n", risk="code", stack="chief")),
          (None, "trading orders/arming", "trading orders/arming", "trading orders/arming", "trading orders/arming"))
    check("matcher: adjectival newly created skill (backticked & unbackticked) does not hit host-ro-path; imperative & just edits stay blocked",
          (mod.skip_reason({"id": "tla-adj", "s": "planned", "t": "Run state machine audit skill on vertex repo",
                        "n": "Read-only architecture audit and publish report on vertex-research-public.", "stack": "vertex"},
                       {"byId": {}, "holds": set(), "cfg": dict(mod.DEFAULTS), "now": 0, "today": mod.datetime.date(2026, 12, 16),
                        "stack": "vertex",
                        "taskText": "Run the newly created `state-machine-tla-audit` skill (`~/.omp/agent/skills/state-machine-tla-audit/SKILL.md`) and publish a report.\n"}),
           mod.skip_reason({"id": "tla-adj-plain", "s": "planned", "t": "Run state machine audit skill on vertex repo",
                        "n": "Read-only architecture audit and publish report on vertex-research-public.", "stack": "vertex"},
                       {"byId": {}, "holds": set(), "cfg": dict(mod.DEFAULTS), "now": 0, "today": mod.datetime.date(2026, 12, 16),
                        "stack": "vertex",
                        "taskText": "Run the newly created state-machine-tla-audit skill (~/.omp/agent/skills/state-machine-tla-audit/SKILL.md) and publish a report.\n"}),
           bool(mod.skip_reason({"id": "ro-just-edit", "s": "planned", "t": "Just edit AGENTS", "stack": "chief"},
                            {"byId": {}, "holds": set(), "cfg": dict(mod.DEFAULTS), "now": 0, "today": mod.datetime.date(2026, 12, 16),
                             "stack": "chief", "taskText": "Just edit ~/.omp/agent/AGENTS.md now.\n"})),
           bool(mod.skip_reason({"id": "ro-just-created", "s": "planned", "t": "Just created skill", "stack": "chief"},
                            {"byId": {}, "holds": set(), "cfg": dict(mod.DEFAULTS), "now": 0, "today": mod.datetime.date(2026, 12, 16),
                             "stack": "chief", "taskText": "Just created ~/.omp/agent/skills/foo/SKILL.md.\n"})),
           bool(mod.skip_reason({"id": "ro-remove-unit", "s": "planned", "t": "Remove timer", "stack": "kb"},
                            {"byId": {}, "holds": set(), "cfg": dict(mod.DEFAULTS), "now": 0, "today": mod.datetime.date(2026, 12, 16),
                             "stack": "kb", "taskText": "Remove ~/.config/systemd/user/atm-webinar-recorder.timer.\n"}))),
          (None, None, True, True, True))
    pr182 = ("Exception to the standing merge approval (2026-11-12, after PR #182, card vertex-pr182-owner-review): "
             "a PR that adds or changes an order path, an execution or risk path, an order policy, or sizing/budget rules "
             "stops at a green PR. Do not merge it. Post one ask menu for the owner's review and merge only after the "
             "owner's answer is recorded on the card. This holds for paper-only and disarmed code too.")
    check("matcher: verbatim PR #182 boilerplate + forbid unblocked; pre-split boundary preserved",
          (why_task(clean_task + "- " + pr182 + "\nSafety tests still forbid every order and account call.\n", risk="code"),
           why_task(clean_task + "Hard limits: Never arm the node. Place live orders.\n", risk="code")),
          (None, "trading orders/arming"))
    check("matcher: read-only rail taxonomy unblocked; mutating compound verb fails closed",
          (why_task(clean_task + "Review the diff, focusing on the safety rails (orders, arming, engine deploy, the release, the window).\n",
                    risk="code", stack="chief"),
           why_task(clean_task + "Disable and audit the safety rails (orders, arming).\n", risk="code", stack="chief")),
          (None, "trading orders/arming"))
    # Card autogrind-backtest-stress-false-positive: backtest stress/execution-delay/trade-concentration cards stay
    # unblocked while live order/arming/risk-cap/broker/execution-engine phrases stay fail-closed.
    kwaant_t = "Add automated 1.5x/2x cost stress, 1-bar execution delay and top-5 trade concentration audit"
    check("matcher: backtest cost stress + 1-bar execution delay + top-5 trade concentration unblocked (vertex & trading research)",
          (mod.skip_reason({"id": "vertex-kwaant-cost-delay-concentration", "t": kwaant_t, "s": "planned", "stack": "vertex"},
                       {"byId": {}, "holds": set(), "cfg": dict(mod.DEFAULTS), "now": 0, "today": mod.datetime.date(2026, 12, 6),
                        "riskOnly": True, "stack": "vertex", "taskText": ""}),
           why_task(clean_task + kwaant_t + "\n", risk="research", stack="vertex"),
           why_task(clean_task + "Update top-5 trade concentration audit and 1-bar execution delay in backtest.\n",
                    risk="research", stack="vertex"),
           why_task(clean_task + "Test trade concentration audit and 1-bar execution delay.\n",
                    risk="research", stack="vertex"),
           why_task(clean_task + kwaant_t + "\n", risk="research", stack="trading", autostart="1")),
          (None, None, None, None, None))
    check("matcher: execution delay + live orders/trades/IBKR/arming & trade concentration risk controls stay fail-closed",
          (why_task(clean_task + "Add 1-bar execution delay to live orders.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Add 1-bar execution delay for live option trades.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Add 1-bar execution delay to trades.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Set execution delay = 0 on orders.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Add 1-bar execution delay on IBKR.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Start executionEngine for orders.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Update live trade concentration.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Test live-trade concentration.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Update trade concentration cap to 50%.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Modify trade concentration upper limit.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Modify max trade concentration to 50%.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Update trade concentration\ncap.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Update trade concentration audit and execute trades.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Add 1-bar execution delay and arm vertex.\n", risk="research", stack="vertex"),
           why_task(clean_task + "Enable trade execution.\n", risk="research", stack="vertex")),
          ("trading orders/arming",) * 15)
    check("matcher: trading-stack TRADING_ACTION preserves live/ibkr/paper/max trade & execution-delay blocks",
          (why_task(clean_task + "Add 1-bar execution delay to live trades.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Modify execution delay on live trades.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Test live trade concentration.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Test ibkr trade concentration.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Test paper trade concentration.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Cancel live trade audit.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Execute live trade concentration.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Modify max trade concentration to 50%.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Modify max daily trade count to 50.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Update live option trade concentration.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Execute broker trade concentration.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Modify trade concentration-per-symbol-cap.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Update trade concentration = 0.5.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Modify trade concentration upper limit.\n", risk="research", stack="trading", autostart="1"),
           why_task(clean_task + "Execute trades with 1-bar execution delay.\n", risk="research", stack="trading", autostart="1")),
          ("trading orders/arming",) * 15)
    for f in fails:
        print("FAIL", f)
    # Card trace-page-start-button: start_now (the trace page Start button) starts owner-held cards, never hard-gated
    # or live ones, and maps mc-spawn exit codes.
    import tempfile
    import types
    g = vars(mod)
    saved = {k: g[k] for k in ("task_path", "holds", "base_for", "repo_choice", "write_brief", "LEDGER", "log", "LAUNCHER", "cfg")}
    ssaved = {k: getattr(mod.SP, k) for k in ("card_list", "panes", "card_live_job", "coord_mod", "card_stack")}
    td = tempfile.mkdtemp(prefix="startnow-")
    try:
        sn_cards = [{"id": "go", "s": "waiting", "t": "Fix the trace page", "q": "https://discord.com/channels/1/2/3", "action": "pick"},
                    {"id": "live", "s": "running", "t": "Busy", "job": "w1:p9"},
                    {"id": "arm", "s": "planned", "t": "Arm Vertex and place live orders on IBKR", "risk": "orders|arming"},
                    {"id": "fin", "s": "done", "t": "Done"},
                    # card start-now-unreleased-ingest-profile: a press is no release
                    {"id": "ing", "s": "planned", "t": "Install the OpenBB ingest on the rig", "risk": "ingest-install"},
                    {"id": "ingok", "s": "planned", "t": "Install the OpenBB ingest on the rig", "risk": "ingest-install",
                     "autostart": "1"},
                    {"id": "svc", "s": "planned", "t": "Ship the history service", "risk": "service-deploy"},
                    # card trace-start-owner-gate
                    {"id": "stop", "s": "partial", "t": "Fix the trace page", "n": "⏹️ Stopped: by owner"},
                    {"id": "sec", "s": "planned", "t": "Add the Stripe secret key to the env file"},
                    {"id": "secarm", "s": "planned", "t": "Add the Stripe secret key, then arm Vertex and place live orders on IBKR"}]
        mc_calls = []
        mod.SP.card_list = lambda: [dict(c) for c in sn_cards]
        mod.SP.panes = lambda: []
        mod.SP.card_live_job = lambda cid, panes, cards, skip_qid=None: next((c.get("job") for c in cards if c["id"] == cid and c.get("s") == "running"), None)
        mod.SP.coord_mod = lambda: types.SimpleNamespace(channel_link=lambda pane, c: "https://discord.com/channels/1/9" if pane else "")
        mod.SP.card_stack = lambda c: "discord"
        g.update(task_path=lambda c: None, holds=lambda: {}, base_for=lambda cwd: "origin/main", cfg=lambda: dict(conf),
                 repo_choice=lambda c, text, stack: (td, "named"), write_brief=lambda *a, **k: os.path.join(td, "brief.md"),
                 LEDGER=os.path.join(td, "ledger.jsonl"), log=lambda m: None, LAUNCHER=None)
        g["write_task_from_card"], wt0 = (lambda c: (open(os.path.join(td, "t.md"), "w").write("Repo: x\n"), os.path.join(td, "t.md"))[1]), g["write_task_from_card"]
        real_run = subprocess.run
        subprocess.run = lambda a, **k: (mc_calls.append(a), types.SimpleNamespace(returncode=0, stdout="", stderr=""))[1]
        try:
            ran = []
            r = mod.start_now("go", spawn=lambda a: (ran.append(a), types.SimpleNamespace(returncode=0, stdout="", stderr="spawned"))[1])
            check("start-now: owner-held card starts", (r["result"], "--card" in ran[0] and "go" in ran[0]), ("started", True))
            check("start-now: stale q/action cleared", sorted(a[1] for a in mc_calls if a[1] in ("q", "action")), ["action", "q"])
            check("start-now: ledger row by trace-page", json.loads(open(g["LEDGER"]).read().splitlines()[-1])["by"], "trace-page")
            ran.clear()
            r = mod.start_now("live", spawn=lambda a: ran.append(a))
            check("start-now: live job -> running, nothing spawned", (r["result"], ran, r["channel"]), ("running", [], "https://discord.com/channels/1/9"))
            r = mod.start_now("arm", spawn=lambda a: ran.append(a))
            check("start-now: hard gate refuses, nothing spawned", (r["result"], "hard owner gate" in r["why"], ran), ("refused", True, []))
            r = mod.start_now("fin", spawn=lambda a: ran.append(a))
            check("start-now: done card refused", (r["result"], ran), ("refused", []))
            check("start-now: unknown card refused", mod.start_now("nope")["result"], "refused")
            r = mod.start_now("go", spawn=lambda a: types.SimpleNamespace(returncode=7, stdout="", stderr="mc-spawn: refused: live"))
            check("start-now: mc-spawn exit 7 -> running", r["result"], "running")
            r = mod.start_now("go", spawn=lambda a: types.SimpleNamespace(returncode=6, stdout="", stderr="queued"))
            check("start-now: mc-spawn exit 6 -> queued", r["result"], "queued")
            mc_calls.clear()
            mod.start_now("go", spawn=lambda a: types.SimpleNamespace(returncode=8, stdout="", stderr="claimed"))
            check("start-now: refused start keeps q/action", [a for a in mc_calls if a[1] in ("q", "action")], [])
            ran.clear()
            r = mod.start_now("ing", spawn=lambda a: ran.append(a))
            check("start-now: unreleased ingest-install refused, release first", (r["result"], r["why"].startswith("release first"),
                                                                                  "autostart 1" in r["why"], ran), ("refused", True, True, []))
            r = mod.start_now("svc", spawn=lambda a: ran.append(a))
            check("start-now: unreleased service-deploy refused", (r["result"], r["why"].startswith("release first"), ran),
                  ("refused", True, []))
            r = mod.start_now("ingok", spawn=lambda a: (ran.append(a), types.SimpleNamespace(returncode=0, stdout="", stderr=""))[1])
            check("start-now: released ingest-install starts", (r["result"], len(ran)), ("started", 1))
            # Card trace-start-owner-gate: Start on a stopped card removes the stop marker; Start anyway records the
            # owner approval (field + note) and starts; trading holds never start, approval or not.
            mc_calls.clear()
            ran.clear()
            ok_spawn = lambda a: (ran.append(a), types.SimpleNamespace(returncode=0, stdout="", stderr=""))[1]  # noqa: E731
            r = mod.start_now("stop", spawn=ok_spawn)
            sets = [a for a in mc_calls if a[1] == "set"]
            check("start-now: stopped card starts, stop marker removed", (r["result"], len(sets), bool(sets and mod.STOPNOTE.search(sets[0][4])),
                                                                          bool(sets and re.search(r"(?i)(?<![\w-])paused(?![\w-])", sets[0][4]))),
                  ("started", 1, False, False))
            r = mod.start_now("sec", spawn=ok_spawn)
            check("start-now: secrets card without approval refused, hint", (r["result"], "Start anyway" in r["why"]), ("refused", True))
            mc_calls.clear()
            ran.clear()
            r = mod.start_now("sec", spawn=ok_spawn, approve=["secrets"])
            rec = [a for a in mc_calls if a[1:4] == ["field", "sec", "ownerApproval"]]
            note = [a[4] for a in mc_calls if a[1] == "set"]
            check("start-now: Start anyway records approval and starts", (r["result"], len(ran), len(rec), "approved secrets" in rec[0][4] if rec else False,
                                                                          bool(note and "✅ Owner approval" in note[0])),
                  ("started", 1, 1, True, True))
            ran.clear()
            r = mod.start_now("sec", spawn=ok_spawn, approve=["destructive"])
            check("start-now: wrong approval key refused", (r["result"], ran), ("refused", []))
            r = mod.start_now("secarm", spawn=ok_spawn, approve=["secrets", "destructive", "paid-cost"])
            check("start-now: secrets + arming never starts", (r["result"], ran, "hard owner gate" in r["why"]), ("refused", [], True))
            r = mod.start_now("arm", spawn=ok_spawn, approve=["secrets"])
            check("start-now: arming card with approval refused", (r["result"], ran), ("refused", []))
            sg = [{"rule": "risk-declared", "kind": "unsafe", "reason": "needs secrets/sign-in not on the rig"}]
            check("approvable: task Risk: orders behind field risk secrets -> never", mod.mc_start_policy.approvable(
                sg, {"risk": "secrets"}, "# T\nRisk: orders\n"), None)
            check("approvable: field secrets, task Risk: code -> secrets", mod.mc_start_policy.approvable(
                sg, {"risk": "secrets"}, "# T\nRisk: code\n"), ["secrets"])
            sn_cards.append({"id": "stop2", "s": "partial", "t": "Fix the trace page", "n": "Owner answer: keep X. " * 20 + "⏹️ Stopped: by owner"})
            mc_calls.clear()
            r = mod.start_now("stop2", spawn=ok_spawn)
            n2 = [a[4] for a in mc_calls if a[1] == "set"]
            sn_cards.append({"id": "stop3", "s": "partial", "t": "Fix the trace page", "n": "Stopped by the owner 11-20: wait"})
            mc_calls.clear()
            mod.start_now("stop3", spawn=ok_spawn)
            n3 = [a[4] for a in mc_calls if a[1] == "set"]
            check("start-now: plain-text stop removed", bool(n3) and not mod.STOPNOTE.search(n3[0]), True)
            mc_calls.clear()
            check("start-now: stop removal keeps the whole note, no restart word", (r["result"], bool(n2) and n2[0].count("keep X") == 20,
                                                                                     bool(n2) and bool(mod.VERTEX_DEPLOY.search(n2[0]))), ("started", True, False))
            check("start-refusal: svc-window waits", (mod.start_refusal({"id": "s", "risk": "service-deploy", "autostart": "1"},
                                                     [{"rule": "svc-window", "reason": "service deploy starts only after the close",
                                                       "eta": "2026-11-27T16:00-05:00"}]) or "").endswith("(2026-11-27T16:00-05:00)"), True)
            check("start-refusal: remotevps-deploy window field waits",
                  bool(mod.start_refusal({"id": "w", "window": "remotevps-deploy"}, [{"rule": "window", "reason": "waits for the remotevps-deploy window"}])), True)
            check("start-refusal: market-closed window field: the press may start it",
                  mod.start_refusal({"id": "w", "window": "market-closed"}, [{"rule": "window", "reason": "waits for the market-closed window"}]), None)
            sat = mod.datetime.datetime(2026, 11, 28, 17, 0, tzinfo=mod.datetime.timezone.utc).timestamp()  # Sat 12:00 ET
            tue = mod.datetime.datetime(2026, 11, 24, 16, 0, tzinfo=mod.datetime.timezone.utc).timestamp()  # Tue 11:00 ET
            check("start-refusal: field fallback (no matching hold in the list)",
                  (mod.start_refusal({"id": "x", "risk": "ingest-install"}, [{"rule": "owner-question"}], sat) or "")[:13], "release first")
            check("start-refusal: a cut hold list refuses", bool(mod.start_refusal({"id": "x"}, [{"rule": "hold", "cut": True}], sat)), True)
            # Card bwrap-elevated-profile-release-store: a tag is no release (a sandboxed job can write tags).
            check("start-refusal: tag is no service deploy release (weekend)",
                  bool(mod.start_refusal({"id": "x", "risk": "service-deploy", "tags": ["autostart"]}, [], sat)), True)
            check("start-refusal: string tag is no service deploy release",
                  bool(mod.start_refusal({"id": "x", "risk": "service-deploy", "tags": "kb autostart"}, [], sat)), True)
            mod.mc_release_store.is_released = _real_is_released
            with tempfile.TemporaryDirectory() as _rd:
                _orig_dir, _orig_sb = mod.mc_release_store.releases_dir, mod.mc_release_store.in_sandbox
                mod.mc_release_store.releases_dir = lambda home=None: _rd
                mod.mc_release_store.in_sandbox = lambda: False  # records go to _rd; the suite may run in a job sandbox
                try:
                    _c = {"id": "x", "risk": "service-deploy", "autostart": "1"}
                    check("release store: fields without a host record do not release",
                          bool(mod.start_refusal(_c, [], sat)), True)
                    mod.mc_release_store.grant("x", "service-deploy")
                    check("release store: fields + host record release", mod.start_refusal(_c, [], sat), None)
                finally:
                    mod.mc_release_store.releases_dir, mod.mc_release_store.in_sandbox = _orig_dir, _orig_sb
                    mod.mc_release_store.is_released = lambda card, profile, home=None: True
            check("start-refusal: autostart:no tag is no release",
                  bool(mod.start_refusal({"id": "x", "risk": "service-deploy", "tags": "autostart:no"}, [], sat)), True)
            check("start-refusal: tag does not release an ingest install",
                  bool(mod.start_refusal({"id": "x", "risk": "ingest-install", "tags": ["autostart"]}, [], sat)), True)
            check("start-refusal: released service deploy, market hours, empty hold list: window",
                  "window opens (2026-11-24T16:00:00-05:00)" in (mod.start_refusal({"id": "x", "risk": "service-deploy", "autostart": "1"}, [], tue) or ""), True)
            check("start-refusal: host-ro-path refused in press_refusal",
                  bool(mod.start_refusal({"id": "ro1"}, [{"rule": "host-ro-path", "reason": "edits a read-only host path"}])), True)
            _ro_tp = os.path.join(td, "ro-task-only-task.md")
            with open(_ro_tp, "w", encoding="utf-8") as _tf:
                _tf.write("# Task\nRepo: ~/Github/tools/omp-discord-bot\nFix bug and remove ~/.config/systemd/user/foo.timer\n")
            _prev_tp = g["task_path"]
            g["task_path"] = lambda c: c.get("task") if c.get("id") == "ro-task-only" else _prev_tp(c)
            try:
                sn_cards.append({"id": "ro-task-only", "s": "planned", "t": "Fix PR bug in repo", "n": "code fix", "task": _ro_tp})
                r_ro = mod.start_now("ro-task-only", spawn=ok_spawn)
                check("start-now: task-only host-ro-path with code words is refused", (r_ro["result"], "unsandboxed" in r_ro["why"]), ("refused", True))
            finally:
                g["task_path"] = _prev_tp
                try:
                    os.unlink(_ro_tp)
                except OSError:
                    pass
            check("start-refusal: remotevps-deploy window field, market hours, empty hold list",
                  bool(mod.start_refusal({"id": "x", "window": "remotevps-deploy"}, [], tue)), True)
            check("start-refusal: market-closed window field, market hours: the press may start it",
                  mod.start_refusal({"id": "x", "window": "market-closed"}, [], tue), None)
        finally:
            subprocess.run = real_run
            g["write_task_from_card"] = wt0
    finally:
        g.update(saved)
        for k, v in ssaved.items():
            setattr(mod.SP, k, v)
        shutil.rmtree(td, ignore_errors=True)
    # Card job-stall-sigbus-zombie-pane-audit: disk headroom gating in pick() and START_NOW_EXIT
    _disk_crit = {"level": "critical", "ok": False, "warn": True, "freeGib": 9.0, "totalGib": 600.0,
                  "usedPct": 98.5, "btrfsUnallocGib": 2.0, "reason": "free 9.0 GiB < 12.0 GiB", "guardDisabled": False}
    _disk_floor = {"level": "hard_floor", "ok": False, "warn": True, "freeGib": 1.5, "totalGib": 600.0,
                   "usedPct": 99.8, "btrfsUnallocGib": 0.5, "reason": "free 1.5 GiB < 2.0 GiB", "guardDisabled": False}
    _dc_norm = {"id": "c-disk-norm", "s": "planned", "t": "Refactor queue retry handler", "n": "Fix retry loop in queue handler with tests."}
    _dc_clean = {"id": "rig-disk-clean-now", "s": "planned", "t": "Clean safe rig caches", "n": "Clear regenerable uv and mise caches on rig."}
    _base_dctx = {
        "byId": {}, "holds": set(), "cfg": conf, "now": 10 * 86400_000, "recent": {}, "freeze": None,
        "queued": set(), "tries": {}, "progress": {}, "receipts": {}, "today": mod.datetime.date(2026, 12, 12),
        "stackOf": lambda _c: "infra", "budget": 4, "boatOk": lambda _c, _s, _t: True,
    }
    # Critical disk + only rig claude open -> regular waits ("external"), rig-disk-* starts on claude
    _ctx_c1 = {**_base_dctx, "disk": _disk_crit, "lanes": {"infra": {"claude": 2, "neon": 0, "boatclaude": 0}}, "waits": {}, "laneOf": {}}
    _st_c1, _ = mod.pick([_dc_norm, _dc_clean], _ctx_c1, {"infra": 2})
    check("disk critical blocks regular card on rig claude lane but allows rig-disk-* cleanup card",
          ([c["id"] for c, _ in _st_c1], _ctx_c1["waits"].get("c-disk-norm", (None,))[0]),
          (["rig-disk-clean-now"], "external"))
    # Critical disk + Boat neon lane open -> regular card still picks Boat neon lane
    _ctx_c2 = {**_base_dctx, "disk": _disk_crit, "lanes": {"infra": {"claude": 1, "neon": 1, "boatclaude": 0}}, "waits": {}, "laneOf": {}}
    _st_c2, _ = mod.pick([_dc_norm], _ctx_c2, {"infra": 2})
    check("disk critical still routes regular card to Boat neon lane",
          ([c["id"] for c, _ in _st_c2], _ctx_c2["laneOf"].get("c-disk-norm")),
          (["c-disk-norm"], "neon"))
    # Critical disk + Boat neon open + rig-only card (boatOk=False) -> must NOT take neon; waits "external" (or spills to mac)
    _ctx_c3 = {**_base_dctx, "boatOk": lambda _c, _s, _t: False, "disk": _disk_crit,
               "lanes": {"infra": {"claude": 1, "neon": 2, "boatclaude": 0, "mac": 0}}, "waits": {}, "laneOf": {}}
    _st_c3, _ = mod.pick([_dc_norm], _ctx_c3, {"infra": 2})
    check("disk critical blocks rig-only card (boatOk=False) even when neon lane has free slots",
          ([c["id"] for c, _ in _st_c3], _ctx_c3["waits"].get("c-disk-norm", (None,))[0]),
          ([], "external"))
    _ctx_c4 = {**_base_dctx, "boatOk": lambda _c, _s, _t: False, "macOk": lambda _c, _s, _t: True, "disk": _disk_crit,
               "lanes": {"infra": {"claude": 1, "neon": 2, "boatclaude": 0, "mac": 1}}, "waits": {}, "laneOf": {}}
    _st_c4, _ = mod.pick([_dc_norm], _ctx_c4, {"infra": 2})
    check("disk critical overflows rig-only card to mac lane when macOk=True and mac slot free",
          ([c["id"] for c, _ in _st_c4], _ctx_c4["laneOf"].get("c-disk-norm")),
          (["c-disk-norm"], "mac"))
    # Hard floor -> blocks regular card even when Boat neon lane is open, while rig-disk-* still starts
    _ctx_f1 = {**_base_dctx, "disk": _disk_floor, "lanes": {"infra": {"claude": 1, "neon": 2, "boatclaude": 1}}, "waits": {}, "laneOf": {}}
    _st_f1, _ = mod.pick([_dc_norm, _dc_clean], _ctx_f1, {"infra": 4})
    check("disk hard_floor blocks regular card even on Boat neon, while rig-disk-* still starts",
          ([c["id"] for c, _ in _st_f1], _ctx_f1["waits"].get("c-disk-norm", (None,))[0]),
          (["rig-disk-clean-now"], "external"))
    check("START_NOW_EXIT maps EXIT_DISK_LOW to refused", mod.START_NOW_EXIT.get(mod.mc_disk.EXIT_DISK_LOW, (None,))[0], "refused")
    for f in fails[_printed:]:
        print("FAIL", f)
    print(f"mc-autogrind self-test: {'all' if not fails else 'NOT all'} checks passed ({len(fails)} failed)")
    return 1 if fails else 0


def _load_target():
    loader = importlib.machinery.SourceFileLoader("mc_autogrind_selftest_target", _SCRIPT_PATH)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


if __name__ == "__main__":
    sys.exit(run_selftest(_load_target(), _SCRIPT_PATH))
