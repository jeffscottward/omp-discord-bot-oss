#!/usr/bin/env python3
"""Unit tests for host-side leftover fm-gate-* cleanup in scripts/fm-unblock
(card fm-unblock-gate-unit-cleanup-sandbox)."""
import datetime
import fcntl
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import stat
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_gates  # noqa: E402


def load_script(name, filename):
    loader = importlib.machinery.SourceFileLoader(name, os.path.join(HERE, filename))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


UB = load_script("fm_unblock_mod", "fm-unblock")
AG = load_script("fm_autogrind_mod", "fm-autogrind")


def write_exec(path, body):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(body)
    os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)


def make_fake_systemctl(tmp, log_path, *, is_active_out="inactive", is_active_rc=3,
                        disable_rc=0, disable_err="", reload_rc=0, reload_err=""):
    sc = os.path.join(tmp, "fake-systemctl")
    write_exec(
        sc,
        f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open({log_path!r}, "a", encoding="utf-8") as f:
    f.write(json.dumps(args) + "\\n")
if "is-active" in args:
    if {is_active_out!r}:
        print({is_active_out!r})
    sys.exit({is_active_rc})
if "disable" in args:
    if {disable_err!r}:
        print({disable_err!r}, file=sys.stderr)
    sys.exit({disable_rc})
if "daemon-reload" in args:
    if {reload_err!r}:
        print({reload_err!r}, file=sys.stderr)
    sys.exit({reload_rc})
sys.exit(0)
""",
    )
    return sc


def make_fake_fm(tmp, log_path, *, rc=0):
    fm = os.path.join(tmp, "fake-fm")
    write_exec(
        fm,
        f"""#!/usr/bin/env python3
import json, sys
with open({log_path!r}, "a", encoding="utf-8") as f:
    f.write(json.dumps(sys.argv[1:]) + "\\n")
sys.exit({rc})
""",
    )
    return fm


def read_jsonl(path):
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


class GateCleanupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.unit_dir = os.path.join(self.root, "systemd")
        self.bin_dir = os.path.join(self.root, "bin")
        self.backup_dir = os.path.join(self.root, "backups")
        self.state_dir = os.path.join(self.root, "state")
        self.out_dir = os.path.join(self.root, "out")
        os.makedirs(os.path.join(self.unit_dir, "timers.target.wants"), exist_ok=True)
        os.makedirs(self.bin_dir, exist_ok=True)
        os.makedirs(self.state_dir, exist_ok=True)
        self.sc_log = os.path.join(self.root, "systemctl.jsonl")
        self.fm_log = os.path.join(self.root, "fm.jsonl")
        self.now = int(datetime.datetime(2026, 11, 27, 19, 30, tzinfo=datetime.timezone.utc).timestamp() * 1000)

        self.alt_unit_dir = os.path.join(self.root, "share-systemd")
        self._orig = (UB.STATE, UB.SYSTEMCTL, UB.FM, UB.UNITDIR, UB.ALT_UNITDIR, UB.BIN_DIR, UB.BACKUP_DIR, UB.OUT_DIR, UB.HOME)
        UB.STATE = self.state_dir
        UB.SYSTEMCTL = make_fake_systemctl(self.root, self.sc_log)
        UB.FM = make_fake_fm(self.root, self.fm_log)
        UB.UNITDIR = self.unit_dir
        UB.ALT_UNITDIR = self.alt_unit_dir
        UB.BIN_DIR = self.bin_dir
        UB.BACKUP_DIR = self.backup_dir
        UB.OUT_DIR = self.out_dir

    def tearDown(self):
        UB.STATE, UB.SYSTEMCTL, UB.FM, UB.UNITDIR, UB.ALT_UNITDIR, UB.BIN_DIR, UB.BACKUP_DIR, UB.OUT_DIR, UB.HOME = self._orig
        self.tmp.cleanup()

    def make_inp(self, cards, *, units=None, gates_stale=False, run_stop=""):
        if units is None:
            units = UB.gate_units(self.unit_dir)
        return {
            "cards": cards,
            "byId": {c["id"]: c for c in cards},
            "receipts": {},
            "gates": {"updatedMs": self.now, "run": {"stop": run_stop} if run_stop else {}, "cards": {}},
            "gatesStale": gates_stale,
            "units": units,
            "unitDir": self.unit_dir,
            "kinds": fm_gates.load_gate_kinds(),
            "now": self.now,
            "itemsMtime": self.now,
        }

    def add_gate_unit(self, name, *, card=None, enabled=True, with_service=True, with_script=False,
                      svc_type="oneshot", restart="", timer_unit="", extra_timer="", extra_svc="",
                      exec_start=None, on_calendar="2026-11-06 16:30:00 America/New_York", script_body=None):
        t_lines = ["[Unit]"]
        if card:
            t_lines.append(f"X-FmGate-Card={card}")
        t_lines += ["[Timer]", f"OnCalendar={on_calendar}"]
        if timer_unit:
            t_lines.append(f"Unit={timer_unit}")
        if extra_timer:
            t_lines.append(extra_timer)
        t_path = os.path.join(self.unit_dir, name + ".timer")
        with open(t_path, "w", encoding="utf-8") as f:
            f.write("\n".join(t_lines) + "\n")
        if enabled:
            os.symlink(t_path, os.path.join(self.unit_dir, "timers.target.wants", name + ".timer"))
        s_path = os.path.join(self.unit_dir, name + ".service")
        script_path = os.path.join(self.bin_dir, name)
        if with_script:
            body = script_body or f"#!/usr/bin/env bash\nCARD={card or name[len('fm-gate-'):]}\necho ok\n"
            write_exec(script_path, body)
        if with_service:
            s_lines = ["[Unit]", f"Description=Gate for {name}", "[Service]"]
            if svc_type is not None:
                s_lines.append(f"Type={svc_type}")
            if restart:
                s_lines.append(f"Restart={restart}")
            if exec_start is not None:
                s_lines.append(f"ExecStart={exec_start}")
            elif with_script:
                s_lines.append(f"ExecStart={script_path}")
            else:
                cid = card or name[len("fm-gate-"):]
                s_lines.append(f"ExecStart=/bin/bash -c 'fm set {cid} planned'")
            if extra_svc:
                s_lines.append(extra_svc)
            with open(s_path, "w", encoding="utf-8") as f:
                f.write("\n".join(s_lines) + "\n")
        return t_path, s_path, script_path

    def test_done_card_cleans_unit_verifies_backup_and_closes_legacy_card(self):
        t_path, s_path, script_path = self.add_gate_unit("fm-gate-alpha", card="card-alpha", with_script=True)
        hashes = {
            os.path.basename(p): hashlib.sha256(open(p, "rb").read()).hexdigest()
            for p in (t_path, s_path, script_path)
        }
        cards = [
            {"id": "card-alpha", "s": "done", "t": "Alpha"},
            {"id": "heal-gate-unit-alpha", "s": "partial", "t": "Legacy heal card"},
        ]
        inp = self.make_inp(cards)
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, ["fm-gate-alpha"])
        self.assertEqual(fb, [])
        self.assertEqual(inp["units"], [])
        self.assertFalse(os.path.exists(t_path))
        self.assertFalse(os.path.exists(s_path))
        self.assertFalse(os.path.exists(script_path))
        self.assertFalse(os.path.lexists(os.path.join(self.unit_dir, "timers.target.wants", "fm-gate-alpha.timer")))

        bdir = os.path.join(self.backup_dir, "2026-11-27-alpha")
        self.assertTrue(os.path.isdir(bdir))
        manifest = json.load(open(os.path.join(bdir, "manifest.json"), encoding="utf-8"))
        self.assertEqual(manifest["unit"], "fm-gate-alpha")
        self.assertEqual(manifest["card"], "card-alpha")
        self.assertEqual(manifest["cardState"], "done")
        for entry in manifest["files"]:
            base = os.path.basename(entry["backup"])
            self.assertEqual(entry["sha256"], hashes[base])
            self.assertEqual(hashlib.sha256(open(entry["backup"], "rb").read()).hexdigest(), hashes[base])

        sc_calls = read_jsonl(self.sc_log)
        self.assertEqual(sc_calls, [
            ["--user", "is-active", "fm-gate-alpha.service"],
            ["--user", "disable", "--now", "fm-gate-alpha.timer"],
            ["--user", "daemon-reload"],
        ])
        fm_calls = read_jsonl(self.fm_log)
        self.assertEqual(len(fm_calls), 1)
        self.assertEqual(fm_calls[0][:3], ["set", "heal-gate-unit-alpha", "done"])
        self.assertEqual(inp["byId"]["heal-gate-unit-alpha"]["s"], "done")

    def test_missing_card_bound_cleaned_unbound_refused_and_empty_store_guarded(self):
        # Bound via X-FmGate-Card -> cleaned when items.json is non-empty
        t1, s1, _ = self.add_gate_unit("fm-gate-bound", card="gone-bound")
        # Unbound (slug fallback only, no .service and no X-FmGate-Card) -> refused with #owner-manual fallback
        t2, _, _ = self.add_gate_unit("fm-gate-unbound", card=None, with_service=False)
        cards = [{"id": "other-card", "s": "planned", "t": "Keep store non-empty"}]

        # Empty items.json guard: nothing touched and no fallback filed
        empty_inp = self.make_inp([])
        cleaned0, fb0 = UB.cleanup_gate_units(empty_inp)
        self.assertEqual((cleaned0, fb0), ([], []))
        self.assertTrue(os.path.exists(t1))
        self.assertTrue(os.path.exists(t2))

        inp = self.make_inp(cards)
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, ["fm-gate-bound"])
        self.assertFalse(os.path.exists(t1))
        self.assertFalse(os.path.exists(s1))
        self.assertTrue(os.path.exists(t2))
        self.assertEqual(len(fb), 1)
        self.assertEqual(fb[0][0], "heal-gate-cleanup-unbound")
        self.assertEqual(fb[0][3], "blocked")
        self.assertIn("#owner-manual", fb[0][2])

    def test_active_cards_and_multicard_scripts_left_untouched(self):
        for st in ("planned", "partial", "running", "waiting", "backlog"):
            self.add_gate_unit(f"fm-gate-{st}", card=f"c-{st}")
        # Multi-card script with one done + one planned card -> untouched
        self.add_gate_unit(
            "fm-gate-multi-active",
            with_script=True,
            script_body="#!/usr/bin/env bash\nfm set c-done planned\nfm set c-planned planned\n",
        )
        # Multi-card script with one done + one missing card -> refused (not auto-deleted)
        t_mm, _, _ = self.add_gate_unit(
            "fm-gate-multi-missing",
            with_script=True,
            script_body="#!/usr/bin/env bash\nfm set c-done planned\nfm set c-gone planned\n",
        )
        cards = [{"id": f"c-{st}", "s": st, "t": st} for st in ("planned", "partial", "running", "waiting", "backlog")]
        cards.append({"id": "c-done", "s": "done", "t": "done"})
        inp = self.make_inp(cards)
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, [])
        self.assertEqual([x[0] for x in fb], ["heal-gate-cleanup-multi-missing"])
        self.assertTrue(os.path.exists(t_mm))
        self.assertEqual(read_jsonl(self.sc_log), [])

    def test_dry_run_and_pause_gates_have_zero_side_effects(self):
        t_path, s_path, script_path = self.add_gate_unit("fm-gate-dry", card="c-done", with_script=True)
        cards = [{"id": "c-done", "s": "done", "t": "Done"}]
        inp = self.make_inp(cards)
        cleaned, fb = UB.cleanup_gate_units(inp, dry=True)
        self.assertEqual(cleaned, ["fm-gate-dry"])
        self.assertEqual(fb, [])
        self.assertTrue(os.path.exists(t_path))
        self.assertTrue(os.path.exists(s_path))
        self.assertTrue(os.path.exists(script_path))
        self.assertFalse(os.path.exists(self.backup_dir))
        self.assertEqual(read_jsonl(self.sc_log), [])

        # Pause gates: FM_UNBLOCK_OFF=1, STATE/off, gatesStale, run.stop
        os.environ["FM_UNBLOCK_OFF"] = "1"
        try:
            self.assertIn("FM_UNBLOCK_OFF=1", UB.actors_paused(inp))
            UB.run_all(UB.build_traces(inp), inp, dry=False, judge_ok=False)
            self.assertTrue(os.path.exists(t_path))
        finally:
            os.environ.pop("FM_UNBLOCK_OFF", None)

        open(os.path.join(self.state_dir, "off"), "w").write("1")
        self.assertIn("kill switch", UB.actors_paused(inp))
        os.unlink(os.path.join(self.state_dir, "off"))

        stale_inp = self.make_inp(cards, gates_stale=True)
        self.assertTrue(bool(UB.actors_paused(stale_inp)))
        stopped_inp = self.make_inp(cards, run_stop="paused")
        self.assertTrue(bool(UB.actors_paused(stopped_inp)))

    def test_non_gate_names_and_traversal_rejected(self):
        cards = [{"id": "c-done", "s": "done", "t": "Done"}]
        bad_units = [
            {"name": "market-watch-bot", "card": "c-done", "cards": ["c-done"], "cardBound": True},
            {"name": "../fm-gate-evil", "card": "c-done", "cards": ["c-done"], "cardBound": True},
            {"name": "fm-gate-UPPER", "card": "c-done", "cards": ["c-done"], "cardBound": True},
            {"name": "fm-gate-a/b", "card": "c-done", "cards": ["c-done"], "cardBound": True},
        ]
        inp = self.make_inp(cards, units=bad_units)
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual((cleaned, fb), ([], []))
        self.assertEqual(read_jsonl(self.sc_log), [])

    def test_daemon_and_trading_safety_guards_refuse_and_autogrind_skips_fallback(self):
        # 1. Missing Type= (implicit Type=simple)
        t_notype, _, _ = self.add_gate_unit("fm-gate-notype", card="c-done", svc_type=None)
        # 2. Type=simple
        t_simple, _, _ = self.add_gate_unit("fm-gate-simple", card="c-done", svc_type="simple")
        # 3. Restart=always
        t_restart, _, _ = self.add_gate_unit("fm-gate-restart", card="c-done", restart="always")
        # 4. Timer targets foreign trading service
        t_foreign, _, _ = self.add_gate_unit("fm-gate-trading", card="c-done", timer_unit="market-watch-bot.service")
        # 5. Foreign Requires=
        t_req, _, _ = self.add_gate_unit("fm-gate-req", card="c-done", extra_svc="Requires=market-watch-bot.service")
        # 6. Symlinked helper script
        outside = os.path.join(self.root, "outside.sh")
        write_exec(outside, "#!/usr/bin/env bash\necho hi\n")
        sym_script = os.path.join(self.bin_dir, "fm-gate-symink")
        os.symlink(outside, sym_script)
        t_sym, _, _ = self.add_gate_unit("fm-gate-symink", card="c-done", exec_start=sym_script)

        cards = [{"id": "c-done", "s": "done", "t": "Done"}]
        inp = self.make_inp(cards)
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, [])
        self.assertEqual(len(fb), 6)
        for p in (t_notype, t_simple, t_restart, t_foreign, t_req, t_sym):
            self.assertTrue(os.path.exists(p))
        self.assertEqual(read_jsonl(self.sc_log), [])

        # Verify heal() files blocked cards without --risk code and fm-autogrind skips them
        filed_n = UB.heal(UB.build_traces(inp), inp, dry=False, limit=10, extra=fb)
        self.assertEqual(filed_n, 6)
        fm_calls = read_jsonl(self.fm_log)
        self.assertEqual(len(fm_calls), 6)
        for call in fm_calls:
            self.assertEqual(call[0], "add")
            self.assertEqual(call[2], "blocked")
            self.assertNotIn("--risk", call)
            self.assertIn("#owner-manual", call[-1])
            # Even if someone manually changed status to planned, fm-autogrind skips #owner-manual
            cand = {"id": call[1], "s": "planned", "t": call[4], "n": call[-1]}
            ctx = {"byId": {}, "holds": set(), "cfg": {"maxTries": 2, "retryHours": 24}, "now": self.now,
                   "recent": {}, "freeze": None, "queued": set(), "tries": {}, "progress": {}, "receipts": {},
                   "today": datetime.date(2026, 11, 27), "stack": "infra", "taskText": ""}
            self.assertEqual(AG.skip_reason(cand, ctx), "owner-manual")

    def test_external_references_and_dropins_refuse_and_transition_legacy_card(self):
        t_ref, _, _ = self.add_gate_unit("fm-gate-refd", card="c-done")
        # Another active service references fm-gate-refd
        with open(os.path.join(self.unit_dir, "other.service"), "w", encoding="utf-8") as f:
            f.write("[Unit]\nAfter=fm-gate-refd.service\n")
        # Drop-in directory exists for fm-gate-dropin
        t_drop, _, _ = self.add_gate_unit("fm-gate-dropin", card="c-done")
        os.makedirs(os.path.join(self.unit_dir, "fm-gate-dropin.timer.d"), exist_ok=True)
        # Non-timers wants symlink for fm-gate-wanted
        t_want, _, _ = self.add_gate_unit("fm-gate-wanted", card="c-done")
        os.makedirs(os.path.join(self.unit_dir, "default.target.wants"), exist_ok=True)
        os.symlink(t_want, os.path.join(self.unit_dir, "default.target.wants", "fm-gate-wanted.timer"))
        # Comment-only mention and .bak- file must NOT count as references
        t_ok, _, _ = self.add_gate_unit("fm-gate-cleanok", card="c-done")
        with open(os.path.join(self.unit_dir, "comment.service"), "w", encoding="utf-8") as f:
            f.write("# mentions fm-gate-cleanok only in a comment\n[Service]\nType=oneshot\n")
        with open(os.path.join(self.unit_dir, "fm-gate-cleanok.timer.bak-20261111"), "w", encoding="utf-8") as f:
            f.write("[Timer]\nUnit=fm-gate-cleanok.service\n")

        cards = [
            {"id": "c-done", "s": "done", "t": "Done"},
            {"id": "heal-gate-unit-refd", "s": "planned", "t": "Legacy"},
        ]
        inp = self.make_inp(cards)
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, ["fm-gate-cleanok"])
        self.assertFalse(os.path.exists(t_ok))
        for p in (t_ref, t_drop, t_want):
            self.assertTrue(os.path.exists(p))
        # Legacy heal-gate-unit-refd transitioned in-place to blocked; no duplicate heal-gate-cleanup-refd
        self.assertEqual(sorted(x[0] for x in fb), ["heal-gate-cleanup-dropin", "heal-gate-cleanup-wanted"])
        fm_calls = read_jsonl(self.fm_log)
        self.assertEqual(fm_calls[0][:3], ["set", "heal-gate-unit-refd", "blocked"])
        self.assertIn("#owner-manual", fm_calls[0][3])

    def test_active_service_defers_without_error_or_fallback(self):
        t_path, _, _ = self.add_gate_unit("fm-gate-busy", card="c-done")
        UB.SYSTEMCTL = make_fake_systemctl(self.root, self.sc_log, is_active_out="activating", is_active_rc=0)
        inp = self.make_inp([{"id": "c-done", "s": "done", "t": "Done"}])
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual((cleaned, fb), ([], []))
        self.assertTrue(os.path.exists(t_path))
        self.assertFalse(os.path.exists(os.path.join(self.state_dir, "cleanup.json")))

    def test_transient_systemctl_failure_backoff_escalation_and_recovery(self):
        t_path, s_path, _ = self.add_gate_unit("fm-gate-flaky", card="c-done")
        UB.SYSTEMCTL = make_fake_systemctl(self.root, self.sc_log, disable_rc=1, disable_err="D-Bus unavailable")
        cards = [{"id": "c-done", "s": "done", "t": "Done"}]

        # 1st transient failure: originals untouched, error recorded, no fallback card yet
        inp1 = self.make_inp(cards)
        c1, fb1 = UB.cleanup_gate_units(inp1)
        self.assertEqual((c1, fb1), ([], []))
        self.assertTrue(os.path.exists(t_path))
        self.assertTrue(os.path.exists(s_path))

        # Within cooldown: skipped without calling systemctl again
        prev_calls = len(read_jsonl(self.sc_log))
        inp_cool = self.make_inp(cards)
        inp_cool["now"] = self.now + 60_000
        self.assertEqual(UB.cleanup_gate_units(inp_cool), ([], []))
        self.assertEqual(len(read_jsonl(self.sc_log)), prev_calls)

        # After cooldown (2nd consecutive failure): escalates to blocked #owner-manual fallback
        inp2 = self.make_inp(cards)
        inp2["now"] = self.now + UB.CLEANUP_RETRY_MS + 1000
        c2, fb2 = UB.cleanup_gate_units(inp2)
        self.assertEqual(c2, [])
        self.assertEqual(len(fb2), 1)
        self.assertEqual(fb2[0][0], "heal-gate-cleanup-flaky")
        self.assertEqual(fb2[0][3], "blocked")

        # Recovery after D-Bus returns: cleans unit and closes fallback card
        UB.SYSTEMCTL = make_fake_systemctl(self.root, self.sc_log, disable_rc=0)
        cards_with_fb = cards + [{"id": "heal-gate-cleanup-flaky", "s": "blocked", "t": fb2[0][1], "n": fb2[0][2]}]
        inp3 = self.make_inp(cards_with_fb)
        inp3["now"] = self.now + 2 * UB.CLEANUP_RETRY_MS + 2000
        c3, fb3 = UB.cleanup_gate_units(inp3)
        self.assertEqual((c3, fb3), (["fm-gate-flaky"], []))
        self.assertFalse(os.path.exists(t_path))
        self.assertFalse(os.path.exists(s_path))
        fm_calls = read_jsonl(self.fm_log)
        self.assertEqual(fm_calls[-1][:3], ["set", "heal-gate-cleanup-flaky", "done"])
        led = json.load(open(os.path.join(self.state_dir, "cleanup.json"), encoding="utf-8"))
        self.assertNotIn("fm-gate-flaky", led["errors"])

    def test_backup_collision_reuse_and_suffixing(self):
        t_path, s_path, _ = self.add_gate_unit("fm-gate-dup", card="c-done")
        b1, _ = UB._backup_unit_files(self.backup_dir, "fm-gate-dup", "c-done", "done", [t_path, s_path], self.now)
        # Identical content reuses the same dated folder
        b2, _ = UB._backup_unit_files(self.backup_dir, "fm-gate-dup", "c-done", "done", [t_path, s_path], self.now)
        self.assertEqual(b1, b2)
        # Changed content writes a distinct suffixed folder without clobbering original backup
        with open(t_path, "a", encoding="utf-8") as f:
            f.write("# updated\n")
        b3, _ = UB._backup_unit_files(self.backup_dir, "fm-gate-dup", "c-done", "done", [t_path, s_path], self.now)
        self.assertNotEqual(b3, b1)
        self.assertTrue(b3.startswith(b1 + "-"))
        self.assertNotEqual(
            open(os.path.join(b1, "fm-gate-dup.timer"), encoding="utf-8").read(),
            open(os.path.join(b3, "fm-gate-dup.timer"), encoding="utf-8").read(),
        )

    def test_lock_busy_and_run_cap(self):
        for i in range(4):
            self.add_gate_unit(f"fm-gate-cap{i}", card="c-done")
        cards = [{"id": "c-done", "s": "done", "t": "Done"}]

        # Held lock skips cleanly
        lock_p = os.path.join(self.state_dir, "cleanup.lock")
        with open(lock_p, "w", encoding="utf-8") as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                self.assertEqual(UB.cleanup_gate_units(self.make_inp(cards)), ([], []))
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)

        # Default CLEANUP_RUN_CAP (3) caps units cleaned per run
        inp = self.make_inp(cards)
        cleaned, fb = UB.cleanup_gate_units(inp, limit=2)
        self.assertEqual(len(cleaned), 2)
        self.assertEqual(fb, [])
        self.assertEqual(len(inp["units"]), 2)

    def test_fired_oneshot_active_card_still_emits_planned_finding(self):
        self.add_gate_unit("fm-gate-fired", card="c-active", enabled=False, on_calendar="2026-11-06 16:30:00 America/New_York")
        cards = [{"id": "c-active", "s": "partial", "t": "Active waiting card"}]
        inp = self.make_inp(cards)
        fs = UB.findings(UB.build_traces(inp), inp)
        hit = [h for h in fs if h[0] == "heal-gate-unit-fired"]
        self.assertEqual(len(hit), 1)
        self.assertEqual(hit[0][3], "planned")

    def test_card_from_text_handles_prefixes_and_quoted_card(self):
        script = os.path.join(self.bin_dir, "fm-gate-quoted")
        write_exec(script, '#!/usr/bin/env bash\nCARD="quoted-card-1"\nfm set "$CARD" planned\n')
        self.add_gate_unit("fm-gate-quoted", with_service=True, exec_start=f"-{script}")
        us = UB.gate_units(self.unit_dir)
        self.assertEqual(len(us), 1)
        self.assertEqual(us[0]["card"], "quoted-card-1")
        self.assertEqual(us[0]["cards"], ["quoted-card-1"])
        self.assertTrue(us[0]["cardBound"])


    def test_partial_unlink_failure_keeps_timer_and_runs_daemon_reload(self):
        t_path, s_path, script_path = self.add_gate_unit("fm-gate-part", card="c-done", with_script=True)
        cards = [{"id": "c-done", "s": "done", "t": "Done"}]
        inp = self.make_inp(cards)
        real_unlink = os.unlink

        def flaky_unlink(path):
            if os.path.basename(path) == "fm-gate-part.service":
                raise PermissionError("EROFS simulated on .service")
            return real_unlink(path)

        os.unlink = flaky_unlink
        try:
            cleaned, fb = UB.cleanup_gate_units(inp)
        finally:
            os.unlink = real_unlink

        self.assertEqual((cleaned, fb), ([], []))
        # Script was unlinked first, .service failed, so .timer stays on disk for next tick discovery
        self.assertFalse(os.path.exists(script_path))
        self.assertTrue(os.path.exists(s_path))
        self.assertTrue(os.path.exists(t_path))
        sc_calls = read_jsonl(self.sc_log)
        self.assertIn(["--user", "daemon-reload"], sc_calls)
        led = json.load(open(os.path.join(self.state_dir, "cleanup.json"), encoding="utf-8"))
        self.assertEqual(led["errors"]["fm-gate-part"]["count"], 1)

    def test_symlink_timer_service_and_empty_type_reset_refused(self):
        # Symlinked .timer
        ext_timer = os.path.join(self.root, "ext.timer")
        open(ext_timer, "w", encoding="utf-8").write("[Unit]\nX-FmGate-Card=c-done\n[Timer]\nOnCalendar=2026-11-06 16:30:00 America/New_York\n")
        sym_timer = os.path.join(self.unit_dir, "fm-gate-symtimer.timer")
        os.symlink(ext_timer, sym_timer)

        # Symlinked .service
        t_symsvc, _, _ = self.add_gate_unit("fm-gate-symsvc", card="c-done", with_service=False)
        ext_svc = os.path.join(self.root, "ext.service")
        open(ext_svc, "w", encoding="utf-8").write("[Service]\nType=oneshot\nExecStart=/bin/true\n")
        os.symlink(ext_svc, os.path.join(self.unit_dir, "fm-gate-symsvc.service"))

        # Trailing empty Type= resets Type to implicit simple -> must fail closed
        t_reset, _, _ = self.add_gate_unit("fm-gate-typereset", card="c-done", svc_type="oneshot", extra_svc="Type=")

        inp = self.make_inp([{"id": "c-done", "s": "done", "t": "Done"}])
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, [])
        self.assertEqual(sorted(x[0] for x in fb), [
            "heal-gate-cleanup-symsvc",
            "heal-gate-cleanup-symtimer",
            "heal-gate-cleanup-typereset",
        ])
        self.assertTrue(os.path.islink(sym_timer))
        self.assertTrue(os.path.exists(t_symsvc))
        self.assertTrue(os.path.exists(t_reset))
        self.assertEqual(read_jsonl(self.sc_log), [])

    def test_is_active_deactivating_defers_and_dbus_error_records_transient(self):
        t_path, _, _ = self.add_gate_unit("fm-gate-deact", card="c-done")
        UB.SYSTEMCTL = make_fake_systemctl(self.root, self.sc_log, is_active_out="deactivating", is_active_rc=3)
        inp = self.make_inp([{"id": "c-done", "s": "done", "t": "Done"}])
        self.assertEqual(UB.cleanup_gate_units(inp), ([], []))
        self.assertTrue(os.path.exists(t_path))
        self.assertFalse(os.path.exists(os.path.join(self.state_dir, "cleanup.json")))

        # D-Bus transport error (rc=1, empty stdout) records transient error and leaves files untouched
        UB.SYSTEMCTL = make_fake_systemctl(self.root, self.sc_log, is_active_out="", is_active_rc=1)
        self.assertEqual(UB.cleanup_gate_units(inp), ([], []))
        self.assertTrue(os.path.exists(t_path))
        led = json.load(open(os.path.join(self.state_dir, "cleanup.json"), encoding="utf-8"))
        self.assertEqual(led["errors"]["fm-gate-deact"]["count"], 1)

    def test_legacy_running_waiting_blocked_and_dry_run_no_duplicates(self):
        self.add_gate_unit("fm-gate-leg-run", card="c-done", svc_type="simple")
        self.add_gate_unit("fm-gate-leg-wait", card="c-done", svc_type="simple")
        self.add_gate_unit("fm-gate-leg-blk", card="c-done", svc_type="simple")
        self.add_gate_unit("fm-gate-leg-dry", card="c-done", svc_type="simple")
        cards = [
            {"id": "c-done", "s": "done", "t": "Done"},
            {"id": "heal-gate-unit-leg-run", "s": "running", "t": "Running"},
            {"id": "heal-gate-unit-leg-wait", "s": "waiting", "t": "Waiting"},
            {"id": "heal-gate-unit-leg-blk", "s": "blocked", "t": "Blocked without tag", "n": "old blocked note"},
            {"id": "heal-gate-unit-leg-dry", "s": "planned", "t": "Planned"},
        ]
        # Dry-run: zero fm calls even for legacy planned/blocked cards
        c_dry, fb_dry = UB.cleanup_gate_units(self.make_inp(cards), dry=True)
        self.assertEqual((c_dry, fb_dry), ([], []))
        self.assertEqual(read_jsonl(self.fm_log), [])

        # Real run: running/waiting produce no duplicate fallback; blocked without #owner-manual refreshes in-place
        inp = self.make_inp(cards)
        cleaned, fb = UB.cleanup_gate_units(inp, dry=False)
        self.assertEqual((cleaned, fb), ([], []))
        fm_calls = read_jsonl(self.fm_log)
        self.assertEqual(len(fm_calls), 2)
        by_id = {c[1]: c for c in fm_calls}
        self.assertEqual(by_id["heal-gate-unit-leg-blk"][:3], ["set", "heal-gate-unit-leg-blk", "blocked"])
        self.assertIn("#owner-manual", by_id["heal-gate-unit-leg-blk"][3])
        self.assertEqual(by_id["heal-gate-unit-leg-dry"][:3], ["set", "heal-gate-unit-leg-dry", "blocked"])

    def test_other_unit_dropin_and_alt_unitdir_shadowing_refused(self):
        t_dropref, _, _ = self.add_gate_unit("fm-gate-dropref", card="c-done")
        os.makedirs(os.path.join(self.unit_dir, "other.service.d"), exist_ok=True)
        open(os.path.join(self.unit_dir, "other.service.d", "override.conf"), "w", encoding="utf-8").write(
            "[Unit]\nAfter=fm-gate-dropref.service\n"
        )
        t_shadow, _, _ = self.add_gate_unit("fm-gate-shadow", card="c-done")
        os.makedirs(self.alt_unit_dir, exist_ok=True)
        open(os.path.join(self.alt_unit_dir, "fm-gate-shadow.timer"), "w", encoding="utf-8").write(
            "[Timer]\nOnCalendar=2026-11-06 16:30:00 America/New_York\n"
        )
        inp = self.make_inp([{"id": "c-done", "s": "done", "t": "Done"}])
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, [])
        self.assertEqual(sorted(x[0] for x in fb), ["heal-gate-cleanup-dropref", "heal-gate-cleanup-shadow"])
        self.assertTrue(os.path.exists(t_dropref))
        self.assertTrue(os.path.exists(t_shadow))

    def test_backup_dangling_symlink_at_base_dir_suffixes_cleanly(self):
        t_path, s_path, _ = self.add_gate_unit("fm-gate-dsym", card="c-done")
        os.makedirs(self.backup_dir, exist_ok=True)
        dangling = os.path.join(self.backup_dir, "2026-11-27-dsym")
        os.symlink(os.path.join(self.root, "nonexistent-target"), dangling)
        bdir, _ = UB._backup_unit_files(self.backup_dir, "fm-gate-dsym", "c-done", "done", [t_path, s_path], self.now)
        self.assertNotEqual(bdir, dangling)
        self.assertTrue(os.path.isdir(bdir))
        self.assertTrue(os.path.isfile(os.path.join(bdir, "manifest.json")))

    def test_missing_card_bound_key_fails_closed(self):
        t_path, _, _ = self.add_gate_unit("fm-gate-nobound", card="gone-card")
        cards = [{"id": "other-card", "s": "planned", "t": "Non-empty store"}]
        # Synthetic unit dict omitting "cardBound" must default to False (fail-closed)
        raw_units = [{"name": "fm-gate-nobound", "card": "gone-card", "cards": ["gone-card"]}]
        inp = self.make_inp(cards, units=raw_units)
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, [])
        self.assertEqual([x[0] for x in fb], ["heal-gate-cleanup-nobound"])
        self.assertTrue(os.path.exists(t_path))
        self.assertEqual(read_jsonl(self.sc_log), [])

    def test_run_all_skips_cleanup_on_low_budget_no_judge_tick(self):
        t_path, _, _ = self.add_gate_unit("fm-gate-lowbud", card="c-done")
        cards = [{"id": "c-done", "s": "done", "t": "Done"}]
        inp = self.make_inp(cards)
        UB.run_all(UB.build_traces(inp), inp, dry=False, judge_ok=False)
        self.assertTrue(os.path.exists(t_path))
        self.assertEqual(read_jsonl(self.sc_log), [])

    def test_disabled_bound_unit_on_released_card_has_no_hold_or_heal_and_stays_uncleaned(self):
        # Non-oneshot schedule without X-FmGate-Kind yields kind="unknown" (rule unit-unknown).
        t_plan, _, _ = self.add_gate_unit(
            "fm-gate-rel-plan", card="c-planned", enabled=False, on_calendar="*-*-* *:00/15:00"
        )
        t_run, _, _ = self.add_gate_unit(
            "fm-gate-rel-run", card="c-running", enabled=False, on_calendar="*-*-* *:00/15:00"
        )
        us = UB.gate_units(self.unit_dir)
        by_name = {u["name"]: u for u in us}
        self.assertEqual(by_name["fm-gate-rel-plan"]["kind"], "unknown")
        self.assertTrue(by_name["fm-gate-rel-plan"]["cardBound"])
        self.assertFalse(by_name["fm-gate-rel-plan"]["enabled"])
        self.assertEqual(by_name["fm-gate-rel-run"]["kind"], "unknown")

        cards = [
            {"id": "c-planned", "s": "planned", "t": "Gate passed, planned"},
            {"id": "c-running", "s": "running", "t": "Gate passed, running"},
        ]
        inp = self.make_inp(cards, units=us)
        traces = UB.build_traces(inp)
        self.assertEqual([g["rule"] for g in traces["c-planned"]["gates"]], [])
        self.assertNotEqual(traces["c-planned"]["verdict"], "stuck")
        self.assertEqual(UB.own_gates(cards[1], inp, {}), [])
        self.assertNotIn("c-running", traces)
        fs = UB.findings(traces, inp)
        self.assertEqual([h[0] for h in fs if "c-planned" in h[0] or "c-running" in h[0] or "rel-" in h[0]], [])

        # cleanup_gate_units stays strictly scoped to done/missing cards: active cards stay untouched.
        cleaned, fb = UB.cleanup_gate_units(inp)
        self.assertEqual(cleaned, [])
        self.assertEqual(fb, [])
        self.assertTrue(os.path.exists(t_plan))
        self.assertTrue(os.path.exists(t_run))
        self.assertEqual(read_jsonl(self.sc_log), [])

    def test_disabled_past_oneshot_bound_on_planned_card_emits_no_fired_finding(self):
        self.add_gate_unit(
            "fm-gate-once-plan", card="c-planned", enabled=False, on_calendar="2026-11-06 16:30:00 America/New_York"
        )
        cards = [{"id": "c-planned", "s": "planned", "t": "Planned after one-shot"}]
        inp = self.make_inp(cards)
        traces = UB.build_traces(inp)
        self.assertEqual([g["rule"] for g in traces["c-planned"]["gates"]], [])
        fs = UB.findings(traces, inp)
        self.assertEqual([h[0] for h in fs if "once-plan" in h[0] or "c-planned" in h[0]], [])

    def test_released_predicate_fails_closed_for_missing_enabled_enabled_true_waiting_unbound_and_multicard(self):
        # 1) Synthetic unit dict omitting "enabled" or with enabled=None must fail closed on a planned card.
        cards_syn = [{"id": "c-syn", "s": "planned", "t": "Synthetic planned"}]
        for bad_unit in (
            {"name": "fm-gate-no-en", "card": "c-syn", "cards": ["c-syn"], "cardBound": True, "kind": "unknown", "oneshot": None},
            {"name": "fm-gate-none-en", "card": "c-syn", "cards": ["c-syn"], "cardBound": True, "kind": "unknown", "oneshot": None, "enabled": None},
        ):
            inp_syn = self.make_inp(cards_syn, units=[bad_unit])
            tr_syn = UB.build_traces(inp_syn)
            self.assertIn("unit-unknown", [g["rule"] for g in tr_syn["c-syn"]["gates"]])
            self.assertEqual(tr_syn["c-syn"]["verdict"], "stuck")

        # 2) Enabled unit-unknown on planned and running cards keeps hold and emits heal-unit-unknown-*.
        self.add_gate_unit("fm-gate-en-plan", card="c-en-plan", enabled=True, on_calendar="*-*-* *:00/15:00")
        self.add_gate_unit("fm-gate-en-run", card="c-en-run", enabled=True, on_calendar="*-*-* *:00/15:00")
        # 3) Disabled unit-unknown on every waiting/held state keeps hold.
        waiting_states = ("partial", "blocked", "backlog", "waiting", "open")
        for st in waiting_states:
            self.add_gate_unit(f"fm-gate-wait-{st}", card=f"c-wait-{st}", enabled=False, on_calendar="*-*-* *:00/15:00")
        # 4) Disabled unbound (slug fallback) unit on planned card keeps hold and fired one-shot finding.
        self.add_gate_unit(
            "fm-gate-c-unbound", card=None, enabled=False, with_service=False, on_calendar="*-*-* *:00/15:00"
        )
        self.add_gate_unit(
            "fm-gate-c-unbound-once", card=None, enabled=False, with_service=False,
            on_calendar="2026-11-06 16:30:00 America/New_York",
        )
        # 5) Disabled multi-card script (planned + partial) keeps hold and fired one-shot finding.
        self.add_gate_unit(
            "fm-gate-multi-dis", enabled=False, with_script=True,
            on_calendar="2026-11-06 16:30:00 America/New_York",
            script_body="#!/usr/bin/env bash\nfm set c-multi-plan planned\nfm set c-multi-part planned\n",
        )
        self.add_gate_unit(
            "fm-gate-multi-unk", enabled=False, with_script=True,
            on_calendar="*-*-* *:00/15:00",
            script_body="#!/usr/bin/env bash\nfm set c-multi-unk-plan planned\nfm set c-multi-unk-part planned\n",
        )

        us = UB.gate_units(self.unit_dir)
        by_name = {u["name"]: u for u in us}
        self.assertFalse(by_name["fm-gate-c-unbound"]["cardBound"])
        self.assertEqual(by_name["fm-gate-c-unbound"]["kind"], "unknown")
        self.assertFalse(by_name["fm-gate-multi-unk"]["cardBound"])
        self.assertEqual(by_name["fm-gate-multi-unk"]["kind"], "unknown")

        cards = [
            {"id": "c-en-plan", "s": "planned", "t": "Enabled planned"},
            {"id": "c-en-run", "s": "running", "t": "Enabled running"},
            {"id": "c-unbound", "s": "planned", "t": "Unbound planned"},
            {"id": "c-unbound-once", "s": "planned", "t": "Unbound one-shot planned"},
            {"id": "c-multi-plan", "s": "planned", "t": "Multi primary planned"},
            {"id": "c-multi-part", "s": "partial", "t": "Multi secondary partial"},
            {"id": "c-multi-unk-plan", "s": "planned", "t": "Multi unk primary planned"},
            {"id": "c-multi-unk-part", "s": "partial", "t": "Multi unk secondary partial"},
        ] + [{"id": f"c-wait-{st}", "s": st, "t": f"Waiting {st}"} for st in waiting_states]

        inp = self.make_inp(cards, units=us)
        traces = UB.build_traces(inp)
        fs_ids = {h[0] for h in UB.findings(traces, inp)}

        self.assertIn("unit-unknown", [g["rule"] for g in traces["c-en-plan"]["gates"]])
        self.assertIn("heal-unit-unknown-c-en-plan", fs_ids)
        self.assertIn("unit-unknown", [g["rule"] for g in traces["c-en-run"]["gates"]])
        self.assertIn("heal-unit-unknown-c-en-run", fs_ids)
        for st in waiting_states:
            cid = f"c-wait-{st}"
            self.assertIn("unit-unknown", [g["rule"] for g in traces[cid]["gates"]], f"missing hold for {st}")
            self.assertIn(f"heal-unit-unknown-{cid}", fs_ids)
        self.assertIn("unit-unknown", [g["rule"] for g in traces["c-unbound"]["gates"]])
        self.assertIn("heal-unit-unknown-c-unbound", fs_ids)
        self.assertIn("heal-gate-unit-c-unbound-once", fs_ids)
        self.assertIn("heal-gate-unit-multi-dis", fs_ids)
        self.assertIn("unit-unknown", [g["rule"] for g in traces["c-multi-unk-plan"]["gates"]])
        self.assertIn("heal-unit-unknown-c-multi-unk-plan", fs_ids)

    def test_done_cleanup_closes_heal_unit_unknown_only_when_bound_non_running_and_unreferenced(self):
        # Bound done unit closes open planned heal-unit-unknown-c-one, but never running heal-unit-unknown-c-two.
        self.add_gate_unit("fm-gate-u1", card="c-one", enabled=False, on_calendar="*-*-* *:00/15:00")
        self.add_gate_unit("fm-gate-u2", card="c-two", enabled=False, on_calendar="*-*-* *:00/15:00")
        # Unbound (cardBound=False) done unit must NOT close heal-unit-unknown-c-three.
        self.add_gate_unit("fm-gate-c-three", card=None, enabled=False, with_service=False, on_calendar="*-*-* *:00/15:00")
        # Card c-four is also referenced at cards[1] of an active multi-card unit -> must NOT close heal-unit-unknown-c-four.
        self.add_gate_unit("fm-gate-u4", card="c-four", enabled=False, on_calendar="*-*-* *:00/15:00")
        self.add_gate_unit(
            "fm-gate-other-ref", enabled=True, with_script=True, on_calendar="*-*-* *:00/15:00",
            script_body="#!/usr/bin/env bash\nfm set c-active planned\nfm set c-four planned\n",
        )

        us = UB.gate_units(self.unit_dir)
        by_name = {u["name"]: u for u in us}
        self.assertFalse(by_name["fm-gate-c-three"]["cardBound"])
        self.assertEqual(by_name["fm-gate-other-ref"]["cards"], ["c-active", "c-four"])

        cards = [
            {"id": "c-one", "s": "done", "t": "Done 1"},
            {"id": "heal-unit-unknown-c-one", "s": "planned", "t": "Heal 1"},
            {"id": "c-two", "s": "done", "t": "Done 2"},
            {"id": "heal-unit-unknown-c-two", "s": "running", "t": "Heal 2 running"},
            {"id": "c-three", "s": "done", "t": "Done 3"},
            {"id": "heal-unit-unknown-c-three", "s": "planned", "t": "Heal 3 unbound"},
            {"id": "c-four", "s": "done", "t": "Done 4"},
            {"id": "heal-unit-unknown-c-four", "s": "planned", "t": "Heal 4 still referenced"},
            {"id": "c-active", "s": "partial", "t": "Still active"},
        ]
        inp = self.make_inp(cards, units=us)
        cleaned, fb = UB.cleanup_gate_units(inp, limit=10)
        self.assertEqual(sorted(cleaned), ["fm-gate-c-three", "fm-gate-u1", "fm-gate-u2", "fm-gate-u4"])
        self.assertEqual(fb, [])
        self.assertEqual(inp["byId"]["heal-unit-unknown-c-one"]["s"], "done")
        self.assertEqual(inp["byId"]["heal-unit-unknown-c-two"]["s"], "running")
        self.assertEqual(inp["byId"]["heal-unit-unknown-c-three"]["s"], "planned")
        self.assertEqual(inp["byId"]["heal-unit-unknown-c-four"]["s"], "planned")
        fm_calls = read_jsonl(self.fm_log)
        closed_ids = [c[1] for c in fm_calls if len(c) >= 3 and c[0] == "set" and c[2] == "done"]
        self.assertEqual(closed_ids, ["heal-unit-unknown-c-one"])

    def test_disabled_bound_unit_released_by_post_gate_receipt_but_not_pre_gate_receipt(self):
        t_post, _, _ = self.add_gate_unit(
            "fm-gate-post-rec", card="c-post", enabled=False, on_calendar="*-*-* *:00/15:00"
        )
        t_pre, _, _ = self.add_gate_unit(
            "fm-gate-pre-rec", card="c-pre", enabled=False, on_calendar="*-*-* *:00/15:00"
        )
        # Set deterministic timer mtimes (2026-11-29 15:14 UTC)
        t_sec = 1795983240
        os.utime(t_post, (t_sec, t_sec))
        os.utime(t_pre, (t_sec, t_sec))
        us = UB.gate_units(self.unit_dir)
        by_name = {u["name"]: u for u in us}
        self.assertEqual(by_name["fm-gate-post-rec"]["mtimeMs"], t_sec * 1000)

        cards = [
            {"id": "c-post", "s": "partial", "t": "Ran after gate, then blocked on isolate-off", "receipt": str((t_sec + 3600) * 1000)},
            {"id": "c-pre", "s": "partial", "t": "Ran before gate was created", "receipt": str((t_sec - 3600) * 1000)},
        ]
        inp = self.make_inp(cards, units=us)
        traces = UB.build_traces(inp)
        fs_ids = {h[0] for h in UB.findings(traces, inp)}
        self.assertEqual([g["rule"] for g in traces["c-post"]["gates"]], [])
        self.assertNotEqual(traces["c-post"]["verdict"], "stuck")
        self.assertNotIn("heal-unit-unknown-c-post", fs_ids)
        self.assertIn("unit-unknown", [g["rule"] for g in traces["c-pre"]["gates"]])
        self.assertEqual(traces["c-pre"]["verdict"], "stuck")
        self.assertIn("heal-unit-unknown-c-pre", fs_ids)

        # Synthetic unit omitting mtimeMs or using bool mtimeMs must fail closed on partial card with receipt.
        for bad_u in (
            {"name": "fm-gate-no-mt", "card": "c-post", "cards": ["c-post"], "cardBound": True, "kind": "unknown", "oneshot": None, "enabled": False},
            {"name": "fm-gate-bool-mt", "card": "c-post", "cards": ["c-post"], "cardBound": True, "kind": "unknown", "oneshot": None, "enabled": False, "mtimeMs": True},
        ):
            inp_b = self.make_inp([cards[0]], units=[bad_u])
            self.assertIn("unit-unknown", [g["rule"] for g in UB.own_gates(cards[0], inp_b, {})])

    def test_unit_released_hardening_oneshot_floor_nonpositive_mtime_bad_receipt_and_strict_types(self):
        # 1) One-shot timer: receipt between mtimeMs and oneshot must NOT suppress fired-oneshot finding or unit-date hold.
        t_once, _, _ = self.add_gate_unit(
            "fm-gate-once-floor", card="c-once", enabled=False, on_calendar="2026-11-06 16:30:00 America/New_York"
        )
        t_created = 1793500000  # 2026-11-01 (before oneshot 2026-11-06)
        os.utime(t_once, (t_created, t_created))
        us = UB.gate_units(self.unit_dir)
        oneshot_ms = us[0]["oneshot"]
        self.assertGreater(oneshot_ms, t_created * 1000)

        card_mid = {"id": "c-once", "s": "partial", "t": "Ran between create and fire", "receipt": str(int(oneshot_ms) - 3600_000)}
        inp_mid = self.make_inp([card_mid], units=us)
        tr_mid = UB.build_traces(inp_mid)
        self.assertIn("unit-date", [g["rule"] for g in tr_mid["c-once"]["gates"]])
        self.assertIn("heal-gate-unit-once-floor", {h[0] for h in UB.findings(tr_mid, inp_mid)})

        card_after = {"id": "c-once", "s": "partial", "t": "Ran after oneshot fired", "receipt": str(int(oneshot_ms) + 3600_000)}
        inp_after = self.make_inp([card_after], units=us)
        tr_after = UB.build_traces(inp_after)
        self.assertEqual([g["rule"] for g in tr_after["c-once"]["gates"]], [])
        self.assertNotIn("heal-gate-unit-once-floor", {h[0] for h in UB.findings(tr_after, inp_after)})

        # 2) mtimeMs <= 0 / -inf / NaN and receipt="0" or Unicode superscript "²" must fail closed without crashing.
        c_ok_rec = {"id": "c-h", "s": "partial", "t": "Hardening", "receipt": "1796157646339"}
        for bad_mt in (0, -1000, float("-inf"), float("nan"), True, "1796000000000"):
            u = {"name": "fm-gate-h", "card": "c-h", "cards": ["c-h"], "cardBound": True, "kind": "unknown", "oneshot": None, "enabled": False, "mtimeMs": bad_mt}
            self.assertFalse(UB._unit_released(u, c_ok_rec), f"expected False for mtimeMs={bad_mt!r}")

        u_valid = {"name": "fm-gate-h", "card": "c-h", "cards": ["c-h"], "cardBound": True, "kind": "unknown", "oneshot": None, "enabled": False, "mtimeMs": 1795983240000}
        for bad_rec in ("0", "-1", "²", "abc", "", None):
            self.assertFalse(UB._unit_released(u_valid, {"id": "c-h", "s": "partial", "receipt": bad_rec}), f"expected False for receipt={bad_rec!r}")

        # 3) Strict cardBound is True, explicit empty cards=[], non-iterable cards, and invalid oneshot fail closed.
        c_plan = {"id": "c-h", "s": "planned", "t": "Planned"}
        for bad_u in (
            {**u_valid, "cardBound": "false"},
            {**u_valid, "cardBound": 1},
            {**u_valid, "cards": []},
            {**u_valid, "cards": 123},
            {**u_valid, "oneshot": 0},
            {**u_valid, "oneshot": float("-inf")},
        ):
            target = c_ok_rec if bad_u.get("oneshot") is not None else c_plan
            self.assertFalse(UB._unit_released(bad_u, target), f"expected False for unit={bad_u!r}")

        # 4) _close_gate_heal_cards blocks closure when another unit matches via other["card"] even if other["cards"] omits it.
        cards_ref = [
            {"id": "c-ref", "s": "done", "t": "Done"},
            {"id": "heal-unit-unknown-c-ref", "s": "planned", "t": "Heal"},
        ]
        inp_ref = self.make_inp(cards_ref, units=[{"name": "fm-gate-other", "card": "c-ref", "cards": ["c-other"]}])
        UB._close_gate_heal_cards(inp_ref, "fm-gate-done-ref", "/tmp/bak", card_id="c-ref")
        self.assertEqual(inp_ref["byId"]["heal-unit-unknown-c-ref"]["s"], "planned")

if __name__ == "__main__":
    unittest.main()
