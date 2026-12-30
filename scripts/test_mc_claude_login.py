#!/usr/bin/env python3
"""Card boat-claude-login-zero-credentials: a missing Boat Claude login never fails a job start, and the owner is asked
to sign in again before a Claude login ends. Hermetic: fake HOME, omp, boat, mc, mc-spawn and bot."""
import contextlib
import importlib.machinery
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
_TD = tempfile.mkdtemp(prefix="test-claude-login-")
os.environ.update(MC_SPAWN_STATE=_TD, MC_SPAWN_POST_URL="http://127.0.0.1:1/noop", MC_GITLAB_GATED_API="off",
                  MC_GITLAB_GATED_FILE="off", MC_MAC_OVERFLOW="0", MC_BOAT_BILLING_CHECK="0",
                  MC_BOAT_CLAUDE_PROFILE="test-boat", CLAUDE_LOGIN_WATCH_STATE=os.path.join(_TD, "watch"),
                  OMP_ASKS_FILE=os.path.join(_TD, "asks.json"), OMP_BOT_URL="http://127.0.0.1:1")
import mc_boat  # noqa: E402

CLAUDE, GEM = "anthropic/claude-opus-5-6", "antigravity-cli/gemini-4-neon"
EXPIRED = 'oauth refresh failed: OAuthError: 400 {"error": "invalid_grant", "error_description": "Refresh token expired"}'


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), os.path.join(HERE, name))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


