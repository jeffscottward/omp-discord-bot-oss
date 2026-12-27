#!/usr/bin/env python3
"""Tests: fm-spawn --drain-queue reads `ps` and spawned.jsonl once per lock hold (card fm-spawn-drain-ps-lock).

2026-12-27 on omarchy-rig: with 8 waiting example-org rows a drain counted the slots of all 29 stacks again for each row.
It called `ps -eo args` and read spawned.jsonl (3800 rows) 233 times and held slots.lock 22-39 s of every minute.

Run: python3 scripts/test_fm_spawn_drain_lock.py"""
import atexit, contextlib, io, json, os, shutil, subprocess, sys, tempfile, unittest
from unittest import mock
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
SPAWN = os.path.join(HERE, "fm-spawn")
TMP = tempfile.mkdtemp(prefix="fm-drain-lock-test-")
atexit.register(shutil.rmtree, TMP, True)

NOW = 1_800_000_000_000
STACKS = 12
WAITING = 6
PS = ("ARGS\nbash\n"
      "python3 /x/scripts/fm-boat-worker --card s1-b --pane wB:p101\n"
      "python3 /x/scripts/fm-mac-worker --card s2-m --pane=wB:p102\n"
      "python3 /x/scripts/fm-boat-worker --card s4-b --pane wB:p104\n")
RIG, LANES = STACKS - 2, {"claude": STACKS - 2, "neon": 2, "mac": 1}  # live jobs; each lane has another number


def load(name):
    """fm-spawn as a module on a temp state: a full rig cap on stack `capped`, WAITING rig-only rows that wait for it,
    and one live job on each of STACKS other stacks (s1, s4: idle pane kept by a Boat worker, s2: by a Mac worker)."""
    d = os.path.join(TMP, name)
    state = os.path.join(d, "state")
    os.makedirs(state)
    spawned = [{"card": "cap-live", "pane": "wB:p1", "tab": "wB:t1", "stack": "capped", "tsMs": NOW - 3_600_000}]
    spawned += [{"card": f"s{i}-x", "pane": f"wB:p{100 + i}", "tab": f"wB:t{100 + i}", "stack": f"s{i}",
                 "tsMs": NOW - 3_600_000, **({"mode": "boat"} if i in (1, 4) else {"mode": "mac"} if i == 2 else {})}
                for i in range(STACKS)]
    cards = [{"id": e["card"], "s": "partial", "stack": e["stack"]} for e in spawned]
    queue = []
    for i in range(WAITING):
        task = os.path.join(d, f"w{i}.md")
        with open(task, "w") as f:
            f.write("# t\nFlow: short\nHost: rig\n")
        cards.append({"id": f"w{i}", "s": "planned", "stack": "capped"})
        queue.append({"id": f"q{i}", "tsMs": NOW - 60_000, "stack": "capped", "label": f"w{i}", "cwd": d, "task": task,
                      "card": f"w{i}", "boat": "off", "workspace": "wB"})
    for fn, rows in (("spawned.jsonl", spawned), ("queued.jsonl", queue)):
        with open(os.path.join(state, fn), "w") as f:
            f.writelines(json.dumps(r) + "\n" for r in rows)
    for path, obj in (("items.json", {"items": cards}), ("caps.json", {"capped": 1}), ("autogrind.json", {}),
                      ("running.json", {})):
        with open(os.path.join(d, path), "w") as f:
            json.dump(obj, f)
    env = {"FM_SPAWN_STATE": state, "FM_SPAWN_ITEMS": os.path.join(d, "items.json"), "FM_COORD": os.path.join(d, "coord.json"),
           "FM_SPAWN_RUNNING": os.path.join(d, "running.json"), "FM_SPAWN_RECEIPTS": os.path.join(d, "receipts"),
           "FM_SPAWN_CAPS": os.path.join(d, "caps.json"), "FM_AUTOGRIND_CONFIG": os.path.join(d, "autogrind.json"),
           "OMP_BOT_STACKS": os.path.join(d, "no-stacks.json"), "OMP_BOT_CONFIG": os.path.join(d, "no-config.json"),
           "FM_SPAWN_HERDR": "/bin/false", "FM_RIG_OVERFLOW_CAP": ""}
    panes = [{"pane_id": e["pane"], "tab_id": e["tab"], "workspace_id": "wB", "agent": "omp", "terminal_title": "x",
              "agent_status": "idle" if e.get("mode") else "working"} for e in spawned]
    return env, panes, cards


