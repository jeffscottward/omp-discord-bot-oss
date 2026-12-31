#!/usr/bin/env python3
"""Tests: a Discord bot run is the live job of the card it works on (card autogrind-dup-of-bot-run).

2026-12-31, card gr-chat-answer-gaps: the owner's answer started a bot run at 09:36, and the run set the card's job to the
old pane wC:p6C. mc-autoclear R8 saw that pane stopped at 09:38 and took the job off. The card went back to planned, and
mc-autogrind started a second job at 09:55 while the bot run still edited.

Run: python3 scripts/test_mc_bot_runs.py"""
import atexit, contextlib, datetime, io, json, os, shutil, subprocess, sys, tempfile, unittest
from types import SimpleNamespace
from unittest import mock
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
KIT = os.path.normpath(os.path.join(HERE, "..", "kit", "bin"))
TMP = tempfile.mkdtemp(prefix="mc-bot-runs-test-")
atexit.register(shutil.rmtree, TMP, True)
sys.path[:0] = [HERE, KIT]
import mc_botruns  # noqa: E402

NOW = 1_800_000_000_000
MIN = 60_000
RUN = "abc123def456"
CARD, PANE = "gr-chat-answer-gaps", "wC:p6C"
OLD = {"card": CARD, "pane": PANE, "tab": "wC:t6C", "stack": "example-org", "tsMs": NOW - 600 * MIN}


def job(**k):
    """One record of the bot's queue.json."""
    return {"id": 7, "channelId": "123", "messageId": "456", "authorId": "1", "text": "x", "enqueuedAt": NOW - 20 * MIN,
            "running": True, "startedAt": NOW - 19 * MIN, "runId": RUN, "cards": [CARD], **k}


def load(name, path):
    loader = SourceFileLoader(name, path)
    m = module_from_spec(spec_from_loader(name, loader))
    loader.exec_module(m)
    return m


class Runs(unittest.TestCase):
    """kit/bin/mc_botruns.py: which runs are active and which card a run works on."""

    def active(self, *jobs):
        p = os.path.join(TMP, "q.json")
        with open(p, "w") as f:
            json.dump({"nextId": 9, "jobs": list(jobs)}, f)
        return mc_botruns.active(NOW, p)

    def works(self, j, card=None, spawned=(), **k):
        return mc_botruns.run_of(CARD, {"id": CARD, "s": "planned", **(card or {})}, self.active(j), spawned, **k) is not None

    def test_active(self):
        for name, j, want in (
                ("running", job(), True),
                ("waits for its first start", job(running=None, startedAt=None), False),
                ("cut off by a bot restart, waits to run again", job(running=None, startedAt=None, restarts=1), True),
                ("the retry of a failed run waits in the bot's queue", job(running=None, startedAt=None, retry=True), True),
                ("no start time in the file: the queue time", job(startedAt=None), True),
                ("the bot is down since hours", job(startedAt=NOW - mc_botruns.MAX_RUN_MS - 1), False),
                ("a record of an older bot", {k: v for k, v in job().items() if k not in ("runId", "cards", "startedAt")}, True),
                ("bad types", job(cards="x", runId=None, runIds=3, startedAt="y"), True),
                ("bad numbers", job(startedAt=float("inf"), enqueuedAt="9" * 5000), False)):
            with self.subTest(name):
                self.assertEqual(bool(self.active(j)), want)
        for text in (None, "", "{", "[]", '{"jobs": 3}', '{"jobs": [3, null], "retries": [3, {}]}', '{"retries": 3}', "[" * 200_000):
            p = os.path.join(TMP, "bad.json")
            if os.path.exists(p):
                os.remove(p)
            if text is not None:
                with open(p, "w") as f:
                    f.write(text)
            self.assertEqual(mc_botruns.active(NOW, p), [], str(text)[:40])

    def test_run_of(self):
        by = [{"by": f"run:{RUN}", "cts": 1}, {"by": "autoclear", "cts": 2}]
        none = job(cards=[])
        inpane = job(cards=[], pane=PANE)
        for name, j, k, want in (
                ("its message answers the card", job(), {}, True),
                ("another card", job(cards=["x"]), {}, False),
                ("no link at all", none, {}, False),
                ("in the channel of the card's job", inpane, {"card": {"job": PANE}}, True),
                ("one of several jobs", inpane, {"card": {"job": f"a.service, {PANE}"}}, True),
                ("in the channel of the pane mc-spawn started for it", inpane, {"spawned": [OLD]}, True),
                ("in the channel of another card's pane", inpane, {"spawned": [{**OLD, "card": "x"}]}, False),
                ("mc-spawn started a job after the run began", job(), {"spawned": [{**OLD, "tsMs": NOW - MIN}]}, False),
                ("that start failed", job(), {"spawned": [{**OLD, "tsMs": NOW - MIN, "startFailed": True}]}, True),
                ("the run repeats a message that gave the card away", job(since=NOW - 60 * MIN),
                 {"spawned": [{**OLD, "tsMs": NOW - 30 * MIN}]}, False),
                ("the card has a receipt since", job(), {"card": {"receipt": str(NOW - MIN)}}, False),
                ("an older receipt", job(), {"card": {"receipt": NOW - 60 * MIN}}, True),
                ("another card started meanwhile", job(), {"spawned": [{**OLD, "card": "x", "tsMs": NOW - MIN}]}, True),
                ("the run itself asks", job(), {"own": RUN}, False),
                ("an earlier run of the same message asks", job(runIds=["aaa", RUN]), {"own": "aaa"}, False),
                ("another run asks", job(), {"own": "fff"}, True),
                ("it set the card running", none, {"card": {"s": "running", "hist": by}, "writer": True}, True),
                ("only for the trackers", none, {"card": {"s": "running", "hist": by}}, False),
                ("a card it only edited", none, {"card": {"s": "partial", "hist": by}, "writer": True}, False),
                ("changed by someone else since", none,
                 {"card": {"s": "running", "hist": [*by, {"by": "pane:wB:p1"}]}, "writer": True}, False)):
            with self.subTest(name):
                self.assertEqual(self.works(j, **k), want)


