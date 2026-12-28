"""Extracted self-test suite for kit/bin/mc-stallheal (card arch-f8x9-py-monolith-split, P0-3).

Run standalone: python3 -B kit/bin/test_mc_stallheal_selftest.py
Or via CLI shim: python3 -B kit/bin/mc-stallheal --test
"""
import importlib.machinery
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys

_HERE = os.path.dirname(os.path.realpath(__file__))
_SCRIPT_PATH = os.path.join(_HERE, "mc-stallheal")


def run_selftest(mod, script_path=None):
    if script_path is None:
        script_path = os.path.realpath(getattr(mod, "__file__", _SCRIPT_PATH))
    import tempfile
    d = tempfile.mkdtemp(prefix="mc-stallheal-e2e-")
    now = 1_800_000_000.0
    os.environ["MC_STALL_USAGE"] = "ok"
    os.environ["MC_STALL_DISK"] = "ok"
    # Card fm-stuck-states-forensic: the resume admission check (one rule set with mc-autogrind).
    hi = lambda: (True, "95%")  # noqa: E731
    lo = lambda: (False, "40%")  # noqa: E731
    evening = 1_795_136_400.0  # 2026-11-19 19:40 America/New_York (Thursday): deploy window open
    midday = evening - 6 * 3600  # 13:40 ET: market hours
    _ing_task = os.path.join(d, "ing-task.md")
    with open(_ing_task, "w", encoding="utf-8") as f:
        f.write("# x\nRisk: ingest-install\n")
    adm = [
        (mod.admission({"id": "a", "t": "UI fix"}, evening, lo) is None, "plain card resumes"),
        ((mod.admission({"id": "a", "t": "x", "risk": "service-deploy"}, midday, lo) or "").startswith("service deploy"), "service deploy waits in market hours"),
        (mod.admission({"id": "a", "t": "x", "risk": "service-deploy", "autostart": "1"}, evening, lo) is None, "released service deploy resumes in the window"),
        ((mod.admission({"id": "a", "t": "x", "risk": "service-deploy"}, evening, lo) or "").startswith("service deploy without"), "unreleased service deploy waits"),
        ((mod.admission({"id": "a", "t": "x", "risk": "ingest-install"}, midday, lo) or "").startswith("ingest install without"), "unreleased ingest install waits"),
        (mod.admission({"id": "a", "t": "x", "risk": "ingest-install", "autostart": "1"}, midday, lo) is None, "released ingest install resumes in market hours (rig only)"),
        (__import__("mc_gates").risk_rank("service-deploy") > __import__("mc_gates").risk_rank("ingest-install"), "service-deploy (window) wins a tie with ingest-install"),
        (mod.resume_isolate_args({"isolate": "ingest-install"}, {"risk": "ingest-install", "autostart": "1"}) == ["--isolate", "ingest-install"], "resume keeps a still-released ingest profile"),
        (mod.resume_isolate_args({"isolate": "ingest-install"}, {"risk": "code", "autostart": "1"}) == ["--isolate", "autogrind"], "resume drops ingest profile after the risk was lowered"),
        (mod.resume_isolate_args({"isolate": "ingest-install"}, {"risk": "ingest-install"}) == ["--isolate", "autogrind"], "resume drops ingest profile without the release"),
        (mod.resume_isolate_args({"isolate": "service-deploy"}, {"risk": "service-deploy"}) == ["--isolate", "service-deploy"], "resume keeps service-deploy"),
        (mod.resume_isolate_args({"isolate": "off"}, {"risk": "code"}) == [], "manual (off) resume passes no flag"),
        ((mod.admission({"id": "a", "t": "x", "risk": "code", "autostart": "1", "task": _ing_task}, midday, lo) or "").startswith(
            "ingest install without"), "task-line ingest install on a code card waits (card fields release it)"),
        ((mod.admission({"id": "a", "t": "x", "risk": "service-deploy", "autostart": "1", "task": _ing_task}, evening, lo) or "").startswith(
            "risk conflict"), "field/task elevated conflict waits"),
        ((mod.admission({"id": "a", "t": "x", "risk": "arming"}, evening, lo) or "").startswith("risk arming"), "dangerous risk waits"),
        ((mod.admission({"id": "a", "t": "x", "until": "2099-01-01"}, evening, lo) or "").startswith("waits until"), "until waits"),
        ((mod.admission({"id": "a", "t": "x"}, evening, hi) or "").startswith("Claude usage"), "high usage waits"),
    ]
    pass  # global bound via mod
    prev_items, prev_env = mod.ITEMS, os.environ.pop("MC_ITEMS", None)
    os.makedirs(os.path.join(d, "mcdir", "tasks"), exist_ok=True)
    with open(os.path.join(d, "mcdir", "tasks", "c9-task.md"), "w") as f:
        f.write("# T\nRisk: orders\n")
    mod.ITEMS = os.path.join(d, "mcdir", "items.json")
    try:
        adm.append(((mod.admission({"id": "c9", "t": "x"}, evening, lo) or "").startswith("risk orders"),
                    "task Risk line under MC_DIR without MC_ITEMS"))
        adm.append(((mod.admission({"id": "c8", "t": "x", "task": "tasks/c9-task.md"}, evening, lo) or "").startswith("risk orders"),
                    "relative task path under the items dir"))
    finally:
        mod.ITEMS = prev_items
        if prev_env is not None:
            os.environ["MC_ITEMS"] = prev_env
    iso = lambda s: mod.datetime.fromtimestamp(s, mod.timezone.utc).isoformat()
    sess = {}
    for name, tail in {"ended": [{"type": "message", "message": {"role": "assistant", "stopReason": "stop", "content": [{"type": "text", "text": "Stopped waiting"}]}}],
                       "tool": [{"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": [{"type": "toolCall"}]}}],
                       "result": [{"type": "message", "message": {"role": "toolResult", "content": []}}]}.items():
        sess[name] = os.path.join(d, name + ".jsonl")
        with open(sess[name], "w") as f:
            f.write("not json\n" + "".join(json.dumps(x) + "\n" for x in tail))
    fails = [m for c, m in adm if not c]
    ok = lambda c, m: c or fails.append(m)
    import importlib.util
    spec = importlib.util.spec_from_file_location("build_running", os.path.join(os.path.dirname(os.path.realpath(script_path)), "../dashboard/build-running.py"))
    br = importlib.util.module_from_spec(spec); spec.loader.exec_module(br)
    ok(br.turn_state(sess["ended"]) == "ended", "ended turn")
    ok(br.turn_state(sess["tool"]) == "tool", "tool in flight")
    ok(br.turn_state(sess["result"]) == "tool", "tool result pending answer")
    ok(br.turn_state(os.path.join(d, "missing")) is None, "missing session")
    stop = "  - Do the live test.\n\n Stopped waiting · 2 background jobs still running (/jobs)\n\n ╭─ prompt"
    for screen, rc, want in ((stop, 0, "stopped"), ("⠹ Waiting for 2 background jobs: bg_2, bg_3", 0, "waiting"),
                             (stop + "\n⠹ Waiting for 1 background job: bg_4", 0, "waiting"),
                             ("agent text: 'Stopped waiting · 2 background jobs still running' quoted", 0, "ended"),
                             (stop, 1, "ended")):
        br.run = lambda cmd, timeout=15, _o=screen, _r=rc: (_r, _o)
        got = br.screen_turn("wB:pX", "ended", "working")
        ok(got == want, f"screen_turn {screen[:40]!r} rc={rc}: {got} != {want}")
    ok(br.screen_turn("wB:pX", "tool", "working") == "tool" and br.screen_turn("wB:pX", "ended", "idle") == "ended", "screen read only for working+ended")

    # Unit tests for parse_anthropic_pool and ratelimit_decision (card fm-ratelimit-dead-panes)
    usage_json = {
        "reports": [
            {"provider": "anthropic", "limits": [
                {"label": "Claude 7 Day", "status": "ok", "window": {"resetsAt": int((now + 7200) * 1000)}},
                {"label": "Claude 7 Day (Fable)", "status": "exhausted", "window": {"resetsAt": int((now + 194000) * 1000)}},
            ]},
            {"provider": "anthropic", "limits": [
                {"label": "Claude 7 Day", "status": "exhausted", "window": {"resetsAt": int((now + 3600) * 1000)}},
                {"label": "Claude 7 Day (Fable)", "status": "exhausted", "window": {"resetsAt": int((now + 194000) * 1000)}},
            ]},
        ],
        "disabledCredentials": [{"id": "d1"}],
    }
    ok(mod.parse_anthropic_pool(usage_json, "anthropic/claude-opus-5-5") == (1, 3, int((now + 3600) * 1000)),
       f"opus pool ignores fable meter: {mod.parse_anthropic_pool(usage_json, 'anthropic/claude-opus-5-5')}")
    ok(mod.parse_anthropic_pool(usage_json, "anthropic/claude-fable-5-2") == (0, 3, int((now + 194000) * 1000)),
       f"fable pool uses per-account max unblock time (194000s, not 3600s): {mod.parse_anthropic_pool(usage_json, 'anthropic/claude-fable-5-2')}")
    # Empty limits and metadata.limitReached must not be counted as usable; earliest is min(acct max resets)
    edge_usage = {
        "reports": [
            {"provider": "anthropic", "limits": []},
            {"provider": "anthropic", "metadata": {"limitReached": True}, "limits": [
                {"label": "Claude 7 Day", "status": "ok", "window": {"resetsAt": int((now + 1000) * 1000)}},
            ]},
            {"provider": "anthropic", "limits": [
                {"label": "Claude 5 Hour", "status": "exhausted", "window": {"resetsAt": int((now + 3600) * 1000)}},
                {"label": "Claude 7 Day", "status": "exhausted", "window": {"resetsAt": int((now + 48 * 3600) * 1000)}},
            ]},
            {"provider": "anthropic", "limits": [
                {"label": "Claude 5 Hour", "status": "exhausted", "window": {"resetsAt": int((now + 6 * 3600) * 1000)}},
            ]},
        ],
    }
    ok(mod.parse_anthropic_pool(edge_usage, "anthropic/claude-opus-5-5") == (0, 4, int((now + 6 * 3600) * 1000)),
       f"empty/limitReached unusable & min-of-max resets: {mod.parse_anthropic_pool(edge_usage, 'anthropic/claude-opus-5-5')}")
    # default_model skips column-0 comments inside modelRoles
    cm_cfg = os.path.join(d, "comment-config.yml")
    open(cm_cfg, "w").write("modelRoles:\n# column-0 comment inside block\n  default: antigravity-cli/gemini-4-neon  # promo\n")
    ok(mod.default_model(cm_cfg) == "antigravity-cli/gemini-4-neon", f"default_model skips col-0 comment: {mod.default_model(cm_cfg)!r}")
    rl_fable = {"provider": "anthropic", "model": "claude-fable-5-2", "retryAfterMs": 194_657_000, "exceedsMaxDelay": True}
    ok(mod.ratelimit_decision(rl_fable, now - 400, now, "antigravity-cli/gemini-4-neon", lambda _: None, True)[0] == "resume",
       "non-anthropic default resumes without needing anthropic usage read")
    act_fq, until_fq, _ = mod.ratelimit_decision(rl_fable, now - 400, now, "anthropic/claude-opus-5-5", lambda _: (0, 3, int((now + 7200) * 1000)), True)
    ok(act_fq == "requeue" and abs(until_fq - (now + mod.FAILOVER_GRACE_S)) < 2, f"failover grace 5 min: {(act_fq, until_fq - now)}")
    act_nf, until_nf, _ = mod.ratelimit_decision(rl_fable, now - 400, now, "anthropic/claude-opus-5-5", lambda _: (0, 3, int((now + 20 * 3600) * 1000)), False)
    ok(act_nf == "requeue" and abs(until_nf - (now + mod.MAX_REQUEUE_WAIT_S)) < 2, f"no-failover capped at 12 h: {(act_nf, until_nf - now)}")
    rl_qwen = {"provider": "nous", "model": "qwen/qwen4-max:free", "retryAfterMs": 970_000, "exceedsMaxDelay": True}
    ok(mod.ratelimit_decision(rl_qwen, now - 400, now, "anthropic/claude-opus-5-5", lambda _: None, True)[0] == "resume",
       "qwen 429 resumes when default switched back to claude")
    ok(mod.ratelimit_decision(rl_qwen, now - 1200, now, "nous/qwen/qwen4-max:free", lambda _: None, True)[0] == "resume",
       "qwen 429 resumes when retry-after elapsed")
    act_qw, until_qw, _ = mod.ratelimit_decision(rl_qwen, now - 400, now, "nous/qwen/qwen4-max:free", lambda _: None, True)
    ok(act_qw == "requeue" and abs(until_qw - (now - 400 + 970)) < 2, f"qwen 429 inside cooldown requeues: {(act_qw, until_qw - now)}")
    act_qw_eff, until_qw_eff, _ = mod.ratelimit_decision(rl_qwen, now - 400, now, "nous/qwen/qwen4-max:free:high", lambda _: None, True)
    ok(act_qw_eff == "requeue" and abs(until_qw_eff - (now - 400 + 970)) < 2, f"qwen 429 with :high effort suffix still matches :free: {(act_qw_eff, until_qw_eff - now)}")

    def job(pid, status, idle_min, turn):
        return {"id": pid, "tab": "t" + pid, "tabLabel": "lbl " + pid, "status": status, "cwd": "~/wt", "turn": turn,
                "started": iso(now - 20 * 3600), "active": iso(now - idle_min * 60)}
    rj = {"jobsOk": True, "jobsAt": iso(now - 30), "generated": iso(now - 30), "itemJobs": {},
          "jobs": [job("wB:p2CQ", "working", 16 * 60, "stopped"), job("wB:pWAIT", "working", 90, "waiting"), job("wB:pEND", "working", 90, "ended"), job("wB:pTOOL", "working", 120, "tool"),
                   job("wB:pNEW", "working", 10, "stopped"), job("wB:pIDLE", "idle", 45, None),
                   job("wB:pBEAT", "working", 90, "stopped"), job("wB:pFOC", "idle", 90, "ended"),
                   job("wB:pHAND", "idle", 90, "ended"), job("wB:pSHR", "idle", 90, None), job("wB:pBLK", "blocked", 90, None)]}
    pr = "https://github.com/o/vertex-research-public/pull/324"
    items = {"items": [
        {"id": "vertex-merge-p1-4-technicals", "s": "running", "job": "wB:p2CQ", "l": pr, "task": "/nope-task.md"},
        {"id": "long-tool", "s": "running", "job": "wB:pTOOL"},
        {"id": "live-wait", "s": "running", "job": "wB:pWAIT"},
        {"id": "ended-no-screen", "s": "running", "job": "wB:pEND"},
        {"id": "fresh", "s": "running", "job": "wB:pNEW"},
        {"id": "idle-pane", "s": "running", "job": "wB:pIDLE"},
        {"id": "beating", "s": "running", "job": "wB:pBEAT", "beat": (now - 300) * 1000},
        {"id": "focused", "s": "running", "job": "wB:pFOC"},
        {"id": "hand-made", "s": "running", "job": "wB:pHAND"},
        {"id": "shared-a", "s": "running", "job": "wB:pSHR"}, {"id": "shared-b", "s": "running", "job": "wB:pSHR"},
        {"id": "blocked-pane", "s": "running", "job": "wB:pBLK"},
        {"id": "unit-job", "s": "running", "job": "foo.service"},
        {"id": "done-card", "s": "done", "job": "wB:p2CQ"}]}
    files = {"items": items, "running": rj}
    for k, v in files.items():
        with open(os.path.join(d, k + ".json"), "w") as f:
            json.dump(v, f)
    with open(os.path.join(d, "spawned.jsonl"), "w") as f:
        for p, c in (("wB:p2CQ", "vertex-merge-p1-4-technicals"), ("wB:pIDLE", "idle-pane"), ("wB:pTOOL", "long-tool"), ("wB:pWAIT", "live-wait"), ("wB:pEND", "ended-no-screen"), ("wB:pSHR", "shared-a"), ("wB:pBLK", "blocked-pane"), ("wB:pHAND", "other-card")):
            f.write(json.dumps({"pane": p, "card": c, "label": "🤖 " + c, "cwd": "/w/" + c, "stack": "vertex", "task": "/nope-task.md"}) + "\n")
    os.makedirs(os.path.join(d, "receipts"))
    cmdlog = os.path.join(d, "cmds.jsonl")
    env = {"MC_ITEMS": os.path.join(d, "items.json"), "MC_RUNNING": os.path.join(d, "running.json"),
           "MC_RECEIPTS": os.path.join(d, "receipts"), "MC_STALL_STATE": os.path.join(d, "state.json"),
           "MC_STALL_LOG": os.path.join(d, "log"), "MC_SPAWNED": os.path.join(d, "spawned.jsonl"),
           "MC_STALL_RESUME_DIR": os.path.join(d, "resume"), "MC_STALL_GH": json.dumps({pr: "failed"}),
           "MC_STALL_CMD": cmdlog, "MC_STALL_NOW": str(now), "MC_STALL_PAUSE_FILES": "[]", "MC_STALL_FOCUSED": json.dumps(["wB:pFOC"]),
           "MC_DASHBOARD_URL": "https://dash.test/reports/chief/",
           "MC_SPAWN_AGENTS": os.path.join(d, "agents.json")}
    json.dump([
        {"machine": "rig", "paneId": "wB:p2CQ", "channelId": "1450000001249902592", "archived": False},
        {"machine": "rig", "paneId": "wB:pIDLE", "channelId": "1450000001254096896", "archived": False},
    ], open(os.path.join(d, "agents.json"), "w"))
    def go(at, stale=False, extra_env=None):
        rj["jobsAt"] = rj["generated"] = iso(at - (3600 if stale else 30))
        json.dump(rj, open(os.path.join(d, "running.json"), "w"))
        e = {**os.environ, **env, "MC_STALL_NOW": str(at), **(extra_env or {})}
        subprocess.run([sys.executable, os.path.realpath(script_path)], env=e, capture_output=True, text=True, check=True)
        try:
            cmds = [json.loads(x) for x in open(cmdlog)]
        except OSError:
            cmds = []
        os.remove(cmdlog) if os.path.exists(cmdlog) else None
        return cmds

    c1 = go(now)
    spawns = [c for c in c1 if c[0].endswith("mc-spawn") and "--dry-run" not in c]
    ok(c1.index(next(c for c in c1 if c[0].endswith("mc-spawn") and "--dry-run" in c)) < c1.index(["herdr", "pane", "close", "wB:p2CQ"]),
       "mc-spawn --dry-run runs before the pane is closed")
    ok(len(spawns) == 2, f"two resumes (incident card + idle pane): {spawns}")
    posts_c1 = [c[1] for c in c1 if c[0] == "post"]
    inc_post = next((p for p in posts_c1 if "vertex-merge-p1-4-technicals" in p), "")
    idle_post = next((p for p in posts_c1 if "idle-pane" in p), "")
    ok(inc_post.startswith("🔁 **Auto-resumed stalled job**\n")
       and "- 💬 **Job:** <#1450000001249902592>" in inc_post
       and "- **Card:** ⚓ [Card ↗](<https://dash.test/reports/chief/?item=vertex-merge-p1-4-technicals>)" in inc_post
       and f"- 🔀 **PR:** [PR #324 ↗](<{pr}>) (CI failed)" in inc_post
       and "⚓ item:" not in inc_post and "card vertex-merge-p1-4-technicals" not in inc_post,
       f"auto-resume post renders clean bullet list of clickable links: {inc_post}")
    ok("- 💬 **Job:** <#1450000001254096896>" in idle_post
       and "- **Card:** ⚓ [Card ↗](<https://dash.test/reports/chief/?item=idle-pane>)" in idle_post
       and "🔀 **PR:**" not in idle_post and "no PR" in idle_post
       and "⚓ item:" not in idle_post,
       f"no-PR auto-resume post omits PR bullet and zero raw slugs: {idle_post}")
    inc = [c for c in spawns if "vertex-merge-p1-4-technicals" in c]
    ok(len(inc) == 1 and "--no-worktree" in inc[0] and inc[0][inc[0].index("--cwd") + 1] == "/w/vertex-merge-p1-4-technicals",
       f"incident card resumes once in the same folder: {inc}")
    ok(["herdr", "pane", "close", "wB:p2CQ"] in c1, "the idle agent-made pane is closed")
    ok(not any(x in c for c in c1 for x in ("live-wait", "ended-no-screen", "wB:pWAIT", "wB:pEND")),
       f"a live 'Waiting for N background jobs' or an ended turn without the Stopped-waiting screen is no stall: {c1}")
    ok(not any(x in c for c in c1 for x in ("wB:pSHR", "wB:pBLK", "shared-a", "shared-b", "blocked-pane")),
       f"a pane two running cards name, or a blocked pane, is left alone: {c1}")
    ok(not any("wB:pTOOL" in c or "long-tool" in c or "fresh" in c or "beating" in c or "focused" in c for c in c1 if c[0] != "post"),
       f"no action on tool-in-flight, fresh, beating or focused jobs: {c1}")
    hand = [c for c in c1 if c[-3:-1] == ["partial", c[-2]] or (len(c) > 3 and c[1:3] == ["set", "hand-made"])]
    ok(hand and "not made by mc-spawn" in hand[0][4], f"a hand-made pane is not closed, card needs check: {hand}")
    ok(not any(c[:2] == ["herdr", "pane"] and "wB:pHAND" in c for c in c1), "hand-made pane never closed")
    task = open(inc[0][inc[0].index("--task") + 1]).read()
    ok("pull/324: CI failed" in task and "wB:p2CQ" in task and "Flow: full" in task, task)
    def new_pane(pid):  # mc-spawn gave the card a new pane, and that one stops waiting too
        rj["jobs"][0] = {**rj["jobs"][0], "id": pid, "tab": "t" + pid}
        items["items"][0]["job"] = pid
        json.dump(items, open(os.path.join(d, "items.json"), "w"))
        with open(os.path.join(d, "spawned.jsonl"), "a") as f:
            f.write(json.dumps({"pane": pid, "card": "vertex-merge-p1-4-technicals", "label": "🤖 x (resume)", "cwd": "/w/vertex-merge-p1-4-technicals", "stack": "vertex"}) + "\n")
    ok(not any("vertex-merge-p1-4-technicals" in c for c in go(now + 600) if c[0] != "post"), "the closed pane is not judged again")
    # second stall of the same card inside 6 h -> needs check, no second spawn
    new_pane("wB:pR1")
    c2 = go(now + 3600)
    ok(not any(c[0].endswith("mc-spawn") and "--dry-run" not in c for c in c2), f"no second resume within 6 h: {c2}")
    nc = [c for c in c2 if len(c) > 3 and c[1:4] == ["set", "vertex-merge-p1-4-technicals", "partial"]]
    ok(nc and "second stall" in nc[0][4] and nc[0][-2:] == ["--from", "running"], f"second stall -> needs check: {nc}")
    # after 6 h it may resume again
    new_pane("wB:pR2")
    c3 = go(now + 7 * 3600)
    ok(any(c[0].endswith("mc-spawn") and "vertex-merge-p1-4-technicals" in c for c in c3), "resumes again after 6 h")
    # stale running.json -> nothing
    ok(go(now + 20 * 3600, stale=True) == [], "stale running.json: no action")
    pause = os.path.join(d, "pause-all.json"); open(pause, "w").write("{}")
    env["MC_STALL_PAUSE_FILES"] = json.dumps([os.path.join(d, "nope.json"), pause])
    new_pane("wB:pR3")
    ok(go(now + 20 * 3600) == [], "pause-all: panes stopped on purpose are never healed")
    os.remove(pause)
    env["MC_STALL_PAUSE_FILES"] = "[]"
    # a receipt after the job start -> nothing for that card
    json.dump({"tsMs": (now - 3600) * 1000}, open(os.path.join(d, "receipts", "idle-pane.json"), "w"))
    c5 = go(now + 30 * 3600)
    ok(not any("idle-pane" in c for c in c5 if c[0] != "post"), f"receipt present: no action: {c5}")
    # R8 dead-zone closure: R8-demoted partial card with live stalled pane IS auto-resumed; ordinary/owner-action/stopped partial cards are skipped
    t_r8 = now + 40 * 3600
    rj["jobs"].extend([
        {"id": "wB:pR8OK", "tab": "tR8OK", "tabLabel": "lbl R8OK", "status": "idle", "cwd": "~/wt", "turn": "ended",
         "started": iso(t_r8 - 3600), "active": iso(t_r8 - 45 * 60)},
        {"id": "wB:pR8PLAIN", "tab": "tR8PL", "tabLabel": "lbl R8PL", "status": "idle", "cwd": "~/wt", "turn": "ended",
         "started": iso(t_r8 - 3600), "active": iso(t_r8 - 45 * 60)},
        {"id": "wB:pR8ACT", "tab": "tR8AC", "tabLabel": "lbl R8AC", "status": "idle", "cwd": "~/wt", "turn": "ended",
         "started": iso(t_r8 - 3600), "active": iso(t_r8 - 45 * 60)},
        {"id": "wB:pR8STOP", "tab": "tR8ST", "tabLabel": "lbl R8ST", "status": "idle", "cwd": "~/wt", "turn": "ended",
         "started": iso(t_r8 - 3600), "active": iso(t_r8 - 45 * 60)},
    ])
    items["items"].extend([
        {"id": "r8-demoted", "s": "partial", "job": "wB:pR8OK", "n": f"work [{mod.R8_STOPPED_MARKER}]"},
        {"id": "r8-plain", "s": "partial", "job": "wB:pR8PLAIN", "n": "needs check"},
        {"id": "r8-action", "s": "partial", "job": "wB:pR8ACT", "action": "Review PR", "n": f"[{mod.R8_STOPPED_MARKER}]"},
        {"id": "r8-stopped", "s": "partial", "job": "wB:pR8STOP", "n": f"⏹️ Stopped by owner [{mod.R8_STOPPED_MARKER}]"},
    ])
    json.dump(items, open(os.path.join(d, "items.json"), "w"))
    with open(os.path.join(d, "spawned.jsonl"), "a") as f:
        for p_, c_ in (("wB:pR8OK", "r8-demoted"), ("wB:pR8PLAIN", "r8-plain"), ("wB:pR8ACT", "r8-action"), ("wB:pR8STOP", "r8-stopped")):
            f.write(json.dumps({"pane": p_, "card": c_, "label": "🤖 " + c_, "cwd": "/w/" + c_, "stack": "vertex"}) + "\n")
    c6 = go(t_r8)
    ok(["herdr", "pane", "close", "wB:pR8OK"] in c6 and any(c[0].endswith("mc-spawn") and "r8-demoted" in c and "--dry-run" not in c for c in c6),
       f"R8-demoted partial card with stalled pane is closed and auto-resumed: {c6}")
    ok(not any(x in c for c in c6 for x in ("r8-plain", "r8-action", "r8-stopped", "wB:pR8PLAIN", "wB:pR8ACT", "wB:pR8STOP")),
       f"plain/owner-action/stopped partial cards are not auto-resumed: {c6}")

    # ---- Card fm-ratelimit-dead-panes e2e fixtures ----
    d2 = tempfile.mkdtemp(prefix="mc-stallheal-rl-")
    t_rl = now + 50 * 3600
    os.makedirs(os.path.join(d2, "receipts"))
    cfg_p = os.path.join(d2, "config.yml")
    probe_p = os.path.join(d2, "fable-probe.json")
    failover_p = os.path.join(d2, "claude-quota-failover")
    open(failover_p, "w").write("#!/bin/sh\n")
    open(cfg_p, "w").write("modelRoles:\n  default: anthropic/claude-opus-5-5\n  advisor: anthropic/claude-opus-5-5\n")
    json.dump({"ok": True, "status": "ok", "checkedAt": int((t_rl - 1000) * 1000)}, open(probe_p, "w"))

    def mk_rl_sess(fname, prov, mod, err, age_s):
        p = os.path.join(d2, fname)
        with open(p, "w") as f:
            f.write(json.dumps({"type": "message", "message": {
                "role": "assistant", "provider": prov, "model": mod, "stopReason": "error", "errorMessage": err}}) + "\n")
        mt = t_rl - age_s
        os.utime(p, (mt, mt))
        return p

    fable_err = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}} retry-after-ms=194657000'
    qwen_err = "429 You've reached this model's current fair-share rate limit. retry-after-ms=970000"
    s_fab = mk_rl_sess("fab.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    s_part = mk_rl_sess("part.jsonl", "anthropic", "claude-fable-5-2", fable_err, 12 * 60)
    s_own = mk_rl_sess("own.jsonl", "anthropic", "claude-fable-5-2", fable_err, 12 * 60)
    s_plan = mk_rl_sess("plan.jsonl", "anthropic", "claude-fable-5-2", fable_err, 12 * 60)
    s_hand = mk_rl_sess("hand.jsonl", "anthropic", "claude-fable-5-2", fable_err, 12 * 60)
    s_qwen = mk_rl_sess("qwen.jsonl", "nous", "qwen/qwen4-max:free", qwen_err, 6 * 60)
    s_spin = mk_rl_sess("spin.jsonl", "anthropic", "claude-fable-5-2", fable_err, 12 * 60)
    s_shr = mk_rl_sess("shr.jsonl", "anthropic", "claude-fable-5-2", fable_err, 12 * 60)

    def rl_job(pid, st_name, age_m):
        return {"id": pid, "tab": "t" + pid, "tabLabel": "🤖 " + pid, "status": st_name, "cwd": "~/wt/" + pid,
                "turn": "ended", "started": iso(t_rl - 3600), "active": iso(t_rl - age_m * 60)}

    def rl_pane(pid, st_name, sp, title="π > job"):
        return {"pane_id": pid, "tab_id": "t" + pid, "agent": "omp", "agent_status": st_name,
                "terminal_title": title, "agent_session": {"kind": "path", "value": sp}}

    rj2 = {"jobsOk": True, "jobsAt": iso(t_rl - 20), "generated": iso(t_rl - 20), "itemJobs": {},
           "jobs": [rl_job("wB:pEK", "blocked", 6), rl_job("wB:pPART", "blocked", 12), rl_job("wB:pOWN", "blocked", 12),
                    rl_job("wB:pPLAN", "blocked", 12), rl_job("wB:pHND", "blocked", 12), rl_job("wB:pQW", "blocked", 6),
                    rl_job("wB:pSPN", "working", 12), rl_job("wB:pSH", "blocked", 12)]}
    panes2 = [rl_pane("wB:pEK", "blocked", s_fab), rl_pane("wB:pPART", "blocked", s_part), rl_pane("wB:pOWN", "blocked", s_own),
              rl_pane("wB:pPLAN", "blocked", s_plan), rl_pane("wB:pHND", "blocked", s_hand), rl_pane("wB:pQW", "blocked", s_qwen),
              rl_pane("wB:pSPN", "working", s_spin, title="π ⠋ job"), rl_pane("wB:pSH", "blocked", s_shr)]
    items2 = {"items": [
        {"id": "v-run", "s": "running", "job": "wB:pEK"},
        {"id": "v-part", "s": "partial", "job": "wB:pPART"},
        {"id": "v-own", "s": "partial", "job": "wB:pOWN", "action": "Pick option"},
        {"id": "v-plan", "s": "planned", "job": "wB:pPLAN"},
        {"id": "v-hand", "s": "partial", "job": "wB:pHND"},
        {"id": "v-qwen", "s": "running", "job": "wB:pQW"},
        {"id": "v-spin", "s": "running", "job": "wB:pSPN"},
        {"id": "v-sh1", "s": "running", "job": "wB:pSH"},
        {"id": "v-sh2", "s": "partial", "job": "wB:pSH"},
    ]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    json.dump(rj2, open(os.path.join(d2, "running.json"), "w"))
    with open(os.path.join(d2, "spawned.jsonl"), "w") as f:
        for pid, cid in (("wB:pEK", "v-run"), ("wB:pPART", "v-part"), ("wB:pOWN", "v-own"),
                         ("wB:pPLAN", "v-plan"), ("wB:pQW", "v-qwen"), ("wB:pSPN", "v-spin"), ("wB:pSH", "v-sh1")):
            f.write(json.dumps({"pane": pid, "card": cid, "label": "🤖 " + cid, "cwd": "/w/" + cid, "stack": "vertex", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")

    cmdlog2 = os.path.join(d2, "cmds.jsonl")
    env2 = {"MC_ITEMS": os.path.join(d2, "items.json"), "MC_RUNNING": os.path.join(d2, "running.json"),
            "MC_RECEIPTS": os.path.join(d2, "receipts"), "MC_STALL_STATE": os.path.join(d2, "state.json"),
            "MC_STALL_LOG": os.path.join(d2, "log"), "MC_SPAWNED": os.path.join(d2, "spawned.jsonl"),
            "MC_STALL_RESUME_DIR": os.path.join(d2, "resume"), "MC_STALL_CMD": cmdlog2,
            "MC_STALL_NOW": str(t_rl), "MC_STALL_PAUSE_FILES": "[]", "MC_STALL_FOCUSED": "[]",
            "MC_STALL_PANES": json.dumps(panes2), "MC_STALL_OMP_CFG": cfg_p,
            "MC_SPAWN_FABLE_PROBE": probe_p, "MC_STALL_FAILOVER_BIN": failover_p,
            "MC_STALL_POOL": json.dumps({"usable": 1, "total": 3, "earliestResetMs": int((t_rl + 3600) * 1000)})}

    def go2(at, extra=None):
        rj2["jobsAt"] = rj2["generated"] = iso(at - 20)
        json.dump(rj2, open(os.path.join(d2, "running.json"), "w"))
        e = {**os.environ, **env2, "MC_STALL_NOW": str(at), **(extra or {})}
        subprocess.run([sys.executable, os.path.realpath(script_path)], env=e, capture_output=True, text=True, check=True)
        cmds = [json.loads(x) for x in open(cmdlog2)] if os.path.exists(cmdlog2) else []
        if os.path.exists(cmdlog2):
            os.remove(cmdlog2)
        return cmds

    r1 = go2(t_rl, {"MC_STALL_RC": json.dumps({"mc-spawn": [7, 0, 0, 0]})})
    # 1. fable-probe.json marked ok: False, status: 429
    fp = json.load(open(probe_p))
    ok(fp.get("ok") is False and fp.get("status") == "429" and fp.get("by") == "mc-stallheal" and fp.get("retryAfterMs") == 194657000,
       f"fable-probe invalidated: {fp}")
    # 2. omp usage invalidate called once per tick
    inv = [c for c in r1 if len(c) >= 4 and c[1:4] == ["usage", "invalidate", "-p"]]
    ok(len(inv) == 1, f"omp usage invalidate called once per tick: {inv}")
    # 3. v-run (running), v-part (partial no owner), v-qwen (qwen -> claude default) closed, unlinked, resumed (v-run retried on rc=7!)
    ok(["herdr", "pane", "close", "wB:pEK"] in r1 and [os.path.join(mod.BIN, "mc"), "field", "v-run", "job", "-"] in r1, f"v-run closed+unlinked: {r1}")
    vrun_spawns = [c for c in r1 if c[0].endswith("mc-spawn") and "v-run" in c]
    ok(len(vrun_spawns) == 2, f"v-run retried once on rc=7: {vrun_spawns}")
    ok(["herdr", "pane", "close", "wB:pPART"] in r1 and any(c[0].endswith("mc-spawn") and "v-part" in c for c in r1), f"v-part healed+resumed: {r1}")
    ok(["herdr", "pane", "close", "wB:pQW"] in r1 and any(c[0].endswith("mc-spawn") and "v-qwen" in c for c in r1), f"v-qwen rotated to claude default: {r1}")
    # 4. v-own (partial with owner action): closed + unlinked, NOT spawned or moved off partial
    ok(["herdr", "pane", "close", "wB:pOWN"] in r1 and [os.path.join(mod.BIN, "mc"), "field", "v-own", "job", "-"] in r1
       and not any(c[0].endswith("mc-spawn") and "v-own" in c for c in r1)
       and not any(len(c) > 2 and c[1:3] == ["set", "v-own"] for c in r1), f"v-own kept owner step: {r1}")
    # 5. v-plan (planned), v-hand (partial hand-made), v-spin (spinner), v-sh1/v-sh2 (shared across running+partial) untouched
    ok(not any(any(x in c for x in ("wB:pPLAN", "v-plan", "wB:pHND", "v-hand", "wB:pSPN", "v-spin", "wB:pSH", "v-sh1", "v-sh2")) for c in r1 if c[0] != "post"),
       f"planned/hand-made-partial/spinner/shared untouched: {r1}")

    # 6. Exhausted pool (usable == 0) -> closes pane, unlinks job, requeues planned + until; 3rd 429 inside 6 h -> still closes pane + needs_check!
    s_ex1 = mk_rl_sess("ex1.jsonl", "anthropic", "claude-opus-5-5", fable_err, 6 * 60)
    s_ex2 = mk_rl_sess("ex2.jsonl", "anthropic", "claude-opus-5-5", fable_err, 6 * 60)
    s_adm = mk_rl_sess("adm.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    rj2["jobs"] = [rl_job("wB:pEX1", "blocked", 6), rl_job("wB:pADM", "blocked", 6)]
    panes2 = [rl_pane("wB:pEX1", "blocked", s_ex1), rl_pane("wB:pADM", "blocked", s_adm)]
    items2 = {"items": [
        {"id": "v-run", "s": "running", "job": "wB:pEX1"},  # already has 1 rl_heal from r1!
        {"id": "v-adm", "s": "running", "job": "wB:pADM", "risk": "orders"},
    ]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        for pid, cid in (("wB:pEX1", "v-run"), ("wB:pEX2", "v-run"), ("wB:pADM", "v-adm")):
            f.write(json.dumps({"pane": pid, "card": cid, "label": "🤖 " + cid, "cwd": "/w/" + cid, "stack": "vertex", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    r2 = go2(t_rl + 600, {"MC_STALL_PANES": json.dumps(panes2),
                          "MC_STALL_POOL": json.dumps({"usable": 0, "total": 3, "earliestResetMs": int((t_rl + 7200) * 1000)})})
    ex_task_cmds = [c for c in r2 if len(c) > 4 and c[1:4] == ["field", "v-run", "task"]]
    adm_task_cmds = [c for c in r2 if len(c) > 4 and c[1:4] == ["field", "v-adm", "task"]]
    ok(["herdr", "pane", "close", "wB:pEX1"] in r2
       and any(len(c) > 4 and c[1:4] == ["set", "v-run", "planned"] and c[-2:] == ["--from", "running,partial"] for c in r2)
       and any(len(c) > 3 and c[1:4] == ["field", "v-run", "until"] for c in r2)
       and len(ex_task_cmds) == 1 and os.path.exists(ex_task_cmds[0][4])
       and "/w/v-run" in open(ex_task_cmds[0][4]).read(),
       f"exhausted pool requeues planned + until + resume task preserving worktree: {r2}")
    ok(["herdr", "pane", "close", "wB:pADM"] in r2
       and any(len(c) > 4 and c[1:4] == ["set", "v-adm", "planned"] and "risk orders" in c[4] for c in r2)
       and len(adm_task_cmds) == 1 and os.path.exists(adm_task_cmds[0][4])
       and "/w/v-adm" in open(adm_task_cmds[0][4]).read()
       and not any(c[0].endswith("mc-spawn") and "v-adm" in c for c in r2),
       f"admission-held 429 pane still closes and requeues with resume task without starting: {r2}")

    # 3rd 429 death of v-run inside 6 h -> hits MAX_RL_HEALS=2, still closes pane + unlinks + needs_check!
    rj2["jobs"] = [rl_job("wB:pEX2", "blocked", 6)]
    panes2 = [rl_pane("wB:pEX2", "blocked", s_ex2)]
    items2 = {"items": [{"id": "v-run", "s": "partial", "job": "wB:pEX2"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    r3 = go2(t_rl + 1200, {"MC_STALL_PANES": json.dumps(panes2)})
    ok(["herdr", "pane", "close", "wB:pEX2"] in r3 and [os.path.join(mod.BIN, "mc"), "field", "v-run", "job", "-"] in r3
       and any(len(c) > 4 and c[1:4] == ["set", "v-run", "partial"] and "3 rate-limit deaths within 6 h" in c[4] and c[-2:] == ["--from", "partial"] for c in r3)
       and not any(c[0].endswith("mc-spawn") for c in r3),
       f"3rd 429 inside 6 h closes pane + unlinks + needs_check with --from partial: {r3}")

    # 7. Additional 429 edge-case e2e coverage (drift report):
    #   (a) fable-probe.json with newer checkedAt is NOT overwritten
    #   (b) partial card requeue & partial admission hold pass --from partial
    #   (c) running hand-made 429 pane calls needs_check without closing
    #   (d) herdr pane close non-zero aborts before mc field ... job - and calls needs_check for running
    #   (e) mc-spawn rc 4 and rc 8 requeue planned without needs_check
    fresh_probe_ms = int((t_rl + 5000) * 1000)
    json.dump({"ok": True, "checkedAt": fresh_probe_ms, "by": "fresh-probe"}, open(probe_p, "w"))
    s_pr = mk_rl_sess("pr.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    s_pa = mk_rl_sess("pa.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    s_rh = mk_rl_sess("rh.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    s_cf = mk_rl_sess("cf.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    s_r4 = mk_rl_sess("r4.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    s_r8 = mk_rl_sess("r8.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    rj2["jobs"] = [rl_job("wB:pPR", "blocked", 6), rl_job("wB:pPA", "blocked", 6),
                   rl_job("wB:pRH", "blocked", 6), rl_job("wB:pCF", "blocked", 6)]
    panes_a = [rl_pane("wB:pPR", "blocked", s_pr), rl_pane("wB:pPA", "blocked", s_pa),
               rl_pane("wB:pRH", "blocked", s_rh), rl_pane("wB:pCF", "blocked", s_cf)]
    items2 = {"items": [
        {"id": "v-preq", "s": "partial", "job": "wB:pPR"},
        {"id": "v-padm", "s": "partial", "job": "wB:pPA", "risk": "orders"},
        {"id": "v-rhand", "s": "running", "job": "wB:pRH"},  # NOT in spawned.jsonl
        {"id": "v-cclose", "s": "running", "job": "wB:pCF"},
    ]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        for pid, cid in (("wB:pPR", "v-preq"), ("wB:pPA", "v-padm"), ("wB:pCF", "v-cclose"), ("wB:pR4", "v-rc4"), ("wB:pR8", "v-rc8")):
            f.write(json.dumps({"pane": pid, "card": cid, "label": "🤖 " + cid, "cwd": "/w/" + cid, "stack": "vertex", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    r4 = go2(t_rl + 1800, {
        "MC_STALL_PANES": json.dumps(panes_a),
        "MC_STALL_POOL": json.dumps({"usable": 0, "total": 3, "earliestResetMs": int((t_rl + 9000) * 1000)}),
        "MC_STALL_RC": json.dumps({"herdr pane close wB:pCF": [1]}),
    })
    ok(mod.load(probe_p, {}).get("checkedAt") == fresh_probe_ms and mod.load(probe_p, {}).get("ok") is True,
       f"newer fable-probe.json not overwritten: {mod.load(probe_p, {})}")
    ok(["herdr", "pane", "close", "wB:pPR"] in r4
       and any(len(c) > 4 and c[1:4] == ["set", "v-preq", "planned"] and c[-2:] == ["--from", "partial"] for c in r4)
       and any(len(c) > 3 and c[1:4] == ["field", "v-preq", "until"] for c in r4),
       f"partial 429 requeues planned with --from partial: {r4}")
    ok(["herdr", "pane", "close", "wB:pPA"] in r4
       and any(len(c) > 4 and c[1:4] == ["set", "v-padm", "planned"] and c[-2:] == ["--from", "partial"] and "risk orders" in c[4] for c in r4),
       f"partial 429 admission hold transitions with --from partial: {r4}")
    ok(not any(c[:3] == ["herdr", "pane", "close"] and "wB:pRH" in c for c in r4)
       and any(len(c) > 4 and c[1:4] == ["set", "v-rhand", "partial"] and "not made by mc-spawn" in c[4] and c[-2:] == ["--from", "running"] for c in r4),
       f"running hand-made 429 pane calls needs_check without closing: {r4}")
    ok(["herdr", "pane", "close", "wB:pCF"] in r4
       and [os.path.join(mod.BIN, "mc"), "field", "v-cclose", "job", "-"] not in r4
       and any(len(c) > 4 and c[1:4] == ["set", "v-cclose", "partial"] and "could not close" in c[4] for c in r4),
       f"herdr pane close failure aborts before unlink and calls needs_check: {r4}")

    # mc-spawn rc 4 (tab cap) and rc 8 (claim held) requeue planned without needs_check
    rj2["jobs"] = [rl_job("wB:pR4", "blocked", 6), rl_job("wB:pR8", "blocked", 6)]
    panes_b = [rl_pane("wB:pR4", "blocked", s_r4), rl_pane("wB:pR8", "blocked", s_r8)]
    items2 = {"items": [{"id": "v-rc4", "s": "running", "job": "wB:pR4"}, {"id": "v-rc8", "s": "partial", "job": "wB:pR8"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    r5 = go2(t_rl + 2400, {
        "MC_STALL_PANES": json.dumps(panes_b),
        "MC_STALL_POOL": json.dumps({"usable": 2, "total": 3, "earliestResetMs": None}),
        "MC_STALL_RC": json.dumps({"mc-spawn": [4, 8]}),
    })
    ok(any(len(c) > 4 and c[1:4] == ["set", "v-rc4", "planned"] and "mc-spawn rc 4" in c[4] and c[-2:] == ["--from", "running,partial"] for c in r5)
       and not any(len(c) > 4 and c[1:4] == ["set", "v-rc4", "partial"] for c in r5),
       f"mc-spawn rc 4 requeues planned without needs_check: {r5}")
    ok(any(len(c) > 4 and c[1:4] == ["set", "v-rc8", "planned"] and "mc-spawn rc 8" in c[4] and c[-2:] == ["--from", "partial"] for c in r5)
       and not any(len(c) > 4 and c[1:4] == ["set", "v-rc8", "partial"] for c in r5),
       f"mc-spawn rc 8 requeues planned with --from partial without needs_check: {r5}")

    # 8. Code-review round 1 e2e coverage:
    #   (a) --dry-run on 429-dead pane has zero side effects (no cmdlog, no fable-probe rewrite, no state change, no resume task)
    #   (b) MC_STALL_POOL="error" -> requeues with "Anthropic usage unavailable"
    #   (c) mc-spawn rc=1 after close -> needs_check with duration in minutes ("6m", not "0h")
    #   (d) mc set rc=3 (card moved) -> skips mc field ... until and skips requeue post
    s_dry = mk_rl_sess("dry.jsonl", "anthropic", "claude-fable-5-2", fable_err, 6 * 60)
    rj2["jobs"] = [rl_job("wB:pDRY", "blocked", 6)]
    items2 = {"items": [{"id": "v-dry", "s": "running", "job": "wB:pDRY"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        for pid, cid in (("wB:pDRY", "v-dry"), ("wB:pERR", "v-perr"), ("wB:pSP1", "v-sp1"), ("wB:pSP3", "v-sp3"), ("wB:pCAS", "v-cas")):
            f.write(json.dumps({"pane": pid, "card": cid, "label": "🤖 " + cid, "cwd": "/w/" + cid, "stack": "vertex", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    probe_before = open(probe_p).read()
    state_before = open(os.path.join(d2, "state.json")).read()
    resume_before = sorted(os.listdir(os.path.join(d2, "resume")))
    if os.path.exists(cmdlog2):
        os.remove(cmdlog2)
    rj2["jobsAt"] = rj2["generated"] = iso(t_rl + 2700 - 30)
    json.dump(rj2, open(os.path.join(d2, "running.json"), "w"))
    dry_env = {**os.environ, **env2, "MC_STALL_NOW": str(t_rl + 2700),
               "MC_STALL_PANES": json.dumps([rl_pane("wB:pDRY", "blocked", s_dry)]),
               "MC_STALL_POOL": json.dumps({"usable": 2, "total": 3, "earliestResetMs": None})}
    dry_p = subprocess.run([sys.executable, os.path.realpath(script_path), "--dry-run"], env=dry_env, capture_output=True, text=True, check=True)
    ok("would close+unlink -> resume (2/3 Claude account(s) usable)" in dry_p.stdout
       and not os.path.exists(cmdlog2)
       and open(probe_p).read() == probe_before
       and open(os.path.join(d2, "state.json")).read() == state_before
       and sorted(os.listdir(os.path.join(d2, "resume"))) == resume_before,
       f"429 --dry-run reports exact action with zero side effects: {dry_p.stdout}")

    s_pe = mk_rl_sess("pe.jsonl", "anthropic", "claude-opus-5-5", fable_err, 6 * 60)
    s_s1 = mk_rl_sess("s1.jsonl", "anthropic", "claude-opus-5-5", fable_err, 6 * 60 - 3300)
    s_cs = mk_rl_sess("cs.jsonl", "anthropic", "claude-opus-5-5", fable_err, 6 * 60)
    rj2["jobs"] = [rl_job("wB:pERR", "blocked", 6), rl_job("wB:pCAS", "blocked", 6)]
    items2 = {"items": [{"id": "v-perr", "s": "running", "job": "wB:pERR"}, {"id": "v-cas", "s": "running", "job": "wB:pCAS"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    r6 = go2(t_rl + 3000, {
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pERR", "blocked", s_pe), rl_pane("wB:pCAS", "blocked", s_cs)]),
        "MC_STALL_POOL": "error",
        "MC_STALL_RC": json.dumps({"mc set": [0, 3]}),
    })
    ok(any(len(c) > 4 and c[1:4] == ["set", "v-perr", "planned"] and "Anthropic usage unavailable" in c[4] for c in r6)
       and any(len(c) > 3 and c[1:4] == ["field", "v-perr", "until"] for c in r6),
       f"MC_STALL_POOL=error requeues with Anthropic usage unavailable: {r6}")
    ok(not any(len(c) > 3 and c[1:4] == ["field", "v-cas", "until"] for c in r6)
       and not any(c[0] == "post" and "v-cas" in c[1] for c in r6),
       f"mc set rc=3 (card moved) skips until stamp and Discord post: {r6}")

    rj2["jobs"] = [rl_job("wB:pSP1", "blocked", 6)]
    items2 = {"items": [{"id": "v-sp1", "s": "running", "job": "wB:pSP1"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    r7 = go2(t_rl + 3300, {
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pSP1", "blocked", s_s1)]),
        "MC_STALL_POOL": json.dumps({"usable": 2, "total": 3, "earliestResetMs": None}),
        "MC_STALL_RC": json.dumps({"mc-spawn": [1]}),
    })
    ok(any(len(c) > 4 and c[1:4] == ["set", "v-sp1", "partial"] and "auto-resume spawn failed (rc 1)" in c[4] for c in r7)
       and any(c[0] == "post" and "v-sp1" in c[1] and "idle 6m;" in c[1] for c in r7),
       f"mc-spawn rc=1 calls needs_check with minute duration: {r7}")

    rj2["jobs"] = [rl_job("wB:pSP3", "blocked", 6)]
    json.dump({"items": [{"id": "v-sp3", "s": "running", "job": "wB:pSP3"}]}, open(os.path.join(d2, "items.json"), "w"))
    r7b = go2(t_rl + 3400, {
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pSP3", "blocked", s_s1)]),
        "MC_STALL_POOL": json.dumps({"usable": 2, "total": 3, "earliestResetMs": None}),
        "MC_STALL_RC": json.dumps({"mc-spawn": [3]}),
    })
    ok(any(c[0].endswith("mc-spawn") and "v-sp3" in c for c in r7b) and not any(c[1:3] == ["set", "v-sp3"] for c in r7b),
       f"mc-spawn rc=3 (card stopped during the start) keeps the stop note: {r7b}")

    # resume_text() preserves Repo:, emits Resume-Worktree:, and unwraps chained Original task file:
    orig_tf = os.path.join(d2, "orig-task.md")
    with open(orig_tf, "w") as f:
        f.write("# Task\nFlow: short\nRepo: ~/Github/tools/omp-discord-bot\n")
    rt1 = mod.resume_text({"id": "c-chain", "task": orig_tf}, {"id": "wB:pC1", "cwd": "/tmp/omp-discord-bot-wt-foo"},
                      {"cwd": "/tmp/omp-discord-bot-wt-foo", "task": orig_tf}, 600, "429", [])
    ok("Flow: short" in rt1 and "Repo: ~/Github/tools/omp-discord-bot" in rt1
       and "Resume-Worktree: /tmp/omp-discord-bot-wt-foo" in rt1
       and f"Original task file: `{orig_tf}`" in rt1,
       f"resume_text preserves Flow/Repo/Resume-Worktree/Original task: {rt1}")
    rt1_path = os.path.join(d2, "resume-1.md")
    with open(rt1_path, "w") as f:
        f.write(rt1)
    rt2 = mod.resume_text({"id": "c-chain", "task": rt1_path}, {"id": "wB:pC2", "cwd": "/tmp/omp-discord-bot-wt-foo"},
                      {"cwd": "/tmp/omp-discord-bot-wt-foo", "task": rt1_path}, 600, "429", [])
    ok(f"Original task file: `{orig_tf}`" in rt2 and rt1_path not in rt2
       and "Repo: ~/Github/tools/omp-discord-bot" in rt2
       and "Resume-Worktree: /tmp/omp-discord-bot-wt-foo" in rt2,
       f"2nd resume_text unwraps chained Original task file: {rt2}")

    # ---- Transient provider staging error recovery tests (card fix-stalling-agy-stage-and-boat-128) ----
    stage_err = "Could not stage the isolated Antigravity CLI account credentials"
    ok(mod.mc_panes.is_transient_staging_error(stage_err), "mc_panes recognizes Antigravity staging error as transient")
    ok(mod.mc_panes.is_transient_staging_error("Failed to acquire native file lock for /tmp/x.lock"),
       "mc_panes recognizes lock acquisition error as transient")
    for real_auth in (
        "Antigravity CLI requires sign-in. Run /login antigravity-cli.",
        "Antigravity CLI credential data is not valid JSON; sign in again",
        "Antigravity CLI credentials must be refreshed before use",
        "HTTP 401 unauthorized_client",
        "403 forbidden invalid_grant",
    ):
        ok(not mod.mc_panes.is_transient_staging_error(real_auth), f"real auth error excluded from transient staging: {real_auth}")

    s_st_auth = mk_rl_sess("st-auth.jsonl", "antigravity-cli", "gemini-4-neon",
                           "Antigravity CLI requires sign-in. Run /login antigravity-cli.", 10 * 60)
    ok(mod.mc_panes.session_transient_error(s_st_auth) is None and mod.mc_panes.session_verdict(s_st_auth) is None,
       "real Antigravity sign-in error stays suppressed as SIGNIN_ERROR")

    s_st_ok = mk_rl_sess("st-ok.jsonl", "antigravity-cli", "gemini-4-neon", stage_err, 3 * 60)
    tr_parsed = mod.mc_panes.session_transient_error(s_st_ok)
    ok(tr_parsed is not None and tr_parsed.get("kind") == "transient-staging"
       and mod.mc_panes.session_verdict(s_st_ok) is not None,
       f"staging error parsed as transient-staging and not suppressed by SIGNIN_ERROR: {tr_parsed}")
    dp_msg = mod.mc_panes.dead_pane(rl_pane("wB:pST0", "idle", s_st_ok), now=t_rl)
    ok(dp_msg is not None and "Could not stage" in dp_msg, f"dead_pane detects transient staging error after 2m: {dp_msg}")

    # Auto-recover 3+ times in 6 h (not abandoned after 2 stalls), without touching Fable probe or Anthropic usage cache,
    # then cap cleanly at MAX_TRANSIENT_HEALS + 1 (6th hit -> needs_check).
    probe_before_st = open(probe_p).read()
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        for idx in range(1, 7):
            f.write(json.dumps({"pane": f"wB:pST{idx}", "card": "v-stage", "label": "🤖 v-stage",
                                "cwd": "/w/v-stage", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
        f.write(json.dumps({"pane": "wB:pSTQ", "card": "v-stage-q", "label": "🤖 v-stage-q",
                            "cwd": "/w/v-stage-q", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
        f.write(json.dumps({"pane": "wB:pSTAUTH", "card": "v-stage-auth", "label": "🤖 v-stage-auth",
                            "cwd": "/w/v-stage-auth", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")

    for idx in range(1, 6):
        now_i = t_rl + 3600 + idx * 180
        s_i = mk_rl_sess(f"st-{idx}.jsonl", "antigravity-cli", "gemini-4-neon", stage_err, 3 * 60 - (now_i - t_rl))
        rj2["jobs"] = [rl_job(f"wB:pST{idx}", "idle", 3)]
        items2 = {"items": [{"id": "v-stage", "s": "running", "job": f"wB:pST{idx}"}]}
        json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
        cmds_i = go2(now_i, {"MC_STALL_PANES": json.dumps([rl_pane(f"wB:pST{idx}", "idle", s_i)])})
        ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", f"wB:pST{idx}"] for c in cmds_i)
           and any(c[0].endswith("/mc-spawn") and "--card" in c and "v-stage" in c for c in cmds_i)
           and not any(c[0].endswith("/omp") and "invalidate" in c for c in cmds_i),
           f"transient staging heal #{idx}/5 auto-resumes without Anthropic invalidation: {cmds_i}")
    ok(open(probe_p).read() == probe_before_st, "transient staging heals do not mutate fable-probe.json")

    # 6th hit within 6 h hits MAX_TRANSIENT_HEALS (5) -> closes pane and sets needs_check
    now_6 = t_rl + 3600 + 6 * 180
    s_6 = mk_rl_sess("st-6.jsonl", "antigravity-cli", "gemini-4-neon", stage_err, 3 * 60 - (now_6 - t_rl))
    rj2["jobs"] = [rl_job("wB:pST6", "idle", 3)]
    items2 = {"items": [{"id": "v-stage", "s": "running", "job": "wB:pST6"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_6 = go2(now_6, {"MC_STALL_PANES": json.dumps([rl_pane("wB:pST6", "idle", s_6)])})
    ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pST6"] for c in cmds_6)
       and any(len(c) > 4 and c[1:4] == ["set", "v-stage", "partial"] and "6 transient staging errors" in c[4] for c in cmds_6)
       and not any(c[0].endswith("/mc-spawn") for c in cmds_6),
       f"6th transient staging error hits cap and marks needs_check: {cmds_6}")

    # Partial card with owner q/action: closes dead staging pane, unlinks job, keeps owner step (no mc-spawn)
    now_q = now_6 + 180
    s_q = mk_rl_sess("st-q.jsonl", "antigravity-cli", "gemini-4-neon", stage_err, 3 * 60 - (now_q - t_rl))
    s_auth2 = mk_rl_sess("st-auth2.jsonl", "antigravity-cli", "gemini-4-neon",
                         "Antigravity CLI requires sign-in. Run /login antigravity-cli.", 3 * 60 - (now_q - t_rl))
    rj2["jobs"] = [{**rl_job("wB:pSTQ", "idle", 3), "active": iso(now_q - 3 * 60)}, {**rl_job("wB:pSTAUTH", "idle", 3), "active": iso(now_q - 3 * 60)}]
    items2 = {"items": [
        {"id": "v-stage-q", "s": "partial", "job": "wB:pSTQ", "q": "https://discord.com/channels/1/2/3", "action": "pick option"},
        {"id": "v-stage-auth", "s": "running", "job": "wB:pSTAUTH"},
    ]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_q = go2(now_q, {"MC_STALL_PANES": json.dumps([
        rl_pane("wB:pSTQ", "idle", s_q),
        rl_pane("wB:pSTAUTH", "idle", s_auth2),
    ])})
    ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pSTQ"] for c in cmds_q)
       and any(len(c) > 3 and c[1:4] == ["field", "v-stage-q", "job"] for c in cmds_q)
       and not any(c[0].endswith("/mc-spawn") for c in cmds_q)
       and not any("wB:pSTAUTH" in " ".join(map(str, c)) for c in cmds_q),
       f"partial w/ owner step closes pane & keeps step; real sign-in error left untouched: {cmds_q}")

    # Exercise combined auth-exclusion strings (matching both TRANSIENT_STAGING_ERR and auth exclusions)
    ok(mod.mc_panes.is_transient_staging_error("Failed to acquire file lock for /tmp/x"),
       "mc_panes recognizes non-native 'Failed to acquire file lock' wording")
    for combined_auth in (
        "Could not stage the isolated Antigravity CLI account credentials: invalid_grant",
        "401 unauthorized: Failed to acquire native file lock",
        "Failed to acquire file lock; sign in again",
    ):
        ok(not mod.mc_panes.is_transient_staging_error(combined_auth),
           f"combined staging+auth error rejected by exclusion regex: {combined_auth}")

    # < 2 min quiet threshold does not trigger transient recovery
    now_short = now_q + 60
    s_short = mk_rl_sess("st-short.jsonl", "antigravity-cli", "gemini-4-neon", stage_err, 60 - (now_short - t_rl))
    rj2["jobs"] = [{**rl_job("wB:pSTSHORT", "idle", 1), "active": iso(now_short - 60)}]
    items2 = {"items": [{"id": "v-stage-short", "s": "running", "job": "wB:pSTSHORT"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_short = go2(now_short, {"MC_STALL_PANES": json.dumps([rl_pane("wB:pSTSHORT", "idle", s_short)])})
    ok(not cmds_short, f"staging error < 2 min quiet waits before recovery: {cmds_short}")

    # Owner-stopped/paused partial card (STOP_NOTE_MARKERS): closes dead staging pane, unlinks job, does NOT auto-resume
    now_stop = now_short + 180
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pSTSTOP", "card": "v-stage-stop", "label": "🤖 v-stage-stop",
                            "cwd": "/w/v-stage-stop", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    s_stop = mk_rl_sess("st-stop.jsonl", "antigravity-cli", "gemini-4-neon", stage_err, 3 * 60 - (now_stop - t_rl))
    rj2["jobs"] = [{**rl_job("wB:pSTSTOP", "idle", 3), "active": iso(now_stop - 3 * 60)}]
    items2 = {"items": [{"id": "v-stage-stop", "s": "partial", "job": "wB:pSTSTOP", "n": "⏸️ Paused by owner until tomorrow"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    if os.path.exists(cmdlog2):
        os.remove(cmdlog2)
    rj2["jobsAt"] = rj2["generated"] = iso(now_stop - 30)
    json.dump(rj2, open(os.path.join(d2, "running.json"), "w"))
    dry_st = subprocess.run(
        [sys.executable, os.path.realpath(script_path), "--dry-run"],
        env={**os.environ, **env2, "MC_STALL_NOW": str(now_stop),
             "MC_STALL_PANES": json.dumps([rl_pane("wB:pSTSTOP", "idle", s_stop)])},
        capture_output=True, text=True, check=True,
    )
    ok("keep partial stop/owner state" in dry_st.stdout and not os.path.exists(cmdlog2),
       f"staging --dry-run keeps paused partial card with zero side effects: {dry_st.stdout}")
    cmds_stop = go2(now_stop, {"MC_STALL_PANES": json.dumps([rl_pane("wB:pSTSTOP", "idle", s_stop)])})
    ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pSTSTOP"] for c in cmds_stop)
       and any(len(c) > 3 and c[1:4] == ["field", "v-stage-stop", "job"] for c in cmds_stop)
       and not any(c[0].endswith("/mc-spawn") for c in cmds_stop),
       f"paused partial card closes dead staging pane & unlinks job without re-spawning: {cmds_stop}")

    # ---- Antigravity disabled-account / ToS auto-switch tests (card ag-disabled-fallback-anthropic) ----
    ag_tos_err = '403 {"error":{"message":"This service has been disabled in this account for violation of Terms of Service"}}'
    ag_tmp_err = "Error: account temporarily disabled"
    ok(mod.mc_panes.is_antigravity_disabled_error(ag_tos_err, "antigravity-cli", "gemini-4-neon"),
       "mc_panes matches 403 Antigravity ToS disabled error")
    ok(mod.mc_panes.is_antigravity_disabled_error(ag_tmp_err, "google-antigravity", "gemini-4-neon"),
       "mc_panes matches account temporarily disabled on google-antigravity")
    ok(not mod.mc_panes.is_antigravity_disabled_error(ag_tos_err, "anthropic", "claude-opus-5-5"),
       "mc_panes excludes non-Antigravity provider from ag-disabled matcher")
    ok(mod.mc_panes.is_antigravity_disabled_error(ag_tos_err, None, "antigravity-cli"),
       "mc_panes matches bare antigravity-cli provider passed via model")
    ok(not mod.mc_panes.is_antigravity_disabled_error(ag_tos_err, None, None),
       "mc_panes rejects providerless/modelless disabled error (fail-closed)")
    ok(not mod.mc_panes.is_antigravity_disabled_error("Antigravity CLI requires sign-in. Run /login antigravity-cli.",
                                                  "antigravity-cli", "gemini-4-neon"),
       "mc_panes excludes real Antigravity sign-in error from ag-disabled matcher")
    s_agd_none = mk_rl_sess("agd-none.jsonl", None, None, ag_tos_err, 3 * 60)
    ok(mod.mc_panes.session_antigravity_disabled(s_agd_none) is None,
       "session_antigravity_disabled returns None when provider and model are both missing")

    now_agd = now_stop + 300
    s_agd = mk_rl_sess("agd-tos.jsonl", "antigravity-cli", "gemini-4-neon", ag_tos_err, 3 * 60 - (now_agd - t_rl))
    agd_parsed = mod.mc_panes.session_antigravity_disabled(s_agd)
    ok(agd_parsed is not None and agd_parsed.get("kind") == "antigravity-disabled"
       and agd_parsed.get("fallbackModel") == "anthropic/claude-opus-5-5"
       and mod.mc_panes.session_verdict(s_agd) is not None,
       f"403 Antigravity ToS error bypasses SIGNIN_ERROR and parses as antigravity-disabled: {agd_parsed}")
    dp_agd = mod.mc_panes.dead_pane(rl_pane("wB:pAGD", "idle", s_agd), now=now_agd)
    ok(dp_agd is not None and "disabled in this account" in dp_agd,
       f"dead_pane detects Antigravity disabled-account session after 2m: {dp_agd}")

    # Standalone exit-0 ToS banner emitted with stopReason="stop" + trailing credential_pin (card ux-audit-d)
    tos_banner = "\n⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n"
    def mk_stop_tos_sess(name, msg_obj, extra_lines=(), age_s=180):
        p = os.path.join(d2, name)
        with open(p, "w") as f:
            f.write(json.dumps({"type": "message", "message": msg_obj}) + "\n")
            for ex in extra_lines:
                f.write(json.dumps(ex) + "\n")
        os.utime(p, (now_agd - age_s, now_agd - age_s))
        return p

    s_stop_tos = mk_stop_tos_sess(
        "agd-stop-tos.jsonl",
        {"role": "assistant", "api": "antigravity-acp", "provider": "antigravity-cli", "model": "gemini-4-neon",
         "stopReason": "stop", "content": [{"type": "text", "text": tos_banner}]},
        extra_lines=[{"type": "credential_pin", "provider": "antigravity-cli", "hash": "deadbeef"}],
    )
    agd_stop = mod.mc_panes.session_antigravity_disabled(s_stop_tos)
    ok(agd_stop is not None and agd_stop.get("kind") == "antigravity-disabled"
       and agd_stop.get("provider") == "antigravity-cli" and agd_stop.get("model") == "gemini-4-neon"
       and mod.mc_panes.dead_pane(rl_pane("wB:pAGDSTOP", "idle", s_stop_tos), now=now_agd) is not None,
       f"stopReason=stop standalone Antigravity ToS banner + credential_pin detected: {agd_stop}")

    s_acp_bare = mk_stop_tos_sess(
        "agd-acp-bare.jsonl",
        {"role": "assistant", "api": "antigravity-acp", "model": "gemini-4-neon",
         "stopReason": "stop", "content": [{"type": "text", "text": tos_banner}]},
    )
    agd_acp = mod.mc_panes.session_antigravity_disabled(s_acp_bare)
    ok(agd_acp is not None and agd_acp.get("provider") == "antigravity-cli",
       f"stopReason=stop with api=antigravity-acp and bare model detected: {agd_acp}")

    s_err_body = mk_stop_tos_sess(
        "agd-err-body.jsonl",
        {"role": "assistant", "api": "antigravity-acp", "provider": "antigravity-cli", "model": "gemini-4-neon",
         "stopReason": "error", "errorMessage": "request failed", "content": [{"type": "text", "text": tos_banner}]},
    )
    ok(mod.mc_panes.session_antigravity_disabled(s_err_body) is not None,
       "stopReason=error with generic errorMessage falls back to standalone ToS body")

    s_stop_prose = mk_stop_tos_sess(
        "agd-stop-prose.jsonl",
        {"role": "assistant", "api": "antigravity-acp", "provider": "antigravity-cli", "model": "gemini-4-neon",
         "stopReason": "stop", "content": [{"type": "text", "text": "Users saw: " + tos_banner.strip()}]},
    )
    ok(mod.mc_panes.session_antigravity_disabled(s_stop_prose) is None,
       "stopReason=stop prose discussing ToS is not flagged as ag-disabled")

    s_stop_tool = mk_stop_tos_sess(
        "agd-stop-tool.jsonl",
        {"role": "assistant", "api": "antigravity-acp", "provider": "antigravity-cli", "model": "gemini-4-neon",
         "stopReason": "stop", "content": [{"type": "text", "text": tos_banner}, {"type": "toolCall", "name": "bash"}]},
    )
    ok(mod.mc_panes.session_antigravity_disabled(s_stop_tool) is None,
       "stopReason=stop turn with toolCall is not flagged as standalone ToS")

    s_stop_anth = mk_stop_tos_sess(
        "agd-stop-anth.jsonl",
        {"role": "assistant", "provider": "anthropic", "model": "claude-opus-5-5",
         "stopReason": "stop", "content": [{"type": "text", "text": tos_banner}]},
    )
    ok(mod.mc_panes.session_antigravity_disabled(s_stop_anth) is None,
       "non-Antigravity provider with ToS text is not flagged as ag-disabled")

    # End-to-end stallheal recovery for stopReason="stop" standalone ToS pane (card ux-audit-d)
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pAGDSTOP", "card": "v-agstop", "label": "🤖 v-agstop",
                            "cwd": "/w/v-agstop", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    rj2["jobs"] = [{**rl_job("wB:pAGDSTOP", "idle", 3), "active": iso(now_agd - 3 * 60)}]
    items2 = {"items": [{"id": "v-agstop", "s": "running", "job": "wB:pAGDSTOP", "model": "antigravity-cli/gemini-4-neon"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    rj2["jobsAt"] = rj2["generated"] = iso(now_agd - 30)
    json.dump(rj2, open(os.path.join(d2, "running.json"), "w"))
    cmds_agstop = go2(now_agd, {
        "MC_STALL_POOL": json.dumps({"usable": 1, "total": 2, "earliestResetMs": None}),
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pAGDSTOP", "idle", s_stop_tos)]),
    })
    spawn_agstop = next((c for c in cmds_agstop if c[0].endswith("/mc-spawn")), None)
    ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pAGDSTOP"] for c in cmds_agstop)
       and any(len(c) > 4 and c[1:5] == ["field", "v-agstop", "model", "anthropic/claude-opus-5-5"] for c in cmds_agstop)
       and spawn_agstop is not None and "--model" in spawn_agstop
       and spawn_agstop[spawn_agstop.index("--model") + 1] == "anthropic/claude-opus-5-5",
       f"end-to-end stallheal recovers stopReason=stop standalone ToS pane to anthropic/claude-opus-5-5: {cmds_agstop}")

    # End-to-end: usable Anthropic quota -> flags hit, switches card model & respawns with --model anthropic/claude-opus-5-5
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pAGD1", "card": "v-agdis", "label": "🤖 v-agdis",
                            "cwd": "/w/v-agdis", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    rj2["jobs"] = [{**rl_job("wB:pAGD1", "idle", 3), "active": iso(now_agd - 3 * 60)}]
    items2 = {"items": [{"id": "v-agdis", "s": "running", "job": "wB:pAGD1", "model": "antigravity-cli/gemini-4-neon"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    if os.path.exists(cmdlog2):
        os.remove(cmdlog2)
    rj2["jobsAt"] = rj2["generated"] = iso(now_agd - 30)
    json.dump(rj2, open(os.path.join(d2, "running.json"), "w"))
    dry_agd = subprocess.run(
        [sys.executable, os.path.realpath(script_path), "--dry-run"],
        env={**os.environ, **env2, "MC_STALL_NOW": str(now_agd),
             "MC_STALL_POOL": json.dumps({"usable": 1, "total": 2, "earliestResetMs": None}),
             "MC_STALL_PANES": json.dumps([rl_pane("wB:pAGD1", "idle", s_agd)])},
        capture_output=True, text=True, check=True,
    )
    ok("switch to anthropic/claude-opus-5-5" in dry_agd.stdout and not os.path.exists(cmdlog2),
       f"ag-disabled --dry-run plans switch to anthropic/claude-opus-5-5 with zero side effects: {dry_agd.stdout}")

    probe_before_agd = open(probe_p).read()
    cmds_agd = go2(now_agd, {
        "MC_STALL_POOL": json.dumps({"usable": 1, "total": 2, "earliestResetMs": None}),
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pAGD1", "idle", s_agd)]),
    })
    st_agd = json.load(open(os.path.join(d2, "state.json")))
    flag_agd = (st_agd.get("ag_disabled_flags") or {}).get("v-agdis") or {}
    spawn_agd = next((c for c in cmds_agd if c[0].endswith("/mc-spawn")), None)
    ok(flag_agd.get("pane") == "wB:pAGD1" and flag_agd.get("switchedTo") == "anthropic/claude-opus-5-5"
       and any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pAGD1"] for c in cmds_agd)
       and any(len(c) > 4 and c[1:5] == ["field", "v-agdis", "model", "anthropic/claude-opus-5-5"] for c in cmds_agd)
       and spawn_agd is not None and "--model" in spawn_agd
       and spawn_agd[spawn_agd.index("--model") + 1] == "anthropic/claude-opus-5-5"
       and not any(c[1:3] == ["usage", "invalidate"] for c in cmds_agd),
       f"ag-disabled heal flags hit, switches model, and spawns with --model anthropic/claude-opus-5-5: {cmds_agd}, flag={flag_agd}")
    ok(open(probe_p).read() == probe_before_agd, "ag-disabled heal does not mutate fable-probe.json")

    # End-to-end: Anthropic quota exhausted (0/2 usable) -> flags hit, closes pane, requeues planned without switching model
    now_agd2 = now_agd + 300
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pAGD2", "card": "v-agdis-noq", "label": "🤖 v-agdis-noq",
                            "cwd": "/w/v-agdis-noq", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    s_agd2 = mk_rl_sess("agd-noq.jsonl", "antigravity-cli", "gemini-4-neon", ag_tmp_err, 3 * 60 - (now_agd2 - t_rl))
    rj2["jobs"] = [{**rl_job("wB:pAGD2", "idle", 3), "active": iso(now_agd2 - 3 * 60)}]
    items2 = {"items": [{"id": "v-agdis-noq", "s": "running", "job": "wB:pAGD2", "model": "antigravity-cli/gemini-4-neon"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_agd2 = go2(now_agd2, {
        "MC_STALL_POOL": json.dumps({"usable": 0, "total": 2, "earliestResetMs": int((now_agd2 + 3600) * 1000)}),
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pAGD2", "idle", s_agd2)]),
    })
    st_agd2 = json.load(open(os.path.join(d2, "state.json")))
    flag_agd2 = (st_agd2.get("ag_disabled_flags") or {}).get("v-agdis-noq") or {}
    ok(flag_agd2.get("pane") == "wB:pAGD2" and "switchedTo" not in flag_agd2
       and any(len(c) > 3 and c[1:4] == ["set", "v-agdis-noq", "planned"] for c in cmds_agd2)
       and any(len(c) > 3 and c[1:4] == ["field", "v-agdis-noq", "until"] for c in cmds_agd2)
       and not any(len(c) > 3 and c[1:4] == ["field", "v-agdis-noq", "model"] for c in cmds_agd2)
       and not any(c[0].endswith("/mc-spawn") for c in cmds_agd2),
       f"ag-disabled with exhausted Anthropic quota flags hit and requeues without switching model: {cmds_agd2}, flag={flag_agd2}")

    # End-to-end: partial card with owner action/stop marker -> flags hit, closes dead pane & unlinks job without respawning
    now_agd3 = now_agd2 + 300
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pAGD3", "card": "v-agdis-stop", "label": "🤖 v-agdis-stop",
                            "cwd": "/w/v-agdis-stop", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    s_agd3 = mk_rl_sess("agd-stop.jsonl", "antigravity-cli", "gemini-4-neon", ag_tos_err, 3 * 60 - (now_agd3 - t_rl))
    rj2["jobs"] = [{**rl_job("wB:pAGD3", "idle", 3), "active": iso(now_agd3 - 3 * 60)}]
    items2 = {"items": [{"id": "v-agdis-stop", "s": "partial", "job": "wB:pAGD3", "n": "⏸️ Paused by owner"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_agd3 = go2(now_agd3, {
        "MC_STALL_POOL": json.dumps({"usable": 1, "total": 2, "earliestResetMs": None}),
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pAGD3", "idle", s_agd3)]),
    })
    ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pAGD3"] for c in cmds_agd3)
       and any(len(c) > 3 and c[1:4] == ["field", "v-agdis-stop", "job"] for c in cmds_agd3)
       and not any(c[0].endswith("/mc-spawn") for c in cmds_agd3),
       f"paused partial card on ag-disabled closes pane & unlinks job without respawning: {cmds_agd3}")

    # mc-spawn rc=1 failure must NOT claim switchedTo or write card model field
    now_agd4 = now_agd3 + 300
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pAGD4", "card": "v-agdis-fail", "label": "🤖 v-agdis-fail",
                            "cwd": "/w/v-agdis-fail", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    s_agd4 = mk_rl_sess("agd-fail.jsonl", "antigravity-cli", "gemini-4-neon", ag_tos_err, 3 * 60 - (now_agd4 - t_rl))
    rj2["jobs"] = [{**rl_job("wB:pAGD4", "idle", 3), "active": iso(now_agd4 - 3 * 60)}]
    items2 = {"items": [{"id": "v-agdis-fail", "s": "running", "job": "wB:pAGD4", "model": "antigravity-cli/gemini-4-neon"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_agd4 = go2(now_agd4, {
        "MC_STALL_POOL": json.dumps({"usable": 1, "total": 2, "earliestResetMs": None}),
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pAGD4", "idle", s_agd4)]),
        "MC_STALL_RC": json.dumps({"mc-spawn": [1]}),
    })
    st_agd4 = json.load(open(os.path.join(d2, "state.json")))
    flag_agd4 = (st_agd4.get("ag_disabled_flags") or {}).get("v-agdis-fail") or {}
    ok("switchedTo" not in flag_agd4
       and not any(len(c) > 3 and c[1:4] == ["field", "v-agdis-fail", "model"] for c in cmds_agd4)
       and any(len(c) > 3 and c[1:4] == ["set", "v-agdis-fail", "partial"] for c in cmds_agd4),
       f"ag-disabled spawn rc=1 marks needs_check without falsely recording switchedTo/model: {cmds_agd4}, flag={flag_agd4}")

    # Cap enforcement: MAX_AG_DISABLED_HEALS (3) already recorded -> 4th hit closes pane and marks needs_check
    now_agd5 = now_agd4 + 300
    st_cap = json.load(open(os.path.join(d2, "state.json")))
    st_cap.setdefault("ag_disabled_heals", {})["v-agdis-cap"] = [now_agd5 - 1200, now_agd5 - 900, now_agd5 - 600]
    json.dump(st_cap, open(os.path.join(d2, "state.json"), "w"))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pAGD5", "card": "v-agdis-cap", "label": "🤖 v-agdis-cap",
                            "cwd": "/w/v-agdis-cap", "stack": "meta-dev", "tsMs": int((t_rl - 3600) * 1000)}) + "\n")
    s_agd5 = mk_rl_sess("agd-cap.jsonl", "antigravity-cli", "gemini-4-neon", ag_tos_err, 3 * 60 - (now_agd5 - t_rl))
    rj2["jobs"] = [{**rl_job("wB:pAGD5", "idle", 3), "active": iso(now_agd5 - 3 * 60)}]
    items2 = {"items": [{"id": "v-agdis-cap", "s": "running", "job": "wB:pAGD5", "model": "antigravity-cli/gemini-4-neon"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_agd5 = go2(now_agd5, {
        "MC_STALL_POOL": json.dumps({"usable": 1, "total": 2, "earliestResetMs": None}),
        "MC_STALL_PANES": json.dumps([rl_pane("wB:pAGD5", "idle", s_agd5)]),
    })
    ok(any(len(c) > 4 and c[1:4] == ["set", "v-agdis-cap", "partial"] and "4 Antigravity disabled hits" in c[4] for c in cmds_agd5)
       and not any(c[0].endswith("/mc-spawn") for c in cmds_agd5),
       f"4th ag-disabled hit hits cap and marks needs_check: {cmds_agd5}")

    # ---- Disk headroom admission & crashed-to-shell zombie pane tests (card job-stall-sigbus-zombie-pane-audit) ----
    crit_disk = {"level": "critical", "ok": False, "warn": True, "freeGib": 9.5, "totalGib": 600.0,
                 "usedPct": 98.4, "btrfsUnallocGib": 2.0, "reason": "free 9.5 GiB < 12.0 GiB", "guardDisabled": False}
    ok_disk = {"level": "ok", "ok": True, "warn": False, "freeGib": 80.0, "totalGib": 600.0,
               "usedPct": 86.7, "btrfsUnallocGib": 20.0, "reason": None, "guardDisabled": False}
    ok((mod.admission({"id": "a", "t": "UI fix"}, evening, lo, disk=crit_disk) or "").startswith("rig disk low"),
       "admission blocks regular card when rig disk is critical")
    ok(mod.admission({"id": "rig-disk-clean", "t": "Free space"}, evening, lo, disk=crit_disk) is None,
       "admission allows rig-disk-* cleanup card even when rig disk is critical")
    ok(mod.admission({"id": "a", "t": "UI fix"}, evening, lo, disk=ok_disk) is None,
       "admission allows regular card when rig disk is ok")

    vis_dir = os.path.join(d2, "visuals")
    now_cr = now_agd5 + 600
    # 1. Zombie working pane with SIGBUS tail -> closes pane & auto-resumes with crash reason
    s_cr1 = os.path.join(d2, "cr1.jsonl")
    with open(s_cr1, "w") as f:
        f.write(json.dumps({"type": "session", "timestamp": iso(now_cr - 600)}) + "\n")
        f.write(json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": []}}) + "\n")
    os.utime(s_cr1, (now_cr - 180, now_cr - 180))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pCR1", "card": "c-sigbus-1", "label": "🤖 c-sigbus-1",
                            "cwd": "/w/c-sigbus-1", "stack": "meta-dev", "tsMs": int((now_cr - 600) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pCR1", "tab": "tCR1", "tabLabel": "🤖 c-sigbus-1", "status": "working",
        "turn": "tool", "started": iso(now_cr - 600), "active": iso(now_cr - 180),
        "cwd": "/w/c-sigbus-1", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-sigbus-1", "s": "running", "job": "wB:pCR1"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    pi_cr1 = {"wB:pCR1": {"shell_pid": 4100, "foreground_processes": [{"pid": 4100, "name": "bash", "argv": ["/usr/bin/bash"]}]}}
    tail_cr1 = {"wB:pCR1": "Bus error (core dumped)\n[jeff@rig]$ "}
    cmds_cr1 = go2(now_cr, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pCR1", "agent": "omp", "agent_status": "working",
                                       "agent_session": {"kind": "path", "value": s_cr1}, "terminal_title": "π c-sigbus-1"}]),
        "MC_STALL_PI": json.dumps(pi_cr1),
        "MC_STALL_TAIL": json.dumps(tail_cr1),
        "MC_STALL_VISUAL_DIR": vis_dir,
    })
    ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pCR1"] for c in cmds_cr1)
       and any(len(c) > 3 and c[1:4] == ["field", "c-sigbus-1", "job"] for c in cmds_cr1)
       and any(c[0].endswith("/mc-spawn") and "--no-worktree" in c for c in cmds_cr1)
       and any(c[0] == "post" and "SIGBUS" in c[1] for c in cmds_cr1),
       f"zombie working SIGBUS pane closes and auto-resumes: {cmds_cr1}")

    # 2. Healthy pane with omp in foreground -> ignored
    now_cr2 = now_cr + 60
    rj2["jobs"] = [{
        "id": "wB:pCR_OK", "tab": "tCROK", "tabLabel": "🤖 c-ok", "status": "working",
        "turn": "tool", "started": iso(now_cr2 - 600), "active": iso(now_cr2 - 180),
        "cwd": "/w/c-ok", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-ok", "s": "running", "job": "wB:pCR_OK"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_cr_ok = go2(now_cr2, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pCR_OK", "agent": "omp", "agent_status": "working",
                                       "agent_session": {"kind": "path", "value": s_cr1}, "terminal_title": "π c-ok"}]),
        "MC_STALL_PI": json.dumps({"wB:pCR_OK": {"shell_pid": 4200, "foreground_processes": [{"pid": 4201, "name": "omp", "argv": ["omp"]}]}}),
        "MC_STALL_TAIL": json.dumps({"wB:pCR_OK": "Bus error (core dumped)"}),
    })
    ok(not cmds_cr_ok, f"healthy omp pane is ignored even if old SIGBUS text in scrollback: {cmds_cr_ok}")

    # 3. Crash storm: second distinct card hits SIGBUS within 15 min -> closes pane & escalates ask + PNG, no spawn
    now_cr3 = now_cr2 + 120
    os.utime(s_cr1, (now_cr3 - 180, now_cr3 - 180))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pCR2", "card": "c-sigbus-2", "label": "🤖 c-sigbus-2",
                            "cwd": "/w/c-sigbus-2", "stack": "meta-dev", "tsMs": int((now_cr3 - 600) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pCR2", "tab": "tCR2", "tabLabel": "🤖 c-sigbus-2", "status": "working",
        "turn": "tool", "started": iso(now_cr3 - 600), "active": iso(now_cr3 - 180),
        "cwd": "/w/c-sigbus-2", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-sigbus-2", "s": "running", "job": "wB:pCR2"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_storm = go2(now_cr3, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pCR2", "agent": "omp", "agent_status": "working",
                                       "agent_session": {"kind": "path", "value": s_cr1}, "terminal_title": "π c-sigbus-2"}]),
        "MC_STALL_PI": json.dumps({"wB:pCR2": {"shell_pid": 4300, "foreground_processes": [{"pid": 4300, "name": "bash", "argv": ["bash"]}]}}),
        "MC_STALL_TAIL": json.dumps({"wB:pCR2": "Bus error (core dumped)"}),
        "MC_STALL_VISUAL_DIR": vis_dir,
    })
    ask_storm = next((json.loads(c[1]) for c in cmds_storm if c[0] == "post-ask"), None)
    _ask_m = re.search(r"```ask\s*\n([\s\S]*?)\n```", (ask_storm or {}).get("text", ""))
    _ask_json = json.loads(_ask_m.group(1)) if _ask_m else {}
    _ask_qs = _ask_json.get("questions") if isinstance(_ask_json, dict) else None
    ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pCR2"] for c in cmds_storm)
       and not any(c[0].endswith("/mc-spawn") for c in cmds_storm)
       and ask_storm is not None and ask_storm.get("card") == "c-sigbus-2"
       and isinstance(_ask_qs, list) and len(_ask_qs) == 1
       and len(str(_ask_qs[0].get("id") or "")) <= 40
       and len(_ask_qs[0].get("options") or []) >= 2
       and _ask_qs[0].get("gate") == "owner-fact"
       and "crash storm" in ask_storm.get("text", ""),
       f"2nd distinct SIGBUS card within 15 min triggers valid ask schema + card binding without spawning: {cmds_storm}")
    if shutil.which("rsvg-convert"):
        ok(bool(ask_storm and ask_storm.get("files") and os.path.isfile(ask_storm["files"][0])),
           f"crash escalation attaches dark PNG in VISUAL_DIR: {ask_storm}")
    # 4. Retry cap (3rd non-SIGBUS crash within 6 h) -> closes pane, escalates ask+PNG, sets partial, no spawn
    now_cr4 = now_cr3 + 2000
    os.utime(s_cr1, (now_cr4 - 180, now_cr4 - 180))
    st_cr = json.load(open(os.path.join(d2, "state.json")))
    st_cr.setdefault("crash_heals", {})["c-cap-3"] = [now_cr4 - 900, now_cr4 - 500]
    json.dump(st_cr, open(os.path.join(d2, "state.json"), "w"))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pCR3", "card": "c-cap-3", "label": "🤖 c-cap-3",
                            "cwd": "/w/c-cap-3", "stack": "meta-dev", "tsMs": int((now_cr4 - 600) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pCR3", "tab": "tCR3", "tabLabel": "🤖 c-cap-3", "status": "working",
        "turn": "tool", "started": iso(now_cr4 - 600), "active": iso(now_cr4 - 180),
        "cwd": "/w/c-cap-3", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-cap-3", "s": "running", "job": "wB:pCR3"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_cap = go2(now_cr4, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pCR3", "agent": "omp", "agent_status": "working",
                                       "agent_session": {"kind": "path", "value": s_cr1}, "terminal_title": "π c-cap-3"}]),
        "MC_STALL_PI": json.dumps({"wB:pCR3": {"shell_pid": 4400, "foreground_processes": [{"pid": 4400, "name": "bash", "argv": ["bash"]}]}}),
        "MC_STALL_TAIL": json.dumps({"wB:pCR3": "Segmentation fault (core dumped)"}),
        "MC_STALL_VISUAL_DIR": vis_dir,
    })
    ok(not any(c[0].endswith("/mc-spawn") for c in cmds_cap)
       and any(c[0] == "post-ask" and "auto-resume cap" in c[1] for c in cmds_cap)
       and any(len(c) > 3 and c[1:4] == ["set", "c-cap-3", "partial"] for c in cmds_cap),
       f"3rd crash in 6h hits cap and escalates without spawning: {cmds_cap}")

    # 5. Critical rig disk -> escalates without respawning; manual pane -> needs_check without closing
    now_cr5 = now_cr4 + 300
    os.utime(s_cr1, (now_cr5 - 180, now_cr5 - 180))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pCR4", "card": "c-disk-crit", "label": "🤖 c-disk-crit",
                            "cwd": "/w/c-disk-crit", "stack": "meta-dev", "tsMs": int((now_cr5 - 600) * 1000)}) + "\n")
    rj2["jobs"] = [
        {"id": "wB:pCR4", "tab": "tCR4", "tabLabel": "🤖 c-disk-crit", "status": "working",
         "turn": "tool", "started": iso(now_cr5 - 600), "active": iso(now_cr5 - 180), "cwd": "/w/c-disk-crit", "tasks": []},
        {"id": "wB:pCR_MAN", "tab": "tMAN", "tabLabel": "manual", "status": "working",
         "turn": "tool", "started": iso(now_cr5 - 600), "active": iso(now_cr5 - 180), "cwd": "/w/man", "tasks": []},
    ]
    items2 = {"items": [
        {"id": "c-disk-crit", "s": "running", "job": "wB:pCR4"},
        {"id": "c-manual-crash", "s": "running", "job": "wB:pCR_MAN"},
    ]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_disk = go2(now_cr5, {
        "MC_STALL_PANES": json.dumps([
            {"pane_id": "wB:pCR4", "agent": "omp", "agent_status": "working", "agent_session": {"kind": "path", "value": s_cr1}, "terminal_title": "π c-disk-crit"},
            {"pane_id": "wB:pCR_MAN", "agent": "omp", "agent_status": "working", "agent_session": {"kind": "path", "value": s_cr1}, "terminal_title": "π manual"},
        ]),
        "MC_STALL_PI": json.dumps({
            "wB:pCR4": {"shell_pid": 4500, "foreground_processes": [{"pid": 4500, "name": "bash", "argv": ["bash"]}]},
            "wB:pCR_MAN": {"shell_pid": 4600, "foreground_processes": [{"pid": 4600, "name": "bash", "argv": ["bash"]}]},
        }),
        "MC_STALL_TAIL": json.dumps({"wB:pCR4": "No space left on device", "wB:pCR_MAN": "Killed"}),
        "MC_STALL_DISK_JSON": json.dumps(crit_disk),
        "MC_STALL_VISUAL_DIR": vis_dir,
    })
    ok(any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pCR4"] for c in cmds_disk)
       and not any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pCR_MAN"] for c in cmds_disk)
       and not any(c[0].endswith("/mc-spawn") for c in cmds_disk)
       and any(c[0] == "post-ask" and "rig disk critical" in c[1] for c in cmds_disk)
       and any(len(c) > 4 and c[1:4] == ["set", "c-manual-crash", "partial"] and "not made by mc-spawn" in c[4] for c in cmds_disk),
       f"critical disk escalates without spawn and manual pane marks needs_check without closing: {cmds_disk}")

    # 6. State write failure (both primary and fallback unwritable) -> fail closed (no post-ask storm)
    now_cr6 = now_cr5 + 300
    os.utime(s_cr1, (now_cr6 - 180, now_cr6 - 180))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pCR5", "card": "c-enospc-state", "label": "🤖 c-enospc-state",
                            "cwd": "/w/c-enospc-state", "stack": "meta-dev", "tsMs": int((now_cr6 - 600) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pCR5", "tab": "tCR5", "tabLabel": "🤖 c-enospc-state", "status": "working",
        "turn": "tool", "started": iso(now_cr6 - 600), "active": iso(now_cr6 - 180), "cwd": "/w/c-enospc-state", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-enospc-state", "s": "running", "job": "wB:pCR5"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_failclosed = go2(now_cr6, {
        "MC_STALL_STATE": "/dev/null/impossible/state.json",
        "MC_STALL_STATE_FALLBACK": "/dev/null/impossible/fallback.json",
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pCR5", "agent": "omp", "agent_status": "working",
                                       "agent_session": {"kind": "path", "value": s_cr1}, "terminal_title": "π c-enospc-state"}]),
        "MC_STALL_PI": json.dumps({"wB:pCR5": {"shell_pid": 4700, "foreground_processes": [{"pid": 4700, "name": "bash", "argv": ["bash"]}]}}),
        "MC_STALL_TAIL": json.dumps({"wB:pCR5": "Bus error (core dumped)"}),
        "MC_STALL_DISK_JSON": json.dumps(crit_disk),
    })
    ok(not any(c[0] == "post-ask" for c in cmds_failclosed)
       and any(len(c) > 3 and c[1:4] == ["set", "c-enospc-state", "partial"] for c in cmds_failclosed),
       f"unwritable primary+fallback state fails closed without posting ask storm: {cmds_failclosed}")

    # 7. Cleanly exited done pane on plain partial card (no R8 marker) -> NOT misclassified as crash or auto-resumed
    now_cr7 = now_cr6 + 300
    s_clean_done = os.path.join(d2, "clean_done.jsonl")
    with open(s_clean_done, "w") as f:
        f.write(json.dumps({"type": "session", "timestamp": iso(now_cr7 - 600)}) + "\n")
        f.write(json.dumps({"type": "custom", "customType": "session_exit"}) + "\n")
    os.utime(s_clean_done, (now_cr7 - 180, now_cr7 - 180))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pCLEAN", "card": "c-clean-partial", "label": "🤖 c-clean-partial",
                            "cwd": "/w/c-clean", "stack": "meta-dev", "tsMs": int((now_cr7 - 600) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pCLEAN", "tab": "tCLEAN", "tabLabel": "🤖 c-clean-partial", "status": "done",
        "turn": "exited", "started": iso(now_cr7 - 600), "active": iso(now_cr7 - 180), "cwd": "/w/c-clean", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-clean-partial", "s": "partial", "job": "wB:pCLEAN", "n": "needs check"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_clean_done = go2(now_cr7, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pCLEAN", "agent": "omp", "agent_status": "done",
                                       "agent_session": {"kind": "path", "value": s_clean_done}, "terminal_title": "π c-clean-partial"}]),
        "MC_STALL_PI": json.dumps({"wB:pCLEAN": {"shell_pid": 4800, "foreground_processes": [{"pid": 4800, "name": "bash", "argv": ["bash"]}]}}),
        "MC_STALL_TAIL": json.dumps({"wB:pCLEAN": "$ "}),
    })
    ok(not cmds_clean_done, f"cleanly exited done pane on plain partial card is not auto-resumed as crash: {cmds_clean_done}")

    # 8. Escalation cooldown key stays stable when live disk freeGib shifts by 0.01 GiB (no duplicate post-ask)
    now_cr8 = now_cr7 + 300
    os.utime(s_cr1, (now_cr8 - 180, now_cr8 - 180))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pCR4B", "card": "c-disk-crit", "label": "🤖 c-disk-crit",
                            "cwd": "/w/c-disk-crit", "stack": "meta-dev", "tsMs": int((now_cr8 - 600) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pCR4B", "tab": "tCR4B", "tabLabel": "🤖 c-disk-crit", "status": "working",
        "turn": "tool", "started": iso(now_cr8 - 600), "active": iso(now_cr8 - 180), "cwd": "/w/c-disk-crit", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-disk-crit", "s": "running", "job": "wB:pCR4B"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    crit_disk_shifted = {**crit_disk, "freeGib": 7.99, "reason": "free 7.99 GiB < 12.0 GiB"}
    cmds_disk_dup = go2(now_cr8, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pCR4B", "agent": "omp", "agent_status": "working",
                                       "agent_session": {"kind": "path", "value": s_cr1}, "terminal_title": "π c-disk-crit"}]),
        "MC_STALL_PI": json.dumps({"wB:pCR4B": {"shell_pid": 4900, "foreground_processes": [{"pid": 4900, "name": "bash", "argv": ["bash"]}]}}),
        "MC_STALL_TAIL": json.dumps({"wB:pCR4B": "No space left on device"}),
        "MC_STALL_DISK_JSON": json.dumps(crit_disk_shifted),
    })
    ok(not any(c[0] == "post-ask" for c in cmds_disk_dup)
       and any(c[0] == "herdr" and c[1:4] == ["pane", "close", "wB:pCR4B"] for c in cmds_disk_dup),
       f"shifted freeGib still hits stable disk-low cooldown without duplicate post-ask: {cmds_disk_dup}")

    # 9. write_resume_task handles OSError cleanly (returns None instead of crashing tick)
    old_rdir = mod.RESUME_DIR
    try:
        vars(mod)["RESUME_DIR"] = "/dev/null/impossible-resume-dir"
        ok(mod.write_resume_task({"id": "c-oserr"}, {"id": "wB:pX"}, {}, 120, "test", now_cr8) is None,
           "write_resume_task returns None on OSError instead of raising")
    finally:
        vars(mod)["RESUME_DIR"] = old_rdir

    # ---- Turn-1 E2BIG & generic crash fast watchdog tests (card dead-channel-e2big-error-guard) ----
    # 10. Turn-1 E2BIG agy crash (<2 min quiet, status="crashed") -> closes dead pane and respawns ONCE on Opus 5.5
    now_e1 = now_cr8 + 600
    s_e2big = os.path.join(d2, "turn1_e2big.jsonl")
    with open(s_e2big, "w") as f:
        f.write(json.dumps({"type": "session", "timestamp": iso(now_e1 - 95)}) + "\n")
        f.write(json.dumps({"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": "do task"}]}}) + "\n")
        f.write(json.dumps({"type": "message", "message": {
            "role": "assistant", "content": [], "provider": "antigravity-cli", "model": "gemini-4-neon",
            "stopReason": "error", "errorMessage": "E2BIG: argument list too long, posix_spawn '/home/u/.omp/antigravity-cli/bin/1.5.30/agy'",
        }}) + "\n")
    os.utime(s_e2big, (now_e1 - 90, now_e1 - 90))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pE2A", "card": "c-e2big-1", "label": "gr-retell",
                            "cwd": "/w/gr-os", "stack": "example-org", "tsMs": int((now_e1 - 100) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pE2A", "tab": "tE2A", "tabLabel": "gr-retell", "status": "crashed",
        "turn": "crashed", "error": "E2BIG: argument list too long", "started": iso(now_e1 - 95),
        "active": iso(now_e1 - 90), "cwd": "/w/gr-os", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-e2big-1", "s": "running", "job": "wB:pE2A"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_e2_1 = go2(now_e1, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pE2A", "agent": "omp", "agent_status": "done",
                                       "agent_session": {"kind": "path", "value": s_e2big}, "terminal_title": "gr-retell"}]),
        "MC_STALL_POOL": json.dumps({"usable": 2, "total": 3, "earliestResetMs": None}),
    })
    ok(any(c[:3] == ["herdr", "pane", "close"] and c[3] == "wB:pE2A" for c in cmds_e2_1)
       and any("mc-spawn" in c[0] and "--model" in c and mod.ANTIGRAVITY_DISABLED_FALLBACK_MODEL in c for c in cmds_e2_1)
       and any(len(c) >= 5 and c[1:5] == ["field", "c-e2big-1", "model", mod.ANTIGRAVITY_DISABLED_FALLBACK_MODEL] for c in cmds_e2_1),
       f"turn-1 E2BIG agy crash (<2 min) closes pane and respawns on Opus 5.5: {cmds_e2_1}")

    # 11. Second E2BIG crash on the same card within 6h (retry cap 1) -> transitions to partial (❌ Turn crashed), no respawn
    now_e2 = now_e1 + 180
    os.utime(s_e2big, (now_e2 - 90, now_e2 - 90))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pE2B", "card": "c-e2big-1", "label": "gr-retell (resume)",
                            "cwd": "/w/gr-os", "stack": "example-org", "tsMs": int((now_e2 - 100) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pE2B", "tab": "tE2B", "tabLabel": "gr-retell", "status": "crashed",
        "turn": "crashed", "error": "E2BIG: argument list too long", "started": iso(now_e2 - 95),
        "active": iso(now_e2 - 90), "cwd": "/w/gr-os", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-e2big-1", "s": "running", "job": "wB:pE2B"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_e2_2 = go2(now_e2, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pE2B", "agent": "omp", "agent_status": "done",
                                       "agent_session": {"kind": "path", "value": s_e2big}, "terminal_title": "gr-retell"}]),
        "MC_STALL_POOL": json.dumps({"usable": 2, "total": 3, "earliestResetMs": None}),
    })
    ok(not any("mc-spawn" in c[0] for c in cmds_e2_2)
       and any(len(c) >= 5 and c[1:4] == ["set", "c-e2big-1", "partial"] and "❌ Turn crashed:" in c[4] for c in cmds_e2_2),
       f"second turn-1 E2BIG crash hits retry cap and moves to partial: {cmds_e2_2}")

    # 12. Non-E2BIG turn-1 error -> immediately moves out of running to partial (❌ Turn crashed: <err>) within 2 min
    now_e3 = now_e2 + 180
    s_t1_gen = os.path.join(d2, "turn1_gen.jsonl")
    with open(s_t1_gen, "w") as f:
        f.write(json.dumps({"type": "session", "timestamp": iso(now_e3 - 95)}) + "\n")
        f.write(json.dumps({"type": "message", "message": {"role": "user", "content": "start"}}) + "\n")
        f.write(json.dumps({"type": "message", "message": {
            "role": "assistant", "content": [], "stopReason": "error", "errorMessage": "Malformed tool schema rejected",
        }}) + "\n")
    os.utime(s_t1_gen, (now_e3 - 80, now_e3 - 80))
    with open(os.path.join(d2, "spawned.jsonl"), "a") as f:
        f.write(json.dumps({"pane": "wB:pT1G", "card": "c-t1-gen", "label": "t1-gen",
                            "cwd": "/w/t1-gen", "stack": "discord", "tsMs": int((now_e3 - 100) * 1000)}) + "\n")
    rj2["jobs"] = [{
        "id": "wB:pT1G", "tab": "tT1G", "tabLabel": "t1-gen", "status": "crashed",
        "turn": "crashed", "error": "Malformed tool schema rejected", "started": iso(now_e3 - 95),
        "active": iso(now_e3 - 80), "cwd": "/w/t1-gen", "tasks": [],
    }]
    items2 = {"items": [{"id": "c-t1-gen", "s": "running", "job": "wB:pT1G"}]}
    json.dump(items2, open(os.path.join(d2, "items.json"), "w"))
    cmds_t1_gen = go2(now_e3, {
        "MC_STALL_PANES": json.dumps([{"pane_id": "wB:pT1G", "agent": "omp", "agent_status": "done",
                                       "agent_session": {"kind": "path", "value": s_t1_gen}, "terminal_title": "t1-gen"}]),
    })
    ok(any(c[:3] == ["herdr", "pane", "close"] and c[3] == "wB:pT1G" for c in cmds_t1_gen)
       and not any("mc-spawn" in c[0] for c in cmds_t1_gen)
       and any(len(c) >= 5 and c[1:4] == ["set", "c-t1-gen", "partial"] and "❌ Turn crashed: Malformed tool schema rejected" in c[4] for c in cmds_t1_gen),
       f"non-E2BIG turn-1 error closes pane and moves to partial immediately: {cmds_t1_gen}")

    print("mc-stallheal tests: " + ("OK" if not fails else "FAILED\n  " + "\n  ".join(map(str, fails))))
    return 1 if fails else 0


def _load_target():
    loader = importlib.machinery.SourceFileLoader("mc_stallheal_selftest_target", _SCRIPT_PATH)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


if __name__ == "__main__":
    sys.exit(run_selftest(_load_target(), _SCRIPT_PATH))
