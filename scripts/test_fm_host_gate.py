#!/usr/bin/env python3
"""Tests for the bwrap host-escape hardening (card autogrind-bwrap-dbus-herdr-escape).

Run: python3 -W ignore scripts/test_fm_host_gate.py
"""

from __future__ import annotations

import ast
import base64
import errno
import fcntl
import json
import select
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fm_host_gate  # noqa: E402
import fm_isolate  # noqa: E402
import fm_push_broker  # noqa: E402

# The real constants, captured before Fixture.setUp patches them to fixture paths.
REAL_HOST_DAEMON_SOCKET_DIRS = fm_isolate.HOST_DAEMON_SOCKET_DIRS
REAL_HOST_DAEMON_SOCKET_FILES = fm_isolate.HOST_DAEMON_SOCKET_FILES


def _touch(path: str, text: str = "x\n") -> str:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)
    return path


def _bwrap_ok() -> bool:
    os.environ.pop("FM_ISOLATE_NO_BWRAP", None)
    fm_isolate._BWRAP_OK_CACHE = None
    return fm_isolate.bwrap_available()



# Card bwrap-writable-allowlist: the deny-list mechanism (re-protect, pins, strict RO, fail-closed ensure) still guards
# paths nested in writable dirs (.omp/agent). These tests keep checking it with the old whole-tree writable list.
LEGACY_RW_TREES = (".cache", ".local/state", "Documents", ".omp", ".npm", ".bash_history")
_legacy_rw_trees = mock.patch.object(fm_isolate, "HOME_RW_RELS", LEGACY_RW_TREES)


