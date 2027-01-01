#!/usr/bin/env python3
"""Card boat-only-guard-and-watchdog: a boat-only job never falls back to the rig.

Covers mc_boat helpers, mc-spawn fail-closed starts (flag, card field, kill switch, queue rows, final gate),
mc-autogrind (pick waits, run() never synthesizes `--boat off`, launch/start_now pass --boat-only), the
mc-boat-worker GitLab rig fallback, and mc-boatguard wiring in mc-autoclear. The mc-boatguard watchdog itself is
covered by kit/bin/test_mc_boatguard.py."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import test_mc_boat as TB  # noqa: E402  (sets a temp MC_SPAWN_STATE and a dead post URL before mc_boat loads)
import mc_boat  # noqa: E402
import mc_boat_gitlab  # noqa: E402

SPAWN = os.path.join(HERE, "mc-spawn")
FAKE_HERDR = """#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
open({log!r}, "a").write(json.dumps(args) + "\\n")
if args[:2] == ["workspace", "list"]:
    print(json.dumps({{"result": {{"workspaces": [{{"workspace_id": "wT", "label": "Test"}}]}}}}))
elif args[:2] == ["pane", "list"]:
    print(json.dumps({{"result": {{"panes": [{{"pane_id": "wT:p0", "tab_id": "wT:t0", "workspace_id": "wT", "cwd": "/tmp"}}]}}}}))
elif args[:2] == ["tab", "list"]:
    print(json.dumps({{"result": {{"tabs": [{{"tab_id": "wT:t0"}}]}}}}))
elif args[:2] == ["tab", "create"]:
    print(json.dumps({{"result": {{"tab": {{"tab_id": "wT:t9"}}, "root_pane": {{"pane_id": "wT:p9"}}, "workspace": {{"workspace_id": "wT"}}}}}}))
elif args[:2] == ["pane", "process-info"]:
    print(json.dumps({{"result": {{"process_info": {{"foreground_processes": [{{"name": "bash"}}]}}}}}}))
elif args[:2] == ["pane", "wait-output"]:
    print(json.dumps({{"result": {{"matched": True}}}}))
else:
    print(json.dumps({{"ok": True}}))
