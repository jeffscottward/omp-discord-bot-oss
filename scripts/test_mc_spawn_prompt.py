#!/usr/bin/env python3
"""Tests for the first prompt of a new job pane (card mc-spawn-prompt-agent-race, 2026-12-23).

Herdr knows a pane's agent only after OMP's session_start hook reported it. On a loaded rig that came later than
mc-spawn's prompt: `herdr agent prompt` failed with agent_not_found, mc-spawn ended in a traceback, the pane sat idle
and the card stayed planned. These tests run the real mc-spawn against a fake Herdr.

Card fm-spawn-late-omp-start (2026-12-28): when the omp process itself came too late, the tab stayed open with an idle
OMP and no prompt, and the job was not queued again (class LateOmp).

Run: python3 scripts/test_mc_spawn_prompt.py"""
import atexit, json, os, shutil, subprocess, sys, tempfile, time, types, unittest, unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.realpath(tempfile.mkdtemp(prefix="mc-spawn-prompt-test-"))
atexit.register(shutil.rmtree, TMP, True)

# FAKE_MODE: late = the agent registers at the 4th `agent get`; never = it never does; blocked = prompt refused with
# agent_blocked; hang / hang-get = `agent prompt` / `agent get` does not return. late-omp = the omp process shows at the
# 4th `pane process-info`; hang-info = the first one does not return; no-omp = it never shows; stuck = no-omp and the
# tab does not close; after-stuck = OMP starts, and that old tab is still there; gone = no-omp and `tab close` fails because the tab is gone already.
FAKE_HERDR = '''#!/usr/bin/env python3
import json, os, shutil, sys, time
a, d, mode = sys.argv[1:], os.environ["FAKE_DIR"], os.environ["FAKE_MODE"]
with open(d + "/herdr.jsonl", "a") as f: f.write(json.dumps(a) + "\\n")
full = [json.loads(l) for l in open(d + "/herdr.jsonl")]
calls = [c[:2] for c in full]
made = calls.count(["tab", "create"])
known = mode != "never" and (mode != "late" or calls.count(["agent", "get"]) >= 4)
taken = d + "/taken"
def out(r): print(json.dumps({"result": r})); sys.exit(0)
def fail(code): sys.stderr.write(json.dumps({"error": {"code": code, "message": "m"}, "id": "cli"}) + "\\n"); sys.exit(1)
c = a[:2]
if c == ["pane", "list"]:
    shut = [] if mode in ("stuck", "after-stuck") else [c[2] for c in full if c[:2] == ["tab", "close"]]
    ids = [i for i in range(1 + made) if f"wB:t{i}" not in shut and (i == 0 or mode != "gone")]
    out({"panes": [{"pane_id": f"wB:p{i}", "tab_id": f"wB:t{i}", "workspace_id": "wB", "cwd": "/tmp"} for i in ids]})
if c == ["tab", "close"] and mode in ("stuck", "gone"): fail("tab_close_failed")
if c == ["workspace", "list"]: out({"workspaces": [{"workspace_id": "wB", "label": "Github"}]})
if c == ["tab", "list"]: out({"tabs": [{"tab_id": "wB:t0", "workspace_id": "wB", "label": "Chief"}]})
if c == ["tab", "create"]:
    if os.path.exists(d + "/meanwhile.json"): os.replace(d + "/meanwhile.json", d + "/items.json")  # the owner acts now
    out({"tab": {"tab_id": f"wB:t{made}"}, "root_pane": {"pane_id": f"wB:p{made}"}})
if c == ["pane", "process-info"]:
    n = calls.count(c)
    if mode == "hang-info" and n == 1: time.sleep(20)
    up = mode not in ("no-omp", "stuck", "gone") and (mode != "late-omp" or n >= 4)
    out({"process_info": {"foreground_processes": [{"name": "omp" if up else "bash"}]}})
if c == ["pane", "get"]: out({"pane": {"pane_id": "wB:p1", "agent_status": "working" if os.path.exists(taken) else "idle"}})
if c == ["agent", "get"] and mode == "hang-get": time.sleep(20)
if c == ["agent", "get"]: out({"agent": {"agent": "omp"}}) if known else fail("agent_not_found")
if c == ["agent", "prompt"]:
    if not known: fail("agent_not_found")
    if mode == "blocked": fail("agent_blocked")
    if mode == "hang": time.sleep(20)
    if os.path.exists(d + "/state/reserved.json"): shutil.copy(d + "/state/reserved.json", d + "/reserved-at-prompt.json")
    open(taken, "w").close()
    if "Receipt file: " in a[3]: open(a[3].split("Receipt file: ")[1].split(". Deadline")[0], "w").close()  # a sweep
out({"ok": True})
'''