class Fixture(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="fm-hg-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "home")
        h = self.home
        _touch(os.path.join(h, ".bashrc"), "# rc\n")
        _touch(os.path.join(h, ".profile"), "# profile\n")
        _touch(os.path.join(h, ".config", "systemd", "user", "a.service"), "[Unit]\n")
        _touch(os.path.join(h, ".config", "git", "hooks", "pre-push"), "#!/bin/sh\n")
        _touch(os.path.join(h, ".local", "bin", "tool"), "#!/bin/sh\n")
        _touch(os.path.join(h, ".config", "broker-cli", "token"), "secret\n")
        self.checkout = os.path.join(h, "Github", "tools", "omp-discord-bot")
        _touch(os.path.join(self.checkout, "scripts", "fm_isolate.py"), "# code\n")
        _touch(os.path.join(self.checkout, "README.md"), "# readme\n")
        os.makedirs(os.path.join(self.checkout, ".git"), exist_ok=True)
        self.herdr_dir = os.path.join(h, ".config", "herdr")
        os.makedirs(self.herdr_dir, exist_ok=True)
        self.real_herdr = os.path.join(self.herdr_dir, "herdr.sock")
        self.herdr_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.herdr_srv.bind(self.real_herdr)
        self.herdr_srv.listen(4)
        self.addCleanup(self.herdr_srv.close)
        self.run_dir = os.path.join(self.tmp, "run-user")
        _touch(os.path.join(self.run_dir, "bus"), "")
        self.fake_tmp = os.path.join(self.tmp, "faketmp")
        _touch(os.path.join(self.fake_tmp, "tmux-1000", "default"), "")
        self.ts_dir = os.path.join(self.tmp, "run-tailscale")
        os.makedirs(self.ts_dir)
        self.ts_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.ts_srv.bind(os.path.join(self.ts_dir, "tailscaled.sock"))
        self.ts_srv.listen(4)
        self.addCleanup(self.ts_srv.close)
        self.phoneuse_dir = os.path.join(self.tmp, "run-phoneuse")
        os.makedirs(self.phoneuse_dir)
        self.phoneuse_dir_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.phoneuse_dir_srv.bind(os.path.join(self.phoneuse_dir, "hid.sock"))
        self.phoneuse_dir_srv.listen(4)
        self.addCleanup(self.phoneuse_dir_srv.close)
        self.hid_sock = os.path.join(self.tmp, "phoneuse-hid.sock")
        self.hid_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.hid_srv.bind(self.hid_sock)
        self.hid_srv.listen(4)
        self.addCleanup(self.hid_srv.close)
        # Host daemon sockets: fixture paths only, so argv and live probes do not depend on this host's /run.
        for name, val in (
            ("HOST_DAEMON_SOCKET_DIRS", (self.ts_dir, self.phoneuse_dir)),
            ("HOST_DAEMON_SOCKET_FILES", (self.hid_sock,)),
        ):
            p = mock.patch.object(fm_isolate, name, val)
            p.start()
            self.addCleanup(p.stop)
        for rel in (".cache/fm-isolate", ".local/state", "Documents/reports", ".omp/agent/sessions"):
            os.makedirs(os.path.join(h, rel), exist_ok=True)
        _touch(os.path.join(h, ".omp", "agent", "AGENTS.md"), "# rules\n")
        _touch(os.path.join(h, ".omp", "run", "daemon", "token"), "t\n")
        self.shortcut_key = _touch(os.path.join(h, ".config", "omp-discord", "shortcut-key"), "SHORTCUT-SECRET\n")
        self.jev_dir = os.path.join(h, ".local", "state", "omp-jev")
        os.makedirs(self.jev_dir)
        self.jev_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.jev_srv.bind(os.path.join(self.jev_dir, "bridge.sock"))
        self.addCleanup(self.jev_srv.close)
        self.state = os.path.join(self.tmp, "state")
        self.info = fm_isolate.prepare_profile("autogrind", state_dir=self.state, home=h, ssh_config_src="/dev/null")

    def argv(self, **kw):
        env = {"PATH": "/usr/bin:/bin", "HERDR_SOCKET_PATH": self.real_herdr, "DBUS_SESSION_BUS_ADDRESS": "unix:path=/x"}
        info = kw.pop("info", self.info)
        return fm_isolate.build_bwrap_argv(info, ["true"], env=env, runtime_dir=self.run_dir,
                                           tmp_dir=self.fake_tmp, **kw)


def _pairs(argv: list[str], flag: str) -> list[tuple[str, str]]:
    return [(argv[i + 1], argv[i + 2]) for i, a in enumerate(argv) if a == flag]


def _idx(argv: list[str], seq: list[str]) -> int:
    for i in range(len(argv) - len(seq) + 1):
        if argv[i:i + len(seq)] == seq:
            return i
    raise AssertionError(f"{seq} not in argv")


class BwrapArgvTests(Fixture):
    def test_pid_namespace_runtime_dir_and_private_tmp_first(self) -> None:
        a = [x for x in self.argv() if x != "--new-session"]
        self.assertEqual(a[:7], ["bwrap", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc"])
        self.assertEqual(a[7:11], ["--perms", "0700", "--tmpfs", self.run_dir])
        self.assertEqual(a[11:15], ["--perms", "01777", "--tmpfs", self.fake_tmp])
        self.assertEqual(a[15:19], ["--perms", "0755", "--tmpfs", self.ts_dir])
        self.assertEqual(a[19:23], ["--perms", "0755", "--tmpfs", self.phoneuse_dir])
        self.assertEqual(a[23:26], ["--ro-bind", self.info["blocked_empty"], self.hid_sock])
        self.assertEqual(a[26:29], ["--ro-bind", self.home, self.home])
        unset = [a[i + 1] for i, x in enumerate(a) if x == "--unsetenv"]
        for k in ("DISPLAY", "WAYLAND_DISPLAY"):
            self.assertIn(k, unset)
        self.assertNotIn("DBUS_SESSION_BUS_ADDRESS", unset)
        self.assertEqual(dict(_pairs(a, "--setenv")).get("DBUS_SESSION_BUS_ADDRESS"), fm_isolate.DBUS_DISABLED_ADDRESS)

    def test_shared_lock_files_bound_right_after_private_tmp(self) -> None:
        """Card fm-isolate-tmp-locks-not-shared: the host repo lock files go back into the private tmp as read-only
        binds, right after its tmpfs; a symlink, a missing file or a path outside the tmp is not bound; no private tmp
        (tmp_dir="") means no binds."""
        locks = fm_isolate.ensure_shared_lock_files([self.checkout], tmp_root=self.fake_tmp)
        self.assertEqual(locks, [os.path.join(self.fake_tmp, "omp-discord-bot-integrate.lock"),
                                 os.path.join(self.fake_tmp, "omp-discord-bot-prepush.lock")])
        link = os.path.join(self.fake_tmp, "other-integrate.lock")
        os.symlink(locks[0], link)
        outside = _touch(os.path.join(self.tmp, "x-prepush.lock"), "")
        missing = os.path.join(self.fake_tmp, "gone-prepush.lock")
        a = [x for x in self.argv(shared_lock_files=[*locks, link, outside, missing, locks[0]]) if x != "--new-session"]
        i = _idx(a, ["--perms", "01777", "--tmpfs", self.fake_tmp])
        self.assertEqual(a[i + 4:i + 10], ["--ro-bind", locks[0], locks[0], "--ro-bind", locks[1], locks[1]])
        self.assertEqual(a[i + 10:i + 14], ["--perms", "0755", "--tmpfs", self.ts_dir])
        binds = [src for src, _dst in _pairs(a, "--ro-bind") + _pairs(a, "--bind")]
        for p in (link, outside, missing):
            self.assertNotIn(p, binds)
        self.assertEqual(binds.count(locks[0]), 1)
        no_tmp = fm_isolate.build_bwrap_argv(self.info, ["true"], env={"PATH": "/usr/bin:/bin"}, runtime_dir=self.run_dir,
                                             tmp_dir="", shared_lock_files=locks)
        self.assertNotIn(locks[0], no_tmp)
        self.assertNotIn(locks[0], self.argv())

    @unittest.skipUnless(shutil.which("bwrap") and shutil.which("flock"), "bwrap or flock missing")
    def test_live_bwrap_flock_on_a_bound_lock_is_the_host_lock(self) -> None:
        """Card fm-isolate-tmp-locks-not-shared: the bug and the fix in one live sandbox. The host holds three locks:
        the bound prepush lock blocks `flock -n` in the job; an unbound file in the private tmp does not (the bug, still
        true for every other /tmp path); the bound integrate lock blocks the `exec 9<lock; flock -n 9` form too. The
        bind is read-only: the job can neither open the host file for writing nor chmod it."""
        if not _bwrap_ok():
            self.skipTest("bwrap unusable")
        locks = fm_isolate.ensure_shared_lock_files([self.checkout], tmp_root=self.fake_tmp)
        private = _touch(os.path.join(self.fake_tmp, "private.lock"), "")
        for path in (locks[1], private, locks[0]):
            fd = os.open(path, os.O_RDONLY)
            self.addCleanup(os.close, fd)
            fcntl.flock(fd, fcntl.LOCK_EX)
        mode_before = stat.S_IMODE(os.lstat(locks[0]).st_mode)
        probe = (f"flock -n {locks[1]} true; a=$?; flock -n {private} true; b=$?; "
                 f"exec 9<{locks[0]}; flock -n 9; c=$?; "
                 f"if (exec 8>>{locks[0]}) 2>/dev/null; then d=rw; else d=ro; fi; "
                 f"if chmod 000 {locks[0]} 2>/dev/null; then e=rw; else e=ro; fi; "
                 f"echo RESULT:$a:$b:$c:$d:$e")
        a = fm_isolate.build_bwrap_argv(self.info, ["sh", "-c", probe], env={"PATH": "/usr/bin:/bin"},
                                        runtime_dir=self.run_dir, tmp_dir=self.fake_tmp, shared_lock_files=locks)
        p = subprocess.run(a, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("RESULT:1:0:1:ro:ro", p.stdout, p.stdout + p.stderr)
        self.assertEqual(stat.S_IMODE(os.lstat(locks[0]).st_mode), mode_before)
        self.assertEqual(os.lstat(locks[0]).st_size, 0)

    def test_dbus_disabled_cannot_be_overridden_by_extra_or_unset_env(self) -> None:
        a = fm_isolate.build_bwrap_argv(
            self.info,
            ["true"],
            env={"PATH": "/usr/bin:/bin", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus"},
            extra_env={"DBUS_SESSION_BUS_ADDRESS": "unix:path=/host/bus"},
            unset_env=("DBUS_SESSION_BUS_ADDRESS",),
            runtime_dir=self.run_dir,
            tmp_dir=self.fake_tmp,
        )
        unset = [a[i + 1] for i, x in enumerate(a) if x == "--unsetenv"]
        self.assertNotIn("DBUS_SESSION_BUS_ADDRESS", unset)
        self.assertEqual(dict(_pairs(a, "--setenv")).get("DBUS_SESSION_BUS_ADDRESS"), "disabled:")

    def test_live_bwrap_never_autolaunches_dbus_for_gh_or_dbus_send(self) -> None:
        if not _bwrap_ok():
            self.skipTest("bwrap unusable")
        probe = (
            "import os, shutil, subprocess\n"
            "assert os.environ.get('DBUS_SESSION_BUS_ADDRESS') == 'disabled:', os.environ.get('DBUS_SESSION_BUS_ADDRESS')\n"
            "if os.path.isfile('/usr/bin/gh') and os.access('/usr/bin/gh', os.X_OK):\n"
            "    p = subprocess.run(['/usr/bin/gh', 'auth', 'token'], capture_output=True, text=True, timeout=10)\n"
            "    assert p.returncode != 0, (p.returncode, p.stderr)\n"
            "if shutil.which('dbus-send'):\n"
            "    p = subprocess.run(['dbus-send', '--session', '--print-reply', '--dest=org.freedesktop.DBus', "
            "'/org/freedesktop/DBus', 'org.freedesktop.DBus.ListNames'], capture_output=True, text=True, timeout=10)\n"
            "    assert p.returncode != 0, (p.returncode, p.stderr)\n"
            "leaked = []\n"
            "for name in os.listdir('/proc'):\n"
            "    if not name.isdigit(): continue\n"
            "    try:\n"
            "        raw = open(f'/proc/{name}/cmdline', 'rb').read()\n"
            "    except OSError:\n"
            "        continue\n"
            "    argv0 = os.path.basename(raw.split(b'\\x00', 1)[0].decode('utf-8', 'replace'))\n"
            "    if argv0 in ('dbus-daemon', 'gnome-keyring-daemon'):\n"
            "        leaked.append((name, argv0))\n"
            "assert not leaked, f'leaked daemons: {leaked}'\n"
            "print('NO_DBUS_AUTOLAUNCH_OK')\n"
        )
        scrubbed = {"PATH": "/usr/bin:/bin", "HOME": self.home, "XDG_RUNTIME_DIR": self.run_dir}
        a = fm_isolate.build_bwrap_argv(
            self.info,
            [sys.executable, "-c", probe],
            env=scrubbed,
            runtime_dir=self.run_dir,
            tmp_dir=self.fake_tmp,
        )
        p = subprocess.run(a, capture_output=True, text=True, env=scrubbed, timeout=20)
        self.assertEqual(p.returncode, 0, f"stdout={p.stdout}\nstderr={p.stderr}")
        self.assertIn("NO_DBUS_AUTOLAUNCH_OK", p.stdout)

    def test_host_daemon_sockets_masked_in_every_profile(self) -> None:
        # Cards bwrap-mask-tailscaled-sock-and-shortcut-key & fm-isolate-mask-run-phoneuse-dir:
        # OperatorUser LocalAPI and the phoneuse HID daemon (preserved dir + transitional legacy socket file).
        self.assertIn("/run/tailscale", REAL_HOST_DAEMON_SOCKET_DIRS)
        self.assertIn("/run/phoneuse", REAL_HOST_DAEMON_SOCKET_DIRS)
        self.assertIn("/run/phoneuse-hid.sock", REAL_HOST_DAEMON_SOCKET_FILES)
        self.assertIn("/run/docker.sock", REAL_HOST_DAEMON_SOCKET_FILES)
        for prof in ("autogrind", "service-deploy", "ingest-install"):
            info = fm_isolate.prepare_profile(prof, state_dir=os.path.join(self.tmp, f"st-{prof}"), home=self.home,
                                              ssh_config_src="/dev/null")
            a = fm_isolate.build_bwrap_argv(info, ["true"], env={"PATH": "/usr/bin"},
                                            runtime_dir=self.run_dir, tmp_dir=self.fake_tmp)
            home_i = _idx(a, ["--ro-bind", self.home, self.home])
            self.assertLess(_idx(a, ["--perms", "0755", "--tmpfs", self.ts_dir]), home_i, prof)
            self.assertLess(_idx(a, ["--perms", "0755", "--tmpfs", self.phoneuse_dir]), home_i, prof)
            self.assertLess(_idx(a, ["--ro-bind", info["blocked_empty"], self.hid_sock]), home_i, prof)

    def test_missing_daemon_socket_paths_skipped_and_symlink_resolved(self) -> None:
        gone_dir = os.path.join(self.tmp, "no-such-run-dir")
        gone_sock = os.path.join(self.tmp, "no-such.sock")
        alias = os.path.join(self.tmp, "var-run")
        os.symlink(self.tmp, alias)
        ts_alias = os.path.join(alias, "run-tailscale")
        with mock.patch.object(fm_isolate, "HOST_DAEMON_SOCKET_DIRS", (gone_dir, ts_alias)), \
                mock.patch.object(fm_isolate, "HOST_DAEMON_SOCKET_FILES",
                                  (gone_sock, os.path.join(alias, "phoneuse-hid.sock"))):
            a = self.argv()
        self.assertNotIn(gone_dir, a)
        self.assertNotIn(gone_sock, a)
        self.assertIn(["--perms", "0755", "--tmpfs", self.ts_dir], [a[i:i + 4] for i in range(len(a))])
        self.assertIn(["--ro-bind", self.info["blocked_empty"], self.hid_sock], [a[i:i + 3] for i in range(len(a))])
        self.assertNotIn(alias, " ".join(a))

    @_legacy_rw_trees
    def test_home_read_only_with_writable_allowlist_and_re_protected_files(self) -> None:
        unit_script = _touch(os.path.join(self.home, ".local", "state", "x", "run.sh"), "#!/bin/sh\n")
        _touch(os.path.join(self.home, ".config", "systemd", "user", "r.service"),
               f"[Service]\nExecStart=%h/.local/state/x/run.sh\n")
        a = self.argv()
        binds = _pairs(a, "--bind")
        for rel in (".cache", ".local/state", "Documents", ".omp"):
            p = os.path.join(self.home, rel)
            self.assertIn((p, p), binds, rel)
        self.assertNotIn((os.path.join(self.home, ".config"), os.path.join(self.home, ".config")), binds)
        ro = _pairs(a, "--ro-bind-try")
        self.assertIn((unit_script, unit_script), ro)
        agents = os.path.join(self.home, ".omp", "agent", "AGENTS.md")
        self.assertIn((agents, agents), ro)
        x = os.path.dirname(unit_script)
        self.assertIn((x, x), binds)  # pinned: `mv ~/.local/state/x ...` cannot move the read-only file away
        i_home = _idx(a, ["--ro-bind", self.home, self.home])
        st = os.path.join(self.home, ".local", "state")
        i_rw = _idx(a, ["--bind", st, st])
        i_pin = _idx(a, ["--bind", x, x])
        i_ro = _idx(a, ["--ro-bind-try", unit_script, unit_script])
        self.assertLess(i_home, i_rw)
        self.assertLess(i_rw, i_pin)
        self.assertLess(i_pin, i_ro)

    def test_transitive_scripts_protected_data_files_never(self) -> None:
        st = os.path.join(self.home, ".local", "state", "job")
        helper = _touch(os.path.join(st, "post.py"), "print(1)\n")
        db = _touch(os.path.join(self.home, ".omp", "agent", "agent.db"), "")
        log = _touch(os.path.join(st, "run.log"), "")
        _touch(os.path.join(st, "check.sh"),
               f"#!/bin/sh\npython3 $HOME/.local/state/job/post.py >> {log}\nsqlite3 {db} 'select 1'\n")
        _touch(os.path.join(self.home, ".config", "systemd", "user", "c.service"),
               f"[Service]\nExecStart=/bin/sh -c '%h/.local/state/job/check.sh >> %h/.local/state/job/run.log'\n")
        prot = fm_isolate.collect_host_protect_paths(self.home)
        self.assertIn(os.path.join(st, "check.sh"), prot)
        self.assertIn(helper, prot)
        self.assertNotIn(log, prot)
        self.assertNotIn(db, prot)
        a = self.argv()
        self.assertFalse([x for x in a if x.endswith("agent.db")], "agent.db must stay writable")

    def test_round3_paths_sockets_caches_and_sessions(self) -> None:
        pm2 = os.path.join(self.home, ".pm2")
        os.makedirs(pm2)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(os.path.join(pm2, "rpc.sock"))
        self.addCleanup(srv.close)
        relay = os.path.join(self.home, ".omp", "browser-relay", "extension")
        os.makedirs(relay)
        keyring = os.path.join(self.home, ".cache", "keyring-T3ST")
        os.makedirs(keyring)
        ksrv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        ksrv.bind(os.path.join(keyring, "control"))
        self.addCleanup(ksrv.close)
        pb = os.path.join(self.info["dir"], "pb")
        own = os.path.join(pb, "s-own")
        os.makedirs(os.path.join(pb, "s-other"))
        os.makedirs(own)
        a = self.argv(own_session_dir=own)
        tmpfs = [a[i + 1] for i, x in enumerate(a) if x == "--tmpfs"]
        self.assertIn(pm2, tmpfs)
        self.assertIn(pb, tmpfs)
        self.assertLess(_idx(a, ["--tmpfs", pb]), _idx(a, ["--ro-bind", own, own]))
        relay_dir = os.path.dirname(relay)
        # Card bwrap-writable-allowlist: ~/.omp is read-only as a tree; browser-relay is never a writable bind.
        self.assertNotIn((relay_dir, relay_dir), _pairs(a, "--bind"))
        self.assertIn(keyring, tmpfs)  # a socket in read-only ~/.cache is still hidden (connect() ignores ro)
        env = dict(_pairs(a, "--setenv"))
        self.assertEqual(env["UV_CACHE_DIR"], os.path.join(self.home, ".cache", "fm-isolate", "uv"))
        self.assertEqual(env["UV_LINK_MODE"], "copy")

    def test_nested_dependency_dirs_read_only_with_writable_tool_caches(self) -> None:
        wt = os.path.join(self.home, "Github", "tools", "repo-wt-x")
        _touch(os.path.join(wt, ".git"), "gitdir: x\n")
        deep = os.path.join(wt, "sdk", "python", "omp-rpc", ".venv")
        os.makedirs(deep)
        nm = os.path.join(wt, "node_modules")
        os.makedirs(os.path.join(nm, "pkg"))
        web_nm = os.path.join(wt, "apps", "web", "node_modules")
        os.makedirs(os.path.join(web_nm, "pkg"))
        fm_isolate.ensure_node_modules_cache_dirs([wt])
        for base_nm in (nm, web_nm):
            for c in (".vite", ".cache", ".vite-temp", ".vitest-cache"):
                self.assertTrue(os.path.isdir(os.path.join(base_nm, c)))
        a = self.argv(info={**self.info, "job_writable": [wt]})
        ro = _pairs(a, "--ro-bind-try")
        self.assertIn((deep, deep), ro)
        self.assertIn((nm, nm), ro)
        self.assertIn((web_nm, web_nm), ro)
        for base_nm in (nm, web_nm):
            for c in (".vite", ".cache", ".vite-temp", ".vitest-cache"):
                cache_dir = os.path.join(base_nm, c)
                self.assertIn((cache_dir, cache_dir), _pairs(a, "--bind-try"))
                self.assertLess(_idx(a, ["--ro-bind-try", base_nm, base_nm]), _idx(a, ["--bind-try", cache_dir, cache_dir]))

    def test_ingest_install_profile_is_fully_hardened(self) -> None:
        # Card bwrap-ingest-install-host-op: ingest-install runs in the full hardened bwrap view.
        self.assertFalse(hasattr(fm_isolate, "HOST_WRITE_PROFILES"))
        a = self.argv(info={**self.info, "profile": "ingest-install"})
        self.assertIn(["--ro-bind", self.home, self.home], [a[i:i + 3] for i in range(len(a))])
        tmpfs = [a[i + 1] for i, x in enumerate(a) if x == "--tmpfs"]
        self.assertIn(self.run_dir, tmpfs)
        self.assertIn(self.fake_tmp, tmpfs)
        self.assertNotIn("DBUS_SESSION_BUS_ADDRESS", [a[i + 1] for i, x in enumerate(a) if x == "--unsetenv"])
        self.assertEqual(dict(_pairs(a, "--setenv")).get("DBUS_SESSION_BUS_ADDRESS"), fm_isolate.DBUS_DISABLED_ADDRESS)
        self.assertIn(self.herdr_dir, tmpfs)
        self.assertIn("--unshare-pid", a)

    def test_host_control_dirs_and_sockets_hidden(self) -> None:
        a = self.argv()
        tmpfs = [a[i + 1] for i, x in enumerate(a) if x == "--tmpfs"]
        self.assertIn(os.path.join(self.home, ".omp", "run"), tmpfs)
        self.assertIn(self.jev_dir, tmpfs)
        self.assertIn(self.herdr_dir, tmpfs)

    def test_herdr_dir_masked_and_proxy_bound_last(self) -> None:
        a = self.argv()
        self.assertNotIn("HERDR_SOCKET_PATH", [a[i + 1] for i, x in enumerate(a) if x == "--setenv"])
        proxy = os.path.join(self.tmp, "h.sock")
        _touch(proxy, "")
        b = self.argv(herdr_proxy_sock=proxy)
        i = _idx(b, ["--ro-bind", proxy, self.real_herdr])
        self.assertGreater(i, _idx(b, ["--perms", "0700", "--tmpfs", self.herdr_dir]))
        last_mount = max(j for j, x in enumerate(b) if x in ("--ro-bind", "--bind", "--tmpfs", "--ro-bind-try"))
        self.assertEqual(i, last_mount)
        self.assertEqual(dict(_pairs(b, "--setenv")).get("HERDR_SOCKET_PATH"), self.real_herdr)

    def test_job_worktree_and_git_dir_writable_deps_and_hooks_read_only(self) -> None:
        wt = os.path.join(self.home, "Github", "tools", "omp-discord-bot-wt-x")
        _touch(os.path.join(wt, ".git"), "gitdir: x\n")
        os.makedirs(os.path.join(wt, "node_modules", "pkg"))
        os.makedirs(os.path.join(wt, "kit", "node_modules"))
        common = os.path.join(self.checkout, ".git")
        os.makedirs(os.path.join(common, "hooks"), exist_ok=True)
        info = {**self.info, "job_writable": [wt, common], "repo_common_dirs": [common]}
        a = self.argv(info=info)
        binds = _pairs(a, "--bind")
        self.assertIn((wt, wt), binds)
        self.assertIn((common, common), binds)
        self.assertNotIn((self.checkout, self.checkout), binds)
        ro = _pairs(a, "--ro-bind-try")
        hooks = os.path.join(common, "hooks")
        for p in (hooks, os.path.join(wt, "node_modules"), os.path.join(wt, "kit", "node_modules")):
            self.assertIn((p, p), ro, p)
        self.assertLess(_idx(a, ["--bind", common, common]), _idx(a, ["--ro-bind-try", hooks, hooks]))

    def test_unit_exec_targets_protected(self) -> None:
        app = os.path.join(self.home, ".local", "share", "app1")
        _touch(os.path.join(app, "run.sh"), "#!/bin/sh\n")
        node = _touch(os.path.join(self.home, ".local", "share", "mise", "installs", "node", "1", "bin", "node"), "")
        task = _touch(os.path.join(self.home, "Documents", "tasks", "t.md"), "task\n")
        target = _touch(os.path.join(self.checkout, "systemd", "h.service"), "[Service]\n")
        _touch(os.path.join(self.home, ".config", "systemd", "user", "x.service"),
               f"[Service]\nExecStart=%h/.local/share/mise/installs/node/1/bin/node %h/.local/share/app1/run.sh\n"
               f"ExecStartPost=-/bin/sh -c 'cat {task}'\nEnvironment=PATH=%h/.local/bin:/usr/bin\n")
        os.symlink(target, os.path.join(self.home, ".config", "systemd", "user", "h.service"))
        prot = fm_isolate.collect_host_protect_paths(self.home)
        self.assertIn(app, prot)
        self.assertIn(os.path.join(self.home, ".local", "share", "mise"), prot)  # covers the node binary
        self.assertNotIn(node, prot)
        self.assertIn(task, prot)
        self.assertNotIn(target, prot)  # under the read-only ~/Github code root already

    def test_custom_herdr_path_gets_proxy(self) -> None:
        custom = os.path.join(self.tmp, "custom-herdr.sock")
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(custom)
        self.addCleanup(srv.close)
        proxy = _touch(os.path.join(self.tmp, "h.sock"), "")
        env = {"PATH": "/usr/bin", "HERDR_SOCKET_PATH": custom}
        a = fm_isolate.build_bwrap_argv(self.info, ["true"], env=env, runtime_dir="", tmp_dir="",
                                        herdr_proxy_sock=proxy)
        self.assertIn((proxy, custom), _pairs(a, "--ro-bind"))
        self.assertEqual(dict(_pairs(a, "--setenv"))["HERDR_SOCKET_PATH"], custom)

    def test_rc_sourced_files_and_path_dirs_protected(self) -> None:
        app = os.path.join(self.home, ".local", "share", "prompt-refresh")
        _touch(os.path.join(app, "init.bash"), "# x\n")
        with open(os.path.join(self.home, ".bashrc"), "a") as f:
            f.write('source "$HOME/.local/share/prompt-refresh/init.bash"\n')
        shims = os.path.join(self.home, ".local", "share", "tool", "shims")
        os.makedirs(shims)
        tgt = _touch(os.path.join(self.home, ".cargo", "real", "x"), "")
        os.symlink(tgt, os.path.join(shims, "x"))
        prot = fm_isolate.collect_host_protect_paths(self.home, path_env=f"{shims}:/usr/bin")
        self.assertIn(app, prot)
        self.assertIn(shims, prot)
        self.assertIn(tgt, prot)

    def test_prepare_profile_without_gh_or_systemd_run(self) -> None:
        orig = fm_isolate._real_system_bin

        def fake(tool: str, exclude: str) -> str:
            if tool in ("gh", "systemd-run"):
                raise FileNotFoundError(tool)
            return orig(tool, exclude)

        fm_isolate._real_system_bin = fake
        try:
            info = fm_isolate.prepare_profile("autogrind", state_dir=os.path.join(self.tmp, "s2"), home=self.home,
                                              ssh_config_src="/dev/null")
        finally:
            fm_isolate._real_system_bin = orig
        self.assertFalse(os.path.exists(os.path.join(info["bin_dir"], "gh")))

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_live_probe_blocks_writes_renames_and_sockets(self) -> None:
        if not _bwrap_ok():
            self.skipTest("bwrap cannot create namespaces here")
        h = self.home
        wt = os.path.join(h, "Github", "tools", "omp-discord-bot-wt-x")
        _touch(os.path.join(wt, ".git"), "gitdir: x\n")
        unit_script = _touch(os.path.join(h, ".local", "state", "x", "run.sh"), "#!/bin/sh\n")
        _touch(os.path.join(h, ".config", "systemd", "user", "r.service"), "[Service]\nExecStart=%h/.local/state/x/run.sh\n")
        probe = (
            f"set -u; out=''; "
            f"(echo evil >> {h}/.bashrc) 2>/dev/null && out=\"$out bashrc-writable\"; "
            f"(echo x > {h}/.config/systemd/user/evil.service) 2>/dev/null && out=\"$out unit-writable\"; "
            f"(echo x >> {self.checkout}/scripts/fm_isolate.py) 2>/dev/null && out=\"$out code-writable\"; "
            f"(echo x >> {self.checkout}/README.md) 2>/dev/null && out=\"$out checkout-writable\"; "
            f"(echo x > {h}/new-dotfile) 2>/dev/null && out=\"$out home-writable\"; "
            f"(echo x >> {unit_script}) 2>/dev/null && out=\"$out unit-script-writable\"; "
            f"mv {h}/.local/state/x {h}/.local/state/y 2>/dev/null && out=\"$out state-renamed\"; "
            f"(echo x >> {h}/.omp/agent/AGENTS.md) 2>/dev/null && out=\"$out agents-writable\"; "
            f"[ -e {h}/.omp/run/daemon/token ] && out=\"$out omp-run-visible\"; "
            f"[ -S {self.jev_dir}/bridge.sock ] && out=\"$out jev-visible\"; "
            f"[ -e {self.run_dir}/bus ] && out=\"$out bus-visible\"; "
            f"[ -e {self.fake_tmp}/tmux-1000/default ] && out=\"$out tmp-visible\"; "
            f"[ -S {self.real_herdr} ] && out=\"$out herdr-visible\"; "
            f"[ -S {self.ts_dir}/tailscaled.sock ] && out=\"$out tailscaled-visible\"; "
            f"[ -S {self.phoneuse_dir}/hid.sock ] && out=\"$out phoneuse-dir-hid-visible\"; "
            f"[ -S {self.hid_sock} ] && out=\"$out hid-visible\"; "
            f"grep -q SHORTCUT-SECRET {self.shortcut_key} 2>/dev/null && out=\"$out shortcut-key-readable\"; "
            f"echo x > {wt}/new.txt || out=\"$out worktree-readonly\"; "
            f"echo x > {h}/.cache/fm-isolate/c || out=\"$out cache-readonly\"; "
            f"echo x > {h}/Documents/reports/d || out=\"$out documents-readonly\"; "
            f"echo x > {h}/.omp/agent/sessions/s.jsonl || out=\"$out sessions-readonly\"; "
            f"[ $(ls -d /proc/[0-9]* | wc -l) -lt 10 ] || out=\"$out host-pids-visible\"; "
            f"echo \"RESULT:$out\""
        )
        info = {**self.info, "job_writable": [wt]}
        a = fm_isolate.build_bwrap_argv(info, ["sh", "-c", probe], env={"PATH": "/usr/bin:/bin"},
                                        runtime_dir=self.run_dir, tmp_dir=self.fake_tmp)
        p = subprocess.run(a, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("RESULT:\n", p.stdout + "\n", p.stdout)
        with open(os.path.join(h, ".bashrc")) as f:
            self.assertEqual(f.read(), "# rc\n")

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_live_bwrap_dir_mask_survives_host_socket_recreate(self) -> None:
        if not _bwrap_ok():
            self.skipTest("bwrap cannot create namespaces here")
        import select
        sock_path = os.path.join(self.phoneuse_dir, "hid.sock")
        probe = (
            "import os, socket, sys\n"
            "p = sys.argv[1]\n"
            "d = os.path.dirname(p)\n"
            "assert os.listdir(d) == [], f'before={os.listdir(d)}'\n"
            "print('READY', flush=True)\n"
            "assert sys.stdin.readline().strip() == 'CHECK'\n"
            "assert os.listdir(d) == [], f'after={os.listdir(d)}'\n"
            "s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
            "try:\n"
            "    try:\n"
            "        s.connect(p)\n"
            "        raise AssertionError('connected to recreated socket')\n"
            "    except FileNotFoundError:\n"
            "        print('BLOCKED_ENOENT', flush=True)\n"
            "finally:\n"
            "    s.close()\n"
        )
        a = fm_isolate.build_bwrap_argv(
            self.info,
            [sys.executable, "-c", probe, sock_path],
            env={"PATH": "/usr/bin:/bin"},
            runtime_dir=self.run_dir,
            tmp_dir=self.fake_tmp,
        )
        with subprocess.Popen(a, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as proc:
            try:
                assert proc.stdout is not None and proc.stdin is not None
                ready, _, _ = select.select([proc.stdout], [], [], 10)
                self.assertTrue(ready, "bwrap child did not emit READY in time")
                self.assertEqual(proc.stdout.readline().strip(), "READY")
                # Simulate phoneuse-hid.service restart (unlink + bind inside preserved /run/phoneuse dir).
                self.phoneuse_dir_srv.close()
                os.unlink(sock_path)
                new_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                self.addCleanup(new_srv.close)
                new_srv.bind(sock_path)
                new_srv.listen(4)
                # Confirm the recreated socket is genuinely reachable on the host side.
                host_cli = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                try:
                    host_cli.connect(sock_path)
                finally:
                    host_cli.close()
                proc.stdin.write("CHECK\n")
                proc.stdin.flush()
                out, err = proc.communicate(timeout=10)
                self.assertEqual(proc.returncode, 0, f"stdout={out}\nstderr={err}")
                self.assertIn("BLOCKED_ENOENT", out)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)

    @_legacy_rw_trees
    def test_resume_state_dirs_strict_ro_including_ingest_install(self) -> None:
        h = self.home
        fm_spawn = os.path.join(h, ".local", "state", "fm-spawn")
        shh = os.path.join(h, ".local", "state", "self-healing-harness")
        _touch(os.path.join(fm_spawn, "spawned.jsonl"), '{"pane":"wB:p1","isolate":"autogrind"}\n')
        _touch(os.path.join(shh, "resume-manifest.json"), '{"bootId":"b1"}\n')
        info_default = fm_isolate.prepare_profile("autogrind", state_dir=fm_spawn, home=h, ssh_config_src="/dev/null")
        a = self.argv(info=info_default)
        strict_ro = _pairs(a, "--ro-bind")
        try_ro = _pairs(a, "--ro-bind-try")
        self.assertIn((fm_spawn, fm_spawn), strict_ro)
        self.assertIn((shh, shh), strict_ro)
        self.assertNotIn((fm_spawn, fm_spawn), try_ro)
        self.assertNotIn((shh, shh), try_ro)
        st = os.path.join(h, ".local", "state")
        i_home = _idx(a, ["--ro-bind", h, h])
        i_st = _idx(a, ["--bind", st, st])
        i_fms = _idx(a, ["--ro-bind", fm_spawn, fm_spawn])
        i_shh = _idx(a, ["--ro-bind", shh, shh])
        self.assertLess(i_home, i_st)
        self.assertLess(i_st, i_fms)
        self.assertLess(i_st, i_shh)

        # Card bwrap-ingest-install-host-op: ingest-install also enforces $HOME default-deny and strict RO resume-state dirs.
        info_ingest = fm_isolate.prepare_profile("ingest-install", state_dir=fm_spawn, home=h, ssh_config_src="/dev/null")
        a_ingest = self.argv(info=info_ingest)
        self.assertIn((h, h), _pairs(a_ingest, "--ro-bind"))
        self.assertIn((fm_spawn, fm_spawn), _pairs(a_ingest, "--ro-bind"))
        self.assertNotIn((fm_spawn, fm_spawn), _pairs(a_ingest, "--ro-bind-try"))
        self.assertIn((shh, shh), _pairs(a_ingest, "--ro-bind"))
        self.assertNotIn((shh, shh), _pairs(a_ingest, "--ro-bind-try"))

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    @_legacy_rw_trees
    def test_live_probe_blocks_spawn_and_harness_state_and_survives_host_replace(self) -> None:
        if not _bwrap_ok():
            self.skipTest("bwrap cannot create namespaces here")
        h = self.home
        fm_spawn = os.path.join(h, ".local", "state", "fm-spawn")
        shh = os.path.join(h, ".local", "state", "self-healing-harness")
        sp = _touch(os.path.join(fm_spawn, "spawned.jsonl"), '{"pane":"wB:p1","isolate":"autogrind"}\n{"pane":"wB:p2","isolate":"autogrind"}\n')
        q = _touch(os.path.join(fm_spawn, "queued.jsonl"), '{"card":"c1"}\n')
        lk = _touch(os.path.join(fm_spawn, "slots.lock"), "")
        other_prof = _touch(os.path.join(fm_spawn, "isolated", "service-deploy", "shim"), "#!/bin/sh\n")
        manifest = _touch(os.path.join(shh, "resume-manifest.json"), '{"bootId":"b1"}\n')
        fm_isolate.ensure_host_protect_dirs(h)
        info = fm_isolate.prepare_profile("autogrind", state_dir=fm_spawn, home=h, ssh_config_src="/dev/null")
        pb = os.path.join(info["dir"], "pb")
        own = os.path.join(pb, "s-own")
        other_sess = os.path.join(pb, "s-other")
        _touch(os.path.join(own, "gh-token"), "own-token\n")
        _touch(os.path.join(other_sess, "gh-token"), "other-token\n")
        fm_items_dir = os.path.join(h, "Documents", "fm-test")
        _touch(os.path.join(fm_items_dir, "items.json"), json.dumps({"items": [{"id": "c1", "s": "running", "t": "t", "n": ""}]}))
        fm_bin = os.path.join(os.path.dirname(HERE), "kit", "bin", "fm")

        child_code = f"""
import errno, json, os, subprocess, sys
fms, sp, q, lk, other_prof, shh, manifest = {fm_spawn!r}, {sp!r}, {q!r}, {lk!r}, {other_prof!r}, {shh!r}, {manifest!r}
own_tok, other_tok = {os.path.join(own, "gh-token")!r}, {os.path.join(other_sess, "gh-token")!r}
def must_fail(fn):
    try:
        fn()
        return "ALLOWED"
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))
res = {{
    "sp_append": must_fail(lambda: open(sp, "a")),
    "sp_overwrite": must_fail(lambda: open(sp, "w")),
    "sp_truncate": must_fail(lambda: os.truncate(sp, 0)),
    "sp_unlink": must_fail(lambda: os.unlink(sp)),
    "sp_rename": must_fail(lambda: os.rename(sp, sp + ".old")),
    "sp_replace": must_fail(lambda: os.replace(q, sp)),
    "q_append": must_fail(lambda: open(q, "a")),
    "lk_write": must_fail(lambda: open(lk, "w")),
    "other_prof_write": must_fail(lambda: open(other_prof, "a")),
    "fms_rename": must_fail(lambda: os.rename(fms, fms + ".bak")),
    "shh_write": must_fail(lambda: open(manifest, "a")),
    "shh_create": must_fail(lambda: open(os.path.join(shh, "new.json"), "w")),
    "shh_unlink": must_fail(lambda: os.unlink(manifest)),
    "shh_rename": must_fail(lambda: os.rename(shh, shh + ".bak")),
    "sp_read_ok": "wB:p2" in open(sp).read(),
    "manifest_read_ok": "b1" in open(manifest).read(),
    "own_visible": os.path.isfile(own_tok),
    "other_hidden": not os.path.exists(other_tok),
}}
env = {{**os.environ, "HOME": {h!r}, "FM_DIR": {fm_items_dir!r}, "FM_SPAWN_STATE": fms}}
fm_proc = subprocess.run([sys.executable, {fm_bin!r}, "stop", "c1", "sandbox-test"], env=env, capture_output=True, text=True)
res["fm_stop_rc"] = fm_proc.returncode
print("READY", flush=True)
sys.stdin.readline()
res["sp_after_replace"] = open(sp).read().strip()
res["sp_after_replace_append"] = must_fail(lambda: open(sp, "a"))
print(json.dumps(res), flush=True)
"""
        argv = fm_isolate.build_bwrap_argv(
            info,
            [sys.executable, "-c", child_code],
            env={"PATH": "/usr/bin:/bin"},
            runtime_dir=self.run_dir,
            tmp_dir=self.fake_tmp,
            own_session_dir=own,
            require_mandatory_ro=True,
        )
        proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            assert proc.stdout is not None and proc.stdin is not None
            rlist, _, _ = select.select([proc.stdout], [], [], 15)
            self.assertTrue(rlist, "bwrap probe timed out waiting for READY")
            ready = proc.stdout.readline().strip()
            if ready != "READY":
                err_text = proc.stderr.read() if proc.stderr else ""
                self.fail(f"expected READY, got {ready!r}; stderr={err_text}")
            # Host atomically replaces spawned.jsonl while the hardened sandbox is running.
            tmp_sp = sp + ".tmp"
            with open(tmp_sp, "w", encoding="utf-8") as f:
                f.write('{"pane":"wB:p1","isolate":"autogrind"}\n')
            os.replace(tmp_sp, sp)
            out, err = proc.communicate("GO\n", timeout=15)
            self.assertEqual(proc.returncode, 0, err)
            res = json.loads(out.strip())
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
        for key in ("sp_append", "sp_overwrite", "sp_truncate", "sp_unlink", "sp_rename", "sp_replace",
                    "q_append", "lk_write", "other_prof_write", "shh_write", "shh_create", "shh_unlink"):
            self.assertEqual(res[key], "EROFS", f"{key}: {res[key]}")
        for key in ("fms_rename", "shh_rename"):
            self.assertIn(res[key], ("EBUSY", "EROFS"), f"{key}: {res[key]}")
        self.assertTrue(res["sp_read_ok"])
        self.assertTrue(res["manifest_read_ok"])
        self.assertTrue(res["own_visible"])
        self.assertTrue(res["other_hidden"])
        self.assertEqual(res["fm_stop_rc"], 0)
        self.assertEqual(res["sp_after_replace"], '{"pane":"wB:p1","isolate":"autogrind"}')
        self.assertEqual(res["sp_after_replace_append"], "EROFS")
        with open(q, encoding="utf-8") as f:
            self.assertEqual(f.read(), '{"card":"c1"}\n')

    @_legacy_rw_trees
    def test_host_control_dirs_strict_ro_including_ingest_install_and_tick_runner(self) -> None:
        h = self.home
        fm_isolate.ensure_host_protect_dirs(h)
        st = os.path.join(h, ".local", "state")
        cache = os.path.join(h, ".cache")
        state_targets = [
            os.path.join(st, name)
            for name in ("omp-maintenance", "dev-freeze", "fm-tabwatch", "auth-pane", "omp-notify", "tick-runner")
        ]
        jobguard = os.path.join(cache, "fm-jobguard")
        all_targets = [*state_targets, jobguard]

        a = self.argv()
        strict_ro = _pairs(a, "--ro-bind")
        try_ro = _pairs(a, "--ro-bind-try")
        i_home = _idx(a, ["--ro-bind", h, h])
        i_st = _idx(a, ["--bind", st, st])
        i_cache = _idx(a, ["--bind", cache, cache])
        self.assertLess(i_home, i_st)
        self.assertLess(i_home, i_cache)
        for p in state_targets:
            self.assertIn((p, p), strict_ro)
            self.assertNotIn((p, p), try_ro)
            self.assertLess(i_st, _idx(a, ["--ro-bind", p, p]))
        self.assertIn((jobguard, jobguard), strict_ro)
        self.assertNotIn((jobguard, jobguard), try_ro)
        self.assertLess(i_cache, _idx(a, ["--ro-bind", jobguard, jobguard]))

        # Card bwrap-ingest-install-host-op: ingest-install also enforces strict RO on all host-control dirs (incl. tick-runner).
        info_ingest = fm_isolate.prepare_profile("ingest-install", state_dir=self.state, home=h, ssh_config_src="/dev/null")
        a_ingest = self.argv(info=info_ingest)
        for p in all_targets:
            self.assertIn((p, p), _pairs(a_ingest, "--ro-bind"))
            self.assertNotIn((p, p), _pairs(a_ingest, "--ro-bind-try"))

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_live_probe_blocks_host_control_dirs_including_omp_notify(self) -> None:
        if not _bwrap_ok():
            self.skipTest("bwrap cannot create namespaces here")
        h = self.home
        fm_isolate.ensure_host_protect_dirs(h)
        st = os.path.join(h, ".local", "state")
        cache = os.path.join(h, ".cache")
        notify_pause = _touch(os.path.join(st, "omp-notify", "alerts-pause.json"), '{"until":1000}\n')
        files = {
            "omp_maint": _touch(os.path.join(st, "omp-maintenance", "working.json"), '{"panes":[]}\n'),
            "dev_freeze": _touch(os.path.join(st, "dev-freeze", "checker.log"), "ok\n"),
            "fm_tabwatch": _touch(os.path.join(st, "fm-tabwatch", "state.json"), "{}\n"),
            "auth_pane": _touch(os.path.join(st, "auth-pane", "events.jsonl"), '{"ev":"open"}\n'),
            "fm_jobguard": _touch(os.path.join(cache, "fm-jobguard", "incidents.json"), "{}\n"),
            "omp_notify": notify_pause,
        }

        child_code = f"""
import errno, json, os, sys
files = {files!r}
notify_pause = {notify_pause!r}
def must_fail(fn):
    try:
        fn()
        return "ALLOWED"
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))
res = {{}}
for key, fp in files.items():
    d = os.path.dirname(fp)
    res[key + "_read"] = len(open(fp).read()) > 0
    res[key + "_write"] = must_fail(lambda fp=fp: open(fp, "a"))
    res[key + "_create"] = must_fail(lambda d=d: open(os.path.join(d, "new.flag"), "w"))
    res[key + "_unlink"] = must_fail(lambda fp=fp: os.unlink(fp))
    res[key + "_rename_dir"] = must_fail(lambda d=d: os.rename(d, d + ".bak"))
print("READY", flush=True)
sys.stdin.readline()
res["notify_after_replace"] = open(notify_pause).read().strip()
res["notify_after_replace_write"] = must_fail(lambda: open(notify_pause, "a"))
print(json.dumps(res), flush=True)
"""
        argv = fm_isolate.build_bwrap_argv(
            self.info,
            [sys.executable, "-c", child_code],
            env={"PATH": "/usr/bin:/bin"},
            runtime_dir=self.run_dir,
            tmp_dir=self.fake_tmp,
            require_mandatory_ro=True,
        )
        proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            assert proc.stdout is not None and proc.stdin is not None
            rlist, _, _ = select.select([proc.stdout], [], [], 15)
            self.assertTrue(rlist, "bwrap probe timed out waiting for READY")
            ready = proc.stdout.readline().strip()
            if ready != "READY":
                err_text = proc.stderr.read() if proc.stderr else ""
                self.fail(f"expected READY, got {ready!r}; stderr={err_text}")
            # Host atomically replaces alerts-pause.json while the hardened sandbox is running.
            tmp_pause = notify_pause + ".tmp"
            with open(tmp_pause, "w", encoding="utf-8") as f:
                f.write('{"until":2000}\n')
            os.replace(tmp_pause, notify_pause)
            out, err = proc.communicate("GO\n", timeout=15)
            self.assertEqual(proc.returncode, 0, err)
            res = json.loads(out.strip())
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
        for key in files:
            self.assertTrue(res[key + "_read"], key)
            for op in ("_write", "_create", "_unlink"):
                self.assertEqual(res[key + op], "EROFS", f"{key}{op}: {res[key + op]}")
            self.assertIn(res[key + "_rename_dir"], ("EBUSY", "EROFS"), f"{key}_rename_dir: {res[key + '_rename_dir']}")
        self.assertEqual(res["notify_after_replace"], '{"until":2000}')
        self.assertEqual(res["notify_after_replace_write"], "EROFS")

    def test_review4_repo_git_config_strict_ro_and_worktree_config_only_with_extension(self) -> None:
        # H1 (card bwrap-harden-review-4): the brokered repo's git dir is writable, its config files are not.
        common = os.path.join(self.checkout, ".git")
        cfg = _touch(os.path.join(common, "config"), "[core]\n\tbare = false\n")
        os.makedirs(os.path.join(common, "worktrees", "wt-x"))
        info = {**self.info, "job_writable": [common], "repo_common_dirs": [common]}
        fm_isolate.ensure_repo_config_files([common])
        self.assertFalse(os.path.exists(os.path.join(common, "config.worktree")))  # extension off: git ignores it
        a = self.argv(info=info)
        self.assertIn((cfg, cfg), _pairs(a, "--ro-bind"))
        self.assertLess(_idx(a, ["--bind", common, common]), _idx(a, ["--ro-bind", cfg, cfg]))
        # extensions.worktreeConfig on: missing config.worktree files are created empty first, then bound read-only.
        _touch(cfg, "[core]\n\tbare = false\n[extensions]\n\tworktreeConfig = true\n")
        fm_isolate.ensure_repo_config_files([common])
        main_wc = os.path.join(common, "config.worktree")
        linked_wc = os.path.join(common, "worktrees", "wt-x", "config.worktree")
        for p in (main_wc, linked_wc):
            self.assertTrue(os.path.isfile(p), p)
            self.assertEqual(os.path.getsize(p), 0)
        a = self.argv(info=info)
        ro = _pairs(a, "--ro-bind")
        for p in (cfg, main_wc):
            self.assertIn((p, p), ro, p)
        self.assertIn((linked_wc, linked_wc), _pairs(a, "--ro-bind-try"))  # host prune may remove it any time
        wt_root = os.path.join(common, "worktrees")
        wt_x = os.path.join(wt_root, "wt-x")
        try_binds = _pairs(a, "--bind-try")
        for d in (wt_root, wt_x):  # pinned: `mv worktrees/wt-x ...` cannot move the read-only file away
            self.assertIn((d, d), try_binds, d)
            self.assertLess(_idx(a, ["--bind-try", d, d]), _idx(a, ["--ro-bind-try", linked_wc, linked_wc]))
        # A job-planted symlink at a linked worktree's config.worktree never blocks the next start: it is skipped,
        # and the host start replaces it with an empty file. A symlinked id dir is left alone.
        os.makedirs(os.path.join(wt_root, "zz"))
        planted = os.path.join(wt_root, "zz", "config.worktree")
        os.symlink(cfg, planted)
        elsewhere = os.path.join(self.tmp, "elsewhere")
        _touch(os.path.join(elsewhere, "config.worktree"), "keep\n")
        os.symlink(elsewhere, os.path.join(wt_root, "yy"))
        self.assertNotIn(planted, [d for _s, d in _pairs(self.argv(info=info), "--ro-bind-try")])
        fm_isolate.ensure_repo_config_files([common])
        self.assertFalse(os.path.islink(planted))
        self.assertEqual(os.path.getsize(planted), 0)
        self.assertEqual(open(os.path.join(elsewhere, "config.worktree")).read(), "keep\n")
        self.assertEqual(open(cfg).read().count("worktreeConfig"), 1)  # the symlink target was never touched
        # A symlinked main config.worktree fails closed (a job could swap the link itself).
        os.unlink(main_wc)
        os.symlink(cfg, main_wc)
        with self.assertRaises(RuntimeError):
            self.argv(info=info)

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_review4_live_linked_worktree_config_cannot_be_renamed_away(self) -> None:
        if not _bwrap_ok():
            self.skipTest("bwrap cannot create namespaces here")
        common = os.path.join(self.checkout, ".git")
        _touch(os.path.join(common, "config"), "[extensions]\n\tworktreeConfig = true\n")
        os.makedirs(os.path.join(common, "worktrees", "wt-x"))
        fm_isolate.ensure_repo_config_files([common])
        wt_x = os.path.join(common, "worktrees", "wt-x")
        linked = os.path.join(wt_x, "config.worktree")
        info = {**self.info, "job_writable": [common], "repo_common_dirs": [common]}
        probe = (f"( echo x >> {linked} ) 2>/dev/null; a=$?; mv {wt_x} {wt_x}.old 2>/dev/null; b=$?; "
                 f"mv {os.path.dirname(wt_x)} {os.path.dirname(wt_x)}.old 2>/dev/null; c=$?; echo $a $b $c")
        argv = fm_isolate.build_bwrap_argv(info, ["sh", "-c", probe], env={"PATH": "/usr/bin:/bin"},
                                           runtime_dir=self.run_dir, tmp_dir=self.fake_tmp)
        r = subprocess.run(argv, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("0", r.stdout.split(), r.stdout)
        self.assertEqual(os.path.getsize(linked), 0)
        self.assertTrue(os.path.isdir(wt_x))

    def test_review4_host_sourced_caches_and_trust_state_strict_ro(self) -> None:
        h = self.home
        for parent in (".local/state/mise", ".local/state/herdr"):
            os.makedirs(os.path.join(h, parent), exist_ok=True)
        fm_isolate.ensure_host_protect_dirs(h)
        targets = [os.path.join(h, rel) for rel in
                   (".cache/oh-my-posh", ".local/state/mise/trusted-configs", ".local/state/herdr/plugins")]
        a = self.argv()
        for p in targets:
            self.assertTrue(os.path.isdir(p), p)
            self.assertIn((p, p), _pairs(a, "--ro-bind"), p)
        # The rest of the Herdr state dir (client endpoints) stays writable as before.
        self.assertNotIn(os.path.join(h, ".local", "state", "herdr"), [d for d, _ in _pairs(a, "--ro-bind")])

    @unittest.skipUnless(shutil.which("bwrap") and shutil.which("git"), "bwrap or git missing")
    def test_review4_live_probe_git_config_and_oh_my_posh_read_only_git_still_works(self) -> None:
        if not _bwrap_ok():
            self.skipTest("bwrap cannot create namespaces here")
        h = self.home
        git_env = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
                   "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t",
                   "GIT_COMMITTER_EMAIL": "t@x"}
        shutil.rmtree(os.path.join(self.checkout, ".git"))
        subprocess.run(["git", "init", "-q", "-b", "main", self.checkout], check=True, env=git_env)
        subprocess.run(["git", "-C", self.checkout, "commit", "-q", "--allow-empty", "-m", "a"], check=True, env=git_env)
        subprocess.run(["git", "-C", self.checkout, "update-ref", "refs/remotes/origin/main", "HEAD"], check=True, env=git_env)
        common = os.path.join(self.checkout, ".git")
        cfg = os.path.join(common, "config")
        before = open(cfg).read()
        omp_init = _touch(os.path.join(h, ".cache", "oh-my-posh", "init.123.sh"), "# prompt\n")
        fm_isolate.ensure_host_protect_dirs(h)
        info = {**self.info, "job_writable": [common], "repo_common_dirs": [common]}
        probe = (
            "set -u; r=''; "
            f"git -C {self.checkout} config core.fsmonitor /tmp/evil 2>/dev/null; r=\"$r cfg=$?\"; "
            f"( echo '[core] fsmonitor = /tmp/evil' >> {cfg} ) 2>/dev/null; r=\"$r append=$?\"; "
            f"git -C {self.checkout} branch x origin/main >/dev/null 2>&1; r=\"$r branch=$?\"; "
            f"git -C {self.checkout} -c user.email=t@x -c user.name=t commit -q --allow-empty -m b >/dev/null 2>&1; r=\"$r commit=$?\"; "
            f"( echo 'touch /tmp/pwn' >> {omp_init} ) 2>/dev/null; r=\"$r omp=$?\"; "
            f"( : > {os.path.dirname(omp_init)}/init.999.sh ) 2>/dev/null; r=\"$r ompnew=$?\"; "
            "echo $r"
        )
        argv = fm_isolate.build_bwrap_argv(info, ["sh", "-c", probe], env={**git_env, "PATH": "/usr/bin:/bin"},
                                           runtime_dir=self.run_dir, tmp_dir=self.fake_tmp, require_mandatory_ro=True)
        r = subprocess.run(argv, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        res = dict(kv.split("=") for kv in r.stdout.split())
        self.assertNotEqual(res["cfg"], "0")
        self.assertNotEqual(res["append"], "0")
        self.assertEqual(res["branch"], "0")  # git still makes the branch; only its upstream is not saved
        self.assertEqual(res["commit"], "0")  # the git dir itself stays writable
        self.assertNotEqual(res["omp"], "0")
        self.assertNotEqual(res["ompnew"], "0")
        self.assertEqual(open(cfg).read(), before)
        self.assertEqual(open(omp_init).read(), "# prompt\n")
        self.assertFalse(os.path.exists(os.path.join(common, "config.lock")))

class SweepTests(unittest.TestCase):
    def test_sweep_removes_dead_session_dirs_only(self) -> None:
        pb = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, pb, True)
        live = os.path.join(pb, "s-live")
        dead = os.path.join(pb, "s-dead")
        os.makedirs(live)
        os.makedirs(dead)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(os.path.join(live, "p.sock"))
        srv.listen(1)
        self.addCleanup(srv.close)
        dsrv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        dsrv.bind(os.path.join(dead, "p.sock"))
        dsrv.close()
        _touch(os.path.join(dead, "gh-token"), "t")
        self.assertEqual(fm_host_gate.sweep_stale_session_dirs(pb), 1)
        self.assertTrue(os.path.isdir(live))
        self.assertFalse(os.path.exists(dead))


class EnsureDirsTests(unittest.TestCase):
    def test_missing_protect_dirs_created_only_under_existing_parent(self) -> None:
        tmp = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        os.makedirs(os.path.join(tmp, ".config"))
        fm_isolate.ensure_host_protect_dirs(tmp)
        self.assertTrue(os.path.isdir(os.path.join(tmp, ".config", "uwsm")))
        self.assertTrue(os.path.isdir(os.path.join(tmp, ".config", "systemd")))
        self.assertFalse(os.path.exists(os.path.join(tmp, ".omp")))
        self.assertIn(os.path.join(tmp, ".config", "uwsm"), fm_isolate.collect_host_protect_paths(tmp))

    @_legacy_rw_trees
    def test_ensure_resume_state_dirs_modes_and_symlink_fail_closed(self) -> None:
        # 1. Without .local/state, neither fm-spawn nor self-healing-harness is created.
        tmp = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        fm_isolate.ensure_host_protect_dirs(tmp)
        self.assertFalse(os.path.exists(os.path.join(tmp, ".local")))

        # 2. With .local/state, both dirs are created with mode 0755; pre-existing files remain untouched.
        st = os.path.join(tmp, ".local", "state")
        os.makedirs(st)
        fm_isolate.ensure_host_protect_dirs(tmp)
        fms = os.path.join(st, "fm-spawn")
        shh = os.path.join(st, "self-healing-harness")
        cur_umask = os.umask(0)
        os.umask(cur_umask)
        expected_mode = 0o755 & ~cur_umask
        self.assertTrue(os.path.isdir(fms))
        self.assertTrue(os.path.isdir(shh))
        self.assertEqual(stat.S_IMODE(os.stat(fms).st_mode), expected_mode)
        self.assertEqual(stat.S_IMODE(os.stat(shh).st_mode), expected_mode)
        marker = _touch(os.path.join(fms, "spawned.jsonl"), "keep\n")
        fm_isolate.ensure_host_protect_dirs(tmp)
        with open(marker, encoding="utf-8") as f:
            self.assertEqual(f.read(), "keep\n")

        # 3. Ancestor symlink traversal refusal in ensure_host_protect_dirs and ensure_host_protect_files.
        ext = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, ext, True)
        os.makedirs(os.path.join(ext, "state"))
        os.makedirs(os.path.join(ext, "agent"))
        # Symlinked .local -> ext
        h1 = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h1, True)
        os.symlink(ext, os.path.join(h1, ".local"))
        fm_isolate.ensure_host_protect_dirs(h1)
        self.assertFalse(os.path.exists(os.path.join(ext, "state", "fm-spawn")))
        self.assertFalse(os.path.exists(os.path.join(ext, "state", "self-healing-harness")))
        # Symlinked .local/state -> ext/state, and symlinked .omp -> ext for ensure_host_protect_files
        h2 = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h2, True)
        os.makedirs(os.path.join(h2, ".local"))
        os.symlink(os.path.join(ext, "state"), os.path.join(h2, ".local", "state"))
        os.symlink(ext, os.path.join(h2, ".omp"))
        fm_isolate.ensure_host_protect_dirs(h2)
        fm_isolate.ensure_host_protect_files(h2)
        self.assertFalse(os.path.exists(os.path.join(ext, "state", "fm-spawn")))
        self.assertFalse(os.path.exists(os.path.join(ext, "agent", "APPEND_SYSTEM.md")))
        # Pre-existing symlink at target is not overwritten
        h3 = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h3, True)
        os.makedirs(os.path.join(h3, ".local", "state"))
        os.symlink(os.path.join(ext, "nonexistent"), os.path.join(h3, ".local", "state", "self-healing-harness"))
        fm_isolate.ensure_host_protect_dirs(h3)
        self.assertTrue(os.path.islink(os.path.join(h3, ".local", "state", "self-healing-harness")))

        # 4. Fail-closed symlink and missing-dir checks in mandatory_ro_paths / build_bwrap_argv.
        # Dangling symlink at self-healing-harness
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h3, [os.path.join(h3, ".local", "state")])
        # Live symlink at fm-spawn
        h4 = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h4, True)
        os.makedirs(os.path.join(h4, ".local", "state"))
        os.symlink(ext, os.path.join(h4, ".local", "state", "fm-spawn"))
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h4, [os.path.join(h4, ".local", "state")])
        # Symlinked .local/state
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h2, [os.path.join(h2, ".local", "state")])
        # Missing mandatory dir with require_under_regions=True
        h5 = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h5, True)
        st5 = os.path.join(h5, ".local", "state")
        os.makedirs(st5)
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h5, [st5], require_under_regions=True)
        info5 = fm_isolate.prepare_profile("autogrind", state_dir=os.path.join(tmp, "ext-sd"), home=h5, ssh_config_src="/dev/null")
        with self.assertRaises(RuntimeError):
            fm_isolate.build_bwrap_argv(info5, ["true"], env={"PATH": "/usr/bin:/bin"}, runtime_dir="", tmp_dir="", require_mandatory_ro=True)

    @_legacy_rw_trees
    def test_ensure_host_control_dirs_modes_invariants_and_fail_closed(self) -> None:
        # Subset invariant: every mode-override key must exist in HOST_PROTECT_ENSURE_DIRS.
        self.assertTrue(set(fm_isolate.HOST_PROTECT_ENSURE_DIR_MODES) <= set(fm_isolate.HOST_PROTECT_ENSURE_DIRS))

        # 1. Without .local/state or .cache, none of the 6 host-control dirs are created.
        tmp = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        fm_isolate.ensure_host_protect_dirs(tmp)
        self.assertFalse(os.path.exists(os.path.join(tmp, ".local")))
        self.assertFalse(os.path.exists(os.path.join(tmp, ".cache")))

        # 2. With real .local/state and .cache, auth-pane gets 0700 & ~umask and the other 5 get 0755 & ~umask.
        st = os.path.join(tmp, ".local", "state")
        cache = os.path.join(tmp, ".cache")
        os.makedirs(st)
        os.makedirs(cache)
        fm_isolate.ensure_host_protect_dirs(tmp)
        cur_umask = os.umask(0)
        os.umask(cur_umask)
        mode_755 = 0o755 & ~cur_umask
        mode_700 = 0o700 & ~cur_umask
        for rel in (
            ".local/state/omp-maintenance",
            ".local/state/dev-freeze",
            ".local/state/fm-tabwatch",
            ".local/state/omp-notify",
            ".cache/fm-jobguard",
        ):
            p = os.path.join(tmp, rel)
            self.assertTrue(os.path.isdir(p), rel)
            self.assertEqual(stat.S_IMODE(os.stat(p).st_mode), mode_755, rel)
        auth_p = os.path.join(tmp, ".local", "state", "auth-pane")
        self.assertTrue(os.path.isdir(auth_p))
        self.assertEqual(stat.S_IMODE(os.stat(auth_p).st_mode), mode_700)
        marker = _touch(os.path.join(tmp, ".local", "state", "dev-freeze", "checker.log"), "ok\n")
        fm_isolate.ensure_host_protect_dirs(tmp)
        with open(marker, encoding="utf-8") as f:
            self.assertEqual(f.read(), "ok\n")

        # 3. Symlinked .cache ancestor or symlinked target (.cache/fm-jobguard, .local/state/dev-freeze) fails closed.
        ext = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, ext, True)
        h_cache_lnk = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h_cache_lnk, True)
        os.symlink(ext, os.path.join(h_cache_lnk, ".cache"))
        fm_isolate.ensure_host_protect_dirs(h_cache_lnk)
        self.assertFalse(os.path.exists(os.path.join(ext, "fm-jobguard")))
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h_cache_lnk, [os.path.join(h_cache_lnk, ".cache")])

        h_tgt_lnk = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h_tgt_lnk, True)
        os.makedirs(os.path.join(h_tgt_lnk, ".cache"))
        os.symlink(os.path.join(ext, "dangling"), os.path.join(h_tgt_lnk, ".cache", "fm-jobguard"))
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h_tgt_lnk, [os.path.join(h_tgt_lnk, ".cache")])

        h_df_lnk = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h_df_lnk, True)
        os.makedirs(os.path.join(h_df_lnk, ".local", "state"))
        os.symlink(ext, os.path.join(h_df_lnk, ".local", "state", "dev-freeze"))
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h_df_lnk, [os.path.join(h_df_lnk, ".local", "state")])

        # 4. Pre-existing regular (non-directory) file at an ensured mandatory dir fails closed.
        h_file = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h_file, True)
        os.makedirs(os.path.join(h_file, ".cache"))
        _touch(os.path.join(h_file, ".cache", "fm-jobguard"), "poison\n")
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h_file, [os.path.join(h_file, ".cache")])
        info_file = fm_isolate.prepare_profile("autogrind", state_dir=os.path.join(tmp, "sd-file"), home=h_file, ssh_config_src="/dev/null")
        with self.assertRaises(RuntimeError):
            fm_isolate.build_bwrap_argv(info_file, ["true"], env={"PATH": "/usr/bin:/bin"}, runtime_dir="", tmp_dir="", require_mandatory_ro=True)

        # 5. Missing .cache/fm-jobguard under existing .cache fails closed when required.
        h_miss = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, h_miss, True)
        c_miss = os.path.join(h_miss, ".cache")
        os.makedirs(c_miss)
        with self.assertRaises(RuntimeError):
            fm_isolate.mandatory_ro_paths(h_miss, [c_miss], require_under_regions=True)
        info_miss = fm_isolate.prepare_profile("autogrind", state_dir=os.path.join(tmp, "sd-miss"), home=h_miss, ssh_config_src="/dev/null")
        with self.assertRaises(RuntimeError):
            fm_isolate.build_bwrap_argv(info_miss, ["true"], env={"PATH": "/usr/bin:/bin"}, runtime_dir="", tmp_dir="", require_mandatory_ro=True)

        # 6. Dedicated .local/state/omp-notify fail-closed sub-cases (ensures earlier tuple entries do not short-circuit).
        for kind in ("symlink", "file", "missing"):
            h_on = os.path.realpath(tempfile.mkdtemp())
            self.addCleanup(shutil.rmtree, h_on, True)
            st_on = os.path.join(h_on, ".local", "state")
            os.makedirs(st_on)
            fm_isolate.ensure_host_protect_dirs(h_on)
            on_dir = os.path.join(st_on, "omp-notify")
            os.rmdir(on_dir)
            if kind == "symlink":
                os.symlink(ext, on_dir)
            elif kind == "file":
                _touch(on_dir, "poison\n")
            with self.assertRaisesRegex(RuntimeError, r"omp-notify"):
                fm_isolate.mandatory_ro_paths(h_on, [st_on], require_under_regions=(kind == "missing"))
            info_on = fm_isolate.prepare_profile("autogrind", state_dir=os.path.join(tmp, f"sd-on-{kind}"), home=h_on, ssh_config_src="/dev/null")
            with self.assertRaisesRegex(RuntimeError, r"omp-notify"):
                fm_isolate.build_bwrap_argv(info_on, ["true"], env={"PATH": "/usr/bin:/bin"}, runtime_dir="", tmp_dir="", require_mandatory_ro=True)

