#!/usr/bin/env python3
"""Card boat-out-of-hours-rig-fallback (owner 2026-12-27): when Boat has no paid time left, a job starts on the rig and
gets no failed receipt. Fakes stand in for Boat, mc and Herdr; no live state is read or written."""
import contextlib
import importlib.machinery
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..", "kit", "bin")]
_STATE = tempfile.TemporaryDirectory()
os.environ.update(MC_SPAWN_STATE=_STATE.name, MC_SPAWN_POST_URL="http://127.0.0.1:1/noop", MC_GITLAB_GATED_API="off",
                  MC_BOAT_BILLING_CHECK="0")
import mc_boat  # noqa: E402
import mc_ci_fallback as ci  # noqa: E402
import mc_mac  # noqa: E402

GEM = "antigravity-cli/gemini-4-neon"
PERIOD_END = "2099-01-22T00:22:09.000Z"
# The fields of the real `boat billing --json` answer of 2026-12-27 (grace period: depleted, but starts still work).
GRACE = {"event": "billing.status", "limits": {"billingStatus": "depleted", "blockedReason": None, "canStart": True,
                                               "startBlockedReason": None, "subscriptionCurrentPeriodEnd": PERIOD_END}}
OVER = {"event": "billing.status", "limits": {**GRACE["limits"], "canStart": False, "startBlockedReason": "billing_required"}}
# The documented error (https://docs.boat.dev/api/v1, https://docs.boat.dev/limits): status 402, code billing_required.
REFUSED = json.dumps({"ok": False, "type": "sandbox.error", "status": 402, "code": "billing_required",
                      "message": "Your included time is used and your wallet is empty."})


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), os.path.join(HERE, name))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


def write(path, text, mode=0o644):
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(path, mode)
    return path


class Detect(unittest.TestCase):
    def test_billing_status_and_error_text(self):
        self.assertFalse(mc_boat.parse_boat_billing(GRACE)["depleted"])  # the grace period still starts sandboxes
        self.assertTrue(mc_boat.parse_boat_billing(OVER)["depleted"])
        unknown = {"limits": {"billingStatus": "active", "canStart": False, "startBlockedReason": "billing_required"}}
        self.assertTrue(mc_boat.parse_boat_billing(unknown)["depleted"])
        full = {"limits": {"billingStatus": "active", "canStart": False, "startBlockedReason": "rate_limited"}}
        self.assertFalse(mc_boat.parse_boat_billing(full)["depleted"])  # a full start limit is no billing stop
        full["limits"]["billingStatus"] = "depleted"  # also in the grace period
        self.assertFalse(mc_boat.parse_boat_billing(full)["depleted"])
        full["limits"]["startBlockedReason"] = "a_new_word"  # an unknown reason with no paid time is a billing stop
        self.assertTrue(mc_boat.parse_boat_billing(full)["depleted"])
        self.assertTrue(mc_boat.is_usage_depleted_error(REFUSED))
        for other in ("429 rate_limited", "503 no_ready_machine", "402 team_member_cap_reached", ""):
            self.assertFalse(mc_boat.is_usage_depleted_error(other), other)

    def test_text_without_a_code_asks_boat_billing(self):
        for billing, want in ((OVER, True), (GRACE, False), (None, False)):
            info = mc_boat.parse_boat_billing(billing)
            with mock.patch.object(mc_boat, "fetch_boat_billing", return_value=info):
                self.assertEqual(mc_boat.boat_new_billing_refusal("Error: cannot create"), (want, info))
                self.assertEqual(mc_boat.boat_new_billing_refusal(REFUSED), (True, info))

    def test_sandbox_stop_counts_only_with_no_paid_time_and_a_stopped_sandbox(self):
        over, grace = mc_boat.parse_boat_billing(OVER), mc_boat.parse_boat_billing(GRACE)
        for billing, states, want in (
                ([over], ["archived"], over), ([over] * 2, ["running", "stopping"], over),
                ([None, over], ["archived"] * 2, over),  # one failed billing answer
                ([grace, over], ["archived"] * 2, over),  # the sandbox stopped before the billing status changed
                ([grace], ["running"], None),  # a normal job error: no wait
                ([over] * 3, ["running"] * 3, None), ([over] * 3, [None] * 3, None), ([grace] * 3, ["archived"] * 3, None)):
            with mock.patch.object(mc_boat, "fetch_boat_billing", side_effect=billing), \
                    mock.patch.object(mc_boat, "boat_sandbox_state", side_effect=states):
                self.assertEqual(mc_boat.stopped_for_billing("bx_1", wait_s=0), want, states)

    def test_boat_closes_one_time_limit_before_the_grace_period_ends(self):
        with tempfile.TemporaryDirectory() as td:
            end = mc_boat.parse_iso_ms("2026-12-29T00:41:55.237Z")
            answer = {**GRACE, "walletStatus": {"graceUntil": "2026-12-29T00:41:55.237Z"}}
            paid = {**answer, "limits": {**GRACE["limits"], "billingStatus": "active"}}
            off = os.path.join(td, "boat.off")

            def check(at, doc):
                return mc_boat.sync_boat_billing(at, off_flag=off, state_path=os.path.join(td, "b.json"),
                                                 fetcher=lambda: mc_boat.parse_boat_billing(doc))["action"]

            # mc-autogrind asks every 5 minutes and a real check runs every 30 minutes: at any phase, Boat is closed for
            # each start that is less than one time limit before the end.
            limit, step = end - mc_boat.DEFAULT_TTL * 1000, 5 * 60_000
            for phase in range(0, 30 * 60_000, 60_000):
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(off)
                    os.unlink(os.path.join(td, "b.json"))
                closed = next(at for at in range(limit - 7_200_000 + phase, end, step) if check(at, answer) == "paused")
                self.assertLessEqual(closed, limit)
                self.assertGreater(closed, limit - 40 * 60_000)
                self.assertTrue(os.path.exists(off))
            hour = 3600_000
            self.assertEqual(check(end - hour, answer), "paused")
            self.assertEqual(check(end + hour, {**answer, "limits": OVER["limits"]}), "paused")
            self.assertEqual(check(end + 2 * hour, paid), "cleared")  # a payment opens Boat again
            self.assertFalse(os.path.exists(off))
            self.assertEqual(check(end + 3 * hour, answer), "ok")  # an old end time does not keep Boat closed

    def test_check_time_in_the_future_does_not_stop_the_checks(self):
        with tempfile.TemporaryDirectory() as td:
            now = int(time.time() * 1000)
            cache = write(os.path.join(td, "b.json"), json.dumps({"checkedMs": now + 20 * 86_400_000, "billing": None}))
            off = os.path.join(td, "boat.off")
            run = lambda at: mc_boat.sync_boat_billing(at, off_flag=off, state_path=cache,  # noqa: E731
                                                       fetcher=lambda: mc_boat.parse_boat_billing(OVER))["action"]
            self.assertEqual(run(now), "paused")
            self.assertTrue(os.path.exists(off))
            self.assertEqual(run(now + 60_000), "cached")

    def test_failed_check_is_repeated_on_the_next_run(self):
        with tempfile.TemporaryDirectory() as td:
            now, answers = int(time.time() * 1000), [None, mc_boat.parse_boat_billing(OVER)]
            run = lambda at: mc_boat.sync_boat_billing(  # noqa: E731
                at, off_flag=os.path.join(td, "boat.off"), state_path=os.path.join(td, "b.json"),
                fetcher=lambda: answers.pop(0))["action"]
            self.assertEqual([run(now), run(now + 60_000), run(now + 300_000)], ["fetch_failed", "cached", "paused"])


