#!/usr/bin/env python3
"""Unit and E2E shim tests for fm-spawn start_waiter Seccomp escape (card fm-spawn-await-channel-seccomp-enosys).

Run: python3 scripts/test_fm_spawn_waiter_seccomp.py
"""
import atexit
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import types
import unittest
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.realpath(tempfile.mkdtemp(prefix="fm-spawn-waiter-seccomp-test-"))
atexit.register(shutil.rmtree, TMP, True)
os.environ["FM_SPAWN_STATE"] = os.path.join(TMP, "state")
os.environ["OMP_BOT_STACKS"] = os.path.join(TMP, "no-stacks.json")
os.environ["FM_SPAWN_VERTEX_OVERLAY"] = os.path.join(TMP, "vertex-overlay.yml")
os.environ["FM_SPAWN_OMP_CONFIG"] = os.path.join(TMP, "config.yml")
os.environ["FM_SPAWN_ROLES_OVERLAY"] = os.path.join(TMP, "no-openai-roles.yml")
os.environ["FM_PROVIDERS_JSON"] = os.path.join(TMP, "providers.json")
os.environ["FM_NEON_LANE_JSON"] = os.path.join(TMP, "neon-lane.json")

loader = SourceFileLoader("fm_spawn_waiter_seccomp", os.path.join(HERE, "fm-spawn"))
m = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(m)


