#!/usr/bin/env python3
"""Tests of scripts/mc_rename.py and scripts/mc-host-rename (card chief-internal-rename). Temp folders only."""
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from importlib.machinery import SourceFileLoader

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import mc_rename as R  # noqa: E402


def host_module(home):
    os.environ["MC_RENAME_HOME"] = home
    spec = importlib.util.spec_from_loader("mc_host_rename", SourceFileLoader("mc_host_rename", os.path.join(HERE, "mc-host-rename")))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.say = lambda _t: None
    return mod


class Rules(unittest.TestCase):
    CASES = {
        "fm receipt x done": "mc receipt x done",
        r'"a\nfm receipt"': r'"a\nmc receipt"',
        r'r"\bfm-spawn\b"': r'r"\bmc-spawn\b"',
        "FM_DIR=$FM_X _FM_BIN OMP_FM_ITEMS": "MC_DIR=$MC_X _MC_BIN OMP_MC_ITEMS",
        "isFmIsolate fmGet FmCard fm_gates test_fm_boat.py": "isMcIsolate mcGet McCard mc_gates test_mc_boat.py",
        "firstmate-dashboard firstmate-sweep.timer firstmate-uncensored": "mc-dashboard mc-sweep.timer chief-uncensored",
        "FIRSTMATE_CHANNEL_ID firstmateChannelId isFirstmateJobKey": "CHIEF_CHANNEL_ID chiefChannelId isChiefJobKey",
        "FIRSTMATE starts it; the first mate; First Mate": "Chief starts it; the chief; Chief",
        # another meaning, or a longer word
        r"^([ab])([fm])_": r"^([ab])([fm])_",
        "fmt zoneFmt ffmpeg Fmin LFM": "fmt zoneFmt ffmpeg Fmin LFM",
        # a reader of both names
        r"\b(?:fm|mc)-spawn: tab": r"\b(?:fm|mc)-spawn: tab",
        '("fm-prwatch", "mc-prwatch")': '("fm-prwatch", "mc-prwatch")',
        r"(?:FIRSTMATE\b|Chief(?=x))": r"(?:FIRSTMATE\b|Chief(?=x))",
        "/reports/(?:firstmate|chief)/": "/reports/(?:firstmate|chief)/",
        "x = 'fm-spawn'  # old-name-ok: data": "x = 'fm-spawn'  # old-name-ok: data",
    }

    def test_rules(self):
        for old, want in self.CASES.items():
            self.assertEqual(R.rewrite(old, None), want)

    def test_second_run_changes_nothing(self):
        for want in self.CASES.values():
            self.assertEqual(R.rewrite(want, None), want)

    def test_package_hashes_stay(self):
        line = '"sha512-ufKpbmrugz5Aou4wcr5Wc1UUFWOLhq+Fm6qa6P0w0K5Qw2yhaUoiWszhCVuNQyNwrlGiscHOmqYoAox1PtvgjA==" fm-spawn'
        self.assertEqual(R.rewrite(line, None), line.replace("fm-spawn", "mc-spawn"))

    def test_old_card_ids_stay(self):
        ids = R.load_ids(os.path.dirname(HERE))
        text = "card unit-firstmate-tests-fix, sma-fm-set-cas; tool fm-spawn"  # old-name-ok: test data
        self.assertEqual(R.rewrite(text, ids), "card unit-firstmate-tests-fix, sma-fm-set-cas; tool mc-spawn")  # old-name-ok