class Spawn(unittest.TestCase):
    """mc-spawn, its queue and mc-autogrind on a temp state."""

    def setUp(self):
        self.d = tempfile.mkdtemp(dir=TMP)
        self.state = os.path.join(self.d, "state")
        os.makedirs(self.state)
        os.makedirs(os.path.join(self.d, "tasks"))
        self.card = {"id": CARD, "s": "planned", "stack": "example-org", "t": "Close the answer gaps in the chat",
                     "n": "Fix the parser and add a test for each gap.", "risk": "code"}
        self.task = os.path.join(self.d, "task.md")
        self.write(self.task, "# t\nFlow: short\n\n## Acceptance check\n- the parser test passes\n")
        for name, obj in (("items.json", {"items": [self.card]}), ("caps.json", {"example-org": 2}), ("autogrind.json", {}),
                          ("running.json", {})):
            self.write(os.path.join(self.d, name), json.dumps(obj))
        self.write(os.path.join(self.state, "spawned.jsonl"), json.dumps(OLD) + "\n")
        self.runs(job(pane=PANE))
        at = lambda n: os.path.join(self.d, n)  # noqa: E731
        env = {"MC_SPAWN_STATE": self.state, "MC_SPAWN_ITEMS": at("items.json"), "MC_COORD": at("coord.json"),
               "MC_SPAWN_RUNNING": at("running.json"), "MC_SPAWN_RECEIPTS": at("receipts"), "MC_SPAWN_CAPS": at("caps.json"),
               "MC_AUTOGRIND_CONFIG": at("autogrind.json"), "OMP_BOT_STACKS": at("no.json"), "OMP_BOT_CONFIG": at("no.json"),
               "MC_SPAWN_HERDR": "/bin/false", "MC_BOT_QUEUE": at("queue.json"), "MC_RIG_OVERFLOW_CAP": ""}
        p = mock.patch.dict(os.environ, env)
        p.start()
        self.addCleanup(p.stop)
        for k in ("OMP_GATE_RUN", "HERDR_PANE_ID"):
            os.environ.pop(k, None)
        self.m = load("mc_spawn_bot_runs_test", os.path.join(HERE, "mc-spawn"))
        disk = mock.Mock(check_disk_headroom=lambda: {}, spawn_gate=lambda *a, **k: (False, "", None))
        self.patch(_now_ms=lambda: NOW, panes=lambda: [], tab_cap=lambda ws, ps: None, maint_pause=lambda: None,
                   dev_freeze=lambda: None, disk_mod=lambda: disk, pick_workspace=lambda ps, me: "wC",
                   _live_worker_panes=lambda: set())

    def patch(self, **k):
        for name, value in k.items():
            q = mock.patch.object(self.m, name, value)
            q.start()
            self.addCleanup(q.stop)

    @staticmethod
    def write(path, text):
        with open(path, "w") as f:
            f.write(text)

    def runs(self, *jobs):
        self.write(os.path.join(self.d, "queue.json"), json.dumps({"nextId": 9, "jobs": list(jobs)}))

    def guard(self, **env):
        with mock.patch.dict(os.environ, env):
            return self.m.coord_guard(SimpleNamespace(card=CARD, dry_run=True, queue_id=None, queue=None, label="x"), [], "# t\n")

    def test_a_job_that_left_boat_may_start_again(self):
        """Its worker takes a refusal as "another job of the card is live" and ends, so the job would be lost."""
        import mc_boat
        with mock.patch.object(mc_boat, "all_moved_panes", lambda: {(CARD, PANE)}):
            self.assertIsNone(self.guard(HERDR_PANE_ID=PANE))
            for other in ("wC:p1", ""):  # an old move lets nobody else in
                self.assertEqual(self.guard(HERDR_PANE_ID=other)[0], self.m.EXIT_DUPLICATE)
        self.assertEqual(self.guard(HERDR_PANE_ID=PANE)[0], self.m.EXIT_DUPLICATE)

    def test_the_run_is_the_live_job(self):
        self.assertEqual(self.m.card_live_job(CARD, [], [self.card]), f"Discord bot run {RUN} in <#123>")
        self.assertIsNone(self.m.card_live_job("other", [], [self.card, {"id": "other", "s": "planned"}]))
        self.assertIsNone(self.m.card_live_job(CARD, [], [{**self.card, "s": "done"}]))
        rc, msg = self.guard()
        self.assertEqual(rc, self.m.EXIT_DUPLICATE)
        self.assertIn(f"already has a live job (Discord bot run {RUN} in <#123>)", msg)
        self.assertIn("Wait until that run ends", msg)
        self.assertNotIn("mc stop", msg)  # that does not end a bot run

    def test_the_run_may_start_a_job_for_its_card(self):
        self.assertIsNone(self.guard(OMP_GATE_RUN=RUN))
        self.assertEqual(self.guard(OMP_GATE_RUN="fff000fff000")[0], self.m.EXIT_DUPLICATE)

    def test_a_finished_run_holds_nothing(self):
        self.runs()
        self.assertIsNone(self.guard())

    def queue(self, **k):
        row = {"id": "q1", "tsMs": NOW - MIN, "stack": "example-org", "label": "x", "cwd": self.d, "task": self.task,
               "card": CARD, "boat": "off", "rigNeed": "GPU", "workspace": "wC", **k}
        self.write(self.m.QUEUE, json.dumps(row) + "\n")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(self.m.drain_queue(True), 0)
        return out.getvalue()

    def test_a_queued_start_waits_for_the_run(self):
        self.assertIn(f"x waits: Discord bot run {RUN} works on its card", self.queue())
        with mock.patch.dict(os.environ, {"OMP_GATE_RUN": RUN}):  # a drain inside the run: the start itself has no run id
            self.assertIn(f"x waits: Discord bot run {RUN}", self.queue())
        self.assertIn("DRY would start queued x", self.queue(byRun=RUN))
        self.runs()
        self.assertIn("DRY would start queued x", self.queue())

    def test_a_queued_start_keeps_the_run_that_asked_for_it(self):
        args = SimpleNamespace(queue_id=None, queue_ts=0, label="x", cwd=self.d, task=self.task, card=CARD, slug=None,
                               base=None, no_worktree=False)
        self.assertNotIn("byRun", self.m.queue_entry(args, "example-org", "wC"))
        with mock.patch.dict(os.environ, {"OMP_GATE_RUN": RUN}):
            row = self.m.queue_entry(args, "example-org", "wC")
        self.assertEqual(row["byRun"], RUN)
        calls = []

        def run(cmd, **k):
            calls.append((cmd, k["env"].get("OMP_GATE_RUN")))
            return subprocess.CompletedProcess(cmd, 0, "", "")
        # the drain itself can run inside another bot run: that id must not reach the start
        with mock.patch.object(self.m, "LAUNCHER", ""), mock.patch.object(subprocess, "run", run), \
                mock.patch.dict(os.environ, {"OMP_GATE_RUN": "fff000fff000"}):
            for r in (row, {k: v for k, v in row.items() if k != "byRun"}):
                self.assertEqual(self.m.launch_queued(r), (True, ""))
        self.assertEqual([[a for a in c if "OMP_GATE_RUN" in a] for c, _ in calls], [[f"--setenv=OMP_GATE_RUN={RUN}"], []])
        self.assertEqual([e for _, e in calls], [RUN, None])

    def test_autogrind_skips_the_card(self):
        ag = load("mc_autogrind_bot_runs_test", os.path.join(HERE, "mc-autogrind"))
        ctx = {"byId": {CARD: self.card}, "holds": {}, "cfg": dict(ag.DEFAULTS), "queued": set(), "recent": {}, "tries": {},
               "progress": {}, "receipts": {}, "freeze": None, "stack": "example-org", "now": NOW, "panesAtMs": NOW,
               "allPanes": [], "panesOk": True, "taskText": open(self.task).read()}
        with mock.patch.object(ag.SP, "_now_ms", lambda: NOW):
            self.assertEqual(ag.skip_reason(self.card, ctx), f"a Discord bot run works on it now ({RUN})")
            self.assertEqual(ctx["fired"], "job")
            # the stale pane job of a planned card is no hold by itself, so the run must be
            self.assertEqual(ag.skip_reason({**self.card, "job": PANE}, dict(ctx)), f"a Discord bot run works on it now ({RUN})")
            with mock.patch.dict(os.environ, {"OMP_GATE_RUN": RUN}):  # a pass inside the run: its launch has no run id
                self.assertIn("bot run", ag.skip_reason(self.card, dict(ctx)))
            self.runs()
            self.assertNotIn("bot run", str(ag.skip_reason(self.card, dict(ctx))))


    def test_start_now_keeps_the_run_that_asked_for_it(self):
        repo = os.path.join(self.d, "repo")
        git = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *a], check=True, capture_output=True)  # noqa: E731
        git("init", "-q", "-b", "main", repo)
        git("-C", repo, "commit", "-q", "--allow-empty", "-m", "x")
        git("-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        git("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        card = {**self.card, "stack": "meta-dev", "repo": repo, "task": self.task}
        self.write(os.path.join(self.d, "items.json"), json.dumps({"items": [card]}))
        ag = load("mc_autogrind_start_now_test", os.path.join(HERE, "mc-autogrind"))
        ok = lambda *a: subprocess.CompletedProcess([], 0, "{}", "")  # noqa: E731
        cmds = []
        with mock.patch.object(ag.SP, "_now_ms", lambda: NOW), mock.patch.object(ag.SP, "panes", lambda: []), \
                mock.patch.object(ag, "LAUNCHER", ""), mock.patch.object(ag, "resolve_run_cwd", lambda c, t, s: (repo, "field")):
            self.assertEqual(ag.start_now(CARD, spawn=cmds.append, mc_run=ok)["result"], "running")
            with mock.patch.dict(os.environ, {"OMP_GATE_RUN": RUN}):
                out = ag.start_now(CARD, spawn=lambda cmd: cmds.append(cmd) or ok(), mc_run=ok)
        self.assertEqual(out["result"], "started", out)
        self.assertEqual([a for a in cmds[0] if "OMP_GATE_RUN" in a], [f"--setenv=OMP_GATE_RUN={RUN}"])


class Trackers(unittest.TestCase):
    """mc-autoclear R5/R8 and mc-stallheal leave a card alone while a bot run works on it."""

    def test_autoclear_keeps_the_job(self):
        ac = load("mc_autoclear_bot_runs_test", os.path.join(KIT, "mc-autoclear"))
        now = NOW / 1000
        iso = lambda s: datetime.datetime.fromtimestamp(s, datetime.timezone.utc).isoformat()  # noqa: E731
        pane = {"id": PANE, "tab": "wC:t6C", "status": "done", "turn": "exited", "active": iso(now - 7200)}
        base = {"id": CARD, "area": "Tools", "changed": "2026-01-01 00:00", "n": "x", "job": PANE}

        def decide(state, jobs, live):
            ctx = {"jobs": jobs, "jobs_ok": True, "item_jobs": {}, "services": [], "file": lambda p: None, "now": now,
                   "answer": lambda u: None, "unit": lambda u: "active", "receipt": lambda c: None, "l_count": {},
                   "bot_run": lambda it: live}
            return [(a[0], *a[1][1:2]) for a in ac.decide({**base, "s": state}, ctx) if a[2].startswith(("R5", "R8"))]
        for state in ("running", "planned", "backlog"):
            for jobs in ([pane], []):
                with self.subTest(state=state, pane=bool(jobs)):
                    self.assertTrue(decide(state, jobs, False))
                    self.assertEqual(decide(state, jobs, True), [])

    def test_autoclear_run(self):
        """The whole mc-autoclear process, with the bot's queue.json: the state of 2026-12-31 09:38."""
        now = datetime.datetime.now(datetime.timezone.utc).timestamp()
        iso = lambda s: datetime.datetime.fromtimestamp(s, datetime.timezone.utc).isoformat()  # noqa: E731
        ms = int(now * 1000)
        for jobs, r8 in (([job(startedAt=ms - 2 * MIN, enqueuedAt=ms - 2 * MIN)], False), ([], True)):
            home = tempfile.mkdtemp(dir=TMP)
            web = os.path.join(home, "Documents/reports/web/chief")
            for path, obj in ((os.path.join(web, "items.json"), {"items": [{"id": CARD, "t": "x", "area": "Tools", "s": "running", "n": "x",
                                                                          "job": PANE, "changed": "2026-01-01 00:00", "cts": ms - 60 * MIN}]}),
                              (os.path.join(web, "running.json"), {"jobsOk": True, "jobsAt": iso(now), "generated": iso(now), "itemJobs": {}, "jobs": [
                                  {"id": PANE, "tab": "wC:t6C", "status": "done", "turn": "exited", "active": iso(now - 7200)}]}),
                              (os.path.join(home, ".local/share/omp-discord-bot/queue.json"), {"jobs": jobs})):
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "w") as f:
                    json.dump(obj, f)
            env = {k: v for k, v in os.environ.items() if not k.startswith(("MC_", "OMP_", "HERDR_", "REPORTS_"))}
            p = subprocess.run([sys.executable, os.path.join(KIT, "mc-autoclear"), "--dry-run"], env={**env, "HOME": home, "MC_ITEMS": os.path.join(web, "items.json")},
                               capture_output=True, text=True, timeout=120)
            self.assertEqual(p.returncode, 0, p.stderr[-2000:])
            self.assertEqual("R8 job stopped" in p.stdout, r8, p.stdout + p.stderr[-2000:])

    def test_watcher(self):
        q, sp = os.path.join(TMP, "w.json"), os.path.join(TMP, "w.jsonl")
        with open(q, "w") as f:
            json.dump({"jobs": [job(cards=[], pane=PANE)]}, f)
        with open(sp, "w") as f:
            f.write("not json\n" + json.dumps(OLD) + "\n")
        with mock.patch.dict(os.environ, {"MC_BOT_QUEUE": q}):
            works = mc_botruns.watcher(NOW, sp)
            self.assertTrue(works({"id": CARD, "s": "running"}))
            self.assertFalse(works({"id": "other", "s": "running"}))
            with open(sp, "a") as f:  # a new start is seen although the file was read before
                f.write(json.dumps({**OLD, "pane": "wC:p9", "tsMs": NOW - MIN}) + "\n")
            self.assertFalse(mc_botruns.watcher(NOW, sp)({"id": CARD, "s": "running"}))

    def test_stallheal_does_not_wake_the_old_pane(self):
        d = tempfile.mkdtemp(dir=TMP)
        now = NOW / 1000
        iso = lambda s: datetime.datetime.fromtimestamp(s, datetime.timezone.utc).isoformat()  # noqa: E731
        at = lambda n: os.path.join(d, n)  # noqa: E731
        for name, obj in (("items.json", {"items": [{"id": CARD, "s": "running", "job": PANE}]}),
                          ("running.json", {"jobsOk": True, "jobsAt": iso(now - 30), "generated": iso(now - 30), "itemJobs": {},
                                            "jobs": [{"id": PANE, "tab": "wC:t6C", "tabLabel": "x", "status": "idle", "cwd": "~/wt",
                                                      "started": iso(now - 72000), "active": iso(now - 2700)}]})):
            with open(at(name), "w") as f:
                json.dump(obj, f)
        with open(at("spawned.jsonl"), "w") as f:
            f.write(json.dumps({**OLD, "label": "x", "cwd": "/w/x", "task": "/nope-task.md"}) + "\n")
        env = {**os.environ, "MC_ITEMS": at("items.json"), "MC_RUNNING": at("running.json"), "MC_RECEIPTS": at("receipts"),
               "MC_STALL_STATE": at("state.json"), "MC_STALL_LOG": at("log"), "MC_SPAWNED": at("spawned.jsonl"),
               "MC_STALL_RESUME_DIR": at("resume"), "MC_STALL_GH": "{}", "MC_STALL_CMD": at("cmds.jsonl"),
               "MC_STALL_NOW": str(now), "MC_STALL_PAUSE_FILES": "[]", "MC_STALL_FOCUSED": "[]",
               "MC_SPAWN_AGENTS": at("agents.json"), "MC_BOT_QUEUE": at("queue.json")}
        for jobs, acts in (([job()], False), ([], True)):
            with open(at("queue.json"), "w") as f:
                json.dump({"jobs": jobs}, f)
            subprocess.run([sys.executable, os.path.join(KIT, "mc-stallheal")], env=env, capture_output=True, text=True, check=True)
            self.assertEqual(os.path.exists(at("cmds.jsonl")), acts, "a stalled pane is resumed only without a bot run")


if __name__ == "__main__":
    unittest.main()
