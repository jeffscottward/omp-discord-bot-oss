#!/usr/bin/env python3
"""mc-mac-worker on a license or quota stop (card mac-worker-antigravity-license).

The worker runs for real against a scratch rig repo. Only the ends are fakes: `ssh` runs the remote command on this
machine, `omp` writes a session log like the real one, `mc` keeps one card in a JSON file, and `mc-spawn` records its
arguments. No network, no real card, no real ledger."""

import contextlib
import importlib.machinery
import importlib.util
import io
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import mc_mac  # noqa: E402
import mc_mac_report  # noqa: E402

LICENSE = ("\n⚠ You do not have a valid license of this product. Please contact your administrator to request a license. "
           "If you are not an enterprise user and believe you are receiving this message as an error, please try using "
           "the latest version and logging in again. (#3501)\n")
QUOTA = ("Antigravity CLI rate limited: Individual quota reached. Please upgrade your subscription to increase your "
         "limits. Resets in 1h57m7s.")
TOKEN = "not-a-real-broker-token"  # letters only: a random-looking value stops the public export (gitleaks)
OPUS, HELIUM = "anthropic/claude-opus-5-6", "antigravity-cli/gemini-helium"

FAKE_SSH = """#!/usr/bin/env bash
if [ -n "${FAKE_SSH_DOWN:-}" ]; then echo "ssh: connect to host: No route to host" >&2; exit 255; fi
printf '%s\\n' "$*" >> "$FAKE_PLAN.ssh"
if [ -n "${FAKE_BUSY_PORTS:-}" ] && [[ "$*" == *"-R 127.0.0.1:"* ]] && [ "$(grep -c -- '-R 127' "$FAKE_PLAN.ssh")" -le "$FAKE_BUSY_PORTS" ]; then
  echo "Error: remote port forwarding failed for listen port 18765" >&2; exit 255
fi
if [ -n "${FAKE_SSH_DROP:-}" ] && [[ "${@: -1}" == *mc-mac-boot* ]]; then  # the output ends while omp works
  mkfifo "$FAKE_PLAN.pipe"
  cat "$FAKE_PLAN.pipe" & out=$!
  bash -c "${@: -1}" <&0 > "$FAKE_PLAN.pipe" 2>&1 &
  until [ -e "$FAKE_PLAN.ready" ]; do sleep 0.1; done
  sleep 0.3; kill "$out"; exit 255
fi
exec bash -c "${@: -1}"
"""

# FAKE_PLAN: {"<model>": {"text", "error", "from", "commit", "dirty", "receipt", "sleep"}}; key "*" = any other model.
FAKE_OMP = """#!/usr/bin/env python3
import json, os, subprocess, sys, time
a = sys.argv[1:]
model = a[a.index("--model") + 1] if "--model" in a else ""
broker = [os.environ.get("OMP_AUTH_BROKER_URL"), os.environ.get("OMP_AUTH_BROKER_TOKEN")]
with open(os.path.join(os.environ["OMP_DAEMON_DIR"], "daemon.db"), "w") as f:  # the real daemon saves its helpers' env
    f.write(str(broker))
helper = subprocess.Popen(["bash", "-c", "trap '' TERM; while :; do sleep 0.2; done"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
plan = json.load(open(os.environ["FAKE_PLAN"]))
p = plan.get(model) or plan["*"]
with open(os.environ["FAKE_PLAN"] + ".calls", "a") as f:
    head = subprocess.run(["git", "log", "--format=%s"], capture_output=True, text=True).stdout.splitlines()
    f.write(json.dumps({"model": model, "prompt": a[-1], "log": head, "files": sorted(os.listdir(".")), "broker": broker, "argv": a,
                        "daemon": os.environ["OMP_DAEMON_DIR"], "helper": helper.pid}) + "\\n")
rows, used = [{"type": "model_change", "model": model}], model
if p.get("to"):
    used = p["to"]
    rows.append({"type": "model_change", "model": used, "role": "fallback",
                 "fallback": {"from": model + ":medium", "trigger": "missing-credential", "reason": "no credential for anthropic"}})
if p.get("commit"):
    open("done.txt", "w").write("done\\n")
    subprocess.run(["git", "add", "-A"], check=True)
    subprocess.run(["git", "commit", "-q", "-m", "feat: first part"], check=True)
if p.get("dirty"):
    open("half.txt", "w").write("half\\n")
    rows.append({"message": {"role": "assistant", "provider": "x", "model": "y", "content": [{"type": "toolCall", "name": "write"}]}})
open(os.environ["FAKE_PLAN"] + ".ready", "w").close()
for cmd in p.get("early") or []:
    subprocess.run(cmd, capture_output=True)
time.sleep(p.get("sleep") or 0)
prov, _, name = used.partition("/")
if p.get("leak"):
    p["text"] = "the token is " + str(broker[1])
m = {"role": "assistant", "provider": prov, "model": name, "stopReason": "stop", "content": [{"type": "text", "text": p.get("text", "")}]}
if p.get("error"):
    m.update(stopReason="error", errorMessage=p["error"], content=[])
rows.append({"message": m})
d = os.path.join(os.environ["HOME"], ".omp/agent/sessions", os.getcwd().replace("/", "-"))
os.makedirs(d, exist_ok=True)
with open(os.path.join(d, "s.jsonl"), "w") as f:
    f.writelines(json.dumps(r) + "\\n" for r in rows)
if p.get("refused"):
    subprocess.run(["mc", "receipt", "c1", "done", "ok"], env={**os.environ, "FAKE_CARD": "/nonexistent"}, capture_output=True)
if p.get("receipt"):
    subprocess.run(["mc", "receipt", "c1", "done", "ok"], env={**os.environ, "FAKE_CARD": os.environ["FAKE_CARD"] + ".job"}, capture_output=True)
    with open(os.path.join(os.environ["MC_SPAWN_RECEIPTS"], "c1.json"), "w") as f:
        json.dump({"result": "done", "tsMs": int(time.time() * 1000)}, f)
for cmd in p.get("run") or []:
    r = subprocess.run(cmd, capture_output=True, text=True)
    with open(os.environ["FAKE_PLAN"] + ".run", "a") as f:
        f.write(r.stdout + r.stderr)
if p.get("leak"):
    print("env:", broker[1])
print(p.get("text") or p.get("error"))
sys.exit(1 if p.get("error") else 0)
"""