class DrainLock(unittest.TestCase):
    def setUp(self):
        self.env, self.panes, self.cards = load(self._testMethodName)
        p = mock.patch.dict(os.environ, self.env)
        p.start()
        self.addCleanup(p.stop)
        loader = SourceFileLoader(f"fm_spawn_{self._testMethodName}", SPAWN)
        self.m = m = module_from_spec(spec_from_loader(loader.name, loader))
        loader.exec_module(m)
        self.ps = self.reads = 0
        real_run, real_read = subprocess.run, m.read_jsonl

        def run(cmd, *a, **k):
            if list(cmd[:1]) == ["ps"]:
                self.ps += 1
                return subprocess.CompletedProcess(cmd, 0, PS, "")
            return real_run(cmd, *a, **k)

        def read(path):
            self.reads += path == m.SPAWNED
            return real_read(path)

        disk = mock.Mock(check_disk_headroom=lambda: {}, spawn_gate=lambda *a, **k: (False, "", None))
        for target, name, value in ((subprocess, "run", run), (m, "read_jsonl", read), (m, "_now_ms", lambda: NOW),
                                    (m, "panes", lambda: self.panes), (m, "dead_pane", lambda p: None),
                                    (m, "tab_cap", lambda ws, ps: None), (m, "maint_pause", lambda: None),
                                    (m, "dev_freeze", lambda: None), (m, "disk_mod", lambda: disk)):
            q = mock.patch.object(target, name, value)
            q.start()
            self.addCleanup(q.stop)

    def drain(self):
        """Dry-run drain; `ps` and `reads` count only what happens while slots.lock is held."""
        real = self.m.slots_lock

        @contextlib.contextmanager
        def lock():
            with real():
                self.ps = self.reads = 0
                yield
                self.held = (self.ps, self.reads)
        out = io.StringIO()
        with mock.patch.object(self.m, "slots_lock", lock), contextlib.redirect_stdout(out):
            self.assertEqual(self.m.drain_queue(True), 0)
        return out.getvalue()

    def test_a_drain_reads_ps_and_spawned_once(self):
        """Many waiting rows and many stacks: one `ps`, one spawned.jsonl read, one count over all stacks."""
        counts = []
        real = self.m.live_lane_counts
        with mock.patch.object(self.m, "live_lane_counts", lambda *a, **k: counts.append(real(*a, **k)) or counts[-1]):
            out = self.drain()
        self.assertNotIn("DRY would start", out)  # the cap of `capped` is full: each row was checked and waits
        self.assertEqual(self.held, (1, 1))
        self.assertEqual(len(counts), 1)
        self.assertEqual(counts[0], LANES)

    def test_free_slot_still_starts_one(self):
        """The shared read changes no decision: with the job gone the cap of 1 starts the oldest row, not the rest."""
        self.panes[:] = self.panes[1:]
        out = self.drain()
        self.assertEqual([ln for ln in out.splitlines() if ln.startswith("DRY would start")],
                         ["DRY would start queued w0 (stack capped, card w0)"])
        self.assertEqual(self.held, (1, 1))

    def test_worker_pane_holds_its_slot_in_a_snapshot(self):
        """An idle pane with a live Boat or Mac worker holds its slot, inside a snapshot as outside one."""
        want = [self.m.live_slots(s, self.panes, self.cards) for s in ("s1", "s2", "s3")]
        self.assertEqual(want, [{"s1-x": "wB:t101"}, {"s2-x": "wB:t102"}, {"s3-x": "wB:t103"}])
        with self.m.slot_snapshot():
            self.assertEqual([self.m.live_slots(s, self.panes, self.cards) for s in ("s1", "s2", "s3")], want)

    def test_a_lane_count_of_a_start_reads_once(self):
        """Outside a drain (a normal start) one lane count over all stacks reads `ps` and spawned.jsonl once."""
        self.assertEqual(self.m.live_lane_counts(self.panes, self.cards, res=[]), LANES)
        self.assertEqual((self.ps, self.reads), (1, 1))

    def test_each_lane_limit_uses_its_own_count(self):
        """10 rig jobs and 1 Mac job live, rig threshold 11, 2 slots: the first row fills the rig, the next rows go to
        the Mac while it has room (each selected row counts), then one row takes the free rig slot of its stack."""
        for name, obj in (("autogrind.json", {"rigOverflowThreshold": RIG + 1}), ("caps.json", {"capped": 3})):
            with open(os.path.join(os.path.dirname(self.env["FM_SPAWN_STATE"]), name), "w") as f:
                json.dump(obj, f)
        import fm_mac
        asked = []

        def decide(*, trigger, active_mac, **_):
            asked.append((trigger, active_mac))
            return active_mac < 3, "test"
        with mock.patch.object(fm_mac, "decide_mac_overflow", decide), \
             mock.patch.object(self.m, "_write_reserved", lambda rows: self.started.extend(rows)), \
             mock.patch.object(self.m, "launch_queued", lambda r: (True, "")):
            self.started = []
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(self.m.drain_queue(False), 0)
        rig = f"rig local jobs >= {RIG + 1}"
        self.assertEqual(asked, [(rig, 1), (rig, 2), (rig, 3), (rig, 3), (rig, 3)])
        self.assertEqual([(r["card"], r["laneModel"]) for r in self.started],
                         [("w0", None), ("w1", fm_mac.MAC_LANE_SENTINEL), ("w2", fm_mac.MAC_LANE_SENTINEL), ("w3", None)])

    def test_failed_ps_is_tried_once_more(self):
        """One failed `ps` hides no worker; two failures give no worker and no error."""
        ok, bad = subprocess.CompletedProcess([], 0, PS, ""), subprocess.CompletedProcess([], 1, "", "x")
        slow = subprocess.TimeoutExpired("ps", 5)
        panes = {"wB:p101", "wB:p102", "wB:p104"}
        for results, want, calls in (([bad, ok], panes, 2), ([slow, ok], panes, 2), ([ok], panes, 1), ([slow, bad], set(), 2)):
            with mock.patch.object(subprocess, "run", side_effect=results) as run:
                self.assertEqual(self.m._live_worker_panes(), want)
                self.assertEqual(run.call_count, calls)

    def test_boat_job_recorded_before_the_lock_is_no_rig_job(self):
        """A Boat start that records its row while the drain waits for the lock takes no rig slot of its stack."""
        real = self.m.slots_lock

        @contextlib.contextmanager
        def lock():  # the row appears after the drain read the cards and before it has the lock
            row = {"card": "cap-live", "pane": "wB:p1", "tab": "wB:t1", "stack": "capped", "tsMs": NOW - 1000, "mode": "boat"}
            with real(), open(self.m.SPAWNED, "w") as f:
                f.write(json.dumps(row) + "\n")
            with real():
                yield
        out = io.StringIO()
        with mock.patch.object(self.m, "slots_lock", lock), contextlib.redirect_stdout(out):
            self.m.drain_queue(True)
        self.assertIn("DRY would start queued w0", out.getvalue())

    def test_nothing_is_kept_after_the_block(self):
        """The next count after a snapshot (also one that ended in an error) reads again: no stale slot count."""
        m = self.m
        with self.assertRaises(KeyError), m.slot_snapshot():
            m.spawned_rows(), m.slot_worker_panes()
            with m.slot_snapshot():  # an inner block shares the outer one and does not end it
                m.spawned_rows(), m.slot_worker_panes()
            m.spawned_rows(), m.slot_worker_panes()
            self.assertEqual((self.ps, self.reads), (1, 1))
            raise KeyError
        with open(m.SPAWNED, "a") as f:
            f.write(json.dumps({"card": "new", "pane": "wB:p1", "stack": "capped"}) + "\n")
        self.assertEqual(m.spawned_rows()[-1]["card"], "new")
        m.spawned_rows(), m.slot_worker_panes()
        self.assertEqual((self.ps, self.reads), (2, 3))


if __name__ == "__main__":
    unittest.main()