class Worker(unittest.TestCase):
    """The real mc-boat-worker process against a fake Boat."""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.addCleanup(self._td.cleanup)
        self.td = self._td.name

    def path(self, name):
        return os.path.join(self.td, name)

    def lines(self, name):
        with contextlib.suppress(FileNotFoundError):
            with open(self.path(name), encoding="utf-8") as f:
                return [json.loads(x) for x in f]
        return []

    def run_worker(self, *extra, new_error=REFUSED, billing=OVER, state="archived", spawn_rc=0, model=GEM, receipt=None,
                   card="c1", note="", omp_end="sys.exit(255)", push=""):
        rec = "#!/usr/bin/env python3\nimport json, sys\na = sys.argv[1:]\nopen({!r}, 'a').write(json.dumps(a) + '\\n')\n"
        boat = write(self.path("boat"), rec.format(self.path("boat.log")) + f"""
if a[0] == 'billing':
    print({json.dumps(billing)!r})
elif a[0] == 'info':
    print(json.dumps({{'sandbox': {{'id': a[1], 'state': {state!r}}}}}))
elif a[0] == 'new':
    if {new_error!r}:
        sys.exit({new_error!r})
    print(json.dumps({{'id': 'bx_1'}}))
elif a[0] == 'ssh' and 'BOAT_OMP_VERSION=' in a[-1]:
    print('BOAT_OMP_VERSION=omp/19.8.6')
elif a[0] == 'ssh' and 'exec omp' in a[-1]:
    {omp_end}
elif a[0] == 'ssh' and 'JOB_BRANCH=' in a[-1]:
    print({push!r})
elif a[0] == 'ssh' and 'mc-boat-receipt.json' in a[-1] and {receipt!r}:
    print({json.dumps(receipt)!r})
""", 0o755)
        mc = write(self.path("mc"), rec.format(self.path("mc.log")) +
                   f"if a[0] == 'get' and {note!r}: print(json.dumps({{'id': a[1], 'n': {note!r}}}))\n", 0o755)
        spawn = write(self.path("mc-spawn"), rec.format(self.path("spawn.log")) + f"sys.exit({spawn_rc})\n", 0o755)
        omp = write(self.path("omp"), "#!/bin/sh\necho omp/19.8.6\n", 0o755)
        write(self.path("spawned.jsonl"), json.dumps({"pane": "wB:p1", "card": card, "mode": "boat", "label": "lbl",
                                                      "cwd": "/repo", "stack": "discord", "isolateProfile": "autogrind"}) + "\n")
        task, tar, hosts = (write(self.path(n), "x\n") for n in ("t.md", "a.tar.gz", "gh.yml"))
        env = dict(os.environ, HOME=self.td, MC_SPAWN_STATE=self.td, MC_BOAT_BRIDGE_OFF="1", MC_BOAT_OMP_BIN=omp,
                   MC_SPAWN_MC=mc, MC_SPAWN_BIN=spawn)
        return subprocess.run([sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "n", "--task", task,
                               "--card", card, "--pane", "wB:p1", "--auth-tar", tar, "--gh-hosts", hosts, "--boat-bin", boat,
                               "--base-branch", "main", "--ledger", self.path("boat-sandboxes.jsonl"), "--model", model, *extra],
                              capture_output=True, text=True, env=env, timeout=120)

    def check_on_rig(self, r):
        self.assertEqual(r.returncode, 75, r.stderr + r.stdout)
        self.assertEqual([c for c in self.lines("mc.log") if c[0] == "receipt"], [])
        cmd, = self.lines("spawn.log")
        for flag, val in (("--label", "lbl"), ("--cwd", "/repo"), ("--card", "c1"), ("--stack", "discord"), ("--model", GEM),
                          ("--base", "origin/main"), ("--boat", "off"), ("--isolate", "autogrind")):
            self.assertEqual(cmd[cmd.index(flag) + 1], val)
        self.assertTrue(mc_boat.is_boat_fallback_need(cmd[cmd.index("--rig-need") + 1]))
        self.assertEqual(cmd[cmd.index("--rig-need") + 1], mc_boat.BILLING_RIG_NEED)
        self.assertIsNotNone(mc_boat.named_rig_need(cmd[cmd.index("--rig-need") + 1]))
        self.assertIsNone(mc_mac.mac_ineligible_reason(cwd=HERE, boat_mode="off", rig_need=cmd[cmd.index("--rig-need") + 1]))  # the Mac may run it
        self.assertIn("no paid time left", r.stderr)  # the log says why
        with open(self.path("boat.off"), encoding="utf-8") as f:  # the next jobs do not go to Boat
            self.assertEqual(f.read().split()[:2], [mc_boat.AUTO_BILLING_TOKEN, str(mc_boat.parse_iso_ms(PERIOD_END))])
        ledger = self.path("boat-sandboxes.jsonl")
        self.assertIn(("c1", "wB:p1"), mc_boat.moved_panes(ledger))
        return cmd

    def test_refused_start_goes_to_the_rig(self):
        self.check_on_rig(self.run_worker())

    def test_refusal_text_without_a_code_goes_to_the_rig(self):
        self.check_on_rig(self.run_worker(new_error="Error: upgrade your plan or add money to the wallet"))

    def test_refusal_with_no_billing_answer_goes_to_the_rig(self):
        r = self.run_worker(billing={"limits": {}})
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertEqual(len(self.lines("spawn.log")), 1)

    def test_other_boat_errors_stay_failed(self):
        r = self.run_worker(new_error="503 no_ready_machine", billing=GRACE)
        self.assertEqual(r.returncode, 1)
        self.assertEqual([c[:3] for c in self.lines("mc.log") if c[0] == "receipt"], [["receipt", "c1", "failed"]])
        self.assertEqual(self.lines("spawn.log"), [])
        self.assertFalse(os.path.exists(self.path("boat.off")))

    def test_full_rig_puts_the_job_in_the_queue(self):
        self.run_worker(spawn_rc=4)
        self.assertEqual([("--queue" in c) for c in self.lines("spawn.log")], [False, True])

    def test_job_without_a_model_starts_without_the_flag(self):
        self.run_worker(model="")
        self.assertNotIn("--model", self.lines("spawn.log")[0])

    def test_boat_only_job_waits_as_a_planned_card(self):
        r = self.run_worker("--boat-only")
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertEqual(self.lines("spawn.log"), [])
        mc = self.lines("mc.log")
        self.assertIn(["field", "c1", "job", "-"], mc)
        self.assertEqual([c[:3] for c in mc if c[0] in ("set", "receipt")], [["set", "c1", "planned"]])

    def test_boat_only_job_without_a_card_is_not_lost_in_silence(self):
        r = self.run_worker("--boat-only", card="", spawn_rc=10)  # mc-spawn refuses it while Boat is closed
        self.assertEqual(r.returncode, 75, r.stderr)
        cmd, = self.lines("spawn.log")
        self.assertIn("--boat-only", cmd)
        self.assertNotIn("--rig-need", cmd)

    def test_sandbox_stopped_during_the_job_goes_to_the_rig(self):
        self.check_on_rig(self.run_worker(new_error=""))
        status, = [c for c in self.lines("mc.log") if c[0] == "status"]
        self.assertIn("bx_1", status[2])
        self.assertIn("origin/ws/c1", status[2][:60])  # `mc board` cuts the line at 90 characters

    def test_card_stopped_by_the_owner_does_not_start_again(self):
        for note in ("⏹️ Stopped: owner said stop", "⏹️ Paused: pause-all"):
            r = self.run_worker(new_error="", note=note)
            self.assertEqual(r.returncode, 75, r.stderr)
            self.assertEqual(self.lines("spawn.log"), [])
            self.assertEqual([c for c in self.lines("mc.log") if c[0] in ("receipt", "set")], [])

    def test_live_sandbox_or_filed_receipt_is_a_normal_end(self):
        r = self.run_worker("--ttl", "60", new_error="")  # the end of its own time limit is no billing stop
        self.assertNotEqual(r.returncode, 75)
        self.run_worker(new_error="", receipt={"status": "done", "summary": "ok"})
        self.run_worker(new_error="", billing=GRACE)
        self.assertEqual(self.lines("spawn.log"), [])

    # Card boat-exit-at-start-1228: OMP ends with an error seconds after its start, with paid time left.
    def start(self, *extra, omp_end="sys.exit('error: No API key found for antigravity-cli.')",
              push="BOAT_PUSH=clean BRANCH=ws/c1 SHA=- DIRTY=0 WHY=", **kw):
        return self.run_worker(*extra, new_error="", billing=GRACE, state="running", omp_end=omp_end, push=push, **kw)

    def receipts(self):
        return [c[:3] for c in self.lines("mc.log") if c[0] == "receipt"]

    def test_job_starts_on_the_rig_without_a_failed_receipt(self):
        r = self.start()
        self.assertEqual((r.returncode, self.receipts()), (75, []), r.stderr)
        cmd, = self.lines("spawn.log")
        need = cmd[cmd.index("--rig-need") + 1]
        self.assertEqual(cmd[cmd.index("--boat") + 1], "off")
        self.assertTrue(mc_boat.is_boat_fallback_need(need) and mc_boat.named_rig_need(need))
        self.assertIsNone(mc_mac.mac_ineligible_reason(cwd=HERE, boat_mode="off", rig_need=need))  # the Mac may run it
        self.assertIn(("c1", "wB:p1"), mc_boat.moved_panes(self.path("boat-sandboxes.jsonl")))
        status, = [c for c in self.lines("mc.log") if c[0] == "status"]
        self.assertIn("No API key found", status[2])
        with open(self.path("boat-start-moved-antigravity.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["count"], 1)

    def test_three_in_a_row_tell_the_owner(self):
        """Live runs never write boat.off for this, and no failed receipt reaches the mc-audit check of common errors."""
        w, alerts = load("mc-boat-worker"), []
        args = lambda model: mock.Mock(model=model)  # noqa: E731
        with mock.patch.object(w, "_alert", alerts.append), mock.patch.object(mc_boat, "STATE", self.td), \
                mock.patch.object(mc_boat, "BOAT_OFF_FLAG", self.path("boat.off")), mock.patch.dict(os.environ):
            os.environ.pop("MC_BOAT_AUTO_OFF", None)
            for n in range(1, 7):
                w._count_start_failure(args(GEM), "error: No API key", int(time.time() * 1000))
                self.assertEqual(len(alerts), n // 3)
        self.assertIn("3 Antigravity jobs in a row", alerts[0])
        self.start()
        self.start(receipt={"status": "done", "summary": "ok"})
        with open(self.path("boat-start-moved-antigravity.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["count"], 0)
        self.assertFalse(os.path.exists(self.path("boat.off")))

    def test_these_ends_keep_the_receipt(self):
        quota = "sys.exit('Individual quota reached. Resets in 30m13s.')"
        for name, extra, kw in (("exit 0", (), {"omp_end": "sys.exit(0)"}), ("quota", (), {"omp_end": quota}),
                                ("boat only", ("--boat-only",), {}), ("stopped", (), {"note": "⏹️ Stopped: owner said stop"}),
                                ("work", (), {"push": "BOAT_PUSH=pushed BRANCH=ws/c1 SHA=abc DIRTY=0 WHY="}),
                                ("changed files", (), {"push": "BOAT_PUSH=clean BRANCH=ws/c1 SHA=abc DIRTY=3 WHY="}),
                                ("no answer", (), {"push": ""}), ("no pane", ("--pane", ""), {})):
            with self.subTest(name):
                for n in ("mc.log", "spawn.log", "boat.off"):
                    with contextlib.suppress(FileNotFoundError):
                        os.unlink(self.path(n))
                self.start(*extra, **kw)
                self.assertEqual((self.lines("spawn.log"), len(self.receipts())), ([], 1))

    def test_agent_receipt_wins(self):
        self.start(receipt={"status": "blocked", "summary": "needs x"})
        self.assertEqual((self.lines("spawn.log"), self.receipts()), ([], [["receipt", "c1", "blocked"]]))


class RigStart(unittest.TestCase):
    def test_the_restart_command_starts_on_the_rig(self):
        """The real mc-spawn with the values of the worker's restart."""
        with tempfile.TemporaryDirectory() as td:
            repo = os.path.join(td, "omp-discord-bot")
            subprocess.run(["git", "init", "-q", repo], check=True)
            subprocess.run(["git", "-C", repo, "remote", "add", "origin",
                            "https://github.com/owner/vertex-research-public.git"], check=True)
            task = write(os.path.join(td, "t.md"), "# Code task\nFlow: full\nRisk: code\n\n## Acceptance check\n- [ ] done\n")
            herdr = write(os.path.join(td, "herdr"), '#!/bin/sh\necho \'{"result":{"panes":[]}}\'\n', 0o755)
            env = dict(os.environ, HOME=td, MC_SPAWN_STATE=td, MC_SPAWN_HERDR=herdr, MC_MAC_OVERFLOW="0",
                       MC_DISK_GUARD="0")  # the free disk space of the test host is not part of this test

            def spawn(*extra):
                r = subprocess.run([sys.executable, os.path.join(HERE, "mc-spawn"), "--dry-run", "--cwd", repo, "--label", "j",
                                    "--task", task, "--stack", "security", "--model", GEM, *extra],
                                   capture_output=True, text=True, env=env, timeout=60)
                self.assertEqual(r.returncode, 0, r.stderr)
                return json.loads(r.stdout)

            self.assertEqual(spawn("--boat", "auto").get("mode"), "boat")
            mc_boat.handle_boat_depleted(os.path.join(td, "boat.off"), billing=mc_boat.parse_boat_billing(OVER), fetch=False)
            for args in (("--boat", "off", "--rig-need", mc_boat.BILLING_RIG_NEED), ("--boat", "auto")):
                d = spawn(*args)
                self.assertNotEqual(d.get("mode"), "boat")
                self.assertIn(GEM, d["omp_args"])


class Autogrind(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ag = load("mc-autogrind")
        cls.ag.log = lambda *_: None

    def test_card_notes_do_not_hold_the_card(self):
        with tempfile.TemporaryDirectory() as td:
            task = write(os.path.join(td, "c1-task.md"), "# Fix parser\nFlow: full\nRisk: code\n\n## Acceptance check\n- tests pass\n")
            ctx = {"byId": {}, "holds": {}, "cfg": dict(self.ag.DEFAULTS), "now": int(time.time() * 1000), "recent": {},
                   "freeze": None, "queued": set(), "budget": 9, "stackOf": lambda c: "discord", "tries": {}, "progress": {},
                   "receipts": {}, "repo": lambda *_: ("/tmp", "named")}
            hold = lambda note: self.ag.skip_reason({"id": "c1", "s": "planned", "t": "Fix parser", "n": note,  # noqa: E731
                                                     "stack": "discord", "task": task}, ctx)
            clean = hold("")
            self.assertNotIn("waits until", str(clean))
            self.assertIn("waits until", hold("⏳ Boat usage_depleted until 2099-01-22T00:22:09.000Z; defaulting to omarchy-rig"))
            seen = []
            self.requeue([self.card()], {"c1": self.failed()}, act=seen)
            self.requeue([self.card(boatOnly="1")], {"c1": self.failed()}, act=seen)
            self.assertEqual(seen[1][4], mc_boat.BOAT_ONLY_WAIT)
            for note in (seen[0][4], seen[1][4]):
                self.assertEqual(hold(note), clean, note)

    def card(self, **kw):
        return {"id": "c1", "s": "partial", "t": "x", **kw}

    def failed(self, summary=f"Boat sandbox creation failed (exit 1): {REFUSED}"[:220], result="failed"):
        return {"card": "c1", "result": result, "summary": summary, "ts": "2026-12-28T20:00:00-05:00"}

    def requeue(self, cards, receipts, recent=None, act=None):
        calls = [] if act is None else act
        return self.ag.requeue_billing_failures(cards, receipts, recent or {}, act=lambda cmd: calls.append(cmd)
                                                or subprocess.CompletedProcess(cmd, 0))

    def test_failed_billing_receipt_is_planned_again_once(self):
        ts = self.ag.receipt_ts_ms(self.failed())
        self.assertGreater(ts, 0)
        self.assertEqual(self.requeue([self.card()], {"c1": self.failed()}), ["c1"])
        self.assertEqual(self.requeue([self.card()], {"c1": self.failed()}, {"c1": (ts + 1, "started", "", 0)}), [])
        for card, rec in ((self.card(s="running"), self.failed()), (self.card(s="done"), self.failed()),
                          (self.card(n="⏹️ Stopped: owner said stop"), self.failed()),
                          (self.card(n="parked by owner"), self.failed()), (self.card(n="Paused for now"), self.failed()),
                          (self.card(job="wB:p1"), self.failed()), (self.card(q="https://x"), self.failed()),
                          (self.card(), self.failed("Boat sandbox creation failed (exit 1): 503 no_ready_machine")),
                          (self.card(), self.failed("Tests for billing_required fail")),
                          (self.card(), self.failed(result="blocked")), (self.card(), None)):
            self.assertEqual(self.requeue([card], {"c1": rec}), [], (card, rec))

    def test_a_moved_start_is_no_try(self):
        with tempfile.TemporaryDirectory() as td:
            led = write(os.path.join(td, "l.jsonl"), json.dumps({"event": "billing-moved", "card": "c1", "pane": "wB:p1"}) + "\n")
            row = {"card": "c1", "pane": "wB:p1", "result": "started", "tsMs": 5}
            self.assertEqual(self.ag.history([row])[1], {"c1": 1})
            with mock.patch.object(mc_boat, "BOAT_LEDGER", led), mock.patch.object(mc_mac, "MAC_LEDGER", led + "x"):
                self.assertEqual(self.ag.history([row])[1], {})
                import mc_spawn_lanes
                self.assertIn(("c1", "wB:p1"), mc_spawn_lanes._moved_panes())  # the old pane does not refuse the restart


class Killed(BaseException):
    """The process ends in the middle of a step."""


class FakeGitHub(ci.GitHub):
    """GitHub with the parts that the CI switch uses. A new run reads the labels from the variable at its start."""

    def __init__(self):
        super().__init__()
        self.vars, self.pulls, self.runs, self.heads, self.calls = {}, {}, {}, {}, []
        self.fail, self.kill, self.graphql, self.t = {}, None, [], NOW

    def labels(self):
        return json.loads(self.vars["CI_RUNS_ON"]) if "CI_RUNS_ON" in self.vars else ["boat-large"]

    def add_run(self, sha, event="pull_request", pr=None, status="queued", labels=None, branch="b", age_ms=600_000, jobs=()):
        rid = 1000 + len(self.runs)
        made = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime((self.t - age_ms) / 1000))
        self.runs[rid] = {
            "id": rid, "name": "ci", "workflow_id": 1, "event": event, "status": status, "conclusion": None, "head_sha": sha,
            "head_branch": branch, "created_at": made, "html_url": f"https://github.com/x/runs/{rid}",
            "pull_requests": [{"number": pr, "base": {"repo": {"url": f"https://api.github.com/repos/{ci.REPO}"}}}] if pr else [],
            "jobs": [{"status": "queued", "labels": labels or self.labels(), "created_at": made}, *jobs]}
        return rid

    def add_pr(self, num, sha, **kw):
        self.pulls[num] = {"number": num, "node_id": f"PR_{num}", "state": "open", "merged_at": None, "head": {"sha": sha},
                           "auto_merge": None, **kw}

    def writes(self):
        return [f"{m} {p}" for m, p in self.calls if m != "GET"]

    def call(self, args, stdin=None):
        body = json.loads(stdin) if stdin else {}
        if args[0] == "graphql":
            self.graphql.append(body["variables"]["i"])
            self.pulls[int(body["variables"]["i"]["pullRequestId"][3:])]["auto_merge"] = {"merge_method": "squash"}
            return 0, "{}", ""
        method = args[args.index("-X") + 1] if "-X" in args else "GET"
        path = next(a for a in args if a.startswith("repos/")).removeprefix(f"repos/{ci.REPO}/")
        key = f"{method} {path}"
        self.calls.append((method, path))
        for rx in [r for r in self.fail if re.search(r, key)]:
            return 1, "", self.fail[rx]
        out = self.answer(method, path.split("?")[0], path, body)
        if self.kill and re.search(self.kill, key):
            raise Killed
        return 0, json.dumps([out] if "--slurp" in args else out), ""

    def answer(self, method, path, full, body):
        parts = path.split("/")
        if parts[:2] == ["actions", "variables"]:
            if method == "POST":
                assert body["name"] not in self.vars
                self.vars[body["name"]] = body["value"]
            elif method == "DELETE":
                del self.vars[parts[2]]
            return {"variables": [{"name": "OTHER", "value": "1"}] + [{"name": k, "value": v} for k, v in self.vars.items()]}
        if path == "actions/runs":
            key, want = re.search(r"\?(status|head_sha)=(\w+)", full).groups()
            return {"workflow_runs": [r for r in self.runs.values() if r[key] == want]}
        if parts[0] == "pulls":
            pr = self.pulls[int(parts[1])]
            if method == "PATCH":
                if body["state"] == "open" and pr["state"] == "closed":
                    self.add_run(pr["head"]["sha"], pr=pr["number"], age_ms=-1000)
                pr.update(state=body["state"], auto_merge=None)
            return dict(pr)
        if parts[0] == "commits":
            if parts[-1] == "pulls":
                return [p for p in self.pulls.values() if p["head"]["sha"] == parts[1]]
            return {"sha": self.heads["/".join(parts[1:])]}
        run = self.runs[int(parts[2])]
        if parts[-1] == "jobs":
            return {"jobs": run["jobs"]}
        if parts[-1] == "cancel":
            run.update(status="completed", conclusion="cancelled")
        if parts[-1] == "rerun":
            run.update(status="queued", conclusion=None, run_attempt=run.get("run_attempt", 1) + 1)
            run["jobs"] = [{"status": "queued", "labels": self.labels(), "created_at": run["created_at"]}]
        return run


NOW = 1_798_500_000_000
FIVE_MIN = 300_000


class CiSwitch(unittest.TestCase):
    """Card gr-ci-boat-wallet-fallback: Example Org CI on the rig while Boat has no paid time."""

    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.dir, self.now, self.gh, self.posts, self.billing = td.name, NOW, FakeGitHub(), [], OVER
        self.post_ok = True

    def tick(self, after=FIVE_MIN):
        """One mc-autogrind run: the switch runs only when kick finds work."""
        self.now += after
        self.gh.t = self.now
        if not ci.has_work(self.dir, self.now):
            return False
        with contextlib.redirect_stdout(None), contextlib.redirect_stderr(None):
            ci.run(self.dir, gh=self.gh, now=self.now, fetch=lambda: mc_boat.parse_boat_billing(self.billing),
                   post=lambda text: self.post_ok and (self.posts.append(text) or True))
        return True

    def empty(self):
        """What mc-autogrind or mc-boat-worker does when Boat has no paid time."""
        mc_boat.handle_boat_depleted(os.path.join(self.dir, "boat.off"), billing=mc_boat.parse_boat_billing(OVER),
                                     fetch=False, now_ms=self.now)

    def paid(self):
        self.billing = {"limits": {"billingStatus": "active", "canStart": True}}
        mc_boat.sync_boat_billing(self.now, off_flag=os.path.join(self.dir, "boat.off"), check_interval_ms=0,
                                  state_path=os.path.join(self.dir, "boat-billing.json"),
                                  fetcher=lambda: mc_boat.parse_boat_billing(self.billing))
        self.assertFalse(os.path.exists(os.path.join(self.dir, "boat.off")))

    def state(self):
        return ci.load_state(self.dir)

    def fail_reopen(self):
        raise ci.GhError("HTTP 502")

    def test_wallet_empty_then_paid(self):
        self.gh.add_pr(7, "s7")
        old = [self.gh.add_run("s7", pr=7), self.gh.add_run("s7", pr=7, labels=["boat"])]
        self.empty()
        self.tick()
        self.assertEqual(json.loads(self.gh.vars["CI_RUNS_ON"]), ["self-hosted", "linux", "x64", "rig"])
        self.assertEqual(self.gh.writes(), ["POST actions/variables"])
        self.tick()
        self.assertEqual(self.gh.writes()[1:], [*(f"POST actions/runs/{r}/cancel" for r in old), "PATCH pulls/7", "PATCH pulls/7"])
        self.assertEqual(self.gh.pulls[7]["state"], "open")
        self.assertEqual([r["jobs"][0]["labels"][-1] for r in self.gh.runs.values() if r["status"] == "queued"], ["rig"])
        n = len(self.gh.writes())
        self.tick()
        self.assertEqual(len(self.gh.writes()), n)  # nothing waits for Boat any more
        self.paid()
        self.tick()
        self.assertNotIn("CI_RUNS_ON", self.gh.vars)
        self.assertEqual(len(self.posts), 2)
        self.tick()  # looks for runs that Boat refused before the payment
        self.assertFalse(self.tick())  # no unit while Boat is paid
        # The next time works the same way, also for the same commit.
        self.billing = OVER
        self.gh.add_run("s7", pr=7)
        self.empty()
        self.tick()
        self.tick()
        self.assertEqual(self.gh.writes().count("PATCH pulls/7"), 4)
        self.assertEqual(len(self.posts), 3)

    def test_only_our_own_value_is_deleted(self):
        for value, mine in ((json.dumps(["self-hosted", "mac"]), False), (json.dumps(ci.RIG_LABELS), False)):
            self.setUp()
            self.gh.vars["CI_RUNS_ON"] = value  # set by someone else before
            self.empty()
            self.tick()
            self.paid()
            self.tick()
            self.assertEqual(self.gh.vars["CI_RUNS_ON"], value)
            self.assertEqual(self.gh.writes(), [])
            self.assertEqual(len(self.posts), 2)
            self.assertFalse(self.tick())
        self.setUp()
        self.empty()
        self.tick()
        self.gh.vars["CI_RUNS_ON"] = '["other"]'  # someone changes our value
        self.paid()
        self.tick()
        self.assertEqual(self.gh.vars["CI_RUNS_ON"], '["other"]')

    def test_waiting_runs_with_a_value_of_someone_else_stay(self):
        self.gh.vars["CI_RUNS_ON"] = '["other"]'
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7, labels=["boat"])
        self.empty()
        self.tick()
        self.tick()
        self.assertEqual(self.gh.writes(), [])

    def test_a_kill_or_error_at_any_step_never_leaves_a_pr_closed(self):
        for how in ("kill", "fail"):
            for at in ("POST actions/variables", "POST actions/runs/1000/cancel", "PATCH pulls/7", "GET pulls/7"):
                self.setUp()
                self.gh.add_pr(7, "s7", auto_merge={"merge_method": "squash", "commit_title": "T", "commit_message": ""})
                self.gh.add_run("s7", pr=7)
                self.empty()
                if how == "kill":
                    self.gh.kill = at
                else:
                    self.gh.fail = {at: "gh: Server Error (HTTP 502)"}
                for _ in range(3):
                    with contextlib.suppress(Killed):
                        self.tick()
                self.gh.kill, self.gh.fail = None, {}
                open(os.path.join(self.dir, "ci-fallback.off"), "w").close()  # an open restart ends also when off
                self.tick()
                self.assertEqual(self.gh.pulls[7]["state"], "open", (how, at))
                os.unlink(os.path.join(self.dir, "ci-fallback.off"))
                for _ in range(3):
                    self.tick()
                self.assertEqual(self.gh.pulls[7]["state"], "open", (how, at))
                self.assertTrue(self.gh.pulls[7]["auto_merge"], (how, at))
                self.assertTrue(self.state()["mine"], (how, at))
                self.assertEqual([r["jobs"][0]["labels"][-1] for r in self.gh.runs.values() if r["status"] == "queued"],
                                 ["rig"], (how, at))

    def test_failed_reopen_is_reported_and_repeated(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.empty()
        self.tick()
        send = self.gh.send
        self.gh.send = lambda m, p, b=None: (_ for _ in ()).throw(ci.GhError("HTTP 502")) if b == {"state": "open"} else send(m, p, b)
        self.tick()
        self.assertEqual(self.gh.pulls[7]["state"], "closed")
        self.tick()
        self.assertEqual(sum("could not be reopened" in p for p in self.posts), 1)
        self.gh.send = send
        self.tick()
        self.assertEqual(self.gh.pulls[7]["state"], "open")

    def test_auto_merge_is_on_again(self):
        self.gh.add_pr(7, "s7", auto_merge={"merge_method": "squash", "commit_title": "T", "commit_message": None})
        self.gh.add_run("s7", pr=7)
        self.empty()
        self.tick()
        self.tick()
        self.assertEqual(self.gh.graphql, [{"pullRequestId": "PR_7", "mergeMethod": "SQUASH", "commitHeadline": "T"}])

    def test_runs_that_stay(self):
        gh = self.gh
        gh.add_pr(1, "s1")
        gh.add_run("s1", pr=1, jobs=[{"status": "in_progress", "labels": ["rig"]}], status="in_progress")  # still works
        gh.add_pr(2, "s2")
        gh.add_run("s2", pr=2, age_ms=-FIVE_MIN - 240_000)  # one minute old at the second tick
        gh.add_pr(3, "s3")
        gh.add_run("s3", pr=3, labels=["self-hosted", "linux", "x64", "rig"])  # waits for the rig
        gh.add_pr(4, "s4")
        gh.add_run("s4", pr=4)  # its second run still has a job that works
        gh.add_run("s4", pr=4, jobs=[{"status": "in_progress", "labels": ["boat"]}])
        self.empty()
        self.tick()
        self.tick()
        self.assertEqual(gh.writes(), ["POST actions/variables"])
        gh.runs[1000]["jobs"][1]["status"] = "completed"
        self.tick()
        self.assertEqual({w for w in gh.writes() if "pulls" in w}, {"PATCH pulls/1", "PATCH pulls/2"})

    def test_a_pr_waits_for_a_working_run_that_does_not_wait_for_boat(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)  # refused by Boat
        works = self.gh.add_run("s7", pr=7, status="in_progress")  # the new runs after a reopen would cancel it
        self.gh.runs[works]["jobs"][0]["status"] = "in_progress"
        self.empty()
        self.tick()
        self.tick()
        self.assertEqual(self.gh.writes(), ["POST actions/variables"])
        self.gh.fail = {f"runs/{works}/jobs": "gh: (HTTP 502)"}  # not known: also wait
        self.tick()
        self.assertEqual(self.gh.writes(), ["POST actions/variables"])
        self.gh.fail = {}
        self.gh.runs[works].update(status="completed", conclusion="success")
        self.tick()
        self.assertEqual(self.gh.writes()[1:], ["POST actions/runs/1000/cancel", "PATCH pulls/7", "PATCH pulls/7"])

    def test_a_push_between_cancel_and_close_keeps_the_new_run(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.empty()
        self.tick()
        get = self.gh.get

        def fail(path):
            if self.state().get("prs", {}).get("7", {}).get("step") == "close":
                raise ci.GhError("HTTP 502")
            return get(path)

        with mock.patch.object(self.gh, "get", fail):
            self.tick()
        self.assertEqual(self.state()["prs"]["7"]["step"], "close")
        self.gh.pulls[7]["head"] = {"sha": "s8"}
        new = self.gh.add_run("s8", pr=7, status="in_progress")
        self.gh.runs[new]["jobs"][0]["status"] = "in_progress"
        self.tick()
        self.assertNotIn("PATCH pulls/7", self.gh.writes())
        self.assertEqual(self.state()["prs"]["7"]["step"], "done")
        self.gh.runs[new]["jobs"][0].update(status="queued", labels=["boat"])  # the new commit gets its own restart
        self.tick()
        self.assertEqual(self.gh.writes().count("PATCH pulls/7"), 2)

    def test_a_full_disk_after_the_close_leaves_the_pr_open_and_makes_no_loop(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.empty()
        self.tick()
        save = ci.save_state

        def full(state_dir, st):
            if "PATCH pulls/7" in self.gh.writes():
                raise OSError(28, "No space left on device")
            save(state_dir, st)

        with mock.patch.object(ci, "save_state", full):
            for _ in range(3):
                with self.assertRaises(OSError):
                    self.tick()
                self.assertEqual(self.gh.pulls[7]["state"], "open")
        self.assertEqual(self.gh.writes().count("PATCH pulls/7"), 2)

    def test_a_run_that_ends_before_the_cancel_restarts_nothing(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        send = self.gh.send

        def ended(method, path, body=None):
            if path.endswith("/cancel"):
                self.gh.runs[1000].update(status="completed", conclusion="success")
                raise ci.GhError("gh: Cannot cancel a workflow run that is completed. (HTTP 409)")
            return send(method, path, body)

        self.empty()
        with mock.patch.object(self.gh, "send", ended):
            for _ in range(4):
                self.tick()
        self.assertNotIn("PATCH pulls/7", self.gh.writes())
        self.assertEqual(self.state()["prs"], {})
        self.assertEqual(len(self.posts), 1)

    def test_a_cancel_with_a_lost_answer_still_restarts_the_pr(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.gh.fail = {"cancel": "gh: Server Error (HTTP 502)"}
        self.empty()
        self.tick()
        self.tick()
        self.assertEqual(self.state()["prs"]["7"]["step"], "cancel")
        self.gh.runs[1000].update(status="completed", conclusion="cancelled")  # GitHub took it after all
        self.tick()
        self.assertEqual(self.gh.writes().count("PATCH pulls/7"), 2)
        self.assertEqual(self.gh.pulls[7]["state"], "open")
        self.assertFalse([p for p in self.posts if "could not be" in p])

    def test_a_cancel_that_never_works_is_reported_once(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.gh.fail = {"cancel": "gh: Server Error (HTTP 502)"}
        self.empty()
        for _ in range(30):
            self.tick()
        self.assertNotIn("PATCH pulls/7", self.gh.writes())
        self.assertEqual(sum("could not be cancelled" in p for p in self.posts), 1)
        self.assertEqual(sum("could not be reopened" in p for p in self.posts), 0)
        self.gh.fail = {}
        self.tick()
        self.tick()
        self.assertEqual(self.gh.writes().count("PATCH pulls/7"), 2)

    def test_a_late_cancel_gives_the_reopen_its_full_time(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.gh.fail = {"cancel": "gh: Server Error (HTTP 502)"}
        self.empty()
        for _ in range(ci.MAX_TRIES):
            self.tick()
        self.gh.fail = {}
        send = self.gh.send
        with mock.patch.object(self.gh, "send", lambda m, p, b=None: self.fail_reopen() if b == {"state": "open"} else send(m, p, b)):
            for _ in range(4):
                self.tick()
        self.assertEqual(self.gh.pulls[7]["state"], "closed")
        self.tick()
        self.assertEqual(self.gh.pulls[7]["state"], "open")

    def test_a_pr_that_a_person_closes_before_the_cancel_works_stays_closed(self):
        self.gh.add_pr(7, "s7", auto_merge={"merge_method": "squash", "commit_title": "T", "commit_message": None})
        self.gh.add_run("s7", pr=7)
        self.gh.fail = {"cancel": "gh: Server Error (HTTP 502)"}
        self.empty()
        self.tick()
        self.tick()
        self.gh.pulls[7]["state"] = "closed"
        self.gh.fail = {}
        for _ in range(3):
            self.tick()
        self.assertEqual(self.gh.pulls[7]["state"], "closed")
        self.assertEqual(self.gh.graphql, [])
        self.assertEqual(self.state()["prs"]["7"]["step"], "done")

    def test_auto_merge_that_a_person_turns_off_before_the_close_stays_off(self):
        auto = {"merge_method": "squash", "commit_title": "T", "commit_message": None}
        for before, after in ((auto, None), (None, auto)):
            self.setUp()
            self.gh.add_pr(7, "s7", auto_merge=before)
            self.gh.add_run("s7", pr=7)
            self.gh.fail = {"cancel": "gh: Server Error (HTTP 502)"}
            self.empty()
            self.tick()
            self.tick()
            self.gh.pulls[7]["auto_merge"] = after
            self.gh.fail = {}
            self.tick()
            self.assertEqual(self.gh.writes().count("PATCH pulls/7"), 2)
            self.assertEqual(len(self.gh.graphql), 1 if after else 0)

    def test_the_pr_tools_wait_10_minutes_from_a_late_close(self):
        import mc_pr_owners
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.gh.fail = {"cancel": "gh: Server Error (HTTP 502)"}
        self.empty()
        for _ in range(6):
            self.tick()
        self.gh.fail = {}
        self.tick()
        self.assertEqual(self.state()["prs"]["7"]["step"], "done")
        for after, want in ((60_000, True), (660_000, False)):
            with mock.patch.dict(os.environ, MC_SPAWN_STATE=self.dir), \
                 mock.patch.object(mc_pr_owners.time, "time", return_value=(self.now + after) / 1000):
                self.assertIs(mc_pr_owners.ci_restarting(ci.REPO, 7), want)

    def test_old_commit_is_only_cancelled_and_a_closed_pr_stays(self):
        self.gh.add_pr(7, "new")
        self.gh.add_pr(8, "s8", state="closed", merged_at="2026-12-28T00:00:00Z")
        self.gh.add_run("old", pr=7)
        self.gh.add_run("s8")
        self.empty()
        self.tick()
        self.tick()
        self.assertEqual(self.gh.writes()[1:], ["POST actions/runs/1000/cancel"])

    def test_run_of_main_is_started_again_only_at_the_branch_head(self):
        self.gh.heads = {"main": "m2"}
        self.gh.add_run("m1", event="push", branch="main")
        self.gh.add_run("m2", event="push", branch="main")
        self.empty()
        for _ in range(3):
            self.tick()
        self.assertEqual(self.gh.writes()[1:], ["POST actions/runs/1000/cancel", "POST actions/runs/1001/cancel",
                                                "POST actions/runs/1001/rerun"])
        self.assertEqual(self.gh.runs[1001]["jobs"][0]["labels"][-1], "rig")

    def test_a_push_between_cancel_and_rerun_starts_no_old_deploy(self):
        self.gh.heads = {"main": "m1"}
        self.gh.add_run("m1", event="push", branch="main")
        self.empty()
        self.tick()
        self.tick()
        self.gh.heads["main"] = "m2"
        self.gh.add_run("m2", event="push", branch="main", age_ms=0)
        self.tick()
        self.assertFalse([w for w in self.gh.writes() if "rerun" in w])
        self.assertEqual(len(self.posts), 1)

    def test_an_old_commit_without_a_newer_run_stays_and_is_reported(self):
        self.gh.heads = {"main": "m2"}  # for example a commit that a path filter skips
        self.gh.add_run("m1", event="push", branch="main")
        self.empty()
        for _ in range(3):
            self.tick()
        self.assertEqual(self.gh.writes(), ["POST actions/variables"])
        self.assertEqual(sum("by hand" in p for p in self.posts), 1)

    def test_one_unreadable_run_does_not_stop_the_others(self):
        self.gh.add_run("bad")
        self.gh.add_run("bad2")
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.gh.fail = {"commits/bad/pulls": "gh: No commit found (HTTP 422)", "runs/1001/jobs": "gh: (HTTP 502)"}
        self.empty()
        self.tick()
        self.tick()
        self.assertEqual(self.gh.writes()[1:], ["POST actions/runs/1002/cancel", "PATCH pulls/7", "PATCH pulls/7"])

    def test_runs_that_boat_refused_start_again_after_a_quick_payment(self):
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.empty()
        self.tick()
        self.paid()
        self.tick()
        self.assertEqual(self.gh.vars, {})
        new = self.gh.add_run("s7", pr=7, age_ms=-1000)  # Boat takes new jobs itself
        self.tick()
        self.assertEqual(self.gh.writes()[2:], ["POST actions/runs/1000/cancel", "PATCH pulls/7", "PATCH pulls/7"])
        self.assertEqual(self.gh.runs[new]["status"], "queued")
        self.assertTrue(self.state()["active"])
        self.tick()
        self.assertFalse(self.state()["active"])

    def test_a_lost_answer_of_the_rerun_does_not_stop_the_new_deploy(self):
        self.gh.heads = {"main": "m"}
        self.gh.add_run("m", event="push", branch="main")
        self.empty()
        self.tick()
        self.tick()
        self.gh.kill = "rerun"
        with self.assertRaises(Killed):
            self.tick()
        self.gh.kill = None
        self.gh.runs[1000]["status"] = "in_progress"
        self.gh.runs[1000]["jobs"][0]["status"] = "in_progress"
        self.tick()
        self.assertEqual(self.gh.writes()[1:], ["POST actions/runs/1000/cancel", "POST actions/runs/1000/rerun"])

    def test_a_rerun_that_still_asked_for_boat_starts_again_after_the_payment(self):
        self.gh.heads = {"main": "m"}
        self.gh.labels = lambda: ["boat"]
        self.gh.add_run("m", event="push", branch="main")
        self.empty()
        for _ in range(4):
            self.tick()
        self.paid()
        self.tick()
        self.gh.fail = {"runs/1000/jobs": "gh: (HTTP 502)"}  # an unreadable run does not end this phase
        self.tick()
        self.gh.fail = {}
        for _ in range(4):
            self.tick()
        self.assertEqual(self.gh.writes().count("POST actions/runs/1000/rerun"), 2)
        self.assertEqual(sum("still asks" in p for p in self.posts), 1)
        self.tick(3600_000)
        self.assertEqual(sum("still wait from before" in p for p in self.posts), 1)
        self.assertFalse(self.state()["active"])

    def test_deleted_branch_is_no_error(self):
        self.gh.add_run("m", event="push", branch="gone")
        self.gh.fail = {"commits/gone": "gh: No commit found for SHA: gone (HTTP 422)"}
        self.empty()
        for _ in range(6):
            self.tick()
        self.assertEqual(self.gh.writes(), ["POST actions/variables"])
        self.assertEqual(len(self.posts), 1)

    def test_a_new_flag_counts_when_boat_gives_no_answer(self):
        self.billing = None
        self.empty()
        self.tick()
        self.assertIn("CI_RUNS_ON", self.gh.vars)

    def test_payment_counts_while_the_flag_or_an_old_answer_still_says_empty(self):
        # mc-autogrind clears the flag only when it is on; the end of the grace period is no payment.
        self.empty()
        self.tick()
        self.billing = {"limits": {"billingStatus": "active", "canStart": True}}
        self.tick()
        self.assertEqual(self.gh.vars, {})
        self.tick()
        self.assertEqual(self.gh.vars, {})
        self.setUp()
        end = NOW + 3600_000
        iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(end / 1000))
        self.billing = {**GRACE, "walletStatus": {"graceUntil": iso}}
        self.tick()
        self.assertIn("CI_RUNS_ON", self.gh.vars)
        self.billing = {**OVER, "walletStatus": {"graceUntil": iso}}
        for _ in range(20):
            self.tick()
            self.assertIn("CI_RUNS_ON", self.gh.vars)

    def test_a_value_set_by_hand_after_our_failed_try_stays(self):
        self.gh.fail = {"POST actions/variables": "gh: (HTTP 403)"}
        self.empty()
        self.tick()
        self.gh.fail = {}
        self.gh.vars["CI_RUNS_ON"] = json.dumps(ci.RIG_LABELS)
        self.tick()
        self.paid()
        self.tick()
        self.assertIn("CI_RUNS_ON", self.gh.vars)

    def test_a_workflow_that_ignores_the_variable_makes_no_loop(self):
        self.gh.heads = {"main": "m"}
        self.gh.add_pr(7, "s7")
        self.gh.add_run("s7", pr=7)
        self.gh.add_run("m", event="push", branch="main")
        self.gh.labels = lambda: ["boat"]
        self.empty()
        for _ in range(8):
            self.tick()
        self.assertEqual(self.gh.writes().count("PATCH pulls/7"), 2)
        self.assertEqual(self.gh.writes().count("POST actions/runs/1001/rerun"), 1)
        self.assertEqual(sum("still" in p for p in self.posts), 2)

    def test_no_access_changes_nothing_and_is_reported_once(self):
        self.gh.fail = {".": "gh: Not Found (HTTP 404)"}
        self.empty()
        for _ in range(5):
            self.tick()
        self.assertEqual(self.gh.vars, {})
        self.assertEqual(len(self.posts), 1)
        self.gh.fail = {}
        self.tick()
        self.assertIn("CI_RUNS_ON", self.gh.vars)
        self.gh.fail = {".": "gh: Not Found (HTTP 404)"}
        for _ in range(5):
            self.tick()
        self.assertEqual(sum("fails again and again" in p for p in self.posts), 2)  # the next problem is reported again

    def test_billing_without_the_flag(self):
        # Chief's own boat.off stops the billing check of mc-autogrind; the switch asks Boat itself.
        write(os.path.join(self.dir, "boat.off"), "chief: maintenance\n")
        self.tick()
        self.assertIn("CI_RUNS_ON", self.gh.vars)
        self.billing = {"limits": {"billingStatus": "active", "canStart": True}}
        self.tick()
        self.assertEqual(self.gh.vars, {})
        self.tick()
        self.assertFalse(self.tick())
        self.assertTrue(self.tick(3600_000))
        for answer in (None, {"limits": {"canStart": False, "startBlockedReason": "rate_limited"}}):  # not known
            self.setUp()
            self.billing = answer
            self.tick()
            self.assertEqual(self.gh.calls, [])

    def test_unknown_billing_does_not_move_ci_back(self):
        self.empty()
        self.tick()
        os.unlink(os.path.join(self.dir, "boat.off"))
        self.billing = None
        self.tick(3600_000)
        self.assertIn("CI_RUNS_ON", self.gh.vars)
        for _ in range(14):
            self.tick()
        self.assertEqual(sum("gives no answer" in p for p in self.posts), 1)

    def test_old_flag_and_paid_boat_make_no_switch(self):
        self.empty()
        self.billing = {"limits": {"billingStatus": "active", "canStart": True}}
        self.tick()
        self.assertEqual(self.gh.vars, {})

    def test_alert_waits_until_the_bot_answers(self):
        self.empty()
        self.post_ok = False
        self.tick()
        self.post_ok = True
        self.tick()
        self.tick()
        self.assertEqual(len(self.posts), 1)

    def test_kick_starts_one_unit_only_for_work(self):
        started = []
        write(os.path.join(self.dir, "boat-billing.json"),
              json.dumps({"checkedMs": NOW, "billing": mc_boat.parse_boat_billing({"limits": {"canStart": True}})}))
        self.assertFalse(ci.kick(self.dir, now=NOW, runner=lambda *a, **k: started.append(a[0])))
        self.empty()
        self.assertTrue(ci.kick(self.dir, now=NOW, dry_run=True, runner=lambda *a, **k: started.append(a[0])))
        self.assertEqual(started, [])
        ci.kick(self.dir, now=NOW, runner=lambda *a, **k: started.append(a[0]))
        self.assertIn("--unit=mc-ci-fallback", started[0])
        ag = load("mc-autogrind")
        with mock.patch.object(ag, "STATE", self.dir), mock.patch.object(ci, "kick", side_effect=AssertionError):
            ag.kick_ci_fallback(False)  # a test or a copy never reaches GitHub

    def test_pr_watch_does_not_move_the_card_during_the_restart(self):
        items = write(os.path.join(self.dir, "items.json"), json.dumps({"items": [
            {"id": "c1", "s": "partial", "l": f"https://github.com/{ci.REPO}/pull/7"}]}))
        fake = os.path.join(self.dir, "bin")
        os.mkdir(fake)
        write(os.path.join(fake, "gh"), """#!/bin/sh\necho '{"state":"CLOSED","closedAt":"2026-12-28T00:00:00Z"}'\n""", 0o755)
        env = dict(os.environ, HOME=self.dir, MC_SPAWN_STATE=self.dir, MC_ITEMS=items, PATH=fake + ":" + os.environ["PATH"],
                   MC_PRGUARD="off", MC_PRWATCH_LOG=os.path.join(self.dir, "log"))

        def watch(entry):
            ci.save_state(self.dir, {"repo": ci.REPO, "prs": {"7": entry} if entry else {}})
            r = subprocess.run([sys.executable, os.path.join(HERE, "..", "kit", "bin", "mc-prwatch"), "--dry-run"],
                               capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(r.returncode, 0, r.stderr)
            return "c1: partial" in r.stdout

        now = int(time.time() * 1000)
        self.assertTrue(watch(None))
        self.assertFalse(watch({"step": "reopen", "atMs": now - 3600_000}))
        self.assertFalse(watch({"step": "done", "atMs": now}))
        self.assertTrue(watch({"step": "done", "atMs": now - 3600_000}))
        self.assertTrue(watch({"step": "reopen", "atMs": now - 4 * 3600_000}))  # the switch does not run any more

    def test_the_short_close_is_not_kept_as_the_final_state(self):
        import mc_orphans
        fake = write(os.path.join(self.dir, "gh"), """#!/bin/sh\necho '{"state":"CLOSED"}'\n""", 0o755)
        env = {"MC_SPAWN_STATE": self.dir, "PATH": os.path.dirname(fake) + ":" + os.environ["PATH"], "MC_ORPHAN_GH": ""}
        with mock.patch.dict(os.environ, env):
            for entry, kept in (({"step": "reopen", "atMs": int(time.time() * 1000)}, {}), (None, {f"{ci.REPO}#7": "CLOSED"})):
                ci.save_state(self.dir, {"repo": ci.REPO, "prs": {"7": entry} if entry else {}})
                cache = {}
                self.assertEqual(mc_orphans.pr_state(ci.REPO, 7, cache), "CLOSED")
                self.assertEqual(cache, kept)

    def test_boat_handoff_during_the_short_close_is_not_complete(self):
        worker = load("mc-boat-worker")
        url = f"https://github.com/{ci.REPO}/pull/7"
        with mock.patch.dict(os.environ, MC_SPAWN_STATE=self.dir), \
             mock.patch.object(worker.mc_orphans, "pr_state", return_value="CLOSED"):
            for entry, done in (({"step": "reopen", "atMs": int(time.time() * 1000)}, False), (None, True)):
                ci.save_state(self.dir, {"repo": ci.REPO, "prs": {"7": entry} if entry else {}})
                self.assertEqual(worker._ensure_orphan_and_retarget("c1", url, sandbox_id="bx"), (None, done))

    def test_a_restarted_pr_is_not_shown_as_failed(self):
        import mc_prguard

        def check(run, conclusion, status="COMPLETED"):
            return {"__typename": "CheckRun", "workflowName": "CI", "name": "ci", "status": status, "conclusion": conclusion,
                    "detailsUrl": f"https://github.com/{ci.REPO}/actions/runs/{run}/job/1"}

        for checks, want in (([check(1, "CANCELLED"), check(2, "SUCCESS")], "ready"),
                             ([check(1, "CANCELLED"), check(2, "", "IN_PROGRESS")], "ci-pending"),
                             ([check(1, "CANCELLED")], "ci-failing"),
                             ([check(1, "SUCCESS"), check(2, "CANCELLED")], "ci-failing"),
                             ([check(1, "FAILURE"), check(2, "SUCCESS")], "ci-failing")):
            self.assertEqual(mc_prguard.pr_tier({"mergeable": "MERGEABLE", "statusCheckRollup": checks})[0], want)

    def test_ci_wait_does_not_take_the_restart_as_a_result(self):
        import mc_spawn_queue
        url = f"https://github.com/{ci.REPO}/pull/7"
        cancelled = {"state": "OPEN", "url": url,
                     "statusCheckRollup": [{"name": "ci", "status": "COMPLETED", "conclusion": "CANCELLED"}]}
        gh = os.path.join(self.dir, "gh")
        with mock.patch.dict(os.environ, MC_SPAWN_STATE=self.dir):
            for doc, normal in (({"state": "CLOSED", "url": url}, "closed"), (cancelled, "failed")):
                write(gh, f"#!/bin/sh\necho '{json.dumps(doc)}'\n", 0o755)
                for entry, want in ((None, normal), ({"step": "reopen", "atMs": int(time.time() * 1000)}, "pending")):
                    ci.save_state(self.dir, {"repo": ci.REPO, "prs": {"7": entry} if entry else {}})
                    for repo in (ci.REPO, None):  # None: the receipt names no repo
                        self.assertEqual(mc_spawn_queue.ci_state(7, repo, None, deps=mock.Mock(spec=["GH"], GH=gh))[0], want)


if __name__ == "__main__":
    unittest.main()
