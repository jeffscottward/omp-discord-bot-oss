#!/usr/bin/env python3
"""mc-mac-worker on a license or quota stop (card mac-worker-antigravity-license).

The worker runs for real against a scratch rig repo. Only the ends are fakes: `ssh` runs the remote command on this
machine, `omp` writes a session log like the real one, `mc` keeps one card in a JSON file, and `mc-spawn` records its
arguments. No network, no real card, no real ledger."""

import argparse
import contextlib
import fcntl
import glob
import importlib.machinery
import importlib.util
import io
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import signal
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import mc_mac  # noqa: E402
import mc_mac_files  # noqa: E402
import mc_mac_report  # noqa: E402
import mc_mac_sweep  # noqa: E402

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
                        "daemon": os.environ["OMP_DAEMON_DIR"], "helper": helper.pid, "scratch": os.environ.get("RUNNER_TEMP")}) + "\\n")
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
if p.get("kill"):  # SIGKILL for the script on the Mac, like the OOM killer; no trap runs
    with open(os.environ["OMP_DAEMON_DIR"] + "/owner") as f:
        os.kill(int(f.read().split()[0]), 9)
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
                      mock.patch.object(mc_mac_files, "STATE", os.path.join(env["HOME"], ".local/state/mc-spawn/mac-files")),
                      mock.patch.object(mc_mac, "MAC_LEDGER", self.ledger),
                      mock.patch.object(mc_mac, "BROKER_TOKEN_FILE", self.p("token")),
                      mock.patch.object(mc_mac, "MAC_OFF_FLAG", os.path.join(self.state, "mac-overflow.off"))):
            patch.start()
            self.addCleanup(patch.stop)
        for name in ("OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN", "RUNNER_TEMP"):  # set when the tests run in a job on omarchy-mac
            os.environ.pop(name, None)  # patch.dict puts them back
        self.git("commit", "-q", "--allow-empty", "-m", "init")
        self.mw = load("mc-mac-worker")
        self.mac = self.p("mac")  # never the real /tmp/mc-mac-worker: on omarchy-mac other jobs live there
        for name, val in (("MAC_TMP", self.mac), ("MC_BIN", self.p("bin", "mc")), ("MC_SPAWN_BIN", self.p("mc-spawn")), ("SCRATCH_MIN_GB", 0),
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
        self.git("remote", "remove", "origin")
        self.git("branch", "-D", "ws/job")
        self.assertIn("land: refused: a commit holds the broker token", self.job("env > a.log; git add -A; git commit -q -m leak; land"))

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

    def test_a_job_cannot_change_the_login_of_the_rig(self):
        """2026-12-28: a test here ran `gh auth logout` with its own HOME; it logged the rig out of GitHub."""
        self.write("home/.local/bin/gh", "#!/bin/sh\necho \"ran: gh $*\"\n")
        os.chmod(self.p("home", ".local", "bin", "gh"), 0o755)
        self.git("remote", "add", "origin", "https://github.com/own/thing.git")
        self.run_worker({"*": {"receipt": True, "run": [
            ["gh", "auth", "logout", "-h", "github.com"], ["env", "HOME=/tmp/none", "bash", "-c", "gh auth logout"],
            ["rig", "gh", "auth", "token"], ["rig", "env", "A=b", "gh", "auth", "login"],
            ["rig", "bash", "-c", "true; gh auth switch"], ["rig", "glab", "auth", "logout"],
            ["gh", "auth", "status", "--show-token"], ["gh", "auth", "status"], ["gh", "pr", "create", "--title", "stop gh auth logout"],
            ["rig", "echo", "gh auth logout"]]}})
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            got = f.read()
        self.assertEqual(got.count("refused"), 7, got)
        self.assertEqual([x for x in got.splitlines() if x.startswith("ran:")],
                         ["ran: gh auth status", "ran: gh pr create --title stop gh auth logout"], got)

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

    # ---- files, branches, knowledge bases and services of the rig (card mac-takes-file-jobs) ----
    def job(self, *cmds, extra=(), **plan):
        """Run one job that runs these shell lines; returns their output."""
        out = self.p("plan.json.run")
        if os.path.exists(out):
            os.unlink(out)
        plan = {"receipt": True, **plan}
        self.run_worker({"*": {**plan, "run": [["bash", "-c", c] for c in cmds]}}, OPUS, *extra)
        with open(out, encoding="utf-8") as f:
            return f.read()

    def upstream(self):
        up = self.p("upstream")
        subprocess.run(["git", "clone", "-q", "--bare", self.repo, up], check=True)
        self.git("remote", "add", "origin", up)
        self.git("fetch", "-q", "origin")
        return up

    def test_a_job_reads_a_rig_file_and_its_result_arrives(self):
        self.write("home/notes.txt", "only on the rig\n")
        self.write("home/.env", "A=1\n")
        got = self.job("rig-get ~/notes.txt ~/.env", 'f=$(rig-get ~/notes.txt); echo more >> "$f"; rig-put ~/notes.txt',
                       "echo r > result.txt; rig-put result.txt --as ~/out/result.txt")
        self.assertIn("not copied: " + self.p("home", ".env"), got)
        with open(self.p("home", "notes.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "only on the rig\nmore\n")
        self.assertTrue(os.path.isfile(self.p("home", "out", "result.txt")), got)
        self.assertIn("rig-get <path>", self.calls[0]["prompt"])

    def test_done_waits_for_unsent_files_and_an_end_without_them_keeps_them(self):
        self.write("home/notes.txt", "a\n")
        with mock.patch.object(self.mw, "_post") as post:
            got = self.job('f=$(rig-get ~/notes.txt); echo b > "$f"', "mc receipt c1 done ok", receipt=False)
        self.assertIn("mc: refused: these changed rig files were not sent", got)
        self.assertEqual(self.card["receipt"][0], "blocked")
        kept = [ln for ln in self.card["receipt"][1].split() if "/unsent-" in ln][0].rstrip(".")
        with open(kept + self.p("home", "notes.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "b\n")
        self.assertIn(kept, post.call_args_list[0].args[0])
        with open(self.p("home", "notes.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "a\n")

    def test_second_model_hears_of_unsent_files(self):
        self.write("home/notes.txt", "a\n")
        self.run_worker({HELIUM: {"error": QUOTA, "run": [["bash", "-c", 'f=$(rig-get ~/notes.txt); echo b > "$f"']]},
                         OPUS: {"receipt": True}}, model=HELIUM)
        self.assertNotIn("/unsent-", self.calls[0]["prompt"])
        self.assertIsNone(self.spawn)
        self.assertIn("/unsent-", self.calls[1]["prompt"])

    def test_unsent_files_keep_a_moved_job_on_the_rig(self):
        self.write("home/notes.txt", "a\n")
        self.run_worker({"*": {"error": QUOTA, "run": [["bash", "-c", 'f=$(rig-get ~/notes.txt); echo b > "$f"']]}})
        self.assertEqual(self.arg("--boat"), "off")
        self.assertIn("/unsent-", self.arg("--rig-need"))
        self.assertIn("/unsent-", self.spawn["task"])

    def test_branch_of_a_worktree_with_uncommitted_files(self):
        up = self.upstream()
        wt = self.p("wt")
        self.git("worktree", "add", "-q", "-b", "ws/job", wt)
        self.write("wt/a.txt", "a\n")
        subprocess.run(["git", "-C", wt, "add", "-A"], check=True)
        subprocess.run(["git", "-C", wt, "commit", "-q", "-m", "first run"], check=True)
        head = self.git("rev-parse", "ws/job")
        for name in ("a.txt", "new.txt", ".env"):
            self.write("wt/" + name, "unfinished\n")
        got = self.job("git status --porcelain; git log -1 --format=%s; cat a.txt", "git add a.txt; git commit -q -m finished; publish",
                       extra=("--start", "ws/job"))
        self.assertTrue(got.startswith(" M a.txt\n?? new.txt\nfirst run\nunfinished\n"), got)
        log = lambda repo, ref: subprocess.run(["git", "-C", repo, "log", "--format=%s", ref], capture_output=True, text=True).stdout  # noqa: E731
        self.assertEqual(log(up, "ws/job"), "finished\nfirst run\ninit\n", "the pull request branch on origin")
        self.assertEqual(log(self.repo, "mac/ws/job"), "finished\nfirst run\ninit\n")
        self.assertEqual(self.git("rev-parse", "ws/job"), head)
        with open(self.p("wt", "a.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "unfinished\n")
        self.assertIn(".env (a file name for logins or keys)", self.calls[0]["prompt"])
        # the next run goes on from mac/ws/job and still updates ws/job on origin
        got = self.job("git log -1 --format=%s", "git commit -q --allow-empty -m again; publish", extra=("--start", "mac/ws/job"))
        self.assertTrue(got.startswith("finished\n"), got)
        self.assertEqual(log(up, "ws/job").split("\n")[0], "again")
        self.assertEqual(log(self.repo, "mac/ws/job").split("\n")[0], "again")

    def test_a_run_without_commits_still_names_the_branch_of_the_work(self):
        self.git("branch", "mac/ws/job")
        self.job("true", extra=("--start", "mac/ws/job"))
        with open(self.ledger, encoding="utf-8") as f:
            self.assertEqual(json.loads(f.readlines()[-1])["ref"], "mac/ws/job")

    def test_quota_stop_of_a_run_that_started_from_boat_work(self):
        up = self.upstream()
        self.git("push", "-q", "origin", "main:mc-boat/c1/x")
        self.run_worker({"*": {"error": QUOTA}}, OPUS, "--branch", "mc-boat/c1/x", "--start", "mc-boat/c1/x")
        self.assertIsNone(self.arg("--boat"))
        self.assertIn("git merge origin/mc-boat/c1/x", self.spawn["task"])
        self.assertTrue(os.path.isdir(up))

    def test_job_hears_of_commits_that_its_start_does_not_have(self):
        for b in ("ws/job", "mac/ws/job"):
            self.git("branch", b, self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "on " + b).strip())
        got = self.job("git fetch -q origin refs/heads/ws/job && git merge -q FETCH_HEAD 2>&1; git log --format=%s", extra=("--start", "mac/ws/job"))
        self.assertIn("git fetch origin refs/heads/ws/job && git merge FETCH_HEAD", self.calls[0]["prompt"])
        self.assertNotIn("refs/heads/mac/ws/job &&", self.calls[0]["prompt"])
        self.assertIn("on ws/job\n", got)

    def test_both_branches_checked_out_on_the_rig(self):
        self.upstream()
        self.git("worktree", "add", "-q", "-b", "ws/job", self.p("wt"))
        self.git("worktree", "add", "-q", "-b", "mac/ws/job", self.p("wt2"))
        got = self.job("publish; echo rc=$?", commit=True, extra=("--start", "ws/job"))
        self.assertIn("rc=0", got)

    def test_uncommitted_files_on_top_of_a_newer_branch_on_origin(self):
        up, wt, fix = self.upstream(), self.p("wt"), self.p("fix")
        self.git("worktree", "add", "-q", "-b", "ws/job", wt)
        self.git("push", "-q", "origin", "ws/job")
        subprocess.run(["git", "clone", "-q", "-b", "ws/job", up, fix], check=True)
        self.write("fix/b.txt", "b\n")
        subprocess.run(["git", "-C", fix, "add", "-A"], check=True)
        subprocess.run(["git", "-C", fix, "commit", "-q", "-m", "fix on origin"], check=True)
        subprocess.run(["git", "-C", fix, "push", "-q"], check=True)
        self.write("wt/new.txt", "n\n")
        got = self.job("git log -1 --format=%s; git status --porcelain; ls", extra=("--start", "ws/job"))
        self.assertTrue(got.startswith("fix on origin\n?? new.txt\nb.txt\nnew.txt\n"), got)

    def test_publish_to_the_branch_of_another_pull_request(self):
        up = self.upstream()
        self.git("push", "-q", "origin", "main:fix-1")
        got = self.job("publish --to fix-1", "publish --to main", "publish --to refs/heads/x", "publish --to", commit=True)
        self.assertEqual(got.count("publish: refused"), 3, got)
        self.assertEqual(subprocess.run(["git", "-C", up, "log", "-1", "--format=%s", "fix-1"], capture_output=True, text=True).stdout,
                         "feat: first part\n")

    def own_base(self, default="main"):
        """An open pull request: ws/job on origin has a commit that the default branch does not have."""
        if default != "main":
            self.git("branch", default)
        up = self.upstream()
        subprocess.run(["git", "-C", up, "symbolic-ref", "HEAD", f"refs/heads/{default}"], check=True)
        self.git("branch", "ws/job", self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "first run").strip())
        self.git("push", "-q", "origin", "ws/job", "main:other")
        return up, lambda ref: subprocess.run(["git", "-C", up, "log", "--format=%s", ref], capture_output=True, text=True).stdout

    def test_a_job_with_its_own_branch_as_base_updates_its_pull_request(self):
        """Card mac-publish-own-base-refused: publish refused the branch of the open pull request."""
        up, log = self.own_base("trunk")
        newer = subprocess.run(["git", "-C", up, "commit-tree", "trunk^{tree}", "-p", "trunk", "-m", "newer default"], check=True,
                               capture_output=True, text=True).stdout.strip()
        subprocess.run(["git", "-C", up, "update-ref", "refs/heads/trunk", newer], check=True)
        got = self.job("git log -1 --format=%s", "git commit -q --allow-empty -m second; publish; echo rc=$?",
                       *(f"publish --to {b}; echo rc=$?" for b in ("trunk", "main", "master", "HEAD", "refs/heads/ws/job")),
                       "git merge-base --is-ancestor origin/trunk HEAD; echo old=$?; git merge -q --no-edit origin/trunk; git log --format=%s",
                       "git fetch -q origin refs/remotes/origin/other && git merge-base --is-ancestor FETCH_HEAD HEAD; echo target=$?",
                       extra=("--base", "origin/ws/job", "--start", "ws/job"))
        self.assertTrue(got.startswith("first run\n"), got)
        self.assertEqual((got.count("rc=0"), got.count("is no work branch"), got.count("rc=2")), (1, 5, 5), got)
        self.assertEqual(log("ws/job"), "second\nfirst run\ninit\n")
        self.assertEqual((log("trunk"), log("main")), ("newer default\ninit\n", "init\n"))
        self.assertIn("old=1", got)
        self.assertIn("target=0", got)
        self.assertIn("newer default\n", got)
        self.assertIn("merge_request.target=trunk", self.calls[0]["prompt"])
        self.assertIn("git merge origin/trunk", self.calls[0]["prompt"])
        self.assertIn("can already have an open pull request", self.calls[0]["prompt"])

    def test_own_branch_as_base_that_only_origin_has(self):
        _, log = self.own_base()
        self.git("branch", "-D", "ws/job")
        got = self.job("git log -1 --format=%s", "git commit -q --allow-empty -m second; publish", extra=("--base", "ws/job"))
        self.assertTrue(got.startswith("first run\n"), got)
        self.assertEqual(log("ws/job"), "second\nfirst run\ninit\n")

    def test_publish_keeps_the_base_and_the_default_branch_refused(self):
        up, log = self.own_base("trunk")
        got = self.job("publish --to other", "publish --to trunk", commit=True, extra=("--base", "origin/other", "--branch", "ws/new"))
        self.assertEqual(got.count("is no work branch"), 2, got)
        self.assertNotIn("can already have an open pull request", self.calls[0]["prompt"])
        own = ("--base", "ws/job", "--start", "ws/job")
        for head, known in (("ws/job", "ws/job"), ("gone", "not known")):  # the work branch is the default branch, or can be it
            subprocess.run(["git", "-C", up, "symbolic-ref", "HEAD", f"refs/heads/{head}"], check=True)
            got = self.job("git commit -q --allow-empty -m more; publish", extra=own)
            self.assertIn(f"refused: ws/job is no work branch (default branch of origin: {known})", got)
        os.rename(up, up + "-away")
        got = self.job("publish --to trunk; echo rc=$?", extra=own)
        self.assertRegex(got, r"rc=[1-9]")
        os.rename(up + "-away", up)
        self.assertEqual((log("other"), log("trunk"), log("ws/job")), ("init\n", "init\n", "first run\ninit\n"))

    def test_a_branch_that_no_job_made_stays_refused_as_its_own_base(self):
        """`deploy` of example-org-os is the production branch, and GitHub does not protect it."""
        up = self.upstream()
        self.git("push", "-q", "origin", "main:deploy")
        got = self.job("git commit -q --allow-empty -m x; publish", extra=("--branch", "deploy", "--base", "origin/deploy"))
        self.assertIn("refused: deploy is no work branch", got)
        self.assertEqual(subprocess.run(["git", "-C", up, "log", "--format=%s", "deploy"], capture_output=True, text=True).stdout, "init\n")

    def test_publish_works_after_a_failed_look_at_the_start(self):
        _, log = self.own_base()
        with mock.patch.object(self.mw, "origin_default", return_value=""):
            self.job("git commit -q --allow-empty -m second; publish", extra=("--base", "ws/job", "--start", "ws/job"))
        self.assertEqual(log("ws/job"), "second\nfirst run\ninit\n")

    def test_a_job_with_its_own_branch_as_base_moves_to_the_rig_with_that_base(self):
        """mc-spawn goes on from the Mac branch only when the base is the one of the Mac run."""
        self.own_base()
        self.run_worker({"*": {"error": QUOTA}}, OPUS, "--base", "origin/ws/job", "--start", "ws/job")
        self.assertEqual((self.arg("--base"), self.arg("--slug")), ("origin/ws/job", "job"))

    def test_knowledge_base_job_with_its_own_branch_as_base(self):
        os.rename(self.repo, self.p("knowledge-bases"))
        self.repo = self.p("knowledge-bases")
        _, log = self.own_base()
        got = self.job("git commit -q --allow-empty -m second; publish; land", extra=("--base", "ws/job", "--start", "ws/job"))
        self.assertIn("land: ws/job on the rig is now", got)
        self.assertEqual(log("ws/job"), "second\nfirst run\ninit\n")
        self.assertEqual(self.git("log", "-1", "--format=%s", "main"), "init\n")

    def test_knowledge_base_results_land_without_a_lost_update(self):
        os.rename(self.repo, self.p("knowledge-bases"))
        self.repo = self.p("knowledge-bases")
        self.write("knowledge-bases/list.md", "a\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "list")
        self.upstream()
        self.git("commit", "-q", "--allow-empty", "-m", "only on the rig")
        self.write("knowledge-bases/draft.md", "someone's draft\n")
        got = self.job("git log -1 --format=%s", "echo one > one.md; git add -A; git commit -q -m one; land")
        self.assertTrue(got.startswith("only on the rig\n"), got)
        self.assertIn("land: main on the rig is now", got)
        with open(self.p("knowledge-bases", "one.md"), encoding="utf-8") as f:  # the folder has the result, not only the branch
            self.assertEqual(f.read(), "one\n")
        self.git("branch", "-D", "ws/job")
        # another job lands first: refused, merged, landed; both changes are there
        got = self.job("echo two > two.md; git add -A; git commit -q -m two",
                       f"git -C {self.repo} commit -q --allow-empty -m rig-job; land; echo rc=$?",
                       "git fetch -q origin refs/heads/main && git merge -q FETCH_HEAD 2>&1; land")
        self.assertIn("land: refused: main on the rig has newer commits", got)
        self.assertIn("rc=3", got)
        self.assertEqual({"one", "two", "rig-job"} - set(self.git("log", "--format=%s", "main").split("\n")), set())
        self.git("branch", "-D", "ws/job")
        # a job that goes on from its branch takes in the rig's main, not the one on GitHub
        up = self.p("upstream")
        other = subprocess.run(["git", "-C", up, "commit-tree", "main^{tree}", "-p", "main", "-m", "only on GitHub"], check=True,
                               capture_output=True, text=True).stdout.strip()
        subprocess.run(["git", "-C", up, "update-ref", "refs/heads/main", other], check=True)
        self.git("branch", "ws/job", "main~1")
        self.assertEqual(self.job("git log -1 --format=%s origin/main", extra=("--start", "ws/job")), self.git("log", "-1", "--format=%s", "main"))
        self.git("branch", "-D", "ws/job")
        # an uncommitted file on the rig with the same name stays
        before = self.git("rev-parse", "main")
        got = self.job("echo mine > draft.md; git add -A; git commit -q -m draft; land; echo rc=$?")
        self.assertIn("rc=1", got)
        self.assertEqual(self.git("rev-parse", "main"), before)
        with open(self.p("knowledge-bases", "draft.md"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "someone's draft\n")
        self.assertIn("`land` puts your commits", self.calls[0]["prompt"])

    def test_only_a_knowledge_base_or_a_repo_without_origin_lands(self):
        self.assertIn("land: main on the rig is now", self.job("land"))
        self.upstream()
        self.assertIn("land: command not found", self.job("land"))
        self.assertNotIn("`land`", self.calls[-1]["prompt"])

    def test_a_sandbox_job_cannot_change_units_through_rig(self):
        self.write("home/.local/bin/systemctl", "#!/bin/sh\necho \"ran $*\"\n")
        self.write("home/.local/bin/systemd-run", "#!/bin/sh\necho \"ran $*\"\n")
        for n in ("systemctl", "systemd-run"):
            os.chmod(self.p("home", ".local", "bin", n), 0o755)
        cmds = ("rig systemctl --user restart x.service", "rig bash -c 'cd /; systemctl --user daemon-reload'", "rig systemd-run --user true",
                "rig systemctl --user status restart.service", "rig systemd-run --user /x/restart-when-idle.sh abc")
        got = self.job(*cmds, extra=("--isolate", "autogrind"))
        self.assertEqual(got.count("rig: refused"), 3, got)
        self.assertIn("ran --user status restart.service", got)
        self.assertIn("ran --user /x/restart-when-idle.sh abc", got)
        self.assertIn("hostStep", self.calls[0]["prompt"])
        self.assertNotIn("refused", self.job(*cmds))

    def test_job_without_a_repo_starts_empty(self):
        self.repo = self.p("plain")
        os.makedirs(self.repo)
        got = self.job("rig pwd; ls; git log --format=%s; echo x > r.txt; rig-put r.txt --as ./r.txt", extra=("--no-worktree",))
        self.assertTrue(got.startswith(f"{self.repo}\nempty start\n"), got)
        self.assertEqual(os.listdir(self.repo), ["r.txt"])
        self.assertIn("This job has no repo", self.calls[0]["prompt"])
        self.assertEqual([f for f in os.listdir(os.path.join(self.p("home"), ".local/state/mc-spawn/mac-files/c1")) if f.endswith(".git")], [])
        for how in ("", "; git add -A; git commit -q -m x"):
            got = self.job("echo y > sent.txt; rig-put sent.txt --as ./sent.txt; echo x > forgotten.txt" + how, "mc receipt c1 done ok",
                           receipt=False, extra=("--no-worktree",))
            self.assertIn("mc: refused: these files are only in the start folder", got)
            self.assertIn("\nforgotten.txt\n", got)
            self.assertNotIn("\nsent.txt", got)

    def test_commits_of_a_job_without_a_repo_are_reported(self):
        self.repo = self.p("plain")
        os.makedirs(self.repo)
        with mock.patch.object(self.mw, "_post") as post:
            self.job("mc receipt c1 blocked 'needs a decision'", commit=True, extra=("--no-worktree",))
        self.assertIn("start-", post.call_args_list[0].args[0])
        self.assertIn("left commits on the branch ws/job of", self.card["n"])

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


    # ---- card mac-worker-sweep-leftovers ----
    def left(self):
        return sorted(n for n in os.listdir(self.mac) if n != mc_mac_sweep.LOCK)

    def killed_run(self, **plan):
        """A run whose script on the Mac gets SIGKILL -> the names that it leaves."""
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.run_worker({"*": {"kill": True, "text": "x", **plan}})
        self.assertIn("ended without a receipt (rc=137", self.card["receipt"][1])
        left = self.left()
        self.assertEqual(len(left), 2, "the daemon folder and the clone stay")
        started = int(next(n for n in left if not n.startswith("d.")).rsplit("-", 1)[1])
        while int(time.time()) <= started:  # the folder name holds the process and the second; both runs are this process
            time.sleep(0.05)
        return left

    def next_run(self, *args):
        self.write("plan.json", json.dumps({"*": {"text": "ok"}}))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(self.mw.main(list(args) or ["--check"]), 0)
        return out.getvalue()

    def sweep_here(self):
        """mc_mac_sweep in this process has what the script on the Mac gives it."""
        for patch in (mock.patch.object(mc_mac_sweep, "REPORT", mc_mac_report.__file__),
                      mock.patch.dict(os.environ, MC_MAC_SCRUB=TOKEN)):
            patch.start()
            self.addCleanup(patch.stop)

    def end_processes(self):
        """The helper of omp and the watch loop of a killed run end some time later."""
        for pid, p in mc_mac_sweep.processes().items():
            if any(ln.startswith(self.mac) for ln in p.links):
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGKILL)
        time.sleep(0.5)

    def rescue_branches(self):
        return self.git("branch", "--list", "--format=%(refname:short)", "*-rescue-*").split()

    def test_check_removes_the_folders_of_a_killed_run(self):
        left = self.killed_run()
        daemon = next(n for n in left if n.startswith("d."))
        with open(os.path.join(self.mac, daemon, "daemon.db"), encoding="utf-8") as f:
            self.assertIn(TOKEN, f.read())
        helper = self.calls[0]["helper"]
        self.assertTrue(os.path.exists(f"/proc/{helper}"))
        out = self.next_run()
        self.assertEqual(self.left(), [])
        self.assertIn("sweep: removed 3 left-over entries", out)
        with contextlib.suppress(OSError), open(f"/proc/{helper}/environ", "rb") as f:
            self.assertNotIn(TOKEN.encode(), f.read(), "its helper is stopped")
        held = [p for p, body in self.every_file(self.p("home")) if TOKEN.encode() in body]
        self.assertEqual(held, [], "the token leaves the session log of the killed run")
        self.assertEqual(self.rescue_branches(), [], "a run without work gets no branch")

    def test_sweep_only_needs_no_model_and_no_tmp(self):
        """`--sweep` (card mac-sweep-when-tmp-full) comes when /tmp is full, so its own files are not there."""
        self.killed_run(commit=True)
        live = os.path.join(self.mac, "live-1-1")
        os.makedirs(live)
        me = mc_mac_sweep.processes()[os.getpid()]
        self.write("mac/live-1-1/owner", f"{os.getpid()} {me.start} {live} c2\n")
        runs = len(self.calls)
        scripts = []

        def ssh(host, script, stdin_text, tunnel_port=0, secret=""):
            scripts.append((script, tunnel_port))
            return real(host, script, stdin_text, tunnel_port, secret)
        real = self.mw._ssh_script
        before = set(os.listdir(self.mw.BOOT_DIR))
        with mock.patch.object(self.mw, "_ssh_script", ssh):
            out = self.next_run("--sweep")
        self.assertEqual(self.left(), ["live-1-1"])
        self.assertIn("sweep: removed 3 left-over entries", out)
        self.assertRegex(out, r"sweep: exit code 0; free space in /tmp: \S+ before, \S+ after")
        self.assertEqual(len(self.rescue_branches()), 1, "the unfinished work is on the rig")
        (script, port), = scripts
        self.assertEqual(port, 0, "no tunnel")
        self.assertNotIn(TOKEN, script + out)
        self.assertNotRegex(script, r"/tmp/(?!mc-mac-worker)\S*XXX", "nothing new in /tmp")
        self.assertIn(f"mktemp -d {self.mw.BOOT_DIR}/", script)
        self.assertEqual({n for n in set(os.listdir(self.mw.BOOT_DIR)) - before if n.startswith("mc-mac-sweep")}, set())
        with open(self.p("plan.json.calls"), encoding="utf-8") as f:
            self.assertEqual(len(f.readlines()), runs, "no omp starts")

    def test_unfinished_work_is_saved_on_a_full_disk(self):
        """The commit in the clone needs space there. The packages, which nobody saves, then go first; a read-only one stays."""
        self.killed_run(early=[["bash", "-c", "echo node_modules > .gitignore; mkdir -p node_modules/ro; echo x > node_modules/big; "
                                "echo x > node_modules/ro/f; chmod 555 node_modules/ro; echo 1 > new.txt"]])
        git = self.p("bin", "git")  # stands in for the full disk: no `git add` while the packages, or parts of an earlier try, are there
        self.write("bin/git", f"""#!/bin/bash
case " $* " in " -C {self.mac}/"*" add "*) for f in "$2/node_modules/big" "$2/.git/objects/00/tmp_obj_x"; do [ -e "$f" ] && {{
  mkdir -p "$2/.git/objects/00"; touch "$2/.git/objects/00/tmp_obj_x"; echo "No space left on device" >&2; exit 128; }}; done;; esac
exec {shutil.which("git")} "$@"
""")
        os.chmod(git, 0o755)
        self.next_run("--sweep")
        self.assertEqual(self.left(), [])
        ref, = self.rescue_branches()
        self.assertEqual(self.git("show", f"{ref}:new.txt"), "1\n")

    def test_nested_repo_without_a_commit_is_saved_as_files(self):
        """`git add -A` fails on it, so the clone stayed for good."""
        self.killed_run(early=[["bash", "-c", "git init -q a/n; echo 1 > a/n/f; git -C a/n add f; git init -q a/n/in; echo 2 > a/n/in/g; "
                                              "git init -q empty"]])
        self.next_run("--sweep")
        self.assertEqual(self.left(), [])
        ref, = self.rescue_branches()
        self.assertEqual([self.git("show", f"{ref}:a/n/{f}") for f in ("f", "in/g")], ["1\n", "2\n"])
        for name, cmd in {"index": "echo 1 > f; git add f; echo 2 > f",
                          "submodule": "git -c protocol.file.allow=always submodule add -q $(git -C .. remote get-url origin) sub; cd sub; "
                                       "git checkout -qb feat; echo w > w; git add w; git commit -qm w; git checkout -q -; cd ..; git add -A",
                          "repo that it ignores": "echo vendor/ > .gitignore; git init -q vendor/x; cd vendor/x; echo w > w; git add w; git commit -qm w",
                          "ignored by the clone": "echo dist/ > ../.gitignore; mkdir dist; echo 1 > dist/a; git add dist"}.items():
            with self.subTest(name):
                time.sleep(1.1)  # the folder name has the second
                self.killed_run(early=[["bash", "-ec", "git init -q n; cd n; " + cmd]])
                self.assertIn("its work could not be saved", self.next_run("--sweep"))
                clone, = self.left()
                self.assertTrue(os.path.isdir(os.path.join(self.mac, clone, "repo", "n", ".git")))
                shutil.rmtree(os.path.join(self.mac, clone))

    def test_sweep_only_reports_a_failure(self):
        os.makedirs(self.mac)
        with mock.patch.object(self.mw, "_send_file", lambda *_: "false"), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(self.mw.main(["--sweep"]), 1)
        os.rmdir(self.mac)
        self.assertIn("sweep: no ", self.next_run("--sweep"), "no job ever ran on this host")

    def test_next_job_saves_the_work_of_a_killed_run(self):
        self.killed_run(commit=True, dirty=True, leak=True, early=[["bash", "-c", "env > debug.log; touch .git/index.lock .git/HEAD.lock "
                                                                "$(git rev-parse --git-path refs/heads/ws/job).lock"]])
        self.next_run("--rig-repo", self.repo, "--task", self.p("task.md"), "--label", "other", "--branch", "ws/other",
                      "--ledger", self.ledger)
        self.assertEqual(self.left(), [])
        ref, = self.rescue_branches()
        self.assertTrue(ref.startswith("ws/job-rescue-"))
        self.assertEqual(self.git("log", "--format=%s", ref).splitlines(),
                         ["wip: unfinished files of a killed Mac run", "feat: first part", "init"])
        self.assertIn("[broker token]", self.git("show", f"{ref}:debug.log"))
        self.assertNotIn(TOKEN, self.git("log", "-p", "--text", "--all"))
        card = json.load(open(self.p("card.json"), encoding="utf-8"))
        self.assertIn(f"killed Mac run is on the rig branch {ref}]", card["n"])
        self.assertIn("old note", card["n"])
        self.assertIn(("rescued", "c1", ref), [(r["event"], r["card"], r.get("ref")) for r in self.ledger_rows()])

    def test_changed_rig_files_of_a_killed_run_are_saved(self):
        """card mac-takes-file-jobs: the clone is not the only place with work; copies of rig files can have some too."""
        self.write("home/notes.txt", "a\n")
        self.killed_run(early=[["bash", "-c", 'f=$(rig-get ~/notes.txt); echo b > "$f"']])
        work, = [n for n in self.left() if not n.startswith("d.")]
        with open(os.path.join(self.mac, work, "save-rig-files"), encoding="utf-8") as f:
            tool = f.read()
        self.write(f"mac/{work}/save-rig-files", "echo no route to the rig >&2; exit 255\n")
        self.assertIn("its changed rig files could not be saved (no route to the rig)", self.next_run())
        self.assertEqual(self.left(), [work], "the folder stays for the next try")
        self.write(f"mac/{work}/save-rig-files", tool)
        self.next_run("--rig-repo", self.repo, "--task", self.p("task.md"), "--label", "other", "--branch", "ws/other",
                      "--ledger", self.ledger)
        self.assertEqual(self.left(), [])
        to, = [r["files"] for r in self.ledger_rows() if r.get("files")]
        with open(to + self.p("home", "notes.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "b\n")
        with open(self.p("home", "notes.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "a\n", "nothing was overwritten")
        with open(self.p("card.json"), encoding="utf-8") as f:
            self.assertIn(f"did not send are in {to} on the rig", json.load(f)["n"])
        self.run_worker({"*": {"receipt": True}})
        self.assertIn(to, self.calls[-1]["prompt"], "the next try of the card hears of them")

    def test_script_fits_in_one_argument(self):
        """The base64 text of the script is one argument of ssh; more than 131071 bytes ends as "Argument list too long"."""
        with mock.patch.object(self.mw, "_ssh_script", wraps=self.mw._ssh_script) as run:
            self.run_worker({"*": {"receipt": True}})
        size = len(run.call_args.args[1].encode()) * 4 // 3
        self.assertLess(size, 90_000, "near the limit: send the modules on stdin instead")

    def rescued_files(self):
        return [r["files"] for r in self.ledger_rows() if r.get("files")]

    def sweep_with_ledger(self, repo):
        return self.next_run("--rig-repo", repo, "--task", self.p("task.md"), "--label", "other", "--branch", "ws/other",
                             "--ledger", self.ledger)

    def test_killed_run_without_a_repo_is_saved_and_removed(self):
        self.write("home/notes.txt", "a\n")
        real, self.repo = self.repo, self.p("plain")
        os.makedirs(self.repo)
        self.killed_run(early=[["bash", "-c", 'f=$(rig-get ~/notes.txt); echo b > "$f"; mkdir -p out node_modules; echo r > out/r.txt; '
                                              "echo x > node_modules/x; env > debug.log; git add out; git commit -qm r"]])
        self.sweep_with_ledger(real)
        self.assertEqual(self.left(), [])
        copies, start = self.rescued_files()
        with open(copies + self.p("home", "notes.txt"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "b\n")
        found = sorted(os.path.relpath(os.path.join(d, f), start) for d, _, fs in os.walk(start) for f in fs)
        self.assertEqual(found, ["start-folder/debug.log", "start-folder/out/r.txt"])
        with open(os.path.join(start, "start-folder", "debug.log"), encoding="utf-8") as f:
            text = f.read()
        self.assertIn("[broker token]", text)
        self.assertNotIn(TOKEN, text)

    def test_killed_run_without_a_repo_keeps_a_clone_with_work(self):
        self.repo = self.p("plain")
        os.makedirs(self.repo)
        self.killed_run(early=[["bash", "-c", "echo r > r.txt; mkfifo pipe; echo s > s.txt; git add s.txt; git stash -q; "
                                "git init -q sub; echo w > sub/w.txt"]])
        for _ in range(2):
            self.assertRegex(self.next_run(), r"stays: \S+/repo/sub has work that is not on the rig")
        shutil.rmtree(os.path.join(self.mac, self.left()[0], "repo", "sub"))
        self.assertIn("a stash or another branch in it has work", self.next_run())
        self.assertEqual(len(self.left()), 1)
        kept = glob.glob(os.path.join(mc_mac_files.card_dir("c1"), "unsent-*"))
        self.assertEqual(len(kept), 1, "the second sweep does not send r.txt again")

    def test_rig_files_are_saved_when_the_clone_has_to_stay(self):
        self.write("home/notes.txt", "a\n")
        self.killed_run(early=[["bash", "-c", 'f=$(rig-get ~/notes.txt); echo b > "$f"; env > debug.log; git stash -qu']])
        for _ in range(2):
            self.assertIn("in it holds the broker token", self.sweep_with_ledger(self.repo))
        self.assertEqual(len(self.rescued_files()), 1, "sent one time")
        self.assertEqual(len(self.left()), 1)

    def test_job_that_moves_to_the_rig_hears_of_the_files_of_a_killed_run(self):
        self.write("home/notes.txt", "a\n")
        self.killed_run(early=[["bash", "-c", 'f=$(rig-get ~/notes.txt); echo b > "$f"']])
        self.run_worker({"*": {"error": QUOTA}})  # its own sweep saves them
        to, = self.rescued_files()
        self.assertEqual(self.arg("--boat"), "off")
        self.assertIn(to, self.arg("--rig-need"))
        self.assertIn(to, self.spawn["task"])

    def test_stashes_and_other_branches_are_saved_and_the_next_try_reads_it(self):
        """A job can be killed between `git stash` and `git stash pop`: the tree is clean and HEAD has no commit."""
        self.killed_run(early=[["bash", "-c", "git checkout -qb side; echo 1 > side.txt; git add -A; git commit -qm side; "
                                "git checkout -q ws/job; echo 2 > stashed.txt; git stash -qu; mkdir -p ro/x; chmod 555 ro"]])
        time.sleep(1.1)  # both runs have the process number of this test, so their folder names differ only in the second
        self.run_worker({"*": {"run": [["cat", "../task.md"]], "receipt": True}})
        self.assertEqual(self.left(), [], "a read-only folder does not stop the removal")
        first, second = self.rescue_branches()
        self.assertEqual(self.git("show", f"{first}:side.txt"), "1\n")
        self.assertEqual(self.git("show", f"{second}^3:stashed.txt"), "2\n")
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            task = f.read()
        for ref in (first, second):
            self.assertEqual(task.count(f"git fetch origin {ref}`"), 1)
        os.remove(self.p("plan.json.run"))
        self.run_worker({"*": {"run": [["cat", "../task.md"]], "receipt": True}})
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            self.assertIn(f"git fetch origin {second}`", f.read(), "also when another job did the sweep")
        self.write("empty-ledger", "")
        args = argparse.Namespace(rig_repo=self.repo, branch="ws/job", card="c1", ledger=self.p("empty-ledger"))
        self.assertEqual(self.mw._rescued(args), [first, second], "also when the connection broke before the report")

    def test_run_without_the_token_leaves_the_clone(self):
        """It cannot see the token in the work or in the session log, so it must not push the one or keep the other."""
        self.killed_run(early=[["bash", "-c", "env > debug.log"]])
        with mock.patch.object(mc_mac, "BROKER_TOKEN_FILE", self.p("no-such-file")):
            self.assertIn("this run has no broker token", self.next_run())
        self.assertEqual([n[:3] for n in self.left()], ["c1-"], "only the daemon folder goes away")
        self.assertEqual(self.rescue_branches(), [])
        self.next_run()
        self.assertEqual(self.left(), [])
        self.assertIn("[broker token]", self.git("show", f"{self.rescue_branches()[0]}:debug.log"))
        self.assertNotIn(TOKEN, self.git("log", "-p", "--text", "--all"))

    def test_stash_with_the_token_never_reaches_the_rig(self):
        self.killed_run(early=[["bash", "-c", "env > debug.log; git stash -qu"]])
        out = self.next_run()
        self.assertIn("in it holds the broker token", out)
        self.assertNotIn(TOKEN, out)
        self.assertEqual([n[:3] for n in self.left()], ["c1-"])
        self.assertEqual(self.rescue_branches(), [])

    def test_killed_run_of_an_older_worker(self):
        for name in self.killed_run(commit=True):
            os.remove(os.path.join(self.mac, name, "owner"))
        self.sweep_here()
        out = io.StringIO()
        with mock.patch.object(mc_mac_sweep, "GRACE_S", 0), contextlib.redirect_stdout(out):
            self.end_processes()
            mc_mac_sweep.sweep(self.mac)
        self.assertEqual(self.left(), [])
        self.assertIn(f"saved ref={self.rescue_branches()[0]} card=c1", out.getvalue())

    def test_clone_stays_when_its_work_cannot_be_saved(self):
        self.killed_run(commit=True)
        os.rename(self.repo, self.repo + "-away")
        self.assertIn("its work could not be saved", self.next_run())
        self.assertEqual([n[:3] for n in self.left()], ["c1-"], "the daemon folder with the token goes away anyway")
        os.rename(self.repo + "-away", self.repo)
        self.next_run()
        self.assertEqual(self.left(), [])
        self.assertEqual(self.git("log", "-1", "--format=%s", self.rescue_branches()[0]), "feat: first part\n")

    def test_work_that_is_on_the_rig_gets_no_second_branch(self):
        self.killed_run(commit=True, early=[["git", "push", "origin", "HEAD:refs/heads/ws/job"]])
        self.next_run()
        self.assertEqual((self.left(), self.rescue_branches()), ([], []))

    def test_live_job_is_never_touched(self):
        """Also not when only its script was killed: omp works on, and the rig still waits for it."""
        self.sweep_here()
        for plan in ({"sleep": 60}, {"sleep": 60, "kill": True}):
            with contextlib.suppress(FileNotFoundError):
                os.remove(self.p("plan.json.ready"))
            job = threading.Thread(target=self.run_worker, args=({"*": {"dirty": True, **plan}},))
            job.start()
            while not os.path.exists(self.p("plan.json.ready")):
                time.sleep(0.1)
            time.sleep(1)
            before = self.left()
            self.assertEqual(len(before), 2)
            self.write("mac/stray", "")  # from the live job
            with mock.patch.object(mc_mac_sweep, "GRACE_S", 0):
                self.assertEqual(mc_mac_sweep.sweep(self.mac), [])
            work = next(n for n in before if n.startswith("c1-"))
            with open(os.path.join(self.mac, work, "omp.pid"), encoding="utf-8") as f:
                omp = int(f.read())
            os.kill(omp, signal.SIGTERM)
            job.join(30)
            with mock.patch.object(mc_mac_sweep, "GRACE_S", 0):
                self.assertIn("stray", mc_mac_sweep.sweep(self.mac), "its job ended")
            self.assertEqual(self.left(), [])

    def test_folder_that_a_job_kept_stays(self):
        os.makedirs(os.path.join(self.mac, "c1-1-1"))
        self.write("mac/c1-1-1/owner", f"999999999 1 {self.mac}/c1-1-1 c1\n")
        self.write("mac/c1-1-1/kept", "")
        self.assertIn("c1-1-1 stays: its job could not push", self.next_run())
        self.assertEqual(self.left(), ["c1-1-1"])

    # ---- card mac-tmp-inode-block ----
    PACKAGES = ("printf 'node_modules/\\n' > .gitignore; echo 1 > a; git add -A; git commit -qm work; echo 2 > a; echo new > b; "
                "mkdir -p node_modules/x apps/w/node_modules/ro node_modules/mine apps/t/node_modules; "
                "echo x > node_modules/x/f; echo x > apps/w/node_modules/ro/f; chmod 555 apps/w/node_modules/ro apps/w/node_modules; "
                "echo t > apps/t/node_modules/patched; git add -f apps/t/node_modules/patched")

    def packages_left(self, work):
        return sorted(os.path.relpath(d, work) for d, _, _ in os.walk(work) if os.path.basename(d) == "node_modules")

    def test_kept_folder_loses_its_packages_and_keeps_the_work(self):
        """Three kept clones with 143,000 files each blocked every start on the Mac for a day."""
        work = os.path.join(self.mac, "c1-1-1")
        repo = os.path.join(work, "repo")
        subprocess.run(["git", "clone", "-q", self.repo, repo], check=True)
        subprocess.run(["bash", "-ec", self.PACKAGES], cwd=repo, check=True)
        subprocess.run(["bash", "-ec", "mkdir -p ../rig/home/p/node_modules/x node_modules/mine; cd node_modules/mine; git init -q; "
                        "echo w > w; git add w; git commit -qm mine; cd ../..; git worktree add -q -b wt ../wt; mkdir -p ../wt/node_modules/y; "
                        "ln -s ../../../repo/node_modules ../wt/sub-link; git worktree add -q --detach ../wl; ln -s ../repo/node_modules ../wl/node_modules"],
                       cwd=repo, check=True)
        self.write("mac/c1-1-1/owner", f"999999999 1 {work} c1\n")
        self.write("mac/c1-1-1/kept", "")
        self.write("mac/c1-1-1/push.log", "! [rejected]\n")

        def facts():
            return [subprocess.run(["git", "-C", repo, *a], check=True, capture_output=True, text=True).stdout
                    for a in (("log", "--all", "--format=%H %s"), ("status", "--porcelain"), ("diff",), ("diff", "--cached"))]
        before = facts()
        with subprocess.Popen(["sleep", "60"], cwd=repo) as user:
            self.assertNotIn("removed", self.next_run(), "a later run of the job, or a person, works there")
            user.kill()
        out = self.next_run()
        self.assertEqual(self.packages_left(work), ["repo/apps/t/node_modules", "repo/node_modules", "rig/home/p/node_modules"],
                         "tracked, with a repo that has unsaved work, a copy of a rig file")
        self.assertIn("removed 2 node_modules folder(s)", out)
        shutil.rmtree(os.path.join(repo, "node_modules", "mine"))
        self.assertIn("removed 1 node_modules folder(s)", self.next_run("--sweep"))
        self.assertEqual(self.packages_left(work), ["repo/apps/t/node_modules", "rig/home/p/node_modules"])
        self.assertEqual(facts(), before, "commits and uncommitted work stay")
        for name in ("push.log", "kept", "wl/node_modules", "repo/b"):
            self.assertTrue(os.path.lexists(os.path.join(work, name)), name)
        self.assertEqual(self.left(), ["c1-1-1"], "nothing of the removal is left")
        self.assertNotIn("node_modules", self.next_run(), "nothing to do the next time")

    def test_clone_that_waits_for_the_next_try_also_loses_its_packages(self):
        self.killed_run(early=[["bash", "-c", "echo node_modules > .gitignore; mkdir node_modules; echo x > node_modules/f; echo 1 > new.txt"]])
        self.end_processes()
        with mock.patch.object(mc_mac, "BROKER_TOKEN_FILE", self.p("no-such-file")):
            self.assertIn("this run has no broker token", self.next_run())
        work = os.path.join(self.mac, self.left()[0])
        self.assertEqual(self.packages_left(work), [])
        self.next_run()
        self.assertEqual(self.git("show", f"{self.rescue_branches()[0]}:new.txt"), "1\n")

    def run_that_cannot_push(self, **plan):
        """The rig refuses each push of the job -> output of the run."""
        hook = os.path.join(self.repo, ".git", "hooks", "pre-receive")
        os.makedirs(os.path.dirname(hook), exist_ok=True)
        with open(hook, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\necho no room on the rig >&2; exit 1\n")
        os.chmod(hook, 0o755)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.run_worker({"*": {"text": "x", **plan}})
        return out.getvalue()

    def test_run_that_keeps_its_folder_removes_the_packages_itself(self):
        out = self.run_that_cannot_push(early=[["bash", "-c", self.PACKAGES]])
        work, = (os.path.join(self.mac, n) for n in self.left())
        self.assertIn("removed 2 node_modules folder(s)", out)
        self.assertEqual(self.packages_left(work), ["repo/apps/t/node_modules"])
        self.assertTrue(os.path.exists(os.path.join(work, "kept")))
        with open(os.path.join(work, "push.log"), encoding="utf-8") as f:
            self.assertEqual(f.read().count("no room on the rig"), 2, "both tries are in the log")
        log = subprocess.run(["git", "-C", os.path.join(work, "repo"), "log", "--format=%s"], capture_output=True, text=True).stdout
        self.assertEqual(log.splitlines(), ["wip: unfinished Mac run of c1 (no done receipt)", "work", "init"])

    def test_packages_that_the_repo_does_not_ignore_stay_out_of_the_commit(self):
        out = self.run_that_cannot_push(early=[["bash", "-c", "mkdir node_modules; echo x > node_modules/f; echo 1 > new.txt"]])
        self.assertIn("removed 1 node_modules folder(s)", out)
        repo = os.path.join(self.mac, self.left()[0], "repo")
        self.assertEqual(subprocess.run(["git", "-C", repo, "ls-files"], capture_output=True, text=True).stdout, "new.txt\n")
        self.assertEqual(self.packages_left(repo), [])

    def test_new_files_in_a_folder_that_the_repo_does_not_ignore_are_work(self):
        """The repo ignores only its own /node_modules; a job adds a test fixture with that name."""
        self.write("rig/.gitignore", "/node_modules\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "rule")
        with contextlib.redirect_stdout(io.StringIO()):
            self.run_worker({"*": {"text": "x", "early": [["bash", "-c", "mkdir -p node_modules test/node_modules/p; echo x > node_modules/f; "
                                                                        "echo 1 > test/node_modules/p/index.js"]]}})
        self.assertEqual(self.git("show", "ws/job:test/node_modules/p/index.js"), "1\n")
        self.assertNotIn("node_modules/f", self.git("ls-tree", "-r", "--name-only", "ws/job").split())

    def test_trim_leaves_open_work_and_a_linked_folder(self):
        work = os.path.join(self.mac, "c1-1-1")
        repo = os.path.join(work, "repo")
        subprocess.run(["git", "clone", "-q", self.repo, repo], check=True)
        subprocess.run(["bash", "-ec", "echo /node_modules > .git/info/exclude; mkdir -p node_modules test/node_modules; "
                        "echo x > node_modules/f; echo 1 > test/node_modules/index.js"], cwd=repo, check=True)
        link = os.path.join(self.mac, "moved")
        os.symlink(work, link)
        with contextlib.redirect_stdout(io.StringIO()):
            mc_mac_sweep.trim_unused(link)
            self.assertEqual(self.packages_left(work), ["repo/node_modules", "repo/test/node_modules"])
            mc_mac_sweep.trim_unused(work)
        self.assertEqual(self.packages_left(work), ["repo/test/node_modules"])

    def test_repo_that_tracks_packages_commits_a_new_one(self):
        os.makedirs(os.path.join(self.repo, "lib", "node_modules"))
        self.write("rig/lib/node_modules/a", "1")
        self.git("add", "-A")
        self.git("commit", "-qm", "vendored")
        with contextlib.redirect_stdout(io.StringIO()):
            self.run_worker({"*": {"text": "x", "early": [["bash", "-c", "echo 2 > lib/node_modules/b"]]}})
        self.assertEqual(self.git("show", "ws/job:lib/node_modules/b"), "2\n")

    def test_end_of_a_run_waits_only_a_short_time_for_a_sweep(self):
        work = os.path.join(self.mac, "c1-1-1")
        subprocess.run(["git", "clone", "-q", self.repo, os.path.join(work, "repo")], check=True)
        os.makedirs(os.path.join(work, "repo", "node_modules", "x"))
        with open(os.path.join(self.mac, mc_mac_sweep.LOCK), "w") as lock, mock.patch.object(mc_mac_sweep, "TRIM_WAIT_S", 1), \
                contextlib.redirect_stdout(io.StringIO()):
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(mc_mac_sweep.main(["--trim", work]), 0)
        self.assertEqual(self.packages_left(work), [])

    def test_full_tmp_at_the_end_of_a_run_keeps_no_work_back(self):
        """Without room for one more file `git add` fails, and so did `git push`, because its log was in /tmp."""
        git = self.p("bin", "git")
        self.write("bin/git", f"""#!/bin/bash
if [ "$1" = add ] && [ -e node_modules/big ]; then echo "No space left on device" >&2; exit 128; fi
exec {shutil.which("git")} "$@"
""")
        os.chmod(git, 0o755)
        with contextlib.redirect_stdout(io.StringIO()):
            self.run_worker({"*": {"text": "x", "early": [["bash", "-c", "echo node_modules > .gitignore; mkdir node_modules ../push.log; "
                                                                        "echo x > node_modules/big; echo 1 > new.txt"]]}})
        self.assertEqual(self.git("show", "ws/job:new.txt"), "1\n")
        self.assertEqual(self.left(), [])
        self.assertEqual(glob.glob(os.path.join(self.mw.BOOT_DIR, "mc-mac-push.*")), [])

    def test_things_without_an_owner(self):
        """Stray files and the folders of an older worker: only when old, unused, and older than each live job."""
        os.makedirs(os.path.join(self.mac, "tool-bin"))
        os.makedirs(os.path.join(self.mac, "d.OLDone"))
        os.makedirs(os.path.join(self.mac, mc_mac_sweep.GOING + "1-x"))
        for name in ("shot.png", "tool-bin/x", "d.OLDone/daemon.db"):
            self.write(f"mac/{name}", "x")
        os.symlink(self.repo, os.path.join(self.mac, "link"))
        self.assertEqual(mc_mac_sweep.sweep(self.mac), [mc_mac_sweep.GOING + "1-x"], "too young; a half removal is finished")
        time.sleep(0.1)
        user = subprocess.Popen(["sleep", "60"], env={**os.environ, "PATH": f"{self.mac}/tool-bin:{os.environ['PATH']}"})
        self.addCleanup(user.wait)
        self.addCleanup(user.kill)
        with mock.patch.object(mc_mac_sweep, "GRACE_S", 0):
            mc_mac_sweep.sweep(self.mac)
            self.assertIn("tool-bin", self.left(), "a process uses it")
            user.kill()
            user.wait()
            os.makedirs(os.path.join(self.mac, "job-1-1"))
            mine = mc_mac_sweep.processes()[os.getpid()]
            self.write("mac/job-1-1/owner", f"{os.getpid()} {mine.start} {self.mac}/job-1-1 c2\n")
            time.sleep(0.1)
            self.write("mac/new.txt", "x")
            mc_mac_sweep.sweep(self.mac)
        self.assertEqual(self.left(), ["job-1-1", "new.txt"])
        self.assertTrue(os.path.isdir(self.repo), "a link goes away, not its target")

    def test_work_in_other_checkouts_keeps_the_clone(self):
        """Review round 5: `git push` does not hold the files of an extra worktree or of a nested repo."""
        dirty = {"open file in a worktree": "git worktree add -q -b wt ../wt; echo x > ../wt/p.txt",
                 "commit of a detached worktree": "git worktree add -q --detach ../wd; cd ../wd; echo c > c; git add c; git commit -qm detached",
                 "repo in the packages": "git init -q node_modules/n; cd node_modules/n; echo x > p; git add p; git commit -qm nested",
                 "nested repo": "git init -q n; cd n; echo x > p; git add p; git commit -qm nested",
                 "change in a known nested repo": "git init -q n; cd n; echo a > p; git add p; git commit -qm nested; cd ..; "
                                                  "git add n; git commit -qm link; echo b > n/p"}
        commit = "git worktree add -q -b wt ../wt; cd ../wt; echo c > c; git add c; git commit -qm wt; "
        clean = {"clean worktree": "git worktree add -q -b wt ../wt; git worktree add -q --detach ../wd",
                 "worktree with a commit": commit,
                 "worktree with a pushed commit": commit + "git push -q origin HEAD:refs/heads/wt-pushed",
                 "submodule that was never fetched": "git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),sub; mkdir sub; "
                                                     "echo x > x; git add x; git commit -qm x",
                 "nested repo with a remote": "git clone -q $(git remote get-url origin) n"}
        # The rig repo has a remote, as in real use: then the clone fetches only its base, and a push makes no tracking ref.
        subprocess.run(["git", "init", "-q", "--bare", self.p("upstream")], check=True)
        self.git("remote", "add", "origin", self.p("upstream"))
        self.git("push", "-q", "origin", "main")
        self.git("fetch", "-q", "origin")
        for name, cmd in {**dirty, **clean}.items():
            with self.subTest(name):
                self.killed_run(early=[["bash", "-c", cmd]])
                out = self.next_run()
                self.assertEqual([n[:3] for n in self.left()], ["c1-"] if name in dirty else [])
                self.assertEqual("has work that is not on the rig" in out, name in dirty, out)
                if "commit" in name and name in clean:
                    heads = self.git("log", "--branches", "--format=%s").split()
                    self.assertIn("wt", heads, "the commit is on the rig")
                again = self.rescue_branches()
                self.next_run()
                self.assertEqual(self.rescue_branches(), again, "the next sweep does not save the same work again")
                for n in self.left():
                    shutil.rmtree(os.path.join(self.mac, n))
                time.sleep(1.1)  # the folder name has the second

    def test_stray_checkout_with_unsaved_work_stays(self):
        for name in ("clean", "commit", "open", "in/deep"):
            os.makedirs(os.path.dirname(os.path.join(self.mac, name)), exist_ok=True)
            subprocess.run(["git", "clone", "-q", "--no-hardlinks", self.repo, os.path.join(self.mac, name)], check=True)
            self.write(f"mac/{name}/new", "x" if name != "clean" else "")
        os.remove(os.path.join(self.mac, "clean", "new"))
        subprocess.run("git add new && git commit -qm stray", cwd=os.path.join(self.mac, "commit"), shell=True, check=True)
        os.makedirs(os.path.join(self.mac, "orphan"))
        self.write("mac/orphan/.git", f"gitdir: {self.mac}/gone/.git/worktrees/orphan\n")
        os.makedirs(os.path.join(self.mac, "damaged", ".git"))
        os.makedirs(os.path.join(os.fsencode(self.mac), b"name-\xff", b".git"))
        time.sleep(0.1)
        out = io.StringIO()
        with mock.patch.object(mc_mac_sweep, "GRACE_S", 0), contextlib.redirect_stdout(out):
            self.assertEqual(mc_mac_sweep.sweep(self.mac), ["clean", "orphan"])
        self.assertEqual(self.left(), ["commit", "damaged", "in", "name-\udcff", "open"])
        self.assertEqual(out.getvalue().count("has work that is on no remote"), 5, out.getvalue())
        self.assertIn("name-\\udcff", out.getvalue())
        with mock.patch.object(mc_mac_sweep.subprocess, "run", side_effect=subprocess.TimeoutExpired("git", 1)):
            self.assertTrue(mc_mac_sweep.unsaved(os.path.join(self.mac, "commit")), "git gave no answer")

    def test_failed_sweep_never_stops_the_job(self):
        call = self.mw._sweep_call()
        for name, bad in (("crash", call.replace("sweep.py\" /", "none.py\" /")), ("no space", call.replace("base64 -d", "false"))):
            with self.subTest(name), mock.patch.object(self.mw, "_sweep_call", lambda b=bad: b):
                self.assertNotEqual(bad, call)
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.run_worker({"*": {"commit": True, "receipt": True}})
                self.assertIn("WARN: the sweep of old folders failed", out.getvalue())
                self.assertEqual(self.git("log", "-1", "--format=%s", "ws/job"), "feat: first part\n")
                self.assertEqual(self.left(), [])

    # ---- card mac-tmp-inodes-test-postgres ----
    def disk(self):
        folder = self.p("home", ".cache", "mc-mac")
        return sorted(n for n in os.listdir(folder) if n != mc_mac_sweep.LOCK) if os.path.isdir(folder) else []

    DATABASE = ["bash", "-c", 'mkdir -p "$RUNNER_TEMP/pg/base" && echo x > "$RUNNER_TEMP/pg/base/1" && ls -d "$RUNNER_TEMP/pg/base/1"; '
                              'cat "$RUNNER_TEMP/../owner"']

    def test_test_databases_of_a_job_go_to_disk_and_away_at_its_end(self):
        """Two jobs crashed in the same second: each test run put 80,000 files of a Postgres in /tmp, which is memory."""
        self.run_worker({"*": {"receipt": True, "run": [self.DATABASE]}})
        scratch, inner = os.path.split(self.calls[0]["scratch"])
        self.assertEqual(inner, "t")
        self.assertEqual(os.path.dirname(scratch), self.p("home", ".cache", "mc-mac"))
        self.assertLess(len(os.path.basename(scratch)), 10, "a database has its socket there: 107 bytes at most")
        with open(self.p("plan.json.run"), encoding="utf-8") as f:
            said = f.read()
        self.assertIn(f"{scratch}/t/pg/base/1\n", said)
        self.assertRegex(said, rf"(?m)^\d+ \d+ {self.mac}/c1-\S+ c1$")
        self.assertIn("$RUNNER_TEMP", self.calls[0]["prompt"])
        self.assertEqual((self.disk(), self.left()), ([], []))
        self.run_that_cannot_push(commit=True)
        self.next_run("--sweep")
        self.assertEqual(len(self.left()), 1, "the work stays")
        self.assertEqual(self.disk(), [], "the databases do not")

    def test_databases_of_a_killed_run_go_away_also_after_a_restart(self):
        self.killed_run(early=[self.DATABASE, ["bash", "-c", 'rm -rf "$RUNNER_TEMP"/*']])
        scratch, = self.disk()
        live = subprocess.Popen(["sleep", "60"], env={**os.environ, "RUNNER_TEMP": self.p("home/.cache/mc-mac", scratch, "t")})
        self.addCleanup(live.wait)
        self.addCleanup(live.kill)
        self.end_processes()
        shutil.rmtree(self.mac)  # a restart of the Mac empties /tmp
        me = mc_mac_sweep.processes()[os.getpid()]
        os.makedirs(self.p("home/.cache/mc-mac/t.live"))
        self.write("home/.cache/mc-mac/t.live/owner", f"{os.getpid()} {me.start} {self.mac}/live-1-1 c2\n")
        self.assertIn(f"sweep: removed 1 left-over entries: {scratch}", self.next_run("--sweep"))
        self.assertEqual(self.disk(), ["t.live"], "a live job keeps its databases")
        self.assertIsNotNone(live.wait(5), "a database that still ran is stopped")

    def test_worktree_or_clone_between_the_databases_is_not_lost(self):
        made = {"worktree": ("git worktree add -q -b wt $RUNNER_TEMP/in; echo 1 > $RUNNER_TEMP/in/new", True),
                "clone": ("git clone -q $(git remote get-url origin) $RUNNER_TEMP/in; echo 1 > $RUNNER_TEMP/in/new", True),
                "damaged clone": ("git clone -q $(git remote get-url origin) $RUNNER_TEMP/in; echo [ > $RUNNER_TEMP/in/.git/config", True),
                "clean worktree": ("git worktree add -q -b wt $RUNNER_TEMP/in", True),  # its clone goes, then nobody can tell
                "clean clone": ("git clone -q $(git remote get-url origin) $RUNNER_TEMP/in", False),
                "worktree of a bare clone": ("git clone -q --bare $(git remote get-url origin) $RUNNER_TEMP/b; "
                                             "git -C $RUNNER_TEMP/b worktree add -q -b wt $RUNNER_TEMP/in", True),
                "bare clone": ("git clone -q --bare $(git remote get-url origin) $RUNNER_TEMP/b", False),  # a known limit: plan.md
                "repo of a test": ("git init -q $RUNNER_TEMP/in; echo 1 > $RUNNER_TEMP/in/new", False)}
        for name, (cmd, stays) in made.items():
            with self.subTest(name):
                self.killed_run(early=[["bash", "-c", cmd]])
                self.end_processes()
                for _ in range(2):
                    out = self.next_run("--sweep")
                    self.assertEqual(len(self.disk()), int(stays), out)
                    self.assertEqual("can have unsaved work" in out, stays)
                self.assertEqual(len(self.left()), int(name == "worktree"), "its clone stays with it")
                for root in (self.mac, self.p("home", ".cache", "mc-mac")):
                    shutil.rmtree(root)
        self.run_that_cannot_push(commit=True, early=[["bash", "-c", made["worktree"][0]]])
        self.next_run("--sweep")
        self.assertEqual((len(self.left()), len(self.disk())), (1, 1), "the end of a run that keeps its work")
        shutil.rmtree(self.mac)  # a restart
        self.next_run("--sweep")
        self.assertEqual(len(self.disk()), 1, "the only copy of the open file")

    def test_problem_with_one_root_does_not_hold_back_the_other(self):
        self.killed_run()
        self.end_processes()
        os.makedirs(os.path.join(self.mac, mc_mac_sweep.LOCK + "x"))
        os.rename(os.path.join(self.mac, mc_mac_sweep.LOCK), os.path.join(self.mac, mc_mac_sweep.LOCK + "y"))
        os.rename(os.path.join(self.mac, mc_mac_sweep.LOCK + "x"), os.path.join(self.mac, mc_mac_sweep.LOCK))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(mc_mac_sweep.main([self.mac, self.p("home", ".cache", "mc-mac")]), 1)
        self.assertEqual(self.disk(), [])
        self.assertIn(f"WARN: {self.mac} is not swept", out.getvalue())
        self.assertIn("removed 1 left-over entries: t.", out.getvalue())

    def test_job_runs_without_room_on_disk(self):
        out = io.StringIO()
        with mock.patch.object(self.mw, "SCRATCH_MIN_GB", 10**7), mock.patch.dict(os.environ, RUNNER_TEMP="/nonexistent"), \
                contextlib.redirect_stdout(out):
            self.run_worker({"*": {"receipt": True}})
        self.assertEqual(self.calls[0]["scratch"], self.calls[0]["daemon"] + "/t", "`rm -rf $RUNNER_TEMP/*` must never mean /*")
        self.assertEqual(self.left(), [])
        self.assertIn("WARN: no folder on disk for test databases", out.getvalue())
        self.assertEqual(self.disk(), [])

    def test_daemon_folder_of_a_killed_run_goes_away_also_with_a_clone_in_it(self):
        """With a full disk RUNNER_TEMP is in the daemon folder, and the database there holds the broker token."""
        with mock.patch.object(self.mw, "SCRATCH_MIN_GB", 10**7):
            self.killed_run(early=[["bash", "-c", "git clone -q $(git remote get-url origin) $RUNNER_TEMP/in; echo 1 > $RUNNER_TEMP/in/new"]])
        self.end_processes()
        folder, = (n for n in self.left() if n.startswith("d."))
        self.assertTrue(os.path.exists(os.path.join(self.mac, folder, "t", "in", "new")))
        out = self.next_run("--sweep")
        self.assertEqual(self.left(), [], out)
        self.assertNotIn("can have unsaved work", out)

    def test_half_removed_daemon_folder_without_owner_goes_away(self):
        """A kill during its removal can take `owner` first; the clone and the token database are then still there."""
        for name in ("d.aB3xYz", "d.other-name"):
            subprocess.run(["git", "clone", "-q", self.repo, os.path.join(self.mac, name, "t", "in")], check=True)
            self.write(f"mac/{name}/t/in/new", "1")
        time.sleep(0.1)
        out = io.StringIO()
        with mock.patch.object(mc_mac_sweep, "GRACE_S", 0), contextlib.redirect_stdout(out):
            self.assertEqual(mc_mac_sweep.sweep(self.mac), ["d.aB3xYz"])
        self.assertEqual(self.left(), ["d.other-name"], "only a name that mc-mac-worker makes")

    def test_sweep_names_the_largest_folders_when_files_run_low(self):
        """Most files in /tmp of the Mac were not from mc-mac-worker, and no log said so."""
        os.makedirs(self.p("many", "in"))
        for n in range(30):
            self.write(f"many/in/{n}", "")
        os.symlink(self.p("many"), self.p("a-link"))
        os.makedirs(self.mac)
        for total, free, low in ((1_048_576, 54_321, True), (1_048_576, mc_mac_sweep.LOW_FILES, False), (0, 0, False)):
            out = io.StringIO()
            with mock.patch.object(mc_mac_sweep.os, "statvfs", return_value=mock.Mock(f_files=total, f_favail=free)), \
                    contextlib.redirect_stdout(out):
                self.assertEqual(mc_mac_sweep.main([self.mac, self.p("none")]), 0)
            self.assertEqual("has room for 54,321 more files; most are in " in out.getvalue(), low, out.getvalue())
            self.assertEqual("many (32)" in out.getvalue(), low)
            self.assertNotIn("a-link (32)", out.getvalue())

    def test_files_of_another_file_system_do_not_count(self):
        """A mount below /tmp uses no file of /tmp, so its name in the log would point to the wrong folder."""
        os.makedirs(self.p("many", "mount", "deep"))
        for name in ("many/a", "many/mount/deep/b", "many/mount/c"):
            self.write(name, "")
        lstat = os.lstat

        def mounted(path, **kw):
            st = lstat(path, **kw)
            return os.stat_result((*st[:2], st.st_dev + 1, *st[3:])) if "/many/mount" in os.fspath(path) else st

        self.assertEqual(mc_mac_sweep.files_in(self.p("many")), 6)
        with mock.patch.object(mc_mac_sweep.os, "lstat", mounted):
            self.assertEqual(mc_mac_sweep.files_in(self.p("many")), 3, "the folder, a and the mount point")
            self.assertEqual(mc_mac_sweep.files_in(self.p("many", "mount")), 1, "an entry of /tmp that is a mount point")

    def test_reused_process_number_is_not_the_owner(self):
        mine = mc_mac_sweep.processes()[os.getpid()]
        for start, live in ((mine.start, True), (mine.start - 1, False)):
            self.assertEqual(mc_mac_sweep.alive(mc_mac_sweep.Owner(os.getpid(), start, self.mac, "c1"), {os.getpid(): mine}), live)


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