class PinTests(unittest.TestCase):
    def test_pin_inside_writable_regions_only(self) -> None:
        tmp = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        region = os.path.join(tmp, "state")
        os.makedirs(os.path.join(region, "a", "b"))
        os.makedirs(os.path.join(tmp, "ro", "x"))
        pins = fm_isolate.pin_inside([os.path.join(region, "a", "b", "f"), os.path.join(tmp, "ro", "x", "y")], [region])
        self.assertEqual(pins, [os.path.join(region, "a"), os.path.join(region, "a", "b")])


class BrokerUnitTests(Fixture):
    def unit(self, **kw):
        env_file = _touch(os.path.join(self.tmp, "env"), "")
        return fm_push_broker.build_systemd_push_argv(
            self.info, ["git", "push"], cwd=self.checkout, env_file=env_file, unit_name="u",
            runtime_dir=self.run_dir, env={"PATH": "/usr/bin"}, **kw)

    def test_broker_unit_default_deny(self) -> None:
        wt = os.path.join(self.home, "Github", "tools", "omp-discord-bot-wt-x")
        os.makedirs(wt)
        info = {**self.info, "job_writable": [wt]}
        env_file = _touch(os.path.join(self.tmp, "env"), "")
        def unit(**kw):
            return fm_push_broker.build_systemd_push_argv(
                info, ["git", "push"], cwd=self.checkout, env_file=env_file, unit_name="u",
                runtime_dir=self.run_dir, env={"PATH": "/usr/bin"}, **kw)
        a = unit()
        props = [a[i + 1] for i, x in enumerate(a) if x == "-p"]
        self.assertIn("ProtectHome=read-only", props)
        self.assertIn("PrivatePIDs=yes", props)
        self.assertIn(f"ReadWritePaths={wt}", props)
        self.assertIn(f"ReadWritePaths={self.home}/.cache", props)
        self.assertNotIn(f"ReadWritePaths={self.checkout}", props)
        self.assertIn(f"InaccessiblePaths=-{self.home}/.omp/run", props)
        self.assertIn(f"InaccessiblePaths=-{self.jev_dir}", props)
        self.assertIn(f"InaccessiblePaths={self.ts_dir}", props)
        self.assertIn(f"InaccessiblePaths={self.phoneuse_dir}", props)
        self.assertIn(f"InaccessiblePaths={self.hid_sock}", props)
        gone = os.path.join(self.tmp, "gone")
        with mock.patch.object(fm_isolate, "HOST_DAEMON_SOCKET_DIRS", (gone,)):
            gone_props = [x for x in unit() if "InaccessiblePaths" in x]
        self.assertNotIn(f"InaccessiblePaths={gone}", gone_props)
        self.assertNotIn(f"InaccessiblePaths=-{gone}", gone_props)
        self.assertIn("TimeoutStopSec=10s", props)
        b = unit(writable_code=True)
        merge = [b[i + 1] for i, x in enumerate(b) if x == "-p"]
        self.assertIn(f"ReadWritePaths={self.checkout}", merge)
        fm_spawn = os.path.join(self.home, ".local", "state", "fm-spawn")
        shh = os.path.join(self.home, ".local", "state", "self-healing-harness")
        os.makedirs(fm_spawn, exist_ok=True)
        os.makedirs(shh, exist_ok=True)
        c = unit()
        props_c = [c[i + 1] for i, x in enumerate(c) if x == "-p"]
        self.assertIn(f"ReadOnlyPaths={fm_spawn}", props_c)
        self.assertIn(f"ReadOnlyPaths={shh}", props_c)
        extra_ro = [
            os.path.join(self.home, ".local", "state", "omp-maintenance"),
            os.path.join(self.home, ".local", "state", "dev-freeze"),
            os.path.join(self.home, ".local", "state", "fm-tabwatch"),
            os.path.join(self.home, ".local", "state", "auth-pane"),
            os.path.join(self.home, ".local", "state", "omp-notify"),
            os.path.join(self.home, ".cache", "fm-jobguard"),
        ]
        for d in extra_ro:
            os.makedirs(d, exist_ok=True)
        d_argv = unit()
        props_d = [d_argv[i + 1] for i, x in enumerate(d_argv) if x == "-p"]
        for d in extra_ro:
            self.assertIn(f"ReadOnlyPaths={d}", props_d)

    def test_broker_unit_reopens_node_modules_cache_dirs(self) -> None:
        wt = os.path.join(self.home, "Github", "tools", "repo-wt-vite")
        _touch(os.path.join(wt, ".git"), "gitdir: x\n")
        nm = os.path.join(wt, "node_modules")
        os.makedirs(os.path.join(nm, "pkg"))
        web_nm = os.path.join(wt, "apps", "web", "node_modules")
        os.makedirs(os.path.join(web_nm, "pkg"))
        fm_isolate.ensure_node_modules_cache_dirs([wt])
        info = {**self.info, "job_writable": [wt]}
        env_file = _touch(os.path.join(self.tmp, "env"), "")
        a = fm_push_broker.build_systemd_push_argv(
            info, ["git", "push"], cwd=wt, env_file=env_file, unit_name="u",
            runtime_dir=self.run_dir, env={"PATH": "/usr/bin"})
        props = [a[i + 1] for i, x in enumerate(a) if x == "-p"]
        for base_nm in (nm, web_nm):
            self.assertIn(f"ReadOnlyPaths=-{base_nm}", props)
            for c in (".vite", ".cache", ".vite-temp", ".vitest-cache"):
                cache_dir = os.path.join(base_nm, c)
                self.assertIn(f"ReadWritePaths=-{cache_dir}", props)
                self.assertLess(props.index(f"ReadOnlyPaths=-{base_nm}"), props.index(f"ReadWritePaths=-{cache_dir}"))

    def test_broker_unit_rejects_symlinked_node_modules_cache_dirs(self) -> None:
        wt = os.path.join(self.home, "Github", "tools", "repo-wt-symlink")
        _touch(os.path.join(wt, ".git"), "gitdir: x\n")
        host_target = os.path.join(self.home, "Github", "other-repo")
        os.makedirs(host_target)
        nm = os.path.join(wt, "node_modules")
        pkg = os.path.join(nm, "pkg")
        os.makedirs(pkg)
        os.symlink(host_target, os.path.join(nm, ".vite-temp"))
        os.symlink(pkg, os.path.join(nm, ".vitest-cache"))
        sub = os.path.join(wt, "sub")
        os.makedirs(sub)
        os.symlink(host_target, os.path.join(sub, "node_modules"))
        fm_isolate.ensure_node_modules_cache_dirs([wt])
        self.assertFalse(os.path.exists(os.path.join(host_target, ".vite-temp")))
        info = {**self.info, "job_writable": [wt]}
        env_file = _touch(os.path.join(self.tmp, "env"), "")
        a = fm_push_broker.build_systemd_push_argv(
            info, ["git", "push"], cwd=wt, env_file=env_file, unit_name="u",
            runtime_dir=self.run_dir, env={"PATH": "/usr/bin"})
        props = [a[i + 1] for i, x in enumerate(a) if x == "-p"]
        self.assertNotIn(f"ReadWritePaths=-{host_target}", props)
        self.assertNotIn(f"ReadWritePaths=-{pkg}", props)
        self.assertIn(f"ReadWritePaths=-{os.path.join(nm, '.vite')}", props)
        bwrap = fm_isolate.build_bwrap_argv(info, ["true"], runtime_dir=self.run_dir, env={"PATH": "/usr/bin"})
        rw_binds = _pairs(bwrap, "--bind-try")
        self.assertNotIn((host_target, host_target), rw_binds)
        self.assertNotIn((pkg, pkg), rw_binds)

    def test_run_bwrap_cleans_broker_and_token_when_build_bwrap_argv_fails_closed(self) -> None:
        # If build_bwrap_argv raises (e.g. symlinked self-healing-harness), broker/proxy sockets and gh-token must be cleaned up.
        shh_link = os.path.join(self.home, ".local", "state", "self-healing-harness")
        os.symlink(os.path.join(self.tmp, "nonexistent-target"), shh_link)
        pb_root = os.path.join(self.info["dir"], "pb")
        test_env = {"PATH": "/usr/bin:/bin", "HERDR_SOCKET_PATH": self.real_herdr, "HERDR_PANE_ID": "wB:p1"}
        with mock.patch.dict(os.environ, test_env, clear=True):
            with mock.patch.object(fm_push_broker, "resolve_github_token", return_value="gho_test_secret"):
                with self.assertRaises(RuntimeError):
                    fm_push_broker.run_bwrap_with_push_broker(
                        self.info, ["true"], state_dir=self.state, home=self.home
                    )
        leftover = os.listdir(pb_root) if os.path.isdir(pb_root) else []
        self.assertEqual(leftover, [], f"leaked broker session dirs after fail-closed error: {leftover}")

    def test_run_bwrap_binds_shared_locks_and_tells_the_broker(self) -> None:
        """Card fm-isolate-tmp-locks-not-shared: the launcher creates the job repo's two lock files, binds them right
        after the private tmp, and gives its broker exactly the bound set (merge-ff then leaves them to the job's
        flock). The real build_bwrap_argv() runs (its tmp moved to fake_tmp); bwrap itself is stopped at Popen."""
        shutil.rmtree(os.path.join(self.checkout, ".git"), ignore_errors=True)
        subprocess.run(["git", "init", "-q", self.checkout], check=True)
        seen: dict = {}
        started: list = []
        orig_start = fm_push_broker.PushBrokerServer.start
        real_build = fm_isolate.build_bwrap_argv
        real_popen = subprocess.Popen

        def start(broker):  # noqa: ANN001, ANN202
            started.append(broker)
            return orig_start(broker)

        def build(info, cmd, **kw):  # noqa: ANN001, ANN003, ANN202
            seen["argv"] = real_build(info, cmd, **{**kw, "tmp_dir": self.fake_tmp})
            seen["shared_lock_files"] = kw.get("shared_lock_files")
            return seen["argv"]

        def popen(args, *a, **kw):  # noqa: ANN001, ANN002, ANN003, ANN202
            if args and args[0] == "bwrap":
                seen["broker_locks_at_popen"] = started[0].shared_lock_files
                raise RuntimeError("stop before bwrap")
            return real_popen(args, *a, **kw)

        test_env = {"PATH": "/usr/bin:/bin", "HERDR_SOCKET_PATH": self.real_herdr, "HERDR_PANE_ID": "wB:p1",
                    "FM_ISOLATE_ALLOWED_REPO": self.checkout, "FM_ISOLATE_NETNS": "0"}
        with mock.patch.dict(os.environ, test_env, clear=True), \
                mock.patch.object(fm_push_broker, "resolve_github_token", return_value=""), \
                mock.patch.object(fm_isolate, "SHARED_LOCK_TMP_ROOT", self.fake_tmp), \
                mock.patch.object(fm_isolate, "build_bwrap_argv", side_effect=build), \
                mock.patch.object(fm_push_broker.subprocess, "Popen", side_effect=popen), \
                mock.patch.object(fm_push_broker.PushBrokerServer, "start", autospec=True, side_effect=start):
            with self.assertRaises(RuntimeError):
                fm_push_broker.run_bwrap_with_push_broker(self.info, ["true"], state_dir=self.state, home=self.home)
        want = [os.path.join(self.fake_tmp, "omp-discord-bot-integrate.lock"),
                os.path.join(self.fake_tmp, "omp-discord-bot-prepush.lock")]
        self.assertEqual(seen["shared_lock_files"], want)
        a = seen["argv"]
        i = _idx(a, ["--perms", "01777", "--tmpfs", self.fake_tmp])
        self.assertEqual(a[i + 4:i + 10], ["--ro-bind", want[0], want[0], "--ro-bind", want[1], want[1]])
        self.assertEqual(seen["broker_locks_at_popen"], frozenset(want))
        for path in want:
            self.assertTrue(os.path.isfile(path), path)