def make_db(path, rows):
    """agent.db with (email, disabled_cause, updated) rows. The data column holds a trap value no output may show."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with contextlib.suppress(FileNotFoundError):
        os.unlink(path)
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, credential_type TEXT, data TEXT, "
                "disabled_cause TEXT, identity_key TEXT, updated_at INTEGER)")
    con.executemany("INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key, updated_at) "
                    "VALUES ('anthropic', 'oauth', 'DO-NOT-READ', ?, ?, ?)",
                    [(cause, f"email:{email}|org:o-{n}", upd) for n, (email, cause, upd) in enumerate(rows)])
    con.commit()
    con.close()


def write(path, text, mode=0o644):
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(path, mode)
    return path


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


class Base(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.addCleanup(self._td.cleanup)
        self.td = self._td.name
        self.boat_db = os.path.join(self.td, ".omp", "profiles", "test-boat", "agent", "agent.db")
        self.rig_db = os.path.join(self.td, ".omp", "agent", "agent.db")
        self.lane = os.path.join(self.td, "boat-claude-lane.json")
        for name, val in (("HOME", self.td), ("BOAT_CLAUDE_LANE", self.lane), ("STATE", self.td),
                          ("BOAT_LEDGER", os.path.join(self.td, "boat-sandboxes.jsonl")),
                          ("BOAT_LOGIN_FAILED", os.path.join(self.td, "boat-claude-login-failed.json")),
                          ("BOAT_MODEL_REFUSED", os.path.join(self.td, "boat-claude-model-refused.json")),
                          ("BOAT_OFF_FLAG", os.path.join(self.td, "boat.off"))):
            p = mock.patch.object(mc_boat, name, val)
            p.start()
            self.addCleanup(p.stop)

    def empty_pool(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1), ("b@x.com", EXPIRED, 2)])


class LoginDown(Base):
    def test_metadata_decides_and_a_new_sign_in_ends_it(self):
        self.assertIsNone(mc_boat.boat_claude_login_down())  # no profile to read: no proof, the worker decides
        self.empty_pool()
        self.assertIn("2 expired or disabled", mc_boat.boat_claude_login_down())
        now = int(time.time() * 1000)
        self.assertTrue(mc_boat.mark_boat_login_failed("login: profile has 0 anthropic credentials", now))
        self.assertFalse(mc_boat.mark_boat_login_failed("login: again", now + 1))  # one alert
        make_db(self.boat_db, [("a@x.com", None, 3), ("b@x.com", EXPIRED, 2)])
        self.assertIsNone(mc_boat.boat_claude_login_down(now))  # the record for an empty profile ends with the sign-in

    def test_failed_refresh_holds_for_an_hour_also_during_a_longer_quota_pause(self):
        make_db(self.boat_db, [("a@x.com", None, 3)])
        now = int(time.time() * 1000)
        mc_boat.pause_boat_claude(now + 3 * 86400_000, "every Anthropic account used up: x", now)
        self.assertIsNone(mc_boat.boat_claude_login_down(now))  # a quota pause is no login problem
        mc_boat.mark_boat_login_failed("login: Claude token refresh failed for account #1 (rc=1)", now)
        self.assertIn("refresh failed", mc_boat.boat_claude_login_down(now))
        self.assertIsNone(mc_boat.boat_claude_login_down(now + 3600_001))


class Routing(Base):
    def setUp(self):
        super().setUp()
        self.sp = load("mc-spawn")
        self.sp.NEON_LANE = os.path.join(self.td, "neon-lane.json")
        p = mock.patch.object(mc_boat, "resolve_boat_env", return_value="base")
        p.start()
        self.addCleanup(p.stop)

    def model(self, model, models, **kw):
        self.sp._ENV_CACHE.clear()
        return self.sp.lane_model(model, "auto", "/r", {"neonModel": models[0], "neonModels": models}, **kw)

    def test_claude_job_leaves_boat_only_without_a_login(self):
        make_db(self.boat_db, [("a@x.com", None, 1)])
        self.assertEqual(self.model(CLAUDE, [CLAUDE]), (CLAUDE, CLAUDE))
        self.empty_pool()
        self.assertIsNone(self.sp.row_lane_model({"model": CLAUDE, "cwd": "/r"}, {"neonModel": CLAUDE, "neonModels": [CLAUDE]}))
        for given in (CLAUDE, None):
            self.assertEqual(self.model(given, [CLAUDE]), (None, CLAUDE))  # the rig, same model
            self.assertEqual(self.model(given, [CLAUDE, GEM]), (GEM, GEM))  # the next open model stays on Boat
        self.assertEqual(self.model(GEM, [CLAUDE, GEM]), (GEM, GEM))
        fable = "anthropic/claude-fable-5-2"
        self.assertEqual(self.model(fable, [CLAUDE, GEM]), (None, fable))  # an explicit model is kept
        write(self.sp.NEON_LANE, json.dumps({"groups": {"gemini": {"pausedUntilMs": self.sp._now_ms() + 600_000, "why": "used up"}}}))
        self.assertEqual(self.model(CLAUDE, [CLAUDE, GEM]), (None, CLAUDE))

    def test_model_without_access_leaves_boat_and_other_claude_models_stay(self):
        make_db(self.boat_db, [("a@x.com", None, 1)])
        sonnet = "anthropic/claude-sonnet-5-6"
        mc_boat.mark_claude_model_refused("acct-1", CLAUDE, self.sp._now_ms())
        self.assertEqual(self.model(CLAUDE, [CLAUDE]), (None, CLAUDE))
        self.assertEqual(self.model(CLAUDE, [CLAUDE, GEM]), (GEM, GEM))
        self.assertEqual(self.model(sonnet, [CLAUDE, GEM]), (sonnet, sonnet))
        self.assertEqual(mc_boat.rig_without_login("base", "w", CLAUDE)[0], None)
        self.assertEqual(mc_boat.rig_without_login("base", "w", sonnet)[0], "base")
        self.assertIn("has access to claude-opus-5-6", self.sp.boat_claude_wait(CLAUDE))
        self.assertIsNone(self.sp.boat_claude_wait(sonnet))
        ag = load("mc-autogrind")
        ag.log, ag.NEON_PAUSE = lambda *_: None, os.path.join(self.td, "neon-lane.json")
        ok, why, _ = ag.neon_lane_pick(dict(ag.DEFAULTS, neonModel=CLAUDE, neonModels=[CLAUDE]), False,
                                       anthropic_usage=lambda _m: ((3, 3, None), "ok"))
        self.assertFalse(ok)
        self.assertIn("has access to", why)

    def test_boat_only_job_waits_with_a_note_that_is_no_hold(self):
        self.empty_pool()
        self.assertEqual(self.model(CLAUDE, [CLAUDE], card={"id": "c", "boatOnly": "1"}), (CLAUDE, CLAUDE))
        self.assertEqual(self.model(CLAUDE, [CLAUDE], boat_only=True), (CLAUDE, CLAUDE))  # no card: the start flag counts
        self.assertEqual(self.sp.row_lane_model({"model": CLAUDE, "cwd": "/r", "boatOnly": True}, {"neonModel": CLAUDE, "neonModels": [CLAUDE]}), CLAUDE)
        wait = self.sp.boat_claude_wait(CLAUDE)
        self.assertIn("login:", wait)
        self.assertIsNone(self.sp.boat_claude_wait(None))
        hold = self.sp.lane_hold("vertex", "neon", wait)
        self.assertIn("login:", hold["why"])
        self.assertNotRegex(hold["note"] + hold["ends"], r"(?i)log-?in|sign-?in|credential|token|secret")

    def test_autogrind_lane_closes_although_the_rig_login_has_quota(self):
        self.empty_pool()
        ag = load("mc-autogrind")
        ag.log = lambda *_: None
        ag.NEON_PAUSE = os.path.join(self.td, "neon-lane.json")
        usage = lambda _m: ((3, 3, None), "ok")  # noqa: E731  the rig's own logins
        conf = dict(ag.DEFAULTS, neonModel=CLAUDE, neonModels=[CLAUDE])
        ok, why, _ = ag.neon_lane_pick(dict(conf), False, anthropic_usage=usage)
        self.assertFalse(ok)
        self.assertIn("no working Claude login", why)
        make_db(self.boat_db, [("a@x.com", None, 1)])
        self.assertTrue(ag.neon_lane_pick(dict(conf), False, anthropic_usage=usage)[0])

    def test_moved_start_is_no_try_and_no_live_job(self):
        ag = load("mc-autogrind")
        rows = [{"card": "c1", "pane": f"wB:p{n}", "tsMs": n, "result": "started"} for n in (1, 2, 3, 4)]
        self.assertEqual(ag.history(rows, {})[1], {"c1": 4})
        moved = [json.dumps({"event": "login-moved", "card": "c1", "pane": f"wB:p{n}"}) + "\n" for n in (1, 2, 3)]
        write(mc_boat.BOAT_LEDGER, moved[0])
        self.assertEqual(ag.history(rows[:1], {}), ({}, {}))  # no try and no retry wait
        write(mc_boat.BOAT_LEDGER, "".join(moved))
        self.assertEqual(ag.history(rows, {})[1], {"c1": 2})  # the third move counts, so a loop still reaches the cap
        import mc_spawn_lanes
        self.assertIn(("c1", "wB:p1"), mc_spawn_lanes._moved_panes())


class SpawnDryRun(Base):
    def spawn(self, *extra):
        repo = os.path.join(self.td, "omp-discord-bot")
        if not os.path.isdir(repo):
            subprocess.run(["git", "init", "-q", repo], check=True)
            subprocess.run(["git", "-C", repo, "remote", "add", "origin", "https://github.com/owner/vertex-research-public.git"], check=True)
        task = write(os.path.join(self.td, "t.md"), "# Code task\nFlow: full\nRisk: code\n\n## Acceptance check\n- [ ] done\n")
        herdr = write(os.path.join(self.td, "herdr"), '#!/bin/sh\necho \'{"result":{"panes":[]}}\'\n', 0o755)
        env = dict(os.environ, HOME=self.td, MC_SPAWN_STATE=self.td, MC_SPAWN_HERDR=herdr)
        r = subprocess.run([sys.executable, os.path.join(HERE, "mc-spawn"), "--dry-run", "--boat", "auto", "--cwd", repo, "--label", "j",
                            "--task", task, "--stack", "security", "--model", CLAUDE, *extra], capture_output=True, text=True, env=env, timeout=60)
        return r, json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else {}

    def test_empty_pool_starts_on_the_rig(self):
        make_db(self.boat_db, [("a@x.com", None, 1)])
        r, d = self.spawn()
        self.assertEqual(d.get("mode"), "boat", r.stderr)
        self.empty_pool()
        r, d = self.spawn()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotEqual(d.get("mode"), "boat")
        self.assertIn("Boat has no Claude login", d["boat_route"])
        self.assertIn(CLAUDE, d["omp_args"])
        r, d = self.spawn("--boat-only")  # never the rig, and no refusal: it waits in the queue
        self.assertEqual(r.returncode, 6, r.stderr)
        self.assertIn("no working Claude login", r.stderr)


class Worker(Base):
    """mc-boat-worker when the login disappears between the route and the start."""

    def run_worker(self, *extra, card="c1", refuse=0, refuse_rc=4, omp_says="", model=CLAUDE, stop_fails=0, state="running", **row):
        log = lambda n: os.path.join(self.td, n)  # noqa: E731
        rec = "#!/usr/bin/env python3\nimport json, sys\nopen({!r}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n"
        boat = write(log("boat"), rec.format(log("boat.log")) + "if sys.argv[1] == 'new': print(json.dumps({'id': 'bx_1'}))\n"
                     "elif sys.argv[1] == 'ssh' and 'BOAT_OMP_VERSION=' in sys.argv[-1]: print('BOAT_OMP_VERSION=omp/19.8.6')\n"
                     f"elif sys.argv[1] == 'stop': sys.exit(sum('[\"stop\"' in x for x in open({log('boat.log')!r})) <= {stop_fails})\n"
                     "elif sys.argv[1] == 'billing': print('{\"limits\": {\"billingStatus\": \"active\", \"canStart\": true}}')\n"
                     f"elif sys.argv[1] == 'info': print(json.dumps({{'sandbox': {{'id': 'bx_1', 'state': {state!r}}}}}))\n"
                     f"elif sys.argv[1] == 'ssh' and 'exec omp' in sys.argv[-1]: sys.exit(print({omp_says!r}) or 1)\n"
                     "elif sys.argv[1] == 'ssh' and 'JOB_BRANCH=' in sys.argv[-1]: print('BOAT_PUSH=clean BRANCH=ws/c1 SHA=- DIRTY=0 WHY=')\n", 0o755)
        creds = [{"provider": "anthropic", "credential": {"type": "oauth", "access": "T", "refresh": "R", "accountId": "id1",
                                                          "expires": (time.time() + 9 * 3600) * 1000}}] if omp_says else []
        export = json.dumps({"version": 1, "credentials": creds})
        mc = write(log("mc"), rec.format(log("mc.log")), 0o755)
        spawn = write(log("mc-spawn"), rec.format(log("spawn.log")) +
                      f"sys.exit({refuse_rc} if sum(1 for _ in open({log('spawn.log')!r})) <= {refuse} else 0)\n", 0o755)
        omp = write(log("omp"), "#!/usr/bin/env python3\nimport sys\nif '--version' in sys.argv: print('omp/19.8.6')\n"
                    f"elif 'export' in sys.argv: print({export!r})\n", 0o755)
        write(log("spawned.jsonl"), json.dumps({"pane": "wB:p1", "card": card, "mode": "boat", "label": "lbl", "cwd": "/repo", "stack": "discord", **row}) + "\n")
        files = [write(log(n), "x\n") for n in ("t.md", "a.tar.gz", "gh.yml")]
        env = dict(os.environ, HOME=self.td, MC_SPAWN_STATE=self.td, MC_BOAT_BRIDGE_OFF="1", MC_BOAT_CLAUDE_OMP=omp, MC_BOAT_OMP_BIN=omp,
                   MC_SPAWN_MC=mc, MC_SPAWN_BIN=spawn)
        r = subprocess.run([sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "n", "--task", files[0], "--card", card,
                            "--pane", "wB:p1", "--auth-tar", files[1], "--gh-hosts", files[2], "--boat-bin", boat, "--base-branch", "main",
                            "--ledger", log("boat-sandboxes.jsonl"), "--model", model, *extra], capture_output=True, text=True, env=env, timeout=60)
        lines = lambda n: [json.loads(x) for x in read(log(n)).splitlines()] if os.path.exists(log(n)) else []  # noqa: E731
        return r, lines

    def check_moved(self, r, lines):
        self.assertEqual(r.returncode, 75, r.stderr + r.stdout)
        self.assertFalse([c for c in lines("mc.log") if c[0] == "receipt"], "a missing login is no failed job")
        self.assertEqual([e for e in lines("boat-sandboxes.jsonl") if e["event"] == "login-moved"][0]["pane"], "wB:p1")
        cmd = lines("spawn.log")
        self.assertEqual(len(cmd), 1)
        self.assertIsNotNone(mc_boat.boat_claude_login_down())  # the next Claude job does not go to Boat
        for flag, val in (("--label", "lbl"), ("--cwd", "/repo"), ("--card", "c1"), ("--stack", "discord"), ("--model", CLAUDE), ("--base", "origin/main")):
            self.assertEqual(cmd[0][cmd[0].index(flag) + 1], val)
        return cmd[0]

    def test_empty_pool_restarts_before_a_sandbox_exists(self):
        self.empty_pool()
        r, lines = self.run_worker(isolateProfile="autogrind", noWorktree=True)
        cmd = self.check_moved(r, lines)
        self.assertEqual(lines("boat.log"), [])
        self.assertEqual(cmd[cmd.index("--boat") + 1], "off")  # named, so the job cannot come back to Boat
        need = cmd[cmd.index("--rig-need") + 1]
        self.assertIsNotNone(mc_boat.named_rig_need(need))
        import mc_mac
        self.assertIsNone(mc_mac._hardware_reason("", {"id": "c1"}, need, False))  # the Mac uses the logins of the rig
        self.assertEqual(cmd[cmd.index("--isolate") + 1], "autogrind")  # an unattended job stays isolated
        self.assertIn("--no-worktree", cmd)

    def test_refused_restart_goes_to_the_queue_else_the_card_says_so(self):
        self.empty_pool()
        r, lines = self.run_worker(refuse=1)
        self.assertEqual([("--queue" in c) for c in lines("spawn.log")], [False, True])
        sets = lambda: [c for c in lines("mc.log") if c[0] == "set"]  # noqa: E731
        self.assertEqual(sets(), [])
        r, lines = self.run_worker(refuse=9)
        self.assertEqual(sets()[0][:3], ["set", "c1", "planned"])
        os.unlink(os.path.join(self.td, "spawn.log"))
        self.run_worker(refuse=1, refuse_rc=1)  # exit 1 can leave a tab: no second start
        self.assertEqual(len(lines("spawn.log")), 1)
        self.assertEqual(len(sets()), 2)
        self.assertNotRegex(sets()[0][3], r"(?i)log-?in|sign-?in|credential|token|secret")

    def test_boat_only_job_goes_back_to_the_queue_not_to_the_rig(self):
        self.empty_pool()
        r, lines = self.run_worker("--boat-only")
        cmd = self.check_moved(r, lines)
        self.assertIn("--boat-only", cmd)
        self.assertNotIn("--rig-need", cmd)

    def test_login_that_ends_during_the_start_restarts_and_stops_the_sandbox(self):
        make_db(self.boat_db, [("a@x.com", None, 1)])  # enabled in the metadata, but the export has no login
        now = int(time.time() * 1000)
        mc_boat.pause_boat_claude(now + 3 * 86400_000, "every Anthropic account used up: x", now)
        r, lines = self.run_worker()
        self.check_moved(r, lines)
        self.assertIn("new", [c[0] for c in lines("boat.log")])
        self.assertIn("stopped", [e["event"] for e in lines("boat-sandboxes.jsonl")])

    def test_model_the_login_cannot_use_starts_on_the_rig(self):
        """The 404 of 2026-12-28 after the MCP lines of the repo (cards vertex-ticket-option-step-exchange, gr-emails-live-check)."""
        make_db(self.boat_db, [("a@x.com", None, 1)])
        r, lines = self.run_worker("--no-mc-bridge", omp_says=MCP_NOISE + API_404)
        self.assertEqual(r.returncode, 75, r.stderr + r.stdout)
        self.assertFalse([c for c in lines("mc.log") if c[0] == "receipt"])
        cmd, = lines("spawn.log")
        for flag, val in (("--boat", "off"), ("--model", CLAUDE), ("--card", "c1")):
            self.assertEqual(cmd[cmd.index(flag) + 1], val)
        events = [e["event"] for e in lines("boat-sandboxes.jsonl")]
        self.assertLess(events.index("stopped"), events.index("start-moved"))  # no second copy of the job runs
        self.assertEqual(events.count("stopped"), 1)
        self.assertIn(("c1", "wB:p1"), mc_boat.moved_panes())
        self.assertIn("404 not_found_error (model: claude-opus-5-6)", [c for c in lines("mc.log") if c[0] == "status"][0][2])
        self.assertIsNone(mc_boat.boat_claude_login_down())  # other Claude models stay on Boat
        self.assertIsNotNone(mc_boat.boat_claude_login_down(model=CLAUDE))
        # A job that was already on its way to Boat leaves before a sandbox exists, and Boat stays open for other models.
        os.unlink(os.path.join(self.td, "boat.log"))
        r, lines = self.run_worker("--no-mc-bridge", omp_says=API_404)
        self.assertEqual((r.returncode, lines("boat.log"), len(lines("spawn.log"))), (75, [], 2), r.stderr)
        self.assertFalse(os.path.exists(mc_boat.BOAT_LOGIN_FAILED))

    def test_two_jobs_at_the_same_time_give_one_alert(self):
        """The second job passed the first check before the first job recorded the refusal."""
        make_db(self.boat_db, [("a@x.com", None, 1)])
        now = int(time.time() * 1000)
        mc_boat.mark_claude_model_refused("acct-1", CLAUDE, now)
        w, alerts = load("mc-boat-worker"), []
        args = mock.Mock(model=CLAUDE, card="c1", pane="wB:p1", ledger=mc_boat.BOAT_LEDGER)
        with mock.patch.object(w, "_alert", alerts.append), mock.patch.object(w, "_start_again", return_value=75), \
                mock.patch.object(w, "mc_boat", mc_boat), contextlib.redirect_stderr(None):
            self.assertEqual(w._leave_boat_no_claude_login(args, "x", mc_boat.ClaudeModelRefusedError("x")), 75)
        self.assertEqual(alerts, [])
        self.assertNotIn(mc_boat.NO_LOGIN_NOW, mc_boat.refused_claude_accounts(CLAUDE, now))

    def test_boat_only_job_waits_for_a_login_with_the_model(self):
        make_db(self.boat_db, [("a@x.com", None, 1)])
        r, lines = self.run_worker("--no-mc-bridge", "--boat-only", omp_says=API_404)
        cmd, = lines("spawn.log")
        self.assertIn("--boat-only", cmd)
        self.assertNotIn("--rig-need", cmd)

    def test_second_login_that_cannot_run_now_moves_only_this_model(self):
        make_db(self.boat_db, [("a@x.com", None, 1), ("b@x.com", None, 1)])
        mc_boat.mark_claude_model_refused(mc_boat.claude_account_key("id1"), CLAUDE, int(time.time() * 1000))
        self.assertIsNone(mc_boat.boat_claude_login_down(model=CLAUDE))  # the metadata shows a second login, the export has none
        for extra in ((), ("--boat-only",)):  # the boat-only job then waits in the mc-spawn queue
            r, lines = self.run_worker("--no-mc-bridge", *extra, omp_says="never runs")
            self.assertEqual(r.returncode, 75, r.stderr)
            self.assertIsNotNone(mc_boat.boat_claude_login_down(model=CLAUDE))
            self.assertIsNone(mc_boat.boat_claude_login_down())
        self.assertEqual([c[0] for c in lines("boat.log")].count("new"), 1)  # no second try
        now = int(time.time() * 1000)  # the second login can be free again soon, so this state ends after an hour
        self.assertIsNone(mc_boat.boat_claude_login_down(now + 3601_000, CLAUDE))
        self.assertIn(mc_boat.claude_account_key("id1"), mc_boat.refused_claude_accounts(CLAUDE, now + 3601_000))
        make_db(self.boat_db, [("a@x.com", None, 1), ("b@x.com", EXPIRED, 1)])  # its failed refresh disabled the second login
        mc_boat.mark_claude_model_refused(mc_boat.NO_LOGIN_NOW, CLAUDE, now)
        self.assertIsNotNone(mc_boat.boat_claude_login_down(now + 3601_000, CLAUDE))  # the only enabled login refused the model
        make_db(self.boat_db, [("a@x.com", None, 1), ("b@x.com", None, 9)])
        self.assertIsNone(mc_boat.boat_claude_login_down(now + 3601_000, CLAUDE))  # it signed in again
        self.assertFalse([c for c in lines("mc.log") if c[0] == "receipt"])

    def test_three_other_errors_in_a_row_stop_claude_on_boat(self):
        make_db(self.boat_db, [("a@x.com", None, 1)])
        for n in range(3):
            self.assertIsNone(mc_boat.boat_claude_login_down())
            r, lines = self.run_worker("--no-mc-bridge", omp_says='401 {"type":"error","error":{"type":"authentication_error","message":"revoked"}}')
            self.assertEqual((r.returncode, len(lines("spawn.log"))), (75, n + 1), r.stderr)
        self.assertIn("401 authentication_error (revoked)", mc_boat.boat_claude_login_down())

    def test_sandbox_that_does_not_stop_starts_no_second_copy(self):
        make_db(self.boat_db, [("a@x.com", None, 1)])
        r, lines = self.run_worker("--no-mc-bridge", omp_says=API_404, stop_fails=2)
        self.assertEqual(lines("spawn.log"), [])
        self.assertEqual([c[:3] for c in lines("mc.log") if c[0] == "receipt"], [["receipt", "c1", "failed"]])
        self.assertEqual([c[0] for c in lines("boat.log")].count("stop"), 2)
        os.unlink(os.path.join(self.td, "boat.log"))
        mc_boat.clear_boat_login_failed()
        r, lines = self.run_worker("--no-mc-bridge", omp_says=API_404, stop_fails=1)
        self.assertEqual((r.returncode, len(lines("spawn.log"))), (75, 1), r.stderr)
        mc_boat.clear_boat_login_failed()
        r, lines = self.run_worker("--no-mc-bridge", omp_says=API_404, stop_fails=9, state="archived")  # it did stop
        self.assertEqual((r.returncode, len(lines("spawn.log"))), (75, 2), r.stderr)

    def test_claude_limit_keeps_its_receipt_and_lane_pause(self):
        make_db(self.boat_db, [("a@x.com", None, 1)])
        r, lines = self.run_worker("--no-mc-bridge", omp_says='429 {"type":"error","error":{"type":"rate_limit_error","message":"usage limit reached"}}')
        self.assertEqual(lines("spawn.log"), [])
        self.assertEqual([c[:3] for c in lines("mc.log") if c[0] == "receipt"], [["receipt", "c1", "failed"]])
        self.assertFalse(mc_boat.boat_claude_open(int(time.time() * 1000))[0])


API_404 = ('404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-opus-5-6"},"request_id":"req_1"}\n'
           'Connection to 84.32.64.169 closed.\n{"error":"ssh command exited with status exit status: 1","event":"error"}\n')
MCP_NOISE = "".join(f"[10593] Discovering OAuth server configuration... {n}\n" for n in range(25))
SONNET = "anthropic/claude-sonnet-5-6"


class ModelRefused(Base):
    """Card boat-exit-at-start-1228: the login works, but the API answers 404 for the model of the job."""

    def test_only_an_early_404_for_the_model_of_the_job_counts(self):
        refused = mc_boat.claude_model_refused
        self.assertTrue(refused(35, MCP_NOISE + API_404, CLAUDE))
        self.assertTrue(refused(5, API_404, CLAUDE + ":high"))
        for elapsed, out, model in ((900, API_404, CLAUDE), (5, API_404, SONNET), (5, API_404, GEM), (5, "bye", CLAUDE),
                                    (5, API_404.replace("model: claude-opus-5-6", "No thread state was found"), CLAUDE)):
            self.assertFalse(refused(elapsed, out, model), (elapsed, out, model))

    def test_the_cause_names_the_error_before_the_noise(self):
        kind, cause = mc_boat.classify_no_receipt(35, MCP_NOISE + API_404)
        self.assertEqual(kind, "fast")
        self.assertIn("error: 404 not_found_error (model: claude-opus-5-6)", cause)
        self.assertIn("error: No API key", mc_boat.classify_no_receipt(5, "error: No API key found for x\nConnection closed.")[1])
        self.assertNotIn("; error", mc_boat.classify_no_receipt(900, "Error: a test of the job failed")[1])
        self.assertNotIn("; error", mc_boat.classify_no_receipt(5, "bye")[1])
        self.assertNotIn("; error", mc_boat.classify_no_receipt(5, '404 {"type":"error" broken}')[1])

    def test_only_this_model_leaves_boat_and_only_for_a_day(self):
        make_db(self.boat_db, [("a@x.com", None, 1), ("b@x.com", EXPIRED, 1)])
        now, down = int(time.time() * 1000), mc_boat.boat_claude_login_down
        day = 86400_000
        self.assertTrue(mc_boat.mark_claude_model_refused("acct-1", CLAUDE, now))
        for later in (1, 3601_000, day - 1):  # card boat-404-recurs: an hour later the next job lost its start again
            self.assertIn("has access to claude-opus-5-6", down(now + later, CLAUDE))
            self.assertIsNone(down(now + later, SONNET))
            self.assertIsNone(down(now + later))
        self.assertIsNone(down(now + day, CLAUDE))  # one start tries again
        self.assertTrue(mc_boat.mark_claude_model_refused("acct-1", CLAUDE, now + day))  # the owner is told once a day
        self.assertFalse(mc_boat.mark_claude_model_refused("acct-1", CLAUDE, now + day + 1))
        mc_boat.clear_boat_login_failed()
        make_db(self.boat_db, [("a@x.com", None, 1), ("b@x.com", None, 2)])
        mc_boat.mark_claude_model_refused("acct-1", CLAUDE, now)
        self.assertIsNone(down(now + 1, CLAUDE))  # the second login can have the model
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1), ("b@x.com", None, 2)])
        self.assertIsNone(down(now + 1, CLAUDE))  # also after the first one ended
        make_db(self.boat_db, [("a@x.com", None, 1), ("b@x.com", None, 2)])
        mc_boat.mark_claude_model_refused("acct-2", CLAUDE, now + 2 * 3600_000)  # hours after the first login
        self.assertIsNotNone(down(now + 2 * 3600_000 + 1, CLAUDE))
        make_db(self.boat_db, [("a@x.com", None, 1), ("b@x.com", None, 2), ("c@x.com", None, 3)])
        self.assertIsNone(down(now + 2 * 3600_000 + 1, CLAUDE))  # nobody tested a login that was added by hand
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1), ("b@x.com", EXPIRED, 2), ("c@x.com", None, 3)])
        self.assertIsNone(down(now + 2 * 3600_000 + 1, CLAUDE))  # also when it replaced the others
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1), ("b@x.com", None, 2)])
        self.assertIsNotNone(down(now + 2 * 3600_000 + 1, CLAUDE))
        self.assertNotIn("x.com", read(mc_boat.BOAT_MODEL_REFUSED))  # no email in the file
        st = json.loads(read(mc_boat.BOAT_MODEL_REFUSED))
        write(mc_boat.BOAT_MODEL_REFUSED, json.dumps({k: st[k] for k in ("refused", "told")}))
        self.assertIsNotNone(down(now + 2 * 3600_000 + 1, CLAUDE))  # a file from before this field still counts
        mc_boat.clear_boat_login_failed()  # a new sign-in
        self.assertIsNone(down(now + 2 * 3600_000 + 1, CLAUDE))
        os.unlink(self.boat_db)
        mc_boat.mark_claude_model_refused("acct-1", CLAUDE, now)
        self.assertIsNone(down(now + 1, CLAUDE))  # not readable: a second login can exist, the next start finds out
        write(mc_boat.BOAT_MODEL_REFUSED, "[1]")
        self.assertIsNone(down(now, CLAUDE))

    def test_the_next_start_takes_the_login_that_has_the_model(self):
        now = int(time.time() * 1000)
        cred = lambda n: {"provider": "anthropic", "credential": {  # noqa: E731
            "type": "oauth", "access": f"T{n}", "refresh": "R", "accountId": f"id{n}", "expires": now + 9 * 3600_000}}
        export = json.dumps({"version": 1, "credentials": [cred(1), cred(2)]})
        run = lambda cmd, **_: subprocess.CompletedProcess(cmd, 0 if "export" in cmd else 1, export, "")  # noqa: E731
        access = lambda model: json.loads(mc_boat.build_claude_bundle(  # noqa: E731
            3600, omp_bin="omp", run=run, model=model))["credentials"][0]["credential"]["access"]
        self.assertEqual(access(CLAUDE), "T1")
        mc_boat.mark_claude_model_refused(mc_boat.claude_account_key("id1"), CLAUDE, now)
        self.assertEqual((access(CLAUDE), access(SONNET)), ("T2", "T1"))
        mc_boat.mark_claude_model_refused(mc_boat.claude_account_key("id2"), CLAUDE, now)
        with self.assertRaisesRegex(mc_boat.ClaudeLoginError, "#1 has no access to claude-opus-5-6"):
            access(CLAUDE)

    def test_refused_login_and_a_second_one_that_cannot_run_now(self):
        """Not "every login is used up" and not "no login": the first login still runs Sonnet."""
        now, hour = int(time.time() * 1000), 3600_000
        mc_boat.mark_claude_model_refused(mc_boat.claude_account_key("id1"), CLAUDE, now)
        key2 = mc_boat.claude_account_key("id2")
        for name, left, live, used in (("used up", 9, {}, {key2: now + 72 * hour}), ("busy", 0, {key2: 1}, {}), ("refresh fails", 0, {}, {})):
            creds = [{"provider": "anthropic", "credential": {"type": "oauth", "access": f"T{n}", "refresh": "R", "accountId": f"id{n}",
                                                              "expires": now + h * hour}} for n, h in ((1, 9), (2, left))]
            run = lambda cmd, **_: subprocess.CompletedProcess(  # noqa: E731
                cmd, 0 if "export" in cmd else 1, json.dumps({"version": 1, "credentials": creds}), "")
            with self.subTest(name), mock.patch.object(mc_boat, "live_claude_by_account", return_value=live), \
                    mock.patch.object(mc_boat, "_claude_used_up", return_value=used):
                with self.assertRaises(mc_boat.ClaudeModelRefusedError):
                    mc_boat.build_claude_bundle(3600, omp_bin="omp", run=run, model=CLAUDE)
                self.assertIn(b"T1", mc_boat.build_claude_bundle(3600, omp_bin="omp", run=run, model=SONNET))


class OldPane(Base):
    """Card boat-404-recurs: mc-autoclear reads the ledgers itself (the rule R3 is in its own self-test)."""

    def test_a_queued_card_is_not_set_to_running_by_its_old_pane(self):
        web = os.path.join(self.td, "web")
        os.makedirs(os.path.join(web, "chief", "receipts"))
        cards = ("left-boat", "left-mac", "works")
        write(os.path.join(web, "chief", "items.json"), json.dumps({"items": [
            {"id": c, "t": c, "s": "planned", "job": f"wB:{c}", "n": "x", "area": "x", "changed": "2026-01-01 00:00"} for c in cards]}))
        write(os.path.join(web, "chief", "running.json"), json.dumps({"jobsOk": True, "jobs": [
            {"id": f"wB:{c}", "tabLabel": c, "status": "working"} for c in cards]}))
        for name, event, card in (("boat-sandboxes.jsonl", "start-moved", "left-boat"), ("mac-jobs.jsonl", "moved", "left-mac")):
            write(os.path.join(self.td, name), json.dumps({"event": event, "card": card, "pane": f"wB:{card}"}) + "\n")
        bins = os.path.join(self.td, "bin")
        os.makedirs(bins)
        for name in ("herdr", "boat", "systemctl", "ssh", "mc"):
            write(os.path.join(bins, name), "#!/bin/sh\nexit 1\n", 0o755)
        env = dict(os.environ, HOME=self.td, REPORTS_WEB_DIR=web, MC_SPAWN_STATE=self.td, PATH=f"{bins}:{os.environ['PATH']}")
        r = subprocess.run([sys.executable, os.path.join(HERE, "..", "kit", "bin", "mc-autoclear"), "--dry-run"],
                           capture_output=True, text=True, env=env, timeout=120)
        self.assertEqual([c for c in cards if f"R3 job working: mc set {c} running" in r.stdout], ["works"], r.stdout[-2000:] + r.stderr[-2000:])


NOW = 1798387200  # 2026-12-27 11:00 New York time


class Watch(Base):
    def setUp(self):
        super().setUp()
        self.w = load("claude-login-watch")
        self.posts, self.closed, self.runs, self.asks = [], [], [], {"sets": [], "closed": []}
        self.text = {"rig": "", "boat": ""}
        for name, val in (("HOME", self.td), ("STATE_DIR", self.td), ("bot", self.bot), ("load_asks", lambda: self.asks),
                          ("usage_text", lambda t: self.text[t]), ("start_run", lambda k: self.runs.append(k))):
            p = mock.patch.object(self.w, name, val)
            p.start()
            self.addCleanup(p.stop)
        self.st, self.lose_reply = {}, False
        make_db(self.rig_db, [("a@x.com", None, 1), ("b@x.com", None, 1)])
        make_db(self.boat_db, [("a@x.com", None, 1)])

    def bot(self, path, body):
        if path == "/asks/close":
            self.closed += body["setIds"]
            return {"ok": True}
        self.posts.append(body["text"])
        n = len(self.posts)
        q = json.loads(body["text"].split("```ask\n")[1].split("\n```")[0])["questions"]
        # As the real bot: the reply names the text message; the menu is another message, known only in asks.json.
        self.asks["sets"].append({"setId": f"s{n}", "messageIds": {"0": f"menu{n}"}, "answerIds": [f"text{n}"], "questions": q,
                                  "createdAt": self.now * 1000})
        if self.lose_reply:
            raise TimeoutError
        return {"ok": True, "id": f"text{n}", "url": f"u{n}"}

    def tick(self, now=NOW, force=False):
        self.now = now
        self.w._tick(self.st, now, force, lambda: None)
        return len(self.posts)

    def answer(self, *options):
        s = self.asks["sets"].pop()
        self.asks["closed"].append({**s, "answered": True, "answers": {"q": list(options)}, "closedAt": 0})

    def relogin(self, left):
        self.text["rig"] = f"  ▲ a@x.com · Jeff Ward — re-login within {left} (refresh token expires)\n"
        self.st["readAt"] = 0

    def test_parses_the_usage_lines(self):
        self.assertEqual(self.w.parse_relogin(
            "  ● a@x.com · plan: Max 20x\n  ▲ A@x.com · Jeff — re-login within 2d11h (refresh token expires)\n"
            "  ▲ b@x.com · B's Org — refresh token expired; re-login now\n"), {"a@x.com": 2 * 86400 + 11 * 3600, "b@x.com": 0})

    def test_warns_at_least_three_days_ahead_once_per_login(self):
        self.relogin("5d2h")
        self.assertEqual(self.tick(), 0)
        self.relogin("3d23h")
        self.assertEqual(self.tick(), 1)
        self.assertIn("a@x.com", self.posts[0])
        self.assertIn("the rig", self.posts[0])
        self.assertIn("Dec 31", self.posts[0])
        for n in range(1, 5):  # an open menu is never repeated, also after new usage reads
            self.assertEqual(self.tick(NOW + n * 6 * 3600), 1)
        self.answer(self.w.LATER)
        self.assertEqual(self.tick(NOW + 86400), 1)
        self.assertEqual(self.tick(NOW + 86400 + 60), 1)  # "tomorrow" holds on every tick until then
        self.assertEqual(self.tick(NOW + 2 * 86400 + 60), 2)  # one reminder a day later

    def test_gone_login_asks_at_once_but_not_at_night(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1), ("off@x.com", "disabled by user", 1)])
        self.assertEqual(self.tick(NOW - 4 * 3600), 0)  # 07:00
        self.assertEqual(self.tick(), 1)  # one request: a login disabled on purpose is none
        self.assertIn("has expired", self.posts[0])
        self.assertIn("for Boat", self.posts[0])

    def test_another_open_request_for_the_same_login_counts(self):
        self.relogin("2d11h")
        self.asks["sets"].append({"setId": "x", "messageIds": {"0": "99"}, "questions": [
            {"id": "rig-claude-renew", "question": "Your rig's own a Claude login expires Tue. Finish the Boat sign-in first."}]})
        self.assertEqual(self.tick(), 0)
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
        self.assertEqual(self.tick(), 1)  # that menu is for the rig, so the Boat login still gets its own
        self.assertIn("for Boat", self.posts[0])

    def test_button_starts_one_sign_in_and_the_result_ends_the_request(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
        self.tick()
        self.tick(NOW + 60)
        self.assertEqual(self.runs, [])  # nothing starts before the owner's press
        self.answer(self.w.START)
        self.tick(NOW + 120)
        self.tick(NOW + 180)
        self.assertEqual(self.runs, ["boat:a@x.com"])
        write(self.w.result_file("boat:a@x.com"), '{"ok": false}')
        self.assertEqual(self.tick(NOW + 500), 2)  # missed: one new button
        self.answer(self.w.START)
        self.tick(NOW + 560)
        self.assertEqual(self.runs, ["boat:a@x.com"] * 2)
        make_db(self.boat_db, [("a@x.com", None, 9)])
        write(self.w.result_file("boat:a@x.com"), '{"ok": true}')
        self.assertEqual(self.tick(NOW + 700), 2)
        self.assertEqual(self.st["logins"], {})

    def test_typed_words_beside_the_button(self):
        for words, runs in (("Other: start it, I am at my desk", 1), ("Other: yes, send it today, I am back", 1), ("Other: start it, but not today", 0), ("Other: the first, after dinner", 0)):
            with self.subTest(words):
                self.setUp()
                make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
                self.tick()
                self.answer(self.w.START, words)
                self.tick(NOW + 60)
                self.assertEqual(len(self.runs), runs)

    def test_renewed_another_way_closes_the_menu(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
        self.tick()
        make_db(self.boat_db, [("a@x.com", None, 9)])
        self.tick(NOW + 60)
        self.assertEqual(self.closed, ["s1"])

    def test_missed_sign_in_asks_again_although_the_bot_reports_the_expired_form(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
        self.tick()
        self.answer(self.w.START)
        self.tick(NOW + 60)
        self.asks["sets"].append({"setId": "e", "questions": [{"id": "expired-claude-code", "question":
                                  'The secret form "Claude code for Boat - a@x.com" expired. Do you still want to give this secret?'}]})
        write(self.w.result_file("boat:a@x.com"), '{"ok": false}')
        self.assertEqual(self.tick(NOW + 400), 2)

    def test_reaction_on_the_menu_counts_as_an_answer(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
        self.tick()
        self.tick(NOW + 60)
        self.asks["sets"][0]["answered"] = True  # the bot keeps such a set in `sets`
        self.assertEqual(self.tick(NOW + 120), 1)
        self.assertEqual(self.closed, ["s1"])
        self.asks["sets"].clear()
        self.assertEqual(self.tick(NOW + 86400 + 180), 2)

    def test_cancelled_menu_waits_a_day(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
        self.tick()
        self.tick(NOW + 60)
        self.asks["closed"].append({**self.asks["sets"].pop(), "answered": True, "cancelled": True})
        for n in range(2, 6):
            self.assertEqual(self.tick(NOW + n * 60), 1)
        self.assertEqual(self.tick(NOW + 86400 + 180), 2)

    def test_failed_read_and_lost_reply_give_no_second_menu(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
        self.lose_reply = True
        with self.assertRaises(TimeoutError):
            self.tick()
        with mock.patch.object(mc_boat, "claude_login_rows", return_value=None):
            self.assertEqual(self.tick(NOW + 60), 1)
        self.assertEqual(self.tick(NOW + 120), 1)
        self.answer(self.w.START)
        self.tick(NOW + 180)
        self.assertEqual(self.runs, ["boat:a@x.com"])
        self.assertEqual(self.closed, [])

    def test_unrecorded_post_waits_before_the_next_try(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1)])
        self.tick()
        self.asks["sets"].clear()  # the bot has not written its record yet
        self.assertEqual(self.tick(NOW + 60), 1)
        self.assertEqual(self.tick(NOW + 660), 2)

    def test_two_logins_sign_in_one_after_the_other(self):
        make_db(self.boat_db, [("a@x.com", EXPIRED, 1), ("b@x.com", EXPIRED, 1)])
        self.assertEqual(self.tick(), 2)
        self.tick(NOW + 60)
        self.answer(self.w.START)
        self.answer(self.w.START)
        self.tick(NOW + 120)
        self.assertEqual(len(self.runs), 1)
        write(self.w.result_file(self.runs[0]), '{"ok": false}')
        self.tick(NOW + 300)
        self.assertEqual(sorted(self.runs), ["boat:a@x.com", "boat:b@x.com"])


class SignIn(Base):
    """run(): the code goes from the form's file to OMP's terminal and nowhere else."""

    def sign_in(self, omp_body, code="CODE-123#st", email="a@x.com", cause=EXPIRED):
        w = load("claude-login-watch")
        omp = write(os.path.join(self.td, "omp"), "#!/usr/bin/env python3\nimport os, sqlite3, sys, time\n"
                    "assert not os.environ.get('DISPLAY')\n"
                    "print('Open:\\nhttps://claude.ai/oauth/authorize?client_id=x&state=y&code=true\\nPaste: ', flush=True)\n" + omp_body, 0o755)
        posts = []

        def bot(path, body):
            posts.append(body)
            if path == "/secret-drop" and code:
                write(body["dest"], code + "\n", 0o600)
            return {"ok": True}
        make_db(self.boat_db, [("a@x.com", cause, 1)])
        with mock.patch.multiple(w, HOME=self.td, STATE_DIR=self.td, CODE_DIR=os.path.join(self.td, "code"), OMP=omp, bot=bot):
            out = write(os.path.join(self.td, "out"), "")
            with open(out, "w") as f, contextlib.redirect_stdout(f):
                rc = w.run(f"boat:{email}", limit_s=5)
            result = read(w.result_file(f"boat:{email}"))
        self.assertEqual(os.listdir(os.path.join(self.td, "code")), [])  # the code file is gone
        self.assertNotIn("CODE-123", json.dumps(posts) + read(out) + result)
        return rc, posts

    GOOD = ("code = input()\nassert code == 'CODE-123#st', 'bad'\ncon = sqlite3.connect({db!r})\n"
            "con.execute(\"UPDATE auth_credentials SET disabled_cause = NULL, identity_key = ?, updated_at = ?\", ('email:{who}|org:o', int(time.time())))\n"
            "con.commit()\n")

    def test_good_code_signs_in_and_reopens_boat(self):
        now = int(time.time() * 1000)
        mc_boat.mark_boat_login_failed("login: Claude token refresh failed", now)
        rc, posts = self.sign_in(self.GOOD.format(db=self.boat_db, who="a@x.com"))
        self.assertEqual(rc, 0, posts)
        self.assertIn("https://claude.ai/oauth/authorize?client_id=x&state=y&code=true>", posts[1]["text"])
        self.assertIn("account a@x.com", posts[1]["text"])
        self.assertIn("signed in again", posts[-1]["text"])
        self.assertIsNone(mc_boat.boat_claude_login_down())

    def test_wrong_account_no_code_and_refused_code_are_reported(self):
        rc, posts = self.sign_in(self.GOOD.format(db=self.boat_db, who="z@x.com"))
        self.assertEqual(rc, 1)
        self.assertIn("you signed in with z@x.com", posts[-1]["text"])
        rc, posts = self.sign_in("time.sleep(1); sys.exit(1)\n", code=None)
        self.assertEqual(rc, 1)
        self.assertIn("no code came", posts[-1]["text"])
        rc, posts = self.sign_in("input(); sys.exit(1)\n")
        self.assertEqual(rc, 1)
        self.assertIn("did not accept", posts[-1]["text"])
        rc, posts = self.sign_in("input()\n", cause=None)  # OMP ends well, but the old login is still the stored one
        self.assertEqual(rc, 1)
        self.assertIn("stored no new login", posts[-1]["text"])


if __name__ == "__main__":
    unittest.main()
