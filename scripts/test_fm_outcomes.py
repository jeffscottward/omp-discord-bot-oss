#!/usr/bin/env python3
"""Tests for scripts/fm_outcomes.py, the `fm receipt` outcome line, `fm outcomes` and the Boat shim usage
(card safo-outcome-log-routing). Run: python3 scripts/test_fm_outcomes.py"""
import fcntl
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_outcomes as O  # noqa: E402
import fm_boat  # noqa: E402

n = 0


def ok(cond, msg=""):
    global n
    n += 1
    if not cond:
        sys.exit(f"FAIL {n}: {msg}")


def jl(path, rows):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")


def asst(provider, model, inp, out, cr=0, cw=0, cost=0.0):
    return {"type": "message", "message": {"role": "assistant", "provider": provider, "model": model, "content": [],
                                           "usage": {"input": inp, "output": out, "cacheRead": cr, "cacheWrite": cw,
                                                     "totalTokens": inp + out + cr + cw, "cost": {"total": cost}}}}


def user(text):
    return {"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": text}]}}


def head(ts, sid="x"):
    return {"type": "session", "version": 3, "id": sid, "timestamp": ts, "cwd": "/w"}


SIDE = {"type": "model_usage", "provider": "openrouter", "model": "~typesafe/jev-latest",
        "usage": {"input": 500, "output": 40}}