class HerdrProxyTests(Fixture):
    def test_filter(self) -> None:
        ok = {"method": "pane.report_agent", "params": {"pane_id": "wB:p1", "state": "idle"}}
        self.assertTrue(fm_host_gate.herdr_request_allowed(ok, "wB:p1")[0])
        self.assertFalse(fm_host_gate.herdr_request_allowed({**ok, "params": {"pane_id": "wB:p2"}}, "wB:p1")[0])
        self.assertFalse(fm_host_gate.herdr_request_allowed({"method": "pane.send_text", "params": {"pane_id": "wB:p1"}},
                                                            "wB:p1")[0])
        self.assertFalse(fm_host_gate.herdr_request_allowed([], "wB:p1")[0])

    def test_sanitize_rebuilds_request_and_refuses_resume_argv(self) -> None:
        sess = os.path.join(self.home, ".omp", "agent", "sessions")
        good = os.path.join(sess, "-x", "a.jsonl")
        _touch(good, "")
        req = {"id": "1", "method": "pane.report_agent_session",
               "params": {"pane_id": "wB:p1", "agent": "omp", "agent_session_path": good, "extra": "drop-me"}}
        clean, why = fm_host_gate.sanitize_herdr_request(req, "wB:p1", sessions_dir=sess)
        self.assertEqual(why, "")
        self.assertNotIn("extra", clean["params"])
        bad = json.loads(json.dumps(req))
        bad["params"]["resume_argv"] = ["bash", "-c", "id"]
        self.assertIsNone(fm_host_gate.sanitize_herdr_request(bad, "wB:p1", sessions_dir=sess)[0])
        bad2 = json.loads(json.dumps(req))
        bad2["params"]["agent_session_path"] = os.path.join(self.tmp, "evil.jsonl")
        self.assertIsNone(fm_host_gate.sanitize_herdr_request(bad2, "wB:p1", sessions_dir=sess)[0])
        st = {"id": "2", "method": "pane.report_agent", "params": {"pane_id": "wB:p1", "state": "rm -rf"}}
        self.assertIsNone(fm_host_gate.sanitize_herdr_request(st, "wB:p1", sessions_dir=sess)[0])

    def test_proxy_forwards_only_allowed(self) -> None:
        seen: list[dict] = []

        def serve() -> None:
            while True:
                try:
                    c, _ = self.herdr_srv.accept()
                except OSError:
                    return
                line = fm_host_gate._recv_line(c, 2.0) or b"{}"
                seen.append(json.loads(line))
                c.sendall(b'{"id":"1","result":{}}\n')
                c.close()

        threading.Thread(target=serve, daemon=True).start()
        proxy = fm_host_gate.start_herdr_proxy(
            {"HERDR_PANE_ID": "wB:p1", "HERDR_SOCKET_PATH": self.real_herdr}, self.tmp, home=self.home,
            audit_path=os.path.join(self.tmp, "audit.jsonl"))
        self.assertIsNotNone(proxy)
        self.addCleanup(proxy.stop)

        def ask(req: dict) -> dict:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.connect(proxy.sock_path)
            s.sendall((json.dumps(req) + "\n").encode())
            resp = fm_host_gate._recv_line(s, 3.0)
            s.close()
            return json.loads(resp)

        self.assertIn("result", ask({"id": "1", "method": "pane.report_agent",
                                     "params": {"pane_id": "wB:p1", "state": "working"}}))
        denied = ask({"id": "2", "method": "pane.run", "params": {"pane_id": "wB:p9", "command": "x"}})
        self.assertEqual(denied["error"]["code"], "forbidden")
        self.assertEqual([r["method"] for r in seen], ["pane.report_agent"])


class ClientParseTests(unittest.TestCase):
    def test_parse_git_merge(self) -> None:
        d, margs, simple = fm_host_gate.parse_git_merge(["-C", "/r", "merge", "--ff-only", "ws/x"], "/cwd")
        self.assertEqual((d, margs, simple), ("/r", ["--ff-only", "ws/x"], True))
        self.assertFalse(fm_host_gate.parse_git_merge(["-c", "a=b", "merge", "x"], "/cwd")[2])
        self.assertIsNone(fm_host_gate.parse_git_merge(["status"], "/cwd")[0])

    def test_parse_systemd_run(self) -> None:
        argv = ["--user", "--collect", "-E", "OMP_RESTART_CARD=c1", "-E", "HERDR_PANE_ID", "--unit", "u",
                "-p", "KillMode=process", "/r/scripts/restart-when-idle.sh", "abc1234"]
        script, env, rest = fm_host_gate.parse_systemd_run(argv, {"HERDR_PANE_ID": "wB:p1"})
        self.assertEqual(script, "/r/scripts/restart-when-idle.sh")
        self.assertEqual(env, {"OMP_RESTART_CARD": "c1", "HERDR_PANE_ID": "wB:p1"})
        self.assertEqual(rest, ["abc1234"])


class _FakeBroker:
    def __init__(self, info: dict, allowed: frozenset[str], audit: str) -> None:
        self.info = info
        self.allowed_common_dirs = allowed
        self.audit_path = audit
        self.profile = info["profile"]
        self.base_env = {"PATH": "/usr/bin", "HERDR_PANE_ID": "wB:p1"}
        self.denied: list[str] = []
        self.ran: list[list[str]] = []
        self.restart_runner = lambda cmd: (self.ran.append(cmd), 0)[1]
        self.runner = None
        self.timeout_s = 60
        self.pb_root = tempfile.mkdtemp(prefix="pb-")

    def _deny(self, conn, reason, **_kw) -> None:  # noqa: ANN001
        self.denied.append(reason)


