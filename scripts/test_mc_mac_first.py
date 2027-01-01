#!/usr/bin/env python3
"""Mac first, then Boat, then rig (card mac-lane-first). mc-spawn runs for real in a scratch state folder with a fake
herdr, mc and ssh; git may use no network protocol, so the GitHub origin only has its saved refs. No network, no real card, no real pane."""

import contextlib
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import mc_mac  # noqa: E402
import mc_mac_watch  # noqa: E402

FAKE_HERDR = """#!/bin/bash
echo "herdr $*" >> "$T/calls.log"
case "$1 $2" in
  "pane list") printf '{"result":{"panes":%s}}' "$(cat "$T/panes.json" 2>/dev/null || echo '[]')";;
  "tab list") echo '{"result":{"tabs":[]}}';;
  "workspace list") echo '{"result":{"workspaces":[{"workspace_id":"wT","label":"Github"}]}}';;
  "tab create") [ -e "$T/no-tab" ] && exit 1; echo '{"result":{"tab":{"tab_id":"wT:t9"},"root_pane":{"pane_id":"wT:p9"}}}';;
  "pane process-info") printf '{"result":{"process_info":{"shell_pid":1,"foreground_processes":[{"pid":1,"name":"%s"}]}}}' "$(cat "$T/fg" 2>/dev/null || echo bash)";;
  "pane get") echo '{"result":{"pane":{"pane_id":"wT:p9","agent_status":"working"}}}';;
  *) echo '{"result":{}}';;
esac
"""
FAKE_SYSTEMD_RUN = """#!/bin/bash
echo "systemd-run $*" >> "$T/calls.log"
"""
FAKE_SSH = """#!/bin/bash
echo "ssh $*" >> "$T/calls.log"
[ -e "$T/mac-down" ] && exit 255
printf 'Linux\\nmac-ready\\ntmp-kb=%s\\nmem-kb=48000000\\n' "$(cat "$T/tmp-kb" 2>/dev/null || echo 30000000)"
"""
TASK = "# Fix the parser\nFlow: short\n## Acceptance check\n- tests pass\n"


