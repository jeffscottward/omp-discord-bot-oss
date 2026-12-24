#!/usr/bin/env python3
"""Tests for the first prompt of a new job pane (card fm-spawn-prompt-agent-race, 2026-12-23).

Herdr knows a pane's agent only after OMP's session_start hook reported it. On a loaded rig that came later than
fm-spawn's prompt: `herdr agent prompt` failed with agent_not_found, fm-spawn ended in a traceback, the pane sat idle
and the card stayed planned. These tests run the real fm-spawn against a fake Herdr.

Run: python3 scripts/test_fm_spawn_prompt.py"""
import atexit, json, os, shutil, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.realpath(tempfile.mkdtemp(prefix="fm-spawn-prompt-test-"))
atexit.register(shutil.rmtree, TMP, True)

# FAKE_MODE: late = the agent registers at the 4th `agent get`; never = it never does; blocked = prompt refused with
# agent_blocked; hang / hang-get = `agent prompt` / `agent get` does not return.
FAKE_HERDR = '''#!/usr/bin/env python3
import json, os, sys, time
a, d, mode = sys.argv[1:], os.environ["FAKE_DIR"], os.environ["FAKE_MODE"]
with open(d + "/herdr.jsonl", "a") as f: f.write(json.dumps(a) + "\\n")
calls = [json.loads(l)[:2] for l in open(d + "/herdr.jsonl")]
known = mode != "never" and (mode != "late" or calls.count(["agent", "get"]) >= 4)
taken = d + "/taken"
def out(r): print(json.dumps({"result": r})); sys.exit(0)
def fail(code): sys.stderr.write(json.dumps({"error": {"code": code, "message": "m"}, "id": "cli"}) + "\\n"); sys.exit(1)
c = a[:2]
if c == ["pane", "list"]: out({"panes": [{"pane_id": "wB:p0", "workspace_id": "wB", "cwd": "/tmp"}]})
if c == ["workspace", "list"]: out({"workspaces": [{"workspace_id": "wB", "label": "Github"}]})
if c == ["tab", "list"]: out({"tabs": [{"tab_id": "wB:t0", "workspace_id": "wB", "label": "FIRSTMATE"}]})
if c == ["tab", "create"]: out({"tab": {"tab_id": "wB:t1"}, "root_pane": {"pane_id": "wB:p1"}})
if c == ["pane", "process-info"]: out({"process_info": {"foreground_processes": [{"name": "omp"}]}})
if c == ["pane", "get"]: out({"pane": {"pane_id": "wB:p1", "agent_status": "working" if os.path.exists(taken) else "idle"}})
if c == ["agent", "get"] and mode == "hang-get": time.sleep(20)
if c == ["agent", "get"]: out({"agent": {"agent": "omp"}}) if known else fail("agent_not_found")
if c == ["agent", "prompt"]:
    if not known: fail("agent_not_found")
    if mode == "blocked": fail("agent_blocked")
    if mode == "hang": time.sleep(20)
    open(taken, "w").close()
    if "Receipt file: " in a[3]: open(a[3].split("Receipt file: ")[1].split(". Deadline")[0], "w").close()  # a sweep
out({"ok": True})
'''

# The real fm-spawn, but the 60 s timeout of a `herdr agent` command ends after 1 s (the "hang" tests).
DRIVER = '''import subprocess, sys
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
real = subprocess.run
def run(*a, **k):
    if k.get("timeout") == 60 and a[0][1] == "agent": k["timeout"] = 1
    return real(*a, **k)
subprocess.run = run
path = sys.argv.pop(1)
ld = SourceFileLoader("fm_spawn", path)
m = module_from_spec(spec_from_loader(ld.name, ld))
ld.exec_module(m)
sys.exit(m.main())
'''