def _write_bytes(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


class TestSeccompMode(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp(dir=TMP)

    def test_parses_0_1_2_and_space_variants(self):
        for expected, body in (
            (0, b"Name:\tpython3\nSeccomp:\t0\nSeccomp_filters:\t0\n"),
            (1, b"Name:\tpython3\nSeccomp:\t1\n"),
            (2, b"Name:\tpython3\nSeccomp:\t2\nSeccomp_filters:\t1\n"),
            (2, b"Name:\tpython3\nSeccomp: 2\n"),
        ):
            p = os.path.join(self.td, f"st_{expected}_{len(body)}")
            _write_bytes(p, body)
            self.assertEqual(m._seccomp_mode(p), expected)

    def test_ignores_seccomp_filters_before_and_after(self):
        p = os.path.join(self.td, "filters_first")
        _write_bytes(p, b"Seccomp_filters:\t2\nSeccomp:\t0\nSeccomp_filters:\t3\n")
        self.assertEqual(m._seccomp_mode(p), 0)

        p2 = os.path.join(self.td, "filters_only")
        _write_bytes(p2, b"Name:\tpython3\nSeccomp_filters:\t2\n")
        self.assertEqual(m._seccomp_mode(p2), 0)

    def test_handles_non_utf8_name_bytes(self):
        p = os.path.join(self.td, "non_utf8")
        _write_bytes(p, b"Name:\tbad\xff\xfeproc\nSeccomp:\t2\n")
        self.assertEqual(m._seccomp_mode(p), 2)

    def test_missing_unreadable_malformed_and_out_of_range_return_zero(self):
        # Missing file
        self.assertEqual(m._seccomp_mode(os.path.join(self.td, "nope")), 0)
        # Directory path triggers IsADirectoryError (OSError even when running as root in CI)
        self.assertEqual(m._seccomp_mode(self.td), 0)
        # Mocked PermissionError
        with mock.patch("builtins.open", side_effect=PermissionError("denied")):
            self.assertEqual(m._seccomp_mode("/proc/self/status"), 0)
        # Malformed, negative, and unknown values
        for name, body in (
            ("malformed", b"Seccomp:\tabc\n"),
            ("negative", b"Seccomp:\t-1\n"),
            ("unknown", b"Seccomp:\t9\n"),
            ("missing_line", b"Name:\tpython3\nPid:\t123\n"),
        ):
            p = os.path.join(self.td, name)
            _write_bytes(p, body)
            self.assertEqual(m._seccomp_mode(p), 0, name)


class TestSystemdWaiterCmd(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp(dir=TMP)
        self.log = os.path.join(self.td, "fm-spawn.log")
        self.cmd = [sys.executable, "/opt/fm-spawn", "--await-channel", "w1:p2", "--label=fix $HOME ${PATH} $100", "--stack", "meta-dev"]

    def test_flags_and_literal_paths_and_args(self):
        pct_log = os.path.join(self.td, "test%h.log")
        env = {
            "HOME": "/home/test",
            "PATH": "/usr/bin:/bin",
            "FM_SPAWN_STATE": "/tmp/s",
            "OMP_BOT_CONFIG": "/tmp/c.json",
            "OMP_NOTIFY_CHANNEL": "12345",
            "HERDR_SOCKET_PATH": "/home/test/.config/herdr/herdr.sock",
            "FM_SPAWN_FAST": "",  # empty must be skipped
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus",
            "FM_SPAWN_NO_WAITER": "0",
            "DISCORD_TOKEN": "super-secret",
        }
        sd = m._systemd_waiter_cmd(self.cmd, pct_log, "w1:p2", env=env)
        self.assertIsNotNone(sd)
        self.assertEqual(sd[0], m.SYSTEMD_RUN)
        for req in (
            "--user",
            "--quiet",
            "--collect",
            "--expand-environment=no",
            "Type=exec",
            "KillMode=control-group",
            "StandardInput=null",
            f"StandardOutput=append:{pct_log}",
            f"StandardError=append:{pct_log}",
            "--setenv=PYTHONUTF8=1",
            "--setenv=HOME=/home/test",
            "--setenv=PATH=/usr/bin:/bin",
            "--setenv=FM_SPAWN_STATE=/tmp/s",
            "--setenv=OMP_BOT_CONFIG=/tmp/c.json",
            "--setenv=OMP_NOTIFY_CHANNEL=12345",
            "--setenv=HERDR_SOCKET_PATH=/home/test/.config/herdr/herdr.sock",
        ):
            self.assertIn(req, sd)
        # No %% doubling (D-Bus transient properties do not expand % specifiers)
        self.assertNotIn(f"StandardOutput=append:{pct_log.replace('%', '%%')}", sd)
        # Exclusions
        self.assertFalse(any(a.startswith("--setenv=FM_SPAWN_FAST=") for a in sd))
        self.assertFalse(any("DBUS_SESSION_BUS_ADDRESS" in a for a in sd))
        self.assertFalse(any("FM_SPAWN_NO_WAITER" in a for a in sd))
        self.assertFalse(any("DISCORD_TOKEN" in a for a in sd))
        # Unit & description sanitization
        unit_arg = next(a for a in sd if a.startswith("--unit="))
        desc_arg = next(a for a in sd if a.startswith("--description="))
        self.assertTrue(unit_arg.startswith("--unit=fm-spawn-waiter-w1-p2-"))
        self.assertEqual(desc_arg, "--description=fm-spawn channel waiter (w1-p2)")
        self.assertNotIn("$HOME", desc_arg)
        # RuntimeMaxSec present and >= 600
        rt_arg = next(a for a in sd if a.startswith("RuntimeMaxSec="))
        self.assertGreaterEqual(int(rt_arg.split("=", 1)[1]), 600)
        # Command preserved verbatim after "--"
        sep = sd.index("--")
        self.assertEqual(sd[sep + 1:], self.cmd)

    def test_unique_unit_names_and_pane_sanitization(self):
        sd1 = m._systemd_waiter_cmd(self.cmd, self.log, "bad@pane.example/../../" + "x" * 100, env={})
        sd2 = m._systemd_waiter_cmd(self.cmd, self.log, "bad@pane.example/../../" + "x" * 100, env={})
        u1 = next(a.split("=", 1)[1] for a in sd1 if a.startswith("--unit="))
        u2 = next(a.split("=", 1)[1] for a in sd2 if a.startswith("--unit="))
        self.assertNotEqual(u1, u2)
        self.assertLess(len(u1), 160)
        self.assertNotIn("@", u1)
        self.assertNotIn(".", u1)
        self.assertNotIn("/", u1)
        # Empty / all-symbol pane falls back to "pane"
        sd3 = m._systemd_waiter_cmd(self.cmd, self.log, "@@@///", env={})
        u3 = next(a.split("=", 1)[1] for a in sd3 if a.startswith("--unit="))
        self.assertTrue(u3.startswith("fm-spawn-waiter-pane-"))

    def test_drops_isolated_herdr_socket_and_control_char_env_values(self):
        env = {
            "HOME": "/home/user",
            "PATH": "/usr/bin\n/evil",
            "FM_SPAWN_STATE": "/tmp/has\x00nul",
            "FM_SPAWN_AGENTS": "/tmp/has\rcr",
            "HERDR_SOCKET_PATH": "/home/u/.local/state/fm-spawn/isolated/autogrind/herdr.sock",
        }
        sd = m._systemd_waiter_cmd(self.cmd, self.log, "w1:p2", env=env)
        self.assertIn("--setenv=HOME=/home/user", sd)
        self.assertFalse(any(a.startswith("--setenv=PATH=") for a in sd))
        self.assertFalse(any(a.startswith("--setenv=FM_SPAWN_STATE=") for a in sd))
        self.assertFalse(any(a.startswith("--setenv=FM_SPAWN_AGENTS=") for a in sd))
        self.assertFalse(any(a.startswith("--setenv=HERDR_SOCKET_PATH=") for a in sd))

    def test_normalizes_double_leading_slash_and_rejects_unsafe_log_paths(self):
        sd = m._systemd_waiter_cmd(self.cmd, "//tmp//fm-waiter-test.log", "w1:p2", env={})
        self.assertIn("StandardOutput=append:/tmp/fm-waiter-test.log", sd)
        self.assertIsNone(m._systemd_waiter_cmd([], self.log, "w1:p2", env={}))
        self.assertIsNone(m._systemd_waiter_cmd(self.cmd, "", "w1:p2", env={}))
        self.assertIsNone(m._systemd_waiter_cmd(self.cmd, "   ", "w1:p2", env={}))
        self.assertIsNone(m._systemd_waiter_cmd(self.cmd, None, "w1:p2", env={}))
        self.assertIsNone(m._systemd_waiter_cmd(self.cmd, self.td, "w1:p2", env={}))
        self.assertIsNone(m._systemd_waiter_cmd(self.cmd, "/tmp/a\nb.log", "w1:p2", env={}))
        self.assertIsNone(m._systemd_waiter_cmd(self.cmd, "/tmp/a\rb.log", "w1:p2", env={}))
        self.assertIsNone(m._systemd_waiter_cmd(self.cmd, "/tmp/a\x00b.log", "w1:p2", env={}))


class TestStartWaiter(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp(dir=TMP)
        self.orig_state = m.STATE
        self.orig_log = m.LOG
        self.orig_wait = m.CHANNEL_WAIT_S
        self.orig_self = m.SELF
        self.orig_sd = m.SYSTEMD_RUN
        self.orig_sctl = m.SYSTEMCTL
        self.orig_seccomp = m._seccomp_mode
        self.orig_log_fn = m.log
        self.orig_no_waiter = os.environ.pop("FM_SPAWN_NO_WAITER", None)
        self.orig_dbus = os.environ.pop("DBUS_SESSION_BUS_ADDRESS", None)
        m.STATE = os.path.join(self.td, "state")
        m.LOG = os.path.join(m.STATE, "fm-spawn.log")
        m.CHANNEL_WAIT_S = 120
        self.logs = []
        m.log = self.logs.append

    def tearDown(self):
        m.STATE = self.orig_state
        m.LOG = self.orig_log
        m.CHANNEL_WAIT_S = self.orig_wait
        m.SELF = self.orig_self
        m.SYSTEMD_RUN = self.orig_sd
        m.SYSTEMCTL = self.orig_sctl
        m._seccomp_mode = self.orig_seccomp
        m.log = self.orig_log_fn
        if self.orig_no_waiter is not None:
            os.environ["FM_SPAWN_NO_WAITER"] = self.orig_no_waiter
        else:
            os.environ.pop("FM_SPAWN_NO_WAITER", None)
        if self.orig_dbus is not None:
            os.environ["DBUS_SESSION_BUS_ADDRESS"] = self.orig_dbus
        else:
            os.environ.pop("DBUS_SESSION_BUS_ADDRESS", None)

    def test_early_return_guards_skip_seccomp_and_spawning(self):
        called = []
        m._seccomp_mode = lambda *_a, **_kw: called.append("seccomp") or 2
        with mock.patch.object(subprocess, "run") as run_m, mock.patch.object(subprocess, "Popen") as popen_m:
            os.environ["FM_SPAWN_NO_WAITER"] = "1"
            m.start_waiter("w1:p1", "job", "meta-dev")
            os.environ.pop("FM_SPAWN_NO_WAITER", None)
            m.CHANNEL_WAIT_S = 0
            m.start_waiter("w1:p1", "job", "meta-dev")
        self.assertEqual(called, [])
        run_m.assert_not_called()
        popen_m.assert_not_called()

    def test_seccomp_0_uses_direct_popen_only(self):
        m._seccomp_mode = lambda *_a, **_kw: 0
        with mock.patch.object(subprocess, "run") as run_m, mock.patch.object(subprocess, "Popen") as popen_m:
            m.start_waiter("w1:p1", "-leading-dash", "meta-dev", card="-c1", task="/tmp/t.md", rig_reason="local")
        run_m.assert_not_called()
        popen_m.assert_called_once()
        cmd = popen_m.call_args.args[0]
        kw = popen_m.call_args.kwargs
        self.assertIn("--label=-leading-dash", cmd)
        self.assertIn("--card=-c1", cmd)
        self.assertIn("--task=/tmp/t.md", cmd)
        self.assertIn("--rig-reason=local", cmd)
        self.assertEqual(kw["stdin"], subprocess.DEVNULL)
        self.assertTrue(kw["start_new_session"])
        self.assertEqual(self.logs, [])

    def test_seccomp_1_and_2_escape_via_systemd_run_without_popen(self):
        for mode in (1, 2):
            self.logs.clear()
            m._seccomp_mode = lambda *_a, _m=mode, **_kw: _m
            # Distinct non-existent log parent dir must be created before systemd-run
            distinct_log = os.path.join(self.td, f"custom_{mode}", "nested", "waiter.log")
            m.LOG = distinct_log
            ok_res = subprocess.CompletedProcess(args=[], returncode=0, stdout="", stderr="")
            with mock.patch.object(subprocess, "run", return_value=ok_res) as run_m, mock.patch.object(subprocess, "Popen") as popen_m:
                m.start_waiter("w1:p2", "fix $HOME", "meta-dev", card="c1")
            self.assertTrue(os.path.isdir(os.path.dirname(distinct_log)))
            run_m.assert_called_once()
            sd_cmd = run_m.call_args.args[0]
            kw = run_m.call_args.kwargs
            self.assertEqual(sd_cmd[0], m.SYSTEMD_RUN)
            self.assertIn("--expand-environment=no", sd_cmd)
            self.assertIn("Type=exec", sd_cmd)
            self.assertEqual(kw["stdin"], subprocess.DEVNULL)
            self.assertTrue(kw["capture_output"])
            self.assertTrue(kw["text"])
            self.assertEqual(kw["timeout"], 15)
            self.assertNotIn("env", kw)
            popen_m.assert_not_called()
            self.assertEqual(self.logs, [])

    def test_seccomp_2_dbus_disabled_skips_systemd_run_and_falls_back(self):
        m._seccomp_mode = lambda *_a, **_kw: 2
        os.environ["DBUS_SESSION_BUS_ADDRESS"] = "disabled:"
        with mock.patch.object(subprocess, "run") as run_m, mock.patch.object(subprocess, "Popen") as popen_m:
            m.start_waiter("w1:p3", "job", "meta-dev")
        run_m.assert_not_called()
        popen_m.assert_called_once()
        self.assertTrue(any("user bus disabled" in line and "seccomp=2" in line for line in self.logs))

    def test_seccomp_2_nonzero_exit_logs_and_falls_back(self):
        m._seccomp_mode = lambda *_a, **_kw: 2
        fail = subprocess.CompletedProcess(args=[], returncode=1, stdout="", stderr="Failed to connect\nto user bus")
        with mock.patch.object(subprocess, "run", return_value=fail), mock.patch.object(subprocess, "Popen") as popen_m:
            m.start_waiter("w1:p4", "job", "meta-dev")
        popen_m.assert_called_once()
        self.assertTrue(any("rc=1" in line and "Failed to connect to user bus" in line and "falling back to Popen" in line for line in self.logs))

    def test_seccomp_2_file_not_found_logs_and_falls_back(self):
        m._seccomp_mode = lambda *_a, **_kw: 2
        with mock.patch.object(subprocess, "run", side_effect=FileNotFoundError("systemd-run")), mock.patch.object(subprocess, "Popen") as popen_m:
            m.start_waiter("w1:p5", "job", "meta-dev")
        popen_m.assert_called_once()
        self.assertTrue(any("systemd-run failed" in line and "falling back to Popen" in line for line in self.logs))

    def test_seccomp_2_timeout_stops_unit_before_popen_fallback(self):
        m._seccomp_mode = lambda *_a, **_kw: 2
        calls = []

        def fake_run(argv, **kw):
            calls.append((argv, kw))
            if len(calls) == 1:
                raise subprocess.TimeoutExpired(argv, 15)
            return subprocess.CompletedProcess(argv, 0, "", "")

        with mock.patch.object(subprocess, "run", side_effect=fake_run), mock.patch.object(subprocess, "Popen") as popen_m:
            m.start_waiter("w1:p6", "job", "meta-dev")
        self.assertEqual(len(calls), 2)
        unit = next(a.split("=", 1)[1] for a in calls[0][0] if a.startswith("--unit="))
        self.assertEqual(calls[1][0], [m.SYSTEMCTL, "--user", "stop", unit])
        self.assertEqual(calls[1][1]["timeout"], 3)
        popen_m.assert_called_once()
        self.assertTrue(any("timed out" in line and "seccomp=2" in line for line in self.logs))

    def test_seccomp_2_unsafe_newline_log_path_logs_and_falls_back(self):
        m._seccomp_mode = lambda *_a, **_kw: 2
        m.LOG = os.path.join(self.td, "bad\nname.log")
        with mock.patch.object(subprocess, "run") as run_m, mock.patch.object(subprocess, "Popen") as popen_m:
            m.start_waiter("w1:p7", "job", "meta-dev")
        run_m.assert_not_called()
        popen_m.assert_called_once()
        self.assertTrue(any("unsafe log path" in line and "falling back to Popen" in line for line in self.logs))

    def test_log_open_oserror_falls_back_to_devnull_without_crashing(self):
        m._seccomp_mode = lambda *_a, **_kw: 0
        m.LOG = self.td  # opening a directory for append raises IsADirectoryError (OSError)
        with mock.patch.object(subprocess, "Popen") as popen_m:
            m.start_waiter("w1:p8", "job", "meta-dev")
        popen_m.assert_called_once()
        self.assertEqual(popen_m.call_args.kwargs["stdout"], subprocess.DEVNULL)
        self.assertEqual(popen_m.call_args.kwargs["stderr"], subprocess.DEVNULL)
        self.assertTrue(any("waiter log open failed" in line for line in self.logs))

    def test_e2e_fake_systemd_run_shim_success_and_fallback(self):
        marker_out = os.path.join(self.td, "marker-popen.json")
        shim_out = os.path.join(self.td, "shim-argv.json")
        # Fast marker script replaces fm-spawn SELF so no 120s orphan waiter can leak
        marker_script = os.path.join(self.td, "fake_self.py")
        with open(marker_script, "w", encoding="utf-8") as f:
            f.write(
                f"import json, os, sys\n"
                f"tmp = {marker_out + '.tmp'!r}\n"
                f"with open(tmp, 'w', encoding='utf-8') as out:\n"
                f"    json.dump(sys.argv[1:], out)\n"
                f"os.replace(tmp, {marker_out!r})\n"
            )
        m.SELF = marker_script
        m._seccomp_mode = lambda *_a, **_kw: 2

        # Case 1: shim exits 0 -> records argv, marker_script NOT run via Popen
        shim_ok = os.path.join(self.td, "fake-systemd-run-ok")
        with open(shim_ok, "w", encoding="utf-8") as f:
            f.write(f"#!{sys.executable}\nimport json, sys\nopen({shim_out!r}, 'w').write(json.dumps(sys.argv[1:]))\n")
        os.chmod(shim_ok, 0o755)
        m.SYSTEMD_RUN = shim_ok
        m.start_waiter("wB:p4J9", "fix $HOME ${PATH}", "meta-dev", card="c9", task="/tmp/t.md")
        self.assertTrue(os.path.isfile(shim_out))
        with open(shim_out, encoding="utf-8") as f:
            got_argv = json.loads(f.read())
        self.assertIn("--user", got_argv)
        self.assertIn("--quiet", got_argv)
        self.assertIn("--collect", got_argv)
        self.assertIn("--expand-environment=no", got_argv)
        self.assertIn("Type=exec", got_argv)
        self.assertIn("--setenv=PYTHONUTF8=1", got_argv)
        sep = got_argv.index("--")
        self.assertIn("--label=fix $HOME ${PATH}", got_argv[sep + 1:])
        self.assertFalse(os.path.exists(marker_out))

        # Case 2: shim exits 1 -> logs failure and runs marker_script via Popen fallback
        shim_fail = os.path.join(self.td, "fake-systemd-run-fail")
        with open(shim_fail, "w", encoding="utf-8") as f:
            f.write(f"#!{sys.executable}\nimport sys\nsys.stderr.write('no user bus\\n')\nsys.exit(1)\n")
        os.chmod(shim_fail, 0o755)
        m.SYSTEMD_RUN = shim_fail
        m.start_waiter("wB:p4J9", "fallback-job", "meta-dev", card="c10")
        deadline = time.time() + 5.0
        while not os.path.isfile(marker_out) and time.time() < deadline:
            time.sleep(0.05)
        self.assertTrue(os.path.isfile(marker_out), "Popen fallback did not run marker script")
        with open(marker_out, encoding="utf-8") as f:
            fallback_argv = json.loads(f.read())
        self.assertIn("--await-channel", fallback_argv)
        self.assertIn("--label=fallback-job", fallback_argv)
        self.assertTrue(any("no user bus" in line and "falling back to Popen" in line for line in self.logs))


if __name__ == "__main__":
    unittest.main()