with tempfile.TemporaryDirectory() as d:
    root = os.path.join(d, "sessions")
    os.environ["FM_JOB_SESSIONS"] = root  # the job root (never the real ~/.omp/agent/sessions in tests)
    O.DEFAULT_SPAWN_STATE = os.path.join(d, "spawn-state")  # never the live kill switches of this machine
    now_ms = int(time.time() * 1000)
    t0 = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(now_ms / 1000 - 3600))  # 60 min ago
    t1 = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(now_ms / 1000 - 600))
    prompt = "Read t.md and do the task. Card: c1 (update it with fm set/fm field). Last step: fm receipt c1 done"
    first = os.path.join(root, "-wt-a", "2026-11-29T01_s1.jsonl")   # first run, worktree A
    jl(first, [head(t0, "s1"), SIDE, user(prompt), asst("anthropic", "claude-opus-5-5", 10, 1000, 5000, 200, 1.5),
               asst("anthropic", "claude-opus-5-5", 5, 500, 6000, 0, 0.5)])
    sub = os.path.join(root, "-wt-a", "2026-11-29T01_s1", "Reviewer.jsonl")
    jl(sub, [head(t0), user("review the diff"), asst("antigravity-cli", "gemini-4-neon", 7, 70, 700, 0, 0)])
    adv = os.path.join(root, "-wt-a", "2026-11-29T01_s1", "__advisor.jsonl")
    jl(adv, [head(t0, "adv"), user(prompt), asst("anthropic", "claude-opus-5-5", 1, 11, 0, 0, 0.01)])  # real advisors
    # hold the job prompt too
    resumed = os.path.join(root, "-main", "2026-11-29T02_s2.jsonl")  # resumed in the main checkout
    jl(resumed, [head(t1, "s2"), user("Resume. Card: c1 (update it with fm set/fm field)."),
                 asst("anthropic", "claude-fable-5-2", 3, 300, 900, 0, 2.0)])
    other = os.path.join(root, "-main", "2026-11-29T02_s3.jsonl")  # another job: Card: c10 must not match c1
    jl(other, [head(t1), user("Card: c10 (update it with fm set). fm receipt c10 done"),
               asst("anthropic", "claude-opus-5-5", 9, 99999, 0, 0, 9)])
    fmate = os.path.join(root, "-fm", "2026-11-29T00_fm.jsonl")  # FIRSTMATE: mentions c1 in passing
    jl(fmate, [head(t0, "fm"), user("what is the state of c1? also card c1 again"),
               asst("anthropic", "claude-opus-5-5", 1, 88888, 0, 0, 5)])

    # ---------- session usage ----------
    ok(O._names_card(first, "c1") and O._names_card(resumed, "c1"), "job prompts name the card")
    ok(not O._names_card(other, "c1") and not O._names_card(fmate, "c1"), "c10 and a passing mention do not")
    boatp = os.path.join(root, "-boat", "b.jsonl")  # the Boat worker prompt (scripts/fm-boat-worker)
    jl(boatp, [head(t1, "b1"), user("Card: c1 (finish with fm receipt c1 done|failed|blocked). Read /tmp/fm-task.md")])
    ok(O._names_card(boatp, "c1"), "the Boat worker prompt names the card")
    os.unlink(boatp)
    dots = os.path.join(d, "dots.jsonl")
    jl(dots, [user("Card: c1. fm receipt c1.x done")])
    ok(O._names_card(dots, "c1") and O._names_card(dots, "c1.x") and not O._names_card(dots, "c1.y"), "dot rule")
    ok(O._job_cards(dots) == {"c1", "c1.x"}, ("backfill index uses the same grammar", O._job_cards(dots)))
    os.unlink(dots)
    p, note = O.job_payload(resumed, "c1", now_ms)
    ok(p and note is None and p["sessions"] == 2 and p["session"] == "s2", ("both runs found", p, note))
    u = O.from_payload(p)
    ok(u["truncated"] is False and u["jobSession"] == "s2", u)
    ok(u["models"]["anthropic/claude-opus-5-5"]["output"] == 1511, ("opus out incl advisor", u["models"]))
    ok(u["models"]["anthropic/claude-opus-5-5"]["msgs"] == 3, "opus msgs")
    ok(u["models"]["antigravity-cli/gemini-4-neon"]["cacheRead"] == 700, "subagent model counted")
    ok("openrouter/~typesafe/jev-latest" not in u["models"], "model_usage side calls excluded")
    ok(u["model"] == "anthropic/claude-opus-5-5", ("primary = most main-session output", u["model"]))
    ok(u["subagentTokens"] == 777 and u["advisorTokens"] == 12, (u["subagentTokens"], u["advisorTokens"]))
    ok(u["tokens"]["total"] == sum(u["tokens"][k] for k in O.TOKEN_KEYS), "total = sum")
    ok(u["tokens"]["output"] == 1000 + 500 + 70 + 11 + 300, u["tokens"])
    ok(59 <= u["wallMin"] <= 61, ("wall from first session start", u["wallMin"]))
    ok(abs(u["models"]["anthropic/claude-opus-5-5"]["cost"] - 2.01) < 1e-9, "cost summed")
    for nested in (adv, sub):  # a subagent or the advisor writes the receipt: same numbers, no double count
        pn2, _n2 = O.job_payload(nested, "c1", now_ms)
        un2 = O.from_payload(pn2)
        ok(un2["tokens"] == u["tokens"] and pn2["sessions"] == 2 and un2["advisorTokens"] == 12, (nested, un2))
    gone = os.path.join(root, "-wt-a", "gone.jsonl")
    ok(O.job_payload(gone, "c1", now_ms)[0]["sessions"] == 2, "a missing PI_SESSION_FILE still searches its root")
    weird = os.path.join(d, "weird.jsonl")
    jl(weird, [["x", {"type": "session"}], asst("anthropic", "claude-opus-5-5", 1, 5, 0, 0, 0)])
    wm: dict = {}
    ok(O._add_file(weird, wm, O._new_budget()) == {} and wm["anthropic/claude-opus-5-5"]["output"] == 5,
       "a non-object session line is skipped")
    os.unlink(weird)
    p2, note2 = O.job_payload(fmate, "c1", now_ms)
    ok(p2 and p2["sessions"] == 2, ("FIRSTMATE session: the job's own runs are used instead", p2, note2))
    ok("anthropic/claude-opus-5-5" in p2["main"] and p2["main"]["anthropic/claude-opus-5-5"]["output"] == 1500,
       ("FIRSTMATE tokens never booked", p2["main"]))
    ok(p2["session"] == "s2", ("FIRSTMATE-written receipt: the job's newest transcript is the session", p2["session"]))
    tiny = {"bytes": 10, "deadline": time.monotonic() + 10, "truncated": False}
    pt = O.usage_payload(first, "c1", now_ms, budget=tiny)
    ok(pt["truncated"] is True and not pt["main"], ("byte cap skips and flags", pt))
    late = {"bytes": 10**9, "deadline": time.monotonic() - 1, "truncated": False}
    ok(O.usage_payload(first, "c1", now_ms, budget=late)["truncated"] is True, "deadline flags")
    botroot = os.path.join(d, "bot", "sessions", "123")  # FIRSTMATE bot run: another session root
    botf = os.path.join(botroot, "t_fm.jsonl")
    jl(botf, [head(t0, "bot"), user("close c1 please"), asst("anthropic", "claude-opus-5-5", 1, 77777, 0, 0, 1)])
    pb, _nb = O.job_payload(botf, "c1", now_ms)
    ok(pb and pb["session"] == "s2" and pb["sessions"] == 2, ("bot-run FIRSTMATE finds the job root", pb))
    pn, _nn = O.job_payload(None, "c1", now_ms)
    ok(pn and pn["session"] == "s2", ("no PI_SESSION_FILE: the job root is searched", pn))
    bad = os.path.join(root, "-bad", "bad.jsonl")
    jl(bad, [[1, 2], "str", {"message": "x"}, user("Card: c1 (x)")])
    ok(O._names_card(bad, "c1") and O._job_cards(bad) == {"c1"}, "non-object JSON lines are skipped")
    os.unlink(bad)
    p3, note3 = O.job_payload(fmate, "nojob", now_ms)
    ok(p3 is None and "no job prompt" in note3, note3)
    ok(O.job_payload(os.path.join(d, "missing.jsonl"), "nojob")[0] is None, "missing transcript, no job")
    ok(O.job_payload(os.path.join(d, "missing.jsonl"), "c1")[0]["session"] == "s2", "missing transcript: job root")
    old = os.path.join(root, "-old", "2026-10-01_s0.jsonl")
    jl(old, [head(t0), user(prompt), asst("anthropic", "claude-opus-5-5", 1, 1, 0, 0, 0)])
    os.utime(old, (time.time() - 30 * 86400, time.time() - 30 * 86400))
    ok(O.job_payload(first, "c1", now_ms)[0]["sessions"] == 2, "a run older than the lookback is not searched")
    ok(O.job_payload(first, "c1", now_ms, since_ms=now_ms - 1000)[0]["sessions"] == 2,
       "since_ms: the resumed run 10 min ago stays (10 min grace)")

    # ---------- --usage argument (Boat bridge) ----------
    good = json.dumps(p, separators=(",", ":"))
    pu, err = O.parse_usage_arg(good)
    ok(err is None and pu["tokens"] == u["tokens"] and pu["model"] == u["model"] and pu["jobSession"] == "s2",
       ("bridge usage = local usage", err))
    for bad, why in ((good[:-1], "not JSON"), ("x" * 9000, "longer"), (json.dumps({"main": []}), "needs"),
                     (json.dumps({"main": {"bad name": {"output": 1}}}), "bad model"),
                     (json.dumps({"main": {"a/b": {"output": -1}}}), "bad model"),
                     (json.dumps({"main": {"a/b": {"output": True}}}), "bad model"),
                     (json.dumps({"main": {"a/b": {"output": 1}}, "adv": []}), "needs")):
        pu, err = O.parse_usage_arg(bad)
        ok(pu is None and err and why in err, (why, err))

    # ---------- review rounds and CI first pass ----------
    ok(O.review_rounds("2", "")[:2] == (2, "flag"), "rounds flag")
    ok(O.review_rounds("21", "")[2] and O.review_rounds("x", "")[2], "bad rounds refused")
    ok(O.review_rounds(None, "fixed after review round 3")[:2] == (3, "text"), "rounds from text")
    ok(O.review_rounds(None, "fresh-context review clean")[:2] == (1, "text"), "clean review = 1")
    ok(O.review_rounds(None, "done")[:2] == (None, "none"), "no rounds")
    ok(O.ci_first_pass("yes", "")[:2] == (True, "flag") and O.ci_first_pass("NA", "")[:2] == ("na", "flag"), "ci flag na distinct from null")
    ok(O.review_rounds(None, "review round 33; review clean")[:2] == (None, "none"), "over 20: null, as harness-evals")
    ok(O.ci_first_pass("maybe", "")[2], "bad ci refused")
    ok(O.ci_first_pass(None, "CI green")[:2] == (True, "text"), "ci text pass")
    ok(O.ci_first_pass(None, "CI failed first, fixed; CI green")[:2] == (False, "text"), "ci text retry")
    ok(O.ci_first_pass(None, "merged")[:2] == (None, "none"), "no ci")

    # ---------- Boat shim: same code, same numbers ----------
    shim = fm_boat.render_fm_bridge_shim()
    compile(shim, "shim", "exec")
    ns = {"__name__": "shim"}
    old_env = os.environ.get("PI_SESSION_FILE")
    os.environ["PI_SESSION_FILE"] = resumed
    try:
        exec(shim, ns)
        arg = ns["_usage_arg"]("c1")
    finally:
        if old_env is None:
            os.environ.pop("PI_SESSION_FILE", None)
        else:
            os.environ["PI_SESSION_FILE"] = old_env
    pu, err = O.parse_usage_arg(arg or "")
    ok(err is None and pu["tokens"] == u["tokens"] and pu["models"].keys() == u["models"].keys(), ("shim usage", err))
    os.environ["PI_SESSION_FILE"] = os.path.join(d, "missing.jsonl")
    try:
        ok(ns["_usage_arg"]("nojob") is None, "shim without a job transcript sends no usage")
    finally:
        if old_env is None:
            os.environ.pop("PI_SESSION_FILE", None)
        else:
            os.environ["PI_SESSION_FILE"] = old_env
    os.environ["PI_SESSION_FILE"] = resumed
    try:
        trailing = ns["_with_usage"](["receipt", "c1", "done", "shipped it", "--evidence"])
        ok(trailing[3] == "--usage" and trailing[-1] == "--evidence", ("--usage goes after <result>", trailing[:4]))
        full = ["receipt", "c1", "done"] + ["x"] * 60
        ok(ns["_with_usage"](full) == full, "no --usage past the 64-argument bridge limit")
        big = ["receipt", "c1", "done", "y" * 65000]
        ok(ns["_with_usage"](big) == big, "no --usage past the bridge body limit")
        ok(ns["_with_usage"](["board"]) == ["board"], "other commands unchanged")
    finally:
        if old_env is None:
            os.environ.pop("PI_SESSION_FILE", None)
        else:
            os.environ["PI_SESSION_FILE"] = old_env
    okv, why = fm_boat.validate_bridge_argv(["receipt", "c1", "done", "--usage", arg, "s", "--review-rounds", "2",
                                             "--ci-first-pass", "yes"], "c1")
    ok(okv, ("bridge allows --usage and the two flags", why))
    fb = fm_boat.FmBridgeServer._parse_receipt_argv_fallback(
        ["receipt", "c1", "done", "all", "good", "--usage", arg, "--review-rounds", "2", "--ci-first-pass", "yes"])
    ok(fb["summary"] == "all good", ("bridge fallback parser skips the new flag values", fb["summary"][:80]))

    # ---------- Boat bridge and worker never pass a rig transcript ----------
    envfm = os.path.join(d, "envfm")
    open(envfm, "w").write("#!/usr/bin/env python3\nimport json, os\nprint(json.dumps({k: os.environ.get(k) for k in "
                           "('FM_RECEIPT_HOST', 'PI_SESSION_FILE')}))\n")
    os.chmod(envfm, 0o755)
    os.environ["PI_SESSION_FILE"] = first
    try:
        srv = fm_boat.FmBridgeServer(fm_bin=envfm, card_id="c1", pane_id="wB:pT")
        code, body = srv._exec_fm(["board"])
        seen = json.loads(body.get("stdout") or "{}")
        ok(seen == {"FM_RECEIPT_HOST": "boat", "PI_SESSION_FILE": None}, ("bridge env", code, body))
        import importlib.machinery
        import importlib.util
        ldr = importlib.machinery.SourceFileLoader("fmbw", os.path.join(HERE, "fm-boat-worker"))
        spec = importlib.util.spec_from_loader("fmbw", ldr)
        bw = importlib.util.module_from_spec(spec)
        ldr.exec_module(bw)
        bw.FM_BIN = envfm
        seen = json.loads(bw._fm("board").stdout)
        ok(seen == {"FM_RECEIPT_HOST": "boat", "PI_SESSION_FILE": None}, ("worker env", seen))
    finally:
        if old_env is None:
            os.environ.pop("PI_SESSION_FILE", None)
        else:
            os.environ["PI_SESSION_FILE"] = old_env

    # ---------- report ----------
    log = os.path.join(d, "outcomes.jsonl")

    def row(card, model, result, ts, flow="full", host="rig", tot=100, rr=None, ci=None):
        return {"v": 1, "card": card, "result": result, "tsMs": ts, "flow": flow, "host": host, "model": model,
                "tokens": {"input": 0, "output": tot // 10, "cacheRead": 0, "cacheWrite": 0, "total": tot},
                "models": {model: {"cost": 1.0}} if model else {}, "reviewRounds": rr, "ciFirstPass": ci,
                "usageSource": "session" if model else "none"}
    rows = [row("a", "x/opus", "blocked", now_ms - 5000), row("a", "x/opus", "done", now_ms - 4000, rr=2, ci=True),
            row("b", "x/neon", "failed", now_ms - 3000, ci=False), row("old", "x/opus", "done", now_ms - 40 * 86400000)]
    jl(log, rows)
    rep = O.report(O.load(log, days=30, now_ms=now_ms), by=("flow", "host"))
    ok(rep["receipts"] == 3 and rep["cards"] == 2, ("days filter + one outcome per card", rep["receipts"], rep["cards"]))
    ok(rep["byModel"]["x/opus"]["attemptsAvg"] == 2 and rep["byModel"]["x/opus"]["doneRate"] == 1.0, rep["byModel"])
    ok(rep["byModel"]["x/neon"]["ciFirstPassRate"] == 0 and rep["byModel"]["x/opus"]["reviewRoundsAvg"] == 2, "agg")
    ok(not any(r["enough"] for r in rep["route"]), rep["route"])
    many = [row(f"o{i}", "a/claude-opus", "done", now_ms - i, tot=1000) for i in range(10)] + \
           [row(f"n{i}", "x/neon", "done" if i < 8 else "failed", now_ms - i, tot=10) for i in range(10)] + \
           [row(f"b{i}", "x/neon", "blocked", now_ms - i) for i in range(3)]
    rep2 = O.report(many, by=("flow", "host"))
    r0 = rep2["route"][0]
    ok(not r0["enough"] and set(r0["models"]) == {"a/claude-opus", "x/neon"} and r0["nonClaude"] == ["x/neon"], r0)
    ok("no flow/host has 2 or more Claude models" in O.render_text(rep2, None), "one Claude model is not enough")
    many += [row(f"f{i}", "a/claude-fable", "done", now_ms - i, tot=5000) for i in range(10)]
    rep2 = O.report(many, by=("flow", "host"))
    r0 = rep2["route"][0]
    ok(r0["enough"] and set(r0["models"]) == {"a/claude-opus", "a/claude-fable", "x/neon"}, r0)
    ok(r0["models"]["x/neon"]["doneRate"] == 0.8 and r0["models"]["x/neon"]["open"] == 3, "blocked = open, not failed")
    txt = O.render_text(rep2, None)
    ok("x/neon (not a routing option): 8/10 done" in txt and "nothing is changed" in txt, txt)
    ok("no flow/host has 2 or more Claude models" in O.render_text(rep, 30), "not enough data text")
    bf = [dict(row("q", "a/claude-opus", "done", now_ms), backfill=True)]
    ok(O.report(bf)["backfilled"] == 1 and O.report(bf, backfill=False)["cards"] == 0, "--no-backfill")
    carry = [row("k", "a/claude-opus", "blocked", now_ms - 10, tot=500), row("k", None, "failed", now_ms)]
    ck = O.latest_per_card(carry)[0]
    ok(ck["result"] == "failed" and ck["model"] == "a/claude-opus" and ck["usageCarried"] and ck["tokens"]["total"] == 500,
       ("a watchdog receipt without tokens keeps the card's model", ck))
    zr = [dict(row("z", "a/claude-opus", "done", now_ms, tot=0))]
    ok(O.report(zr)["zeroTokenUsage"] == 1 and "WARNING" in O.render_text(O.report(zr), None), "zero-token warning")
    ok(shape_ok := O.shape({"flow": "full", "stack": "s"}) == "full/s", shape_ok)

    # ---------- log lock ----------
    lk = os.path.join(d, "lock.jsonl")
    hold = os.open(lk, os.O_WRONLY | os.O_CREAT, 0o600)
    fcntl.flock(hold, fcntl.LOCK_EX)
    O.LOCK_WAIT_S, keep = 0.2, O.LOCK_WAIT_S
    try:
        O.append({"card": "x"}, lk)
        ok(False, "a held lock must time out")
    except TimeoutError:
        ok(True)
    finally:
        O.LOCK_WAIT_S = keep
        os.close(hold)

    # ---------- fm receipt end to end ----------
    fm = os.path.abspath(os.path.join(HERE, "..", "kit", "bin", "fm"))
    fmdir = os.path.join(d, "fm")
    os.makedirs(os.path.join(fmdir, "tasks"))
    open(os.path.join(fmdir, "tasks", "c1-task.md"), "w").write("# T\nFlow: full\n## Acceptance check\n- x\n")
    open(os.path.join(fmdir, "items.json"), "w").write(json.dumps({"items": [
        {"id": "c1", "t": "One", "s": "running", "area": "meta", "stack": "meta-dev", "created": now_ms - 7200000,
         "model": "default"},
        {"id": "c2", "t": "Two", "s": "running", "area": "meta", "stack": "meta-dev"}]}))
    state = os.path.join(d, "state")
    fenv = {**os.environ, "FM_ITEMS": os.path.join(fmdir, "items.json"), "OMP_KIT_ENV": os.path.join(d, "none.env"),
            "FM_STATE_DIR": state, "PI_SESSION_FILE": resumed, "PI_SESSION_ID": "s2", "FM_NO_HERDR": "1",
            "FM_JOB_SESSIONS": root, "FM_SPAWN_STATE": os.path.join(d, "spawn-state"),
            "FM_PROVIDERS_JSON": os.path.join(d, "no-providers.json"),
            "FM_NEON_LANE_JSON": os.path.join(d, "no-neon-lane.json")}
    for k in ("FM_OUTCOMES", "FM_OUTCOME_LOG", "FM_RECEIPT_HOST", "FM_CROSS_MODEL_REVIEW"):
        fenv.pop(k, None)
    olog = os.path.join(state, "outcomes.jsonl")

    def fmrun(*a, env=None):
        return subprocess.run([sys.executable, fm, *a], capture_output=True, text=True, env=env or fenv, timeout=60)

    def lines():
        return [json.loads(x) for x in open(olog)] if os.path.exists(olog) else []

    r = fmrun("receipt", "c1", "blocked", "waiting on the owner gate", "--q",
              "https://discord.com/channels/1/2/3", "--review-rounds", "2", "--ci-first-pass", "no")
    ok(r.returncode == 0, r.stderr)
    L = lines()
    ok(len(L) == 1 and L[0]["card"] == "c1" and L[0]["result"] == "blocked", L)
    ok(L[0]["flow"] == "full" and L[0]["stack"] == "meta-dev" and L[0]["host"] == "rig", L[0])
    ok(L[0]["usageSource"] == "session" and L[0]["tokens"] == u["tokens"] and L[0]["sessions"] == 2, L[0])
    ok(L[0]["reviewRounds"] == 2 and L[0]["reviewRoundsSource"] == "flag" and L[0]["ciFirstPass"] is False, L[0])
    ok(L[0]["session"] == "s2" and L[0]["assignedModel"] == "default" and L[0]["truncated"] is False, L[0])
    ok("outcome logged: model anthropic/claude-opus-5-5" in r.stderr, r.stderr)
    rec = json.load(open(os.path.join(fmdir, "receipts", "c1.json")))
    ok("--usage" not in rec["summary"] and "review-rounds" not in rec["summary"], ("flags not in summary", rec))
    ok(oct(os.stat(olog).st_mode & 0o777) == "0o600", "log is private")

    r = fmrun("receipt", "c1", "blocked", "x", "--review-rounds", "many")
    ok(r.returncode != 0 and "--review-rounds takes" in r.stderr and len(lines()) == 1, ("bad flag refused", r.stderr))
    nops = {k: v for k, v in fenv.items() if k != "PI_SESSION_FILE"}
    r = fmrun("receipt", "c1", "failed", "watchdog: job ended", env=nops)
    Lw = lines()[-1]
    ok(r.returncode == 0 and Lw["usageSource"] == "session" and Lw["session"] == "s2", ("watchdog receipt", Lw, r.stderr))
    L = lines()[:1]
    open(olog, "w").write(json.dumps(L[0]) + "\n")  # keep the numbering of the checks below
    r = fmrun("receipt", "c2", "failed", "x", "--ci-first-pass", "maybe")
    ok(r.returncode != 0 and "--ci-first-pass takes" in r.stderr and len(lines()) == 1, r.stderr)
    r = fmrun("receipt", "c2", "failed", "CI failed first; review round 1", env={**fenv, "PI_SESSION_FILE": fmate})
    L = lines()
    ok(r.returncode == 0 and len(L) == 2 and L[1]["usageSource"] == "none" and L[1]["tokens"] is None, (L, r.stderr))
    ok("no job prompt" in r.stderr and L[1]["host"] == "unknown", r.stderr)
    ok(L[1]["reviewRounds"] == 1 and L[1]["reviewRoundsSource"] == "text" and L[1]["ciFirstPass"] is False, L[1])
    r = fmrun("receipt", "c2", "failed", "boat", "--usage", good, env={**fenv, "FM_RECEIPT_HOST": "boat"})
    L = lines()
    ok(r.returncode == 0 and L[2]["usageSource"] == "bridge" and L[2]["host"] == "boat" and L[2]["tokens"] == u["tokens"],
       (L[2], r.stderr))
    r = fmrun("receipt", "c2", "failed", "boat", "--usage", "{bad", env={**fenv, "FM_RECEIPT_HOST": "boat"})
    L = lines()
    ok(r.returncode == 0 and L[3]["usageSource"] == "none" and "not JSON" in r.stderr, (r.stderr, L[3]))
    r = fmrun("receipt", "c2", "failed", "boat host never reads a rig transcript", env={**fenv, "FM_RECEIPT_HOST": "boat",
                                                                                         "PI_SESSION_FILE": first})
    ok(r.returncode == 0 and lines()[4]["usageSource"] == "none" and lines()[4]["host"] == "boat", lines()[4])
    r = fmrun("receipt", "c2", "failed", "rig job passing --usage", "--usage", good)
    ok(r.returncode == 0 and lines()[5]["usageSource"] == "none" and "only from the Boat bridge" in r.stderr,
       (r.stderr, lines()[5]))
    r = fmrun("receipt", "c2", "failed", "off", env={**fenv, "FM_OUTCOME_LOG": "0"})
    ok(r.returncode == 0 and len(lines()) == 6, "kill switch")
    blocker = os.path.join(d, "file-not-dir")
    open(blocker, "w").write("x")
    r = fmrun("receipt", "c2", "failed", "unwritable", env={**fenv, "FM_STATE_DIR": os.path.join(blocker, "sub")})
    rec2 = json.load(open(os.path.join(fmdir, "receipts", "c2.json")))
    ok(r.returncode == 0 and rec2["summary"] == "unwritable" and "outcome log skipped" in r.stderr, r.stderr)

    r = fmrun("outcomes", "--days", "1")
    ok(r.returncode == 0 and "By model" in r.stdout and "anthropic/claude-opus-5-5" in r.stdout, r.stdout + r.stderr)
    r = fmrun("outcomes", "--json")
    ok(r.returncode == 0 and json.loads(r.stdout)["cards"] == 2, r.stdout)
    r = fmrun("outcomes", "--by", "host,stack")
    ok(r.returncode == 0 and "By host/stack and model" in r.stdout and "rig/meta-dev" in r.stdout, r.stdout)
    ok(fmrun("outcomes", "--by", "nope").returncode == 2, "bad --by field")
    ok(fmrun("outcomes", "--bogus").returncode == 2, "bad option")
    ok(fmrun("outcomes", "--days", "0").returncode == 2, "--days 0 refused")
    scratch = {k: v for k, v in fenv.items() if k not in ("FM_STATE_DIR", "FM_OUTCOMES", "FM_ITEMS")}
    scratch["FM_DIR"] = fmdir  # kit/test.sh style: FM_DIR elsewhere, no FM_ITEMS
    r = fmrun("receipt", "c2", "failed", "scratch tracker", env=scratch)
    sl = os.path.join(fmdir, "outcomes.jsonl")
    ok(r.returncode == 0 and os.path.exists(sl) and json.loads(open(sl).read().splitlines()[-1])["card"] == "c2",
       ("a scratch FM_ITEMS writes its log next to items.json", r.stderr))
    os.unlink(sl)

    # ---------- backfill ----------
    os.unlink(olog)
    os.unlink(old)  # the 30-day-old run would count in a 30-day backfill window
    rd = os.path.join(fmdir, "receipts")
    json.dump({"card": "c9", "result": "done", "summary": "old", "tsMs": now_ms - 40 * 86400000},
              open(os.path.join(rd, "c9.json"), "w"))
    r = fmrun("outcomes", "--backfill", "--dry-run")
    ok(r.returncode == 0 and "2 outcome line(s) would be written" in r.stdout and not os.path.exists(olog), r.stdout)
    r = fmrun("outcomes", "--backfill")
    L = lines()
    ok(r.returncode == 0 and len(L) == 2 and all(x.get("backfill") for x in L), (r.stdout, L))
    c1 = next(x for x in L if x["card"] == "c1")
    ok(c1["usageSource"] == "session" and c1["tokens"]["output"] == u["tokens"]["output"], c1)
    ok(c1["reviewRounds"] is None and c1["reviewRoundsSource"] == "none", "backfill reads only the receipt text")
    ok(c1["flow"] == "full", ("backfill reads the flow from the task file", c1["flow"]))
    r = fmrun("outcomes", "--backfill")
    ok("0 outcome line(s)" in r.stdout and len(lines()) == 2, "backfill never duplicates")


    # ---------- AMS P0.1: ciFirstPass "na" vs null, harnessSha, Winner's-Curse --compare ----------
    ok(O.normalize_ci_first_pass({"ciFirstPass": "na", "ciFirstPassSource": "flag"}) == "na", "explicit na")
    ok(O.normalize_ci_first_pass({"ciFirstPass": None, "ciFirstPassSource": "flag"}) == "na", "legacy flag None -> na")
    ok(O.normalize_ci_first_pass({"ciFirstPass": None, "ciFirstPassSource": "none"}) is None, "true missing -> None")
    ok(O.normalize_ci_first_pass({"ciFirstPass": True, "ciFirstPassSource": "flag"}) is True, "bool True")
    ok(O.normalize_ci_first_pass({"ciFirstPass": False, "ciFirstPassSource": "text"}) is False, "bool False")

    # harnessSha from env override, INSTALLED_FROM snapshot file, git checkout fallback, and missing dir
    ok(O.live_harness_sha({"FM_HARNESS_SHA": "ABCDEF1234567"}) == "abcdef1234567", "explicit harnessSha")
    ok(O.live_harness_sha({"FM_HARNESS_SHA": "not-a-sha"}) is None, "invalid harnessSha rejected")
    ok(O.live_harness_sha({"FM_HARNESS_DIR": os.path.join(d, "nope")}) is None, "missing harness dir -> None")
    hsnap = os.path.join(d, "live-snap")
    os.makedirs(hsnap, exist_ok=True)
    with open(os.path.join(hsnap, "INSTALLED_FROM"), "w") as fh:
        fh.write("ED82C0A55B18D89287D2FE3EB4A00F18FF5DDADA\n")
    ok(O.live_harness_sha({"FM_HARNESS_DIR": hsnap}) == "ed82c0a55b18d89287d2fe3eb4a00f18ff5ddada",
       "INSTALLED_FROM snapshot sha read")
    with open(os.path.join(hsnap, "INSTALLED_FROM"), "w") as fh:
        fh.write("not-a-valid-sha\n")
    ok(O.live_harness_sha({"FM_HARNESS_DIR": hsnap}) is None, "invalid INSTALLED_FROM without git -> None")
    ok(O.live_harness_sha({"FM_HARNESS_DIR": os.getcwd()}) == subprocess.run(
        ["git", "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip().lower(),
       "git HEAD fallback when INSTALLED_FROM absent")

    # Receipt writes ciFirstPass="na", harnessSha, reviewerModel, crossModel
    olog2 = os.path.join(d, "outcomes-p0.jsonl")
    fenv2 = {**fenv, "FM_OUTCOMES": olog2, "FM_HARNESS_SHA": "deadbeef1234567890abcdef1234567890abcdef"}
    head_sha = subprocess.run(["git", "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
    r = fmrun("receipt", "c1", "done", "no ci doc change", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha} (model: antigravity-cli/gemini-4-neon)",
              "--review-rounds", "1", "--ci-first-pass", "na", env=fenv2)
    ok(r.returncode == 0 and "CI first pass na" in r.stderr, (r.returncode, r.stderr))
    row_na = json.loads(open(olog2).read().splitlines()[-1])
    ok(row_na["ciFirstPass"] == "na" and row_na["ciFirstPassSource"] == "flag", row_na)
    ok(row_na["harnessSha"] == "deadbeef1234567890abcdef1234567890abcdef", row_na)
    ok(row_na["reviewerModel"] == "antigravity-cli/gemini-4-neon" and row_na["crossModel"] is True, row_na)

    # Explicit --reviewer-model same family -> crossModel False; invalid reviewer model warns but never fails receipt
    r = fmrun("receipt", "c1", "done", "same model review", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--reviewer-model", "anthropic/claude-opus-5-5",
              "--ci-first-pass", "yes", env=fenv2)
    row_same = json.loads(open(olog2).read().splitlines()[-1])
    ok(r.returncode == 0 and row_same["reviewerModel"] == "anthropic/claude-opus-5-5" and row_same["crossModel"] is False,
       row_same)
    r = fmrun("receipt", "c1", "done", "bad reviewer flag", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--reviewer-model", "bad model!", env=fenv2)
    row_bad = json.loads(open(olog2).read().splitlines()[-1])
    ok(r.returncode == 0 and row_bad["reviewerModel"] is None and row_bad["crossModel"] is None
       and "not a valid provider/model" in r.stderr, (r.stderr, row_bad))

    # Winner's-Curse statistical compare_cohorts tests
    from datetime import datetime, timezone
    def ts_utc(s):
        return int(datetime.fromisoformat(s + "+00:00").timestamp() * 1000)

    def crow(card, result, day, ci=None, ci_src="flag", backfill=False, tot=1000, cross=None):
        return {"v": 1, "card": card, "result": result, "tsMs": ts_utc(day + "T12:00:00"),
                "flow": "full", "host": "rig", "model": "antigravity-cli/gemini-4-neon",
                "tokens": {"input": 100, "output": 100, "cacheRead": 0, "cacheWrite": 0, "total": tot},
                "models": {"antigravity-cli/gemini-4-neon": {"cost": 0.0}},
                "ciFirstPass": ci, "ciFirstPassSource": ci_src, "usageSource": "session",
                "backfill": backfill, "crossModel": cross}

    # 1) N=0 -> Underpowered
    cmp_empty = O.compare_cohorts([], "2026-11-01..2026-11-10", "2026-11-11..2026-11-20", metric="doneRate")
    ok(cmp_empty["verdict"] == "Underpowered" and cmp_empty["underpowered"] is True and cmp_empty["z"] is None, cmp_empty)

    # 2) Verified Gain (powered cohort: 50% -> 85% across 180 vs 180 cards, backfill excluded, dupes deduplicated)
    gain_rows = (
        [crow(f"b{i}", "done" if i < 90 else "failed", "2026-11-05") for i in range(180)]
        + [crow("b0", "failed", "2026-11-01")]  # earlier failed attempt for b0; latest_per_card keeps done
        + [crow(f"bf{i}", "done", "2026-11-05", backfill=True) for i in range(50)]  # backfill excluded
        + [crow(f"c{i}", "done" if i < 153 else "failed", "2026-11-15") for i in range(180)]
    )
    cmp_gain = O.compare_cohorts(gain_rows, "2026-11-01..2026-11-10", "2026-11-11..2026-11-20", metric="doneRate")
    ok(cmp_gain["verdict"] == "Verified Gain" and cmp_gain["base"]["cards"] == 180 and cmp_gain["base"]["successes"] == 90
       and cmp_gain["cand"]["successes"] == 153 and cmp_gain["z"] >= 1.96 and cmp_gain["pValue"] < 0.05
       and cmp_gain["underpowered"] is False, cmp_gain)

    # 3) Regression (85% -> 50%)
    cmp_reg = O.compare_cohorts(gain_rows, "2026-11-11..2026-11-20", "2026-11-01..2026-11-10", metric="doneRate")
    ok(cmp_reg["verdict"] == "Regression" and cmp_reg["z"] <= -1.96, cmp_reg)

    # 4) Within Noise (large powered cohort: 60% -> 63% across 200 vs 200)
    noise_rows = (
        [crow(f"b{i}", "done" if i < 120 else "failed", "2026-11-05") for i in range(200)]
        + [crow(f"c{i}", "done" if i < 126 else "failed", "2026-11-15") for i in range(200)]
    )
    cmp_noise = O.compare_cohorts(noise_rows, "2026-11-01..2026-11-10", "2026-11-11..2026-11-20", metric="doneRate")
    ok(cmp_noise["verdict"] == "Within Noise" and cmp_noise["underpowered"] is False, cmp_noise)

    # 5) Underpowered small cohort (5 vs 5, 60% -> 80%)
    small_rows = (
        [crow(f"b{i}", "done" if i < 3 else "failed", "2026-11-05") for i in range(5)]
        + [crow(f"c{i}", "done" if i < 4 else "failed", "2026-11-15") for i in range(5)]
    )
    cmp_small = O.compare_cohorts(small_rows, "2026-11-01..2026-11-10", "2026-11-11..2026-11-20", metric="doneRate")
    ok(cmp_small["verdict"] == "Underpowered" and cmp_small["underpowered"] is True, cmp_small)

    # 6) Guardrail trip (medianTokens > 1.5x blocks Verified Gain)
    tok_rows = (
        [crow(f"b{i}", "done" if i < 50 else "failed", "2026-11-05", tot=1000) for i in range(100)]
        + [crow(f"c{i}", "done" if i < 85 else "failed", "2026-11-15", tot=2000) for i in range(100)]
    )
    cmp_tok = O.compare_cohorts(tok_rows, "2026-11-01..2026-11-10", "2026-11-11..2026-11-20", metric="doneRate")
    ok(cmp_tok["verdict"] == "Blocked by Guardrails" and not cmp_tok["guardrails"]["ok"]
       and any("medianTokens" in w for w in cmp_tok["guardrails"]["warnings"]), cmp_tok)

    # 6b) Cross-cohort card deduplication: card failing in base and succeeding in cand counts ONLY in cand
    xcoh_rows = [
        crow("shared-card", "failed", "2026-11-05"),
        crow("shared-card", "done", "2026-11-15"),
        crow("base-only", "done", "2026-11-05"),
    ]
    cmp_xcoh = O.compare_cohorts(xcoh_rows, "2026-11-01..2026-11-10", "2026-11-11..2026-11-20", metric="doneRate")
    ok(cmp_xcoh["base"]["cards"] == 1 and cmp_xcoh["cand"]["cards"] == 1
       and cmp_xcoh["base"]["successes"] == 1 and cmp_xcoh["cand"]["successes"] == 1, cmp_xcoh)

    # 6c) Unrounded z boundary: z=1.9596 (p=0.05004 > 0.05) must NOT be labeled Verified Gain
    # 213/400 (0.5325) vs 241/400 (0.6025) -> z_raw = 1.999; 214/400 vs 241/400 -> z_raw = 1.928;
    # Find exact k1,k2 with 1.9595 <= z_raw < 1.95996: e.g. 5000 vs 5000: 2500/5000 vs 2598/5000 -> z_raw = 1.9603, 2597 -> 1.9403.
    # Use 50000 vs 50000: 25000/50000 vs 25310/50000 -> z_raw = 1.9606; 25309 -> 1.9543. Test ztest directly + compare_cohorts!
    zt_edge = O.two_proportion_ztest(25000, 50000, 25309, 50000)
    ok(zt_edge["zRaw"] < O.Z_CRIT_05 and zt_edge["pRaw"] > 0.05, zt_edge)

    # 7) ciFirstPassRate excludes explicit "na" and legacy flag None, and supports field=value crossModel compare
    ci_rows = (
        [crow(f"b{i}", "done", "2026-11-05", ci=(i < 50), cross=False) for i in range(100)]
        + [crow(f"bna{i}", "done", "2026-11-05", ci="na", cross=False) for i in range(10)]
        + [crow(f"bleg{i}", "done", "2026-11-05", ci=None, ci_src="flag", cross=False) for i in range(5)]
        + [crow(f"c{i}", "done", "2026-11-15", ci=(i < 85), cross=True) for i in range(100)]
    )
    cmp_ci = O.compare_cohorts(ci_rows, "crossModel=false", "crossModel=true", metric="ciFirstPassRate")
    ok(cmp_ci["verdict"] == "Verified Gain" and cmp_ci["base"]["trials"] == 100 and cmp_ci["base"]["ciNa"] == 15
       and cmp_ci["cand"]["trials"] == 100, cmp_ci)

    # 8) CLI --compare + FM_OUTCOME_COMPARE=0 kill switch + --assign-review + FM_CROSS_MODEL_REVIEW=0
    clog = os.path.join(d, "cmp.jsonl")
    jl(clog, gain_rows)
    r = fmrun("outcomes", "--compare", "2026-11-01..2026-11-10", "2026-11-11..2026-11-20",
              "--metric", "doneRate", "--file", clog, "--json")
    ok(r.returncode == 0 and json.loads(r.stdout)["verdict"] == "Verified Gain", (r.stdout, r.stderr))
    r = fmrun("outcomes", "--compare", "2026-11-01..2026-11-10", "2026-11-11..2026-11-20",
              "--file", clog, env={**fenv, "FM_OUTCOME_COMPARE": "0"})
    ok(r.returncode == 2 and "FM_OUTCOME_COMPARE=0" in r.stderr, (r.returncode, r.stderr))

    a1 = O.assign_cross_model_review("card-alpha", "antigravity-cli/gemini-4-neon", env={})
    a2 = O.assign_cross_model_review("card-alpha", "antigravity-cli/gemini-4-neon", env={})
    ok(a1 == a2 and a1["bucket"] in (0, 1) and a1["enabled"] is True, a1)
    # Verify both buckets occur across sample ids and suggested model flips on treatment
    arms = {O.assign_cross_model_review(f"card-{i}", "antigravity-cli/gemini-4-neon", env={})["arm"] for i in range(20)}
    ok(arms == {"control", "treatment"}, arms)
    t_card = next(f"card-{i}" for i in range(20)
                  if O.assign_cross_model_review(f"card-{i}", "antigravity-cli/gemini-4-neon", env={})["bucket"] == 1)
    at = O.assign_cross_model_review(t_card, "antigravity-cli/gemini-4-neon", env={})
    ok(at["crossModel"] is True and at["suggestedReviewerModel"] == "anthropic/claude-opus-5-5", at)
    a_off = O.assign_cross_model_review(t_card, "antigravity-cli/gemini-4-neon", env={"FM_CROSS_MODEL_REVIEW": "0"})
    ok(a_off["enabled"] is False and a_off["arm"] == "disabled" and a_off["crossModel"] is False, a_off)
    r = fmrun("outcomes", "--assign-review", t_card, "--worker-model", "antigravity-cli/gemini-4-neon", "--json")
    ok(r.returncode == 0 and json.loads(r.stdout)["arm"] == "treatment", (r.stdout, r.stderr))
    r = fmrun("outcomes", "--assign-review", t_card, "--compare", "2026-11-01..2026-11-10", "2026-11-11..2026-11-20", "--file", clog)
    ok(r.returncode == 2 and "mutually exclusive" in r.stderr, (r.returncode, r.stderr))
    ok(fmrun("outcomes", "--assign-review", "--json").returncode == 2, "--assign-review rejects flag-like value")
    ok(fmrun("outcomes", "--assign-review", t_card, "--worker-model", "bad-no-slash").returncode == 2, "bad --worker-model")
    ok(fmrun("outcomes", "--metric", "doneRate", "--file", clog).returncode == 2, "--metric requires --compare")
    ok(fmrun("outcomes", "--worker-model", "antigravity-cli/gemini-4-neon").returncode == 2, "--worker-model requires --assign-review")
    ok(fmrun("outcomes", "--compare", "2026-11-01..2026-11-10", "2026-11-11..2026-11-20", "--days", "7", "--file", clog).returncode == 2,
       "--days refused with --compare")
    ok(O.extract_reviewer_model(None, ["Agent review: abc1234, model: anthropic/claude-opus-5-5."])[0] == "anthropic/claude-opus-5-5",
       "trailing period stripped from reviewer model evidence")
    cmp_ov = O.compare_cohorts([crow("ov1", "done", "2026-11-05")], "2026-11-01..2026-11-10", "2026-11-01..2026-11-10")
    ok(cmp_ov["overlapExcluded"] == 1 and "Overlap note: 1 card(s)" in O.render_compare_text(cmp_ov), cmp_ov)

    # ---------- Cross-model review wiring: cached quota, assignment, prompt, and fm receipt warnings ----------
    qdir = os.path.join(d, "quota")
    os.makedirs(qdir, exist_ok=True)
    p_both = os.path.join(qdir, "both.json")
    p_no_ant = os.path.join(qdir, "no-ant.json")
    p_only_gem = os.path.join(qdir, "only-gem.json")
    p_collide = os.path.join(qdir, "collide.json")
    p_stale = os.path.join(qdir, "stale.json")
    p_future = os.path.join(qdir, "future.json")
    p_google_ag = os.path.join(qdir, "google-ag.json")
    l_empty = os.path.join(qdir, "lane-empty.json")
    l_gem_paused = os.path.join(qdir, "lane-gem.json")
    l_all_paused = os.path.join(qdir, "lane-all.json")
    l_ant_paused = os.path.join(qdir, "lane-ant.json")
    l_opus_paused = os.path.join(qdir, "lane-opus.json")

    def _wjson(path, obj):
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(obj, fh)

    _wjson(p_both, {"generatedAt": now_ms - 60_000, "providers": [
        {"id": "anthropic", "state": "ok", "rows": [
            {"account": "je*", "name": "Claude", "window": "7 Day", "pct": 10, "status": "ok"},
            {"account": "je*", "name": "Claude (Fable)", "window": "7 Day", "pct": 100, "status": "exhausted"},
        ]},
        {"id": "antigravity-cli", "state": "ok", "rows": [
            {"account": "js*7@*", "name": "Gemini Models", "window": "7 days", "pct": 40, "status": "ok"},
            {"account": "js*7@*", "name": "Gemini Models", "window": "5 hours", "pct": 5, "status": "ok"},
            {"account": "js*7@*", "name": "Claude and GPT models", "window": "7 days", "pct": 0, "status": "ok"},
        ]},
    ]})
    # Direct Anthropic exhausted, but Antigravity 3p Claude still open -> opusOpen True, preferredClaudeModel = antigravity-cli/claude-opus-5-5
    _wjson(p_no_ant, {"generatedAt": now_ms - 60_000, "providers": [
        {"id": "anthropic", "state": "full", "rows": [
            {"account": "je*", "name": "Claude", "window": "7 Day", "pct": 100, "status": "exhausted"},
        ]},
        {"id": "antigravity-cli", "state": "ok", "rows": [
            {"account": "js*7@*", "name": "Gemini Models", "window": "7 days", "pct": 30, "status": "ok"},
            {"account": "js*7@*", "name": "Claude and GPT models", "window": "7 days", "pct": 15, "status": "ok"},
        ]},
    ]})
    # Both direct Anthropic and 3p exhausted -> only Gemini open
    _wjson(p_only_gem, {"generatedAt": now_ms - 60_000, "providers": [
        {"id": "anthropic", "state": "full", "rows": [
            {"account": "je*", "name": "Claude", "window": "7 Day", "pct": 100, "status": "exhausted"},
        ]},
        {"id": "antigravity-cli", "state": "warn", "rows": [
            {"account": "js*7@*", "name": "Gemini Models", "window": "7 days", "pct": 30, "status": "ok"},
            {"account": "js*7@*", "name": "Claude and GPT models", "window": "7 days", "pct": 100, "status": "exhausted"},
        ]},
    ]})
    # Colliding redacted account labels: first js*7@* is exhausted, second js*7@* is open
    _wjson(p_collide, {"generatedAt": now_ms - 60_000, "providers": [
        {"id": "anthropic", "state": "warn", "rows": [
            {"account": "js*7@*", "name": "Claude", "window": "7 Day", "pct": 100, "status": "exhausted"},
            {"account": "js*7@*", "name": "Claude", "window": "7 Day", "pct": 12, "status": "ok"},
        ]},
        {"id": "antigravity-cli", "state": "warn", "rows": [
            {"account": "account", "name": "Gemini Models", "window": "7 days", "pct": 100, "status": "exhausted"},
            {"account": "account", "name": "Gemini Models", "window": "5 hours", "pct": 0, "status": "ok"},
            {"account": "account", "name": "Gemini Models", "window": "7 days", "pct": 25, "status": "ok"},
            {"account": "account", "name": "Gemini Models", "window": "5 hours", "pct": 10, "status": "ok"},
        ]},
    ]})
    _wjson(p_stale, {"generatedAt": now_ms - (O.PROVIDERS_MAX_AGE_MS + 60_000), "providers": [
        {"id": "anthropic", "state": "ok", "rows": [{"account": "a", "name": "Claude", "window": "7d", "pct": 0, "status": "ok"}]},
        {"id": "antigravity-cli", "state": "ok", "rows": [{"account": "a", "name": "Gemini Models", "window": "7d", "pct": 0, "status": "ok"}]},
    ]})
    _wjson(p_future, {"generatedAt": now_ms + (O.PROVIDERS_FUTURE_SKEW_MS + 60_000), "providers": [
        {"id": "anthropic", "state": "ok", "rows": [{"account": "a", "name": "Claude", "window": "7d", "pct": 0, "status": "ok"}]},
        {"id": "antigravity-cli", "state": "ok", "rows": [{"account": "a", "name": "Gemini Models", "window": "7d", "pct": 0, "status": "ok"}]},
    ]})
    # OMP google-antigravity fallback id with 3p Claude rows only
    _wjson(p_google_ag, {"generatedAt": now_ms - 60_000, "providers": [
        {"id": "anthropic", "state": "full", "rows": [{"account": "je*", "name": "Claude", "window": "7d", "pct": 100, "status": "exhausted"}]},
        {"id": "google-antigravity", "state": "ok", "rows": [{"account": "js*", "name": "Claude & GPT (shared)", "window": "7d", "pct": 20, "status": "ok"}]},
    ]})
    _wjson(l_empty, {"groups": {}})
    _wjson(l_gem_paused, {"groups": {"gemini": {"pausedUntilMs": now_ms + 300_000}}})
    _wjson(l_all_paused, {"pausedUntilMs": now_ms + 300_000})
    _wjson(l_ant_paused, {"groups": {"anthropic": {"pausedUntilMs": now_ms + 300_000}}})
    _wjson(l_opus_paused, {"groups": {"anthropic": {"pausedUntilMs": now_ms + 300_000}, "3p": {"pausedUntilMs": now_ms + 300_000}}})

    q_both = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_both["bothOpen"] is True and q_both["geminiOpen"] is True and q_both["opusOpen"] is True
       and q_both["preferredClaudeModel"] == "anthropic/claude-opus-5-5", q_both)
    q_no_ant = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_no_ant, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_no_ant["bothOpen"] is True and q_no_ant["anthropicOpen"] is False and q_no_ant["agClaudeOpen"] is True
       and q_no_ant["preferredClaudeModel"] == "antigravity-cli/claude-opus-5-5", q_no_ant)
    q_ant_p = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_ant_paused}, now_ms=now_ms)
    ok(q_ant_p["bothOpen"] is True and q_ant_p["anthropicOpen"] is False
       and q_ant_p["preferredClaudeModel"] == "antigravity-cli/claude-opus-5-5", q_ant_p)
    q_only_gem = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_only_gem, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_only_gem["bothOpen"] is False and q_only_gem["geminiOpen"] is True and q_only_gem["opusOpen"] is False, q_only_gem)
    q_collide = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_collide, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_collide["bothOpen"] is True and q_collide["geminiOpen"] is True and q_collide["anthropicOpen"] is True, q_collide)
    q_gem_p = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_gem_paused}, now_ms=now_ms)
    ok(q_gem_p["bothOpen"] is False and q_gem_p["geminiOpen"] is False and q_gem_p["opusOpen"] is True, q_gem_p)
    q_all_p = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_all_paused}, now_ms=now_ms)
    ok(q_all_p["bothOpen"] is False and q_all_p["geminiOpen"] is False and q_all_p["opusOpen"] is False, q_all_p)
    q_opus_p = O.cross_model_quota_status({"FM_PROVIDERS_JSON": os.path.join(qdir, "none.json"), "FM_NEON_LANE_JSON": l_opus_paused}, now_ms=now_ms)
    ok(q_opus_p["bothOpen"] is False and q_opus_p["opusOpen"] is False, q_opus_p)
    q_stale = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_stale, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_stale["bothOpen"] is False and q_stale["stale"] is True, q_stale)
    q_future = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_future, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_future["bothOpen"] is False and q_future["stale"] is True, q_future)
    q_gag = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_google_ag, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_gag["opusOpen"] is True and q_gag["agClaudeOpen"] is True and q_gag["preferredClaudeModel"] == "antigravity-cli/claude-opus-5-5", q_gag)
    # Unknown 3p + only anthropic paused (no providers.json) -> opusOpen stays None (does not assume 3p is drained)
    q_ant_only_p = O.cross_model_quota_status({"FM_PROVIDERS_JSON": os.path.join(qdir, "none.json"), "FM_NEON_LANE_JSON": l_ant_paused}, now_ms=now_ms)
    ok(q_ant_only_p["anthropicOpen"] is False and q_ant_only_p["agClaudeOpen"] is None and q_ant_only_p["opusOpen"] is None, q_ant_only_p)
    # Fable-only Anthropic rows with state="ok" fall back to provider state instead of returning None
    p_fable_only = os.path.join(qdir, "fable-only.json")
    _wjson(p_fable_only, {"generatedAt": now_ms - 60_000, "providers": [
        {"id": "anthropic", "state": "ok", "rows": [{"account": "je*", "name": "Claude (Fable)", "window": "7d", "pct": 10, "status": "ok"}]},
        {"id": "antigravity-cli", "state": "ok", "rows": [{"account": "js*", "name": "Gemini Models", "window": "7d", "pct": 10, "status": "ok"}]},
    ]})
    q_fable = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_fable_only, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_fable["anthropicOpen"] is True and q_fable["bothOpen"] is True and q_fable["preferredClaudeModel"] == "anthropic/claude-opus-5-5", q_fable)
    # One exhausted non-Neon Gemini group (e.g. Orchestrator) does not block Gemini Models on the same account
    p_multi_gem = os.path.join(qdir, "multi-gem.json")
    _wjson(p_multi_gem, {"generatedAt": now_ms - 60_000, "providers": [
        {"id": "anthropic", "state": "ok", "rows": [{"account": "je*", "name": "Claude", "window": "7d", "pct": 5, "status": "ok"}]},
        {"id": "antigravity-cli", "state": "warn", "rows": [
            {"account": "js*", "name": "Orchestrator", "window": "7d", "pct": 100, "status": "exhausted"},
            {"account": "js*", "name": "Gemini Models", "window": "7d", "pct": 20, "status": "ok"},
        ]},
    ]})
    q_mgem = O.cross_model_quota_status({"FM_PROVIDERS_JSON": p_multi_gem, "FM_NEON_LANE_JSON": l_empty}, now_ms=now_ms)
    ok(q_mgem["geminiOpen"] is True and q_mgem["bothOpen"] is True, q_mgem)

    # normalize_model_id strips thinking suffixes and rejects non-provider aliases
    ok(O.normalize_model_id("antigravity-cli/gemini-4-neon:high") == "antigravity-cli/gemini-4-neon", "strip :high")
    ok(O.normalize_model_id("anthropic/claude-opus-5-5:auto") == "anthropic/claude-opus-5-5", "strip :auto")
    ok(O.normalize_model_id("default") is None and O.normalize_model_id("opus") is None, "reject bare aliases")

    # review_assignment_for_job + format_review_prompt (treatment, control, 3p fallback, quota fallback, base_ref=None, file kill switch)
    c_card = next(f"card-{i}" for i in range(20)
                  if O.assign_cross_model_review(f"card-{i}", "antigravity-cli/gemini-4-neon", env={})["bucket"] == 0)
    p_tr = O.review_assignment_for_job(t_card, "antigravity-cli/gemini-4-neon:high",
                                       env={"FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_empty, "FM_SPAWN_STATE": qdir}, now_ms=now_ms)
    ok(p_tr["arm"] == "treatment" and p_tr["effectiveReviewerModel"] == "anthropic/claude-opus-5-5" and not p_tr["quotaFallback"], p_tr)
    pr_tr = O.format_review_prompt(p_tr, base_ref="origin/main")
    ok("omp -p --no-session --no-tools --tools=read,grep --max-time=5m --model anthropic/claude-opus-5-5" in pr_tr
       and f"git diff origin/main...HEAD > /tmp/{t_card}-review.diff" in pr_tr
       and "--reviewer-model anthropic/claude-opus-5-5" in pr_tr and "fall back" in pr_tr, pr_tr)
    pr_nobase = O.format_review_prompt(p_tr, base_ref=None)
    ok("None...HEAD" not in pr_nobase and f"git diff origin/HEAD...HEAD > /tmp/{t_card}-review.diff" in pr_nobase, pr_nobase)

    p_tr_3p = O.review_assignment_for_job(t_card, "antigravity-cli/gemini-4-neon",
                                          env={"FM_PROVIDERS_JSON": p_no_ant, "FM_NEON_LANE_JSON": l_empty, "FM_SPAWN_STATE": qdir}, now_ms=now_ms)
    ok(p_tr_3p["effectiveReviewerModel"] == "antigravity-cli/claude-opus-5-5" and not p_tr_3p["quotaFallback"], p_tr_3p)

    p_tr_fb = O.review_assignment_for_job(t_card, "antigravity-cli/gemini-4-neon",
                                          env={"FM_PROVIDERS_JSON": p_only_gem, "FM_NEON_LANE_JSON": l_empty, "FM_SPAWN_STATE": qdir}, now_ms=now_ms)
    ok(p_tr_fb["quotaFallback"] is True and p_tr_fb["effectiveReviewerModel"] == "antigravity-cli/gemini-4-neon", p_tr_fb)
    ok("quota-fallback: opus quota exhausted" in O.format_review_prompt(p_tr_fb), O.format_review_prompt(p_tr_fb))

    p_ct = O.review_assignment_for_job(c_card, "antigravity-cli/gemini-4-neon:medium",
                                       env={"FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_empty, "FM_SPAWN_STATE": qdir}, now_ms=now_ms)
    ok(p_ct["arm"] == "control" and p_ct["effectiveReviewerModel"] == "antigravity-cli/gemini-4-neon", p_ct)
    pr_ct = O.format_review_prompt(p_ct, base_ref="origin/main")
    ok("arm=control, same-model" in pr_ct and "omp -p --no-session --no-tools --tools=read,grep --max-time=5m --model antigravity-cli/gemini-4-neon" in pr_ct, pr_ct)

    # File kill switch cross-model-review.off disables assignment and warnings
    off_dir = os.path.join(qdir, "off-state")
    os.makedirs(off_dir, exist_ok=True)
    open(os.path.join(off_dir, O.CROSS_MODEL_OFF_FILE), "w").close()
    p_foff = O.review_assignment_for_job(t_card, "antigravity-cli/gemini-4-neon", env={"FM_SPAWN_STATE": off_dir}, now_ms=now_ms)
    # CLI fm outcomes --assign-review exposes quotaFallback, effectiveReviewerModel, quota, and normalizes thinking suffix
    r_ar_json = fmrun("outcomes", "--assign-review", t_card, "--worker-model", "antigravity-cli/gemini-4-neon:high", "--json",
                      env={**fenv, "FM_PROVIDERS_JSON": p_only_gem, "FM_NEON_LANE_JSON": l_empty, "FM_SPAWN_STATE": qdir})
    ar_doc = json.loads(r_ar_json.stdout)
    ok(r_ar_json.returncode == 0 and ar_doc["quotaFallback"] is True
       and ar_doc["effectiveReviewerModel"] == "antigravity-cli/gemini-4-neon"
       and ar_doc["workerModel"] == "antigravity-cli/gemini-4-neon"
       and ar_doc["quota"]["opusOpen"] is False, ar_doc)
    r_ar_txt = fmrun("outcomes", "--assign-review", t_card, "--worker-model", "antigravity-cli/gemini-4-neon:high",
                     env={**fenv, "FM_PROVIDERS_JSON": p_only_gem, "FM_NEON_LANE_JSON": l_empty, "FM_SPAWN_STATE": qdir})
    ok(r_ar_txt.returncode == 0 and "[quota-fallback: opus quota exhausted]" in r_ar_txt.stdout, r_ar_txt.stdout)
    ok(p_foff["enabled"] is False and O.format_review_prompt(p_foff) == "", p_foff)

    # End-to-end fm receipt missing-reviewerModel warning tests
    olog_w = os.path.join(d, "outcomes-warn.jsonl")
    w_base = {**fenv, "FM_OUTCOMES": olog_w, "FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_empty, "FM_SPAWN_STATE": qdir}
    # 1) Rig Flow: full done receipt omitting reviewerModel while both labs have quota -> warns, exits 0
    r = fmrun("receipt", "c1", "done", "shipped without reviewer flag", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes", env=w_base)
    ok(r.returncode == 0 and "warning: outcome log: reviewerModel omitted on Flow: full rig done receipt" in r.stderr
       and "reviewer -" in r.stderr, (r.returncode, r.stderr))
    # 2) Passing --reviewer-model suppresses warning and prints reviewer in stderr summary
    r = fmrun("receipt", "c1", "done", "shipped with reviewer flag", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--reviewer-model", "antigravity-cli/gemini-4-neon",
              "--review-rounds", "1", "--ci-first-pass", "yes", env=w_base)
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr
       and "reviewer antigravity-cli/gemini-4-neon" in r.stderr, (r.returncode, r.stderr))
    # 3) Passing (model: ...) in Agent review evidence suppresses warning
    r = fmrun("receipt", "c1", "done", "shipped with evidence model", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha} (model: antigravity-cli/gemini-4-neon)",
              "--review-rounds", "1", "--ci-first-pass", "yes", env=w_base)
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 4) Agent review: none (<reason>) followed by another --evidence suppresses warning
    r = fmrun("receipt", "c1", "done", "docs only no code diff", "--verified", "tests",
              "--evidence", "Agent review: none (docs only, no code diff)", "--evidence", "CI green",
              "--ci-first-pass", "na", env=w_base)
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 5) --review-rounds 0 suppresses warning
    r = fmrun("receipt", "c1", "done", "zero rounds", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "0", "--ci-first-pass", "na", env=w_base)
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 6) Only one lab open -> no warning
    r = fmrun("receipt", "c1", "done", "single lab open", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes",
              env={**w_base, "FM_PROVIDERS_JSON": p_only_gem})
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 7) Gemini paused in neon-lane.json -> no warning
    r = fmrun("receipt", "c1", "done", "gemini paused", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes",
              env={**w_base, "FM_NEON_LANE_JSON": l_gem_paused})
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 8) Stale providers.json -> no warning
    r = fmrun("receipt", "c1", "done", "stale providers", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes",
              env={**w_base, "FM_PROVIDERS_JSON": p_stale})
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 9) Flow: short -> no warning
    r = fmrun("receipt", "c1", "done", "short flow edit", "--flow", "short", "--verified", "tests",
              "--evidence", "unit test pass", env=w_base)
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 10) blocked receipt -> no warning
    r = fmrun("receipt", "c1", "blocked", "waiting on owner", "--q", "https://discord.com/channels/1/2/3", env=w_base)
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 11) Boat host -> no warning
    r = fmrun("receipt", "c1", "done", "boat done", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes",
              env={**w_base, "FM_RECEIPT_HOST": "boat"})
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 12) Unknown/Mac host (no local rig transcript, no FM_RECEIPT_HOST=rig) -> no warning
    r = fmrun("receipt", "c2", "done", "no rig transcript", "--flow", "full", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes",
              env={**w_base, "PI_SESSION_FILE": fmate})
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 13) Kill switch FM_CROSS_MODEL_REVIEW=0 -> no warning
    r = fmrun("receipt", "c1", "done", "env switch off", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes",
              env={**w_base, "FM_CROSS_MODEL_REVIEW": "0"})
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 14) File kill switch cross-model-review.off -> no warning
    r = fmrun("receipt", "c1", "done", "file switch off", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes",
              env={**w_base, "FM_SPAWN_STATE": off_dir})
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))
    # 15) FM_OUTCOME_LOG=0 -> no warning
    r = fmrun("receipt", "c1", "done", "outcome log off", "--verified", "tests",
              "--evidence", f"Agent review: {head_sha}", "--review-rounds", "1", "--ci-first-pass", "yes",
              env={**w_base, "FM_OUTCOME_LOG": "0"})
    ok(r.returncode == 0 and "reviewerModel omitted" not in r.stderr, (r.returncode, r.stderr))

print(f"ok {n} checks")