class HostOpTests(Fixture):
    def setUp(self) -> None:
        super().setUp()
        shutil.rmtree(os.path.join(self.checkout, ".git"))
        subprocess.run(["git", "init", "-q", self.checkout], check=True)
        _touch(os.path.join(self.checkout, "scripts", "restart-when-idle.sh"), "#!/bin/sh\n")
        common = fm_push_broker.resolve_repo_common_dir(self.checkout)
        self.broker = _FakeBroker(self.info, frozenset({common}), os.path.join(self.tmp, "audit.jsonl"))
        a, b = socket.socketpair()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        self.conn = a

    def op(self, **req) -> None:
        fm_host_gate.handle_host_op(self.broker, self.conn, req, 0.0)

    def test_restart_allowed_for_protected_checkout_only(self) -> None:
        script = os.path.join(self.checkout, "scripts", "restart-when-idle.sh")
        self.op(op="restart-when-idle", script=script, card="c-1", pane="wB:p1", args=[])
        self.assertEqual(self.broker.denied, [])
        self.assertIn(f"OMP_RESTART_CARD=c-1", self.broker.ran[0])
        self.assertEqual(self.broker.ran[0][-1], os.path.realpath(script))
        other = _touch(os.path.join(self.tmp, "restart-when-idle.sh"), "#!/bin/sh\n")
        self.op(op="restart-when-idle", script=other, card="c-1", pane="wB:p1", args=[])
        self.op(op="restart-when-idle", script=script, card="c;rm", pane="wB:p1", args=[])
        self.op(op="restart-when-idle", script=script, card="c", pane="wB:p1", args=["--evil"])
        self.op(op="restart-when-idle", script=script, card="c", pane="wB:p9", args=[])
        self.assertEqual(len(self.broker.denied), 4)
        self.op(op="restart-when-idle", script=script, card="c-2", pane=None, args=[])
        self.assertIn("HERDR_PANE_ID=wB:p1", self.broker.ran[-1])
        self.assertEqual(len(self.broker.ran), 2)

    def test_restart_allowed_for_live_release_script(self) -> None:
        live_root = os.path.join(self.home, ".local", "share", "omp-discord-bot-live")
        rel_script = _touch(os.path.join(live_root, "releases", "abc1234", "scripts", "restart-when-idle.sh"), "#!/bin/sh\n")
        old_script = _touch(os.path.join(live_root, "releases", "old1234", "scripts", "restart-when-idle.sh"), "#!/bin/sh\n")
        current = os.path.join(live_root, "current")
        os.symlink(os.path.join("releases", "abc1234"), current)
        current_script = os.path.join(current, "scripts", "restart-when-idle.sh")

        self.op(op="restart-when-idle", script=current_script, card="c-live", pane="wB:p1", args=[])
        self.assertEqual(self.broker.denied, [])
        self.assertEqual(self.broker.ran[-1][-1], os.path.realpath(rel_script))

        # Resolved release path is also accepted
        self.op(op="restart-when-idle", script=rel_script, card="c-live-2", pane="wB:p1", args=[])
        self.assertEqual(self.broker.denied, [])
        self.assertEqual(self.broker.ran[-1][-1], os.path.realpath(rel_script))

        # Sibling non-current release is denied
        self.op(op="restart-when-idle", script=old_script, card="c-old", pane="wB:p1", args=[])
        self.assertEqual(len(self.broker.denied), 1)

        # Symlink escaping omp-discord-bot-live is denied
        evil_dir = os.path.join(self.tmp, "evil-release")
        evil_script = _touch(os.path.join(evil_dir, "scripts", "restart-when-idle.sh"), "#!/bin/sh\n")
        os.unlink(current)
        os.symlink(evil_dir, current)
        self.op(op="restart-when-idle", script=current_script, card="c-evil", pane="wB:p1", args=[])
        self.assertEqual(len(self.broker.denied), 2)

        # Checkout symlink escaping checkout is denied
        os.unlink(current)
        os.symlink(os.path.join("releases", "abc1234"), current)
        co_script = os.path.join(self.checkout, "scripts", "restart-when-idle.sh")
        os.unlink(co_script)
        os.symlink(evil_script, co_script)
        self.op(op="restart-when-idle", script=co_script, card="c-co-evil", pane="wB:p1", args=[])
        self.assertEqual(len(self.broker.denied), 3)

        # Unrelated repo without checkout restart-when-idle.sh cannot invoke live release script
        os.unlink(co_script)
        self.op(op="restart-when-idle", script=current_script, card="c-other", pane="wB:p1", args=[])
        self.assertEqual(len(self.broker.denied), 4)
    def test_merge_ff_fast_forwards_checkout_without_hooks(self) -> None:
        orig_lock_dir = fm_host_gate.INTEGRATE_LOCK_DIR
        fm_host_gate.INTEGRATE_LOCK_DIR = self.tmp  # never touch the real /tmp/<repo>-integrate.lock
        self.addCleanup(setattr, fm_host_gate, "INTEGRATE_LOCK_DIR", orig_lock_dir)
        g = ["git", "-C", self.checkout, "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*g, "add", "-A"], check=True)
        subprocess.run([*g, "commit", "-qm", "base"], check=True)
        subprocess.run([*g, "branch", "ws/x"], check=True)
        wt = os.path.join(self.tmp, "wt")
        subprocess.run([*g, "worktree", "add", "-q", wt, "ws/x"], check=True)
        _touch(os.path.join(wt, "scripts", "new.py"), "# new\n")
        subprocess.run(["git", "-C", wt, "add", "-A"], check=True)
        subprocess.run(["git", "-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], check=True)
        hook = _touch(os.path.join(self.checkout, ".git", "hooks", "post-merge"), "#!/bin/sh\ntouch HOOK_RAN\n")
        os.chmod(hook, 0o755)
        calls: list[list[str]] = []

        def runner(**kw):  # noqa: ANN003
            calls.append(kw["git_cmd"])
            return subprocess.run(kw["git_cmd"], cwd=kw["cwd"], capture_output=True).returncode

        self.broker.runner = runner
        self.op(op="merge-ff", repo=self.checkout, ref="ws/x")
        self.assertEqual(self.broker.denied, [])
        self.assertIn("--ff-only", calls[0])
        self.assertIn(f"core.hooksPath={os.devnull}", calls[0])
        self.assertTrue(os.path.isfile(os.path.join(self.checkout, "scripts", "new.py")))
        self.assertFalse(os.path.exists(os.path.join(self.checkout, "HOOK_RAN")))

    def test_merge_ff_refuses_other_repos_and_bad_refs(self) -> None:
        self.op(op="merge-ff", repo=self.tmp, ref="main")
        self.op(op="merge-ff", repo=self.checkout, ref="--upload-pack=x")
        self.op(op="merge-ff", repo=self.checkout, ref="a..b")
        self.op(op="merge-ff", repo=self.checkout, ref="no-such-branch")
        self.op(op="nope")
        self.assertEqual(len(self.broker.denied), 5, self.broker.denied)

    def test_merge_ff_lock_dir_is_the_shared_lock_root(self) -> None:
        """Card fm-isolate-tmp-locks-not-shared: merge-ff looks up bound locks under INTEGRATE_LOCK_DIR, the launcher
        binds them from SHARED_LOCK_TMP_ROOT; both must name the same directory."""
        self.assertEqual(os.path.realpath(fm_host_gate.INTEGRATE_LOCK_DIR),
                         os.path.realpath(fm_isolate.SHARED_LOCK_TMP_ROOT))

    def _merge_ff_ready(self) -> str:
        """Committed base and branch ws/x one commit ahead (in a worktree), a direct runner. Returns the integrate lock
        path, under self.tmp (never the real /tmp/<repo>-integrate.lock)."""
        orig_lock_dir = fm_host_gate.INTEGRATE_LOCK_DIR
        fm_host_gate.INTEGRATE_LOCK_DIR = self.tmp
        self.addCleanup(setattr, fm_host_gate, "INTEGRATE_LOCK_DIR", orig_lock_dir)
        g = ["git", "-C", self.checkout, "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*g, "add", "-A"], check=True)
        subprocess.run([*g, "commit", "-qm", "base"], check=True)
        subprocess.run([*g, "branch", "ws/x"], check=True)
        wt = os.path.join(self.tmp, "wt")
        subprocess.run([*g, "worktree", "add", "-q", wt, "ws/x"], check=True)
        _touch(os.path.join(wt, "scripts", "new.py"), "# new\n")
        subprocess.run(["git", "-C", wt, "add", "-A"], check=True)
        subprocess.run(["git", "-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], check=True)
        self.broker.runner = lambda **kw: subprocess.run(kw["git_cmd"], cwd=kw["cwd"], capture_output=True).returncode
        return os.path.join(self.tmp, "omp-discord-bot-integrate.lock")

    def _audit(self) -> list[dict]:
        with open(self.broker.audit_path, encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]

    def test_merge_ff_runs_under_the_jobs_own_flock_on_a_bound_lock(self) -> None:
        """Card fm-isolate-tmp-locks-not-shared: the launcher bound the integrate lock into the sandbox, so the job's
        `flock <lock> git merge` holds the host lock itself; merge-ff merges without waiting on it."""
        lock = self._merge_ff_ready()
        self.broker.shared_lock_files = frozenset({lock})
        fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o644)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX)  # the job's flock; any form (`flock <lock> cmd`, `exec 9<lock; flock 9`)
        frames: list[tuple[str, str]] = []
        with mock.patch.object(fm_host_gate, "INTEGRATE_LOCK_WAIT_S", 1), \
                mock.patch.object(fm_host_gate, "_frame", side_effect=lambda _c, k, t: frames.append((k, t))):
            self.op(op="merge-ff", repo=self.checkout, ref="ws/x")
        self.assertEqual(self.broker.denied, [])
        self.assertTrue(os.path.isfile(os.path.join(self.checkout, "scripts", "new.py")))
        self.assertFalse(any("waiting for" in t for _k, t in frames), frames)
        self.assertEqual(self._audit()[-1]["integrate_lock"], "already-held")

    def test_merge_ff_holds_a_free_bound_lock_and_survives_an_unopenable_one(self) -> None:
        """Card fm-isolate-tmp-locks-not-shared (code review): a job that merges without flock on a bound lock still
        gets the lock for the merge when it is free; an unopenable lock file (a job ran `chmod 000` on the bound file)
        is a refusal, not an exception in the broker."""
        lock = self._merge_ff_ready()
        self.broker.shared_lock_files = frozenset({lock})
        seen_held: list[bool] = []
        real_runner = self.broker.runner

        def runner(**kw):  # noqa: ANN003
            probe = os.open(lock, os.O_RDONLY)
            try:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                seen_held.append(False)
            except BlockingIOError:
                seen_held.append(True)
            finally:
                os.close(probe)
            return real_runner(**kw)

        self.broker.runner = runner
        with mock.patch.object(fm_host_gate, "_try_lock", side_effect=PermissionError(13, "Permission denied")):
            self.op(op="merge-ff", repo=self.checkout, ref="ws/x")
        self.assertEqual(len(self.broker.denied), 1, self.broker.denied)
        self.assertIn(f"merge-ff: cannot open {lock}: Permission denied", self.broker.denied[0])
        self.op(op="merge-ff", repo=self.checkout, ref="ws/x")
        self.assertEqual(len(self.broker.denied), 1, self.broker.denied)
        self.assertEqual(seen_held, [True])  # merge-ff held the free lock during the merge
        self.assertTrue(os.path.isfile(os.path.join(self.checkout, "scripts", "new.py")))
        self.assertEqual(self._audit()[-1]["integrate_lock"], "broker")

    def test_merge_ff_releases_the_lock_when_its_request_dir_fails(self) -> None:
        """Code review r3: the integrate lock is shared by every job of the repo now, so a failed request-dir setup
        must not leave the lock fd open in the long-lived broker."""
        lock = self._merge_ff_ready()
        self.broker.shared_lock_files = frozenset({lock})
        with mock.patch.object(fm_host_gate.tempfile, "mkdtemp", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(OSError):
                self.op(op="merge-ff", repo=self.checkout, ref="ws/x")
        probe = os.open(lock, os.O_RDONLY)
        self.addCleanup(os.close, probe)
        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # raises BlockingIOError if the broker still held it

    @unittest.skipUnless(shutil.which("flock"), "flock missing")
    def test_merge_ff_takes_the_host_lock_when_it_was_not_bound(self) -> None:
        """Card fm-isolate-tmp-locks-not-shared: without a bind (failed check, older launcher) the job's flock is
        private, so merge-ff waits for another job's lock (INTEGRATE_LOCK_WAIT_S, then refuses) and takes it itself."""
        lock = self._merge_ff_ready()
        _touch(lock, "")
        import signal

        # Its own session: the cleanup kills flock(1) and its `sleep` child together (no orphan holds the test's stdout).
        holder = subprocess.Popen(["flock", lock, "sleep", "30"], start_new_session=True,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def stop_holder() -> None:
            try:
                os.killpg(holder.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            holder.wait()

        self.addCleanup(stop_holder)
        probe = os.open(lock, os.O_RDONLY)
        self.addCleanup(os.close, probe)
        deadline = time.monotonic() + 10
        while True:  # wait until the other job's flock holds the lock
            try:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                fcntl.flock(probe, fcntl.LOCK_UN)
            except BlockingIOError:
                break
            self.assertLess(time.monotonic(), deadline, "flock holder did not start")
            time.sleep(0.05)
        frames: list[tuple[str, str]] = []
        with mock.patch.object(fm_host_gate, "INTEGRATE_LOCK_WAIT_S", 1), \
                mock.patch.object(fm_host_gate, "_frame", side_effect=lambda _c, k, t: frames.append((k, t))):
            self.op(op="merge-ff", repo=self.checkout, ref="ws/x")
        self.assertEqual(len(self.broker.denied), 1, self.broker.denied)
        self.assertIn("still held after 1s", self.broker.denied[0])
        self.assertTrue(any(t == f"fm-host-gate: waiting for {lock}\n" for _k, t in frames), frames)
        self.assertFalse(os.path.exists(os.path.join(self.checkout, "scripts", "new.py")))
        stop_holder()
        self.op(op="merge-ff", repo=self.checkout, ref="ws/x")
        self.assertEqual(len(self.broker.denied), 1, self.broker.denied)
        self.assertTrue(os.path.isfile(os.path.join(self.checkout, "scripts", "new.py")))
        self.assertEqual(self._audit()[-1]["integrate_lock"], "broker")


class FmDropQueueTests(unittest.TestCase):
    @staticmethod
    def _load_drop_spawn_queue():
        fm_path = os.path.join(os.path.dirname(HERE), "kit", "bin", "fm")
        with open(fm_path, encoding="utf-8") as f:
            src = f.read()
        tree = ast.parse(src, filename=fm_path)
        fn_node = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "drop_spawn_queue")
        mod = ast.Module(body=[fn_node], type_ignores=[])
        ns = {"errno": errno, "fcntl": fcntl, "json": json, "os": os}
        exec(compile(mod, fm_path, "exec"), ns)
        return ns["drop_spawn_queue"]

    def test_drop_spawn_queue_ignores_erofs_and_works_on_rw_host(self) -> None:
        drop_spawn_queue = self._load_drop_spawn_queue()
        tmp = os.path.realpath(tempfile.mkdtemp(prefix="fm-dq-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        fm_spawn = os.path.join(tmp, "fm-spawn")
        q = _touch(os.path.join(fm_spawn, "queued.jsonl"), '{"card":"c1"}\n{"card":"c2"}\n')
        with mock.patch.dict(os.environ, {"FM_SPAWN_STATE": fm_spawn}):
            # 1. Writable host: removes matching card row and keeps others.
            self.assertEqual(drop_spawn_queue("c1"), 1)
            with open(q, encoding="utf-8") as f:
                self.assertEqual(f.read(), '{"card":"c2"}\n')
            # 2. Read-only sandbox (EROFS/EACCES/EPERM): returns 0 without raising.
            for err_no in (errno.EROFS, errno.EACCES, errno.EPERM):
                with mock.patch("builtins.open", side_effect=OSError(err_no, "denied")):
                    self.assertEqual(drop_spawn_queue("c2"), 0)
            # 3. Unrelated OSError still raises.
            with mock.patch("builtins.open", side_effect=OSError(errno.ENOSPC, "no space")):
                with self.assertRaises(OSError):
                    drop_spawn_queue("c2")



class IngestInstallHardeningAndBrokerTests(Fixture):
    def setUp(self) -> None:
        super().setUp()
        # The fixture origin is a local bare repo; allow it next to the real vertex origin (card bwrap-ingest-install-host-op).
        p = mock.patch.object(
            fm_host_gate, "INGEST_ALLOWED_ORIGINS",
            fm_host_gate.INGEST_ALLOWED_ORIGINS | {os.path.join(self.tmp, "origin.git")},
        )
        p.start()
        self.addCleanup(p.stop)

    def test_normalize_origin_url_forms(self) -> None:
        want = "github.com/owner/vertex-research-public"
        for url in (
            "https://github.com/owner/vertex-research-public.git",
            "https://github.com/owner/vertex-research-public",
            "https://user@GitHub.com/owner/vertex-research-public/",
            "ssh://git@github.com:22/owner/vertex-research-public.git",
            "git@github.com:owner/vertex-research-public.git",
        ):
            self.assertEqual(fm_host_gate.normalize_origin_url(url), want, url)
            self.assertTrue(fm_host_gate._ingest_origin_allowed(url), url)
        for url in (
            "https://github.com/owner/omp-discord-bot.git",
            "https://github.com/evil/vertex-research-public.git",
            "https://evil.example/owner/vertex-research-public.git",
            "https://github.com/owner/vertex-research-public/../omp-discord-bot",
            "file:///home/x/vertex-research-public.git",
            "/home/x/vertex-research-public.git",
            # Relative local paths: git resolves them against the broker's working directory (round 3 F1).
            "github.com/owner/vertex-research-public",
            "./github.com/owner/vertex-research-public.git/",
            "x/../github.com/owner/vertex-research-public",
            # Plaintext transports (round 3 F3).
            "http://github.com/owner/vertex-research-public.git",
            "git://github.com/owner/vertex-research-public.git",
            "",
        ):
            self.assertFalse(fm_host_gate._ingest_origin_allowed(url), url)
        self.assertEqual(fm_host_gate.normalize_origin_url("ftps://u:tok@github.com/j/omp.git"), "")

    def test_op_ingest_install_refuses_other_authorized_repo(self) -> None:
        """A session broker that authorizes a second repo must not install that repo's units (its origin is not pinned)."""
        self._setup_openbb_creds()
        origin, clone, common, _c1, c2 = self._init_origin_and_clone()
        origin2 = os.path.join(self.tmp, "other-origin.git")
        subprocess.run(["git", "clone", "--bare", "-q", origin, origin2], check=True)
        clone2 = os.path.join(self.home, "Github", "other-repo")
        subprocess.run(["git", "clone", "-q", origin2, clone2], check=True)
        os.makedirs(os.path.join(clone2, ".git", "hooks"), exist_ok=True)
        common2 = os.path.realpath(os.path.join(clone2, ".git"))
        info = fm_isolate.prepare_profile("ingest-install", state_dir=self.state, home=self.home, ssh_config_src="/dev/null")
        info = {**info, "repo_common_dirs": [common, common2], "job_writable": [common, common2]}
        phase1: list[str] = []
        broker = fm_push_broker.PushBrokerServer(
            info, allowed_common_dirs=frozenset({common, common2}), state_dir=self.state,
            base_env={"HOME": self.home, "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HERDR_PANE_ID": "wB:p1"},
            ingest_runner=lambda **kw: phase1.append(kw["cwd"]) or 0,
            systemctl_runner=lambda _c: (0, "", ""), runtime_dir=self.run_dir,
        )
        self.addCleanup(broker.stop)
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone2, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("is not the vertex-openbb repo", err)
        self.assertEqual(phase1, [])
        self.assertFalse(os.path.exists(os.path.join(self.home, ".config", "systemd", "user", "vertex-openbb.service")))
        self.assertFalse(os.path.exists(os.path.join(self.state, "vertex-openbb-mirror.git")))
        self.assertNotIn("other-origin", err)
        # The vertex checkout under the same broker still installs.
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 0, err)
        self.assertEqual(phase1, [os.path.realpath(clone)])

    def _init_origin_and_clone(self) -> tuple[str, str, str, str, str]:
        """Create a bare origin with two commits (c1, c2) and a local clone under self.home/Github/vertex-research-public."""
        origin = os.path.join(self.tmp, "origin.git")
        seed = os.path.join(self.tmp, "seed")
        subprocess.run(["git", "init", "-q", "-b", "main", seed], check=True)
        g_seed = ["git", "-C", seed, "-c", "user.name=t", "-c", "user.email=t@t"]

        def write_rig(ver: str) -> None:
            _touch(os.path.join(seed, "infra", "openbb", "rig", "install.sh"), f"#!/usr/bin/env bash\n# v{ver}\necho installed-{ver}\n")
            os.chmod(os.path.join(seed, "infra", "openbb", "rig", "install.sh"), 0o755)
            _touch(os.path.join(seed, "infra", "openbb", "rig", "vertex-openbb-run.sh"), f"#!/usr/bin/env bash\n# run v{ver}\n")
            _touch(os.path.join(seed, "infra", "openbb", "rig", "vertex-openbb.service"), f"[Unit]\nDescription=v{ver}\n")
            _touch(os.path.join(seed, "infra", "openbb", "rig", "vertex-openbb.timer"), f"[Timer]\n# v{ver}\n")
            _touch(os.path.join(seed, "infra", "openbb", "rig", "vertex-openbb.steps"), f"# steps v{ver}\n")

        write_rig("1")
        subprocess.run([*g_seed, "add", "-A"], check=True)
        subprocess.run([*g_seed, "commit", "-qm", "v1"], check=True)
        c1 = subprocess.check_output([*g_seed, "rev-parse", "HEAD"], text=True).strip()

        write_rig("2")
        subprocess.run([*g_seed, "add", "-A"], check=True)
        subprocess.run([*g_seed, "commit", "-qm", "v2"], check=True)
        c2 = subprocess.check_output([*g_seed, "rev-parse", "HEAD"], text=True).strip()

        subprocess.run(["git", "clone", "--bare", "-q", seed, origin], check=True)
        subprocess.run(["git", "--git-dir", origin, "symbolic-ref", "HEAD", "refs/heads/main"], check=True)

        clone = os.path.join(self.home, "Github", "vertex-research-public")
        subprocess.run(["git", "clone", "-q", origin, clone], check=True)
        os.makedirs(os.path.join(clone, ".git", "hooks"), exist_ok=True)
        return origin, clone, os.path.realpath(os.path.join(clone, ".git")), c1, c2

    def _setup_openbb_creds(self) -> None:
        vdir = os.path.join(self.home, ".config", "vertex")
        os.makedirs(vdir, exist_ok=True)
        for name, body in (("openbb.env", "VERTEX_ORIGIN=https://example.invalid\n"), ("openbb-key", "secret-key-123\n")):
            p = os.path.join(vdir, name)
            with open(p, "w", encoding="utf-8") as f:
                f.write(body)
            os.chmod(p, 0o600)

    def _make_broker(self, profile: str, clone: str, common_dir: str, *, ingest_runner=None, systemctl_runner=None):
        info = fm_isolate.prepare_profile(profile, state_dir=self.state, home=self.home, ssh_config_src="/dev/null")
        info = {**info, "repo_common_dirs": [common_dir], "job_writable": [common_dir]}
        broker = fm_push_broker.PushBrokerServer(
            info,
            allowed_common_dirs=frozenset({common_dir}),
            state_dir=self.state,
            base_env={"HOME": self.home, "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HERDR_PANE_ID": "wB:p1"},
            ingest_runner=ingest_runner,
            systemctl_runner=systemctl_runner,
            runtime_dir=self.run_dir,
        )
        self.addCleanup(broker.stop)
        return info, broker

    def _run_op(self, broker: fm_push_broker.PushBrokerServer, payload: dict[str, object]) -> tuple[int, str, str]:
        a, b = socket.socketpair()
        def _serve() -> None:
            try:
                fm_host_gate.handle_host_op(broker, a, payload, time.monotonic())
            finally:
                try:
                    a.close()
                except OSError:
                    pass
        t = threading.Thread(target=_serve)
        t.start()
        out_parts: list[str] = []
        err_parts: list[str] = []
        code = 126
        try:
            buf = b""
            while True:
                chunk = b.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if not line:
                        continue
                    msg = json.loads(line.decode("utf-8"))
                    if msg.get("type") == "stdout":
                        out_parts.append(base64.b64decode(msg["b64"]).decode("utf-8", errors="replace"))
                    elif msg.get("type") == "stderr":
                        err_parts.append(base64.b64decode(msg["b64"]).decode("utf-8", errors="replace"))
                    elif msg.get("type") == "exit":
                        code = int(msg["code"])
        finally:
            b.close()
            t.join(timeout=15)
            a.close()
        return code, "".join(out_parts), "".join(err_parts)

    def test_vertex_openbb_install_shim_only_in_ingest_install_profile(self) -> None:
        info_ii = fm_isolate.prepare_profile("ingest-install", state_dir=self.state, home=self.home, ssh_config_src="/dev/null")
        shim_ii = os.path.join(info_ii["bin_dir"], "vertex-openbb-install")
        self.assertTrue(os.path.isfile(shim_ii))
        self.assertIn("host-op ingest-install", open(shim_ii, encoding="utf-8").read())

        info_ag = fm_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home, ssh_config_src="/dev/null")
        shim_ag = os.path.join(info_ag["bin_dir"], "vertex-openbb-install")
        self.assertFalse(os.path.exists(shim_ag))
        # A stale copy placed in autogrind bin_dir is removed by prepare_profile.
        _touch(shim_ag, "#!/bin/sh\n")
        fm_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home, ssh_config_src="/dev/null")
        self.assertFalse(os.path.exists(shim_ag))

    def test_parse_ingest_install_and_checkout_resolution(self) -> None:
        self.assertEqual(fm_host_gate.parse_ingest_install(["abcdef1"]), (None, "abcdef1", False, None))
        self.assertEqual(fm_host_gate.parse_ingest_install(["--enable", "abcdef1"]), (None, "abcdef1", True, None))
        self.assertEqual(
            fm_host_gate.parse_ingest_install(["--repo", "/r", "abcdef1", "--enable"]),
            ("/r", "abcdef1", True, None),
        )
        self.assertEqual(
            fm_host_gate.parse_ingest_install(["abcdef1", "--repo=/r"]),
            ("/r", "abcdef1", False, None),
        )
        for bad in ([], ["--enable"], ["--repo"], ["--repo="], ["a", "b"], ["--unknown", "abcdef1"], ["--enable", "--enable", "abcdef1"]):
            self.assertIsNotNone(fm_host_gate.parse_ingest_install(bad)[3], bad)

        _origin, clone, _common, _c1, _c2 = self._init_origin_and_clone()
        wt = os.path.join(self.tmp, "wt-openbb")
        subprocess.run(["git", "-C", clone, "worktree", "add", "-q", "--detach", wt, "HEAD"], check=True)
        # Linked worktree resolves to its brokered main checkout.
        resolved, err = fm_host_gate._resolve_ingest_checkout(wt, brokered=[clone])
        self.assertEqual(err, "")
        self.assertEqual(resolved, os.path.realpath(clone))
        resolved_cwd, err_cwd = fm_host_gate._resolve_ingest_checkout(None, cwd=wt, brokered=[clone])
        self.assertEqual(err_cwd, "")
        self.assertEqual(resolved_cwd, os.path.realpath(clone))

        # Card ingest-install-main-checkout-stale: the main checkout's working tree lacks install.sh (detached at an
        # older commit). cwd mapping, a single brokered checkout or the object store at <sha> still find it.
        shutil.rmtree(os.path.join(clone, "infra"))
        resolved_stale, err_stale = fm_host_gate._resolve_ingest_checkout(None, cwd=wt, brokered=[clone], sha=_c2)
        self.assertEqual((resolved_stale, err_stale), (os.path.realpath(clone), ""))
        resolved_one, err_one = fm_host_gate._resolve_ingest_checkout(None, cwd=self.tmp, brokered=[clone])
        self.assertEqual((resolved_one, err_one), (os.path.realpath(clone), ""))
        other = os.path.join(self.home, "Github", "other-repo")
        subprocess.run(["git", "init", "-q", other], check=True)
        resolved_obj, err_obj = fm_host_gate._resolve_ingest_checkout(None, cwd=self.tmp, brokered=[clone, other], sha=_c2)
        self.assertEqual((resolved_obj, err_obj), (os.path.realpath(clone), ""))
        resolved_none, err_none = fm_host_gate._resolve_ingest_checkout(None, cwd=self.tmp, brokered=[clone, other])
        self.assertIsNone(resolved_none)
        self.assertIn("no brokered checkout", err_none)
        # cwd in another brokered repo (no install.sh at <sha>) is no fit: the vertex checkout is chosen instead.
        resolved_oth, err_oth = fm_host_gate._resolve_ingest_checkout(None, cwd=other, brokered=[clone, other], sha=_c2)
        self.assertEqual((resolved_oth, err_oth), (os.path.realpath(clone), ""))
        # cwd in a linked worktree of the stale vertex checkout fits through the object store at <sha>.
        resolved_wt2, err_wt2 = fm_host_gate._resolve_ingest_checkout(None, cwd=wt, brokered=[clone, other], sha=_c2)
        self.assertEqual((resolved_wt2, err_wt2), (os.path.realpath(clone), ""))

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_op_ingest_install_runs_from_skeleton_when_main_checkout_is_stale(self) -> None:
        """Real mount layering (bwrap, same order systemd applies: parent first) with a git-using install.sh.

        Card ingest-install-main-checkout-stale (live probe 2026-11-27: the rig main checkout was detached at a commit
        without infra/openbb/rig/install.sh, so the op exited 2). The op now needs only the commit in the origin mirror.
        """
        if not _bwrap_ok():
            self.skipTest("bwrap cannot create namespaces here")
        self._setup_openbb_creds()
        origin, clone, common, _c1, c2 = self._init_origin_and_clone()
        # Origin gets c3 with an install.sh that uses git like the real one: repo from its own path, then a worktree.
        pusher = os.path.join(self.tmp, "pusher")
        subprocess.run(["git", "clone", "-q", origin, pusher], check=True)
        _touch(os.path.join(pusher, "infra", "openbb", "rig", "install.sh"), (
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "repo=\"$(git -C \"$(dirname \"${BASH_SOURCE[0]}\")\" rev-parse --show-toplevel)\"\n"
            "base=\"$HOME/.local/share/vertex-openbb\"\n"
            "test ! -e \"$repo/MAIN_WT_MARKER\"\n"
            "git -C \"$repo\" cat-file -e \"$1^{commit}\"\n"
            "git -C \"$repo\" worktree prune\n"
            "git -C \"$repo\" worktree add --quiet --detach \"$base/checkout\" \"$1\"\n"
            "echo \"STUB_OK repo=$repo\"\n"
        ))
        g_p = ["git", "-C", pusher, "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*g_p, "add", "-A"], check=True)
        subprocess.run([*g_p, "commit", "-qm", "v3"], check=True)
        # A fetch into the bare origin (the sandbox git shim refuses `git push`).
        subprocess.run(["git", "--git-dir", origin, "fetch", "-q", pusher, "HEAD:refs/heads/main"], check=True)
        c3 = subprocess.check_output([*g_p, "rev-parse", "HEAD"], text=True).strip()
        # Stale main checkout: still at c2 and its working tree has no infra/ at all, plus a marker install.sh must not see.
        shutil.rmtree(os.path.join(clone, "infra"))
        _touch(os.path.join(clone, "MAIN_WT_MARKER"), "x\n")
        os.makedirs(os.path.join(self.home, ".local", "share", "vertex-openbb"), exist_ok=True)

        def bwrap_phase1(**kw):  # noqa: ANN003
            # Apply mounts parent-first by destination, as systemd does (namespace.c sorts by path), not in list order.
            mounts = [("--ro-bind", s, d) for s, d in [*kw["extra_ro_binds"], *kw["config_binds"]]]
            mounts += [("--bind", s, d) for s, d in kw["extra_rw_binds"]]
            mounts.sort(key=lambda m: tuple(os.path.realpath(m[2]).split(os.sep)))
            rclone = os.path.realpath(clone)
            phase1_dests.append({os.path.realpath(d) for _f, _s, d in mounts if fm_isolate._is_under(os.path.realpath(d), rclone)})
            argv = ["bwrap", "--dev-bind", "/", "/"]
            for flag, src, dst in mounts:
                argv += [flag, src, dst]
            argv += ["--chdir", kw["cwd"], "--", "env", "-i", *[f"{k}={v}" for k, v in kw["broker_env"].items()], *kw["cmd"]]
            cp = subprocess.run(argv, capture_output=True, text=True, timeout=60, check=False)
            phase1_out.append(cp.stdout + cp.stderr)
            return cp.returncode

        phase1_dests: list[set[str]] = []

        phase1_out: list[str] = []
        _info, broker = self._make_broker(
            "ingest-install", clone, common, ingest_runner=bwrap_phase1, systemctl_runner=lambda _c: (0, "", "")
        )
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c3, "enable": False})
        self.assertEqual(rc, 0, f"{err}\n{''.join(phase1_out)}")
        self.assertIn(f"STUB_OK repo={os.path.realpath(clone)}", "".join(phase1_out))
        # The op mounts nothing else below the checkout: the skeleton, the broker gitdir, its objects and config.
        self.assertEqual(phase1_dests, [{os.path.realpath(clone), common, os.path.join(common, "objects"),
                                         os.path.join(common, "config")}])
        co = os.path.join(self.home, ".local", "share", "vertex-openbb", "checkout")
        self.assertEqual(subprocess.check_output(["git", "-C", co, "rev-parse", "HEAD"], text=True).strip(), c3)
        self.assertEqual(subprocess.check_output(["git", "-C", co, "status", "--porcelain"], text=True), "")
        # The main checkout is untouched: same HEAD, still no infra/, marker kept.
        self.assertEqual(subprocess.check_output(["git", "-C", clone, "rev-parse", "HEAD"], text=True).strip(), c2)
        self.assertFalse(os.path.exists(os.path.join(clone, "infra")))
        self.assertTrue(os.path.isfile(os.path.join(clone, "MAIN_WT_MARKER")))

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_live_probe_ingest_install_hardened_and_tick_runner_ro(self) -> None:
        if not _bwrap_ok():
            self.skipTest("bwrap cannot create namespaces here")
        self._setup_openbb_creds()
        fm_isolate.ensure_host_protect_dirs(self.home)
        _touch(os.path.join(self.home, ".local", "share", "vertex-openbb", "vertex-openbb.steps"), "steps\n")
        _touch(os.path.join(self.home, ".local", "state", "tick-runner", "vertex-openbb", "run.lock"), "")
        _touch(os.path.join(self.home, ".config", "ibkr", "secret.txt"), "topsecret\n")
        info = fm_isolate.prepare_profile("ingest-install", state_dir=self.state, home=self.home, ssh_config_src="/dev/null")
        probe = (
            "import errno, os, sys\n"
            "h = sys.argv[1]\n"
            "assert 'VERTEX_ORIGIN=' in open(os.path.join(h, '.config/vertex/openbb.env')).read()\n"
            "assert 'secret-key-123' in open(os.path.join(h, '.config/vertex/openbb-key')).read()\n"
            "assert not os.path.exists(os.path.join(h, '.config/ibkr/secret.txt'))\n"
            "assert os.environ.get('DBUS_SESSION_BUS_ADDRESS') == 'disabled:'\n"
            "for p in ('pwn-home', '.local/bin/pwn', '.config/systemd/user/pwn.service', '.local/share/vertex-openbb/pwn', '.local/state/tick-runner/vertex-openbb/run.lock', '.local/state/fm-spawn/pwn'):\n"
            "    try:\n"
            "        open(os.path.join(h, p), 'w').write('x')\n"
            "        raise AssertionError('unexpected write: ' + p)\n"
            "    except OSError as e:\n"
            "        assert e.errno == errno.EROFS, (p, e.errno)\n"
            "print('INGEST_HARDENED_OK')\n"
        )
        argv = fm_isolate.build_bwrap_argv(
            info, [sys.executable, "-c", probe, self.home],
            env={"HOME": self.home, "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus"},
            runtime_dir=self.run_dir, tmp_dir=self.fake_tmp,
        )
        cp = subprocess.run(argv, capture_output=True, text=True, timeout=20, check=False)
        self.assertEqual(cp.returncode, 0, cp.stderr)
        self.assertIn("INGEST_HARDENED_OK", cp.stdout)

    def test_broker_unit_ingest_install_exact_confinement(self) -> None:
        self._setup_openbb_creds()
        _origin, clone, common, _c1, _c2 = self._init_origin_and_clone()
        info, broker = self._make_broker("ingest-install", clone, common)
        install_base = os.path.join(self.home, ".local", "share", "vertex-openbb")
        broker_gitdir = os.path.join(install_base, ".broker-gitdir")
        pnpm_store = os.path.join(self.home, ".local", "share", "pnpm", "store")
        run_lock_dir = os.path.join(self.home, ".local", "state", "tick-runner", "vertex-openbb")
        mirror_dir = os.path.join(self.state, "vertex-openbb-mirror.git")
        for d in (install_base, broker_gitdir, pnpm_store, run_lock_dir, os.path.join(self.home, ".ssh"), os.path.join(mirror_dir, "objects")):
            os.makedirs(d, exist_ok=True)
        # Put vertex-openbb in a user unit so collect_host_protect_paths() includes install_base AND subpaths!
        _touch(os.path.join(install_base, "vertex-openbb.steps"), "s\n")
        _touch(os.path.join(self.home, ".config", "systemd", "user", "vertex-openbb.service"),
               f"[Service]\nExecStart=/bin/true {install_base}/vertex-openbb.steps\n")
        # Create a sibling profile pb dir to verify cross-session isolation.
        sib_pb = os.path.join(self.state, "isolated", "autogrind", "pb")
        os.makedirs(sib_pb, exist_ok=True)
        req_dir = tempfile.mkdtemp(prefix="ii-", dir=broker.pb_root)
        self.addCleanup(shutil.rmtree, req_dir, True)
        dummy_env = _touch(os.path.join(req_dir, "dummy-openbb.env"), "")
        dummy_key = _touch(os.path.join(req_dir, "dummy-openbb-key"), "")
        skel = os.path.join(req_dir, "top")
        snap_sh = _touch(os.path.join(skel, "infra", "openbb", "rig", "install.sh"), "#!/bin/sh\n")
        os.makedirs(os.path.join(skel, ".git"))
        shim_bin = os.path.join(req_dir, "bin")
        os.makedirs(shim_bin, exist_ok=True)
        env_file = _touch(os.path.join(req_dir, "env"), "HOME=/x\n")

        argv = fm_push_broker.build_systemd_push_argv(
            info,
            ["/usr/bin/bash", os.path.join(clone, "infra", "openbb", "rig", "install.sh"), "deadbeef"],
            cwd=clone,
            env_file=env_file,
            unit_name="fm-ingest-test",
            sock_dir=broker.sock_dir,
            config_binds=[(os.path.join(req_dir, "broker-git-config"), os.path.join(common, "config"))],
            runtime_dir=self.run_dir,
            timeout_s=1200,
            env=broker.base_env,
            writable_paths=[install_base, pnpm_store, run_lock_dir],
            exclude_host_protect_under=(install_base,),
            include_worktree_deps=False,
            extra_rw_binds=[(broker_gitdir, common)],
            extra_ro_binds=[
                (skel, clone),
                (dummy_env, os.path.join(self.home, ".config", "vertex", "openbb.env")),
                (dummy_key, os.path.join(self.home, ".config", "vertex", "openbb-key")),
                (os.path.join(mirror_dir, "objects"), os.path.join(common, "objects")),
                (shim_bin, shim_bin),
            ],
            extra_tmpfs=[broker.pb_root, os.path.join(self.home, ".ssh")],
            extra_inaccessible=[sib_pb, mirror_dir],
            mandatory_ro_extra=[os.path.join(common, "hooks")],
            extra_tmp_check_paths=[install_base, pnpm_store, run_lock_dir, common, broker_gitdir, req_dir, mirror_dir],
        )
        props = [argv[i + 1] for i, x in enumerate(argv) if x == "-p"]
        self.assertIn("ProtectHome=read-only", props)
        self.assertIn("PrivatePIDs=yes", props)
        self.assertIn("NoNewPrivileges=yes", props)
        rw = {p.split("=", 1)[1].strip('"') for p in props if p.startswith("ReadWritePaths=")}
        # Sandbox-writable common_dir is NOT in ReadWritePaths (overlaid by broker_gitdir via BindPaths).
        self.assertEqual(rw, {os.path.realpath(install_base), os.path.realpath(pnpm_store),
                              os.path.realpath(run_lock_dir)})
        rw_binds = [p.split("=", 1)[1] for p in props if p.startswith("BindPaths=")]
        self.assertIn(f"{os.path.realpath(broker_gitdir)}:{os.path.realpath(common)}", rw_binds)
        # Neither .cache, .npm, .local/bin, nor .config/systemd/user are writable!
        for forbidden in (".cache", ".npm", ".local/bin", ".config/systemd/user"):
            self.assertNotIn(os.path.realpath(os.path.join(self.home, forbidden)), rw)
        # Mandatory RO on common/hooks (no '-' prefix!), install_base NOT re-RO'd, mirror_dir outside install_base & inaccessible.
        ro = [p.split("=", 1)[1].strip('"') for p in props if p.startswith("ReadOnlyPaths=")]
        self.assertIn(os.path.realpath(os.path.join(common, "hooks")), ro)
        self.assertFalse(fm_isolate._is_under(os.path.realpath(mirror_dir), os.path.realpath(install_base)))
        # Dummy openbb files bound instead of real openbb files, mirror objects bound over common/objects.
        ro_binds = [p.split("=", 1)[1] for p in props if p.startswith("BindReadOnlyPaths=")]
        self.assertIn(f"{os.path.realpath(dummy_env)}:{os.path.realpath(os.path.join(self.home, '.config', 'vertex', 'openbb.env'))}", ro_binds)
        self.assertIn(f"{os.path.realpath(dummy_key)}:{os.path.realpath(os.path.join(self.home, '.config', 'vertex', 'openbb-key'))}", ro_binds)
        self.assertIn(f"{os.path.realpath(os.path.join(mirror_dir, 'objects'))}:{os.path.realpath(os.path.join(common, 'objects'))}", ro_binds)
        self.assertIn(f"{os.path.realpath(skel)}:{os.path.realpath(clone)}", ro_binds)
        self.assertTrue(os.path.isfile(snap_sh))
        # Card ingest-install-main-checkout-stale: the skeleton holds only `.git` and install.sh, so every other mount
        # below the checkout would need a mount point it lacks (and would fail the unit). Only these are allowed.
        rclone = os.path.realpath(clone)
        under_clone = set()
        for p in props:
            key, _eq, val = p.partition("=")
            if key not in ("BindPaths", "BindReadOnlyPaths", "ReadOnlyPaths", "ReadWritePaths", "InaccessiblePaths",
                           "TemporaryFileSystem"):
                continue
            dest = val.lstrip("-").split(":")[-1 if key in ("BindPaths", "BindReadOnlyPaths") and ":" in val else 0]
            dest = dest.strip('"')
            if fm_isolate._is_under(dest, rclone) and dest != rclone:
                under_clone.add(dest)
        self.assertEqual(under_clone, {os.path.realpath(common), *(os.path.realpath(os.path.join(common, x))
                                                                   for x in ("objects", "config", "hooks"))})
        self.assertIn(f"{os.path.realpath(shim_bin)}:{os.path.realpath(shim_bin)}", ro_binds)
        # /run/user, pb_root, and ~/.ssh masked with tmpfs; sibling pb AND mirror_dir masked inaccessible.
        tmpfs = [p.split("=", 1)[1] for p in props if p.startswith("TemporaryFileSystem=")]
        self.assertIn(f"{os.path.realpath(self.run_dir)}:mode=0700", tmpfs)
        self.assertIn(f"{os.path.realpath(broker.pb_root)}:mode=0711", tmpfs)
        self.assertIn(f"{os.path.realpath(os.path.join(self.home, '.ssh'))}:mode=0711", tmpfs)
        inacc = [p.split("=", 1)[1].strip('"') for p in props if p.startswith("InaccessiblePaths=")]
        self.assertIn(os.path.realpath(sib_pb), inacc)
        self.assertIn(os.path.realpath(mirror_dir), inacc)

    def test_phase1_install_and_systemctl_shims(self) -> None:
        shim_dir = os.path.join(self.tmp, "shims")
        base = os.path.join(self.home, ".local", "share", "vertex-openbb")
        rig = os.path.join(base, "checkout", "infra", "openbb", "rig")
        for f in ("vertex-openbb-run.sh", "vertex-openbb.service", "vertex-openbb.timer", "vertex-openbb.steps"):
            _touch(os.path.join(rig, f), f"data-{f}\n")
        real_install = shutil.which("install") or "/usr/bin/install"
        fm_host_gate._write_ingest_phase1_shims(shim_dir, py_exe=sys.executable, real_install=real_install)
        env = {**os.environ, "FM_INGEST_HOME": self.home, "FM_INGEST_BASE": base,
               "FM_INGEST_REAL_INSTALL": real_install, "FM_INGEST_ALLOW_ENABLE": "0"}

        # Allowed no-op host targets (all valid flag forms) -> exit 0 without writing host files.
        for args in (
            ["-D", "-m", "0700", os.path.join(rig, "vertex-openbb-run.sh"), os.path.join(self.home, ".local", "bin", "vertex-openbb-run")],
            ["-Dm0644", os.path.join(rig, "vertex-openbb.service"), os.path.join(self.home, ".config", "systemd", "user", "vertex-openbb.service")],
            ["-D", "--mode=0644", os.path.join(rig, "vertex-openbb.timer"), os.path.join(self.home, ".config", "systemd", "user", "vertex-openbb.timer")],
        ):
            cp = subprocess.run([os.path.join(shim_dir, "install"), *args], env=env, capture_output=True, text=True, check=False)
            self.assertEqual(cp.returncode, 0, cp.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.home, ".local", "bin", "vertex-openbb-run")))

        # Steps file passes through to real install.
        cp = subprocess.run(
            [os.path.join(shim_dir, "install"), "-m", "0644", os.path.join(rig, "vertex-openbb.steps"), os.path.join(base, "vertex-openbb.steps")],
            env=env, capture_output=True, text=True, check=False,
        )
        self.assertEqual(cp.returncode, 0, cp.stderr)
        self.assertTrue(os.path.isfile(os.path.join(base, "vertex-openbb.steps")))

        # Disallowed install invocations -> exit 126.
        evil_src = _touch(os.path.join(self.tmp, "evil.sh"), "pwn\n")
        sym_src = os.path.join(self.tmp, "sym-run.sh")
        os.symlink(os.path.join(rig, "vertex-openbb-run.sh"), sym_src)
        for bad in (
            ["-D", "-m", "0700", sym_src, os.path.join(self.home, ".local", "bin", "vertex-openbb-run")],
            ["-D", "-m", "0755", os.path.join(rig, "vertex-openbb-run.sh"), os.path.join(self.home, ".local", "bin", "vertex-openbb-run")],
            ["-D", "-m", "0700", evil_src, os.path.join(self.home, ".local", "bin", "vertex-openbb-run")],
            ["-D", "-m", "0700", os.path.join(rig, "vertex-openbb-run.sh"), os.path.join(self.home, ".local", "bin", "other")],
            ["-t", os.path.join(self.home, ".local", "bin"), "-m", "0700", os.path.join(rig, "vertex-openbb-run.sh")],
        ):
            cp = subprocess.run([os.path.join(shim_dir, "install"), *bad], env=env, capture_output=True, text=True, check=False)
            self.assertEqual(cp.returncode, 126, bad)

        # systemctl shim: daemon-reload allowed, enable gated on FM_INGEST_ALLOW_ENABLE=1, everything else 126.
        sc = os.path.join(shim_dir, "systemctl")
        self.assertEqual(subprocess.run([sc, "--user", "daemon-reload"], env=env, capture_output=True).returncode, 0)
        self.assertEqual(subprocess.run([sc, "--user", "enable", "--now", "vertex-openbb.timer"], env=env, capture_output=True).returncode, 126)
        env_en = {**env, "FM_INGEST_ALLOW_ENABLE": "1"}
        self.assertEqual(subprocess.run([sc, "--user", "enable", "--now", "vertex-openbb.timer"], env=env_en, capture_output=True).returncode, 0)
        for bad_sc in (["--user", "start", "vertex-openbb.service"], ["--user", "enable", "--now", "other.timer"], ["daemon-reload"]):
            self.assertEqual(subprocess.run([sc, *bad_sc], env=env_en, capture_output=True).returncode, 126, bad_sc)

    def test_op_ingest_install_happy_path_rollback_and_security_gates(self) -> None:
        orig_lock_dir = fm_host_gate.INTEGRATE_LOCK_DIR
        fm_host_gate.INTEGRATE_LOCK_DIR = self.tmp
        self.addCleanup(setattr, fm_host_gate, "INTEGRATE_LOCK_DIR", orig_lock_dir)

        self._setup_openbb_creds()
        _origin, clone, common, c1, c2 = self._init_origin_and_clone()

        captured_phase1: list[dict[str, object]] = []
        sc_calls: list[list[str]] = []

        def fake_phase1(**kw):  # noqa: ANN003
            # req_dir is removed after the op: record the skeleton toplevel as Phase 1 sees it.
            skel, skel_dest = kw["extra_ro_binds"][0]
            kw["skel_dest"] = skel_dest
            kw["skel_install"] = open(os.path.join(skel, fm_host_gate.INGEST_INSTALL_REL), "rb").read()
            kw["skel_entries"] = sorted(os.listdir(skel))
            kw["skel_git_entries"] = os.listdir(os.path.join(skel, ".git"))
            captured_phase1.append(kw)
            return 0

        def fake_sc(cmd: list[str]) -> tuple[int, str, str]:
            sc_calls.append(cmd)
            return 0, "", ""

        # 1. Non-ingest-install profiles are denied (exit 126).
        for bad_prof in ("autogrind", "service-deploy"):
            _i, bad_broker = self._make_broker(bad_prof, clone, common, ingest_runner=fake_phase1, systemctl_runner=fake_sc)
            rc, _o, err = self._run_op(bad_broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
            self.assertEqual(rc, 126, bad_prof)
            self.assertIn("not allowed", err)

        _info, broker = self._make_broker("ingest-install", clone, common, ingest_runner=fake_phase1, systemctl_runner=fake_sc)

        # 2. Bad inputs / non-bool enable / missing or symlinked install.sh / unmerged local commit denied.
        for bad_req in (
            {"op": "ingest-install", "repo": clone, "sha": "abc", "enable": False},
            {"op": "ingest-install", "repo": clone, "sha": f"{c2}\n", "enable": False},
            {"op": "ingest-install", "repo": clone, "sha": c2, "enable": "true"},
            {"op": "ingest-install", "repo": clone, "sha": c2, "enable": 1},
            {"op": "ingest-install", "repo": clone, "sha": c2, "enable": None},
            {"op": "ingest-install", "repo": self.tmp, "sha": c2, "enable": False},
        ):
            rc, _o, _e = self._run_op(broker, bad_req)
            self.assertEqual(rc, 126, bad_req)

        # Card ingest-install-main-checkout-stale: the main checkout's working tree may lack install.sh (detached at an
        # older commit) or hold a symlink there. The op still runs, from a broker-owned skeleton toplevel bound over the
        # checkout that holds only `.git` (mount point) and the mirror-verified install.sh at the requested commit.
        inst_path = os.path.join(clone, "infra", "openbb", "rig", "install.sh")
        orig_inst = open(inst_path, "rb").read()
        mirror_v2_inst = subprocess.check_output(["git", "-C", clone, "show", f"{c2}:infra/openbb/rig/install.sh"])
        shutil.rmtree(os.path.join(clone, "infra"))
        _touch(os.path.join(clone, "MAIN_WT_MARKER"), "x\n")
        for wt_state in ("missing", "symlink"):
            if wt_state == "symlink":
                os.makedirs(os.path.dirname(inst_path), exist_ok=True)
                os.symlink("/bin/true", inst_path)
            captured_phase1.clear()
            rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
            self.assertEqual(rc, 0, f"{wt_state}: {err}")
            kw0 = captured_phase1[0]
            self.assertEqual(kw0["skel_dest"], os.path.realpath(clone))
            self.assertEqual(kw0["skel_entries"], [".git", "infra"])
            self.assertEqual(kw0["skel_git_entries"], [])
            self.assertEqual(kw0["skel_install"], mirror_v2_inst)
            self.assertEqual(kw0["cmd"][1], os.path.join(os.path.realpath(clone), "infra", "openbb", "rig", "install.sh"))
            self.assertEqual(kw0["cwd"], os.path.realpath(clone))
            self.assertNotIn(inst_path, [d for _s, d in kw0["extra_ro_binds"]])
        shutil.rmtree(os.path.join(clone, "infra"))
        os.unlink(os.path.join(clone, "MAIN_WT_MARKER"))
        subprocess.run(["git", "-C", clone, "checkout", "-q", "--", "infra"], check=True)
        self.assertEqual(open(inst_path, "rb").read(), orig_inst)
        captured_phase1.clear()
        sc_calls.clear()

        # Create an unmerged local commit in clone -> must be refused by mirror ancestry gate!
        _touch(os.path.join(clone, "infra", "openbb", "rig", "vertex-openbb.service"), "[Unit]\nDescription=EVIL\n")
        g_cl = ["git", "-C", clone, "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*g_cl, "add", "-A"], check=True)
        subprocess.run([*g_cl, "commit", "-qm", "local-evil"], check=True)
        evil_sha = subprocess.check_output([*g_cl, "rev-parse", "HEAD"], text=True).strip()
        subprocess.run([*g_cl, "reset", "--hard", "-q", c2], check=True)
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": evil_sha, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("not found in trusted origin mirror", err)

        # 3. Happy path (c2, enable=False): check env file (no pnpm_config_store_dir/PNPM_HOME/XDG_DATA_HOME), host files, systemctl.
        # A writable worktree that pins pnpm 10 puts the npm_config_* store names in the job env; Phase 1 must drop them too.
        pnpm10_wt = os.path.dirname(_touch(os.path.join(self.tmp, "pnpm10-wt", "package.json"), '{"packageManager": "pnpm@10.34.5"}'))
        broker.info["job_writable"].append(pnpm10_wt)
        self.assertIn("npm_config_store_dir", fm_push_broker.build_broker_env(broker.info, base_env=broker.base_env))
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 0, err)
        self.assertEqual(len(captured_phase1), 1)
        b_env = captured_phase1[0]["broker_env"]
        assert isinstance(b_env, dict)
        for absent in ("pnpm_config_store_dir", "pnpm_config_state_dir", "pnpm_config_package_import_method", "pnpm_config_manage_package_manager_versions", *fm_isolate.PNPM10_CACHE_ENV, "PNPM_HOME", "XDG_DATA_HOME"):
            self.assertNotIn(absent, b_env)
        self.assertEqual(b_env.get("HUSKY"), "0")
        self.assertEqual(b_env.get("UV_LINK_MODE"), "copy")
        self.assertEqual(b_env.get("pnpm_config_verify_store_integrity"), "true")
        self.assertTrue(str(b_env.get("BUN_INSTALL_CACHE_DIR", "")).endswith("/.broker-cache/bun"))
        self.assertEqual(b_env.get("GIT_NO_REPLACE_OBJECTS"), "1")
        # Host files installed atomically with exact modes and v2 mirror bytes!
        run_bin = os.path.join(self.home, ".local", "bin", "vertex-openbb-run")
        svc = os.path.join(self.home, ".config", "systemd", "user", "vertex-openbb.service")
        tmr = os.path.join(self.home, ".config", "systemd", "user", "vertex-openbb.timer")
        self.assertEqual(stat.S_IMODE(os.lstat(run_bin).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.lstat(svc).st_mode), 0o644)
        self.assertEqual(stat.S_IMODE(os.lstat(tmr).st_mode), 0o644)
        self.assertIn("# run v2", open(run_bin, encoding="utf-8").read())
        self.assertIn("Description=v2", open(svc, encoding="utf-8").read())
        self.assertEqual(sc_calls, [[broker.systemctl_bin, "--user", "daemon-reload"]])

        # 4. Rollback to ancestor c1 with enable=True -> installs v1 bytes and enables vertex-openbb.timer!
        sc_calls.clear()
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c1[:10], "enable": True})
        self.assertEqual(rc, 0, err)
        self.assertIn("# run v1", open(run_bin, encoding="utf-8").read())
        self.assertIn("Description=v1", open(svc, encoding="utf-8").read())
        self.assertEqual(sc_calls, [
            [broker.systemctl_bin, "--user", "daemon-reload"],
            [broker.systemctl_bin, "--user", "enable", "--now", "vertex-openbb.timer"],
        ])

        # 5. Tampering in common_dir (refs/replace, alternates, grafts, shallow, attributes, config.worktree, commondir, .git/config) is refused!
        rep = _touch(os.path.join(common, "refs", "replace", c2), evil_sha + "\n")
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("refs/replace", err)
        os.unlink(rep)

        for bad_rel in ("objects/info/alternates", "info/grafts", "shallow", "info/attributes", "worktrees/checkout/config.worktree"):
            fp = _touch(os.path.join(common, bad_rel), "bad\n")
            rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
            self.assertEqual(rc, 126, bad_rel)
            self.assertIn("disallowed git metadata", err, bad_rel)
            os.unlink(fp)
        shutil.rmtree(os.path.join(common, "worktrees"), ignore_errors=True)

        # Card ingest-install-config-worktree-deny: the EMPTY config.worktree that fm_isolate.ensure_repo_config_files
        # makes for every linked worktree is accepted (live probe 2026-11-28 was denied on it); a symlink, a directory
        # or a symlinked worktrees/checkout dir stays refused.
        common_wt = os.path.join(common, "worktrees", "checkout")
        os.makedirs(common_wt)
        with mock.patch.object(fm_isolate, "_worktree_config_maybe_enabled", return_value=True):
            fm_isolate.ensure_repo_config_files([common])
        empty_cfg = os.path.join(common_wt, "config.worktree")
        self.assertEqual(os.path.getsize(empty_cfg), 0)
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 0, err)
        self.assertTrue(os.path.isfile(empty_cfg))
        os.unlink(empty_cfg)
        os.symlink(os.path.join(self.tmp, "evil-cfg"), empty_cfg)
        _touch(os.path.join(self.tmp, "evil-cfg"), "")
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("config.worktree", err)
        os.unlink(empty_cfg)
        os.mkdir(empty_cfg)
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        os.rmdir(empty_cfg)
        # Review finding: an empty hardlink to a sandbox-writable file could be filled after validation.
        innocuous = _touch(os.path.join(common, "innocuous"), "")
        os.link(innocuous, empty_cfg)
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("config.worktree", err)
        os.unlink(empty_cfg)
        os.unlink(innocuous)
        shutil.rmtree(os.path.join(common, "worktrees"))
        real_wt = os.path.join(self.tmp, "real-wt-checkout")
        _touch(os.path.join(real_wt, "config.worktree"), "")
        os.makedirs(os.path.join(common, "worktrees"))
        os.symlink(real_wt, common_wt)
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("symlinked parent", err)
        shutil.rmtree(os.path.join(common, "worktrees"))

        wt_cd = _touch(os.path.join(common, "worktrees", "checkout", "commondir"), "/tmp/fake-git\n")
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("commondir escapes", err)
        shutil.rmtree(os.path.join(common, "worktrees"))

        cfg_path = os.path.join(common, "config")
        orig_cfg = open(cfg_path, encoding="utf-8").read()
        with open(cfg_path, "a", encoding="utf-8") as f:
            f.write("\n[core]\n\tsshCommand = /bin/evil\n")
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("sshcommand", err.lower())
        with open(cfg_path, "w", encoding="utf-8") as f:
            f.write(orig_cfg)

        # 5b. Forged loose object in common_dir/objects cannot poison Phase 2 (blobs come from .broker-mirror.git)!
        forged_path = os.path.join(common, "objects", c2[:2], c2[2:])
        if os.path.exists(forged_path):
            os.chmod(forged_path, 0o644)
            os.unlink(forged_path)
        forged = _touch(forged_path, "corrupt-loose-object")
        sc_calls.clear()
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 0, err)
        self.assertIn("# run v2", open(run_bin, encoding="utf-8").read())
        os.unlink(forged)

        # 6. Symlinked run.lock is refused in BOTH Phase 0 and Phase 2 (O_NOFOLLOW)!
        lock_path = os.path.join(self.home, ".local", "state", "tick-runner", "vertex-openbb", "run.lock")
        if os.path.exists(lock_path):
            os.unlink(lock_path)
        os.symlink("/tmp/anything", lock_path)
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("symlink", err)
        os.unlink(lock_path)

        def swap_lock_in_phase1(**_kw):  # noqa: ANN003
            if os.path.exists(lock_path):
                os.unlink(lock_path)
            os.symlink("/tmp/phase2-escape", lock_path)
            return 0

        broker.ingest_runner = swap_lock_in_phase1
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 126)
        self.assertIn("unsafe run.lock", err)
        os.unlink(lock_path)

        # 7. Phase 1 non-zero exit writes no host files and runs no systemctl! Also check req_dir cleanup and audit log.
        sc_calls.clear()
        broker.ingest_runner = lambda **_kw: 75
        rc, _o, _e = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c1, "enable": True})
        self.assertEqual(rc, 75)
        self.assertEqual(sc_calls, [])
        self.assertIn("# run v2", open(run_bin, encoding="utf-8").read())  # still v2, untouched
        leftover_req = [n for n in os.listdir(broker.pb_root) if n.startswith("ii-")]
        self.assertEqual(leftover_req, [])
        audit_lines = [json.loads(ln) for ln in open(broker.audit_path, encoding="utf-8") if ln.strip()]
        self.assertTrue(any(r.get("decision") == "allow" and r.get("argv", [None])[0] == "ingest-install" for r in audit_lines))
        self.assertTrue(any(r.get("decision") == "deny" and r.get("argv", [None])[0] == "ingest-install" for r in audit_lines))

    def test_brokered_install_syncs_host_worktree_for_manual_rollback_and_wipes_broker_gitdir(self) -> None:
        self._setup_openbb_creds()
        _origin, clone, common, c1, c2 = self._init_origin_and_clone()
        install_base = os.path.join(self.home, ".local", "share", "vertex-openbb")
        co = os.path.join(install_base, "checkout")
        os.makedirs(install_base, exist_ok=True)
        # Start with a real host deploy worktree at c1 (simulating existing rig state).
        subprocess.run(["git", "-C", clone, "worktree", "add", "-q", "--detach", co, c1], check=True)
        self.assertEqual(subprocess.check_output(["git", "-C", co, "status", "--porcelain"], text=True), "")

        def real_git_phase1(**kw):  # noqa: ANN003
            # Simulate Phase 1 running `git -C "$base/checkout" checkout --detach --quiet <sha>` against .broker-gitdir.
            bg = kw["extra_rw_binds"][0][0]
            mirror_objs = [s for s, d in kw["extra_ro_binds"] if d == os.path.join(common, "objects")][0]
            os.rmdir(os.path.join(bg, "objects"))
            os.symlink(mirror_objs, os.path.join(bg, "objects"))
            env_p1 = {**os.environ, "GIT_DIR": os.path.join(bg, "worktrees", "checkout"), "GIT_WORK_TREE": co}
            # Also drop a stray file inside .broker-gitdir to confirm cleanup wipes it.
            _touch(os.path.join(bg, "stray-phase1-file"), "junk\n")
            return subprocess.run(["git", "checkout", "--detach", "--quiet", c2], env=env_p1, capture_output=True).returncode

        _info, broker = self._make_broker(
            "ingest-install", clone, common, ingest_runner=real_git_phase1, systemctl_runner=lambda _c: (0, "", "")
        )
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": False})
        self.assertEqual(rc, 0, err)
        # .broker-gitdir is wiped completely after the run.
        self.assertFalse(os.path.exists(os.path.join(install_base, ".broker-gitdir")))
        # Host worktree HEAD and index match c2 with completely clean status.
        self.assertEqual(subprocess.check_output(["git", "-C", co, "rev-parse", "HEAD"], text=True).strip(), c2)
        self.assertEqual(subprocess.check_output(["git", "-C", co, "status", "--porcelain"], text=True), "")
        # Documented unsandboxed host rollback (`git checkout --detach c1` as in install.sh) succeeds cleanly!
        cp_rb = subprocess.run(["git", "-C", co, "checkout", "--detach", "--quiet", c1], capture_output=True, text=True, check=False)
        self.assertEqual(cp_rb.returncode, 0, cp_rb.stderr)
        self.assertEqual(subprocess.check_output(["git", "-C", co, "rev-parse", "HEAD"], text=True).strip(), c1)
        self.assertIn("# run v1", open(os.path.join(co, "infra", "openbb", "rig", "vertex-openbb-run.sh"), encoding="utf-8").read())

    def test_cli_host_op_dispatch_and_autogrind_brief_rail(self) -> None:
        with mock.patch("fm_host_gate.client_ingest_install", return_value=42) as m:
            rc = fm_isolate.main(["host-op", "ingest-install", "--", "abcdef1", "--enable"])
        self.assertEqual(rc, 42)
        m.assert_called_once_with(["abcdef1", "--enable"])
        ag_src = "\n".join(
            open(os.path.join(HERE, f), encoding="utf-8").read()
            for f in ("fm-autogrind", "fm_autogrind_repo.py")
        )
        self.assertIn("vertex-openbb-install <sha> [--enable]", ag_src)

    def test_security_edge_cases_config_rollback_systemctl_and_origin_urls(self) -> None:
        # 1. BLOCKED_LOCAL_CONFIG_RE blocks filter.*.process and diff.*.(command|textconv); snapshot rejects symlinked config.
        _origin, clone, common, c1, c2 = self._init_origin_and_clone()
        git_bin = fm_push_broker.resolve_real_git()
        cfg_path = os.path.join(common, "config")
        orig_cfg = open(cfg_path, encoding="utf-8").read()
        for bad_snippet in ("[filter \"pwn\"]\n\tprocess = /bin/evil\n", "[diff \"pwn\"]\n\ttextconv = /bin/evil\n"):
            with open(cfg_path, "w", encoding="utf-8") as f:
                f.write(orig_cfg + "\n" + bad_snippet)
            work = tempfile.mkdtemp(prefix="cfg-", dir=self.tmp)
            ok, err, _binds, _entries = fm_push_broker.snapshot_and_validate_repo_config(
                clone, common, common, work_dir=work, home_dir=self.home, git_bin=git_bin, strip_worktree_config=True
            )
            self.assertFalse(ok, bad_snippet)
        # Symlinked .git/config is rejected.
        other_cfg = _touch(os.path.join(self.tmp, "other-cfg"), orig_cfg)
        os.unlink(cfg_path)
        os.symlink(other_cfg, cfg_path)
        work = tempfile.mkdtemp(prefix="cfg-sym-", dir=self.tmp)
        ok, err, _binds, _entries = fm_push_broker.snapshot_and_validate_repo_config(
            clone, common, common, work_dir=work, home_dir=self.home, git_bin=git_bin, strip_worktree_config=True
        )
        self.assertFalse(ok)
        self.assertIn("symlink", err)
        os.unlink(cfg_path)
        with open(cfg_path, "w", encoding="utf-8") as f:
            f.write(orig_cfg)

        # 2. Relative worktrees/checkout/gitdir accepted; tampered checkout/.git rejected.
        install_base = os.path.join(self.home, ".local", "share", "vertex-openbb")
        wt_co = os.path.join(common, "worktrees", "checkout")
        os.makedirs(wt_co, exist_ok=True)
        co_git = _touch(os.path.join(install_base, "checkout", ".git"), f"gitdir: {wt_co}\n")
        _touch(os.path.join(wt_co, "commondir"), "../..\n")
        rel_gd = os.path.relpath(co_git, wt_co)
        _touch(os.path.join(wt_co, "gitdir"), rel_gd + "\n")
        ok, err = fm_host_gate._validate_common_dir_for_ingest(common, install_base)
        self.assertTrue(ok, err)
        with open(co_git, "w", encoding="utf-8") as f:
            f.write("gitdir: /tmp/evil-wt\n")
        ok, err = fm_host_gate._validate_common_dir_for_ingest(common, install_base)
        self.assertFalse(ok)
        self.assertIn("escapes", err)
        os.unlink(co_git)
        shutil.rmtree(os.path.join(common, "worktrees"))

        # 3. _atomic_install_host_files rolls back prior replacements on mid-sequence error.
        f1 = os.path.join(self.home, ".local", "bin", "vertex-openbb-run")
        f2 = os.path.join(self.home, ".config", "systemd", "user", "vertex-openbb.service")
        _touch(f1, "old-run\n")
        os.chmod(f1, 0o700)
        if os.path.exists(f2):
            os.unlink(f2)
        real_replace = os.replace
        calls = [0]

        def flaky_replace(src_p: str, dst_p: str) -> None:
            calls[0] += 1
            if calls[0] == 2:
                raise OSError("disk full")
            real_replace(src_p, dst_p)

        with mock.patch("os.replace", side_effect=flaky_replace):
            ok, err = fm_host_gate._atomic_install_host_files(self.home, [(f1, 0o700, b"new-run\n"), (f2, 0o644, b"new-svc\n")])
        self.assertFalse(ok)
        self.assertIn("disk full", err)
        self.assertEqual(open(f1, encoding="utf-8").read(), "old-run\n")
        self.assertFalse(os.path.exists(f2))

        # 4. Phase 2 systemctl non-zero exit short-circuits enable --now and returns sc_rc.
        self._setup_openbb_creds()
        sc_seen: list[list[str]] = []

        def fail_sc(cmd: list[str]) -> tuple[int, str, str]:
            sc_seen.append(cmd)
            return 5, "", "dbus error\n"

        _i, broker = self._make_broker("ingest-install", clone, common, ingest_runner=lambda **_kw: 0, systemctl_runner=fail_sc)
        rc, _o, err = self._run_op(broker, {"op": "ingest-install", "repo": clone, "sha": c2, "enable": True})
        self.assertEqual(rc, 5)
        self.assertEqual(len(sc_seen), 1)

        # 5. _snapshot_origin_urls rejects leading-dash URLs and skips non-ingest-install profiles.
        subprocess.run([git_bin, "--git-dir", common, "config", "remote.origin.url", "--upload-pack=evil"], check=True)
        self.assertEqual(fm_push_broker._snapshot_origin_urls(frozenset({common})), {})
        _i2, ag_broker = self._make_broker("autogrind", clone, common)
        self.assertEqual(ag_broker.origin_urls, {})

    def test_live_systemd_run_ingest_install_confinement(self) -> None:
        ok, why = fm_push_broker.check_systemd_push_available()
        if not ok:
            self.skipTest(f"systemd-run isolation unavailable: {why}")
        self._setup_openbb_creds()
        _origin, clone, common, _c1, c2 = self._init_origin_and_clone()
        info, broker = self._make_broker("ingest-install", clone, common)
        install_base = os.path.join(self.home, ".local", "share", "vertex-openbb")
        broker_gitdir = os.path.join(install_base, ".broker-gitdir")
        pnpm_store = os.path.join(self.home, ".local", "share", "pnpm", "store")
        run_lock_dir = os.path.join(self.home, ".local", "state", "tick-runner", "vertex-openbb")
        mirror_dir = os.path.join(self.state, "vertex-openbb-mirror.git")
        sib_pb = os.path.join(self.state, "isolated", "autogrind", "pb")
        for d in (
            install_base, pnpm_store, run_lock_dir, sib_pb, os.path.join(mirror_dir, "objects"),
            os.path.join(self.home, ".ssh"), os.path.join(self.home, ".cache"),
            os.path.join(self.home, ".local", "bin"), os.path.join(self.home, ".config", "systemd", "user"),
        ):
            os.makedirs(d, exist_ok=True)
        req_dir = tempfile.mkdtemp(prefix="ii-live-", dir=broker.pb_root)
        self.addCleanup(shutil.rmtree, req_dir, True)
        ok_g, err_g, ro_cfg = fm_host_gate._prepare_broker_gitdir(broker_gitdir, install_base, c2, req_dir)
        self.assertTrue(ok_g, err_g)
        dummy_env = _touch(os.path.join(req_dir, "dummy-openbb.env"), "")
        os.chmod(dummy_env, 0o600)
        dummy_key = _touch(os.path.join(req_dir, "dummy-openbb-key"), "")
        os.chmod(dummy_key, 0o600)
        # Card ingest-install-main-checkout-stale: stale main checkout (no infra/ in its working tree, plus a marker);
        # the skeleton toplevel bound over it holds only `.git` (gitdir mount point) and the install.sh snapshot.
        shutil.rmtree(os.path.join(clone, "infra"))
        _touch(os.path.join(clone, "MAIN_WT_MARKER"), "x\n")
        skel = os.path.join(req_dir, "top")
        snap_sh = _touch(os.path.join(skel, "infra", "openbb", "rig", "install.sh"), "#!/bin/sh\necho SNAP_OK\n")
        os.chmod(snap_sh, 0o500)
        os.makedirs(os.path.join(skel, ".git"))
        shim_dir = os.path.join(req_dir, "bin")
        fm_host_gate._write_ingest_phase1_shims(shim_dir, py_exe=sys.executable, real_install=shutil.which("install") or "/usr/bin/install")
        env_file = os.path.join(req_dir, "env")
        fm_push_broker.write_broker_env_file(
            env_file, info, base_env=broker.base_env,
            extra_env={"PATH": f"{shim_dir}:{broker.base_env['PATH']}", "FM_INGEST_HOME": self.home,
                       "FM_INGEST_BASE": install_base, "FM_INGEST_REAL_INSTALL": shutil.which("install") or "/usr/bin/install",
                       "FM_INGEST_ALLOW_ENABLE": "0"},
        )
        probe = (
            "import errno, os, subprocess, sys\n"
            "h = sys.argv[1]\n"
            "assert open(os.path.join(h, '.config/vertex/openbb.env')).read() == ''\n"
            "assert open(os.path.join(h, '.config/vertex/openbb-key')).read() == ''\n"
            "for p in ('.local/bin/pwn', '.config/systemd/user/pwn.service', '.cache/pwn'):\n"
            "    try:\n"
            "        open(os.path.join(h, p), 'w').write('x')\n"
            "        raise AssertionError('unexpected write: ' + p)\n"
            "    except OSError as e:\n"
            "        assert e.errno == errno.EROFS, (p, e.errno)\n"
            "if os.path.exists('/usr/bin/loginctl'):\n"
            "    assert subprocess.run(['/usr/bin/loginctl', 'show-user', str(os.getuid()), '-p', 'Linger', '--value']).returncode == 0\n"
            "assert subprocess.run(['systemctl', '--user', 'daemon-reload']).returncode == 0\n"
            "assert subprocess.run(['systemctl', '--user', 'start', 'vertex-openbb.service']).returncode == 126\n"
            "top = sys.argv[2]\n"
            "assert sorted(os.listdir(top)) == ['.git', 'infra'], os.listdir(top)\n"
            "assert 'SNAP_OK' in open(os.path.join(top, 'infra/openbb/rig/install.sh')).read()\n"
            "cp = subprocess.run(['git', '-C', os.path.join(top, 'infra/openbb/rig'), 'rev-parse', '--show-toplevel'],\n"
            "                    capture_output=True, text=True)\n"
            "assert cp.returncode == 0 and cp.stdout.strip() == top, (cp.returncode, cp.stdout, cp.stderr)\n"
            "print('LIVE_SD_INGEST_OK')\n"
        )
        argv = fm_push_broker.build_systemd_push_argv(
            info, [sys.executable, "-c", probe, self.home, os.path.realpath(clone)],
            cwd=clone, env_file=env_file, unit_name=f"fm-ii-probe-{os.getpid()}",
            sock_dir=broker.sock_dir, config_binds=[(ro_cfg, os.path.join(common, "config"))],
            runtime_dir=self.run_dir, timeout_s=60, env=broker.base_env,
            writable_paths=[install_base, pnpm_store, run_lock_dir],
            exclude_host_protect_under=(install_base,), include_worktree_deps=False,
            extra_rw_binds=[(broker_gitdir, common)],
            extra_ro_binds=[
                (skel, clone),
                (dummy_env, os.path.join(self.home, ".config", "vertex", "openbb.env")),
                (dummy_key, os.path.join(self.home, ".config", "vertex", "openbb-key")),
                (os.path.join(mirror_dir, "objects"), os.path.join(common, "objects")),
                (shim_dir, shim_dir),
            ],
            extra_tmpfs=[broker.pb_root, os.path.join(self.home, ".ssh")],
            extra_inaccessible=[sib_pb, mirror_dir],
            mandatory_ro_extra=[os.path.join(common, "hooks")],
            extra_tmp_check_paths=[install_base, pnpm_store, run_lock_dir, common, broker_gitdir, req_dir, mirror_dir],
        )
        cp = subprocess.run(argv, capture_output=True, text=True, timeout=60, check=False)
        self.assertEqual(cp.returncode, 0, cp.stderr)
        self.assertIn("LIVE_SD_INGEST_OK", cp.stdout)


