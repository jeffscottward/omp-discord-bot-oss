#!/usr/bin/env python3
"""Tests: mc-spawn gives back its claims after a failed start (card fm-spawn-claim-release-file-undefined, 2026-11-10).

The claim release runs as an atexit handler. Python 3.13+ removes __main__'s __file__ before atexit handlers run, so a
handler that read __file__ raised NameError and the claims of a failed start stayed held (mc-spawn.log 2026-11-10
07:36:45, vertex-portal-shell-auth-timer-flake). mc-spawn now reads its path once at import (SELF/HERE).

Run: python3 scripts/test_mc_spawn_claim_release.py"""
import ast, atexit, datetime, glob, json, os, shutil, subprocess, sys, tempfile, unittest
from unittest import mock
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
SPAWN = os.path.join(HERE, "mc-spawn")
KIT = os.path.normpath(os.path.join(HERE, "..", "kit", "bin"))
TMP = tempfile.mkdtemp(prefix="mc-claim-release-test-")
atexit.register(shutil.rmtree, TMP, True)
sys.path.insert(0, KIT)
import mc_coord as fc  # noqa: E402


def env_for(name):
    d = os.path.join(TMP, name)
    os.makedirs(d)
    return d, {"MC_SPAWN_STATE": os.path.join(d, "state"), "MC_SPAWN_ITEMS": os.path.join(d, "items.json"),
               "MC_COORD": os.path.join(d, "coord.json"), "OMP_BOT_STACKS": os.path.join(d, "no-stacks.json")}


def hold(coord, card, resources):
    with fc.locked(coord) as d:
        fc.claim(d, card, resources, "wB:p0", fc.now_ms())


def held(coord, card):
    return sorted(c["resource"] for c in fc.read(coord)["claims"] if c.get("card") == card)


def log_text(env):
    p = os.path.join(env["MC_SPAWN_STATE"], "mc-spawn.log")
    return open(p).read() if os.path.exists(p) else ""