class MacFirst(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.td = os.path.realpath(tmp.name)
        for d in ("bin", "home", "state"):
            os.makedirs(self.p(d))
        for name, body in (("herdr", FAKE_HERDR), ("ssh", FAKE_SSH), ("systemd-run", FAKE_SYSTEMD_RUN), ("mc", "#!/bin/bash\nexit 0\n"),
                           ("gh", "#!/bin/bash\nexit 1\n"), ("mc-tabwatch", "#!/bin/bash\necho '{}'\n"), ("omp-notify", "#!/bin/bash\n")):
            self.write(f"bin/{name}", body)
            os.chmod(self.p("bin", name), 0o755)
        web = http.server.HTTPServer(("127.0.0.1", 0), type("Ok", (http.server.BaseHTTPRequestHandler,), {
            "do_GET": lambda s: (s.send_response(200), s.end_headers()), "log_message": lambda *a: None}))
        threading.Thread(target=web.serve_forever, daemon=True).start()
        self.addCleanup(web.server_close)
        self.addCleanup(web.shutdown)
        self.env = {
            "PATH": self.p("bin") + os.pathsep + os.environ["PATH"], "HOME": self.p("home"), "T": self.td,
            "MC_SPAWN_HERDR": self.p("bin", "herdr"), "MC_SPAWN_MC": self.p("bin", "mc"), "MC_SPAWN_STATE": self.p("state"),
            "MC_SPAWN_SYSTEMD_RUN": self.p("bin", "systemd-run"), "MC_SPAWN_TABWATCH": self.p("bin", "mc-tabwatch"), "MC_SPAWN_NOTIFY": self.p("bin", "omp-notify"),
            "MC_SPAWN_FAST": "1", "MC_SPAWN_OMP_WAIT_S": "1", "HERDR_PANE_ID": "", "MC_SPAWN_CHANNEL_WAIT_S": "0",
            "MC_SPAWN_AGENTS": self.p("agents.json"), "MC_SPAWN_POST_URL": "http://127.0.0.1:9/post",
            "MC_SPAWN_ITEMS": self.p("items.json"), "MC_SPAWN_RECEIPTS": self.p("receipts"),
            "MC_AUTOGRIND_CONFIG": self.p("autogrind.json"),
            "OMP_MAINT_PAUSED": self.p("paused.json"), "MC_DEV_FREEZE": self.p("frozen.json"),
            "OMP_BOT_STACKS": self.p("stacks.json"), "MC_SPAWN_FALLBACK_DELAYS": "0", "MC_DISK_GUARD": "0",
            "MC_SPAWN_LIMITWATCH": self.p("limitwatch.json"), "MC_SPAWN_FABLE_PROBE": self.p("fable.json"),
            "MC_SPAWN_OMP": self.p("no-omp"), "MC_SPAWN_OMP_CONFIG": self.p("omp.yml"),
            "MC_SPAWN_ROLES_OVERLAY": self.p("roles.yml"), "MC_SPAWN_E2BIG_CONTEXT_MAX_BYTES": "0",
            "MC_BOAT_MODE": "auto", "MC_MAC_BROKER_TOKEN_FILE": self.p("token"),
            "MC_MAC_BROKER_HEALTH_URL": f"http://127.0.0.1:{web.server_port}/",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_ALLOW_PROTOCOL": "file", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
        }
        for k in ("MC_MAC_OVERFLOW", "MC_MAC_MAX_JOBS", "MC_RIG_OVERFLOW_CAP", "MC_MAC_HOST", "MC_RIG_NEED"):
            self.env.pop(k, None)
        self.write("token", "secret")
        self.write("task.md", TASK)
        self.write("autogrind.json", "{}")
        self.write("stacks.json", json.dumps({"stacks": [{"id": "infra", "name": "infra"}, {"id": "vertex", "name": "vertex"}]}))
        self.cards({})
        self.repo = self.p("thing")
        subprocess.run(["git", "init", "-q", "-b", "main", self.repo], check=True, env=self.full_env())
        self.git("commit", "-q", "--allow-empty", "-m", "init")
        self.git("remote", "add", "origin", "https://github.com/owner/thing.git")
        self.origin_default("main")

    def p(self, *parts):
        return os.path.join(self.td, *parts)

    def write(self, name, body):
        with open(self.p(name), "w", encoding="utf-8") as f:
            f.write(body)

    def full_env(self):
        drop = ("MC_", "OMP_", "HERDR_", "GH_", "GITHUB_")
        return {**{k: v for k, v in os.environ.items() if not k.startswith(drop)}, **self.env}

    def git(self, *a):
        return subprocess.run(["git", "-C", self.repo, *a], check=True, capture_output=True, text=True, env=self.full_env()).stdout

    def origin_default(self, branch):
        self.git("update-ref", f"refs/remotes/origin/{branch}", "HEAD")
        self.git("symbolic-ref", "refs/remotes/origin/HEAD", f"refs/remotes/origin/{branch}")

    def cards(self, fields):
        self.write("items.json", json.dumps({"items": [{"id": "c1", "s": "planned", "stack": "infra", "t": "x", **fields}]}))

    def spawn(self, *extra, card="c1", stack="infra"):
        r = subprocess.run([sys.executable, os.path.join(HERE, "mc-spawn"), "--label", "job", "--cwd", self.repo, "--task",
                            self.p("task.md"), "--stack", stack, "--card", card, "--workspace", "wT", *extra],
                           capture_output=True, text=True, env=self.full_env(), timeout=120)
        self.err = r.stderr
        try:
            return json.loads(r.stdout.strip().splitlines()[-1])
        except (IndexError, ValueError):
            raise AssertionError(f"rc={r.returncode}\n{r.stdout}\n{r.stderr}") from None

    def lane(self, *extra, **kw):
        out = self.spawn("--dry-run", *extra, **kw)
        return "queued" if out.get("queued") else out.get("mode") or "rig"

    def fill_mac(self, n=mc_mac.DEFAULT_MAC_MAX_JOBS):
        now = int(time.time() * 1000)
        self.write("state/reserved.json", json.dumps([
            {"stack": "infra", "pid": os.getpid(), "tsMs": now, "label": f"m{i}", "card": f"m{i}",
             "laneModel": mc_mac.MAC_LANE_SENTINEL} for i in range(n)]))

    def rows(self, name="spawned.jsonl"):
        if not os.path.exists(self.p("state", name)):
            return []
        with open(self.p("state", name), encoding="utf-8") as f:
            return [json.loads(ln) for ln in f if ln.strip()]

    # ---- the three cases of the acceptance check ----
    def test_free_mac_slot_comes_before_boat(self):
        self.assertEqual(self.lane(), "mac")

    def test_full_mac_goes_to_boat(self):
        self.fill_mac(12)  # a dry run does not measure the memory: only the number counts here
        self.assertEqual(self.lane(), "mac")
        self.fill_mac()
        self.assertEqual(self.lane(), "boat")

    def test_rig_bound_job_never_uses_the_mac(self):
        self.write("home/key.json", '{"api_key": "%s"}' % ("9f8e7d6c5b" * 2))
        for text in ("Host: rig (GPU)\n" + TASK, "Host: rig (rig files: ~/x; audio)\n" + TASK, TASK + "- run herdr pane list\n",
                     TASK + "- take a screenshot with headless Chrome\n", TASK + "- run ssh remotevps uptime\n",
                     TASK + "- fix the knowledge base page\n- run the Playwright tests\n", TASK + "- read ~/key.json\n"):
            self.write("task.md", text)
            self.assertNotEqual(self.lane(), "mac", text)
            self.assertNotEqual(self.lane("--mac-overflow", "on"), "mac", text)

    # ---- files, branches, knowledge bases and services of the rig (card mac-takes-file-jobs) ----
    def test_jobs_that_need_files_or_services_of_the_rig_use_the_mac(self):
        for text in ("Host: rig (rig files: ~/.config/x, ~/Documents)\n" + TASK, TASK + "- edit ~/.config/x/y.conf\n",
                     "Host: rig (rig systemd units)\n" + TASK, TASK + "- run systemctl --user restart x.service\n",
                     TASK + "- read https://omarchy-rig.x.ts.net/api and run tailscale status\n",
                     "Host: rig (rig GitLab MR)\n" + TASK, "Risk: kb-build\n" + TASK, TASK + "- update the knowledge base\n"):
            self.write("task.md", text)
            self.assertEqual(self.lane(), "mac", text)
        self.write("task.md", TASK)
        for extra in ((), ("--boat", "off", "--rig-need", "rig files: ~/x")):
            self.cards({"boat": "off", "rigNeed": "rig files"})
            self.assertEqual(self.lane(*extra), "mac")
        for fields in ({"host": "rig (Cohere Transcribe server)"}, {"rigNeed": "speech-to-text model"}, {"rigNeed": "GPU", "host": "rig"}, {"rigNeed": "rig files + Playwright tests"},
                       {"rigNeed": "rig files", "host": "rig (needs the RTX 4090)"}, {"rigNeed": "rig files: ~/x; both GPUs"}):
            self.cards(fields)
            self.assertNotEqual(self.lane(), "mac", fields)
        self.cards({"rigNeed": "rig GitLab API (127.0.0.1:8080)"})
        self.assertEqual(self.lane(), "mac")
        rec = {"result": "blocked", "summary": "Boat sandbox: requires the local rig, it needs CUDA on the rig GPU"}
        self.assertIn("GPU", mc_mac.mac_ineligible_reason(cwd=self.repo, receipt=rec))
        self.assertIsNone(mc_mac.mac_ineligible_reason(cwd=self.repo, receipt={**rec, "summary": "Boat sandbox: cannot reach localhost"}))
        # Card boat-receipt-needs-rig-field: the field is read like the summary.
        rec = {"result": "blocked", "host": "boat", "summary": "No result.", "needsRig": "CUDA on the rig GPU"}
        self.assertIn("GPU", mc_mac.mac_ineligible_reason(cwd=self.repo, receipt=rec))
        self.assertIsNone(mc_mac.mac_ineligible_reason(cwd=self.repo, receipt={**rec, "needsRig": "option quotes"}))

    def test_repo_without_a_boat_route_uses_the_mac(self):
        for url in ("https://github.com/owner/knowledge-bases.git", "gitlab-rig:owner/thing", None):
            self.git("remote", "remove", "origin")
            if url:
                self.git("remote", "add", "origin", url)
                self.origin_default("main")
            self.assertEqual(self.lane(), "mac", url)

    def test_job_without_a_repo_uses_the_mac(self):
        self.repo = self.p("plain")
        os.makedirs(self.repo)
        cmd = self.spawn("--dry-run", "--no-worktree")["mac_worker"]
        self.assertEqual([cmd[cmd.index(k) + 1] for k in ("--rig-repo", "--branch", "--base")], [self.repo, "ws/c1", "main"])

    # ---- what keeps a job off the Mac ----
    def test_settings_and_explicit_choices_keep_the_old_order(self):
        self.write("autogrind.json", json.dumps({"macFirst": False}))
        self.assertEqual(self.lane(), "boat")
        self.write("autogrind.json", "{}")
        self.assertEqual(self.lane("--mac-overflow", "off"), "boat")
        self.assertEqual(self.lane("--boat", "base"), "boat")
        self.write("state/mac-overflow.off", "")
        self.assertEqual(self.lane(), "boat")

    def test_jobs_that_the_mac_never_runs(self):
        for extra, kw in ((("--model", "venice/some-model"), {}), (("--no-worktree",), {}), ((), {"stack": "vertex"})):
            self.assertNotEqual(self.lane(*extra, **kw), "mac", extra or kw)
            self.assertNotEqual(self.lane("--mac-overflow", "on", *extra, **kw), "mac", extra or kw)
        self.cards({"boatOnly": "1"})
        self.assertEqual(self.lane(), "boat")
        roth = self.p("Github", "trading", "bot")
        os.makedirs(roth)
        for kw in ({"cwd": roth}, {"cwd": self.repo, "card": {"area": "trading"}}, {"cwd": self.repo, "card": {"tags": ["#vertex-web"]}}):
            self.assertIn("trading work", mc_mac.mac_ineligible_reason(stack="infra", **kw))
        self.assertIn("trading unit", mc_mac.mac_ineligible_reason(cwd=self.repo, card_id="unit-ibkr-cold-restart-drill-check"))
        for stack in ("trading", "vertex-ui"):
            self.assertIn("never runs", mc_mac.mac_ineligible_reason(cwd=self.repo, stack=stack))

    def test_waiting_job_of_the_stack_keeps_its_turn(self):
        q = {"id": "q1", "tsMs": 1, "stack": "infra", "label": "older", "cwd": self.repo, "task": self.p("task.md"), "card": "c0"}
        self.write("state/queued.jsonl", json.dumps(q) + "\n")
        self.assertNotEqual(self.lane(), "mac")

    def test_repo_that_boat_does_not_run_keeps_the_old_order(self):
        self.git("remote", "set-url", "origin", "https://github.com/someone/thing.git")
        self.assertEqual(self.lane(), "rig")

    # ---- a real start ----
    def test_real_start_writes_a_mac_row_and_a_launcher(self):
        out = self.spawn("--model", "antigravity-cli/gemini-4-neon")
        self.assertEqual(out["mode"], "mac")
        row = self.rows()[-1]
        self.assertEqual((row["mode"], row["branch"]), ("mac", "ws/c1"))
        cmd = row["mac_worker"]
        self.assertEqual(cmd[cmd.index("--base") + 1], "main")
        self.assertTrue(cmd[cmd.index("--model") + 1].startswith("anthropic/"))
        self.assertTrue(os.path.isfile(row["mac_launcher"]))
        self.assertNotIn("--start", cmd)

    def test_start_goes_to_boat_when_the_mac_cannot_take_it(self):
        for prepare in (lambda: self.write("mac-down", ""), lambda: self.write("tmp-kb", "2000000"),
                        lambda: os.remove(self.p("token"))):
            prepare()
            for name in ("mac-health.json", "spawned.jsonl", "reserved.json"):
                if os.path.exists(self.p("state", name)):
                    os.remove(self.p("state", name))
            self.assertEqual(self.spawn()["mode"], "boat")
            for name in ("mac-down", "tmp-kb"):
                if os.path.exists(self.p(name)):
                    os.remove(self.p(name))

    def test_full_mac_starts_one_sweep(self):
        """Card mac-sweep-when-tmp-full: no job starts on a full Mac, so mc-spawn itself starts the sweep."""
        self.write("tmp-kb", "2000000")
        self.assertEqual(self.spawn()["mode"], "boat")
        with open(self.p("calls.log"), encoding="utf-8") as f:
            run, = [ln.split() for ln in f if ln.startswith("systemd-run ") and "mc-mac-sweep" in ln]
        self.assertIn(f"--setenv=MC_SPAWN_STATE={self.p('state')}", run)
        self.assertEqual(run[-4:], [mc_mac.MAC_WORKER_BIN, "--sweep", "--host", "omarchy-mac"])

    def test_jobs_that_still_grow_keep_their_memory(self):
        self.write("tmp-kb", str((6 + 2 * mc_mac.GROW_TMP_GB) * 1024 * 1024))
        self.fill_mac(3)
        self.assertEqual(self.spawn()["mode"], "boat")
        os.remove(self.p("state", "spawned.jsonl"))
        self.fill_mac(2)
        self.assertEqual(self.spawn()["mode"], "mac")

    def test_next_run_goes_on_from_the_mac_branch(self):
        self.git("branch", "ws/c1")
        self.git("checkout", "-q", "ws/c1")
        self.git("commit", "-q", "--allow-empty", "-m", "unfinished")
        self.git("checkout", "-q", "main")
        self.git("update-ref", "refs/remotes/origin/ws/c1", "ws/c1")
        row = {"card": "c1", "mode": "mac", "branch": "ws/c1", "stack": "infra", "cwd": self.repo, "tsMs": 1}
        self.write("state/spawned.jsonl", json.dumps(row) + "\n")
        out = self.spawn("--dry-run")
        cmd = out["mac_worker"]
        self.assertEqual([cmd[cmd.index(k) + 1] for k in ("--branch", "--start", "--base")], ["ws/c1", "ws/c1", "main"])
        # Mac full: Boat goes on from the same branch, and the pull request base stays main
        self.fill_mac()
        out = self.spawn("--dry-run")
        self.assertEqual((out["mode"], out["boat_branch"]), ("boat", "ws/c1"))
        self.assertNotIn("ws/c1", [b for a, b in zip(out["boat_worker"], out["boat_worker"][1:]) if a == "--base-branch"])
        # not on origin: Boat cannot see it, so the rig starts a worktree from it and merges into main
        self.git("update-ref", "-d", "refs/remotes/origin/ws/c1")
        out = self.spawn("--dry-run")
        self.assertIsNone(out.get("mode"))
        self.assertEqual(out["base"], "origin/main")
        self.write("fg", "omp")
        out = self.spawn()
        self.assertEqual(subprocess.run(["git", "-C", out["worktree"], "log", "-1", "--format=%s %D"], capture_output=True,
                                        text=True).stdout, "unfinished HEAD -> ws/c1\n")
        with open(self.p("calls.log"), encoding="utf-8") as f:
            self.assertIn("goes on from ws/c1", f.read())
        self.git("worktree", "remove", "--force", out["worktree"])
        self.write("state/worktrees.json", json.dumps({"worktrees": []}))
        # Mac free again, still not on origin: the Mac goes on from the rig's copy
        os.remove(self.p("state", "reserved.json"))
        self.write("state/spawned.jsonl", json.dumps(row) + "\n")
        self.assertEqual(self.spawn("--dry-run")["mode"], "mac")
        self.assertEqual(self.spawn("--dry-run", "--mac-overflow", "on")["mode"], "mac")  # what the drain asks for
        # a start that gets no tab leaves no worktree that holds the branch
        self.fill_mac()
        self.write("no-tab", "")
        with self.assertRaises(AssertionError):
            self.spawn()
        self.assertEqual(len(self.git("worktree", "list").splitlines()), 1)
        self.git("rev-parse", "--verify", "refs/heads/ws/c1")
        os.remove(self.p("no-tab"))
        os.remove(self.p("state", "reserved.json"))
        self.write("state/mac-jobs.jsonl", json.dumps({"event": "stopped", "card": "c1", "pane": None, "ref": "ws/c1-backup-1"}) + "\n")
        self.git("branch", "ws/c1-backup-1", "ws/c1")
        os.makedirs(self.p("receipts"), exist_ok=True)
        self.write("receipts/c1.json", json.dumps({"result": "blocked", "tsMs": 2}))
        self.write("receipts/c1.json", json.dumps({"result": "done", "tsMs": 2}))
        cmd = self.spawn("--dry-run")["mac_worker"]
        self.assertEqual(cmd[cmd.index("--branch") + 1], "ws/c1-2", "a finished job starts a new branch")
        self.assertNotIn("--start", cmd)

    def test_other_base_is_other_work(self):
        self.git("commit-tree", "HEAD^{tree}", "-m", "x")
        self.git("branch", "ws/c1", self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "unfinished").strip())
        self.git("update-ref", "refs/remotes/origin/release", "HEAD")
        row = {"card": "c1", "mode": "mac", "branch": "ws/c1", "stack": "infra", "cwd": self.repo, "tsMs": 1,
               "mac_worker": ["x", "--branch", "ws/c1", "--base", "release"]}
        self.write("state/spawned.jsonl", json.dumps(row) + "\n")
        cmd = self.spawn("--dry-run", "--base", "origin/release")["mac_worker"]
        self.assertEqual([cmd[cmd.index(k) + 1] for k in ("--start", "--base")], ["ws/c1", "release"])
        self.assertNotIn("--start", self.spawn("--dry-run", "--base", "origin/main").get("mac_worker") or [])

    def test_the_mac_goes_on_from_earlier_rig_or_boat_work(self):
        def start():
            cmd = self.spawn("--dry-run")["mac_worker"]
            return [cmd[cmd.index(k) + 1] if k in cmd else None for k in ("--branch", "--start", "--base")]

        commit = lambda msg: self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", msg).strip()  # noqa: E731
        self.git("update-ref", "refs/remotes/origin/ws/c1", commit("rig work"))
        self.assertEqual(start(), ["ws/c1", "ws/c1", "main"])
        with mock.patch.dict(self.env, {"GIT_COMMITTER_DATE": "2099-01-01T00:00:00"}):
            self.git("update-ref", "refs/remotes/origin/mc-boat/c1/x", commit("newer Boat work"))
        boat = [{"card": "c1", "mode": "boat", "boat_branch": b, "tsMs": n} for n, b in enumerate(("mc-boat/c1/x", "mc-boat/c1/gone"))]
        self.write("state/spawned.jsonl", "".join(json.dumps(r) + "\n" for r in boat))
        self.assertEqual(start(), ["mc-boat/c1/x", "mc-boat/c1/x", "main"])
        # a Mac run that started from the Boat branch and made no commit
        self.write("state/spawned.jsonl", "".join(json.dumps(r) + "\n" for r in (*boat, {"card": "c1", "mode": "mac", "branch": "mc-boat/c1/x", "pane": "p"})))
        self.write("state/mac-jobs.jsonl", json.dumps({"event": "stopped", "card": "c1", "pane": "p", "ref": "mc-boat/c1/x"}) + "\n")
        self.assertEqual(start(), ["mc-boat/c1/x", "mc-boat/c1/x", "main"])
        self.write("state/spawned.jsonl", "".join(json.dumps(r) + "\n" for r in boat))
        self.fill_mac()  # the other lanes keep their own rules
        self.assertEqual(self.lane(), "boat")
        self.fill_mac(0)
        for b in ("ws/c1", "mc-boat/c1/x"):
            self.git("update-ref", f"refs/remotes/origin/{b}", "HEAD")  # merged: nothing unfinished
        self.assertIsNone(start()[1])

    def test_rig_start_after_a_mac_run_beside_an_old_worktree(self):
        """The old worktree still has ws/c1 checked out: the rig starts a new branch from it. Also after a move to the rig."""
        self.git("worktree", "add", "-q", "-b", "ws/c1", self.p("old"))
        subprocess.run(["git", "-C", self.p("old"), "commit", "-q", "--allow-empty", "-m", "rig work"], check=True, env=self.full_env())
        self.write("fg", "omp")
        self.fill_mac()
        for event, ref in (("stopped", "ws/c1"), ("moved", "mac/ws/c1")):
            if ref != "ws/c1":
                self.git("branch", ref, self.git("commit-tree", "HEAD^{tree}", "-p", "ws/c1", "-m", "Mac work").strip())
            self.write("state/spawned.jsonl", json.dumps({"card": "c1", "mode": "mac", "branch": "ws/c1", "stack": "infra", "tsMs": 1, "pane": "p"}) + "\n")
            self.write("state/mac-jobs.jsonl", json.dumps({"event": event, "card": "c1", "pane": "p", "ref": ref}) + "\n")
            out = self.spawn("--mac-overflow", "off", "--boat", "off", "--rig-need", "rig files: ~/x")
            log = subprocess.run(["git", "-C", out["worktree"], "log", "-1", "--format=%s"], capture_output=True, text=True).stdout
            self.assertEqual(log, "rig work\n" if ref == "ws/c1" else "Mac work\n")
            with open(self.p("calls.log"), encoding="utf-8") as f:
                self.assertIn("git push origin HEAD:ws/c1", f.read())
            with open(self.p("state", "worktrees.json"), encoding="utf-8") as f:
                reg = json.load(f)["worktrees"][-1]
            self.assertEqual((reg["branch"], reg["push"]), ("ws/c1-2" if ref == "ws/c1" else ref, "ws/c1"))
            # the work that this run leaves goes to the same pull request from the Mac
            subprocess.run(["git", "-C", out["worktree"], "commit", "-q", "--allow-empty", "-m", "newest"], check=True,
                           env={**self.full_env(), "GIT_COMMITTER_DATE": "2099-01-01T00:00:00"})
            os.remove(self.p("state", "reserved.json"))
            cmd = self.spawn("--dry-run")["mac_worker"]
            self.assertEqual([cmd[cmd.index(k) + 1] for k in ("--branch", "--start")], ["ws/c1", reg["branch"]])
            self.fill_mac()
            self.git("worktree", "remove", "--force", out["worktree"])
            self.write("state/worktrees.json", json.dumps({"worktrees": []}))

    def test_pull_request_branch_stays_after_a_run_beside_a_worktree(self):
        """The rig keeps such work as mac/<branch>; the next run still publishes to <branch>."""
        self.git("branch", "mac/ws/c1", self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "mac work").strip())
        self.write("state/spawned.jsonl", json.dumps({"card": "c1", "mode": "mac", "branch": "ws/c1", "stack": "infra", "tsMs": 1, "pane": "p"}) + "\n")
        self.write("state/mac-jobs.jsonl", json.dumps({"event": "stopped", "card": "c1", "pane": "p", "ref": "mac/ws/c1"}) + "\n")
        cmd = self.spawn("--dry-run")["mac_worker"]
        self.assertEqual([cmd[cmd.index(k) + 1] for k in ("--branch", "--start")], ["ws/c1", "mac/ws/c1"])
        self.fill_mac()  # on the rig: a worktree of mac/ws/c1 that pushes to ws/c1
        self.write("fg", "omp")
        self.spawn()
        with open(self.p("calls.log"), encoding="utf-8") as f:
            self.assertIn("git push origin HEAD:ws/c1", f.read())

    def test_branch_name_comes_from_the_card(self):
        self.write("panes.json", json.dumps([{"pane_id": "wT:p1", "workspace_id": "wT", "cwd": self.repo, "foreground_cwd": self.repo}]))
        names = {self.spawn("--dry-run", card=c)["mac_branch"] for c in ("c1", "c2")}
        self.assertEqual(names, {"ws/c1", "ws/c2"})

    def test_worktree_folder_goes_on_from_its_branch(self):
        self.git("worktree", "add", "-q", "-b", "mine", self.p("wt"))
        os.makedirs(self.p("wt", "pkg"))
        for self.repo in (self.p("wt"), self.p("wt", "pkg")):
            for extra in ((), ("--no-worktree",)):
                cmd = self.spawn("--dry-run", *extra)["mac_worker"]
                self.assertEqual([cmd[cmd.index(k) + 1] for k in ("--branch", "--start", "--base")], ["mine", "mine", "main"])
        cmd = self.spawn("--dry-run", "--base", "origin/main")["mac_worker"]  # a new job, not the work of this folder
        self.assertEqual(cmd[cmd.index("--branch") + 1], "ws/c1")
        self.assertNotIn("--start", cmd)
        self.git("branch", "mac/mine", self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Mac work").strip())
        cmd = self.spawn("--dry-run", "--no-worktree")["mac_worker"]
        self.assertEqual([cmd[cmd.index(k) + 1] for k in ("--branch", "--start")], ["mine", "mac/mine"])
        self.fill_mac()
        self.write("fg", "omp")
        self.spawn("--no-worktree", "--boat", "off", "--rig-need", "rig files: ~/x")
        with open(self.p("calls.log"), encoding="utf-8") as f:
            self.assertIn("git merge mac/mine", f.read())
        self.fill_mac(0)
        self.git("checkout", "-q", "--detach")
        self.assertNotEqual(self.lane(), "mac")

    def test_default_branch_that_is_not_main(self):
        self.git("branch", "-m", "main", "master")
        self.origin_default("master")
        cmd = self.spawn("--dry-run")["mac_worker"]
        self.assertEqual(cmd[cmd.index("--base") + 1], "master")

    # ---- the queue ----
    def drain(self):
        self.write("launch.sh", "#!/bin/bash\nprintf '%s\\n' \"$*\" >> \"$T/launched.log\"\n")
        os.chmod(self.p("launch.sh"), 0o755)
        env = {**self.full_env(), "MC_SPAWN_LAUNCHER": self.p("launch.sh")}
        r = subprocess.run([sys.executable, os.path.join(HERE, "mc-spawn"), "--drain-queue"], capture_output=True, text=True,
                           env=env, timeout=120)
        time.sleep(0.5)
        if not os.path.exists(self.p("launched.log")):
            return "", r.stdout + r.stderr
        with open(self.p("launched.log"), encoding="utf-8") as f:
            return f.read(), r.stdout + r.stderr

    def test_queued_boat_job_takes_a_mac_slot_when_boat_is_full(self):
        self.write("autogrind.json", json.dumps({"boatMaxSandboxes": -1}))  # Boat has no slot for any stack
        q = {"id": "q1", "tsMs": int(time.time() * 1000), "stack": "infra", "label": "job", "cwd": self.repo,
             "task": self.p("task.md"), "card": "c1", "workspace": "wT", "attempts": 0}
        self.write("state/queued.jsonl", json.dumps(q) + "\n")
        self.fill_mac()
        got, out = self.drain()
        self.assertEqual(got, "", out)
        self.fill_mac(0)
        got, out = self.drain()
        self.assertIn("--mac-overflow on", got, out)

    # ---- Boat waits for its Claude token (card mac-takes-queued-jobs) ----
    CLAUDE = "anthropic/claude-opus-5-6"

    def token_wait(self):
        """The state of a real wait: the lane runs Claude, the worker recorded a wait, the only login needs a refresh and
        a live sandbox still uses it. Mac state: reachable (cached), all slots free."""
        now = int(time.time() * 1000)
        self.write("autogrind.json", json.dumps({"neonModel": self.CLAUDE, "neonModels": [self.CLAUDE]}))
        self.write("state/boat-claude-lane.json", json.dumps({"refreshWaitAtMs": now}))
        self.write("state/boat-sandboxes.jsonl", "".join(json.dumps(e) + "\n" for e in (
            {"tsMs": now - 1000, "event": "created", "sandbox": "bx_1", "card": "other", "ttl": 14400},
            {"tsMs": now - 900, "event": "claude-token", "sandbox": "bx_1", "ttl": 14400})))
        export = {"version": 1, "credentials": [{"provider": "anthropic", "credential": {
            "type": "oauth", "access": "fake", "email": "a@example.test", "expires": now + 60_000}}]}
        self.write("bin/boat-omp", f"#!/bin/bash\n[[ \"$*\" == *'auth export'* ]] && echo '{json.dumps(export)}'\n")
        os.chmod(self.p("bin", "boat-omp"), 0o755)
        self.env["MC_BOAT_CLAUDE_OMP"] = self.p("bin", "boat-omp")

    def queue(self, *rows):
        base = {"tsMs": int(time.time() * 1000), "stack": "infra", "cwd": self.repo, "task": self.p("task.md"),
                "workspace": "wT", "attempts": 0}
        self.write("state/queued.jsonl", "".join(
            json.dumps({**base, "id": f"q-{r['card']}", "label": r["card"], **r}) + "\n" for r in rows))

    def three_cards(self):
        self.write("items.json", json.dumps({"items": [{"id": c, "s": "planned", "stack": "infra", "t": "x"} for c in ("c0", "c1", "c2")]}))

    def dry_drain(self):
        r = subprocess.run([sys.executable, os.path.join(HERE, "mc-spawn"), "--drain-queue", "--dry-run"], capture_output=True,
                           text=True, env=self.full_env(), timeout=120)
        return r.stdout + r.stderr

    def test_queued_job_takes_a_mac_slot_during_a_token_wait(self):
        self.token_wait()
        self.queue({"card": "c1"})
        self.assertIn("DRY would start queued c1 (stack infra, card c1) on omarchy-mac", self.dry_drain())
        self.fill_mac()
        got, out = self.drain()
        self.assertEqual(got, "", out)
        self.assertIn("c1 waits: Boat Claude refresh-wait: ", out)
        self.assertEqual([r["card"] for r in self.rows("queued.jsonl")], ["c1"])
        self.fill_mac(0)
        got, out = self.drain()
        self.assertIn("--card c1 ", got, out)
        self.assertIn("--mac-overflow on", got, out)
        self.assertEqual(self.rows("queued.jsonl"), [])

    def test_drained_job_really_starts_on_the_mac_during_a_token_wait(self):
        self.token_wait()
        self.queue({"card": "c1"})
        out = self.spawn("--queue-id", "q-c1", "--mac-overflow", "on")
        self.assertEqual(out.get("mode"), "mac", self.err)
        self.assertEqual(self.rows()[-1]["mode"], "mac")

    def test_jobs_that_need_boat_or_the_rig_wait_for_the_token(self):
        self.token_wait()
        for row in ({"boat": "base"}, {"macOverflow": "off"}, {"no_worktree": True}, {"boatOnly": True, "card": None, "id": "q9", "label": "x"}):
            self.queue({"card": "c1", **row})
            out = self.dry_drain()
            self.assertIn("waits: Boat Claude refresh-wait: ", out, row)
            self.assertNotIn("DRY would start", out, row)
        self.queue({"card": "c1"})
        self.write("mac-down", "")
        got, out = self.drain()
        self.assertEqual(got, "", out)
        self.assertIn("c1 waits: Boat Claude refresh-wait: ", out)

    def test_new_job_during_a_token_wait(self):
        self.token_wait()
        self.assertEqual(self.lane(), "mac")
        self.fill_mac()
        self.assertEqual(self.lane(), "queued")

    def test_new_job_passes_only_a_queued_job_that_never_uses_the_mac(self):
        self.token_wait()
        self.three_cards()
        self.queue({"card": "c0"})
        self.assertEqual(self.lane(), "queued", "c0 can take the slot itself: it goes first")
        for row in ({"boat": "base"}, {"no_worktree": True}, {"macOverflow": "off"}):
            self.queue({"card": "c0", **row})
            self.assertEqual(self.lane(), "mac", row)
        self.queue({"card": "c2", "no_worktree": True}, {"card": "c0"})
        self.assertEqual(self.lane(), "queued", "one of the two can use the Mac")

    def test_card_that_is_already_queued_starts_no_second_job(self):
        for wait in (False, True):
            if wait:
                self.token_wait()
            else:
                self.write("autogrind.json", json.dumps({"boatMaxSandboxes": -1}))
            for row in ({}, {"boat": "base"}, {"no_worktree": True}, {"macOverflow": "off"}):
                self.queue({"card": "c1", **row})
                self.assertTrue(self.spawn("--dry-run").get("already"), (wait, row))

    def test_card_that_is_queued_in_another_lane_does_not_start_on_the_mac(self):
        self.token_wait()
        self.three_cards()
        self.queue({"card": "c0", "no_worktree": True}, {"card": "c1", "boat": "off", "rigNeed": "sandbox: gpu"})
        self.assertEqual(self.lane(), "queued")
        self.assertEqual(self.lane(card="c2"), "mac", "another card passes both rows")

    def test_damaged_base_in_a_row_does_not_stop_the_drain(self):
        self.token_wait()
        self.three_cards()
        self.queue({"card": "c0", "base": 7}, {"card": "c1"})
        self.assertIn("DRY would start queued c1", self.dry_drain())

    def test_explicit_mac_request_leaves_the_queue_during_a_token_wait(self):
        self.token_wait()
        self.queue({"card": "c1", "boat": "base", "macOverflow": "on"})
        self.assertIn("DRY would start queued c1 (stack infra, card c1) on omarchy-mac", self.dry_drain())

    def test_drained_job_that_the_mac_refuses_goes_back_to_the_queue(self):
        self.token_wait()
        self.write("mac-down", "")
        self.assertTrue(self.spawn("--queue-id", "q-c1", "--mac-overflow", "on").get("queued"))
        self.assertEqual([(r["card"], r.get("macOverflow")) for r in self.rows("queued.jsonl")], [("c1", None)])
        # unfinished Mac work that only the rig's repo has: a new start is a rig job, a drained row waits on
        self.git("branch", "ws/c1", self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "unfinished").strip())
        self.write("state/spawned.jsonl", json.dumps({"card": "c1", "mode": "mac", "branch": "ws/c1", "stack": "infra", "cwd": self.repo, "tsMs": 1}) + "\n")
        self.fill_mac()
        self.assertTrue(self.spawn("--dry-run", "--queue-id", "q-c1", "--mac-overflow", "on").get("queued"))
        self.assertTrue(self.spawn("--dry-run").get("already"), "the card is still queued: no second job on the rig")
        self.write("state/queued.jsonl", "")
        self.assertEqual(self.lane(), "rig")

    def test_queued_card_with_unfinished_mac_work_keeps_its_place(self):
        """Its branch is only in the rig's repo, so a start on Boat would lose the work (review rounds 2, 4 and 5)."""
        self.write("autogrind.json", json.dumps({"neonModel": self.CLAUDE, "neonModels": [self.CLAUDE]}))
        self.git("branch", "ws/c1", self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "unfinished").strip())
        row = {"card": "c1", "mode": "mac", "branch": "ws/c1", "stack": "infra", "cwd": self.repo, "tsMs": 1, "tab": "wT:t1", "pane": "wT:p1"}
        self.write("state/spawned.jsonl", json.dumps(row) + "\n")
        self.write("panes.json", json.dumps([{"pane_id": "wT:p1", "tab_id": "wT:t1", "workspace_id": "wT", "cwd": self.repo,
                                              "foreground_cwd": self.repo, "agent_status": "idle"}]))
        os.makedirs(self.p("receipts"), exist_ok=True)
        self.write("caps.json", json.dumps({"infra": 3}))
        for ci_wait in (False, True):  # a CI wait: the card could take over its own idle slot
            if ci_wait:
                self.write("receipts/c1.json", json.dumps({"result": "blocked", "summary": "waiting on CI", "tsMs": int(time.time() * 1000)}))
            for caps in (self.p("no-caps.json"), self.p("caps.json")):
                self.env["MC_SPAWN_CAPS"] = caps
                for model in (self.CLAUDE, "anthropic/claude-fable-5-2"):  # Boat lane, rig lane
                    self.queue({"card": "c1", "model": model})
                    out = self.spawn("--dry-run", "--model", model)
                    self.assertTrue(out.get("already"), (ci_wait, caps, model, out))
                    self.assertIn("already in the queue", self.err)
                    self.write("state/queued.jsonl", "")
                    self.assertEqual(self.lane("--model", model, "--mac-overflow", "off"), "rig", (ci_wait, caps, model))

    def test_drain_reads_the_base_of_the_row(self):
        self.token_wait()
        self.git("branch", "ws/c1", self.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "unfinished").strip())
        self.git("update-ref", "refs/remotes/origin/release", "HEAD")
        self.write("state/spawned.jsonl", json.dumps({"card": "c1", "mode": "mac", "branch": "ws/c1", "stack": "infra", "cwd": self.repo,
                                                      "tsMs": 1, "mac_worker": ["x", "--branch", "ws/c1", "--base", "release"]}) + "\n")
        self.queue({"card": "c1", "base": "origin/release"})
        self.assertIn("DRY would start queued c1", self.dry_drain())
        self.queue({"card": "c1", "base": "origin/main"})  # other work: a new branch, also on the Mac
        self.assertIn("DRY would start queued c1", self.dry_drain())

    def test_rig_threshold_starts_no_job_that_waits_for_the_token(self):
        self.token_wait()
        self.write("autogrind.json", json.dumps({"neonModel": self.CLAUDE, "neonModels": [self.CLAUDE], "rigOverflowThreshold": 1,
                                                 "macOverflowMax": 0}))
        now = int(time.time() * 1000)
        self.write("state/reserved.json", json.dumps([{"stack": "infra", "pid": os.getpid(), "tsMs": now, "label": "r", "card": "r", "laneModel": None}]))
        self.queue({"card": "c1", "model": "anthropic/claude-fable-5-2"})
        out = self.dry_drain()
        self.assertIn("c1 waits: Boat Claude refresh-wait: ", out)
        self.assertNotIn("DRY would start", out)
        self.write("autogrind.json", json.dumps({"neonModel": self.CLAUDE, "neonModels": [self.CLAUDE]}))
        self.queue({"card": "c1", "model": "anthropic/claude-fable-5-2", "boat": "base"})  # names Boat: not even with free Mac slots
        self.assertNotIn("DRY would start", self.dry_drain())
        self.three_cards()
        self.assertEqual(self.lane("--model", "anthropic/claude-fable-5-2", card="c2"), "mac", "that row waits for Boat, not for the Mac")

    def test_new_job_of_a_full_rig_lane_waits_behind_a_row_that_the_drain_offers_to_the_mac(self):
        self.three_cards()
        self.write("caps.json", json.dumps({"infra": 1}))
        self.env["MC_SPAWN_CAPS"] = self.p("caps.json")
        self.write("state/reserved.json", json.dumps([{"stack": "infra", "pid": os.getpid(), "tsMs": int(time.time() * 1000),
                                                       "label": "r", "card": "r", "laneModel": None}]))
        other = self.p("other")  # a repo that Boat does not run
        subprocess.run(["git", "init", "-q", "-b", "main", other], check=True, env=self.full_env())
        self.queue({"card": "c0", "cwd": other})
        self.assertIn("DRY would start queued c0 (stack infra, card c0) on omarchy-mac", self.dry_drain())
        new = ("--model", "anthropic/claude-fable-5-2")  # no Boat lane model: it counts in the rig lane
        self.assertEqual(self.lane(*new), "queued")
        self.queue({"card": "c0", "cwd": other, "macOverflow": "off"})
        self.assertEqual(self.lane(*new), "mac")

    def test_drain_keeps_the_queue_order_for_mac_slots(self):
        self.token_wait()
        self.three_cards()
        self.queue({"card": "c0"}, {"card": "c1"})
        self.fill_mac(mc_mac.DEFAULT_MAC_MAX_JOBS - 1)
        out = self.dry_drain()
        self.assertIn("DRY would start queued c0", out)
        self.assertIn("c1 waits: Boat Claude refresh-wait: ", out)


