#!/usr/bin/env python3
"""Tests: mc-spawn --drain-queue reads `ps` and spawned.jsonl once per lock hold (card fm-spawn-drain-ps-lock).

2026-12-27 on omarchy-rig: with 8 waiting example-org rows a drain counted the slots of all 29 stacks again for each row.
It called `ps -eo args` and read spawned.jsonl (3800 rows) 233 times and held slots.lock 22-39 s of every minute.

Run: python3 scripts/test_mc_spawn_drain_lock.py"""
import atexit, contextlib, io, json, os, shutil, subprocess, sys, tempfile, unittest
from unittest import mock
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
SPAWN = os.path.join(HERE, "mc-spawn")
TMP = tempfile.mkdtemp(prefix="mc-drain-lock-test-")
atexit.register(shutil.rmtree, TMP, True)

NOW = 1_800_000_000_000
STACKS = 12
WAITING = 6
PS = ("ARGS\nbash\n"
      "python3 /x/scripts/mc-boat-worker --card s1-b --pane wB:p101\n"
      "python3 /x/scripts/mc-mac-worker --card s2-m --pane=wB:p102\n"
      "python3 /x/scripts/mc-boat-worker --card s4-b --pane wB:p104\n")
RIG, LANES = STACKS - 2, {"claude": STACKS - 2, "neon": 2, "mac": 1}  # live jobs; each lane has another number