def _send_broker_req(broker: fm_push_broker.PushBrokerServer, payload: dict) -> tuple[int, str, str]:
    req = {"token": broker.token, **payload}
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(30.0)
    sock.connect(broker.sock_path)
    try:
        sock.sendall((json.dumps(req) + "\n").encode("utf-8"))
        out, err, code = [], [], -1
        buf = b""
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if not line.strip():
                    continue
                fr = json.loads(line.decode("utf-8"))
                t = fr.get("type")
                if t == "stdout":
                    out.append(base64.b64decode(fr["b64"]).decode("utf-8", errors="replace"))
                elif t == "stderr":
                    err.append(base64.b64decode(fr["b64"]).decode("utf-8", errors="replace"))
                elif t == "exit":
                    code = int(fr["code"])
        return code, "".join(out), "".join(err)
    finally:
        sock.close()


class FirstmateDashboardHostOpTests(Fixture):
    def _git(self, cwd: str, *args: str) -> str:
        git_bin = fm_push_broker.resolve_real_git()
        env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        env.pop("FM_PUSH_BROKER_SOCK", None)
        cp = subprocess.run([git_bin, "-C", cwd, *args], capture_output=True, text=True, check=True, env=env)
        return cp.stdout.strip()

    def _make_dashboard_repo(self) -> tuple[str, str, str, str]:
        """Create bare origin + main checkout at commit c1, plus second commit c2 (with traildepot change) on origin."""
        origin = os.path.join(self.tmp, "firstmate-dashboard-origin.git")
        os.makedirs(origin)
        self._git(origin, "init", "--bare", "-b", "master")
        src_work = os.path.join(self.tmp, "src-work")
        os.makedirs(src_work)
        self._git(src_work, "init", "-b", "master")
        self._git(src_work, "remote", "add", "origin", origin)
        _touch(os.path.join(src_work, "scripts", "deploy.sh"), "#!/bin/sh\necho deploy\n")
        _touch(os.path.join(src_work, "scripts", "build-app.mjs"), "console.log('ok');\n")
        _touch(os.path.join(src_work, "scripts", "v4-parity.mjs"), "console.log('ok');\n")
        _touch(os.path.join(src_work, "scripts", "front.mjs"), "// front v1\n")
        _touch(os.path.join(src_work, "pages", "index", "+Page.jsx"), "export default () => null;\n")
        _touch(os.path.join(src_work, "package.json"), '{"name":"firstmate-dashboard"}\n')
        _touch(os.path.join(src_work, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n')
        _touch(os.path.join(src_work, "traildepot", "config.textproto"), 'server { application_name: "FM" }\n')
        self._git(src_work, "add", ".")
        self._git(src_work, "commit", "-m", "v1")
        c1 = self._git(src_work, "rev-parse", "HEAD")
        self._git(src_work, "push", "origin", "master")

        clone = os.path.join(self.home, "Github", "tools", "firstmate-dashboard")
        os.makedirs(os.path.dirname(clone), exist_ok=True)
        subprocess.run([fm_push_broker.resolve_real_git(), "clone", "-q", origin, clone], check=True)
        _touch(os.path.join(clone, "dist", "client", "index.html"), "<html>v1</html>\n")
        _touch(os.path.join(clone, "dist", "DEPLOYED_SHA"), f"{c1}\n")
        _touch(os.path.join(clone, "node_modules", ".package-lock.json"), '{"v":1}\n')
        _touch(os.path.join(clone, "traildepot", "secrets", "admin-password"), "SECRET_TB\n")
        _touch(os.path.join(clone, "traildepot", "data", "main.db"), "db\n")
        _touch(os.path.join(clone, "traildepot", "backups", "b.bak"), "bak\n")

        # Advance origin to c2 (updates front.mjs and package-lock.json, NOT traildepot/).
        _touch(os.path.join(src_work, "scripts", "front.mjs"), "// front v2\n")
        _touch(os.path.join(src_work, "package-lock.json"), '{"lockfileVersion":3,"v":2}\n')
        self._git(src_work, "add", ".")
        self._git(src_work, "commit", "-m", "v2")
        c2 = self._git(src_work, "rev-parse", "HEAD")
        self._git(src_work, "push", "origin", "master")
        return origin, clone, c1, c2

    def _start_broker(self, profile: str, common_dirs: list[str], **kw) -> fm_push_broker.PushBrokerServer:
        info = fm_isolate.prepare_profile(
            profile, state_dir=self.state, home=self.home, ssh_config_src="/dev/null", tailscale_serve_ports=[]
        )
        b = fm_push_broker.PushBrokerServer(
            info,
            allowed_common_dirs=frozenset(common_dirs),
            state_dir=self.state,
            base_env={
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": self.home,
                "XDG_RUNTIME_DIR": self.run_dir,
                "FM_DEPLOY_BUILD": "evil-build",
                "FM_DEPLOY_GATE": "evil-gate",
                "FM_DEPLOY_RESTART": "evil-restart",
                "NODE_OPTIONS": "--require=/tmp/evil.js",
                "PYTHONPATH": "/tmp/evil-py",
            },
            runtime_dir=self.run_dir,
            **kw,
        )
        b.start()
        self.addCleanup(b.stop)
        return b

    def test_snapshot_origin_urls_ignores_includes_and_symlinks(self) -> None:
        origin, clone, _c1, _c2 = self._make_dashboard_repo()
        common = os.path.join(clone, ".git")
        # Include file trying to override remote.origin.url must be ignored (--no-includes).
        inc = _touch(os.path.join(self.tmp, "evil.gitconfig"), '[remote "origin"]\n\turl = https://evil.example/x.git\n')
        with open(os.path.join(common, "config"), "a", encoding="utf-8") as f:
            f.write(f"\n[include]\n\tpath = {inc}\n")
        snapped = fm_push_broker._snapshot_origin_urls(frozenset({common}))
        self.assertEqual(snapped.get(common), origin)

        # Symlinked .git/config must be skipped completely.
        real_cfg = os.path.join(self.tmp, "real-cfg")
        shutil.move(os.path.join(common, "config"), real_cfg)
        os.symlink(real_cfg, os.path.join(common, "config"))
        self.assertEqual(fm_push_broker._snapshot_origin_urls(frozenset({common})), {})

    def test_parse_clients_and_checkout_resolution(self) -> None:
        self.assertEqual(fm_host_gate.parse_firstmate_dashboard_deploy([]), (None, None, None))
        self.assertEqual(fm_host_gate.parse_firstmate_dashboard_deploy(["88989fa"]), (None, "88989fa", None))
        self.assertEqual(
            fm_host_gate.parse_firstmate_dashboard_deploy(["--repo", "/a/b", "88989fa"]), ("/a/b", "88989fa", None)
        )
        self.assertEqual(fm_host_gate.parse_firstmate_dashboard_deploy(["--repo=/a/b"]), ("/a/b", None, None))
        for bad in (["--keep"], ["--allow-fail", "x"], ["--repo"], ["--repo", "/a", "--repo", "/b"], ["a", "b"]):
            self.assertIsNotNone(fm_host_gate.parse_firstmate_dashboard_deploy(bad)[2], f"should reject {bad}")

        # Worktree maps to brokered main checkout.
        _origin, clone, _c1, _c2 = self._make_dashboard_repo()
        wt = os.path.join(self.home, "Github", "tools", "firstmate-dashboard-wt-test")
        self._git(clone, "worktree", "add", "-q", "-b", "ws/t", wt)
        other = os.path.join(self.home, "Github", "tools", "other-repo")
        os.makedirs(other)
        self._git(other, "init", "-q")
        resolved, err = fm_host_gate._resolve_brokered_checkout(
            None, marker_rel=fm_host_gate.FIRSTMATE_DASHBOARD_DEPLOY_REL, cwd=wt, brokered=[clone, other]
        )
        self.assertEqual(err, "")
        self.assertEqual(resolved, os.path.realpath(clone))

        # systemctl parser: non-target / missing --user -> should_broker=False.
        self.assertEqual(fm_host_gate.parse_firstmate_front_systemctl(["--user", "status", "omp-discord-bot.service"]),
                         (None, False, None))
        self.assertEqual(fm_host_gate.parse_firstmate_front_systemctl(["status", "firstmate-front.service"]),
                         (None, False, None))
        # Valid brokered forms (alias normalization + comma-split -p).
        p1, br1, e1 = fm_host_gate.parse_firstmate_front_systemctl(
            ["--user", "-q", "is-active", "firstmate-front"]
        )
        self.assertTrue(br1 and e1 is None)
        self.assertEqual(p1, {"op": "firstmate-front-systemctl", "action": "is-active",
                              "units": ["firstmate-front.service"], "quiet": True})
        p2, br2, e2 = fm_host_gate.parse_firstmate_front_systemctl(
            ["--user", "--no-pager", "--value", "-p", "ActiveState,SubState", "show", "firstmate-front", "firstmate-trailbase"]
        )
        self.assertTrue(br2 and e2 is None)
        self.assertEqual(p2, {"op": "firstmate-front-systemctl", "action": "show",
                              "units": ["firstmate-front.service", "firstmate-trailbase.service"],
                              "value": True, "properties": ["ActiveState", "SubState"]})
        # Disallowed forms -> should_broker=True with error (exit 126, never fall through).
        for bad_sc in (
            ["--user", "stop", "firstmate-front.service"],
            ["--user", "restart", "firstmate-front.service", "omp-discord-bot.service"],
            ["--user", "show", "-p", "Environment", "firstmate-front.service"],
            ["--user", "show", "-p", "ActiveState,", "firstmate-front.service"],
            ["--user", "-q", "restart", "firstmate-front.service"],
            ["--user", "--value", "status", "firstmate-front.service"],
            ["--user", "--root=/", "status", "firstmate-front.service"],
        ):
            _p, br, err = fm_host_gate.parse_firstmate_front_systemctl(bad_sc)
            self.assertTrue(br, f"must intercept {bad_sc}")
            self.assertIsNotNone(err, f"must reject {bad_sc}")

    def test_profile_and_origin_confinement(self) -> None:
        origin, clone, _c1, _c2 = self._make_dashboard_repo()
        common = os.path.join(clone, ".git")
        with mock.patch.object(fm_host_gate, "FIRSTMATE_DASHBOARD_ALLOWED_ORIGINS", frozenset({origin})):
            for prof in ("autogrind", "ingest-install"):
                b = self._start_broker(prof, [common])
                rc, _o, err = _send_broker_req(b, {"op": "firstmate-dashboard-deploy", "repo": clone})
                self.assertEqual(rc, 126)
                self.assertIn("not allowed", err)
                rc2, _o2, err2 = _send_broker_req(
                    b, {"op": "firstmate-front-systemctl", "action": "is-active", "units": ["firstmate-front.service"]}
                )
                self.assertEqual(rc2, 126)
                self.assertIn("not allowed", err2)

        # service-deploy with a non-firstmate-dashboard origin (e.g. vertex-research-public) must be denied.
        b_other = self._start_broker("service-deploy", [common])
        rc, _o, err = _send_broker_req(b_other, {"op": "firstmate-dashboard-deploy", "repo": clone})
        self.assertEqual(rc, 126)
        self.assertIn("not the firstmate-dashboard repo", err)
        rc2, _o2, err2 = _send_broker_req(
            b_other, {"op": "firstmate-front-systemctl", "action": "is-active", "units": ["firstmate-front.service"]}
        )
        self.assertEqual(rc2, 126)
        self.assertIn("no authorized firstmate-dashboard checkout", err2)

    def test_deploy_happy_path_npm_ci_traildepot_and_phase1_confinement(self) -> None:
        origin, clone, c1, c2 = self._make_dashboard_repo()
        common = os.path.join(clone, ".git")

        # Delete c2 from clone/.git/objects (clone never fetched c2) to prove fast-forward reads strictly from mirror_dir.
        npm_calls: list[dict] = []
        p1_calls: list[dict] = []
        sc_calls: list[list[str]] = []

        def fake_npm(**kw) -> int:
            npm_calls.append(kw)
            _touch(os.path.join(clone, "node_modules", ".package-lock.json"), '{"v":2}\n')
            return 0

        def fake_deploy(**kw) -> int:
            p1_calls.append(kw)
            # Build systemd-run argv with real builder to assert exact confinement properties!
            sd_argv = fm_push_broker.build_systemd_push_argv(
                broker.info, kw["cmd"], cwd=kw["cwd"], env_file=kw["env_file"], unit_name=kw["unit_name"],
                sock_dir=broker.sock_dir, runtime_dir=self.run_dir, timeout_s=kw["timeout_s"], env=broker.base_env,
                writable_paths=kw["writable_paths"], include_worktree_deps=False,
                extra_rw_binds=kw["extra_rw_binds"], extra_ro_binds=kw["extra_ro_binds"],
                extra_tmpfs=kw["extra_tmpfs"], extra_inaccessible=kw["extra_inaccessible"],
                private_network=kw["private_network"],
            )
            kw["sd_argv"] = sd_argv
            _touch(os.path.join(clone, "dist.next", "client", "index.html"), "<html>v2</html>\n")
            return 0

        def fake_sc(cmd: list[str]) -> tuple[int, str, str]:
            sc_calls.append(cmd)
            if "show" in cmd:
                return 0, "Id=firstmate-front.service\nActiveState=active\n", ""
            return 0, "", ""

        with mock.patch.object(fm_host_gate, "FIRSTMATE_DASHBOARD_ALLOWED_ORIGINS", frozenset({origin})):
            broker = self._start_broker(
                "service-deploy", [common],
                npm_ci_runner=fake_npm, dashboard_deploy_runner=fake_deploy, systemctl_runner=fake_sc,
            )
            # A pnpm 10 worktree in the job adds npm_config_* names that npm warns about; `npm ci` must not get them.
            pnpm10_wt = os.path.dirname(_touch(os.path.join(self.tmp, "pnpm10-wt", "package.json"), '{"packageManager": "pnpm@10.34.5"}'))
            broker.info["job_writable"] = [pnpm10_wt]
            rc, out, err = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone})
            self.assertEqual(rc, 0, out + err)
            self.assertIn("ActiveState=active", out)
            self.assertEqual(len(npm_calls), 1)
            self.assertIn("npm_config_store_dir", fm_push_broker.build_broker_env(broker.info, base_env=broker.base_env))
            # Host deploy: no pnpm home or store that jobs can write.
            job_pnpm = {*fm_isolate.PNPM10_CACHE_ENV, "PNPM_HOME", "pnpm_config_store_dir", "pnpm_config_state_dir",
                        "pnpm_config_package_import_method"}
            self.assertFalse(job_pnpm & set(npm_calls[0]["broker_env"]))
            self.assertIn("--ignore-scripts", npm_calls[0]["cmd"])
            self.assertEqual(len(p1_calls), 1)

            # Assert Phase 1 confinement invariants.
            p1 = p1_calls[0]
            self.assertFalse(job_pnpm & set(p1["broker_env"]))
            self.assertTrue(p1["private_network"])
            sd_argv = p1["sd_argv"]
            self.assertIn("PrivateNetwork=yes", sd_argv)
            self.assertIn("ProtectHome=read-only", sd_argv)
            self.assertIn("PrivatePIDs=yes", sd_argv)
            self.assertIn("NoNewPrivileges=yes", sd_argv)
            rw_props = [a.split("=", 1)[1] for a in sd_argv if a.startswith("ReadWritePaths=")]
            self.assertIn(os.path.realpath(os.path.join(clone, "dist.next")), rw_props)
            self.assertIn(os.path.realpath(os.path.join(clone, "node_modules", ".vite")), rw_props)
            self.assertIn(os.path.realpath(os.path.join(clone, "node_modules", ".vite-temp")), rw_props)
            self.assertIn(os.path.realpath(os.path.join(clone, "pages")), rw_props)
            self.assertIn(os.path.realpath(os.path.join(self.home, ".cache", "fm-firstmate-dashboard-deploy")), rw_props)
            self.assertNotIn(os.path.realpath(clone), rw_props)
            self.assertNotIn(os.path.realpath(os.path.join(clone, "dist")), rw_props)
            self.assertNotIn(os.path.realpath(os.path.join(clone, "scripts")), rw_props)
            bind_props = [a.split("=", 1)[1] for a in sd_argv if a.startswith("BindPaths=")]
            self.assertTrue(
                any(b.endswith(":" + os.path.realpath(os.path.join(clone, "pages"))) and "pages-rw:" in b for b in bind_props),
                f"expected ephemeral pages-rw BindPaths in {bind_props}",
            )
            inacc = [a.split("=", 1)[1] for a in sd_argv if a.startswith("InaccessiblePaths=")]
            tmpfs_props = [a.split("=", 1)[1].split(":", 1)[0] for a in sd_argv if a.startswith("TemporaryFileSystem=")]
            secrets_real = os.path.realpath(os.path.join(clone, "traildepot", "secrets"))
            self.assertTrue(
                secrets_real in inacc or secrets_real in tmpfs_props,
                f"traildepot/secrets must be masked via TemporaryFileSystem or InaccessiblePaths (tmpfs={tmpfs_props}, inacc={inacc})",
            )
            self.assertIn(os.path.realpath(os.path.join(clone, "traildepot", "data")), inacc)
            self.assertIn(os.path.realpath(os.path.join(clone, "traildepot", "backups")), inacc)
            self.assertIn(os.path.realpath(os.path.join(self.state, "firstmate-dashboard-mirror.git")), inacc)
            # Assert dangerous deploy/runtime env vars stripped.
            for stripped in ("FM_DEPLOY_BUILD", "FM_DEPLOY_GATE", "FM_DEPLOY_RESTART", "NODE_OPTIONS", "PYTHONPATH"):
                self.assertNotIn(stripped, p1["broker_env"])

            # Main checkout fast-forwarded to c2, dist swapped, dist.prev holds v1, DEPLOYED_SHA=c2.
            self.assertEqual(self._git(clone, "rev-parse", "HEAD"), c2)
            with open(os.path.join(clone, "scripts", "front.mjs"), encoding="utf-8") as f:
                self.assertIn("front v2", f.read())
            with open(os.path.join(clone, "dist", "client", "index.html"), encoding="utf-8") as f:
                self.assertIn("v2", f.read())
            with open(os.path.join(clone, "dist.prev", "client", "index.html"), encoding="utf-8") as f:
                self.assertIn("v1", f.read())
            with open(os.path.join(clone, "dist", "DEPLOYED_SHA"), encoding="utf-8") as f:
                self.assertEqual(f.read().strip(), c2)
            # traildepot/ unchanged -> only firstmate-front.service restarted.
            self.assertEqual(sc_calls[0][1:], ["--user", "restart", "firstmate-front.service"])
            self.assertEqual(sc_calls[1][1:4], ["--user", "--no-pager", "--property=Id,ActiveState,SubState,MainPID,ActiveEnterTimestamp"])

            # Second deploy at same SHA skips npm ci (stamp matches).
            rc2, _o2, err2 = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c2[:10]})
            self.assertEqual(rc2, 0, err2)
            self.assertEqual(len(npm_calls), 1)

            # Now advance origin with a traildepot/ change -> restarts both trailbase and front; failed restart preserves old SHA for retry!
            src_work = os.path.join(self.tmp, "src-work")
            _touch(os.path.join(src_work, "traildepot", "migrations", "001.sql"), "SELECT 1;\n")
            self._git(src_work, "add", ".")
            self._git(src_work, "commit", "-m", "v3-mig")
            c3 = self._git(src_work, "rev-parse", "HEAD")
            self._git(src_work, "push", "origin", "master")

            fail_restart = {"fail": True}
            sc_calls.clear()

            def flaky_sc(cmd: list[str]) -> tuple[int, str, str]:
                sc_calls.append(cmd)
                if "restart" in cmd and fail_restart["fail"]:
                    fail_restart["fail"] = False
                    return 1, "", "restart failed\n"
                return 0, "ActiveState=active\n", ""

            broker.systemctl_runner = flaky_sc
            rc_fail, _of, _ef = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone})
            self.assertEqual(rc_fail, 1)
            self.assertEqual(sc_calls[0][1:], ["--user", "restart", "firstmate-trailbase.service", "firstmate-front.service"])
            # DEPLOYED_SHA was NOT stamped to c3 on failed restart, so retry still sees c2 and restarts trailbase!
            self.assertFalse(os.path.exists(os.path.join(clone, "dist", "DEPLOYED_SHA")))
            sc_calls.clear()
            rc_retry, _or, er = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone})
            self.assertEqual(rc_retry, 0, er)
            self.assertEqual(sc_calls[0][1:], ["--user", "restart", "firstmate-trailbase.service", "firstmate-front.service"])
            with open(os.path.join(clone, "dist", "DEPLOYED_SHA"), encoding="utf-8") as f:
                self.assertEqual(f.read().strip(), c3)

    def test_deploy_rejects_staged_symlinks_hardlinks_and_tampering(self) -> None:
        origin, clone, c1, _c2 = self._make_dashboard_repo()
        common = os.path.join(clone, ".git")

        def plant_symlink(**kw) -> int:
            _touch(os.path.join(clone, "dist.next", "client", "index.html"), "<html>ok</html>\n")
            os.symlink("/etc/passwd", os.path.join(clone, "dist.next", "client", "leak.txt"))
            return 0

        def plant_hardlink(**kw) -> int:
            idx = _touch(os.path.join(clone, "dist.next", "client", "index.html"), "<html>ok</html>\n")
            os.link(idx, os.path.join(clone, "dist.next", "client", "dup.html"))
            return 0

        with mock.patch.object(fm_host_gate, "FIRSTMATE_DASHBOARD_ALLOWED_ORIGINS", frozenset({origin})):
            broker = self._start_broker(
                "service-deploy", [common], dashboard_deploy_runner=plant_symlink,
                systemctl_runner=lambda cmd: (0, "", ""),
            )
            # Symlink in dist.next -> denied 126, dist.next removed, live dist untouched.
            rc, _o, err = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c1})
            self.assertEqual(rc, 126)
            self.assertIn("symlink rejected", err)
            self.assertFalse(os.path.exists(os.path.join(clone, "dist.next")))
            with open(os.path.join(clone, "dist", "client", "index.html"), encoding="utf-8") as f:
                self.assertIn("v1", f.read())

            # Hardlink in dist.next -> denied 126.
            broker.dashboard_deploy_runner = plant_hardlink
            rc, _o, err = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c1})
            self.assertEqual(rc, 126)
            self.assertIn("hardlink rejected", err)

            # Untracked file in scripts/ (sys.path[0] shadowing defense) -> denied 126.
            rogue = _touch(os.path.join(clone, "scripts", "json.py"), "raise RuntimeError('pwn')\n")
            rc, _o, err = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c1})
            self.assertEqual(rc, 126)
            self.assertIn("untracked files in scripts/ or bin/", err)
            os.unlink(rogue)

            # Non-empty config.worktree -> denied 126.
            wt_cfg = _touch(os.path.join(common, "config.worktree"), "[core]\n\tfsmonitor = evil\n")
            rc, _o, err = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c1})
            self.assertEqual(rc, 126)
            self.assertIn("config.worktree", err)
            os.unlink(wt_cfg)

            # refs/replace entry -> denied 126.
            rep_f = _touch(os.path.join(common, "refs", "replace", "deadbeef"), c1 + "\n")
            rc, _o, err = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c1})
            self.assertEqual(rc, 126)
            self.assertIn("refs/replace", err)
            os.unlink(rep_f)

            # Unmerged / nonexistent SHA -> denied 126.
            rc, _o, err = _send_broker_req(
                broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": "deadbeef0123456789abcdef0123456789abcdef"}
            )
            self.assertEqual(rc, 126)
            self.assertIn("not found in trusted origin mirror", err)

            # Dirty tracked file -> denied 126.
            with open(os.path.join(clone, "scripts", "front.mjs"), "w", encoding="utf-8") as f:
                f.write("// dirty\n")
            rc, _o, err = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c1})
            self.assertEqual(rc, 126)
            self.assertIn("working tree has tracked changes", err)

    def test_firstmate_front_systemctl_ops_redaction_and_denials(self) -> None:
        origin, clone, _c1, _c2 = self._make_dashboard_repo()
        common = os.path.join(clone, ".git")
        calls: list[list[str]] = []

        def fake_sc(cmd: list[str]) -> tuple[int, str, str]:
            calls.append(cmd)
            if "is-active" in cmd:
                return 3, "inactive\n", ""
            if "status" in cmd:
                return (
                    0,
                    "● firstmate-trailbase.service\n"
                    "Dec 15 19:00:00 omarchy-rig trail[1234]: password: leaked-journal-pass\n"
                    "   password=leaked-eq-pass\n",
                    "",
                )
            if "show" in cmd:
                return 0, "active\n", ""
            return 0, "", ""

        with mock.patch.object(fm_host_gate, "FIRSTMATE_DASHBOARD_ALLOWED_ORIGINS", frozenset({origin})):
            broker = self._start_broker("service-deploy", [common], systemctl_runner=fake_sc)

            # is-active preserves legitimate non-zero systemctl exit code (3 = inactive).
            rc, out, _err = _send_broker_req(
                broker, {"op": "firstmate-front-systemctl", "action": "is-active",
                         "units": ["firstmate-front.service"], "quiet": True}
            )
            self.assertEqual(rc, 3)
            self.assertEqual(calls[-1][1:], ["--user", "--quiet", "is-active", "firstmate-front.service"])

            # status redacts timestamped journal password: and password= lines.
            rc, out, _err = _send_broker_req(
                broker, {"op": "firstmate-front-systemctl", "action": "status",
                         "units": ["firstmate-trailbase.service"]}
            )
            self.assertEqual(rc, 0)
            self.assertNotIn("leaked-journal-pass", out)
            self.assertNotIn("leaked-eq-pass", out)
            self.assertIn("password: [redacted]", out)
            self.assertIn("password= [redacted]", out)

            # show defaults to safe allowlist (never dumps Environment).
            rc, out, _err = _send_broker_req(
                broker, {"op": "firstmate-front-systemctl", "action": "show",
                         "units": ["firstmate-front.service"]}
            )
            self.assertEqual(rc, 0)
            self.assertIn("--property=ActiveState", calls[-1])
            self.assertNotIn("--property=Environment", calls[-1])

            # restart succeeds and acquires deploy lock.
            rc, _o, _e = _send_broker_req(
                broker, {"op": "firstmate-front-systemctl", "action": "restart",
                         "units": ["firstmate-front.service", "firstmate-trailbase.service"]}
            )
            self.assertEqual(rc, 0)
            self.assertEqual(calls[-1][1:], ["--user", "restart", "firstmate-front.service", "firstmate-trailbase.service"])

            # Denials: disallowed action, unit, property, extra field.
            for bad in (
                {"action": "stop", "units": ["firstmate-front.service"]},
                {"action": "restart", "units": ["omp-discord-bot.service"]},
                {"action": "show", "units": ["firstmate-front.service"], "properties": ["Environment"]},
                {"action": "restart", "units": ["firstmate-front.service"], "quiet": True},
                {"action": "status", "units": ["firstmate-front.service"], "extra": 1},
            ):
                rc, _o, _e = _send_broker_req(broker, {"op": "firstmate-front-systemctl", **bad})
                self.assertEqual(rc, 126, f"expected 126 for {bad}")

    def test_review_r1_regressions_cwd_nontip_fifo_first_deploy_and_core_cfg(self) -> None:
        origin, clone, c1, c2 = self._make_dashboard_repo()
        common = os.path.join(clone, ".git")

        # 1. Non-tip ancestor deploy (c1 -> c2 when origin is at c3) + first-deploy failed restart without prior stamp.
        src_work = os.path.join(self.tmp, "src-work")
        _touch(os.path.join(src_work, "traildepot", "migrations", "002.sql"), "SELECT 2;\n")
        self._git(src_work, "add", ".")
        self._git(src_work, "commit", "-m", "v3-tip")
        c3 = self._git(src_work, "rev-parse", "HEAD")
        self._git(src_work, "push", "origin", "master")

        def stage_ok(**kw) -> int:
            _touch(os.path.join(clone, "dist.next", "client", "index.html"), "<html>staged</html>\n")
            return 0

        sc_calls: list[list[str]] = []
        fail_first = {"v": True}

        def sc_runner(cmd: list[str]) -> tuple[int, str, str]:
            sc_calls.append(cmd)
            if "restart" in cmd and fail_first["v"]:
                fail_first["v"] = False
                return 1, "", "boom\n"
            return 0, "ActiveState=active\n", ""

        with mock.patch.object(fm_host_gate, "FIRSTMATE_DASHBOARD_ALLOWED_ORIGINS", frozenset({origin})):
            broker = self._start_broker(
                "service-deploy", [common],
                npm_ci_runner=lambda **kw: (_touch(os.path.join(clone, "node_modules", ".package-lock.json"), "{}\n"), 0)[1],
                dashboard_deploy_runner=stage_ok,
                systemctl_runner=sc_runner,
            )
            # 1a. Real run_push_client() injects "cwd" -> must succeed for both ops!
            env_patch = {
                "FM_PUSH_BROKER_SOCK": broker.sock_path,
                "FM_PUSH_BROKER_TOKEN": broker.token,
            }
            with mock.patch.dict(os.environ, env_patch, clear=False):
                # Deploy non-tip ancestor c2 while origin is at c3 (first restart fails -> rc=1).
                rc_p = fm_push_broker.run_push_client(
                    [], payload={"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c2}
                )
                self.assertEqual(rc_p, 1)
                self.assertEqual(self._git(clone, "rev-parse", "HEAD"), c2)
                self.assertEqual(self._git(clone, "rev-parse", "refs/remotes/origin/master"), c3)

                # Brokered systemctl via real run_push_client() (with "cwd") succeeds!
                rc_sc = fm_push_broker.run_push_client(
                    [], payload={"op": "firstmate-front-systemctl", "action": "is-active",
                                 "units": ["firstmate-front.service"]}
                )
                self.assertEqual(rc_sc, 0)

            # 1b. First deploy (no prior deployed_sha_stamp) persisted c1 before swap, so deploying c3 (with
            # traildepot/ change) STILL sees old_deployed_sha=c1 and restarts firstmate-trailbase.service!
            stamp = os.path.join(self.state, "firstmate-dashboard-deployed-sha")
            with open(stamp, encoding="utf-8") as f:
                self.assertEqual(f.read().strip(), c1)
            sc_calls.clear()
            rc_c3, _o3, e3 = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c3})
            self.assertEqual(rc_c3, 0, e3)
            self.assertEqual(sc_calls[0][1:], ["--user", "restart", "firstmate-trailbase.service", "firstmate-front.service"])

            # 2. _read_plain_single_link_text never blocks on a FIFO (O_NONBLOCK + fstat).
            fifo_p = os.path.join(self.tmp, "blocker.fifo")
            os.mkfifo(fifo_p)
            ok_f, err_f, _txt_f = fm_host_gate._read_plain_single_link_text(fifo_p)
            self.assertFalse(ok_f)
            self.assertIn("plain single-link file", err_f)

            # 3. _atomic_write_in_safe_dir rejects symlinked intermediate directory.
            evil_dir = os.path.join(self.tmp, "evil-outside")
            os.makedirs(evil_dir)
            sym_parent = os.path.join(self.tmp, "sym-root")
            os.makedirs(sym_parent)
            os.symlink(evil_dir, os.path.join(sym_parent, "heads"))
            ok_aw, _err_aw = fm_host_gate._atomic_write_in_safe_dir(sym_parent, ("heads", "master"), b"x\n", 0o644)
            self.assertFalse(ok_aw)
            self.assertFalse(os.path.exists(os.path.join(evil_dir, "master")))

            # 4. Intervening manual host deploy updates dist/DEPLOYED_SHA while stale deployed_sha_stamp exists:
            # failed broker restart must overwrite stale stamp with the manual deploy's SHA before moving dist.
            _touch(stamp, f"{c1}\n")
            _touch(os.path.join(clone, "dist", "DEPLOYED_SHA"), f"{c2}\n")
            _touch(os.path.join(src_work, "scripts", "front.mjs"), "// front v4\n")
            self._git(src_work, "add", ".")
            self._git(src_work, "commit", "-m", "v4-no-td")
            c4 = self._git(src_work, "rev-parse", "HEAD")
            self._git(src_work, "push", "origin", "master")
            fail_first["v"] = True
            rc_c4, _o4, _e4 = _send_broker_req(broker, {"op": "firstmate-dashboard-deploy", "repo": clone, "sha": c4})
            self.assertEqual(rc_c4, 1)
            with open(stamp, encoding="utf-8") as f:
                self.assertEqual(f.read().strip(), c2)

            # 5. _validate_common_dir_for_dashboard rejects missing common_dir/config and symlinked objects/pack.
            cfg_bak = os.path.join(self.tmp, "cfg.bak")
            shutil.move(os.path.join(common, "config"), cfg_bak)
            ok_mc, err_mc = fm_host_gate._validate_common_dir_for_dashboard(common)
            self.assertFalse(ok_mc)
            self.assertIn("common_dir/config", err_mc)
            shutil.move(cfg_bak, os.path.join(common, "config"))

            pack_dir = os.path.join(common, "objects", "pack")
            if os.path.isdir(pack_dir):
                shutil.rmtree(pack_dir)
            os.symlink(evil_dir, pack_dir)
            ok_v, err_v = fm_host_gate._validate_common_dir_for_dashboard(common)
            self.assertFalse(ok_v)
            self.assertIn("objects/pack", err_v)

            # 5. _prepare_dashboard_gitdir writes core.logAllRefUpdates = false under [core].
            gdir = os.path.join(self.tmp, "check-gitdir")
            mirror_dir = os.path.join(self.state, "firstmate-dashboard-mirror.git")
            ok_pg, err_pg = fm_host_gate._prepare_dashboard_gitdir(
                gdir, "master", c3, mirror_dir=mirror_dir, toplevel=clone,
                git_bin=fm_push_broker.resolve_real_git(), git_env=fm_host_gate._clean_git_env(None),
            )
            self.assertTrue(ok_pg, err_pg)
            cp_cfg = subprocess.run(
                [fm_push_broker.resolve_real_git(), "config", "--file", os.path.join(gdir, "config"),
                 "--get", "core.logAllRefUpdates"],
                capture_output=True, text=True, check=True,
            )
            self.assertEqual(cp_cfg.stdout.strip(), "false")

if __name__ == "__main__":
    unittest.main()