# The real mc-spawn, but the 60 s timeout of a `herdr agent` or `process-info` command ends after 1 s ("hang" tests).
DRIVER = '''import subprocess, sys
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
real = subprocess.run
def run(*a, **k):
    if k.get("timeout") == 60 and (a[0][1] == "agent" or a[0][2:3] == ["process-info"]): k["timeout"] = 1
    return real(*a, **k)
subprocess.run = run
path = sys.argv.pop(1)
ld = SourceFileLoader("mc_spawn", path)
m = module_from_spec(spec_from_loader(ld.name, ld))
ld.exec_module(m)
sys.exit(m.main())
'''


sys.path.insert(0, HERE)
import mc_autogrind_text  # noqa: E402

BLOCK = mc_autogrind_text.limits_block()


class SpawnCase(unittest.TestCase):
    def spawn(self, mode, *extra, worktree=False, omp_wait="5", card=True, claims="", item=None,
              meanwhile=None, coord=None, folder="repo", task=""):
        """Run mc-spawn for one card. Returns (process, herdr calls, mc calls); self.dir is its test folder. `item` =
        fields of the card in items.json, `meanwhile` = its fields from the tab create on, `coord` = coord.json before.
        `folder` = the repository folder, `task` = more text of the task file."""
        d = self.dir = tempfile.mkdtemp(dir=TMP)
        items = lambda f: json.dumps({"items": [{"id": "card-x", "t": "T", **f}] if f else []})  # noqa: E731
        git = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t",
               "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        repo = os.path.join(d, folder)
        for cmd in (["init", "-q", "-b", "main", repo], ["-C", repo, "commit", "-q", "--allow-empty", "-m", "c1"]):
            subprocess.run(["git", *cmd], check=True, env=git)
        files = {"task.md": "# T\nFlow: short\n" + (f"Claims: {claims}\n" if claims else "") + "## Acceptance check\n- ok\n" + task, "driver.py": DRIVER, "herdr": FAKE_HERDR,
                 "omp.yml": "modelRoles:\n  default: anthropic/claude-opus-5-5\n", "items.json": items(item),
                 **({"meanwhile.json": items(meanwhile)} if meanwhile else {}),
                 **({"coord.json": json.dumps(coord)} if coord else {}),
                 # each `mc set` call notes whether the job was in the queue already
                 "mc": "#!/usr/bin/env python3\nimport json, os, sys\n"
                       "q = os.environ['FAKE_DIR'] + '/state/queued.jsonl'\n"
                       "if sys.argv[1] == 'set': open(os.environ['FAKE_DIR'] + '/order', 'a').write(f'{os.path.exists(q)} ')\n"
                       "open(os.environ['FAKE_DIR'] + '/mc.jsonl', 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n"
                       "print('{}')\n"}
        for name, text in files.items():
            with open(os.path.join(d, name), "w", encoding="utf-8") as f:
                f.write(text)
            os.chmod(os.path.join(d, name), 0o755)
        env = {**git, "FAKE_DIR": d, "FAKE_MODE": mode, "MC_SPAWN_STATE": d + "/state", "MC_SPAWN_HERDR": d + "/herdr",
               "MC_SPAWN_MC": d + "/mc", "MC_SPAWN_ITEMS": d + "/items.json", "MC_SPAWN_OMP_CONFIG": d + "/omp.yml",
               "OMP_MAINT_PAUSED": d + "/none", "MC_DEV_FREEZE": d + "/none",
               "OMP_BOT_STACKS": d + "/no-stacks.json", "MC_PROVIDERS_JSON": d + "/no-providers.json",
               "MC_NEON_LANE_JSON": d + "/no-lane.json", "MC_SPAWN_FAST": "1", "MC_SPAWN_CHANNEL_WAIT_S": "0",
               "MC_SPAWN_OMP_WAIT_S": omp_wait, "MC_SPAWN_AGENT_WAIT_S": "2", "MC_SPAWN_PROMPT_WAIT_S": "0.3"}
        self.cmd, self.env = [sys.executable, d + "/driver.py", os.path.join(HERE, "mc-spawn"), "--boat", "off",
                            "--isolate", "off", "--workspace", "wB", "--rig-need", "Herdr",
                            *(["--base", "main"] if worktree else ["--no-worktree"]), *(["--card", "card-x"] if card else []),
                            "--allow-low-disk", "--label", "job", "--cwd", repo, "--task", d + "/task.md"], env
        p = subprocess.run([*self.cmd, *extra], capture_output=True, text=True, env=env, timeout=60)
        return p, self.calls(d, "herdr.jsonl"), self.calls(d, "mc.jsonl")

    def calls(self, d, name):
        if not os.path.exists(os.path.join(d, name)):
            return []
        with open(os.path.join(d, name), encoding="utf-8") as f:
            return [json.loads(line) for line in f]

    def prompts(self, herdr):
        return [c for c in herdr if c[:2] == ["agent", "prompt"]]