def load(name):
    """mc-spawn as a module on a temp state: a full rig cap on stack `capped`, WAITING rig-only rows that wait for it,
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
            f.write("# t\nFlow: short\nHost: rig (GPU)\n")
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
    env = {"MC_SPAWN_STATE": state, "MC_SPAWN_ITEMS": os.path.join(d, "items.json"), "MC_COORD": os.path.join(d, "coord.json"),
           "MC_SPAWN_RUNNING": os.path.join(d, "running.json"), "MC_SPAWN_RECEIPTS": os.path.join(d, "receipts"),
           "MC_SPAWN_CAPS": os.path.join(d, "caps.json"), "MC_AUTOGRIND_CONFIG": os.path.join(d, "autogrind.json"),
           "OMP_BOT_STACKS": os.path.join(d, "no-stacks.json"), "OMP_BOT_CONFIG": os.path.join(d, "no-config.json"),
           "MC_SPAWN_HERDR": "/bin/false", "MC_RIG_OVERFLOW_CAP": ""}
    panes = [{"pane_id": e["pane"], "tab_id": e["tab"], "workspace_id": "wB", "agent": "omp", "terminal_title": "x",
              "agent_status": "idle" if e.get("mode") else "working"} for e in spawned]
    return env, panes, cards


class DrainLock(unittest.TestCase):
    def setUp(self):
        self.env, self.panes, self.cards = load(self._testMethodName)
        p = mock.patch.dict(os.environ, self.env)
        p.start()
        self.addCleanup(p.stop)
        loader = SourceFileLoader(f"mc_spawn_{self._testMethodName}", SPAWN)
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

    def test_a_mac_job_that_waits_for_ci_holds_no_mac_memory(self):
        """Card mac-ram-gate: only the reason "ci" on the Mac leaves the count; a rig job in CI wait keeps its slot."""
        real = self.m.live_slots

        def waits(stack, panes, cards, why=None):
            held = real(stack, panes, cards, why)
            if why is not None and stack in ("s2", "s3"):
                why.update(dict.fromkeys(held, "ci"))
            return held
        with mock.patch.object(self.m, "live_slots", waits):
            self.assertEqual(self.m.live_lane_counts(self.panes, self.cards, res=[]), {**LANES, "mac": 0})
            # the card started again in another live tab: it counts until its next "waiting on CI" receipt
            self.panes.append({"pane_id": "wB:p900", "tab_id": "wB:t900"})
            with open(self.m.SPAWNED, "a") as f:
                f.write(json.dumps({"card": "s2-x", "pane": "wB:p900", "stack": "s2", "tsMs": NOW, "mode": "mac"}) + "\n")
            for receipt_ms, mac in ((NOW - 1, 1), (NOW + 1, 0), (0, 0)):  # 0: a receipt without a time is the newest event
                with mock.patch.object(self.m, "ci_wait_ms", lambda cid, ms=receipt_ms: ms):
                    self.assertEqual(self.m.live_lane_counts(self.panes, self.cards, res=[]), {**LANES, "mac": mac})

    def test_each_lane_limit_uses_its_own_count(self):
        """10 rig jobs and 1 Mac job live, rig threshold 11, 2 slots: the first row fills the rig, the next rows go to
        the Mac while it has room (each selected row counts), then one row takes the free rig slot of its stack."""
        for name, obj in (("autogrind.json", {"rigOverflowThreshold": RIG + 1}), ("caps.json", {"capped": 3})):
            with open(os.path.join(os.path.dirname(self.env["MC_SPAWN_STATE"]), name), "w") as f:
                json.dump(obj, f)
        import mc_mac
        asked = []

        def decide(*, trigger, active_mac, **_):
            asked.append((trigger, active_mac))
            return active_mac < 3, "test"
        with mock.patch.object(mc_mac, "decide_mac_overflow", decide), \
             mock.patch.object(self.m, "_write_reserved", lambda rows: self.started.extend(rows)), \
             mock.patch.object(self.m, "launch_queued", lambda r: (True, "")):
            self.started = []
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(self.m.drain_queue(False), 0)
        rig = f"rig local jobs >= {RIG + 1}"
        self.assertEqual(asked, [(rig, 1), (rig, 2), (rig, 3), (rig, 3), (rig, 3)])
        self.assertEqual([(r["card"], r["laneModel"]) for r in self.started],
                         [("w0", None), ("w1", mc_mac.MAC_LANE_SENTINEL), ("w2", mc_mac.MAC_LANE_SENTINEL), ("w3", None)])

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

    def drain_with_change_before_lock(self, before, after):
        """A real drain. Card w0 has the fields `before`; another process sets the fields `after` and adds the queue
        entry of w0 just before the drain gets the lock. Returns (output, queued cards after the drain, started cards)."""
        self.panes[:] = self.panes[1:]  # the slot of `capped` is free
        items, queue = self.env["MC_SPAWN_ITEMS"], self.m.QUEUE
        w0 = next(c for c in self.cards if c["id"] == "w0")
        rows = self.m.read_jsonl(queue)

        def put(card, entries):
            w0.update(card)
            with open(items, "w") as f:
                json.dump({"items": self.cards}, f)
            self.m.write_jsonl(queue, entries)
        put(before, rows[1:])
        real, pending, started = self.m.slots_lock, [True], []

        @contextlib.contextmanager
        def lock():
            with real():
                if pending:  # only the first lock of the drain
                    pending.clear()
                    put(after, rows)
                yield
        out = io.StringIO()
        with mock.patch.object(self.m, "slots_lock", lock), contextlib.redirect_stdout(out), \
             mock.patch.object(self.m, "ci_watch", lambda dry: None), mock.patch.object(self.m, "log", lambda *a: None), \
             mock.patch.object(self.m, "launch_queued", lambda r: started.append(r["card"]) or (True, "")):
            self.assertEqual(self.m.drain_queue(False), 0)
        return out.getvalue(), [r["card"] for r in self.m.read_jsonl(queue)], started

    def test_card_queued_again_before_the_lock_is_not_dropped(self):
        """Card mc-drain-reads-cards-in-lock: a card that goes from running to planned and gets its queue entry while
        the drain waits for the lock starts. With the cards read before the lock the entry was dropped as running."""
        out, queued, started = self.drain_with_change_before_lock({"s": "running"}, {"s": "planned"})
        self.assertNotIn("dropped", out)
        self.assertEqual(started, ["w0"])
        self.assertEqual(queued, [f"w{i}" for i in range(1, WAITING)])

    def test_stop_note_removed_before_the_lock_is_not_used(self):
        """The same for a stopped card: the owner starts it again while the drain waits for the lock."""
        out, _, started = self.drain_with_change_before_lock({"n": "⏹️ Stopped by the owner"}, {"n": "start again"})
        self.assertNotIn("dropped", out)
        self.assertEqual(started, ["w0"])

    def test_card_stopped_before_the_lock_does_not_start(self):
        """The other way round: a card the owner stops while the drain waits for the lock leaves the queue."""
        out, queued, started = self.drain_with_change_before_lock({}, {"n": "⏹️ Stopped by the owner"})
        self.assertIn("dropped queued w0 (card w0: card stopped)", out)
        self.assertNotIn("w0", queued + started)

    def test_card_started_before_the_lock_does_not_start_twice(self):
        """A card that another process starts while the drain waits for the lock is not started a second time."""
        out, queued, started = self.drain_with_change_before_lock({}, {"s": "running"})
        self.assertIn("dropped queued w0 (card w0: running)", out)
        self.assertNotIn("w0", queued + started)

    def test_entry_waits_while_its_spawn_still_sets_the_card(self):
        """mc-spawn adds the queue entry first and sets the card to planned after it. Until that process ends (its guard
        reservation), the old card state does not drop the entry; it does not start either. After that the state counts."""
        self.panes[:] = self.panes[1:]  # the slot of `capped` is free
        for card, why in (({"s": "running"}, "running"), ({"s": "backlog"}, "backlog"),
                          ({"n": "⏹️ Stopped by the owner"}, "card stopped"), ({"s": "partial"}, None), ({}, None)):
            with self.subTest(why):
                w0 = next(c for c in self.cards if c["id"] == "w0")
                w0.update({"s": "planned", "n": "", **card})
                with open(self.env["MC_SPAWN_ITEMS"], "w") as f:
                    json.dump({"items": self.cards}, f)
                guard = {"pid": os.getpid(), "tsMs": NOW, "label": "w0", "card": "w0", "guard": True}
                self.m._write_reserved([guard])
                out = self.drain()
                self.assertNotIn("DRY would drop", out)
                self.assertNotIn("DRY would start queued w0", out)
                self.assertIn("w0 stays queued: its mc-spawn still sets the card", out)
                self.m._write_reserved([{**guard, "card": "w1"}])  # the spawn of another card keeps nothing
                self.assertIn(f"DRY would drop queued w0 (card w0: {why})" if why else "DRY would start queued w0",
                              self.drain())

    def test_a_held_handoff_keeps_the_need_of_its_row_on_the_card(self):
        """Card autogrind-desktop-job-sandbox: else the owner menu does not name Chrome and the card can start in the sandbox."""
        import mc_gates
        chrome = "the owner's signed-in Chrome on omarchy-rig"
        need = f"{chrome}, drive-screen"
        first = self.m.read_jsonl(self.m.QUEUE)
        items = {"items": self.cards}

        def drain(row, card=(), head="", fails=(), why="needs the desktop"):
            """The mc calls for card w0 when its hand-off is held; `head` is the header of the row's own task file."""
            self.cards[:] = [{**c, **dict(card)} if c["id"] == "w0" else c for c in self.cards if c.get("id")]
            with open(self.m.ITEMS, "w") as f:
                json.dump(items, f)
            path = os.path.join(TMP, "sweep-job.md")
            with open(path, "w") as f:
                f.write(f"# t\nFlow: short\n{head}\n")
            rows = [dict(r) for r in first]
            rows[0].update(handoff="sweep", task=path, **row)
            rows[1].update(handoff="sweep", rigNeed="GPU")
            self.m.write_jsonl(self.m.QUEUE, rows)
            calls, real = [], self.m.run

            def run(cmd, *a, **k):
                if cmd[0] != self.m.MC:
                    return real(cmd, *a, **k)
                calls.append(cmd[1:5])
                return subprocess.CompletedProcess(cmd, int(cmd[1] == "field" and cmd[3] in fails), "", "")
            with mock.patch.object(self.m, "run", run), mock.patch.object(self.m, "post", lambda *a, **k: (False, "test")), \
                    mock.patch.object(self.m, "launch_queued", lambda r: (False, "test")), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(self.m.drain_queue(False), 0)
            self.assertNotIn("w1", [c[1] for c in calls])
            self.assertEqual([c[0] for c in calls if c[1] == "w0"][-1:], ["set"], calls)
            self.assertIn(why, calls[-1][3])
            return calls
        both = [["field", "w0", "rigNeed", need], ["field", "w0", "host", "rig"]]
        self.assertEqual(drain({"rigNeed": need})[:-1], both)
        self.assertEqual(drain({}, head=f"Host: rig ({need})")[:-1], both)  # only the header of the row's file, which the card does not name
        self.assertTrue(mc_gates.card_needs_desktop({"rigNeed": both[0][3]}))
        failed = drain({"rigNeed": need}, fails=("rigNeed",))
        self.assertEqual(failed[:-1], [both[0], *both])  # tried twice
        self.assertIn(f"The card field rigNeed could not be set to: {need}.", failed[-1][3])
        self.assertEqual(drain({"rigNeed": need}, card={"rigNeed": "GPU", "host": "rig"})[:-1], [["field", "w0", "rigNeed", f"{need}; GPU"]])
        self.assertEqual(drain({"rigNeed": need}, card={"rigNeed": need, "host": "rig"})[:-1], [])
        # Card sandbox-relay-hold-release: the signed-in Chrome alone holds nothing, so it does not hide the desktop need of the row.
        self.assertEqual(drain({"rigNeed": need}, card={"rigNeed": chrome, "host": "rig"})[:-1], [["field", "w0", "rigNeed", f"{need}; {chrome}"]])
        # A row held by another gate still keeps the need: the menu names Chrome and the next start stays off Boat.
        self.assertEqual(drain({"rigNeed": chrome}, card={"rigNeed": "GPU", "host": "rig", "risk": "secrets"}, why="secrets")[:-1],
                         [["field", "w0", "rigNeed", f"{chrome}; GPU"]])
        guess = {"rigNeed": "desktop: guess from the note", "host": "rig", "risk": "secrets"}  # joined, the guess would hold the card
        self.assertEqual(drain({"rigNeed": chrome}, card=guess, why="secrets")[:-1], [["field", "w0", "rigNeed", chrome]])

    def test_handoff_reservation_uses_no_lane(self):
        """A --queue hand-off starts nothing, so its reservation is no rig job; the guard of a real start still is."""
        guard = {"pid": os.getpid(), "tsMs": NOW, "label": "w0", "card": "w0", "guard": True}
        self.assertEqual(self.m.live_lane_counts(self.panes, self.cards, res=[{**guard, "handoff": True}]), LANES)
        counted = self.m.live_lane_counts(self.panes, self.cards, res=[guard])
        self.assertEqual(sum(counted.values()), sum(LANES.values()) + 1)

    def test_done_card_is_dropped_while_its_spawn_runs(self):
        """A done card stays done (mc set refuses it), so its entry leaves the queue at once."""
        next(c for c in self.cards if c["id"] == "w0")["s"] = "done"
        with open(self.env["MC_SPAWN_ITEMS"], "w") as f:
            json.dump({"items": self.cards}, f)
        self.m._write_reserved([{"pid": os.getpid(), "tsMs": NOW, "label": "w0", "card": "w0", "guard": True}])
        self.assertIn("DRY would drop queued w0 (card w0: done)", self.drain())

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