class Repo(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.d = os.path.join(self.tmp.name, "r")
        os.makedirs(os.path.join(self.d, "scripts"))
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@t")
        self.git("config", "user.name", "t")
        self.put(R.IDS_FILE, "# ids\n")
        self.put("fm-run", "fm one\nline\nline\nfm two\n")  # old-name-ok: test data
        self.put("docs/x/plan.md", "fm-run\n")  # old-name-ok: test data
        self.commit("base")

    def git(self, *a):
        return subprocess.run(["git", "-C", self.d, *a], check=True, capture_output=True, text=True).stdout.strip()

    def put(self, rel, text):
        p = os.path.join(self.d, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        pathlib.Path(p).write_text(text)

    def read(self, rel):
        return pathlib.Path(os.path.join(self.d, rel)).read_text()

    def commit(self, msg):
        self.git("add", "-A")
        self.git("commit", "-qm", msg)
        return self.git("rev-parse", "HEAD")

    def quiet(self, fn, *a):
        import contextlib
        import io
        with contextlib.redirect_stdout(io.StringIO()):
            return fn(*a)

    def test_apply_check_port(self):
        self.git("checkout", "-qb", "job")
        self.put("fm-run", "fm one\nline\nline\nfm two, job\n")  # old-name-ok: test data
        self.put("fm-new", "FM_NEW\n")  # old-name-ok: test data
        self.commit("job work")
        self.git("checkout", "-q", "main")
        self.assertEqual(self.quiet(R.check, self.d), 1)
        self.quiet(R.apply, self.d, False)
        rename = self.commit("rename")
        self.assertEqual(self.quiet(R.check, self.d), 0)
        self.assertEqual(self.read("docs/x/plan.md"), "fm-run\n")  # old-name-ok: history stays
        self.put("mc-run", "mc one, later\nline\nline\nmc two\n")
        self.commit("after")
        self.git("checkout", "-q", "job")
        self.put("secret.env", "x\n")  # an untracked file must not get into the merge
        self.quiet(R.port, self.d, rename)
        self.assertNotIn("secret.env", self.git("ls-files"))
        self.git("merge", "-q", "--no-edit", "main")
        self.assertEqual(self.read("mc-run"), "mc one, later\nline\nline\nmc two, job\n")
        self.assertEqual(self.read("mc-new"), "MC_NEW\n")
        self.assertFalse(os.path.exists(os.path.join(self.d, "fm-run")))  # old-name-ok: test data

    def test_port_refuses_a_rename_commit_with_hand_edits(self):
        self.git("branch", "job")
        self.quiet(R.apply, self.d, False)
        self.put("mc-run", "hand edit\n")
        rename = self.commit("rename")
        self.git("checkout", "-q", "job")
        head = self.git("rev-parse", "HEAD")
        with self.assertRaises(SystemExit):
            self.quiet(R.port, self.d, rename)
        self.assertEqual(self.git("rev-parse", "HEAD"), head)

    def test_port_keeps_rows_of_the_branch_and_leaves_a_ported_branch_alone(self):
        self.git("checkout", "-qb", "job")
        self.put(R.ALLOW_FILE, "^fm-run$\tfm two\n")  # old-name-ok: test data
        self.commit("row")
        self.git("checkout", "-q", "main")
        self.quiet(R.apply, self.d, False)
        rename = self.commit("rename")
        self.git("checkout", "-q", "job")
        self.quiet(R.port, self.d, rename)
        self.assertEqual(self.read("mc-run"), "mc one\nline\nline\nfm two\n")  # old-name-ok: test data
        self.assertIn("fm two", self.read(R.ALLOW_FILE))  # old-name-ok: test data
        self.put("mc-run", "reads fm-boat/\n")  # old-name-ok: test data
        head = self.commit("a reader of old data")
        self.quiet(R.port, self.d, rename)
        self.assertEqual(self.git("rev-parse", "HEAD"), head)


class Host(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = self.tmp.name
        self.state = os.path.join(self.home, ".local/state")
        os.makedirs(os.path.join(self.state, "fm-spawn"))  # old-name-ok: test data
        self.old, self.now = os.path.join(self.state, "fm-spawn"), os.path.join(self.state, "mc-spawn")  # old-name-ok: test data
        pathlib.Path(os.path.join(self.old, "slots.lock")).write_text("x")
        self.m = host_module(self.home)

    def moved(self):
        self.assertEqual(os.readlink(self.old), "mc-spawn")
        self.assertFalse(os.path.islink(self.now))
        self.assertTrue(os.path.samefile(os.path.join(self.old, "slots.lock"), os.path.join(self.now, "slots.lock")))

    def test_folder_move_keeps_one_inode_and_runs_again(self):
        ino = os.stat(os.path.join(self.old, "slots.lock")).st_ino
        self.assertEqual(self.m.folders(True), 0)
        self.assertFalse(os.path.islink(self.old))
        self.assertEqual(self.m.folders(False), 0)
        self.moved()
        self.assertEqual(os.stat(os.path.join(self.now, "slots.lock")).st_ino, ino)
        self.assertEqual(self.m.folders(False), 0)
        self.moved()

    def test_one_refused_folder_stops_every_move(self):
        a, b = os.path.join(self.state, "fm-audit"), os.path.join(self.state, "mc-audit")  # old-name-ok: test data
        for d in (a, b):
            os.makedirs(d)
            pathlib.Path(os.path.join(d, "x")).write_text("x")
        self.assertEqual(self.m.folders(False), 1)
        self.assertFalse(os.path.islink(self.old))

    def test_repairs_a_run_that_stopped_before_the_exchange(self):
        os.symlink("mc-spawn", self.now)
        self.assertEqual(self.m.folders(False), 0)
        self.moved()

    def test_refuses_two_folders_with_files(self):
        os.makedirs(self.now)
        pathlib.Path(os.path.join(self.now, "queued.jsonl")).write_text("x")
        self.assertEqual(self.m.folders(False), 1)
        self.assertFalse(os.path.islink(self.old))
        os.unlink(os.path.join(self.now, "queued.jsonl"))  # an empty new folder is no state
        self.assertEqual(self.m.folders(False), 0)
        self.moved()

    def fake_systemd(self):
        """Unit states in memory. Returns the list of calls."""
        calls, enabled, active = [], {"fm-tick.timer", "firstmate-tests.timer", "firstmate-tests.path", "firstmate-front.service"}, set()  # old-name-ok: test data
        active |= enabled

        def ctl(*a, check=True):
            verb, unit = a[0], a[-1]
            if verb == "is-enabled":
                return "enabled" if unit in enabled else "static"
            if verb == "is-active":
                return "active" if unit in active else "inactive"
            if verb == "show":
                return "inactive"
            calls.append(" ".join(a))
            if verb != "daemon-reload" and not os.path.exists(os.path.join(self.m.UNIT_DIR, unit)):
                raise RuntimeError(f"no unit {unit}")
            if verb in ("stop", "disable"):
                (active if verb == "stop" or "--now" in a else enabled).discard(unit)
                if verb == "disable":
                    enabled.discard(unit)
            if verb in ("start", "enable"):
                (active if verb == "start" else enabled).add(unit)
            return ""

        self.m.systemctl = ctl
        return calls, enabled, active

    def test_units_switch_and_undo(self):
        os.makedirs(self.m.UNIT_DIR)
        old = {"fm-tick.timer": "[Timer]\nOnCalendar=*:*\n", "fm-tick.service": "[Service]\nExecStart=/bin/true fm-tick\n",  # old-name-ok: test data
               "firstmate-tests.timer": "t\n", "firstmate-tests.path": "p\n", "firstmate-tests.service": "s\n",  # old-name-ok: test data
               "firstmate-front.service": "[Service]\nExecStart=%h/fm-front\n", "iwm-hold.service": "ExecStart=/x/fm-spawn/a\n"}  # old-name-ok: test data
        for n, text in old.items():
            pathlib.Path(os.path.join(self.m.UNIT_DIR, n)).write_text(text)
        calls, enabled, active = self.fake_systemd()
        self.assertEqual(self.m.units(False), 1)  # ~/mc-front is missing: nothing changes
        self.assertEqual(calls, [])
        pathlib.Path(os.path.join(self.home, "mc-front")).write_text("x")
        self.assertEqual(self.m.units(False), 0)
        new = {"mc-tick.timer", "mc-tests.timer", "mc-tests.path", "mc-front.service"}
        self.assertEqual((enabled, active), (new, new))
        self.assertEqual(set(os.listdir(self.m.UNIT_DIR)), new | {"mc-tick.service", "mc-tests.service", "iwm-hold.service"})
        stops = [c for c in calls if "tests" in c and c.split()[0] in ("stop", "start")]
        self.assertEqual([c.split()[0] for c in stops], ["stop", "stop", "start", "start"])  # both triggers stop first
        back = [d for d in os.listdir(self.m.BACKUPS) if d.startswith("units-")][0]
        self.m.undo_units(os.path.join(self.m.BACKUPS, back))
        self.assertEqual({n: pathlib.Path(os.path.join(self.m.UNIT_DIR, n)).read_text() for n in os.listdir(self.m.UNIT_DIR)}, old)
        self.assertEqual((enabled, active), ({n for n in old if n.endswith(("timer", "path", "front.service"))},) * 2)
        # A run that never ends: its triggers start again, and the next run finishes with the same backup.
        wait, busy = self.m.wait_inactive, [True]

        def wait_inactive(unit, limit=0):
            if busy[0] and "tests" in unit:
                raise RuntimeError("still runs")

        self.m.wait_inactive = wait_inactive
        with self.assertRaises(RuntimeError):
            self.m.units(False)
        self.assertLessEqual({"firstmate-tests.timer", "firstmate-tests.path"}, active)  # old-name-ok: test data
        busy[0] = False
        self.assertEqual(self.m.units(False), 0)
        self.assertEqual((enabled, active), (new, new))
        busy[0], self.m.wait_inactive = True, wait_inactive
        backs = sorted((d for d in os.listdir(self.m.BACKUPS) if d.startswith("units-")), key=lambda d: os.path.getmtime(os.path.join(self.m.BACKUPS, d, "state.json")))
        with self.assertRaises(RuntimeError):
            self.m.undo_units(os.path.join(self.m.BACKUPS, backs[-1]))
        self.assertLessEqual({"mc-tests.timer", "mc-tests.path"}, active)
        self.m.wait_inactive = wait
        self.m.undo_units(os.path.join(self.m.BACKUPS, backs[-1]))
        self.assertEqual(set(os.listdir(self.m.UNIT_DIR)), set(old))
        self.assertEqual((enabled, active), ({n for n in old if n.endswith(("timer", "path", "front.service"))},) * 2)

    def test_settings_add_new_keys_and_keep_old(self):
        d = os.path.join(self.home, ".config/omp-discord")
        os.makedirs(d)
        pathlib.Path(os.path.join(d, "config.json")).write_text(json.dumps({"firstmateChannelId": "1", "fmDir": "~/web/firstmate", "x": 2}))  # old-name-ok: test data
        pathlib.Path(os.path.join(d, "kit.env")).write_text('FM_DIR="$HOME/web/firstmate"\nOTHER=1\n')  # old-name-ok: test data
        self.m.settings(False)
        cfg = json.loads(pathlib.Path(os.path.join(d, "config.json")).read_text())
        self.assertEqual((cfg["chiefChannelId"], cfg["mcDir"], cfg["fmDir"], cfg["x"]), ("1", "~/web/chief", "~/web/firstmate", 2))  # old-name-ok
        env = pathlib.Path(os.path.join(d, "kit.env")).read_text()
        self.assertIn('MC_DIR="$HOME/web/chief"', env)
        self.assertIn('FM_DIR="$HOME/web/firstmate"', env)  # old-name-ok: test data
        self.m.settings(False)
        self.assertEqual(pathlib.Path(os.path.join(d, "kit.env")).read_text(), env)


if __name__ == "__main__":
    unittest.main()