class Rules(unittest.TestCase):
    def setUp(self):
        patch = mock.patch.object(mc_mac, "SYSTEMD_RUN", "/bin/false")  # never a real sweep
        patch.start()
        self.addCleanup(patch.stop)

    def test_free_space(self):
        gb = 1024 * 1024
        self.assertIsNone(mc_mac._space_problem(f"mac-ready\ntmp-kb={6 * gb}\nmem-kb={8 * gb}\n"))
        self.assertIn("/tmp", mc_mac._space_problem(f"tmp-kb={6 * gb - 1}\nmem-kb={8 * gb}\n"))
        self.assertIn("memory", mc_mac._space_problem(f"tmp-kb={6 * gb}\nmem-kb={8 * gb - 1}\n"))
        self.assertIn("unknown", mc_mac._space_problem("mac-ready\n"))
        # every job that is still growing keeps its share, in the memory and in /tmp
        tmp, mem = (6 + 3 * mc_mac.GROW_TMP_GB) * gb, (8 + 3 * mc_mac.GROW_MEM_GB) * gb
        self.assertIsNone(mc_mac._space_problem(f"tmp-kb={tmp}\nmem-kb={mem}\n", 3))
        self.assertIn("memory", mc_mac._space_problem(f"tmp-kb={tmp}\nmem-kb={mem - 1}\n", 3))
        self.assertIn("/tmp", mc_mac._space_problem(f"tmp-kb={tmp - 1}\nmem-kb={mem}\n", 3))

    def test_free_files(self):
        """card mac-worker-tmp-inodes: the tmpfs /tmp of the Mac was out of files with 18 GB free."""
        room = f"tmp-kb={10**9}\nmem-kb={10**9}\n"
        need = mc_mac.MIN_TMP_FILES
        self.assertIsNone(mc_mac._space_problem(room))  # no line: /tmp has no file limit
        self.assertIsNone(mc_mac._space_problem(room + f"tmp-files={need}\n"))
        why = mc_mac._space_problem(room + "tmp-files=154387\n")
        self.assertEqual(why, f"/tmp has room for 154,387 more files (minimum {need:,})")
        need3 = need + 3 * mc_mac.GROW_TMP_FILES
        self.assertIsNone(mc_mac._space_problem(room + f"tmp-files={need3}\n", 3))
        self.assertIn("3 new jobs still grow", mc_mac._space_problem(room + f"tmp-files={need3 - 1}\n", 3))
        # how many may start now: each start keeps room for the files of one more job
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "h")
            mc_mac._write_health_cache(path, {"checkedMs": 1000, "space": room + f"tmp-files={need + 2 * mc_mac.GROW_TMP_FILES}\n"})
            self.assertEqual(mc_mac.mac_room(0, path, now_ms=2000), 3)
            self.assertEqual(mc_mac.mac_room(2, path, now_ms=2000), 1)
            self.assertEqual(mc_mac.mac_room(3, path, now_ms=2000), 0)

    def test_probe_reads_files(self):
        """The probe prints tmp-files only for a /tmp with a file limit (df -Pi shows 0 inodes on btrfs).
        Its awk reads a fixed meminfo: the free memory of the test host must not decide the result."""
        awk, seen = shutil.which("awk"), []
        with mock.patch.object(mc_mac, "_broker_problem", lambda: None), \
                mock.patch.object(mc_mac.subprocess, "run", lambda cmd, **k: seen.append(cmd) or subprocess.CompletedProcess(cmd, 1, "", "x")):
            mc_mac._ssh_probe_mac("mac")
        script = seen[0][-1]
        for inodes, want in (("1048576 894189 154387", "tmp-files=154387"), ("0 0 0", None)):
            with tempfile.TemporaryDirectory() as td:
                for name, body in (("df", 'echo "Filesystem Inodes IUsed IFree Use% Mounted"\n'
                                          f'if [ "$1" = -Pi ]; then echo "tmpfs {inodes} 86% /tmp"; else echo "tmpfs 1 1 19000000 1% /tmp"; fi'),
                                   ("awk", f'exec {awk} "${{@/\\/proc\\/meminfo/$HOME/meminfo}}"'),
                                   ("omp", "true"), ("uname", "echo Linux")):
                    with open(os.path.join(td, name), "w") as f:
                        f.write(f"#!/bin/bash\n{body}\n")
                    os.chmod(os.path.join(td, name), 0o755)
                with open(os.path.join(td, "meminfo"), "w") as f:
                    f.write("MemTotal: 64000000 kB\nMemAvailable: 48000000 kB\n")
                out = subprocess.run(["bash", "-c", script], capture_output=True, text=True,
                                     env={**os.environ, "HOME": td, "PATH": f"{td}:{os.environ['PATH']}"}).stdout
                self.assertIn("mac-ready\ntmp-kb=19000000\nmem-kb=48000000\n", out)
                lines = [ln for ln in out.splitlines() if ln.startswith("tmp-files=")]
                self.assertEqual(lines, [want] if want else [])
                self.assertEqual(mc_mac._space_problem(out) is not None, want is not None)

    def test_growing_jobs(self):
        now, old = 10**12, 10**12 - mc_mac.GROW_MS
        with tempfile.TemporaryDirectory() as td, \
                mock.patch.object(mc_mac, "_is_worker", lambda pid: pid < 100):  # 100 and up: no worker any more
            led = os.path.join(td, "l")

            def count(active, *rows):
                with open(led, "wb") as f:  # a cut emoji and rows with wrong values stop nothing
                    f.write(b'{"label": "\xf0\x9f\n[1]\n{"event": "started", "pid": 9, "tsMs": "x"}\n{"event": "started"}\n'
                            b'{"event": "started", "pid": 9, "tsMs": Infinity}\n')
                    f.write("".join(json.dumps({"event": e, "pid": p, "tsMs": t}) + "\n" for e, p, t in rows).encode())
                return mc_mac.growing_jobs(active, now, led)
            self.assertEqual(count(2), 2)  # only slots, no "started" row yet
            self.assertEqual(count(2, ("started", 1, old), ("started", 2, old + 1)), 1)
            self.assertEqual(count(1, ("started", 1, old), ("stopped", 1, now)), 1)
            self.assertEqual(count(1, ("started", 100, old)), 1)  # a killed worker frees no share
            self.assertEqual(count(0, ("started", 1, old)), 0)
            self.assertEqual(count(1, ("started", 1, old), ("model-switch", 1, now)), 1)  # a new clone grows again
            # an old worker that still pushes after its receipt (not in the count) does not hide the new job
            self.assertEqual(count(1, ("started", 1, old), ("started", 2, now)), 1)
            self.assertEqual(mc_mac.growing_jobs(3, now, os.path.join(td, "none")), 3)
        self.assertFalse(mc_mac._is_worker(os.getpid()))
        p = subprocess.Popen(["bash", "-c", "echo; read x; :", "mc-mac-worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.addCleanup(p.communicate)
        p.stdout.readline()  # right after its start a process has an empty command line for a moment
        self.assertTrue(mc_mac._is_worker(p.pid))

    def test_old_cache_without_space_is_measured_again(self):
        with tempfile.TemporaryDirectory() as td, \
                mock.patch.object(mc_mac, "_ssh_probe_mac", lambda *_: (True, "ok", "tmp-kb=1\nmem-kb=1\n")):
            path = os.path.join(td, "h")
            mc_mac._write_health_cache(path, {"host": "m", "ok": True, "why": "ok", "checkedMs": 1000})
            kw = {"state_path": path, "off_flag": os.path.join(td, "off"), "env": {}}
            self.assertFalse(mc_mac.check_mac_reachable("m", now_ms=1001, **kw)[0])
            mc_mac._write_health_cache(path, {"host": "m", "ok": True, "why": "ok", "checkedMs": 1000, "space": 5})
            self.assertFalse(mc_mac.check_mac_reachable("m", now_ms=1001, **kw)[0])  # a wrong value is no reading

    def test_sweep_starts_only_when_the_mac_has_no_room(self):
        gb, now = 1024 * 1024, 10**12
        full, low_mem, room = (f"mac-ready\ntmp-kb={t * gb}\nmem-kb={m * gb}\n" for t, m in ((5, 40), (20, 7), (7, 9)))
        every = mc_mac.SWEEP_EVERY_MS
        with tempfile.TemporaryDirectory() as td, mock.patch.object(mc_mac, "_broker_problem", lambda: None), \
                mock.patch.object(mc_mac, "SYSTEMD_RUN", os.path.join(td, "sd")):
            ssh, starts, rc, err = [""], [], [0], [None]

            def run(cmd, **_kw):
                if cmd[0] == "ssh":
                    return subprocess.CompletedProcess(cmd, 0 if ssh[0] else 255, ssh[0], "no route")
                starts.append(cmd)
                if err[0]:
                    raise err[0]
                return subprocess.CompletedProcess(cmd, rc[0], "", "Unit mc-mac-sweep.service\nalready exists")

            def ask(state, out, at, **kw):
                ssh[0] = out
                starts.clear()
                os.makedirs(os.path.join(td, state), exist_ok=True)
                ok, why = mc_mac.check_mac_reachable("m", now_ms=at, state_path=os.path.join(td, state, "h"),
                                                     off_flag=os.path.join(td, "off"), env={}, **kw)
                return ok, len(starts), why

            with mock.patch.object(mc_mac.subprocess, "run", run):
                ok, n, why = ask("a", full, now)
                self.assertEqual((ok, n), (False, 1))
                self.assertIn("free space in /tmp is 5.0 GB", why)
                self.assertIn("a sweep of killed jobs started", why)
                self.assertNotIn("sweep", ask("a", full, now + 1)[2], "the saved answer has only the reason")
                self.assertEqual(ask("a", full, now + every - 1)[:2], (False, 0))
                self.assertEqual(ask("a", full, now + 2 * every)[:2], (False, 1))
                self.assertEqual(mc_mac.start_sweep("m", os.path.join(td, "a"), now + 2 * every - 3000), "", "a slower caller took its time before")
                self.assertEqual(ask("a", room, now + 3 * every)[:2], (True, 0), "jobs start again")
                self.assertEqual(ask("b", low_mem, now)[:2], (False, 1), "/tmp is memory there")
                ok, n, why = ask("c", room, now, growing=1)  # a dead slot can hold the reserve without an end
                self.assertEqual((ok, n), (False, 1), "only the reserve is missing")
                self.assertIn("a sweep of killed jobs started", why)
                self.assertTrue(ask("c", "", now + 1)[0], "the saved answer is still yes for no growing job")
                self.assertEqual(ask("d", "", now)[:2], (False, 0), "no answer")
                self.assertEqual(ask("e", full, now, dry_run=True)[:2], (False, 0))
                rc[0] = 1
                ok, n, why = ask("f", full, now)
                self.assertEqual((ok, n), (False, 1))
                self.assertIn("did not start (Unit mc-mac-sweep.service already exists)", why)
                with open(os.path.join(td, "f", "mac-sweep.json"), encoding="utf-8") as f:
                    self.assertIn("did not start", json.load(f)["note"])
                self.assertEqual(ask("f", full, now + mc_mac.HEALTH_FAIL_TTL_MS)[1], 0)
                err[0] = subprocess.TimeoutExpired("systemd-run", 15)
                self.assertEqual(ask("g", full, now)[:2], (False, 1))
                with mock.patch.object(mc_mac, "_write_health_cache", lambda *_: None):  # as in a sandbox
                    ok, n, why = ask("h", full, now)
                self.assertEqual((ok, n), (False, 0))
                self.assertIn("cannot be written", why)
                open(os.path.join(td, "off"), "w").close()
                self.assertEqual(ask("i", full, now)[:2], (False, 0), "kill switch")

    def test_room_needs_a_fresh_reading(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "h")
            self.assertEqual(mc_mac.mac_room(0, path, 1000), 1)  # no file: the reading could not be saved
            mc_mac._write_health_cache(path, {"checkedMs": 1000, "space": f"tmp-kb={10**9}\nmem-kb={10**9}\n"})
            self.assertEqual(mc_mac.mac_room(0, path, 1000), 64)
            self.assertEqual(mc_mac.mac_room(0, path, 1000 + mc_mac.HEALTH_OK_TTL_MS), 1)

    def test_one_measurement_does_not_pass_a_burst(self):
        gb = 1024 * 1024
        space = f"tmp-kb={30 * gb}\nmem-kb={29 * gb}\n"  # memory for this job and 3 growing ones
        calls = []

        def probe(host, timeout):
            calls.append(host)
            return True, "ok", space
        with tempfile.TemporaryDirectory() as td, mock.patch.object(mc_mac, "_ssh_probe_mac", probe):
            kw = {"state_path": os.path.join(td, "h"), "off_flag": os.path.join(td, "off"), "env": {}}
            got = [mc_mac.check_mac_reachable("m", now_ms=1000 + n, growing=n, **kw)[0] for n in range(6)]
            self.assertEqual(got, [True] * 4 + [False] * 2)
            self.assertEqual(len(calls), 1)  # the cached measurement served the others
            self.assertEqual([mc_mac.mac_room(n, kw["state_path"], 1500) for n in (0, 3, 4, 9)], [4, 1, 0, 0])
            # a refusal for growing jobs is not saved as "the Mac is down"
            self.assertTrue(mc_mac.check_mac_reachable("m", now_ms=2000, growing=0, **kw)[0])

    def test_free_memory_and_not_a_number_limits_the_jobs(self):
        """Card mac-ram-gate: 12 jobs run, the 13th starts when the Mac has room; else the reason names the free GB."""
        gb, now = 1024 * 1024, 10**12
        with tempfile.TemporaryDirectory() as td, mock.patch.object(mc_mac, "_is_worker", lambda pid: True):
            led = os.path.join(td, "l")

            def decide(tmp, mem, young=0, active=12):
                with open(led, "w", encoding="utf-8") as f:
                    for pid in range(1, active + 1):
                        f.write(json.dumps({"event": "started", "pid": pid, "tsMs": now - (0 if pid <= young else mc_mac.GROW_MS)}) + "\n")
                real = mc_mac.growing_jobs
                with mock.patch.object(mc_mac, "growing_jobs", lambda n: real(n, now, led)), \
                        mock.patch.object(mc_mac, "mac_ineligible_reason", return_value=None):
                    return mc_mac.decide_mac_overflow(
                        trigger="t", active_mac=active, host="m", conf={"macOverflowMax": 64}, env={}, now_ms=now,
                        off_flag=os.path.join(td, "off"), health_path=os.path.join(td, "h"),
                        probe=lambda *_: (True, "ok", f"tmp-kb={tmp * gb}\nmem-kb={mem * gb}\n"))
            self.assertTrue(decide(6, 8)[0])
            for tmp, mem, young, want in ((5, 60, 0, "/tmp is 5.0 GB"), (30, 7, 0, "memory is 7.0 GB"),
                                          (10, 60, 1, "/tmp is 10.0 GB"), (30, 14, 1, "memory is 14.0 GB")):
                ok, why = decide(tmp, mem, young)
                self.assertFalse(ok, (tmp, mem, young))
                self.assertIn(want, why)
            self.assertTrue(decide(11, 15, 1)[0])  # room for the growing job and for the new one
            self.assertEqual(decide(30, 60, active=64), (False, "mac overflow full (64/64)"))

    def test_broker_must_answer(self):
        with tempfile.NamedTemporaryFile() as f, mock.patch.object(mc_mac, "BROKER_TOKEN_FILE", f.name), \
                mock.patch.object(mc_mac, "BROKER_HEALTH_URL", "http://127.0.0.1:9/"):
            self.assertIn("does not answer", mc_mac._broker_problem())
            self.assertFalse(mc_mac._ssh_probe_mac("nowhere.invalid")[0])

    def test_only_the_last_run_counts(self):
        mac, rig = {"card": "c", "mode": "mac", "branch": "b"}, {"card": "c", "branch": "r"}
        self.assertEqual(mc_mac.earlier_branch([rig, mac, {"card": "d"}], "c", os.devnull), "b")
        self.assertIsNone(mc_mac.earlier_branch([mac, rig], "c", os.devnull))
        self.assertIsNone(mc_mac.earlier_branch([mac], None))


def load_autogrind():
    loader = importlib.machinery.SourceFileLoader("mc_autogrind_mf", os.path.join(HERE, "mc-autogrind"))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


class LaneWatch(unittest.TestCase):
    """Card mac-tmp-inode-block: no job started on the Mac for a day, and only a log said why."""
    H = 3600_000
    T0 = 10**12

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.td = tmp.name
        self.answer, self.posts, self.logs, self.sent, self.probes = None, [], [], True, 0
        for name, val in (("MAC_HEALTH_STATE", self.p("mac-health.json")), ("MAC_LEDGER", self.p("mac-jobs.jsonl")),
                          ("MAC_OFF_FLAG", self.p("mac-overflow.off")), ("SYSTEMD_RUN", "/bin/false"), ("_ssh_probe_mac", self.probe)):
            patch = mock.patch.object(mc_mac, name, val)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.dict(os.environ, MC_MAC_HOST="mac1")
        patch.start()
        self.addCleanup(patch.stop)
        for name in ("MC_MAC_OVERFLOW", "MC_MAC_MAX_JOBS"):
            os.environ.pop(name, None)

    def p(self, name):
        return os.path.join(self.td, name)

    def probe(self, *_):
        self.probes += 1
        if self.answer is None:
            return False, "ssh mac1 timed out after 5s"
        space = f"tmp-kb={10**9}\nmem-kb={10**9}\ntmp-files={self.answer}\n"
        why = mc_mac._space_problem(space)
        return not why, why or "ready", space

    def job_asks(self, hours):
        mc_mac.check_mac_reachable(now_ms=self.T0 + int(hours * self.H))

    def at(self, hours, conf=None):
        """One run of mc-autogrind -> what it posted."""
        n = len(self.posts)
        mc_mac_watch.step(lambda text: bool(self.posts.append(text)) or self.sent, self.logs.append, self.T0 + round(hours * self.H), conf)
        return self.posts[n:]

    def during(self, start, end):
        """A run each 10 minutes -> [(hour, post)]."""
        return [(round(n / 6, 1), post) for n in range(round(start * 6), round(end * 6) + 1) for post in self.at(n / 6)]

    def test_one_alert_and_one_recovery(self):
        for answer, want in ((199_662, "room for 199,662 more files (minimum 200,000)"), (None, "timed out")):
            with self.subTest(want):
                self.T0 += 100 * self.H
                self.answer = answer
                self.job_asks(0)
                (hour, post), = self.during(0.1, 30)
                self.assertEqual(hour, 4)
                self.assertIn("No job could start on mac1 since ", post)
                self.assertIn("(4 h)", post)
                self.assertIn(want, post)
                self.assertNotIn("sweep of killed jobs", post)
                self.assertEqual("journalctl" in post, answer is not None, "the sweep has no part in a Mac that does not answer")
                self.assertEqual(self.at(35), [], "once per incident, also when the rig was off meanwhile")
                self.answer = 629_501
                post, = self.at(36)
                self.assertIn("✅ Jobs can start on mac1 again", post)
                self.assertIn(want, post)
                self.assertEqual(self.during(36.1, 45), [])

    def test_a_lane_that_works_asks_nobody(self):
        self.assertEqual(self.at(0), [])
        self.answer = 629_501
        self.job_asks(1)
        self.at(9)
        self.assertEqual(self.probes, 1)

    def test_short_trouble_and_a_busy_mac_are_no_incident(self):
        self.job_asks(0)
        self.assertEqual(self.during(0.1, 3), [])
        self.answer = 629_501
        self.at(3.1)
        self.answer = None
        self.job_asks(3.2)
        self.assertEqual(self.during(3.3, 7), [], "the count began again")
        # jobs start one after the other, and each look of the watch finds the Mac full
        with open(self.p("mac-jobs.jsonl"), "w", encoding="utf-8") as f:
            f.write('{"event": "started", "tsMs": "x"}\n' + json.dumps({"event": "started", "tsMs": self.T0 + 7 * self.H}) + "\n")
        (hour, _), = self.during(7.1, 20)
        self.assertAlmostEqual(hour, 11.2, delta=0.2)

    def test_time_without_a_look_does_not_count(self):
        """The kill switch, a pause of the models, a rig that was off: one failed answer after it is no outage of a day."""
        self.job_asks(0)
        self.assertEqual(self.during(0.1, 1) + self.at(24) + self.at(24.1), [])
        (hour, _), = self.during(24.2, 30)
        self.assertEqual(hour, 28)
        self.T0 += 100 * self.H
        os.remove(self.p("mac-lane.json"))
        self.job_asks(0)  # an old "no" that no run of the watch saw
        self.assertEqual(self.at(24) + self.at(24.1), [])

    def test_lost_post_is_sent_again(self):
        self.job_asks(0)
        self.assertEqual(self.during(0.1, 3.9), [])
        self.sent = False
        self.assertEqual(len(self.during(4, 5)), 7, "the bot is down for an hour")
        self.sent = True
        self.assertEqual(len(self.during(5.1, 8)), 1)
        self.answer, self.sent = 629_501, False
        self.assertEqual(len(self.at(8.1)), 1)
        self.sent = True
        self.assertEqual(len(self.at(8.2)), 1)
        self.assertEqual(self.at(8.3), [])

    def test_no_post_without_a_saved_state(self):
        self.job_asks(0)
        self.during(0.1, 3.9)
        with mock.patch.object(mc_mac, "_write_health_cache", lambda *_: None):
            self.assertEqual(self.at(4) + self.at(4.1), [])
        self.assertIn("cannot be written", self.logs[-1])

    def test_switched_off_is_no_incident(self):
        self.job_asks(0)
        self.at(0.1)
        n = self.probes
        self.assertEqual(self.at(0.2, {"macOverflowMax": 0}), [])
        open(self.p("mac-overflow.off"), "w").close()
        self.assertEqual(self.during(0.3, 9), [])
        self.assertEqual(self.probes, n)

    def test_autogrind_calls_it_only_for_the_live_state(self):
        """Also while autogrind is off; never from a test or a copy with its own state folder."""
        ag = load_autogrind()
        args = types.SimpleNamespace(dry_run=False)
        for live in (True, False):
            with mock.patch.object(ag, "STATE", self.td), mock.patch.object(ag, "CONFIG", self.p("no-settings")), mock.patch.object(ag, "OFF_FLAG", self.p("mac-health.json")), \
                    mock.patch.object(ag, "RUN_LOCK", self.p("lock")), mock.patch.object(ag, "STATUS", self.p("status")), \
                    mock.patch.object(ag, "ledger", return_value=[]), mock.patch.object(ag, "write_gates"), mock.patch.object(ag, "write_status"), \
                    mock.patch.object(ag, "kick_host_steps"), mock.patch.object(ag, "kick_ci_fallback"), \
                    mock.patch.object(ag.mc_host_steps, "Host", lambda live=live: types.SimpleNamespace(state=self.td if live else "/elsewhere")), \
                    mock.patch.object(ag.SP, "post", return_value=(True, "")) as post, \
                    mock.patch.object(ag.SP, "_now_ms", return_value=self.T0 + 5 * self.H), contextlib.redirect_stdout(io.StringIO()):
                self.job_asks(0)
                mc_mac._write_health_cache(self.p("mac-lane.json"), {"sinceMs": self.T0, "lookMs": self.T0 + 5 * self.H, "why": "x"})
                self.assertEqual(ag.run(args), 0)
                self.assertEqual([c.args[0] for c in post.call_args_list], ["omp-alerts"] * live)


if __name__ == "__main__":
    unittest.main()
