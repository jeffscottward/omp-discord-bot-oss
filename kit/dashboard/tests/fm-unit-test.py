#!/usr/bin/env python3
"""fm unit tests on a temp fixture (FM_ITEMS); the live items.json is never touched.
Contract (owner 2026-10-19): q/src are Discord message links only; other links go in `l`."""
import json, os, subprocess, sys, tempfile

# fm under test: $FM_BIN, else the kit copy (kit/bin/fm).
FM = os.environ.get("FM_BIN") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "bin", "fm")
D = "https://discord.com/channels/1/2/3"
GH = "https://github.com/x/y/pull/1"
fails = 0

def run(*args):
    env = dict(os.environ, FM_ITEMS=items, FM_BY="unit-test")
    env.pop("FM_AUTO", None)
    return subprocess.run([sys.executable, FM, *args], env=env, capture_output=True, text=True)

def check(name, cond, info=""):
    global fails
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else f"  {info}"))
    fails += 0 if cond else 1

def card(i):
    return next((x for x in json.load(open(items))["items"] if x["id"] == i), None)

with tempfile.TemporaryDirectory() as tmp:
    items = os.path.join(tmp, "items.json")
    json.dump({"updated": "", "items": [{"id": "c1", "t": "t", "area": "a", "s": "partial", "n": ""}]}, open(items, "w"))

    r = run("q", "c1", GH); check("fm q rejects GitHub", r.returncode != 0 and "`l` field" in r.stderr, r.stderr)
    r = run("q", "c1", D); check("fm q accepts Discord", r.returncode == 0 and card("c1").get("q") == D, r.stderr)
    r = run("q", "c1", "-"); check("fm q - removes", r.returncode == 0 and "q" not in card("c1"))
    r = run("field", "c1", "src", GH); check("fm field src rejects GitHub", r.returncode != 0 and "src" not in card("c1"), r.stderr)
    r = run("field", "c1", "src", "https://discord.com/channels/"); check("fm field src rejects bare prefix", r.returncode != 0)
    CH = "https://discord.com/channels/1/2"
    r = run("field", "c1", "src", CH); check("fm field src rejects a channel-only link", r.returncode != 0 and "src" not in card("c1"), r.stderr)
    r = run("q", "c1", CH + "/"); check("fm q rejects a channel-only link", r.returncode != 0, r.stderr)
    r = run("field", "c1", "src", D); check("fm field src accepts Discord", r.returncode == 0 and card("c1").get("src") == D, r.stderr)
    r = run("field", "c1", "src", "-"); check("fm field src - removes", r.returncode == 0 and "src" not in card("c1"))
    r = run("field", "c1", "q", GH); check("fm field q refused (use fm q)", r.returncode != 0 and "q" not in card("c1"))
    r = run("field", "c1", "l", GH); check("fm field l accepts GitHub", r.returncode == 0 and card("c1").get("l") == GH, r.stderr)
    r = run("add", "c2", "waiting", "a", "title", "--src", GH); check("fm add --src rejects GitHub", r.returncode != 0 and card("c2") is None, r.stderr)
    r = run("add", "c2", "waiting", "a", "title", "--q", "http://discord.com/channels/1/2/3"); check("fm add --q rejects http", r.returncode != 0 and card("c2") is None)
    r = run("add", "c2", "blocked", "a", "title", "--src", D, "--action", "answer"); check("fm add --src --action refused: an owner action needs a menu q (card fm-needsyou-dead-link-audit)", r.returncode != 0 and card("c2") is None and "menu link" in r.stderr, r.stderr)
    r = run("add", "c2", "blocked", "a", "title", "--src", D); check("fm add --src accepts Discord", r.returncode == 0 and card("c2").get("src") == D, r.stderr)
    r = run("receipt", "c1", "blocked", "x", "--src", GH); check("fm receipt --src rejects GitHub", r.returncode != 0 and not os.path.exists(os.path.join(tmp, "receipts", "c1.json")), r.stderr)
    r = run("receipt", "c1", "blocked", "x", "--q", GH); check("fm receipt --q rejects GitHub", r.returncode != 0)
    # Card fm-receipt-prose-time-gate-guard: prose time gate needs --until/--window.
    r = run("receipt", "c1", "blocked", "run only after 13:15 ET on 2026-11-27"); check("fm receipt refuses prose time gate", r.returncode != 0 and "--until" in r.stderr, r.stderr)
    r = run("receipt", "c1", "blocked", "waits until tomorrow"); check("fm receipt refuses prose date gate", r.returncode != 0, r.stderr)
    r = run("receipt", "c1", "blocked", "run after 13:15 ET", "--until", "2026-11-27T13:15-05:00"); check("fm receipt accepts time gate with --until", r.returncode == 0, r.stderr)
    r = run("receipt", "c1", "blocked", "deploy after market close", "--window", "market-closed"); check("fm receipt accepts time gate with --window", r.returncode == 0, r.stderr)
    r = run("receipt", "c1", "blocked", "waiting on CI: PR #3, 4 jobs queued ahead since 13:05Z"); check("fm receipt allows CI wait with a past time", r.returncode == 0, r.stderr)
    r = run("receipt", "c1", "blocked", "log at 13:15 shows crash", "--no-time-gate"); check("fm receipt --no-time-gate overrides", r.returncode == 0, r.stderr)
    for fp in ("needs owner decision on open PR", "crashed at 13:15 in prod", "test failed on 2026-11-27 run"):
        r = run("receipt", "c1", "blocked", fp); check(f"fm receipt: no time gate in {fp!r}", r.returncode == 0, r.stderr)
    r = run("receipt", "c1", "blocked", "resume after 2026-11-27T13:15"); check("fm receipt refuses ISO date-time gate", r.returncode != 0, r.stderr)
    r = run("receipt", "c1", "blocked", "blocked on monitoring setup"); check("fm receipt: 'on monitoring' is no time gate", r.returncode == 0, r.stderr)
    r = run("receipt", "c1", "done", "ok", "--verified", "tests", "--evidence", GH); check("fm receipt evidence may be GitHub", r.returncode == 0 and os.path.exists(os.path.join(tmp, "receipts", "c1.json")), r.stderr)
    r = run("set", "c1", "open"); check("fm set open needs q", r.returncode != 0)

    # fm why (blocker-tracks, 2026-10-23): chains, multi-parent, cycles, missing cards.
    json.dump({"updated": "", "items": [
        {"id": "q", "t": "q", "s": "waiting", "q": D, "action": "answer"}, {"id": "c", "t": "c", "s": "running", "job": "tab"},
        {"id": "a", "t": "a", "s": "partial", "blockedBy": "b"}, {"id": "b", "t": "b", "s": "partial", "blockedBy": ["q", "c"]},
        {"id": "x", "t": "x", "s": "partial", "blockedBy": "y"}, {"id": "y", "t": "y", "s": "partial", "blockedBy": "x"},
        {"id": "m", "t": "m", "s": "partial", "blockedBy": "gone"}, {"id": "e", "t": "e", "s": "partial", "blockedBy": "ext:vendor"}]}, open(items, "w"))
    r = run("why", "a"); check("fm why multi-parent", "owner    q <- b <- a" in r.stdout and "bot      c <- b <- a" in r.stdout, r.stdout)
    r = run("why", "x"); check("fm why cycle", r.returncode == 0 and "cycle" in r.stdout, r.stdout + r.stderr)
    r = run("why", "m"); check("fm why missing card", "unknown  gone <- m" in r.stdout, r.stdout)
    r = run("why", "e"); check("fm why external", r.stdout.startswith("external"), r.stdout)
    json.dump({"updated": "", "items": [
        {"id": "g", "t": "Gate", "s": "partial", "until": "2099-01-01T00:00:00Z"}, {"id": "p", "t": "Past", "s": "partial", "until": "2000-01-01T00:00:00Z"},
        {"id": "h", "t": "h", "s": "partial", "blockedBy": "gate"}, {"id": "k", "t": "k", "s": "partial", "blockedBy": "p"},
        {"id": "o", "t": "o", "s": "waiting", "q": D, "action": "answer", "blocks": "r"}, {"id": "r", "t": "r", "s": "partial"}]}, open(items, "w"))
    r = run("why", "h"); check("fm why title ref + future until = external", r.stdout.startswith("external") and "g <- h" in r.stdout, r.stdout)
    r = run("why", "k"); check("fm why passed until = cleared", "no open blockers" in r.stdout, r.stdout)
    r = run("why", "r"); check("fm why reverse blocks edge", r.stdout.startswith("owner") and "o <- r" in r.stdout, r.stdout)
    r = run("why", "nope"); check("fm why unknown id", r.returncode != 0)

    # Card ux-audit-c-20261214: fm set <id> running clears answered, auto-decided, and dead q while keeping live open asks.
    bdir = os.path.join(tmp, "bot-state")
    os.makedirs(bdir, exist_ok=True)
    q_live = "https://discord.com/channels/1/2/9001"
    q_ans = "https://discord.com/channels/1/2/9002"
    q_dead = "https://discord.com/channels/1/2/9003"
    q_auto = "https://discord.com/channels/1/2/9004"
    json.dump({
        "sets": [{"setId": "s-live", "answered": False, "questions": [{"id": "q1"}], "messageIds": {"0": "9001"}}],
        "closed": [{"setId": "s-ans", "answered": True, "questions": [{"id": "q1"}], "messageIds": {"0": "9002"}, "answers": {"q1": ["Yes"]}}],
    }, open(os.path.join(bdir, "asks.json"), "w"))
    open(os.path.join(bdir, "decisions.jsonl"), "w").write(json.dumps({"id": "d-auto", "kind": "pick", "messageId": "9004", "choice": "Auto"}) + "\n")
    json.dump({"updated": "", "items": [
        {"id": "rlive", "t": "live", "s": "waiting", "job": "wB:p1", "q": q_live, "action": "answer"},
        {"id": "rans", "t": "ans", "s": "blocked", "job": "wB:p2", "q": q_ans, "action": "answer"},
        {"id": "rdead", "t": "dead", "s": "blocked", "job": "wB:p3", "q": q_dead, "action": "answer"},
        {"id": "rauto", "t": "auto", "s": "partial", "job": "wB:p4", "q": q_auto, "action": "answer"},
        {"id": "rans_run", "t": "ans-run", "s": "running", "job": "wB:p5", "q": q_ans},
        {"id": "rauto_run", "t": "auto-run", "s": "running", "job": "wB:p6", "q": q_auto},
        {"id": "rdead_run", "t": "dead-run", "s": "running", "job": "wB:p7", "q": q_dead},
    ]}, open(items, "w"))
    def run_b(*args):
        env = dict(os.environ, FM_ITEMS=items, FM_BY="unit-test", FM_BOT_STATE_DIR=bdir)
        env.pop("FM_AUTO", None)
        return subprocess.run([sys.executable, FM, *args], env=env, capture_output=True, text=True)
    r = run_b("set", "rlive", "running", "go"); check("fm set running keeps live open q", r.returncode == 0 and card("rlive").get("q") == q_live and "action" not in card("rlive"), f"{r.stderr} {card('rlive')}")
    r = run_b("set", "rans", "running", "go"); check("fm set running clears answered q", r.returncode == 0 and "q" not in card("rans") and "action" not in card("rans"), f"{r.stderr} {card('rans')}")
    r = run_b("set", "rdead", "running", "go"); check("fm set running clears dead q", r.returncode == 0 and "q" not in card("rdead") and "action" not in card("rdead"), f"{r.stderr} {card('rdead')}")
    r = run_b("set", "rauto", "running", "go"); check("fm set running clears auto-decided q", r.returncode == 0 and "q" not in card("rauto") and "action" not in card("rauto"), f"{r.stderr} {card('rauto')}")
    r = run_b("set", "rans_run", "running", "note"); check("fm set running (already running) clears answered q via answered_ask", r.returncode == 0 and "q" not in card("rans_run"), f"{r.stderr} {card('rans_run')}")
    r = run_b("set", "rauto_run", "running", "note"); check("fm set running (already running) clears auto-decided q via auto_decision", r.returncode == 0 and "q" not in card("rauto_run"), f"{r.stderr} {card('rauto_run')}")
    r = run_b("set", "rdead_run", "running", "note"); check("fm set running (already running) preserves non-answered q on note update", r.returncode == 0 and card("rdead_run").get("q") == q_dead, f"{r.stderr} {card('rdead_run')}")

print(f"{'PASS' if not fails else 'FAIL'}: fm unit tests, {fails} failed")
sys.exit(1 if fails else 0)