FAKE_MC = """#!/usr/bin/env python3
import json, os, sys
a, path = sys.argv[1:], os.environ["FAKE_CARD"]
c = json.load(open(path))
if a[0] == "get":
    print(json.dumps(c)); sys.exit(0)
if a[0] == "set":
    if "--from" in a and c["s"] not in a[a.index("--from") + 1].split(","):
        sys.exit(3)
    c.update(s=a[2], n=a[3])
elif a[0] == "field":
    c[a[2]] = a[3]
elif a[0] == "receipt":
    c["receipt"] = a[2:]
json.dump(c, open(path, "w"))
"""

FAKE_SPAWN = """import json, os, sys
a = sys.argv[1:]
task = open(a[a.index("--task") + 1]).read()
json.dump({"args": a, "task": task}, open(os.environ["FAKE_SPAWN_OUT"], "w"))
sys.exit(int(os.environ.get("FAKE_SPAWN_RC") or 0))
"""


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_") + "_mw", os.path.join(HERE, name))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


class MacWorkerStops(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.td = os.path.realpath(tmp.name)
        self.repo, self.state = self.p("rig"), self.p("state")
        for d in ("bin", "home", "state", "receipts"):
            os.makedirs(self.p(d))
        subprocess.run(["git", "init", "-q", "-b", "main", self.repo], check=True)
        env = {
            "HOME": self.p("home"), "PATH": self.p("bin") + os.pathsep + os.environ["PATH"],
            "FAKE_PLAN": self.p("plan.json"), "FAKE_CARD": self.p("card.json"), "FAKE_SPAWN_OUT": self.p("spawn.json"),
            "MC_SPAWN_RECEIPTS": self.p("receipts"), "GIT_CONFIG_GLOBAL": self.p("gitconfig"),
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
        }
        for name, body in (("ssh", FAKE_SSH), ("omp", FAKE_OMP), ("mc", FAKE_MC)):
            self.write(f"bin/{name}", body)
            os.chmod(self.p("bin", name), 0o755)
        os.makedirs(self.p("home", ".local", "bin"))  # the mc shim on the Mac calls ~/.local/bin/mc on the rig
        os.symlink(self.p("bin", "mc"), self.p("home", ".local", "bin", "mc"))
        self.write("mc-spawn", FAKE_SPAWN)
        self.write("card.json", json.dumps({"id": "c1", "s": "running", "n": "old note", "job": "wB:p1"}))
        self.write("card.json.job", "{}")
        self.write("token", TOKEN + "\n")
        self.write("task.md", "# Task\nFlow: short\n## Acceptance check\n- ok\n")
        self.ledger = os.path.join(self.state, "mac-jobs.jsonl")
        for patch in (mock.patch.dict(os.environ, env),
                      mock.patch.object(mc_mac, "MAC_LEDGER", self.ledger),
                      mock.patch.object(mc_mac, "BROKER_TOKEN_FILE", self.p("token")),
                      mock.patch.object(mc_mac, "MAC_OFF_FLAG", os.path.join(self.state, "mac-overflow.off"))):
            patch.start()
            self.addCleanup(patch.stop)
        self.git("commit", "-q", "--allow-empty", "-m", "init")
        self.mw = load("mc-mac-worker")
        for name, val in (("MC_BIN", self.p("bin", "mc")), ("MC_SPAWN_BIN", self.p("mc-spawn")),
                          ("POST_URL", "http://127.0.0.1:1/post")):
            patch = mock.patch.object(self.mw, name, val, create=True)  # create: the old worker had none of them
            patch.start()
            self.addCleanup(patch.stop)

    def p(self, *parts):
        return os.path.join(self.td, *parts)

    def write(self, name, body):
        with open(self.p(name), "w", encoding="utf-8") as f:
            f.write(body)

    def git(self, *args):
        return subprocess.run(["git", "-C", self.repo, *args], check=True, capture_output=True, text=True).stdout

    def run_worker(self, plan, model=OPUS, *extra):
        self.write("plan.json", json.dumps(plan))
        rc = self.mw.main(["--rig-repo", self.repo, "--task", self.p("task.md"), "--label", "job", "--branch", "ws/job",
                           "--card", "c1", "--stack", "infra", "--model", model, "--pane", "wB:p1",
                           "--ledger", self.ledger, *extra])
        self.calls = []
        if os.path.exists(self.p("plan.json.calls")):
            with open(self.p("plan.json.calls"), encoding="utf-8") as f:
                self.calls = [json.loads(ln) for ln in f]
        self.card = json.load(open(self.p("card.json"), encoding="utf-8"))
        self.spawn = json.load(open(self.p("spawn.json"), encoding="utf-8")) if os.path.exists(self.p("spawn.json")) else None
        return rc

    def arg(self, name):
        a = self.spawn["args"]
        return a[a.index(name) + 1] if name in a else None

    def tries(self):
        ag = load("mc-autogrind")
        now = int(time.time() * 1000)
        return ag.history([{"card": "c1", "tsMs": now, "result": "started", "pane": "wB:p1"},
                           {"card": "c2", "tsMs": now, "result": "started", "pane": "wB:p2"}])

    def test_license_reply_moves_the_job_to_the_rig(self):
        """The 2026-12-26 case: no Anthropic login on the Mac, OMP falls back to Helium, Helium has no license."""
        rc = self.run_worker({"*": {"to": HELIUM, "text": LICENSE}})
        self.assertEqual(rc, 0)
        self.assertIsNotNone(self.spawn, "the job did not go back to the rig")
        self.assertEqual((self.arg("--card"), self.arg("--mac-overflow"), self.arg("--task")), ("c1", "off", self.p("task.md")))
        self.assertIsNone(self.arg("--boat"))
        self.assertIn("You do not have a valid license", self.card["n"])
        self.assertIn("no credential for anthropic", self.card["n"])
        self.assertIn("old note", self.card["n"])
        self.assertEqual(len(self.calls), 1, "both model groups are closed after one run")
        recent, tries = self.tries()
        self.assertEqual(tries, {"c2": 1})
        self.assertNotIn("c1", recent, "a moved start must not make autogrind wait")
        ok, why = mc_mac.mac_overflow_enabled(env={})
        self.assertFalse(ok)
        self.assertIn("no usable model", why)

    def test_quota_error_goes_on_with_another_model_and_keeps_the_work(self):
        rc = self.run_worker({HELIUM: {"error": QUOTA, "commit": True, "dirty": True}, OPUS: {"text": "all done", "receipt": True}},
                             model=HELIUM)
        self.assertEqual(rc, 0)
        self.assertEqual([c["model"] for c in self.calls], [HELIUM, OPUS])
        self.assertIsNone(self.spawn)
        self.assertEqual(self.calls[1]["log"][:2], ["wip: unfinished Mac run of c1 (quota)", "feat: first part"])
        self.assertLessEqual({"done.txt", "half.txt"}, set(self.calls[1]["files"]))
        self.assertIn("An earlier run of this job stopped (quota)", self.calls[1]["prompt"])
        self.assertIn(f"Mac job moved to {OPUS}", self.card["n"])
        self.assertIn("Individual quota reached", self.card["n"])
        self.assertTrue(mc_mac.mac_overflow_enabled(env={})[0], "one working model keeps the Mac open")
        self.assertEqual(self.tries()[1], {"c1": 1, "c2": 1}, "a run that worked on the second model is a try")

    def test_quota_on_every_model_moves_the_work_to_the_rig(self):
        self.run_worker({HELIUM: {"error": QUOTA, "commit": True, "dirty": True}, "*": {"error": QUOTA}}, model=HELIUM)
        self.assertEqual([c["model"].split("/")[0] for c in self.calls], ["antigravity-cli", "anthropic", "antigravity-cli"])
        self.assertEqual(self.git("log", "--format=%s", "ws/job").splitlines()[:2],
                         ["wip: unfinished Mac run of c1 (quota)", "feat: first part"])
        self.assertEqual(self.arg("--boat"), "off")
        self.assertIsNotNone(self.mw.mc_boat.named_rig_need(self.arg("--rig-need")))
        self.assertIn("git merge ws/job", self.spawn["task"])
        self.assertTrue(self.spawn["task"].startswith("# Task\nFlow: short\n"))
        self.assertIn("rig branch ws/job", self.card["n"])
        self.assertEqual(self.tries()[1], {"c2": 1})
        left = mc_mac.model_pause()["untilMs"] - time.time() * 1000
        self.assertTrue(110 * 60_000 < left < 125 * 60_000, "the pause ends at the quota reset")

    def test_refused_rig_start_leaves_a_planned_card_with_the_note(self):
        self.write("card.json", json.dumps({"id": "c1", "s": "blocked", "n": "old note", "job": "wB:p1"}))
        with mock.patch.dict(os.environ, {"FAKE_SPAWN_RC": "4"}):
            self.run_worker({"*": {"to": HELIUM, "text": LICENSE}})
        self.assertEqual((self.card["s"], self.card["job"]), ("planned", "-"))
        self.assertIn("valid license", self.card["n"])

    def test_silent_end_gets_a_receipt(self):
        self.run_worker({"*": {"text": "I stopped here."}})
        self.assertEqual(self.card["receipt"][0], "blocked")
        self.assertIn("I stopped here.", self.card["receipt"][1])
        self.assertIsNone(self.spawn)
        self.assertEqual(self.tries()[1], {"c2": 1}, "no tool call and no commit: no try")

    def test_refused_receipt_keeps_the_unfinished_files(self):
        self.run_worker({"*": {"text": "done", "dirty": True, "refused": True}})
        self.assertEqual(self.git("show", "ws/job:half.txt"), "half\n")
        self.assertEqual(self.card["receipt"][0], "blocked")

    def test_work_of_the_first_model_makes_the_run_a_try(self):
        self.run_worker({HELIUM: {"error": QUOTA, "commit": True}, OPUS: {"text": "I stopped here."}}, model=HELIUM)
        self.assertEqual(self.tries()[1], {"c1": 1, "c2": 1})
        self.assertIn("rig branch ws/job", self.card["receipt"][1])

    def test_autogrind_row_gets_the_mac_pane(self):
        """The rig start of a moved job is a second spawn of the card; a queued start gets its pane later."""
        ag = load("mc-autogrind")
        spawned = [{"card": c, "tsMs": t, "pane": p} for c, t, p in
                   (("c1", 20, "wB:mac"), ("c1", 30, "wB:rig"), ("c2", 40, "wB:late"))]
        rows = [{"card": "c1", "tsMs": 10, "result": "launched"}, {"card": "c2", "tsMs": 10, "result": "queued"},
                {"card": "c3", "tsMs": 10, "result": "queued"}]
        with mock.patch.object(ag.SP, "SPAWNED", self.p("spawned.jsonl")), \
                mock.patch.object(ag.SP, "REFUSED", self.p("refused.jsonl")), \
                mock.patch.object(ag, "LEDGER", self.p("autogrind.jsonl")), mock.patch.object(ag, "log", lambda *_a: None):
            self.write("spawned.jsonl", "".join(json.dumps(r) + "\n" for r in spawned))
            got = ag.confirm_started(rows)
        self.assertEqual([(r["result"], r.get("pane")) for r in got],
                         [("started", "wB:mac"), ("started", "wB:late"), ("queued", None)])

    def test_other_error_keeps_the_unfinished_files(self):
        self.run_worker({"*": {"error": "The socket connection was closed unexpectedly", "dirty": True}})
        self.assertEqual(self.git("show", "ws/job:half.txt"), "half\n")
        self.assertEqual(self.card["receipt"][0], "failed")
        self.assertIn("rig branch ws/job", self.card["receipt"][1])
        self.assertEqual(self.tries()[1]["c1"], 1)

    def test_failing_backup_model_also_moves_the_job(self):
        self.run_worker({HELIUM: {"error": QUOTA}, "*": {"error": "Unknown model ID: x"}}, model=HELIUM)
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(self.arg("--card"), "c1")
        self.assertNotIn("receipt", self.card)

    def test_unreachable_mac_is_no_try_but_only_twice(self):
        with mock.patch.dict(os.environ, {"FAKE_SSH_DOWN": "1"}):
            self.run_worker({"*": {"text": "never runs"}})
        self.assertEqual(self.card["receipt"][0], "failed")
        self.assertIn("No route to host", self.card["receipt"][1])
        self.assertEqual(self.tries()[1], {"c2": 1})
        rows = [{"card": "c1", "tsMs": i, "result": "started", "pane": f"wB:q{i}"} for i in range(1, 5)]
        with open(self.ledger, "a", encoding="utf-8") as f:
            f.writelines(json.dumps({"event": "no-work", "card": "c1", "pane": r["pane"]}) + "\n" for r in rows)
        self.assertEqual(load("mc-autogrind").history(rows)[1], {"c1": 2}, "a card that always fails reaches the cap")

    def test_dropped_connection_stops_the_run_and_keeps_its_work(self):
        with mock.patch.dict(os.environ, {"FAKE_SSH_DROP": "1"}), mock.patch.object(self.mw, "LOST_WAITS_S", (0,)), \
                mock.patch.object(self.mw, "LOST_PUSH_S", 30):
            t0 = time.time()
            self.run_worker({"*": {"commit": True, "dirty": True, "sleep": 60}})
        self.assertLess(time.time() - t0, 55, "omp was stopped, not awaited")
        self.assertEqual(self.git("log", "--format=%s", "ws/job").splitlines()[:2],
                         ["wip: unfinished Mac run of c1 (no done receipt)", "feat: first part"])
        self.assertEqual(self.git("branch", "--list", "ws/*").split(), ["ws/job"], "no second push to a backup branch")
        work_dir = json.loads(open(self.p("plan.json.calls"), encoding="utf-8").readline())["prompt"].split("/task.md")[0].split()[-1]
        end = time.time() + 20
        while os.path.exists(work_dir) and time.time() < end:
            time.sleep(0.1)
        self.assertFalse(os.path.exists(work_dir), "the work folder is removed after a good push")
        self.assertIn("connection dropped", self.card["receipt"][1])
        self.assertIn("rig branch ws/job", self.card["receipt"][1])

    def test_dropped_connection_waits_for_the_push_after_a_publish(self):
        up = self.p("upstream")
        subprocess.run(["git", "init", "-q", "--bare", up], check=True)
        self.git("remote", "add", "origin", up)
        with mock.patch.dict(os.environ, {"FAKE_SSH_DROP": "1"}), mock.patch.object(self.mw, "LOST_WAITS_S", (3,)), \
                mock.patch.object(self.mw, "LOST_PUSH_S", 30):
            self.run_worker({"*": {"commit": True, "dirty": True, "early": [["publish"]], "sleep": 60}})
        self.assertEqual(self.git("log", "-1", "--format=%s", "ws/job"), "wip: unfinished Mac run of c1 (no done receipt)\n")
        self.assertEqual(subprocess.run(["git", "-C", up, "log", "-1", "--format=%s", "ws/job"], capture_output=True, text=True).stdout,
                         "feat: first part\n", "origin gets only what the job published")

    def test_stop_during_the_clone_never_starts_omp(self):
        real = self.mw.build_remote_script
        slow = lambda **kw: real(**kw).replace("git fetch -q", "sleep 4; git fetch -q", 1)  # noqa: E731
        self.write("plan.json.ready", "")  # the connection drops at once
        with mock.patch.dict(os.environ, {"FAKE_SSH_DROP": "1"}), mock.patch.object(self.mw, "LOST_WAITS_S", (1,)), \
                mock.patch.object(self.mw, "LOST_PUSH_S", 20), mock.patch.object(self.mw, "build_remote_script", slow):
            self.run_worker({"*": {"sleep": 60}})
        self.assertEqual(self.calls, [])
        self.assertIn("connection dropped", self.card["receipt"][1])

    def test_dropped_connection_never_names_an_old_branch(self):
        self.git("branch", "ws/job")
        with mock.patch.dict(os.environ, {"FAKE_SSH_DROP": "1"}), mock.patch.object(self.mw, "LOST_WAITS_S", (0,)), \
                mock.patch.object(self.mw, "LOST_PUSH_S", 3):
            self.run_worker({"*": {"sleep": 60}})
        self.assertIn("pushed no commits", self.card["receipt"][1])
        self.assertNotIn("rig branch", self.card["receipt"][1])

    def test_moved_job_keeps_its_sandbox_and_folder(self):
        self.run_worker({"*": {"to": HELIUM, "text": LICENSE}}, OPUS, "--isolate", "autogrind", "--no-worktree")
        self.assertEqual(self.arg("--isolate"), "autogrind")
        self.assertIn("--no-worktree", self.spawn["args"])
        self.assertNotIn("--slug", self.spawn["args"])
        cmd = mc_mac.build_mac_worker_cmd(host="h", rig_repo="/r", task_file="/t", label="l", branch="b",
                                          isolate="autogrind", no_worktree=True)
        self.assertEqual(cmd[-3:], ["--isolate", "autogrind", "--no-worktree"])

    def test_check_names_only_a_model_that_answers(self):
        self.write("plan.json", json.dumps({OPUS: {"error": "Unknown model ID: x"}, "*": {"text": "ok"}}))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(self.mw.main(["--check"]), 0)
        self.assertIn(f"asks for {HELIUM} and uses {HELIUM}", out.getvalue())

    def test_receipt_of_the_job_ends_the_run(self):
        self.run_worker({"*": {"text": "done", "receipt": True, "dirty": True}})
        self.assertNotEqual(subprocess.run(["git", "-C", self.repo, "rev-parse", "-q", "--verify", "ws/job"],
                                           capture_output=True).returncode, 0, "left-over files are not pushed")
        self.assertNotIn("receipt", self.card)
        self.assertIsNone(self.spawn)


    # ---- card mac-lane-first ----
    def ledger_rows(self):
        with open(self.ledger, encoding="utf-8") as f:
            return [json.loads(ln) for ln in f]

    def every_file(self, root):
        for folder, _d, files in os.walk(root):
            for name in files:
                with open(os.path.join(folder, name), "rb") as f:
                    yield os.path.join(folder, name), f.read()

    def test_token_reaches_only_omp(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.run_worker({"*": {"leak": True, "receipt": True}})
        call = self.calls[0]
        self.assertRegex(call["broker"][0], r"^http://127\.0\.0\.1:18[789]\d\d$")
        self.assertEqual(call["broker"][1], TOKEN)
        self.assertNotIn(TOKEN, " ".join(call["argv"]))
        self.assertIn("env: [broker token]", out.getvalue())
        self.assertNotIn(TOKEN, out.getvalue())
        with open(self.p("plan.json.ssh"), encoding="utf-8") as f:
            ssh = f.read()
        self.assertNotIn(TOKEN, ssh)
        for part in ("ExitOnForwardFailure=yes", "ControlMaster=no", "ControlPath=none", ":127.0.0.1:8765"):
            self.assertIn(part, ssh)
        held = [p for p, body in self.every_file(self.p("home")) if TOKEN.encode() in body]
        held += [p for p, body in self.every_file(self.state) if TOKEN.encode() in body]
        self.assertFalse(os.path.exists(call["daemon"]), "the daemon folder of the run is removed")
        try:
            with open(f"/proc/{call['helper']}/environ", "rb") as f:
                left = f.read()
        except OSError:  # FileNotFoundError, or ProcessLookupError when it ends now
            left = b""
        self.assertNotIn(TOKEN.encode(), left, "its helpers are stopped")
        self.assertEqual(held, [], "no session file, ledger or launcher keeps the token")
        self.assertTrue(any(b"[broker token]" in body for _p, body in self.every_file(self.p("home"))))

    def test_task_text_is_complete_with_and_without_a_token(self):
        for token in (TOKEN, ""):
            self.write("token", token)
            with contextlib.suppress(FileNotFoundError):
                os.remove(self.p("plan.json.run"))
            self.run_worker({"*": {"run": [["bash", "-c", "cat ../task.md; printenv BROKER_TOKEN"]], "receipt": True}})
            with open(self.p("plan.json.run"), encoding="utf-8") as f, open(self.p("task.md"), encoding="utf-8") as t:
                self.assertEqual(f.read(), t.read())
        self.assertEqual(self.calls[-1]["broker"], [None, None])

    def test_busy_port_takes_the_next_one(self):
        with mock.patch.dict(os.environ, {"FAKE_BUSY_PORTS": "2"}):
            self.assertEqual(self.run_worker({"*": {"text": "ok", "receipt": True}}), 0)
        with open(self.p("plan.json.ssh"), encoding="utf-8") as f:
            ports = [int(ln.split("-R 127.0.0.1:")[1].split(":")[0]) for ln in f if "-R 127.0.0.1:" in ln]
        self.assertEqual(len(ports), 3)
        self.assertEqual(len(set(ports)), 3)
        self.assertEqual(len(self.calls), 1, "the job itself ran once")

    def test_job_starts_from_origin_and_not_from_an_old_local_main(self):
        old = self.git("rev-parse", "HEAD").strip()
        up = self.p("upstream")
        subprocess.run(["git", "clone", "-q", self.repo, up], check=True)
        subprocess.run(["git", "-C", up, "commit", "-q", "--allow-empty", "-m", "newer on origin"], check=True)
        self.git("remote", "add", "origin", up)
        self.run_worker({"*": {"run": [["git", "log", "-1", "--format=%s", "origin/main"], ["git", "fetch", "origin"]],
                               "receipt": True}})
        self.assertEqual(self.calls[0]["log"][0], "newer on origin")
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "newer on origin\n")
        self.assertEqual(self.git("rev-parse", "main").strip(), old, "the rig's own branch does not move")
        self.assertEqual(self.git("for-each-ref", "refs/mc-mac"), "")

    def test_unfinished_job_goes_on_from_its_branch(self):
        self.git("checkout", "-q", "-b", "ws/job")
        self.git("commit", "-q", "--allow-empty", "-m", "first run")
        self.git("checkout", "-q", "main")
        up = self.p("upstream")
        subprocess.run(["git", "clone", "-q", "--bare", self.repo, up], check=True)
        self.git("remote", "add", "origin", up)
        self.run_worker({"*": {"commit": True, "receipt": True}}, OPUS, "--start", "ws/job")
        self.assertEqual(self.calls[0]["log"][0], "first run")
        self.assertIn("An earlier run of this job stopped", self.calls[0]["prompt"])
        # the branch on origin got a newer commit (a review fix): the next run has it
        fix = self.p("fix")
        subprocess.run(["git", "clone", "-q", "-b", "ws/job", up, fix], check=True)
        subprocess.run(["git", "-C", fix, "commit", "-q", "--allow-empty", "-m", "fix on origin"], check=True)
        subprocess.run(["git", "-C", fix, "push", "-q", "origin", "ws/job"], check=True)
        self.git("branch", "-f", "ws/job", "ws/job~1")
        self.run_worker({"*": {"receipt": True}}, OPUS, "--start", "ws/job")
        self.assertEqual(self.calls[-1]["log"][0], "fix on origin")

    def test_quota_stop_of_a_resumed_run_names_its_branch(self):
        """The resumed run made no commit of its own: the rig start must still get the earlier commits."""
        self.git("branch", "ws/job")
        self.run_worker({"*": {"error": QUOTA}}, OPUS, "--start", "ws/job")
        self.assertEqual(self.arg("--boat"), "off")
        self.assertIn("git merge ws/job", self.spawn["task"])
        self.assertIn("rig branch ws/job", self.card["n"])

    def test_ci_wait_leaves_scratch_files_out_of_the_branch(self):
        for what, wip in (("waiting on CI: PR #5", False), ("Review done. Waiting on CI: PR #5", False), ("needs a decision", True)):
            self.run_worker({"*": {"commit": True, "dirty": True, "run": [["mc", "receipt", "c1", "blocked", what]]}})
            self.assertEqual("wip:" in self.git("log", "-1", "--format=%s", "ws/job"), wip, what)
            self.git("branch", "-D", "ws/job")

    def test_token_never_gets_into_a_commit_or_to_origin(self):
        up = self.p("upstream")
        subprocess.run(["git", "init", "-q", "--bare", up], check=True)
        self.git("remote", "add", "origin", up)
        self.run_worker({"*": {"dirty": True, "run": [["bash", "-c", "env > debug.log; env > staged.log; git add staged.log"]]}})
        self.assertIn("[broker token]", self.git("show", "ws/job:debug.log"))
        self.assertNotIn(TOKEN, self.git("log", "-p", "--text", "--all"))
        self.git("branch", "-D", "ws/job")
        self.run_worker({"*": {"receipt": True, "run": [
            ["bash", "-c", "(printf '\\0'; env) > debug.bin; git add -A; git commit -q -m leak; publish"]]}})
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            self.assertIn("publish: refused: a commit holds the broker token", f.read())
        self.assertEqual(subprocess.run(["git", "-C", up, "branch"], capture_output=True, text=True).stdout, "")

    def test_old_branch_can_take_in_a_base_that_moved_far(self):
        self.git("checkout", "-q", "-b", "ws/job")
        self.git("commit", "-q", "--allow-empty", "-m", "first run")
        self.git("checkout", "-q", "main")
        for n in range(60):
            self.git("commit", "-q", "--allow-empty", "-m", f"m{n}")
        up = self.p("upstream")
        subprocess.run(["git", "clone", "-q", "--bare", self.repo, up], check=True)
        self.git("remote", "add", "origin", up)
        self.run_worker({"*": {"receipt": True, "run": [["git", "merge", "-q", "origin/main"], ["git", "log", "-1", "--format=%s"]]}},
                        OPUS, "--start", "ws/job")
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            self.assertIn("Merge remote-tracking branch", f.read())

    def test_subfolder_and_a_label_with_dots(self):
        os.makedirs(self.p("rig", "sub"))
        rc = self.mw.main(["--rig-repo", self.p("rig", "sub"), "--task", self.p("task.md"), "--label", ".fix the parser... now",
                           "--branch", "ws/x", "--ledger", self.ledger]) if self.write("plan.json", '{"*": {"text": "ok"}}') is None else 1
        self.assertEqual(rc, 0)

    def test_missing_start_commit_is_a_failed_receipt(self):
        self.assertEqual(self.run_worker({"*": {}}, OPUS, "--base", "nope"), 1)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.card["receipt"][0], "failed")

    def test_rig_and_gh_run_on_the_rig(self):
        self.write("home/.local/bin/gh", "#!/bin/sh\necho \"gh $* for $GH_REPO\"\ncat\n")
        os.chmod(self.p("home", ".local", "bin", "gh"), 0o755)
        self.git("remote", "add", "origin", "https://github.com/own/thing.git")
        self.run_worker({"*": {"receipt": True, "run": [
            ["rig", "pwd"], ["rig", "printf", "%s|", "a b", "$(id)", "it's"],
            ["bash", "-c", "echo body | gh pr create --title 'my title'"],
            ["gh", "pr", "checkout", "1"], ["rig", "git", "checkout", "x"], ["rig", "git", "-C", ".", "push", "--force"],
            ["rig", "git", "-c", "a.b=1", "rev-parse", "--is-bare-repository"]]}})
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            got = f.read()
        self.assertTrue(got.startswith(f"{self.repo}\na b|$(id)|it's|gh pr create --title my title for own/thing\nbody\n"), got)
        self.assertEqual(got.count("refused"), 3, got)
        self.assertTrue(got.endswith("false\n"), got)
        self.assertIn("--head ws/job --base main", self.calls[0]["prompt"])

    def test_publish_pushes_the_branch_and_runs_the_hook_on_its_files(self):
        self.write("rig/x", "")
        os.makedirs(self.p("rig", ".githooks"))
        self.write("rig/.githooks/pre-push", "#!/bin/sh\necho \"hook sees: $(ls | tr '\\n' ' ')\"\n")
        os.chmod(self.p("rig", ".githooks", "pre-push"), 0o755)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "hook")
        self.git("config", "core.hooksPath", ".githooks")
        up = self.p("upstream")
        subprocess.run(["git", "init", "-q", "--bare", up], check=True)
        self.git("remote", "add", "origin", up)
        self.run_worker({"*": {"commit": True, "receipt": True, "run": [["publish"], ["publish", "-uf"], ["publish", "--force"]]}})
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            got = f.read()
        self.assertIn("hook sees: done.txt x", got)
        self.assertIn("publish: refused: --force", got)
        self.assertIn("publish: refused: -uf", got)
        self.assertEqual(subprocess.run(["git", "-C", up, "log", "-1", "--format=%s", "ws/job"], capture_output=True,
                                        text=True).stdout, "feat: first part\n")
        self.assertEqual(len(self.git("worktree", "list").splitlines()), 1)
        self.assertEqual(self.git("branch", "--show-current").strip(), "main")
        self.assertIn("publish -o merge_request.create", self.calls[0]["prompt"])

    def test_omp_runs_on_while_the_broker_answers(self):
        """Like the real broker: HTTP 500 for a request without a Host header (it stopped every job after 2 min)."""
        asked = []

        class Broker(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(self.path)
                self.send_response(200 if self.headers.get("Host") else 500)
                self.end_headers()

            def log_message(self, *a):
                pass

        web = http.server.HTTPServer(("127.0.0.1", 0), Broker)
        threading.Thread(target=web.serve_forever, daemon=True).start()
        self.addCleanup(web.server_close)
        self.addCleanup(web.shutdown)
        with mock.patch.object(self.mw, "WATCH_S", 0.1), mock.patch.object(self.mw, "TUNNEL_PORTS", [web.server_port]):
            self.run_worker({"*": {"sleep": 3, "commit": True, "text": "all done"}})
        self.assertGreater(len(asked), 8)
        self.assertEqual(self.ledger_rows()[-1]["rc"], 0)

    def test_omp_stops_when_the_broker_is_gone_and_its_work_is_pushed(self):
        with mock.patch.object(self.mw, "WATCH_S", 0.1):  # no broker answers in this test
            t = time.time()
            self.run_worker({"*": {"dirty": True, "sleep": 60}})
        self.assertLess(time.time() - t, 30)
        self.assertIn("wip:", self.git("log", "-1", "--format=%s", "ws/job"))

    def test_check_ends_the_pause_only_when_a_model_answers(self):
        pause = os.path.join(self.state, mc_mac.MODEL_PAUSE_NAME)
        for plan, rc in (({"*": {"error": QUOTA}}, 1), ({"*": {"text": "ok"}}, 0)):
            mc_mac.pause_models("x", int(time.time() * 1000) + 60_000)
            self.write("plan.json", json.dumps(plan))
            self.assertEqual(self.mw.main(["--check"]), rc)
            self.assertEqual(os.path.exists(pause), bool(rc))


class Classify(unittest.TestCase):
    def test_messages(self):
        c = mc_mac_report.classify_stop
        self.assertEqual(c(LICENSE)[0], "license")
        self.assertEqual(c(QUOTA)[0], "quota")
        self.assertEqual(c("Individual quota reached. Resets in 3h.")[0], "quota")
        self.assertEqual(c("provider error: " + QUOTA, True)[0], "quota")
        self.assertEqual(c("429 Too Many Requests", True)[0], "quota")
        self.assertEqual(c("You've hit your weekly limit", True)[0], "quota")

    def test_a_login_error_is_no_stop(self):
        """The owner approved moves for license and quota errors only (2026-12-26)."""
        self.assertEqual(mc_mac_report.classify_stop("authentication_error: OAuth token expired", True), ("", ""))

    def test_a_job_that_talks_about_the_message_is_no_stop(self):
        c = mc_mac_report.classify_stop
        self.assertEqual(c("Fixed: the worker now detects 'You do not have a valid license of this product'."), ("", ""))
        self.assertEqual(c("Individual quota reached is now handled by the worker; MR !12 is open."), ("", ""))
        self.assertEqual(c(QUOTA + "x" * 900), ("", ""))
        self.assertEqual(c(""), ("", ""))

    def test_pause_is_bounded(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "p.json")
            mc_mac.pause_models("x", 10**15, now_ms=1000, path=path)
            self.assertIsNotNone(mc_mac.model_pause(path, now_ms=2000))
            self.assertIsNone(mc_mac.model_pause(path, now_ms=1001 + mc_mac.MODEL_PAUSE_MAX_MS))


class MovedPane(unittest.TestCase):
    def test_moved_pane_is_no_live_job(self):
        """mc-mac-worker calls mc-spawn from its own live pane: without the ledger row that is a duplicate (exit 7)."""
        sp = load("mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            ledger, spawned = os.path.join(td, "mac-jobs.jsonl"), os.path.join(td, "spawned.jsonl")
            panes = [{"pane_id": "wB:p1", "tab_id": "wB:t1"}]
            cards = [{"id": "c1", "s": "running", "job": "wB:p1"}]
            with open(spawned, "w", encoding="utf-8") as f:
                f.write(json.dumps({"card": "c1", "pane": "wB:p1", "tab": "wB:t1", "tsMs": int(time.time() * 1000), "mode": "mac"}) + "\n")
            env = {"MC_SPAWN_RECEIPTS": td, "MC_SPAWN_RUNNING": os.path.join(td, "running.json")}
            with mock.patch.dict(os.environ, env), mock.patch.object(mc_mac, "MAC_LEDGER", ledger), \
                    mock.patch.object(sp, "SPAWNED", spawned), mock.patch.object(sp, "ITEMS", os.path.join(td, "items.json")), \
                    mock.patch.object(sp, "RESERVED", os.path.join(td, "reserved.jsonl"), create=True):
                self.assertEqual(sp.card_live_job("c1", panes, cards), "wB:p1")
                with open(ledger, "w", encoding="utf-8") as f:
                    f.write(json.dumps({"event": "moved", "card": "c1", "pane": "wB:p1"}) + "\n")
                self.assertIsNone(sp.card_live_job("c1", panes, cards))


if __name__ == "__main__":
    unittest.main()