class ClaimRelease(unittest.TestCase):
    def test_release_at_exit_of_the_real_main_process(self):
        """mc-spawn run as __main__ (a copy whose main() is a failed start after a claim): the atexit release works."""
        d, env = env_for("main")
        os.makedirs(os.path.join(d, "scripts"))
        for _mod in sorted(glob.glob(os.path.join(HERE, "mc_spawn_*.py"))) + [os.path.join(HERE, "mc_env.py")]:
            os.symlink(_mod, os.path.join(d, "scripts", os.path.basename(_mod)))
        os.symlink(os.path.join(HERE, "..", "kit"), os.path.join(d, "kit"))  # HERE/../kit/bin, as in the repo
        src = open(SPAWN).read()
        tail = 'if __name__ == "__main__":\n    sys.exit(main())\n'
        self.assertTrue(src.endswith(tail), "mc-spawn's __main__ guard changed: update this test")
        # what coord_guard does on a claim, then the start fails before the tab exists (STARTED stays empty)
        copy = os.path.join(d, "scripts", "mc-spawn")
        with open(copy, "w") as f:
            f.write(src[:-len(tail)] + 'if __name__ == "__main__":\n'
                    '    CLAIMED.extend(["svc:demo", "pr:demo#1"])\n'
                    '    atexit.register(unclaim_if_not_started, "card-x")\n'
                    '    sys.exit(3)\n')
        hold(env["MC_COORD"], "card-x", ["svc:demo", "pr:demo#1", "branch:kept"])
        p = subprocess.run([sys.executable, copy], env={**os.environ, **env}, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 3, p.stderr)
        self.assertNotIn("NameError", p.stderr)
        self.assertNotIn("failed", log_text(env))
        self.assertEqual(held(env["MC_COORD"], "card-x"), ["branch:kept"])  # only what this spawn claimed is given back

    def test_release_without_module_file(self):
        """The module's __file__ gone (as for __main__ at exit): coord_mod and the release still work."""
        _, env = env_for("module")
        with mock.patch.dict(os.environ, env):  # MC_COORD is read at call time: keep it on the temp file throughout
            loader = SourceFileLoader("mc_spawn_claim_test", SPAWN)
            m = module_from_spec(spec_from_loader(loader.name, loader))
            loader.exec_module(m)
            hold(env["MC_COORD"], "card-y", ["svc:other"])
            del m.__dict__["__file__"]
            m.CLAIMED[:] = ["svc:other"]
            m.unclaim_if_not_started("card-y")
            self.assertEqual(held(env["MC_COORD"], "card-y"), [])
        self.assertNotIn("failed", log_text(env))

    def test_no_function_reads_file_late(self):
        """__file__ only at module level (SELF/HERE): any function in mc-spawn or mc_spawn_*.py may run from an atexit handler."""
        targets = [SPAWN, *sorted(glob.glob(os.path.join(HERE, "mc_spawn_*.py")))]
        late = []
        for path in targets:
            base = os.path.basename(path)
            tree = ast.parse(open(path, encoding="utf-8").read(), filename=path)
            for fn in ast.walk(tree):
                if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                    for n in ast.walk(fn):
                        if isinstance(n, ast.Name) and n.id == "__file__":
                            late.append(f"{base}:{n.lineno} (__file__)")
                        elif isinstance(n, ast.Attribute) and n.attr == "__file__":
                            late.append(f"{base}:{n.lineno} (.{n.attr})")
        self.assertEqual(late, [])

    def test_abandoned_planned_pane_ignored_while_working_and_partial_stay_protected(self):
        """Card fix-queued-already-running-limbo: unlinked non-working blocked pane on a planned card past
        LAUNCH_HOLD_S never blocks card_live_job or holds a stack slot; active working panes, fresh spawns,
        still-linked jobs, running cards, and partial blocked-receipt cards (sweep-dup-live-job) stay protected."""
        d, env = env_for("abandoned")
        os.makedirs(env["MC_SPAWN_STATE"], exist_ok=True)
        now_ms = 1_800_000_000_000
        old_ts = now_ms - 600_000  # 10 min ago (> LAUNCH_HOLD_S = 180 s)
        fresh_ts = now_ms - 30_000  # 30 s ago (< LAUNCH_HOLD_S)
        spawned_path = os.path.join(env["MC_SPAWN_STATE"], "spawned.jsonl")
        with open(spawned_path, "w") as f:
            for row in [
                {"card": "pl-unlinked", "pane": "wB:p46J", "tab": "wB:t1", "stack": "vertex", "tsMs": old_ts},
                {"card": "pl-still-linked", "pane": "wB:p46K", "tab": "wB:t2", "stack": "vertex", "tsMs": old_ts},
                {"card": "pl-linked-stale", "pane": "wB:p46Q", "tab": "wB:t6", "stack": "vertex", "tsMs": old_ts},
                {"card": "pl-working", "pane": "wB:p46L", "tab": "wB:t3", "stack": "vertex", "tsMs": old_ts},
                {"card": "pl-fresh", "pane": "wB:p46N", "tab": "wB:t4", "stack": "vertex", "tsMs": fresh_ts},
                {"card": "part-blocked", "pane": "wB:p46P", "tab": "wB:t5", "stack": "vertex", "tsMs": old_ts},
            ]:
                f.write(json.dumps(row) + "\n")
        panes = [
            {"pane_id": "wB:p46J", "tab_id": "wB:t1", "agent": "omp", "agent_status": "blocked", "terminal_title": "π > SIGNAL"},
            {"pane_id": "wB:p46K", "tab_id": "wB:t2", "agent": "omp", "agent_status": "blocked", "terminal_title": "π > LINKED"},
            {"pane_id": "wB:p46Q", "tab_id": "wB:t6", "agent": "omp", "agent_status": "blocked", "terminal_title": "π > STALE"},
            {"pane_id": "wB:p46L", "tab_id": "wB:t3", "agent": "omp", "agent_status": "working", "terminal_title": "π ⠇ WORK"},
            {"pane_id": "wB:p46N", "tab_id": "wB:t4", "agent": "omp", "agent_status": "blocked", "terminal_title": "π > FRESH"},
            {"pane_id": "wB:p46P", "tab_id": "wB:t5", "agent": "omp", "agent_status": "blocked", "terminal_title": "π > PARTIAL"},
        ]
        cards = [
            {"id": "pl-unlinked", "s": "planned", "stack": "vertex"},
            {"id": "pl-still-linked", "s": "planned", "stack": "vertex", "job": "wB:p46K", "beat": now_ms - 60_000},
            {"id": "pl-linked-stale", "s": "planned", "stack": "vertex", "job": "wB:p46Q"},
            {"id": "pl-working", "s": "planned", "stack": "vertex"},
            {"id": "pl-fresh", "s": "planned", "stack": "vertex"},
            {"id": "part-blocked", "s": "partial", "stack": "vertex"},
        ]
        with mock.patch.dict(os.environ, env):
            loader = SourceFileLoader("mc_spawn_abandoned_test", SPAWN)
            m = module_from_spec(spec_from_loader(loader.name, loader))
            loader.exec_module(m)
            with mock.patch.object(m, "_now_ms", return_value=now_ms), \
                 mock.patch.object(m, "dead_pane", return_value=None), \
                 mock.patch.object(m, "_live_worker_panes", return_value=set()), \
                 mock.patch.object(m, "reservations", return_value=[]), \
                 mock.patch.object(m, "claim_holder", return_value=None), \
                 mock.patch.object(m, "slot_freed_ms", return_value=0), \
                 mock.patch.object(m, "ci_wait_ms", return_value=None), \
                 mock.patch.object(m, "_receipt", return_value={}):
                self.assertIsNone(m.card_live_job("pl-unlinked", panes, cards))
                self.assertEqual(m.card_live_job("pl-still-linked", panes, cards), "wB:p46K")
                self.assertIsNone(m.card_live_job("pl-linked-stale", panes, cards))
                self.assertEqual(m.card_live_job("pl-working", panes, cards), "wB:p46L")
                self.assertEqual(m.card_live_job("pl-fresh", panes, cards), "wB:p46N")
                self.assertEqual(m.card_live_job("part-blocked", panes, cards), "wB:p46P")
                held_slots = m.live_slots("vertex", panes, cards)
                self.assertNotIn("pl-unlinked", held_slots)
                self.assertIn("pl-working", held_slots)
                self.assertIn("pl-fresh", held_slots)
                self.assertIn("part-blocked", held_slots)
                # running.json's last activity counts (card fm-spawn-drain-ps-lock: a wrong datetime call hid it): a
                # quiet pane of a planned card stays live for 600 s after it, whatever the older data says
                for age_s, live in ((60, True), (601, False)):
                    ms = now_ms - age_s * 1000
                    iso = datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
                    jobs = {"jobs": [{"id": "wB:p46Q", "active": iso}]}
                    self.assertEqual(m._pane_last_active_ms({}, panes[2], {"wB:p46Q": jobs["jobs"][0]}), ms)
                    with open(os.path.join(d, "running.json"), "w") as f:
                        json.dump(jobs, f)
                    self.assertEqual(m.card_live_job("pl-linked-stale", panes, cards), "wB:p46Q" if live else None)
                    self.assertEqual("pl-linked-stale" in m.live_slots("vertex", panes, cards), live)

    def test_abandoned_backlog_pane_ignored_like_planned(self):
        """Card spawn-abandoned-pane-backlog: a released backlog card whose old pane is quiet and blocked can start
        again (no exit 7) and holds no slot. The same limits as for a planned card stay: a working pane, a fresh spawn,
        recent activity, a live Boat/Mac worker, a CI wait and an owner park without a release keep the job live; every
        other card state is untouched."""
        d, env = env_for("abandoned-backlog")
        os.makedirs(env["MC_SPAWN_STATE"], exist_ok=True)
        now_ms = 1_800_000_000_000
        old_ts, fresh_ts = now_ms - 3_600_000, now_ms - 30_000
        rows = [  # card, state, pane status, extra card fields, spawn time, live job?
            ("bl-unlinked", "backlog", "blocked", {}, old_ts, False),
            ("bl-other-job", "backlog", "blocked", {"job": "wB:pOTHER"}, old_ts, False),
            ("bl-linked-quiet", "backlog", "blocked", {"job": "@", "beat": now_ms - 601_000}, old_ts, False),
            ("bl-linked-nodata", "backlog", "blocked", {"job": "@"}, old_ts, False),
            ("bl-linked-beat", "backlog", "blocked", {"job": "@", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-working", "backlog", "working", {}, old_ts, True),
            ("bl-fresh", "backlog", "blocked", {}, fresh_ts, True),
            ("bl-worker", "backlog", "blocked", {}, old_ts, True),
            # mc-autoclear accepts a tab label or code in `job`: recent activity counts for that link too
            ("bl-label-beat", "backlog", "blocked", {"job": "My Tab, 2", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-label-quiet", "backlog", "blocked", {"job": "My Tab, 2", "beat": now_ms - 601_000}, old_ts, False),
            ("pl-label-beat", "planned", "blocked", {"job": "My Tab, 2", "beat": now_ms - 60_000}, old_ts, True),
            # mc stores a label with a comma as a list of its parts
            ("bl-label-list", "backlog", "blocked", {"job": ["My Tab", "2"], "beat": now_ms - 60_000}, old_ts, True),
            ("bl-label-mixed", "backlog", "blocked", {"job": "My Tab, 2, wB:t4", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-label-part", "backlog", "blocked", {"job": "My Tab", "beat": now_ms - 60_000}, old_ts, False),
            # no row in running.json: the label cannot be read, so it counts as a link and the quiet limit decides
            ("bl-norow-beat", "backlog", "blocked", {"job": "My Tab, 2", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-norow-quiet", "backlog", "blocked", {"job": "My Tab, 2", "beat": now_ms - 601_000}, old_ts, False),
            ("pl-norow-beat", "planned", "blocked", {"job": "My Tab", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-norow-other-id", "backlog", "blocked", {"job": "wB:t4, x.service", "beat": now_ms - 60_000}, old_ts, False),
            ("bl-norow-mixed", "backlog", "blocked", {"job": "wB:t4, My Tab", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-norow-idlike", "backlog", "blocked", {"job": "fix:parser", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-norow-parked", "backlog", "blocked", {"job": "My Tab", "parkedBy": "https://discord.com/x"}, old_ts, True),
            ("bl-nolabel-beat", "backlog", "blocked", {"job": "My Tab", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-nocode-beat", "backlog", "blocked", {"job": "AB12", "beat": now_ms - 60_000}, old_ts, True),
            ("bl-other-label", "backlog", "blocked", {"job": "Other Tab", "beat": now_ms - 60_000}, old_ts, False),
            ("bl-code-beat", "backlog", "blocked", {"job": "AB12", "beat": now_ms - 60_000}, old_ts, True),
            # the owner parked it while its job waits for input: the job stays live until he releases the card
            ("bl-parked", "backlog", "blocked", {"job": "@", "parkedBy": "https://discord.com/x"}, old_ts, True),
            ("bl-owner-gate", "backlog", "blocked", {"job": "@", "n": "Needs the owner's approval to deploy"}, old_ts, True),
            ("bl-owner-risk", "backlog", "blocked", {"job": "@", "risk": "money"}, old_ts, True),
            ("pl-owner-risk", "planned", "blocked", {"job": "@", "risk": "money"}, old_ts, False),  # backlog only, as before
            ("bl-gate-unlinked", "backlog", "blocked", {"n": "No owner approval needed. Needs the owner's approval"}, old_ts, False),
            ("bl-parked-released", "backlog", "blocked", {"job": "@", "parkedBy": "https://discord.com/x", "autostart": "1"}, old_ts, False),
            ("run-quiet", "running", "blocked", {}, old_ts, True),
            ("part-quiet", "partial", "blocked", {}, old_ts, True),
            ("blk-quiet", "blocked", "blocked", {}, old_ts, True),
            ("wait-quiet", "waiting", "blocked", {}, old_ts, True),
            ("open-quiet", "open", "blocked", {}, old_ts, True),
        ]
        panes, cards, want = [], [], {}
        with open(os.path.join(env["MC_SPAWN_STATE"], "spawned.jsonl"), "w") as f:
            for i, (cid, state, status, extra, ts, live) in enumerate(rows):
                pane, tab = f"wB:p9{i}", f"wB:t9{i}"
                extra = {**extra, **({"job": pane} if extra.get("job") == "@" else {})}
                f.write(json.dumps({"card": cid, "pane": pane, "tab": tab, "stack": "infra", "tsMs": ts}) + "\n")
                panes.append({"pane_id": pane, "tab_id": tab, "agent": "omp", "agent_status": status, "terminal_title": "π > X"})
                cards.append({"id": cid, "s": state, "stack": "infra", **extra})
                want[cid] = pane if live else None
        worker = next(p["pane_id"] for p, c in zip(panes, cards) if c["id"] == "bl-worker")
        with open(os.path.join(d, "running.json"), "w") as f:
            json.dump({"jobs": [{"id": p["pane_id"], "tab": p["tab_id"], "tabLabel": None if "nolabel" in c["id"] else "my tab, 2",
                                 "code": None if "nocode" in c["id"] else "ab12"}
                                for p, c in zip(panes, cards) if "norow" not in c["id"]]}, f)
        with mock.patch.dict(os.environ, env):
            loader = SourceFileLoader("mc_spawn_abandoned_backlog_test", SPAWN)
            m = module_from_spec(spec_from_loader(loader.name, loader))
            loader.exec_module(m)
            with mock.patch.object(m, "_now_ms", return_value=now_ms), \
                 mock.patch.object(m, "dead_pane", return_value=None), \
                 mock.patch.object(m, "_live_worker_panes", return_value={worker}), \
                 mock.patch.object(m, "reservations", return_value=[]), \
                 mock.patch.object(m, "claim_holder", return_value=None), \
                 mock.patch.object(m, "slot_freed_ms", return_value=0), \
                 mock.patch.object(m, "_receipt", return_value={}):
                with mock.patch.object(m, "ci_wait_ms", return_value=None):
                    self.assertEqual({c["id"]: m.card_live_job(c["id"], panes, cards) for c in cards}, want)
                    self.assertEqual(set(m.live_slots("infra", panes, cards)), {cid for cid, pane in want.items() if pane})
                with mock.patch.object(m, "ci_wait_ms", side_effect=lambda cid: old_ts if cid == "bl-unlinked" else None), \
                     mock.patch.object(m, "ci_wait_done", return_value=False):
                    self.assertIn("bl-unlinked", m.live_slots("infra", panes, cards))  # a CI wait keeps its slot

    def test_unreadable_link_ends_after_the_quiet_limit(self):
        """A label that running.json cannot resolve, on an idle pane with no activity data, does not count as a link
        for ever: the spawn age decides after 600 s. A readable link on such a pane stays as before (not abandoned)."""
        _, env = env_for("unread-idle")
        with mock.patch.dict(os.environ, env):
            loader = SourceFileLoader("mc_spawn_unread_idle_test", SPAWN)
            m = module_from_spec(spec_from_loader(loader.name, loader))
            loader.exec_module(m)
            now, p = 1_800_000_000_000, {"pane_id": "wB:p1", "tab_id": "wB:t1", "agent_status": "idle"}
            for job, age_s, want in (("My Tab", 601, True), ("My Tab", 500, False), ("wB:p1", 601, False)):
                with self.subTest(job=job, age_s=age_s):
                    self.assertIs(m._is_abandoned_planned_pane({"id": "c", "s": "backlog", "job": job}, "wB:p1", now - age_s * 1000,
                                                               now, {"wB:p1": "wB:t1"}, set(), set(), {"wB:p1": p}, {}), want)

    def test_gave_card_back_reads_backlog_like_planned(self):
        """Card spawn-abandoned-pane-backlog: a job that ended (plain shell, card not linked to the pane) needs no
        channel and no alert, also when its card is in backlog by now. Any other state still alerts."""
        _, env = env_for("gave-back")
        with mock.patch.dict(os.environ, env):
            loader = SourceFileLoader("mc_spawn_gave_back_test", SPAWN)
            m = module_from_spec(spec_from_loader(loader.name, loader))
            loader.exec_module(m)
            for state, job, shell, back in (
                    ("planned", None, True, True), ("backlog", None, True, True), ("backlog", "wB:p2", True, True),
                    ("backlog", "wB:p1", True, False), ("backlog", None, False, False),
                    ("running", None, True, False), ("partial", None, True, False), ("done", None, True, False)):
                card = json.dumps({"id": "c1", "s": state, **({"job": job} if job else {})})
                with self.subTest(state=state, job=job, shell=shell), \
                     mock.patch.object(m, "run", return_value=subprocess.CompletedProcess([], 0, card, "")), \
                     mock.patch.object(m, "plain_shell", return_value=shell):
                    self.assertIs(m.gave_card_back("c1", "wB:p1"), back)


if __name__ == "__main__":
    unittest.main()