"""


class Helpers(unittest.TestCase):
    def test_card_boat_only_values(self):
        for v in ("1", 1, True, "true", "YES", " on "):
            self.assertTrue(mc_boat.card_boat_only({"boatOnly": v}), v)
        for v in (None, "", "0", 0, False, "no", 2, "off"):
            self.assertFalse(mc_boat.card_boat_only({"boatOnly": v}), v)
        self.assertFalse(mc_boat.card_boat_only(None))
        self.assertFalse(mc_boat.card_boat_only({}))

    def test_refusal_text(self):
        self.assertIsNone(mc_boat.boat_only_refusal("base", "mapped", "c1"))
        msg = mc_boat.boat_only_refusal(None, "kill switch /x/boat.off", "c1")
        first = msg.splitlines()[0]
        self.assertTrue(first.startswith("mc-spawn: refused: boat-only card c1 has no Boat route (kill switch"))
        self.assertIn("never falls back to the rig", first)
        self.assertIn("mc field c1 boatOnly -", msg)
        self.assertEqual(mc_boat.EXIT_BOAT_ONLY, 10)

    def test_sandbox_receipt_does_not_hold_a_boat_only_card(self):
        """The receipt-based rig fallback reason never applies to a boat-only card (it would hold it forever)."""
        rec = {"card": "c1", "result": "blocked", "summary": "Boat sandbox cannot reach 127.0.0.1:47821"}
        self.assertEqual(mc_boat.local_only_reason(card={"id": "c1"}, receipt=rec), mc_boat.BOAT_FALLBACK_REASON)
        self.assertIsNone(mc_boat.local_only_reason(card={"id": "c1", "boatOnly": "1"}, receipt=rec))
        # Other local-only reasons still hold for a boat-only card (mc-spawn then refuses with exit 10).
        self.assertEqual(mc_boat.local_only_reason(card={"id": "c1", "boatOnly": "1", "bootGate": "x"}), "card bootGate")

    def test_worker_cmd_flag(self):
        self.assertNotIn("--boat-only", mc_boat.build_worker_cmd("base", label="l", task_file="/t"))
        self.assertIn("--boat-only", mc_boat.build_worker_cmd("base", label="l", task_file="/t", boat_only=True))

    def test_gitlab_rig_fallback_boat_only_never_sets_boat_off(self):
        with tempfile.TemporaryDirectory() as td:
            calls = []
            mc = lambda *a: calls.append(list(a))  # noqa: E731
            path = os.path.join(td, "fallback.jsonl")
            self.assertFalse(mc_boat_gitlab.rig_fallback("c1", "tunnel down", mc=mc, path=path, boat_only=True))
            self.assertFalse(any(c[:2] == ["field", "c1"] for c in calls), calls)
            self.assertEqual(calls[-1][:3], ["receipt", "c1", "blocked"])
            self.assertIn("boat-only card: no rig fallback", calls[-1][3])
            # The receipt text must not read as a Boat sandbox limit (that would hold the card on the rig route).
            self.assertIsNone(mc_boat.boat_fallback_local_reason(
                card={"id": "c1"}, receipt={"card": "c1", "result": "blocked", "summary": calls[-1][3]}))
            # Regression: a normal job still falls back once.
            calls.clear()
            self.assertTrue(mc_boat_gitlab.rig_fallback("c2", "tunnel down", mc=mc, path=path))
            self.assertIn(["field", "c2", "boat", "off"], calls)

    def test_mc_field_boat_only(self):
        """`mc field <id> boatOnly`: 1/yes store "1", other values are refused, a sandboxed job cannot remove it."""
        mc = os.path.join(HERE, "..", "kit", "bin", "mc")
        with tempfile.TemporaryDirectory() as td:
            items = os.path.join(td, "items.json")
            with open(items, "w") as f:
                json.dump({"items": [{"id": "c1", "t": "T", "s": "planned"}]}, f)
            env = {k: v for k, v in os.environ.items() if k != "MC_ISOLATE_ACTIVE"}
            env.update(MC_ITEMS=items, MC_AUTO="test")

            def field(val, **extra):
                return subprocess.run([sys.executable, mc, "field", "c1", "boatOnly", val], capture_output=True,
                                      text=True, env={**env, **extra}, timeout=30)

            def stored():
                with open(items) as f:
                    return json.load(f)["items"][0].get("boatOnly")

            self.assertEqual(field("yes").returncode, 0)
            self.assertEqual(stored(), "1")
            r = field("2")
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("boatOnly takes 1", r.stderr)
            r = field("-", MC_ISOLATE_ACTIVE="1")
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("owner rule", r.stderr)
            self.assertEqual(stored(), "1")
            self.assertEqual(field("-").returncode, 0)
            self.assertIsNone(stored())

    def test_worker_accepts_boat_only_flag(self):
        r = subprocess.run([sys.executable, os.path.join(HERE, "mc-boat-worker"), "--help"],
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("--boat-only", r.stdout)


class SpawnFailClosed(unittest.TestCase):
    """mc-spawn: a boat-only start without a Boat route is refused (exit 10); nothing is created."""

    def setUp(self):
        self.td = tempfile.mkdtemp(prefix="test-boat-only-")
        self.state = os.path.join(self.td, "state")
        os.makedirs(self.state)
        self.herdr_log = os.path.join(self.td, "herdr.jsonl")
        herdr = os.path.join(self.td, "herdr")
        with open(herdr, "w") as f:
            f.write(FAKE_HERDR.format(log=self.herdr_log))
        mc = os.path.join(self.td, "mc")
        with open(mc, "w") as f:
            f.write("#!/usr/bin/env python3\nprint('{}')\n")
        os.chmod(herdr, 0o755)
        os.chmod(mc, 0o755)
        self.items = os.path.join(self.td, "items.json")
        self.write_items([{"id": "c-flag", "t": "Code task", "s": "planned", "stack": "vertex", "risk": "code"},
                          {"id": "c-field", "t": "Code task", "s": "planned", "stack": "vertex", "risk": "code",
                           "boatOnly": "1"}])
        self.task = os.path.join(self.td, "task.md")
        with open(self.task, "w") as f:
            f.write("Flow: full\n\n## Goal\nDo work.\n\n## Acceptance check\n- Tests pass.\n")
        stacks = os.path.join(self.td, "stacks.json")
        with open(stacks, "w") as f:
            json.dump({"stacks": [{"name": "vertex", "areas": ["vertex"]}]}, f)
        ag_cfg = os.path.join(self.td, "autogrind.json")
        with open(ag_cfg, "w") as f:
            json.dump({"neonModel": "", "boatClaudeModel": ""}, f)
        self.env = {**os.environ, "MC_SPAWN_HERDR": herdr, "MC_SPAWN_MC": mc, "MC_SPAWN_STATE": self.state,
                    "MC_SPAWN_ITEMS": self.items, "MC_SPAWN_STACKS": stacks, "MC_AUTOGRIND_CONFIG": ag_cfg,
                    "MC_SPAWN_NO_WAITER": "1", "MC_SPAWN_POST_URL": "http://127.0.0.1:1/post", "MC_BOAT_MODE": "auto"}
        # A local bare origin: "vertex-research-public" maps to Boat env omp-public by name; "rig-tool" maps to nothing.
        init = TB.TestBoatLauncherResumeLocalOnly._init_bare_and_clone
        for sub in ("m", "u"):
            os.makedirs(os.path.join(self.td, sub))
        _, self.mapped, _ = init(self, os.path.join(self.td, "m"), "vertex-research-public")
        _, self.unmapped, _ = init(self, os.path.join(self.td, "u"), "rig-tool")

    def tearDown(self):
        subprocess.run(["rm", "-rf", self.td])

    def write_items(self, items):
        with open(self.items, "w") as f:
            json.dump({"items": items}, f)

    def spawn(self, cwd, card, *extra):
        return subprocess.run([sys.executable, SPAWN, "--label", "Boat only test", "--cwd", cwd, "--task", self.task,
                               "--card", card, "--stack", "vertex", "--workspace", "wT", "--base", "origin/main", *extra],
                              capture_output=True, text=True, env=self.env, timeout=60)

    def herdr_calls(self):
        if not os.path.exists(self.herdr_log):
            return []
        return [json.loads(ln) for ln in open(self.herdr_log)]

    def refused(self):
        p = os.path.join(self.state, "refused.jsonl")
        return [json.loads(ln) for ln in open(p)] if os.path.exists(p) else []

    def assert_nothing_created(self):
        self.assertFalse([c for c in self.herdr_calls() if c[:2] in (["tab", "create"], ["pane", "run"])])
        self.assertFalse(os.path.exists(os.path.join(self.state, "spawned.jsonl")))
        wts = [d for d in os.listdir(os.path.dirname(self.unmapped)) if "-wt-" in d]
        self.assertEqual(wts, [])

    def test_flag_unmapped_repo_refused(self):
        r = self.spawn(self.unmapped, "c-flag", "--boat-only")
        self.assertEqual(r.returncode, 10, r.stderr + r.stdout)
        self.assertIn("refused: boat-only card c-flag has no Boat route", r.stderr)
        self.assert_nothing_created()
        self.assertEqual([(x["card"], x["rc"]) for x in self.refused()], [("c-flag", 10)])
        # The explicit flag on a card start writes the card field (one source of truth for every later consumer).
        with open(os.path.join(self.state, "mc-spawn.log")) as f:
            self.assertIn("boat-only: set card c-flag boatOnly 1", f.read())

    def test_card_field_refused_without_flag(self):
        r = self.spawn(self.unmapped, "c-field")
        self.assertEqual(r.returncode, 10, r.stderr + r.stdout)
        self.assertIn("boat-only card c-field", r.stderr)
        self.assert_nothing_created()

    def test_kill_switch_refused_even_for_mapped_repo(self):
        open(os.path.join(self.state, "boat.off"), "w").close()
        r = self.spawn(self.mapped, "c-field", "--dry-run")
        self.assertEqual(r.returncode, 10, r.stderr + r.stdout)
        self.assertIn("kill switch", r.stderr)

    def test_explicit_boat_off_with_rig_need_is_refused(self):
        r = self.spawn(self.mapped, "c-flag", "--boat-only", "--boat", "off", "--rig-need", "GPU", "--dry-run")
        self.assertEqual(r.returncode, 10, r.stderr + r.stdout)
        self.assertIn("--boat off", r.stderr)

    def test_final_gate_claude_only_card_without_boat_claude_lane(self):
        """Owner 2026-12-01 (card boat-unified-model-priority): no provider-pinning; lane=claude card routes to Boat."""
        self.write_items([{"id": "c-claude", "t": "Code task", "s": "planned", "stack": "vertex", "risk": "code",
                           "lane": "claude", "boatOnly": "1"}])
        r = self.spawn(self.mapped, "c-claude", "--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertEqual(out["mode"], "boat")
        self.assertNotIn("Claude-only card without Boat Claude lane", r.stderr + r.stdout)

    def test_drain_wait_reason(self):
        """mc-spawn --drain-queue keeps a boat-only entry in place while it has no Boat route (takes no slot)."""
        sp = TB._load_script("mc-spawn")
        by_id = {"c-field": {"id": "c-field", "s": "planned", "risk": "code", "boatOnly": "1"},
                 "c-plain": {"id": "c-plain", "s": "planned", "risk": "code"}}
        row = {"card": "c-field", "cwd": self.unmapped, "task": self.task, "label": "x", "boat": "auto"}
        self.assertIn("boat-only: no Boat route now", sp.queued_boat_only_wait(row, by_id))
        self.assertIsNone(sp.queued_boat_only_wait({**row, "cwd": self.mapped}, by_id))
        self.assertIsNone(sp.queued_boat_only_wait({**row, "card": "c-plain"}, by_id))  # not boat-only: no wait
        # A carded row follows the card (lifted rule = no wait); a cardless row follows its own flag.
        self.assertIsNone(sp.queued_boat_only_wait({**row, "card": "c-plain", "boatOnly": True}, by_id))
        self.assertIn("boat-only", sp.queued_boat_only_wait({**row, "card": None, "boatOnly": True}, by_id))
        claude = {"c-claude": {"id": "c-claude", "s": "planned", "risk": "code", "lane": "claude", "boatOnly": "1"}}
        self.assertIsNone(sp.queued_boat_only_wait({**row, "card": "c-claude", "cwd": self.mapped}, claude))

    def test_drain_waits_while_items_unreadable(self):
        """Round-3 review: a carded entry never starts on the rig stand-in card while items.json cannot be read."""
        sp = TB._load_script("mc-spawn")
        with open(self.items, "w") as f:
            f.write("{broken")
        with unittest.mock.patch.object(sp, "ITEMS", self.items):
            why = sp.queued_boat_only_wait({"card": "c-field", "cwd": self.mapped, "task": self.task, "label": "x"}, {})
        self.assertIn("items.json unreadable", why)

    def test_mapped_repo_goes_to_boat(self):
        r = self.spawn(self.mapped, "c-field", "--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertEqual(out["mode"], "boat")
        self.assertEqual(out["boat_env"], "omp-public")

    def test_regression_without_boat_only_runs_local(self):
        r = self.spawn(self.unmapped, "c-flag", "--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertNotEqual(out.get("mode"), "boat")

    def test_real_boat_start_records_boat_only_row(self):
        r = self.spawn(self.mapped, "c-field")
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        with open(os.path.join(self.state, "spawned.jsonl")) as f:
            rows = [json.loads(ln) for ln in f]
        self.assertEqual(rows[-1]["mode"], "boat")
        self.assertNotIn("boatOnly", rows[-1])  # the card field is the one source of truth; no row copy
        self.assertIn("--boat-only", rows[-1]["boat_worker"])


class SpawnModule(unittest.TestCase):
    """mc-spawn functions: the final gate and queue persistence."""

    @classmethod
    def setUpClass(cls):
        cls.sp = TB._load_script("mc-spawn")

    def args(self, **kw):
        base = dict(boat_only=True, dry_run=True, card="c1", label="l", queue_id=None, queue_ts=0, stack="vertex",
                    cwd="/tmp", task="/tmp/t.md", slug=None, base=None, queue_spilled_from=None, model=None,
                    boat="auto", rig_need=None, no_worktree=False, queue_alerted=0, queue=None, queue_handoff=None,
                    isolate="auto", workspace="wT")
        base.update(kw)
        return argparse.Namespace(**base)

    def test_final_gate(self):
        self.assertEqual(self.sp.EXIT_BOAT_ONLY, mc_boat.EXIT_BOAT_ONLY)
        with unittest.mock.patch("sys.stderr"):
            # Claude-only card without a Boat Claude lane: mc-spawn's route block sets env None ("-> rig fallback").
            self.assertEqual(self.sp.boat_only_gate(self.args(), None, "Claude-only card without Boat Claude lane -> rig fallback"), 10)
        self.assertIsNone(self.sp.boat_only_gate(self.args(), "omp-public", "mapped"))
        self.assertIsNone(self.sp.boat_only_gate(self.args(boat_only=False), None, "local"))

    def test_queue_row_keeps_boat_only(self):
        e = self.sp.queue_entry(self.args(), "vertex", "wT")
        self.assertNotIn("boatOnly", e)  # a carded row follows the live card field
        # With a card, the card field decides at drain time (the owner can lift it in flight): no argv flag.
        self.assertNotIn("--boat-only", self.sp.queued_cmd(e))
        e_cardless = self.sp.queue_entry(self.args(card=None), "vertex", "wT")
        self.assertTrue(e_cardless["boatOnly"])
        self.assertIn("--boat-only", self.sp.queued_cmd(e_cardless))
        e2 = self.sp.queue_entry(self.args(boat_only=False), "vertex", "wT")
        self.assertNotIn("boatOnly", e2)
        self.assertNotIn("--boat-only", self.sp.queued_cmd(e2))


    def test_requeue_does_not_count_boat_only_refusal(self):
        a = self.args(dry_run=False, queue_id="q-bo", queue_attempts=2, queue_ts=1)
        self.sp.requeue_front(a, 10)
        rows = [r for r in self.sp.read_jsonl(self.sp.QUEUE) if r.get("id") == "q-bo"]
        self.assertEqual(len(rows), 1, "the entry must stay queued")
        self.assertEqual(rows[0]["attempts"], 2)
        # card=None: the drop writes no card note (never call the real mc from a test)
        self.sp.requeue_front(self.args(dry_run=False, queue_id="q-bo", queue_attempts=2, queue_ts=1, card=None), 1)
        self.assertEqual([r for r in self.sp.read_jsonl(self.sp.QUEUE) if r.get("id") == "q-bo"], [])  # 3rd failure

    def test_worker_reads_card_at_failure_time(self):
        """mc-boat-worker decides boat-only from the live card (the owner can set or lift it while the job runs)."""
        wk = TB._load_script("mc-boat-worker")
        card = {"id": "c1", "boatOnly": "1"}
        with unittest.mock.patch.object(wk, "_mc", lambda *a: subprocess.CompletedProcess(a, 0, json.dumps(card), "")):
            self.assertTrue(wk._card_boat_only("c1", False))
            card.pop("boatOnly")
            self.assertFalse(wk._card_boat_only("c1", True))  # lifted on the card: the start flag no longer counts
        with unittest.mock.patch.object(wk, "_mc", lambda *a: subprocess.CompletedProcess(a, 1, "", "no item")):
            self.assertTrue(wk._card_boat_only("c1", True))  # unreadable card: the start flag decides
        self.assertTrue(wk._card_boat_only(None, True))
        src = open(os.path.join(HERE, "mc-boat-worker"), encoding="utf-8").read()
        self.assertIn("rig_fallback(args.card, reason, mc=_mc, alert=_alert, boat_only=boat_only)", src)


class Autogrind(unittest.TestCase):
    _run_autogrind_hermetic = TB.TestAutogrindBoatFallbackGuard._run_autogrind_hermetic

    @classmethod
    def setUpClass(cls):
        cls.ag = TB._load_script("mc-autogrind")

    def ctx(self, boat_ok, lanes, cards):
        return {"byId": {c["id"]: c for c in cards}, "holds": set(), "cfg": dict(self.ag.DEFAULTS),
                "now": 1_760_000_000_000, "recent": {}, "freeze": None, "queued": set(), "budget": 5,
                "stackOf": lambda c: "meta-dev", "stale": lambda c: [], "tries": {}, "progress": {}, "receipts": {},
                "repo": lambda c, st, txt: ("/home/u/Github/trading/vertex-research-public", "named"),
                "boatOk": lambda c, st, txt: boat_ok, "lanes": {"meta-dev": dict(lanes)} if lanes is not None else None}

    def card(self, cid, **kw):
        return {"id": cid, "s": "planned", "t": "Fix chart layout in dashboard",
                "n": "Update chart width handling in src/chart.ts and verify with unit tests.", "risk": "code",
                "area": "meta-dev", **kw}

    def test_pick_waits_without_boat_route(self):
        c = self.card("c-bo", boatOnly="1")
        ctx = self.ctx(False, {"neon": 1, "boatclaude": 1, "claude": 2}, [c])
        starts, _ = self.ag.pick([c], ctx, {"meta-dev": 4})
        self.assertEqual(starts, [])
        self.assertEqual(ctx["waits"]["c-bo"][0], "external")
        self.assertIn("boat-only", ctx["waits"]["c-bo"][1])
        # No lane table (a stack without lanes): the route check still holds the card.
        ctx2 = self.ctx(False, None, [c])
        self.assertEqual(self.ag.pick([c], ctx2, {"meta-dev": 4})[0], [])

    def test_pick_never_takes_rig_claude_lane(self):
        c = self.card("c-bo", boatOnly="1")
        plain = self.card("c-plain")
        ctx = self.ctx(True, {"neon": 0, "boatclaude": 0, "claude": 2}, [c, plain])
        starts, _ = self.ag.pick([c, plain], ctx, {"meta-dev": 2})
        self.assertEqual([x["id"] for x, _ in starts], ["c-plain"])  # regression: a normal card still falls back
        self.assertEqual(ctx["laneOf"]["c-plain"], "claude")
        self.assertEqual(ctx["waits"]["c-bo"][0], "lane")
        self.assertIn("boat-only card: no free Boat lane slot", ctx["waits"]["c-bo"][1])

    def test_pick_uses_boat_lanes(self):
        c = self.card("c-bo", boatOnly="1")
        ctx = self.ctx(True, {"neon": 1, "boatclaude": 0, "claude": 1}, [c])
        starts, _ = self.ag.pick([c], ctx, {"meta-dev": 2})
        self.assertEqual(ctx["laneOf"]["c-bo"], "neon")
        ctx = self.ctx(True, {"neon": 0, "boatclaude": 1, "claude": 1}, [c])
        self.ag.pick([c], ctx, {"meta-dev": 2})
        self.assertEqual(ctx["laneOf"]["c-bo"], "boatclaude")

    def test_run_launches_with_boat_only(self):
        with tempfile.TemporaryDirectory() as td:
            c = self.card("c-bo", boatOnly="1")
            _, launched, _, _ = self._run_autogrind_hermetic(self.ag, td, [c], dry_run=False, lane_map={"c-bo": "neon"})
            self.assertEqual(len(launched), 1)
            self.assertTrue(launched[0]["boat_only"])
            self.assertNotEqual(launched[0]["boat"], "off")

    def test_run_never_forces_rig_claude_fallback(self):
        with tempfile.TemporaryDirectory() as td:
            c = self.card("c-bo", boatOnly="1")
            _, launched, mc_cmds, log = self._run_autogrind_hermetic(self.ag, td, [c], dry_run=False,
                                                                     lane_map={"c-bo": "claude"})
            self.assertEqual(launched, [])
            self.assertIn("boat-only card got the rig Claude lane", log)
            self.assertFalse(any("boat" in cmd and "off" in cmd for cmd in mc_cmds))

    def test_run_never_writes_boat_off_for_sandbox_receipt(self):
        with tempfile.TemporaryDirectory() as td:
            c = self.card("c-bo", boatOnly="1")
            rec = {"c-bo": {"result": "blocked", "summary": "Boat sandbox cannot reach 127.0.0.1:47821",
                            "tsMs": 1_760_000_000_000 - 20 * 60_000}}
            _, launched, mc_cmds, log = self._run_autogrind_hermetic(self.ag, td, [c], dry_run=False,
                                                                     lane_map={"c-bo": "neon"}, receipts=rec)
            # It starts on Boat again (no rig fallback, no endless wait); maxTries bounds the retries.
            self.assertEqual(len(launched), 1)
            self.assertTrue(launched[0]["boat_only"])
            self.assertNotEqual(launched[0]["boat"], "off")
            self.assertIn("starting on Boat again (no rig fallback)", log)
            self.assertFalse(any(cmd[-4:] == ["field", "c-bo", "boat", "off"] for cmd in mc_cmds))

    def test_rig_field_moves_the_next_start_but_not_of_a_boat_only_card(self):
        """Card boat-receipt-needs-rig-field: the field decides, whatever the summary says."""
        for cid, extra, off in (("c-bo", {"boatOnly": "1"}, False), ("c-plain", {}, True)):
            for need in ("option quotes", False):
                with self.subTest(cid=cid, need=need), tempfile.TemporaryDirectory() as td:
                    rec = {cid: {"card": cid, "result": "blocked", "host": "boat", "summary": "The source data is not in the checkout.",
                                 "needsRig": need, "tsMs": 1_760_000_000_000 - 20 * 60_000}}
                    _, launched, mc_cmds, _ = self._run_autogrind_hermetic(
                        self.ag, td, [self.card(cid, **extra)], dry_run=False, lane_map={cid: "claude" if off else "neon"}
                        if need and off else {cid: "neon"}, receipts=rec)
                    self.assertEqual(len(launched), 1)
                    to_rig = off and bool(need)
                    self.assertEqual(launched[0]["boat"] == "off", to_rig)
                    self.assertEqual(any(cmd[-4:] == ["field", cid, "boat", "off"] for cmd in mc_cmds), to_rig)

    def test_run_refuses_rig_override_card(self):
        with tempfile.TemporaryDirectory() as td:
            c = self.card("c-bo", boatOnly="1", boat="off", rigNeed="GPU")
            _, launched, _, log = self._run_autogrind_hermetic(self.ag, td, [c], dry_run=False,
                                                               lane_map={"c-bo": "neon"})
            self.assertEqual(launched, [])
            self.assertIn("boat-only card has a rig override", log)

    def test_run_dry_run_shows_flag(self):
        with tempfile.TemporaryDirectory() as td:
            c = self.card("c-bo", boatOnly="1")
            out, _, _, _ = self._run_autogrind_hermetic(self.ag, td, [c], dry_run=True, lane_map={"c-bo": "neon"})
            self.assertIn("--boat auto --boat-only", out)

    def test_launch_passes_flag(self):
        c = {"id": "c-bo", "t": "T"}
        ok, out = self.ag.launch(c, "meta-dev", "/tmp", "/tmp/b.md", True, boat="auto", boat_only=True)
        self.assertTrue(ok)
        self.assertIn("--boat-only", out)
        ok, out = self.ag.launch(c, "meta-dev", "/tmp", "/tmp/b.md", True, boat="auto")
        self.assertNotIn("--boat-only", out)

    def test_start_now_drops_automatic_boat_fallback_need(self):
        """Round-3 review: the Start button does not pass `--boat off` for an automatic "Boat fallback" need."""
        seen = []

        def spawn(cmd):
            seen.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, "", "")

        card = {"id": "c-bf", "t": "T", "s": "planned", "boatOnly": "1", "boat": "off",
                "rigNeed": "Boat fallback: Boat lanes full or closed; rig Claude lane"}
        m = unittest.mock
        with m.patch.object(self.ag.SP, "card_list", lambda: [card]), \
                m.patch.object(self.ag.SP, "card_live_job", lambda *a, **k: None), \
                m.patch.object(self.ag.SP, "panes", lambda: []), \
                m.patch.object(self.ag.SP, "card_stack", lambda c: "discord"), \
                m.patch.object(self.ag, "task_path", lambda c: "t.md"), \
                m.patch.object(self.ag, "open", m.mock_open(read_data="Flow: short\n"), create=True), \
                m.patch.object(self.ag, "holds", lambda: {}), m.patch.object(self.ag, "cfg", lambda: {}), \
                m.patch.object(self.ag, "gates_of", lambda c, ctx: []), \
                m.patch.object(self.ag, "receipts_map", lambda cards: {}), \
                m.patch.object(self.ag, "repo_choice", lambda c, t, s: ("/r", "task")), \
                m.patch.object(self.ag, "base_for", lambda cwd: "origin/main"), \
                m.patch.object(self.ag, "write_brief", lambda *a, **k: "/tmp/brief.md"), \
                m.patch.object(self.ag.SP, "read_jsonl", lambda p: []):
            try:
                self.ag.start_now("c-bf", spawn=spawn)
            except Exception:  # only the argv matters here
                pass
        self.assertTrue(seen)
        argv = seen[0]
        self.assertEqual(argv[argv.index("--boat") + 1], "auto")
        self.assertNotIn("--rig-need", argv)
        self.assertIn("--boat-only", argv)

    def test_start_now_passes_flag(self):
        seen = []

        def spawn(cmd):
            seen.append(cmd)
            return subprocess.CompletedProcess(cmd, 10, "", "mc-spawn: refused: boat-only card c-bo has no Boat route")

        card = {"id": "c-bo", "t": "T", "s": "planned", "boatOnly": "1"}
        m = unittest.mock
        with m.patch.object(self.ag.SP, "card_list", lambda: [card]), \
                m.patch.object(self.ag.SP, "card_live_job", lambda *a, **k: None), \
                m.patch.object(self.ag.SP, "panes", lambda: []), \
                m.patch.object(self.ag.SP, "card_stack", lambda c: "discord"), \
                m.patch.object(self.ag, "task_path", lambda c: "t.md"), \
                m.patch.object(self.ag, "open", m.mock_open(read_data="Flow: short\n"), create=True), \
                m.patch.object(self.ag, "holds", lambda: {}), m.patch.object(self.ag, "cfg", lambda: {}), \
                m.patch.object(self.ag, "gates_of", lambda c, ctx: []), \
                m.patch.object(self.ag, "receipts_map", lambda cards: {}), \
                m.patch.object(self.ag, "repo_choice", lambda c, t, s: ("/r", "task")), \
                m.patch.object(self.ag, "base_for", lambda cwd: "origin/main"), \
                m.patch.object(self.ag, "write_brief", lambda *a, **k: "/tmp/brief.md"), \
                m.patch.object(self.ag.SP, "read_jsonl", lambda p: []):
            try:
                res = self.ag.start_now("c-bo", spawn=spawn)
            except Exception as e:  # the mc-spawn argv is checked below; the result only when start_now returned
                res = {"error": repr(e)}
        self.assertTrue(seen, "mc-spawn was not called")
        self.assertIn("--boat-only", seen[0])
        self.assertEqual(res.get("result"), "refused", res)
        self.assertIn("boat-only card", res.get("why", ""))


class AutoclearWiring(unittest.TestCase):
    def test_autoclear_runs_boatguard_first(self):
        src = open(os.path.join(HERE, "..", "kit", "bin", "mc-autoclear"), encoding="utf-8").read()
        main_block = src[src.index('if __name__ == "__main__":'):]
        self.assertLess(main_block.index("run_boatguard("), main_block.index("main("))
        self.assertTrue(os.access(os.path.join(HERE, "..", "kit", "bin", "mc-boatguard"), os.X_OK))

    def test_failed_watchdog_runs_alert_once_and_recover(self):
        ac = TB._load_script(os.path.join("..", "kit", "bin", "mc-autoclear"))
        with tempfile.TemporaryDirectory() as td:
            bad, good = os.path.join(td, "bad"), os.path.join(td, "good")
            with open(bad, "w") as f:
                f.write("import sys\nsys.exit(3)\n")
            with open(good, "w") as f:
                f.write("pass\n")
            sent, state = [], os.path.join(td, "st.json")
            post = lambda t: sent.append(t) or True  # noqa: E731
            with unittest.mock.patch("builtins.print"):
                for _ in range(2):
                    self.assertEqual(ac.run_boatguard(False, tool=bad, post=post, state=state), "exit 3")
                self.assertEqual(sent, [])  # two failures: no alert yet
                ac.run_boatguard(False, tool=bad, post=post, state=state)
                ac.run_boatguard(False, tool=bad, post=post, state=state)
                self.assertEqual(len(sent), 1)  # third failure: one alert per incident
                self.assertIn("failed 3 runs in a row", sent[0])
                self.assertIsNone(ac.run_boatguard(False, tool=good, post=post, state=state))
                self.assertEqual(len(sent), 2)
                self.assertIn("runs again", sent[1])
                ac.run_boatguard(False, tool=good, post=post, state=state)
                self.assertEqual(len(sent), 2)  # recovery is posted once


if __name__ == "__main__":
    unittest.main()