class FirstPrompt(unittest.TestCase):
    def spawn(self, mode):
        """Run fm-spawn for one card. Returns (process, herdr calls, fm calls)."""
        d = tempfile.mkdtemp(dir=TMP)
        git = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t",
               "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        repo = os.path.join(d, "repo")
        for cmd in (["init", "-q", "-b", "main", repo], ["-C", repo, "commit", "-q", "--allow-empty", "-m", "c1"]):
            subprocess.run(["git", *cmd], check=True, env=git)
        files = {"task.md": "# T\nFlow: short\n## Acceptance check\n- ok\n", "driver.py": DRIVER, "herdr": FAKE_HERDR,
                 "omp.yml": "modelRoles:\n  default: anthropic/claude-opus-5-5\n", "items.json": '{"items": []}',
                 "fm": "#!/usr/bin/env python3\nimport json, os, sys\n"
                       "open(os.environ['FAKE_DIR'] + '/fm.jsonl', 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n"
                       "print('{}')\n"}
        for name, text in files.items():
            with open(os.path.join(d, name), "w", encoding="utf-8") as f:
                f.write(text)
            os.chmod(os.path.join(d, name), 0o755)
        env = {**git, "FAKE_DIR": d, "FAKE_MODE": mode, "FM_SPAWN_STATE": d + "/state", "FM_SPAWN_HERDR": d + "/herdr",
               "FM_SPAWN_FM": d + "/fm", "FM_SPAWN_ITEMS": d + "/items.json", "FM_SPAWN_OMP_CONFIG": d + "/omp.yml",
               "OMP_MAINT_PAUSED": d + "/none", "FM_DEV_FREEZE": d + "/none",
               "OMP_BOT_STACKS": d + "/no-stacks.json", "FM_PROVIDERS_JSON": d + "/no-providers.json",
               "FM_NEON_LANE_JSON": d + "/no-lane.json", "FM_SPAWN_FAST": "1", "FM_SPAWN_CHANNEL_WAIT_S": "0",
               "FM_SPAWN_OMP_WAIT_S": "5", "FM_SPAWN_AGENT_WAIT_S": "2", "FM_SPAWN_PROMPT_WAIT_S": "0.3"}
        p = subprocess.run([sys.executable, d + "/driver.py", os.path.join(HERE, "fm-spawn"), "--boat", "off",
                            "--isolate", "off", "--workspace", "wB", "--rig-need", "Herdr", "--no-worktree",
                            "--allow-low-disk", "--label", "job", "--cwd", repo, "--task", d + "/task.md", "--card", "card-x"],
                           capture_output=True, text=True, env=env, timeout=60)
        return p, self.calls(d, "herdr.jsonl"), self.calls(d, "fm.jsonl")

    def calls(self, d, name):
        with open(os.path.join(d, name), encoding="utf-8") as f:
            return [json.loads(line) for line in f]

    def prompts(self, herdr):
        return [c for c in herdr if c[:2] == ["agent", "prompt"]]

    def assert_needs_check(self, mode, why, prompts):
        p, herdr, fm = self.spawn(mode)
        self.assertNotEqual(p.returncode, 0)
        self.assertNotIn("Traceback", p.stderr)
        self.assertIn(why, p.stderr)
        self.assertEqual(len(self.prompts(herdr)), prompts)
        sets = [c for c in fm if c[:2] == ["set", "card-x"]]
        self.assertEqual([c[2] for c in sets], ["partial"], sets)
        self.assertIn("[prompt not submitted; needs check] fm-spawn: tab job (wB:p1)", sets[0][3])
        self.assertIn(why, sets[0][3])
        self.assertIn(["field", "card-x", "job", "wB:p1"], [c[:4] for c in fm])
        self.assertFalse([c for c in herdr if c[:2] == ["tab", "close"]], "the tab must stay open")

    def test_late_agent_gets_the_prompt_exactly_once(self):
        p, herdr, fm = self.spawn("late")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(len(self.prompts(herdr)), 1)
        self.assertEqual([c[2] for c in fm if c[:2] == ["set", "card-x"]], ["running"])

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
        env = {**os.environ, "FM_DIR": d, "HERDR_BIN": d + "/herdr", "OMP_MAINT_PAUSED": d + "/none",
               "FIRSTMATE_SWEEP_IDLE": d + "/idle.json", "FIRSTMATE_SWEEP_AUDIT": d + "/audit.json",
               "FAKE_DIR": d, "FAKE_MODE": "late", "OMP_NOTIFY": "true"}
        p = subprocess.run([sys.executable, "-c", code, os.path.join(HERE, "..", "kit", "bin", "firstmate-sweep")],
                           capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(len(self.prompts(self.calls(d, "herdr.jsonl"))), 1, p.stdout)
        self.assertRegex(p.stdout, r"RUN \S+ done")


if __name__ == "__main__":
    unittest.main(verbosity=1)