class FirstPrompt(SpawnCase):
    def assert_needs_check(self, mode, why, prompts):
        p, herdr, mc = self.spawn(mode)
        self.assertNotEqual(p.returncode, 0)
        self.assertNotIn("Traceback", p.stderr)
        self.assertIn(why, p.stderr)
        self.assertEqual(len(self.prompts(herdr)), prompts)
        sets = [c for c in mc if c[:2] == ["set", "card-x"]]
        self.assertEqual([c[2] for c in sets], ["partial"], sets)
        self.assertIn("[prompt not submitted; needs check] mc-spawn: tab job (wB:p1)", sets[0][3])
        self.assertIn(why, sets[0][3])
        self.assertIn(["field", "card-x", "job", "wB:p1"], [c[:4] for c in mc])
        self.assertFalse([c for c in herdr if c[:2] == ["tab", "close"]], "the tab must stay open")

    def test_late_agent_gets_the_prompt_exactly_once(self):
        p, herdr, mc = self.spawn("late")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(len(self.prompts(herdr)), 1)
        self.assertEqual([c[2] for c in mc if c[:2] == ["set", "card-x"]], ["running"])

    def test_agent_never_registers(self):
        self.assert_needs_check("never", "agent_not_found", prompts=1)

    def test_other_herdr_error_is_not_retried(self):
        self.assert_needs_check("blocked", "agent_blocked", prompts=1)

    def test_hanging_prompt_is_not_sent_again(self):
        self.assert_needs_check("hang", "herdr agent prompt timed out", prompts=1)

    def test_hanging_agent_get_still_sends_one_prompt(self):
        p, herdr, _ = self.spawn("hang-get")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(len(self.prompts(herdr)), 1)

    def test_sweep_waits_for_a_late_agent(self):
        d = tempfile.mkdtemp(dir=TMP)
        for name, text in (("herdr", FAKE_HERDR), ("idle.json", '{"items": [{"id": "card-x"}]}')):
            with open(os.path.join(d, name), "w", encoding="utf-8") as f:
                f.write(text)
            os.chmod(os.path.join(d, name), 0o755)
        code = "import runpy, sys, time; time.sleep = lambda s: None; runpy.run_path(sys.argv[1], run_name='__main__')"
        env = {**os.environ, "MC_DIR": d, "HERDR_BIN": d + "/herdr", "OMP_MAINT_PAUSED": d + "/none",
               "CHIEF_SWEEP_IDLE": d + "/idle.json", "CHIEF_SWEEP_AUDIT": d + "/audit.json",
               "FAKE_DIR": d, "FAKE_MODE": "late", "OMP_NOTIFY": "true"}
        p = subprocess.run([sys.executable, "-c", code, os.path.join(HERE, "..", "kit", "bin", "mc-sweep")],
                           capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(len(self.prompts(self.calls(d, "herdr.jsonl"))), 1, p.stdout)
        self.assertRegex(p.stdout, r"RUN \S+ done")


class LateOmp(SpawnCase):
    """Card fm-spawn-late-omp-start: the omp process shows late or not at all."""

    def state(self, name):
        return self.calls(os.path.join(self.dir, "state"), name)

    def closes(self, herdr):
        return [c for c in herdr if c[:2] == ["tab", "close"]]

    def log(self):
        with open(self.dir + "/state/mc-spawn.log", encoding="utf-8") as f:
            return f.read()

    def assert_undone(self, p, herdr):
        self.assertNotIn("Traceback", p.stderr)
        self.assertIn("OMP did not start in pane wB:p1", p.stderr)
        self.assertEqual(self.prompts(herdr), [])
        self.assertEqual(self.closes(herdr), [["tab", "close", "wB:t1"]])
        self.assertEqual(self.state("spawned.jsonl"), [], "the closed pane must not hold the card")

    def test_omp_that_shows_late_gets_the_prompt(self):
        p, herdr, mc = self.spawn("late-omp")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(len(self.prompts(herdr)), 1)
        self.assertEqual(self.closes(herdr), [])

    def test_hanging_process_info_is_asked_again(self):
        p, herdr, _ = self.spawn("hang-info")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(len(self.prompts(herdr)), 1)

    def test_direct_start_closes_the_tab_and_queues_the_job(self):
        p, herdr, mc = self.spawn("no-omp", "--model", "anthropic/claude-opus-5-5", omp_wait="1")
        self.assertEqual(p.returncode, 6, p.stderr)
        self.assert_undone(p, herdr)
        q = self.state("queued.jsonl")
        self.assertEqual([(r["card"], r["label"], r["attempts"], r["model"], r["no_worktree"]) for r in q],
                         [("card-x", "job", 0, "anthropic/claude-opus-5-5", True)])
        self.assertNotIn("handoff", q[0])
        self.assertEqual(json.loads(p.stdout)["id"], q[0]["id"])
        sets = [c for c in mc if c[:2] == ["set", "card-x"]]
        self.assertEqual([c[2] for c in sets], ["planned"], sets)
        self.assertIn("OMP did not start within 1 s", sets[0][3])
        self.assertFalse([c for c in mc if c[:3] == ["field", "card-x", "job"]], "no link to the closed pane")

    def test_start_without_a_card_is_queued_too(self):
        p, herdr, _ = self.spawn("no-omp", omp_wait="1", card=False)
        self.assertEqual(p.returncode, 6, p.stderr)
        self.assert_undone(p, herdr)
        self.assertEqual([r["label"] for r in self.state("queued.jsonl")], ["job"])

    def test_drained_start_goes_back_to_the_queue(self):
        p, herdr, mc = self.spawn("no-omp", "--queue-id", "q1", "--stack", "meta-dev", "--queue-attempts", "1", omp_wait="1")
        self.assertEqual(p.returncode, 1, p.stderr)
        self.assert_undone(p, herdr)
        self.assertEqual([(r["id"], r["attempts"]) for r in self.state("queued.jsonl")], [("q1", 2)])
        self.assertNotIn("not requeued", self.log())

    def test_third_failed_drained_start_asks_for_a_check(self):
        p, herdr, mc = self.spawn("no-omp", "--queue-id", "q1", "--stack", "meta-dev", "--queue-attempts", "2", omp_wait="1")
        self.assert_undone(p, herdr)
        self.assertEqual(self.state("queued.jsonl"), [])
        sets = [c for c in mc if c[:2] == ["set", "card-x"]]
        self.assertEqual([c[2] for c in sets], ["partial"], sets)
        self.assertIn("needs check", sets[0][3])

    def test_worktree_and_branch_of_the_failed_start_are_removed(self):
        p, herdr, _ = self.spawn("no-omp", omp_wait="1", worktree=True)
        self.assertEqual(p.returncode, 6, p.stderr)
        self.assert_undone(p, herdr)
        self.assertEqual([n for n in os.listdir(self.dir) if n.startswith("repo-wt-")], [])
        left = subprocess.run(["git", "-C", self.dir + "/repo", "branch", "--list", "ws/*"], capture_output=True, text=True)
        self.assertEqual(left.stdout, "")
        self.assertEqual([r["base"] for r in self.state("queued.jsonl")], ["main"])

    def test_tab_that_does_not_close_keeps_its_record_and_folder(self):
        p, herdr, _ = self.spawn("stuck", omp_wait="1", worktree=True)
        self.assertEqual(p.returncode, 6, p.stderr)
        self.assertEqual(len(self.closes(herdr)), 2)
        self.assertEqual([r["pane"] for r in self.state("spawned.jsonl")], ["wB:p1"])
        self.assertEqual(len([n for n in os.listdir(self.dir) if n.startswith("repo-wt-")]), 1)
        self.assertEqual(len(self.state("queued.jsonl")), 1)
        self.assertIn("could not be closed", self.log())
        # The old pane is no live job of the card: the queued start runs at once, also while the pane is young.
        q = self.state("queued.jsonl")[0]
        os.remove(self.dir + "/state/queued.jsonl")
        p = subprocess.run([*self.cmd, "--stack", q["stack"], "--queue-id", q["id"]], capture_output=True, text=True,
                           env={**self.env, "FAKE_MODE": "after-stuck"}, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual([r["pane"] for r in self.state("spawned.jsonl")], ["wB:p1", "wB:p2"])

    def test_card_of_a_worker_restart_leaves_running_before_the_queue_entry(self):
        # The drain drops an entry whose card is still `running` (mc-boat-worker, mc-mac-worker restarts).
        p, _, mc = self.spawn("no-omp", omp_wait="1", item={"s": "running", "n": ""})
        self.assertEqual(p.returncode, 6, p.stderr)
        self.assertEqual([c[2] for c in mc if c[:2] == ["set", "card-x"]], ["planned"])
        with open(self.dir + "/order", encoding="utf-8") as f:
            self.assertEqual(f.read(), "False ")

    def test_card_that_the_owner_stopped_meanwhile_is_not_queued(self):
        stop = "⏹️ Stopped 02:01: owner"
        for before, after in (({"s": "planned", "n": ""}, {"s": "partial", "n": stop}),
                              ({"s": "planned", "n": ""}, {"s": "backlog", "n": "", "parkedBy": "owner"}),
                              ({"s": "planned", "n": ""}, {"s": "done", "n": ""})):
            with self.subTest(after=after):
                p, herdr, mc = self.spawn("no-omp", omp_wait="1", item=before, meanwhile=after)
                self.assertEqual(p.returncode, 3, p.stderr)
                self.assert_undone(p, herdr)
                self.assertEqual(self.state("queued.jsonl"), [])
                self.assertEqual([c for c in mc if c[:1] == ["set"]], [])

    def test_stopped_card_of_a_drained_start_leaves_the_queue_and_keeps_its_note(self):
        p, herdr, mc = self.spawn("no-omp", "--queue-id", "q1", "--stack", "meta-dev", "--queue-attempts", "2", omp_wait="1",
                                  item={"s": "planned", "n": ""}, meanwhile={"s": "partial", "n": "⏹️ Stopped 02:01: owner"})
        self.assertEqual(p.returncode, 3, p.stderr)
        self.assert_undone(p, herdr)
        self.assertEqual(self.state("queued.jsonl"), [])
        self.assertEqual([c for c in mc if c[:1] == ["set"]], [])

    def test_guard_of_a_remote_start_ends_with_the_tab_record(self):
        # A Boat worker that finds no paid time starts the job again on the rig while the first mc-spawn still runs.
        import mc_spawn_lanes as lanes
        me, other = {"pid": os.getpid(), "card": "card-x"}, {"pid": 1, "card": "card-y", "guard": True}
        rows = [{**me, "guard": True}, {**me, "stack": "infra"}, other]
        for remote, left in ((False, [{**me, "guard": True, "placed": True}, other]), (True, [other])):
            wrote = []
            deps = types.SimpleNamespace(reservations=lambda: [dict(r) for r in rows], _write_reserved=wrote.append)
            lanes._slot_recorded(remote=remote, deps=deps)
            self.assertEqual(wrote, [left])

    def test_restart_of_a_stopped_card_is_queued(self):
        p, _, _ = self.spawn("no-omp", omp_wait="1", item={"s": "partial", "n": "⏹️ Stopped 02:01: owner"})
        self.assertEqual(p.returncode, 6, p.stderr)
        self.assertEqual(len(self.state("queued.jsonl")), 1)

    def test_guard_holds_the_card_until_the_start_ends(self):
        p, _, _ = self.spawn("late-omp")
        self.assertEqual(p.returncode, 0, p.stderr)
        with open(self.dir + "/reserved-at-prompt.json", encoding="utf-8") as f:
            self.assertEqual([(r["card"], r.get("guard")) for r in json.load(f)], [("card-x", True)])
        with open(self.dir + "/state/reserved.json", encoding="utf-8") as f:
            self.assertEqual(json.load(f), [])

    def test_claim_from_before_the_start_stays_without_the_closed_pane(self):
        now = int(time.time() * 1000)
        old = {"card": "card-x", "resource": "service:test-unit", "pane": "", "ts": now, "renewed": now}
        p, herdr, _ = self.spawn("no-omp", omp_wait="1", claims="service:test-unit", item={"s": "planned", "n": ""},
                                 coord={"claims": [old]})
        self.assert_undone(p, herdr)
        with open(self.dir + "/coord.json", encoding="utf-8") as f:
            self.assertEqual([(c["resource"], c["pane"]) for c in json.load(f)["claims"]], [("service:test-unit", "")])

    def test_claims_and_slots_are_given_back(self):
        p, herdr, _ = self.spawn("no-omp", omp_wait="1", claims="service:test-unit")
        self.assert_undone(p, herdr)
        with open(self.dir + "/coord.json", encoding="utf-8") as f:
            self.assertEqual(json.load(f).get("claims"), [])
        with open(self.dir + "/state/reserved.json", encoding="utf-8") as f:
            self.assertEqual(json.load(f), [])

    def test_tab_that_is_gone_already_counts_as_closed(self):
        p, herdr, _ = self.spawn("gone", omp_wait="1")
        self.assertEqual(p.returncode, 6, p.stderr)
        self.assert_undone(p, herdr)


class TradingLimits(SpawnCase):
    """Card mc-trading-limits-vertex-only: a start gives the task file one trading limits block, or takes it out."""
    GR = {"id": "gr-x", "stack": "example-org"}

    def read(self, name="task.md"):
        with open(os.path.join(self.dir, name), encoding="utf-8") as f:
            return f.read()

    def again(self, task, *extra):
        with open(os.path.join(self.dir, "items.json"), encoding="utf-8") as f:
            card = json.load(f)["items"][0]["id"]
        return subprocess.run([*self.cmd, "--card", card, *extra, "--task", task], capture_output=True, text=True, env=self.env, timeout=60)

    def write(self, name, text):
        path = os.path.join(self.dir, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path

    def start(self, item, *extra, **kw):
        p, _, _ = self.spawn("ok", "--card", item.get("id", "card-x"), *extra, item=item, **kw)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout.strip().splitlines()[-1])["limits"]

    def test_real_starts(self):
        two = f"\n{BLOCK}\nmore\n{BLOCK}\n"
        for want, item, kw, block in (
                (0, self.GR, {}, two), (0, {"stack": "infra"}, {}, two), (1, {"stack": "vertex"}, {}, ""), (1, {"stack": "vertex"}, {}, two),
                (1, {"stack": "infra"}, {"folder": "trading/bot"}, ""), (1, {"stack": "infra", "risk": "orders"}, {}, ""), (1, {}, {}, ""), (1, {"t": "T"}, {}, "")):
            with self.subTest(item=item, kw=kw, blocks=block.count(BLOCK)):
                got = self.start(item, **kw, task=block)
                self.assertEqual((got["block"], self.read().count(BLOCK)), (bool(want), want), got)
                self.assertEqual([f for f in os.listdir(self.dir) if f.startswith(".limits-")], [])

    def test_edited_block_stays(self):
        edited = BLOCK.replace("owner decisions", "owner decisions, except today")
        self.start(self.GR, task=edited + "\n")
        self.assertIn(edited, self.read())

    def test_dry_run_writes_nothing(self):
        for item, block, change in ((self.GR, BLOCK, "remove"), ({"stack": "vertex"}, "", "add"), (self.GR, "", "keep")):
            got = self.start(item, "--dry-run", task=block)
            self.assertEqual((got["block"], got["change"]), (item is not self.GR, change))
            self.assertEqual(self.read().count(BLOCK), 1 if block else 0)

    def test_the_original_task_files_follow(self):
        self.start(self.GR, "--dry-run")
        good = "# T\nFlow: short\n\n" + BLOCK + "\n\n## Acceptance check\n- ok\n"
        first, own = self.write("first.md", good), self.write("tasks/gr-x-task.md", good)
        resume = self.write("state/resume/gr-x.md", f"Original task file: `{first}`\n" + good)
        p = self.again(resume)
        self.assertEqual(p.returncode, 0, p.stderr)
        for path in (resume, first, own):
            self.assertNotIn(BLOCK, self.read(path), path)

    def test_one_decision_for_all_files(self):
        """A file that names trading work keeps its block, and then the start gets one too."""
        lint = "\nFlow: short\n## Acceptance check\n- ok\n"
        for name in ("first.md", "tasks/gr-x-task.md"):
            self.start(self.GR, "--dry-run")
            other = self.write(name, "Repo: ~/Github/trading/bot" + lint)
            resume = self.write("state/resume/gr-x.md", f"Original task file: `{self.dir}/first.md`" + lint)
            self.assertEqual(self.again(resume).returncode, 0)
            self.assertEqual([self.read(x).count(BLOCK) for x in (resume, other)], [1, 1], name)

    def test_the_worktree_name_is_no_evidence(self):
        self.start(self.GR, "--dry-run")
        wt = self.dir + "/repo-wt-vertex-x"
        subprocess.run(["git", "-C", self.dir + "/repo", "worktree", "add", "-q", wt], check=True)
        p = self.again(self.dir + "/task.md", "--dry-run", "--cwd", wt)
        self.assertEqual(json.loads(p.stdout.strip().splitlines()[-1])["limits"]["why"], "Example Org work")

    def test_a_file_that_changes_meanwhile(self):
        self.start(self.GR, "--dry-run")
        path = self.write("live.md", "Flow: short\n## Acceptance check\n- ok\n" + BLOCK + "\n")
        import mc_spawn_limits
        real, seen = mc_autogrind_text.set_limits_block, []
        def edit(text, on):  # another program adds a line between the read and the replace
            if not seen:
                self.write("live.md", text + "new line\n")
            seen.append(text)
            return real(text, on)
        with unittest.mock.patch.object(mc_autogrind_text, "set_limits_block", edit):
            self.assertEqual(mc_spawn_limits.sync(path, False), "remove")
        self.assertEqual(self.read("live.md"), "Flow: short\n## Acceptance check\n- ok\nnew line\n")
        for text in ("", "TOKEN=x\n"):  # emptied for a rewrite, or no task file any more
            self.write("live.md", text)
            self.assertRaises(ValueError, mc_spawn_limits.sync, path, True)
            self.assertEqual(self.read("live.md"), text)
        os.symlink(self.dir + "/task.md", self.dir + "/link.md")
        self.assertRaises(OSError, mc_spawn_limits.sync, self.dir + "/link.md", True)

    def test_a_byte_that_is_no_utf8_stays(self):
        self.start({"stack": "vertex"}, "--dry-run")
        path = self.write("task.md", "# T\nFlow: short\n## Acceptance check\n- ok\n")
        with open(path, "ab") as f:
            f.write(b"caf\xe9\n")
        self.assertEqual(self.again(path).returncode, 0)
        with open(path, "rb") as f:
            got = f.read()
        self.assertEqual((got.count(b"caf\xe9\n"), got.count(BLOCK.encode())), (1, 1))

    def test_a_named_file_that_is_no_task_file_stays(self):
        self.start({"stack": "vertex"}, "--dry-run")
        other = self.write("notes.md", "secret notes\n")
        p = self.again(self.write("state/resume/x.md", f"Original task file: `{other}`\nFlow: short\n## Acceptance check\n- ok\n"))
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.read("notes.md"), "secret notes\n")

    def test_a_fresh_boat_attempt_gets_the_changed_text(self):
        for item, block, want in ((self.GR, BLOCK, 0), ({}, "", 1)):  # a job with a trading risk never runs on Boat
            cid = item.get("id", "card-x")
            self.start(item, "--dry-run", task=block)
            subprocess.run(["git", "-C", self.dir + "/repo", "remote", "add", "origin", "https://github.com/owner/no-such-test-repo.git"], check=True)
            # the last options win; only this start may use Boat, and the fake Herdr never runs its worker
            cmd = [x for x in self.cmd if x not in ("--no-worktree", "--rig-need", "Herdr")]
            p = subprocess.run([*cmd, "--card", cid, "--fresh-attempt", cid, "--prior-branch", "main", "--failure-note", "n", "--base", "main",
                                "--boat", "base"], capture_output=True, text=True, timeout=60,
                               env={**self.env, "HTTPS_PROXY": "http://127.0.0.1:1"})  # no network
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertEqual(json.loads(p.stdout.strip().splitlines()[-1]).get("mode"), "boat", p.stdout)
            new = os.listdir(self.dir + "/state/fresh-tasks")
            self.assertEqual(len(new), 1)
            self.assertEqual(self.read("state/fresh-tasks/" + new[0]).count(BLOCK), want)

    @unittest.skipIf(os.geteuid() == 0, "root writes everywhere")
    def test_a_file_that_cannot_be_written(self):
        for item, block, rc in (({"stack": "vertex"}, "", 5), ({"stack": "vertex"}, BLOCK, 0), (self.GR, BLOCK, 0)):
            self.start(item, "--dry-run")
            path = self.write("ro/task.md", "# T\nFlow: short\n## Acceptance check\n- ok\n" + block)
            os.chmod(os.path.dirname(path), 0o555)
            p = self.again(path)
            os.chmod(os.path.dirname(path), 0o755)
            self.assertEqual(p.returncode, rc, p.stderr)
            self.assertEqual("refused: the trading limits block" in p.stderr, rc == 5)
            refused = self.dir + "/state/refused.jsonl"
            self.assertEqual(os.path.exists(refused) and "trading limits block" in self.read(refused), rc == 5)
            made = [c for c in self.calls(self.dir, "herdr.jsonl") if c[:2] == ["tab", "create"]]
            self.assertEqual(len(made), 0 if rc else 1)


if __name__ == "__main__":
    unittest.main(verbosity=1)
