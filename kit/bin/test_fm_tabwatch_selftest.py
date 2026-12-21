"""Extracted self-test suite for kit/bin/fm-tabwatch (card arch-f8x9-py-monolith-split, P0-3).

Run standalone: python3 -B kit/bin/test_fm_tabwatch_selftest.py
Or via CLI shim: python3 -B kit/bin/fm-tabwatch --test
"""
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time

_HERE = os.path.dirname(os.path.realpath(__file__))
_SCRIPT_PATH = os.path.join(_HERE, "fm-tabwatch")


def run_selftest(mod, script_path=None):
    if script_path is None:
        script_path = os.path.realpath(getattr(mod, "__file__", _SCRIPT_PATH))
    _saved = {k: vars(mod)[k] for k in ['AUTH_STATE', 'LOG', 'NOTIFY_CMD', 'SPAWN_STATE', 'STATE', 'fg_procs', 'herdr', 'plain_shell'] if k in vars(mod)}
    try:
        """Pure checks of check_tab/session_final/alerts with fake data (no Herdr, no fm, no Discord)."""
        import shutil
        pass  # global bound via mod
        d = tempfile.mkdtemp(prefix="fm-tabwatch-test-")
        fails = []

        def check(name, cond, info=""):
            print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  [{str(info)[:300]}]"))
            if not cond:
                fails.append(name)
        try:
            mod.STATE, mod.AUTH_STATE, mod.LOG = os.path.join(d, "st"), os.path.join(d, "auth"), os.path.join(d, "tabwatch.log")
            os.makedirs(mod.AUTH_STATE)
            open(os.path.join(d, "notify"), "w").write(f"#!/bin/bash\nprintf '%s\\n' \"$*\" >> {d}/notify.log\n")
            os.chmod(os.path.join(d, "notify"), 0o755)
            mod.NOTIFY_CMD = [os.path.join(d, "notify")]
            shells = {"wT:p2"}
            mod.plain_shell = lambda pane: pane in shells
            mod.fg_procs = lambda pane: ({}, [{"name": "pscale", "argv": ["pscale", "auth", "login"]}] if pane.startswith("wT:L") else [])
            sess = os.path.join(d, "s.jsonl")
            final = json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "stop"}}) + "\n"
            tool = json.dumps({"type": "message", "message": {"role": "toolResult"}}) + "\n"
            old = time.time() - 600

            def write_sess(txt, mtime=old):
                open(sess, "w").write(json.dumps({"type": "session"}) + "\n" + txt)
                os.utime(sess, (mtime, mtime))
            t0 = mod.now_ms() - 3600_000
            sp = {"tsMs": t0, "label": "🧪 job", "tab": "wT:t1", "pane": "wT:p1", "card": "c1"}
            tab = {"tab_id": "wT:t1", "label": "🧪 job", "focused": False, "workspace_id": "wT"}
            root = {"pane_id": "wT:p1", "tab_id": "wT:t1", "agent": "omp", "agent_status": "done", "terminal_title": "π > JOB",
                    "agent_session": {"kind": "path", "value": sess}, "label": "OMP"}
            term = {"pane_id": "wT:p2", "tab_id": "wT:t1", "label": "Terminal", "agent_status": "unknown"}
            rec = {"c1": {"result": "done", "tsMs": mod.now_ms()}}
            items = [{"id": "c1", "s": "done"}]
            ct = lambda **kw: mod.check_tab(kw.get("sp", sp), kw.get("tab", tab), kw.get("panes", [root, term]), kw.get("active", "wT:t9"),
                                        kw.get("items", items), lambda c: kw.get("rec", rec).get(c))
            write_sess(final)
            check("T1 finished tab closes", ct()[0], ct())
            check("T1 failed receipt also closes", ct(rec={"c1": {"result": "failed", "tsMs": mod.now_ms()}}, items=[{"id": "c1", "s": "partial"}])[0])
            check("T1 blocked receipt keeps", not ct(rec={"c1": {"result": "blocked", "tsMs": mod.now_ms()}})[0])
            check("T1 no receipt keeps", not ct(rec={})[0])
            check("T1 receipt older than the spawn keeps", not ct(rec={"c1": {"result": "done", "tsMs": t0 - 1}})[0])
            check("T1 card still running (receipt not applied) keeps", not ct(items=[{"id": "c1", "s": "running"}])[0])
            check("T1 another live card names the tab keeps", not ct(items=items + [{"id": "c2", "s": "partial", "job": "wT:p1"}])[0])
            check("T1 a done card naming the tab does not block", ct(items=items + [{"id": "c2", "s": "done", "job": "wT:p1"}])[0])
            check("T1 focused tab keeps", not ct(tab={**tab, "focused": True})[0])
            check("T1 active tab keeps", not ct(active="wT:t1")[0])
            # card fm-spawn-workspace-overflow: an unfocused overflow workspace's active tab is not protected
            at = mod.active_tabs([{"workspace_id": "wB", "label": "Github", "active_tab_id": "wB:t1", "focused": True},
                              {"workspace_id": "wC", "label": "Github-2", "active_tab_id": "wC:t1", "focused": False},
                              {"workspace_id": "wD", "label": "Other-2", "active_tab_id": "wD:t1", "focused": False}])
            check("T1 overflow workspace: active tab not kept; home and non-overflow kept",
                  at == {"wB": "wB:t1", "wD": "wD:t1"}, at)
            check("T1 focused pane keeps", not ct(panes=[root, {**term, "focused": True}])[0])
            check("T1 renamed tab keeps", not ct(tab={**tab, "label": "owner's"})[0])
            check("T1 extra sign-in pane keeps", not ct(panes=[root, term, {"pane_id": "wT:p3", "tab_id": "wT:t1", "label": "🔐 x"}])[0])
            check("T1 Terminal pane running a command keeps", not ct(panes=[root, {**term, "pane_id": "wT:p4"}])[0])
            check("T1 spinner in title keeps", not ct(panes=[{**root, "terminal_title": "π \u283c JOB"}, term])[0])
            check("T1 Herdr status working keeps", not ct(panes=[{**root, "agent_status": "working"}, term])[0])
            write_sess(final + tool)
            check("T1 session ends with a tool result keeps", not ct()[0])
            write_sess(final, time.time() - 30)
            check("T1 session written 30 s ago keeps", not ct()[0])
            write_sess(final[:-5])
            check("T1 half-written last line keeps", not ct()[0])
            write_sess(final + json.dumps({"type": "custom"}) + "\n")
            check("T1 non-message entries after the final reply are skipped", ct()[0])
            # dead OMP panes (card fm-dead-pane-slots): Herdr keeps working/blocked after the agent stopped for good
            err = json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "error",
                                                             "errorMessage": '429 {"error":{"message":"rate limit"}}'}}) + "\n"
            wake = json.dumps({"type": "custom_message", "customType": "async-result"}) + "\n"
            ask = json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "toolUse"}}) + "\n"
            hours = time.time() - 3 * 3600
            blocked = [{**root, "agent_status": "blocked"}, term]
            write_sess(tool + err, hours)
            check("T1 dead pane (429 error, 3 h quiet, Herdr blocked) closes", ct(panes=blocked)[0] and "429 rate limit" in ct(panes=blocked)[1], ct(panes=blocked))
            write_sess(final + wake, hours)
            check("T1 dead pane (wake notice never answered, Herdr working) closes", ct(panes=[{**root, "agent_status": "working"}, term])[0])
            write_sess(final + ask, hours)
            check("T1 pane waiting on an ask menu keeps", not ct(panes=blocked)[0])
            write_sess(final, hours)
            check("T1 final reply without a notice (may sleep on a timer) keeps while Herdr says working", not ct(panes=[{**root, "agent_status": "working"}, term])[0])
            write_sess(tool + err, time.time() - 600)
            check("T1 an error 10 min old keeps", not ct(panes=blocked)[0])
            write_sess(tool + err, hours)
            check("T1 a dead-looking session with a spinner keeps", not ct(panes=[{**root, "agent_status": "blocked", "terminal_title": "π \u283c JOB"}, term])[0])
            check("T1 a dead pane still needs the done receipt", not ct(panes=blocked, rec={})[0])
            write_sess(tool + json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "error", "errorMessage":
                "Retry failed after 2 attempts: Provider requested 74248000ms wait, exceeds retry.maxDelayMs (300000ms). Original error: "
                '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}'}}) + "\n", hours)
            check("T1 'Retry failed ...: 429 {...}' closes; the reason names the 429", ct(panes=blocked)[0] and "error: 429 This request" in ct(panes=blocked)[1], ct(panes=blocked))
            # Also verify Provider requested <N>ms wait, exceeds retry.maxDelayMs at 6 min via dead_pane and session_ratelimit
            write_sess(tool + json.dumps({"type": "message", "message": {"role": "assistant", "provider": "anthropic", "model": "claude-opus-5-5", "stopReason": "error", "errorMessage":
                "Retry failed after 2 attempts: Provider requested 74248000ms wait, exceeds retry.maxDelayMs (300000ms). Original error: "
                '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}'}}) + "\n", time.time() - 6 * 60)
            rl_prov = mod.fm_panes.session_ratelimit(sess)
            check("T1 'Provider requested ... exceeds retry.maxDelayMs' closes at 6 min",
                  ct(panes=blocked)[0] and "no session write for 6 min" in ct(panes=blocked)[1]
                  and rl_prov and rl_prov["retryAfterMs"] == 74248000 and rl_prov["exceedsMaxDelay"] is True, (ct(panes=blocked), rl_prov))
            # Card fm-ratelimit-dead-panes: terminal 429 (> retry.maxDelayMs) is dead after 5 min across all statuses
            rl54 = json.dumps({"type": "message", "message": {"role": "assistant", "provider": "anthropic", "model": "claude-fable-5-2",
                "stopReason": "error", "errorMessage": '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}} retry-after-ms=194657000'}}) + "\n"
            mins6 = time.time() - 6 * 60
            write_sess(tool + rl54, mins6)
            for st_name in ("blocked", "working", "idle", "done"):
                p_st = {**root, "agent_status": st_name}
                check(f"dead_pane: terminal 429 6 min old ({st_name}) is dead", bool(mod.fm_panes.dead_pane(p_st)), mod.fm_panes.dead_pane(p_st))
            check("T1 terminal 429 6 min old (Herdr blocked) closes", ct(panes=blocked)[0] and "no session write for 6 min" in ct(panes=blocked)[1], ct(panes=blocked))
            rl_info = mod.fm_panes.session_ratelimit(sess)
            check("session_ratelimit extracts provider, model, retryAfterMs, exceedsMaxDelay",
                  rl_info and rl_info["provider"] == "anthropic" and rl_info["model"] == "claude-fable-5-2"
                  and rl_info["retryAfterMs"] == 194657000 and rl_info["exceedsMaxDelay"] is True, rl_info)
            write_sess(tool + rl54, time.time() - 120)
            check("T1 terminal 429 2 min old keeps (inside 5 min grace)", not ct(panes=blocked)[0])
            write_sess(tool + rl54, mins6)
            check("T1 terminal 429 with spinner keeps", not ct(panes=[{**root, "agent_status": "blocked", "terminal_title": "π \u283c JOB"}, term])[0])
            write_sess(tool + rl54 + json.dumps({"type": "custom", "customType": "session_exit"}) + "\n", mins6)
            check("session_exit after 429 clears dead_pane and session_ratelimit",
                  mod.fm_panes.dead_pane(blocked[0]) is None and mod.fm_panes.session_ratelimit(sess) is None)
            rl_iso = mod.fm_panes.parse_ratelimit_error("429 usage limit resets_at=2026-11-22T12:00:00Z", ref_s=1795320000)
            check("parse_ratelimit_error handles ISO resets_at",
                  rl_iso is not None and rl_iso["exceedsMaxDelay"] is True and rl_iso["retryAfterMs"] > 300_000, rl_iso)
            check("parse_ratelimit_error excludes sign-in errors",
                  mod.fm_panes.parse_ratelimit_error("401 unauthorized retry-after-ms=999999") is None)
            rl_bare_exc = mod.fm_panes.parse_ratelimit_error("429 rate_limit_error: exceeds retry.maxDelayMs (300000ms)")
            check("parse_ratelimit_error handles standalone exceeds retry.maxDelayMs",
                  rl_bare_exc is not None and rl_bare_exc["exceedsMaxDelay"] is True, rl_bare_exc)
            rl_cred = mod.fm_panes.parse_ratelimit_error("429 RESOURCE_EXHAUSTED: API key quota exceeded for credential (retry-after-ms=600000)")
            check("parse_ratelimit_error allows 429 mentioning credential or API key without 401/403/auth",
                  rl_cred is not None and rl_cred["exceedsMaxDelay"] is True and rl_cred["retryAfterMs"] == 600_000, rl_cred)
            check("parse_ratelimit_error still excludes 429 with auth wording",
                  mod.fm_panes.parse_ratelimit_error("429 authentication required for API key retry-after-ms=600000") is None)
            write_sess(final + json.dumps({"type": "custom_message", "customType": "advisor"}) + "\n"
                       + json.dumps({"type": "custom_message", "customType": "eval-state-context"}) + "\n", hours)
            check("T1 advisor/eval notes after a final reply start no turn by design: keeps", not ct(panes=[{**root, "agent_status": "working"}, term])[0])
            write_sess(tool + json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "error",
                                                                         "errorMessage": '401 {"error":{"type":"authentication_error"}}'}}) + "\n", hours)
            check("T1 a sign-in error (waits for /login) keeps", not ct(panes=blocked)[0])
            write_sess(tool + err, hours)
            other = os.path.join(d, "other.jsonl")
            open(other, "w").close()
            def hold(path):  # a process that holds `path` open; returns once the file is open (no timing guess)
                h = subprocess.Popen([sys.executable, "-c", "import sys,time; f=open(sys.argv[1]); print('open', flush=True); time.sleep(60)", path],
                                     stdout=subprocess.PIPE, text=True)
                h.stdout.readline()
                return h
            real_fg, holder = mod.fg_procs, hold(other)
            try:
                mod.fg_procs = lambda pane: ({}, [{"pid": holder.pid, "name": "omp"}])
                check("T1 OMP holds another session open (/new, /resume): Herdr's path is stale, keeps", not ct(panes=blocked)[0])
                holder2 = hold(sess)
                try:
                    mod.fg_procs = lambda pane: ({}, [{"pid": holder2.pid, "name": "omp"}])
                    check("T1 OMP still holds the dead session open: closes", ct(panes=blocked)[0])
                finally:
                    holder2.kill()
            finally:
                mod.fg_procs = real_fg
                holder.kill()
            check("looks_finished: a tab of dead panes looks finished; a blocked live one does not",
                  mod.looks_finished({**tab, "agent_status": "blocked"}, [blocked[0]], "wT:t9")
                  and not mod.looks_finished({**tab, "agent_status": "blocked"}, [{**blocked[0], "agent_session": None}], "wT:t9"))
            write_sess(final + json.dumps({"type": "custom"}) + "\n")
            check("T1 no card keeps", not ct(sp={**sp, "card": None})[0])
            check("T1 a done trading card closes like any card (owner 2026-10-31)", ct(items=[{"id": "c1", "s": "done", "area": "trading"}])[0])
            check("T1 title words never keep a tab", ct(items=[{"id": "c1", "s": "done", "t": "IG reel to trade decision"}])[0])
            check("T1 a time gate keeps", not ct(items=[{"id": "c1", "s": "done", "until": "2099-01-01T00:00:00Z"}])[0])
            check("T1 a past time gate closes", ct(items=[{"id": "c1", "s": "done", "until": "2020-01-01T00:00:00Z"}])[0] and ct(items=[{"id": "c1", "s": "done", "until": "2020-01-01"}])[0])
            # registry: legacy log + jsonl
            pass  # global bound via mod
            mod.SPAWN_STATE = os.path.join(d, "spawn")
            os.makedirs(mod.SPAWN_STATE)
            open(os.path.join(mod.SPAWN_STATE, "fm-spawn.log"), "w").write(
                "2026-10-19 11:18:29 spawned 📈 Trade reel ingest: tab wB:t5Q pane wB:pAX cwd /home/x/Github/trading card trade-reel\n"
                "2026-10-19 11:02:10 spawned 🧪 a: tab wB:t5M pane wB:pAQ cwd /tmp/s card -\n"
                "2026-10-19 11:02:38 cleanup removed /tmp/x (ws/x)\n")
            open(os.path.join(mod.SPAWN_STATE, "spawned.jsonl"), "w").write(json.dumps({"tsMs": 1, "label": "n", "tab": "wB:t9", "pane": "wB:p9", "card": "k"}) + "\n")
            s = mod.spawns()
            check("registry: jsonl + legacy log lines", {(x["tab"], x["card"]) for x in s} == {("wB:t9", "k"), ("wB:t5Q", "trade-reel"), ("wB:t5M", None)}, s)
            # A1 / A2
            ws = [{"workspace_id": "wT", "label": "Github", "tab_count": 26, "active_tab_id": "wT:t0"}]
            tabs26 = [{"tab_id": f"wT:t{i}", "workspace_id": "wT", "label": f"t{i}"} for i in range(26)]
            nlog = lambda: len(open(os.path.join(d, "notify.log")).read().splitlines()) if os.path.exists(os.path.join(d, "notify.log")) else 0
            mod.alerts(ws, tabs26, [], [], [], [], False)
            check("A1 26 tabs: one alert", nlog() == 1, nlog())
            mod.alerts(ws, tabs26, [], [], [], [], False)
            check("A1 still 26 tabs: no second alert", nlog() == 1, nlog())
            mod.alerts(ws, tabs26[:22], [], [], [], [], False)
            mod.alerts(ws, tabs26, [], [], [], [], False)
            check("A1 re-armed at 22 tabs, alerts again at 26", nlog() == 2, nlog())
            with open(os.path.join(mod.AUTH_STATE, "events.jsonl"), "w") as f:
                for i in range(3):
                    f.write(json.dumps({"tsMs": mod.now_ms() - 60_000, "op": "pscale-x", "event": "opened", "pane": f"wT:a{i}"}) + "\n")
                f.write(json.dumps({"tsMs": mod.now_ms() - 3600_000, "op": "old", "event": "opened", "pane": "wT:old"}) + "\n")
            mod.alerts(ws, tabs26[:5], [], [], [], [], False)
            check("A2 3 sign-ins in 15 min: no alert", nlog() == 2, nlog())
            login_pane = {"pane_id": "wT:L1", "tab_id": "wT:t1", "label": "", "agent_status": "unknown"}
            mod.alerts(ws, tabs26[:5], [login_pane], [], [], [], False)
            check("A2 a 4th (raw pane running `pscale auth login`): one alert", nlog() == 3 and "Sign-in loop" in open(os.path.join(d, "notify.log")).read(), nlog())
            mod.alerts(ws, tabs26[:5], [login_pane], [], [], [], False)
            check("A2 no repeat while the burst lasts", nlog() == 3, nlog())
            st_file = os.path.join(mod.STATE, "state.json")
            shutil.rmtree(mod.STATE)
            os.remove(os.path.join(mod.AUTH_STATE, "events.jsonl"))
            mod.alerts(ws, tabs26[:5], [login_pane, {**login_pane, "pane_id": "wT:L2"}, {**login_pane, "pane_id": "wT:L3"},
                                    {**login_pane, "pane_id": "wT:L4"}], [], [], [], False)
            check("A2 first run baselines existing sign-in panes (no false burst)", nlog() == 3 and os.path.exists(st_file), nlog())
            pass  # global bound via mod
            real_herdr = mod.herdr
            fake = {"workspace list": {"result": {"workspaces": [{"workspace_id": "wT"}]}}, "pane list": {"result": {"panes": []}}}
            mod.herdr = lambda *a: fake.get(" ".join(a[:2]), {})  # tab list fails (no result)
            check("snapshot: a failed tab list skips the whole run", mod.snapshot() == ([], [], []))
            fake["tab list"] = {"result": {"tabs": [{"tab_id": "wT:t1"}]}}
            check("snapshot: complete reads pass through", len(mod.snapshot()[1]) == 1)
            mod.herdr = real_herdr
            check("looks_finished: done tab yes, idle no, FIRSTMATE no, working no",
                  mod.looks_finished({"tab_id": "a", "agent_status": "done"}, [], "x")
                  and not mod.looks_finished({"tab_id": "d", "agent_status": "idle"}, [], "x")
                  and not mod.looks_finished({"tab_id": "b", "agent_status": "idle", "label": "FIRSTMATE"}, [], "x")
                  and not mod.looks_finished({"tab_id": "c", "agent_status": "done"}, [{"agent_status": "working"}], "x"))
        finally:
            if not fails:
                shutil.rmtree(d, ignore_errors=True)
            else:
                print(f"kept {d}")
        print("ALL PASS" if not fails else f"{len(fails)} FAILED")
        return 1 if fails else 0
    finally:
        vars(mod).update(_saved)


def _load_target():
    loader = importlib.machinery.SourceFileLoader("fm_tabwatch_selftest_target", _SCRIPT_PATH)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


if __name__ == "__main__":
    sys.exit(run_selftest(_load_target(), _SCRIPT_PATH))
