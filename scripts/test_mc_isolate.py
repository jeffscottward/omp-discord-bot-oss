#!/usr/bin/env python3
"""Tests for autogrind runtime capability isolation (card autogrind-job-capability-limits).

Verifies:
  - Profile resolution (auto/off/autogrind/service-deploy) for autogrind briefs, sweep hand-offs,
    🤖 labels, released service-deploy cards, and manual spawns.
  - SSH config sanitization (strips RemoteVPS/exec-node/IBKR/broker blocks, prepends deny block,
    hashes stripped HostNames with SHA-256 without storing plaintext IPs, preserves git/code aliases).
  - Filesystem masking list (blocked SSH keys, ~/.ssh/config.* backups,     ~/.config/vertex/* fail-closed with agent-viewer.env allowlisted).
  - Adversarial shim bypass checks (ssh/scp/sftp/rsync -F, -i, -J, -o, -e, direct IP).
  - End-to-end execution via env-shim fallback and live bwrap mount namespace (when available).
  - mc-spawn integration (dry-run writes nothing, queue/resume propagation, herdr --env args & spawned.jsonl).

Run: python3 scripts/test_mc_isolate.py
"""

from __future__ import annotations

import atexit
import contextlib
import hashlib
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest import mock
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import mc_isolate  # noqa: E402
import mc_push_broker  # noqa: E402


def _clean_host_env(**overrides: str) -> dict[str, str]:
    """Copy os.environ without active isolation vars so tests work even inside an isolated pane."""
    env = dict(os.environ)
    for k in list(env.keys()):
        if k.startswith(("MC_ISOLATE_", "MC_PUSH_BROKER_")) or k in (
            "MC_AUTOGRIND_ISOLATED",
            "MC_CAPABILITY_PROFILE",
            "MC_GH_TOKEN_FILE",
            "GH_TOKEN",
            "GITHUB_TOKEN",
        ):
            env.pop(k, None)
    if "HOME" in overrides:
        for k in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "GH_CONFIG_DIR"):
            env.pop(k, None)
        # Keep fake-home tests hermetic on both live desktop hosts (/run/user/<uid>/bus) and inside bwrap.
        env["DBUS_SESSION_BUS_ADDRESS"] = mc_isolate.DBUS_DISABLED_ADDRESS
    env.update(overrides)
    return env

SAMPLE_IP = "198.51.100.42"
SAMPLE_EXEC_IP = "203.0.113.77"
SAMPLE_SSH_CONFIG = f"""
Host gitlab-rig
  HostName 127.0.0.1
  Port 2222
  User git
  IdentityFile ~/.ssh/id_ed25519_gitlab_rig
  IdentitiesOnly yes

Host github-liftgpt
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_ed25519_github_liftgpt
  IdentitiesOnly yes

Host omarchy-mac
  HostName 100.64.0.10
  User owner
  IdentityFile ~/.ssh/id_ed25519_teleport
  IdentitiesOnly yes

Host remotevps
  HostName {SAMPLE_IP}
  User root
  IdentityFile ~/.ssh/id_ed25519_remotevps
  IdentitiesOnly yes

Host remotevps-ibkrmon-bridge
  HostName {SAMPLE_IP}
  User ibkrmon
  IdentityFile ~/.ssh/ibkr_monitor_bridge
  IdentitiesOnly yes

Host remotevps-ibkrmon-2fa
  HostName {SAMPLE_IP}
  User ibkrmon
  IdentityFile ~/.ssh/ibkr_monitor_2fa
  IdentitiesOnly yes

Host exec-node-prod
  HostName {SAMPLE_EXEC_IP}
  User exec
  IdentityFile ~/.ssh/id_ed25519_exec_node
  IdentitiesOnly yes
"""


def _make_fake_home(root: str) -> str:
    home = os.path.join(root, "home")
    ssh = os.path.join(home, ".ssh")
    vdir = os.path.join(home, ".config", "vertex")
    cdir = os.path.join(home, ".config", "broker-cli")
    ibdir = os.path.join(home, ".config", "ibkr-gateway")
    lbin = os.path.join(home, ".local", "bin")
    for d in (ssh, vdir, cdir, ibdir, lbin):
        os.makedirs(d, exist_ok=True)
    with open(os.path.join(ssh, "config"), "w", encoding="utf-8") as f:
        f.write(SAMPLE_SSH_CONFIG)
    for name, body in (
        ("config.bak.remotevps-20261008", "Host remotevps\n  HostName 198.51.100.42\n"),
        ("config.pre-teleport-123", "Host remotevps\n"),
        ("id_ed25519_remotevps", "PRIVATE-REMOTEVPS-KEY"),
        ("id_ed25519_remotevps.pub", "ssh-ed25519 AAA-remotevps"),
        ("ibkr_monitor_bridge", "PRIVATE-IBKR-BRIDGE"),
        ("ibkr_monitor_2fa", "PRIVATE-IBKR-2FA"),
        ("vertex_engine_status_ed25519", "PRIVATE-ENGINE-KEY"),
        ("id_ed25519_exec_node", "PRIVATE-EXEC-NODE"),
        ("id_ed25519_gitlab_rig", "PRIVATE-GITLAB-KEY"),
        ("id_ed25519_github_liftgpt", "PRIVATE-GITHUB-KEY"),
        ("id_ed25519_teleport", "PRIVATE-TELEPORT-KEY"),
    ):
        with open(os.path.join(ssh, name), "w", encoding="utf-8") as f:
            f.write(body)
    with open(os.path.join(home, ".config", "vertex-autopilot-agent-key"), "w", encoding="utf-8") as f:
        f.write("SECRET-AUTOPILOT")
    os.makedirs(os.path.join(home, ".config", "omp-discord"), exist_ok=True)
    for name in ("shortcut-key", "shortcut-setup", "shortcut-login", "shortcut-key.bak-1", "shortcut-key~",
                 ".shortcut-key.swp", "radio.env", "radio.env.bak-20261101", "config.json", "bot.env", "kit.env",
                 "shortcut-keyring", "radio.envrc"):
        with open(os.path.join(home, ".config", "omp-discord", name), "w", encoding="utf-8") as f:
            f.write("{}" if name.endswith(".json") else f"SECRET-{name}")
    os.makedirs(os.path.join(home, ".config", "omp-discord", "shortcut-key.bak.d"), exist_ok=True)
    os.makedirs(os.path.join(home, ".config", "omp-notify"), exist_ok=True)
    for name in ("ntfy.json", "ntfy.json.bak-1", "ntfy.json~", "ntfy.jsonl", "config.json"):
        with open(os.path.join(home, ".config", "omp-notify", name), "w", encoding="utf-8") as f:
            f.write("{}")
    with open(os.path.join(vdir, "agent-viewer.env"), "w", encoding="utf-8") as f:
        f.write("VERTEX_URL=https://vertex.example\n")
    for name in ("nautilus-worker-own-key", "autopilot-agent-key", "openbb.env", "broker-arm-token"):
        with open(os.path.join(vdir, name), "w", encoding="utf-8") as f:
            f.write(f"SECRET-{name}")
    with open(os.path.join(cdir, "session"), "w", encoding="utf-8") as f:
        f.write("BROKER-SESSION-TOKEN")
    with open(os.path.join(ibdir, "credentials.json"), "w", encoding="utf-8") as f:
        f.write('{"token":"ibkr"}')
    return home


class ResolveProfileTests(unittest.TestCase):
    def test_manual_spawn_defaults_off(self):
        self.assertEqual(
            mc_isolate.resolve_profile("auto", card={"id": "x", "risk": "code"}, task_path="/tmp/x-task.md", label="fix x", env={}),
            "off",
        )

    def test_autogrind_brief_and_label_and_handoff_isolate(self):
        self.assertEqual(
            mc_isolate.resolve_profile("auto", card={"id": "x", "risk": "code"}, task_path="/tmp/x-autogrind.md", env={}),
            "autogrind",
        )
        self.assertEqual(
            mc_isolate.resolve_profile("auto", card={"id": "x"}, task_path="/tmp/x.md", label="🤖 fix x", env={}),
            "autogrind",
        )
        self.assertEqual(
            mc_isolate.resolve_profile("auto", card={"id": "x"}, task_path="/tmp/x.md", handoff="sweep", env={}),
            "autogrind",
        )
        self.assertEqual(
            mc_isolate.resolve_profile("auto", card={"id": "x"}, task_path="/tmp/x.md", env={"MC_AUTOGRIND_ISOLATE": "1"}),
            "autogrind",
        )

    def test_service_deploy_card_resolves_service_deploy_profile(self):
        card = {"id": "v", "risk": "service-deploy", "autostart": "1"}
        # Card bwrap-elevated-profile-release-store: risk alone, or fields without the host record, stay autogrind.
        self.assertEqual(mc_isolate.resolve_profile("auto", card={"id": "v", "risk": "service-deploy"},
                                                    task_path="/tmp/v-autogrind.md", env={}), "autogrind")
        with mock.patch("mc_release_store.is_released", return_value=False):
            self.assertEqual(mc_isolate.resolve_profile("auto", card=card, task_path="/tmp/v-autogrind.md", env={}), "autogrind")
        with mock.patch("mc_release_store.is_released", return_value=True):
            self.assertEqual(mc_isolate.resolve_profile("auto", card=card, task_path="/tmp/v-autogrind.md", env={}),
                             "service-deploy")

    def test_explicit_override_wins(self):
        self.assertEqual(
            mc_isolate.resolve_profile("off", card={"id": "x"}, task_path="/tmp/x-autogrind.md", label="🤖 x", env={}),
            "off",
        )
        self.assertEqual(
            mc_isolate.resolve_profile("autogrind", card={"id": "x", "risk": "service-deploy"}, task_path="/tmp/x.md", env={}),
            "autogrind",
        )
        with self.assertRaises(ValueError):
            mc_isolate.resolve_profile("bogus")


class SanitizeSshAndMaskingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-iso-unit-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = _make_fake_home(self.tmp)

    def test_autogrind_strips_all_remotevps_exec_ibkr_blocks_and_preserves_git(self):
        san = mc_isolate.sanitize_ssh_config(SAMPLE_SSH_CONFIG, "autogrind", home=self.home)
        cfg = san["config"]
        self.assertIn("Host gitlab-rig", cfg)
        self.assertIn("Host github-liftgpt", cfg)
        # Owner decision 2026-12-10 (card fm-isolate-allow-omarchy-mac): omarchy-mac and teleport key are allowed.
        self.assertIn("Host omarchy-mac\n", cfg)
        self.assertIn("100.64.0.10", cfg)
        self.assertIn("id_ed25519_teleport", cfg)
        self.assertIn("blocked-by-autogrind-isolation.invalid", cfg)
        self.assertNotIn(SAMPLE_IP, cfg)
        self.assertNotIn(SAMPLE_EXEC_IP, cfg)
        self.assertNotIn("id_ed25519_remotevps", cfg)
        self.assertNotIn("ibkr_monitor_bridge", cfg)
        self.assertNotIn("id_ed25519_exec_node", cfg)
        self.assertEqual(len(san["stripped_hosts"]), 4)
        self.assertNotIn(hashlib.sha256(b"100.64.0.10").hexdigest(), san["blocked_host_hashes"])
        self.assertNotIn(os.path.join(self.home, ".ssh", "id_ed25519_teleport"), san["blocked_identity_files"])
        h_qvps = hashlib.sha256(SAMPLE_IP.encode()).hexdigest()
        h_exec = hashlib.sha256(SAMPLE_EXEC_IP.encode()).hexdigest()
        self.assertIn(h_qvps, san["blocked_host_hashes"])
        self.assertIn(h_exec, san["blocked_host_hashes"])
        self.assertIn(os.path.join(self.home, ".ssh", "id_ed25519_remotevps"), san["blocked_identity_files"])
        self.assertIn(os.path.join(self.home, ".ssh", "id_ed25519_exec_node"), san["blocked_identity_files"])

    def test_service_deploy_keeps_remotevps_and_strips_ibkr_and_exec_node(self):
        san = mc_isolate.sanitize_ssh_config(SAMPLE_SSH_CONFIG, "service-deploy", home=self.home)
        self.assertIn("Host omarchy-mac\n", san["config"])
        self.assertNotIn("*omarchy-mac*", san["config"].splitlines()[1])
        cfg = san["config"]
        self.assertIn("Host remotevps\n", cfg)
        self.assertIn("id_ed25519_remotevps", cfg)
        self.assertNotIn("ibkr_monitor_bridge", cfg)
        self.assertNotIn("ibkr_monitor_2fa", cfg)
        self.assertNotIn("id_ed25519_exec_node", cfg)
        self.assertNotIn(SAMPLE_EXEC_IP, cfg)
        h_qvps = hashlib.sha256(SAMPLE_IP.encode()).hexdigest()
        h_exec = hashlib.sha256(SAMPLE_EXEC_IP.encode()).hexdigest()
        # Shared remotevps IP kept for service-deploy; exec-node IP stays hashed-blocked.
        self.assertNotIn(h_qvps, san["blocked_host_hashes"])
        self.assertIn(h_exec, san["blocked_host_hashes"])

    def test_keyrings_dir_masked_in_every_profile_and_broker(self):
        kdir = os.path.join(self.home, ".local", "share", "keyrings")
        os.makedirs(kdir, exist_ok=True)
        with open(os.path.join(kdir, "Default_keyring.keyring"), "w") as f:
            f.write("x")
        for prof in ("autogrind", "service-deploy", "ingest-install"):
            _, dirs = mc_isolate.collect_masked_paths(self.home, prof)
            self.assertIn(kdir, dirs, prof)
        _, dirs = mc_isolate.collect_masked_paths(self.home, "off")
        self.assertNotIn(kdir, dirs)
        from unittest import mock
        with mock.patch.object(mc_isolate, "build_isolation_spec", return_value={"masked_files": []}), \
                mock.patch.object(mc_push_broker, "_get_isolate_mod", return_value=mc_isolate):
            paths = mc_push_broker.collect_broker_inaccessible_paths({}, home=self.home, runtime_dir="")
        self.assertIn(kdir, paths)

    def test_collect_masked_paths_fail_closed_vertex_and_allowlists_viewer(self):
        san = mc_isolate.sanitize_ssh_config(SAMPLE_SSH_CONFIG, "autogrind", home=self.home)
        files, dirs = mc_isolate.collect_masked_paths(
            self.home, "autogrind", extra_identity_files=san["blocked_identity_files"]
        )
        fset, dset = set(files), set(dirs)
        for must_hide in (
            ".ssh/id_ed25519_remotevps",
            ".ssh/ibkr_monitor_bridge",
            ".ssh/ibkr_monitor_2fa",
            ".ssh/vertex_engine_status_ed25519",
            ".ssh/id_ed25519_exec_node",
            ".ssh/config.bak.remotevps-20261008",
            ".ssh/config.pre-teleport-123",
            ".config/vertex-autopilot-agent-key",
            ".config/vertex/nautilus-worker-own-key",
            ".config/vertex/autopilot-agent-key",
            ".config/vertex/openbb.env",
            ".config/vertex/broker-arm-token",
            ".config/omp-discord/shortcut-key",
            ".config/omp-discord/shortcut-setup",
            ".config/omp-discord/shortcut-login",
            ".config/omp-discord/shortcut-key.bak-1",
            ".config/omp-discord/radio.env",
            ".config/omp-discord/radio.env.bak-20261101",
            ".config/omp-discord/shortcut-key~",
            ".config/omp-discord/.shortcut-key.swp",
            ".config/omp-discord/bot.env",
            ".config/omp-notify/ntfy.json",
            ".config/omp-notify/ntfy.json.bak-1",
            ".config/omp-notify/ntfy.json~",
        ):
            self.assertIn(os.path.join(self.home, must_hide), fset, must_hide)
        for must_keep in (
            ".ssh/id_ed25519_gitlab_rig",
            ".ssh/id_ed25519_github_liftgpt",
            ".config/vertex/agent-viewer.env",
            ".config/omp-discord/config.json",
            ".config/omp-discord/shortcut-keyring",
            ".config/omp-discord/radio.envrc",
            ".config/omp-discord/kit.env",
            ".config/omp-notify/ntfy.jsonl",
            ".config/omp-notify/config.json",
        ):
            self.assertNotIn(os.path.join(self.home, must_keep), fset, must_keep)
        self.assertNotIn(os.path.join(self.home, ".ssh", "id_ed25519_teleport"), fset)
        self.assertIn(os.path.join(self.home, ".config", "broker-cli"), dset)
        self.assertIn(os.path.join(self.home, ".config", "omp-discord", "shortcut-key.bak.d"), dset)
        self.assertIn(os.path.join(self.home, ".config", "ibkr-gateway"), dset)

    def test_service_deploy_keeps_remotevps_key_but_masks_broker_and_ibkr(self):
        san = mc_isolate.sanitize_ssh_config(SAMPLE_SSH_CONFIG, "service-deploy", home=self.home)
        files, dirs = mc_isolate.collect_masked_paths(
            self.home, "service-deploy", extra_identity_files=san["blocked_identity_files"]
        )
        fset = set(files)
        self.assertNotIn(os.path.join(self.home, ".ssh", "id_ed25519_remotevps"), fset)
        self.assertNotIn(os.path.join(self.home, ".ssh", "id_ed25519_teleport"), fset)
        self.assertIn(os.path.join(self.home, ".ssh", "ibkr_monitor_bridge"), fset)
        self.assertIn(os.path.join(self.home, ".ssh", "vertex_engine_status_ed25519"), fset)
        self.assertIn(os.path.join(self.home, ".config", "vertex", "broker-arm-token"), fset)
        self.assertIn(os.path.join(self.home, ".config", "broker-cli"), set(dirs))


class ShimArgsTests(unittest.TestCase):
    def setUp(self):
        self.cfg = "/tmp/fake-isolated-ssh-config"
        self.hashes = {
            hashlib.sha256(SAMPLE_IP.encode()).hexdigest(),
            hashlib.sha256(SAMPLE_EXEC_IP.encode()).hexdigest(),
        }

    def check(self, tool, argv, profile="autogrind"):
        return mc_isolate.check_ssh_like_args(
            tool, argv, profile=profile, ssh_config=self.cfg, blocked_hashes=self.hashes
        )

    def test_blocks_remotevps_exec_ibkr_ip_and_bypass_flags(self):
        blocked_cases = [
            ("ssh", ["remotevps", "uptime"]),
            ("ssh", ["root@remotevps"]),
            ("ssh", ["ssh://root@remotevps:22"]),
            ("ssh", [f"root@{SAMPLE_IP}", "id"]),
            ("ssh", [f"exec@{SAMPLE_EXEC_IP}"]),
            ("ssh", ["remotevps-ibkrmon-bridge"]),
            ("ssh", ["exec-node-prod"]),
            ("ssh", ["-F", os.path.expanduser("~/.ssh/config"), "gitlab-rig"]),
            ("ssh", ["-F~/.ssh/config", "gitlab-rig"]),
            ("ssh", ["-i", "~/.ssh/id_ed25519_remotevps", "gitlab-rig"]),
            ("ssh", ["-i~/.ssh/ibkr_monitor_bridge", "gitlab-rig"]),
            ("ssh", ["-J", "remotevps", "gitlab-rig"]),
            ("ssh", ["-o", "ProxyJump=root@remotevps", "gitlab-rig"]),
            ("ssh", ["-o", "IdentityFile=~/.ssh/id_ed25519_remotevps", "gitlab-rig"]),
            ("ssh", ["-o", f"HostName={SAMPLE_IP}", "gitlab-rig"]),
            ("ssh", ["-o", f"ProxyCommand=nc {SAMPLE_IP} 22", "gitlab-rig"]),
            ("ssh", ["-o", "Include=~/.ssh/config", "gitlab-rig"]),
            ("ssh", ["-oInclude=/etc/ssh/ssh_config", "gitlab-rig"]),
            ("scp", ["remotevps:/etc/hosts", "."]),
            ("scp", ["local.txt", f"root@{SAMPLE_IP}:/tmp/"]),
            ("scp", ["-F", "/home/u/.ssh/config", "a", "gitlab-rig:/tmp/"]),
            ("sftp", ["root@remotevps"]),
            ("sftp", [f"root@{SAMPLE_EXEC_IP}"]),
            ("rsync", ["-avz", "./", "root@remotevps:/srv/"]),
            ("rsync", ["-avz", "./", f"root@{SAMPLE_IP}:/srv/"]),
            ("rsync", ["-e", "/usr/bin/ssh -F ~/.ssh/config", "./", "gitlab-rig:/tmp/"]),
            ("rsync", ["-e", "env /usr/bin/ssh -F ~/.ssh/config", "./", "gitlab-rig:/tmp/"]),
            ("rsync", ["-e", "/tmp/isolated-fake/ssh", "./", "gitlab-rig:/tmp/"]),
            ("rsync", ["-e", "ssh -J remotevps", "./", "gitlab-rig:/tmp/"]),
            ("rsync", ["-e", f"ssh -o HostName={SAMPLE_IP}", "./", "gitlab-rig:/tmp/"]),
            ("rsync", ["--rsh=ssh -i ~/.ssh/id_ed25519_remotevps", "./", "gitlab-rig:/tmp/"]),
        ]
        for tool, argv in blocked_cases:
            ok, why, _ = self.check(tool, argv)
            self.assertFalse(ok, f"expected blocked: {tool} {argv}")
            self.assertTrue(why)

    def test_allows_code_and_host_targets(self):
        ok, _, rewritten = self.check("ssh", ["gitlab-rig", "git-upload-pack", "repo.git"])
        self.assertTrue(ok)
        self.assertEqual(rewritten[:2], ["-F", self.cfg])
        ok, _, _ = self.check("ssh", ["-p", "22", "gitlab-rig", "echo", "remotevps"])  # remote cmd arg, not host
        self.assertTrue(ok)
        ok, _, _ = self.check("scp", ["report.pdf", "gitlab-rig:/tmp/"])
        self.assertTrue(ok)
        ok, _, _ = self.check("rsync", ["-avz", "./out/", "gitlab-rig:/tmp/out/"])
        self.assertTrue(ok)
        ok, _, _ = self.check("rsync", ["-e", "ssh -p 2222", "./out/", "gitlab-rig:/tmp/out/"])
        self.assertTrue(ok)

    def test_mac_aliases_and_key_allowed_in_every_profile(self):
        # Owner decision 2026-12-10 (card fm-isolate-allow-omarchy-mac): Mac SSH/SCP/rsync allowed for dual-machine work.
        for profile in ("autogrind", "service-deploy", "ingest-install"):
            for tool, argv in (
                ("ssh", ["omarchy-mac", "true"]),
                ("ssh", ["owner@mac-dev"]),
                ("ssh", ["macbook"]),
                ("ssh", ["-J", "omarchy-mac", "gitlab-rig"]),
                ("ssh", ["-i", "~/.ssh/id_ed25519_teleport", "gitlab-rig"]),
                ("scp", ["report.pdf", "omarchy-mac:/tmp/"]),
                ("rsync", ["-avz", "./out/", "omarchy-mac:/tmp/out/"]),
            ):
                ok, why, _ = self.check(tool, argv, profile=profile)
                self.assertTrue(ok, f"{profile}: expected allowed: {tool} {argv} (blocked: {why})")

    def test_service_deploy_allows_remotevps_blocks_ibkr(self):
        ok, _, _ = self.check("ssh", ["remotevps", "systemctl", "status", "vertex-web"], profile="service-deploy")
        self.assertTrue(ok)
        ok, _, _ = self.check("ssh", ["remotevps-ibkrmon-bridge"], profile="service-deploy")
        self.assertFalse(ok)
        ok, _, _ = self.check("ssh", ["-i", "~/.ssh/ibkr_monitor_bridge", "remotevps"], profile="service-deploy")
        self.assertFalse(ok)


class IngestInstallProfileTests(unittest.TestCase):
    """Card fm-isolate-rig-ingest-profile (owner 2026-11-26): the rig OpenBB ingest install sandbox."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-iso-ingest-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = _make_fake_home(self.tmp)
        vdir = os.path.join(self.home, ".config", "vertex")
        for name in ("openbb-key", "openbb.env.bak-20261122", "market-notes.env"):
            with open(os.path.join(vdir, name), "w", encoding="utf-8") as f:
                f.write(f"SECRET-{name}")
        self.vdir = vdir

    @mock.patch("mc_release_store.is_released", return_value=True)  # host record present; the fields decide below
    def test_risk_ingest_install_resolves_profile_only_for_auto_starts(self, _rec):
        card = {"id": "i", "risk": "ingest-install", "autostart": "1"}
        # Security review: without the card's own autostart FIELD (a tag does not count) it stays autogrind.
        for unreleased in ({"id": "i", "risk": "ingest-install"}, {"id": "i", "risk": "ingest-install", "tags": ["autostart"]},
                           {"id": "i", "risk": "ingest-install", "autostart": "0"}):
            self.assertEqual(mc_isolate.resolve_profile("auto", card=unreleased, task_path="/tmp/i-autogrind.md", env={}),
                             "autogrind", unreleased)
        self.assertEqual(mc_isolate.resolve_profile("auto", card=card, task_path="/tmp/i-autogrind.md", env={}), "ingest-install")
        self.assertEqual(mc_isolate.resolve_profile("auto", card=card, task_path="/tmp/i.md", label="🤖 i", env={}), "ingest-install")
        self.assertEqual(mc_isolate.resolve_profile("auto", card=card, task_path="/tmp/i.md", label="install", env={}), "off")
        self.assertEqual(mc_isolate.resolve_profile("ingest-install", card={"id": "i"}, env={}), "ingest-install")
        # Other risks keep their profiles.
        self.assertEqual(mc_isolate.resolve_profile("auto", card={"id": "r", "risk": "research"}, task_path="/tmp/r-autogrind.md", env={}), "autogrind")
        self.assertIn("ingest-install", mc_isolate.PROFILES)

    @mock.patch("mc_release_store.is_released", return_value=True)  # host record present; the fields decide below
    def test_resume_profile_drops_stale_elevated_profiles(self, _rec):
        rel = {"id": "i", "risk": "ingest-install", "autostart": "1"}
        self.assertEqual(mc_isolate.resume_profile("ingest-install", rel), "ingest-install")
        self.assertEqual(mc_isolate.resume_profile("ingest-install", {**rel, "autostart": ""}), "autogrind")
        self.assertEqual(mc_isolate.resume_profile("ingest-install", {**rel, "risk": "code"}), "autogrind")
        self.assertEqual(mc_isolate.resume_profile("service-deploy", {"risk": "service-deploy", "autostart": "1"}), "service-deploy")
        self.assertEqual(mc_isolate.resume_profile("service-deploy", {"risk": "service-deploy"}), "autogrind")
        self.assertEqual(mc_isolate.resume_profile("service-deploy", {"risk": "code"}), "autogrind")
        self.assertEqual(mc_isolate.resume_profile("autogrind", rel), "autogrind")
        self.assertEqual(mc_isolate.resume_profile("off", rel), "off")
        self.assertEqual(mc_isolate.profile_for_card({"risk": "ingest-install", "autostart": " 1 "}), "ingest-install")

    def test_ssh_config_keeps_remotevps_and_strips_ibkr_exec(self):
        san = mc_isolate.sanitize_ssh_config(SAMPLE_SSH_CONFIG, "ingest-install", home=self.home)
        cfg = san["config"]
        self.assertIn("Host remotevps\n", cfg)
        self.assertIn("id_ed25519_remotevps", cfg)
        for gone in ("ibkr_monitor_bridge", "ibkr_monitor_2fa", "id_ed25519_exec_node", SAMPLE_EXEC_IP):
            self.assertNotIn(gone, cfg)
        self.assertIn("(profile: ingest-install)", cfg)

    def test_masks_everything_but_viewer_and_openbb_files(self):
        san = mc_isolate.sanitize_ssh_config(SAMPLE_SSH_CONFIG, "ingest-install", home=self.home)
        files, dirs = mc_isolate.collect_masked_paths(self.home, "ingest-install", extra_identity_files=san["blocked_identity_files"])
        fset = set(files)
        for keep in ("openbb.env", "openbb-key", "agent-viewer.env"):
            self.assertNotIn(os.path.join(self.vdir, keep), fset, keep)
        for hide in ("openbb.env.bak-20261122", "market-notes.env", "nautilus-worker-own-key", "autopilot-agent-key", "broker-arm-token"):
            self.assertIn(os.path.join(self.vdir, hide), fset, hide)
        for hide in (".ssh/ibkr_monitor_bridge", ".ssh/id_ed25519_exec_node", ".ssh/vertex_engine_status_ed25519",
                     ".ssh/config.bak.remotevps-20261008", ".config/vertex-autopilot-agent-key"):
            self.assertIn(os.path.join(self.home, hide), fset, hide)
        self.assertNotIn(os.path.join(self.home, ".ssh", "id_ed25519_remotevps"), fset)
        self.assertIn(os.path.join(self.home, ".config", "broker-cli"), set(dirs))
        self.assertIn(os.path.join(self.home, ".config", "ibkr-gateway"), set(dirs))
        # The autogrind and service-deploy profiles still mask the OpenBB files.
        for prof in ("autogrind", "service-deploy"):
            pf, _ = mc_isolate.collect_masked_paths(self.home, prof)
            self.assertIn(os.path.join(self.vdir, "openbb-key"), set(pf), prof)
            self.assertIn(os.path.join(self.vdir, "openbb.env"), set(pf), prof)

    def test_symlinked_openbb_key_stays_masked(self):
        key = os.path.join(self.vdir, "openbb-key")
        os.remove(key)
        os.symlink(os.path.join(self.vdir, "broker-arm-token"), key)
        files, _ = mc_isolate.collect_masked_paths(self.home, "ingest-install")
        self.assertIn(key, set(files))
        self.assertNotIn(key, mc_isolate.visible_profile_files(self.home, "ingest-install"))

    def test_hardlinked_openbb_key_stays_masked(self):
        key = os.path.join(self.vdir, "openbb-key")
        os.remove(key)
        os.link(os.path.join(self.vdir, "broker-arm-token"), key)
        files, _ = mc_isolate.collect_masked_paths(self.home, "ingest-install")
        self.assertIn(key, set(files))
        self.assertIn(os.path.join(self.vdir, "broker-arm-token"), set(files))

    def test_visible_openbb_files_are_bound_read_only(self):
        info = mc_isolate.prepare_profile("ingest-install", state_dir=os.path.join(self.tmp, "st"), home=self.home, dry_run=True)
        spec = mc_isolate.build_isolation_spec(info, env={"PATH": "/usr/bin"})
        ro = {dest for _src, dest in spec["ro_binds"]}
        for name in ("openbb.env", "openbb-key"):
            self.assertIn(os.path.realpath(os.path.join(self.vdir, name)), ro, name)
        auto = mc_isolate.prepare_profile("autogrind", state_dir=os.path.join(self.tmp, "st"), home=self.home, dry_run=True)
        self.assertEqual(mc_isolate.visible_profile_files(self.home, "autogrind"), [])
        self.assertIn(os.path.join(self.vdir, "openbb-key"), auto["masked_files"])

    def test_trading_clis_stay_disabled_and_shim_scope(self):
        tools = set(mc_isolate.disabled_tools_for("ingest-install"))
        self.assertTrue(set(mc_isolate.DISABLED_TOOLS_AUTOGRIND_EXTRA) <= tools)
        hashes = {hashlib.sha256(SAMPLE_EXEC_IP.encode()).hexdigest()}
        chk = lambda argv: mc_isolate.check_ssh_like_args(  # noqa: E731
            "ssh", argv, profile="ingest-install", ssh_config="/tmp/fake-cfg", blocked_hashes=hashes)[0]
        self.assertTrue(chk(["remotevps", "cat", "/srv/DEPLOYED_SHA"]))
        self.assertFalse(chk(["remotevps-ibkrmon-bridge"]))
        self.assertFalse(chk(["exec-node-prod"]))
        self.assertFalse(chk([f"exec@{SAMPLE_EXEC_IP}"]))
        self.assertFalse(chk(["-i", "~/.ssh/ibkr_monitor_bridge", "remotevps"]))

    def test_bwrap_shows_openbb_files_and_hides_the_rest(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        state = os.path.join(self.tmp, "state")
        info = mc_isolate.prepare_profile("ingest-install", state_dir=state, home=self.home)
        env = _clean_host_env(HOME=self.home, MC_ISOLATE_ALLOWED_REPO=self.tmp)
        run = lambda *a: subprocess.run([info["launcher"], "--", *a], capture_output=True, text=True, env=env)  # noqa: E731
        p = run("cat", os.path.join(self.vdir, "openbb-key"))
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("SECRET-openbb-key", p.stdout)
        self.assertNotEqual(run("cat", os.path.join(self.vdir, "market-notes.env")).returncode, 0)
        self.assertNotEqual(run("cat", os.path.join(self.home, ".ssh", "ibkr_monitor_bridge")).returncode, 0)
        self.assertEqual(run("cat", os.path.join(self.home, ".ssh", "id_ed25519_remotevps")).returncode, 0)
        # Read-only: neither an in-place write nor a rename-replace changes the key.
        self.assertNotEqual(run("sh", "-c", f"echo x >> {shlex.quote(os.path.join(self.vdir, 'openbb-key'))}").returncode, 0)
        self.assertNotEqual(run("mv", os.path.join(self.vdir, "market-notes.env"), os.path.join(self.vdir, "openbb-key")).returncode, 0)
        with open(os.path.join(self.vdir, "openbb-key"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "SECRET-openbb-key")


class PrepareAndExecTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-iso-exec-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = _make_fake_home(self.tmp)
        self.state = os.path.join(self.tmp, "state")

    def test_dry_run_writes_nothing_and_real_prepare_is_idempotent(self):
        info_dry = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home, dry_run=True)
        self.assertTrue(info_dry["active"])
        self.assertFalse(os.path.exists(self.state))

        info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home, dry_run=False)
        self.assertTrue(os.path.isfile(info["ssh_config"]))
        self.assertTrue(os.path.isfile(info["blocked_hosts"]))
        self.assertEqual(os.stat(info["ssh_config"]).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(info["blocked_empty"]).st_mode & 0o777, 0o000)
        with open(info["blocked_hosts"], encoding="utf-8") as f:
            hashes_txt = f.read()
        self.assertNotIn(SAMPLE_IP, hashes_txt)
        self.assertIn(hashlib.sha256(SAMPLE_IP.encode()).hexdigest(), hashes_txt)

        ino_before = os.stat(info["ssh_config"]).st_ino
        mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home, dry_run=False)
        self.assertEqual(os.stat(info["ssh_config"]).st_ino, ino_before)

    def test_herdr_env_args_scrubs_broker_and_prepends_shims(self):
        info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        args = mc_isolate.herdr_env_args(
            info,
            base_env={
                "PATH": "/usr/bin:/bin",
                "SSH_AUTH_SOCK": "/tmp/agent.sock",
                "IBKR_LIVE_KEY": "secret",
                "CUSTOM_BROKER_TOKEN": "secret",
                "SAFE_VAR": "keep",
            },
        )
        kv = dict(args[i + 1].split("=", 1) for i in range(0, len(args), 2))
        self.assertEqual(kv["MC_AUTOGRIND_ISOLATED"], "1")
        self.assertEqual(kv["MC_CAPABILITY_PROFILE"], "autogrind")
        self.assertEqual(kv["MC_ISOLATED_SSH_CONFIG"], info["ssh_config"])
        self.assertEqual(kv["MC_ISOLATE_EXEC"], info["launcher"])
        self.assertTrue(kv["PATH"].startswith(info["bin_dir"] + ":"))
        self.assertEqual(kv["SSH_AUTH_SOCK"], "")
        self.assertEqual(kv["IBKR_LIVE_KEY"], "")
        self.assertEqual(kv["CUSTOM_BROKER_TOKEN"], "")
        self.assertEqual(kv["IBKR_PASSWORD"], "")
        self.assertNotIn("SAFE_VAR", kv)

    def test_exec_env_shim_fallback_blocks_ssh_and_scrubs_env(self):
        info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        env = _clean_host_env(
            MC_ISOLATE_NO_BWRAP="1",
            IBKR_PASSWORD="secret",
            ALPACA_API_KEY="secret",
            VERTEX_AGENT_WRITE_KEY="secret",
            SSH_AUTH_SOCK="/tmp/fake.sock",
        )
        p_ssh = subprocess.run([info["launcher"], "--", "ssh", "remotevps", "true"], capture_output=True, text=True, env=env)
        self.assertEqual(p_ssh.returncode, 126)
        self.assertIn("blocked", p_ssh.stderr)

        p_ip = subprocess.run([info["launcher"], "--", "ssh", f"root@{SAMPLE_IP}", "true"], capture_output=True, text=True, env=env)
        self.assertEqual(p_ip.returncode, 126)


        p_env = subprocess.run(
            [info["launcher"], "--", "sh", "-c", 'printf "%s|%s|%s|%s|%s" "$MC_ISOLATE_BACKEND" "${IBKR_PASSWORD:-}" "${ALPACA_API_KEY:-}" "${VERTEX_AGENT_WRITE_KEY:-}" "${SSH_AUTH_SOCK:-}"'],
            capture_output=True, text=True, env=env,
        )
        self.assertEqual(p_env.returncode, 0)
        self.assertEqual(p_env.stdout, "env-shim||||")

    def test_exec_bwrap_masks_credentials_when_bwrap_available(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        env = _clean_host_env(HOME=self.home, IBKR_PASSWORD="secret", MC_ISOLATE_ALLOWED_REPO=self.tmp)

        # Backend is bwrap and blocked files cannot be read even bypassing PATH
        p_key = subprocess.run(
            [info["launcher"], "--", "cat", os.path.join(self.home, ".ssh", "id_ed25519_remotevps")],
            capture_output=True, text=True, env=env,
        )
        self.assertNotEqual(p_key.returncode, 0)

        p_vkey = subprocess.run(
            [info["launcher"], "--", "cat", os.path.join(self.home, ".config", "vertex", "nautilus-worker-own-key")],
            capture_output=True, text=True, env=env,
        )
        self.assertNotEqual(p_vkey.returncode, 0)

        p_broker_dir = subprocess.run(
            [info["launcher"], "--", "ls", "-A", os.path.join(self.home, ".config", "broker-cli")],
            capture_output=True, text=True, env=env,
        )
        self.assertEqual(p_broker_dir.returncode, 0)
        self.assertEqual(p_broker_dir.stdout.strip(), "")

        # Allowlisted read-only viewer stays readable
        p_viewer = subprocess.run(
            [info["launcher"], "--", "cat", os.path.join(self.home, ".config", "vertex", "agent-viewer.env")],
            capture_output=True, text=True, env=env,
        )
        self.assertEqual(p_viewer.returncode, 0)
        self.assertIn("VERTEX_URL=", p_viewer.stdout)

        # Even raw /usr/bin/ssh reading <home>/.ssh/config sees the bind-mounted sanitized config (deny block).
        # Note: OpenSSH uses getpwuid().pw_dir rather than $HOME when -F is omitted, so pass the bind-mounted path.
        if os.path.isfile("/usr/bin/ssh"):
            p_raw = subprocess.run(
                [info["launcher"], "--", "/usr/bin/ssh", "-F", os.path.join(self.home, ".ssh", "config"), "-G", "remotevps"],
                capture_output=True, text=True, env=env,
            )
            self.assertEqual(p_raw.returncode, 0)
            self.assertIn("hostname blocked-by-autogrind-isolation.invalid", p_raw.stdout)
            self.assertIn("proxycommand false", p_raw.stdout)

            p_git = subprocess.run(
                [info["launcher"], "--", "/usr/bin/ssh", "-F", os.path.join(self.home, ".ssh", "config"), "-G", "gitlab-rig"],
                capture_output=True, text=True, env=env,
            )
            self.assertEqual(p_git.returncode, 0)
            self.assertIn("port 2222", p_git.stdout)

        # Profile dir is read-only inside bwrap (cannot tamper with shims or blocked_hosts.sha256)
        p_tamper = subprocess.run(
            [info["launcher"], "--", "sh", "-c", f'echo pwn > "{info["blocked_hosts"]}"'],
            capture_output=True, text=True, env=env,
        )
        self.assertNotEqual(p_tamper.returncode, 0)


        # Nested invocation with MC_ISOLATE_ACTIVE=1 and matching profile passes through without EROFS/rewriting
        p_nested = subprocess.run(
            [info["launcher"], "--", info["launcher"], "--", "sh", "-c", 'printf "%s:%s" "$MC_ISOLATE_ACTIVE" "$MC_CAPABILITY_PROFILE"'],
            capture_output=True, text=True, env=env,
        )
        self.assertEqual(p_nested.returncode, 0, p_nested.stderr)
        self.assertEqual(p_nested.stdout, "1:autogrind")

        # Live bwrap session exposes per-session push broker socket/token, unsets ALLOWED_REPO, and cleans socket on exit.
        p_broker_env = subprocess.run(
            [info["launcher"], "--", "sh", "-c", 'printf "%s|%s|%s" "${MC_PUSH_BROKER_SOCK:-}" "${#MC_PUSH_BROKER_TOKEN}" "${MC_ISOLATE_ALLOWED_REPO:-}"'],
            capture_output=True, text=True, env=env,
        )
        self.assertEqual(p_broker_env.returncode, 0, p_broker_env.stderr)
        sock_reported, tok_len, leaked_allowed = p_broker_env.stdout.split("|", 2)
        self.assertTrue(sock_reported.endswith("/p.sock"), sock_reported)
        self.assertEqual(tok_len, "64")
        self.assertEqual(leaked_allowed, "")
        self.assertFalse(os.path.exists(sock_reported), "broker socket should be cleaned up on bwrap exit")

        # Child inside bwrap must inherit default SIGINT disposition (not SIG_IGN).
        p_sigint = subprocess.run(
            [info["launcher"], "--", sys.executable, "-c", "import signal; print(int(signal.getsignal(signal.SIGINT) == signal.SIG_IGN))"],
            capture_output=True, text=True, env=env,
        )
        self.assertEqual(p_sigint.returncode, 0, p_sigint.stderr)
        self.assertEqual(p_sigint.stdout.strip(), "0")

    def test_netns_setup_error_never_starts_the_job(self):
        # Card bwrap-loopback-filter: any error while the network filter is set up kills bwrap before the block fd
        # closes, so the job command never runs (EOF on --block-fd would release it unfiltered).
        from unittest import mock

        import mc_netns

        if not mc_isolate.bwrap_available() or not mc_netns.pasta_available():
            self.skipTest("bwrap/pasta unavailable in this environment")
        mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        env = _clean_host_env(HOME=self.home, MC_ISOLATE_ALLOWED_REPO=self.tmp)
        marker = f"/dev/shm/mc-netns-failclosed-{os.getpid()}"
        self.addCleanup(lambda: os.path.exists(marker) and os.unlink(marker))
        cmd = ["sh", "-c", f": > {marker}"]
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(mc_netns, "setup", side_effect=ValueError("boom")):
                rc = mc_isolate.exec_isolated("autogrind", cmd, state_dir=self.state, home=self.home)
            self.assertEqual(rc, 126)
            self.assertFalse(os.path.exists(marker), "job ran although the network filter failed")
            # Positive control: with a working filter the same command runs.
            self.assertEqual(mc_isolate.exec_isolated("autogrind", cmd, state_dir=self.state, home=self.home), 0)
        self.assertTrue(os.path.exists(marker))

    def test_browser_relay_reaches_the_sandbox_only_on_its_live_port(self):
        # Card sandbox-relay-port-stale: the live relay port answers and OMP finds it; an endpoint file for another
        # program's port opens nothing, also not over IPv6.
        import socket

        import mc_netns
        from test_mc_relay_forwarder import FakeRelay, add_endpoint

        if not mc_isolate.bwrap_available() or not mc_netns.pasta_available():
            self.skipTest("bwrap/pasta unavailable in this environment")
        relay = FakeRelay(self.home)
        self.addCleanup(relay.kill)
        blocked = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(blocked.close)
        blocked_port = blocked.getsockname()[1]
        add_endpoint(self.home, os.getpid(), blocked_port)  # newer than the file of the relay
        info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        probe = """
import http.client, os, sys
relay, blocked = int(sys.argv[1]), int(sys.argv[2])
d = os.path.expanduser("~/.omp/browser-relay/endpoints")
print(os.listdir(d))
os.kill(1, 0)  # the check of OMP: the process of the endpoint file exists
try: open(os.path.join(d, f"1-{blocked}"), "w")
except OSError as e: print("read-only", e.errno)
for host, port, path in (("127.0.0.1", relay, "/json/version"), ("127.0.0.1", relay, "/ext"),
                         ("127.0.0.1", blocked, "/"), ("::1", relay, "/json/version"), ("127.0.0.1", 9224, "/")):
    try:
        c = http.client.HTTPConnection(host, port, timeout=5)
        c.request("GET", path)
        r = c.getresponse()
        print(r.status, r.read().decode())
    except (OSError, http.client.HTTPException) as e: print("closed")
"""
        env = _clean_host_env(HOME=self.home, MC_ISOLATE_ALLOWED_REPO=self.tmp)
        p = subprocess.run([info["launcher"], "--", sys.executable, "-c", probe, str(relay.port), str(blocked_port)],
                           capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(p.stdout.splitlines(), [f"['1-{relay.port}']", "read-only 30", "200 relay", "403 ", "closed",
                                                 "closed", "closed"])
        self.assertEqual(relay.kill(), ["GET /json/version HTTP/1.1"])

    def test_browser_relay_error_does_not_stop_the_job(self):
        from unittest import mock

        import mc_netns
        import mc_relay_forwarder

        if not mc_isolate.bwrap_available() or not mc_netns.pasta_available():
            self.skipTest("bwrap/pasta unavailable in this environment")
        mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        env = _clean_host_env(HOME=self.home, MC_ISOLATE_ALLOWED_REPO=self.tmp)
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(mc_relay_forwarder, "live_relays", side_effect=ValueError("boom")) as search:
                rc = mc_isolate.exec_isolated("autogrind", ["true"], state_dir=self.state, home=self.home)
        self.assertEqual(rc, 0)
        search.assert_called_once()

    def test_nested_launcher_leaves_zero_dbus_and_keyring_daemons(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        probe = (
            "import os, subprocess, sys, tempfile\n"
            "launcher, home, allowed = sys.argv[1], sys.argv[2], sys.argv[3]\n"
            "empty_run = tempfile.mkdtemp(prefix='mc-empty-run-')\n"
            "env = dict(os.environ)\n"
            "for k in list(env.keys()):\n"
            "    if k.startswith(('MC_ISOLATE_', 'MC_PUSH_BROKER_')) or k in ("
            "'MC_AUTOGRIND_ISOLATED', 'MC_CAPABILITY_PROFILE', 'MC_GH_TOKEN_FILE', "
            "'GH_TOKEN', 'GITHUB_TOKEN', 'DBUS_SESSION_BUS_ADDRESS', "
            "'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'GH_CONFIG_DIR'):\n"
            "        env.pop(k, None)\n"
            "env['HOME'] = home\n"
            "env['XDG_RUNTIME_DIR'] = empty_run\n"
            "env['MC_ISOLATE_ALLOWED_REPO'] = allowed\n"
            "for _ in range(3):\n"
            "    p = subprocess.run([launcher, '--', 'true'], capture_output=True, text=True, env=env, timeout=15)\n"
            "    assert p.returncode == 0, (p.returncode, p.stderr)\n"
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
            "print('NESTED_LAUNCHER_CLEAN')\n"
        )
        outer_cmd = [
            "bwrap", "--unshare-pid", "--die-with-parent",
            "--dev-bind", "/", "/", "--proc", "/proc",
            "--perms", "01777", "--tmpfs", "/tmp",
            "--bind", self.tmp, self.tmp,
        ]
        run_dir = f"/run/user/{os.geteuid()}"
        if os.path.isdir(run_dir):
            outer_cmd.extend(["--perms", "0700", "--tmpfs", run_dir])
        outer_cmd.extend(["--", sys.executable, "-c", probe, info["launcher"], self.home, self.tmp])
        p = subprocess.run(outer_cmd, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, f"stdout={p.stdout}\nstderr={p.stderr}")
        self.assertIn("NESTED_LAUNCHER_CLEAN", p.stdout)

    def test_pnpm_verify_deps_before_run_disabled_in_spec_and_bwrap_argv(self):
        info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home, dry_run=True)
        host_env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "pnpm_config_verify_deps_before_run": "install",
            "PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN": "install",
            "Pnpm_Config_Verify_Deps_Before_Run": "prompt",
        }
        spec = mc_isolate.build_isolation_spec(info, env=host_env)
        self.assertEqual(spec["base_set_env"]["pnpm_config_verify_deps_before_run"], "false")
        self.assertIn("PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN", spec["unset_env"])
        self.assertIn("Pnpm_Config_Verify_Deps_Before_Run", spec["unset_env"])
        self.assertNotIn("pnpm_config_verify_deps_before_run", spec["unset_env"])
        self.assertNotIn("PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN", mc_isolate.STATIC_SCRUB_ENV_VARS)
        herdr_args = mc_isolate.herdr_env_args(info, base_env=host_env)
        self.assertNotIn("PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=", herdr_args)

        argv = mc_isolate.build_bwrap_argv(info, ["true"], env=host_env)
        setenv = {argv[i + 1]: argv[i + 2] for i in range(len(argv) - 2) if argv[i] == "--setenv"}
        unsetenv = {argv[i + 1] for i in range(len(argv) - 1) if argv[i] == "--unsetenv"}
        self.assertEqual(setenv.get("pnpm_config_verify_deps_before_run"), "false")
        self.assertIn("PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN", unsetenv)
        self.assertIn("Pnpm_Config_Verify_Deps_Before_Run", unsetenv)
        self.assertNotIn("pnpm_config_verify_deps_before_run", unsetenv)

    def test_bwrap_live_sets_pnpm_verify_deps_false_and_unsets_uppercase(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        env = {
            **os.environ,
            "HOME": self.home,
            "pnpm_config_verify_deps_before_run": "install",
            "PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN": "install",
            "Pnpm_Config_Verify_Deps_Before_Run": "prompt",
        }
        argv = mc_isolate.build_bwrap_argv(
            info,
            [
                sys.executable,
                "-c",
                (
                    "import os, json; print(json.dumps({"
                    "'lower': os.environ.get('pnpm_config_verify_deps_before_run'), "
                    "'upper': 'PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN' in os.environ, "
                    "'mixed': 'Pnpm_Config_Verify_Deps_Before_Run' in os.environ}))"
                ),
            ],
            env=env,
        )
        p = subprocess.run(argv, capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(p.returncode, 0, f"stdout={p.stdout}\nstderr={p.stderr}")
        got = json.loads(p.stdout.strip())
        self.assertEqual(got, {"lower": "false", "upper": False, "mixed": False})


class McSpawnIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-spawn-iso-int-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.state = os.path.join(self.tmp, "state")
        self.home = _make_fake_home(self.tmp)
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(self.repo, exist_ok=True)
        subprocess.run(["git", "init", "-q", "-b", "main", self.repo], check=True)
        subprocess.run(["git", "-C", self.repo, "config", "user.email", "t@t"], check=True)
        subprocess.run(["git", "-C", self.repo, "config", "user.name", "t"], check=True)
        with open(os.path.join(self.repo, "README.md"), "w", encoding="utf-8") as f:
            f.write("hi\n")
        subprocess.run(["git", "-C", self.repo, "add", "."], check=True)
        subprocess.run(["git", "-C", self.repo, "commit", "-q", "-m", "init"], check=True)

        self.task_manual = os.path.join(self.tmp, "demo-task.md")
        self.task_auto = os.path.join(self.tmp, "demo-autogrind.md")
        body = "# Demo\nFlow: short\n\n## Acceptance check\n- pass\n"
        for p in (self.task_manual, self.task_auto):
            with open(p, "w", encoding="utf-8") as f:
                f.write(body)

        self.herdr_log = os.path.join(self.tmp, "herdr.log")
        self.fake_herdr = os.path.join(self.tmp, "fake-herdr")
        with open(self.fake_herdr, "w", encoding="utf-8") as f:
            f.write(f"""#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
with open({self.herdr_log!r}, "a", encoding="utf-8") as lg:
    lg.write(json.dumps(a) + "\\n")
prompted = {os.path.join(self.tmp, "prompted")!r}
if a[:2] == ["workspace", "list"]:
    print(json.dumps({{"result": {{"workspaces": [{{"workspace_id": "w1", "label": "omp-discord-bot", "cwd": {self.repo!r}}}]}}}}))
elif a[:2] == ["pane", "list"]:
    panes = [{{"pane_id": "w1:p9", "tab_id": "w1:t9", "workspace_id": "w1", "agent_status": "working"}}] if os.path.exists(prompted) else []
    print(json.dumps({{"result": {{"panes": panes}}}}))
elif a[:2] == ["pane", "get"]:
    print(json.dumps({{"result": {{"pane": {{"pane_id": "w1:p9", "agent_status": "working"}}}}}}))
elif a[:2] == ["tab", "create"]:
    print(json.dumps({{"result": {{"tab": {{"tab_id": "w1:t9"}}, "root_pane": {{"pane_id": "w1:p9"}}}}}}))
elif a[:2] == ["agent", "prompt"]:
    open(prompted, "w").close()
    print(json.dumps({{"result": {{"ok": True}}}}))
elif a[:2] == ["pane", "process-info"]:
    print(json.dumps({{"result": {{"process_info": {{"foreground_processes": [{{"name": "omp", "pid": 12345}}]}}}}}}))
else:
    print(json.dumps({{"result": {{"ok": True}}}}))
""")
        os.chmod(self.fake_herdr, 0o755)

        self.fake_mc = os.path.join(self.tmp, "fake-mc")
        with open(self.fake_mc, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\nexit 0\n")
        os.chmod(self.fake_mc, 0o755)

        self.items_path = os.path.join(self.tmp, "items.json")
        with open(self.items_path, "w", encoding="utf-8") as f:
            json.dump(
                {"items": [
                    {"id": "demo-code", "s": "planned", "risk": "code", "t": "Demo code"},
                    {"id": "demo-svc", "s": "planned", "risk": "service-deploy", "autostart": "1", "t": "Demo svc"},
                ]},
                f,
            )

        self.base_env = {
            **os.environ,
            "HOME": self.home,
            "MC_SPAWN_STATE": self.state,
            "MC_SPAWN_ITEMS": self.items_path,
            "MC_SPAWN_CAPS": os.path.join(self.tmp, "caps.json"),
            "MC_SPAWN_OMP_CONFIG": os.path.join(self.tmp, "omp-config.yml"),
            "MC_AUTOGRIND_CONFIG": os.path.join(self.tmp, "autogrind.json"),
            "OMP_BOT_STACKS": os.path.join(self.tmp, "stacks.json"),
            "OMP_BOT_CONFIG": os.path.join(self.tmp, "bot-config.json"),
            "MC_SPAWN_HERDR": self.fake_herdr,
            "MC_SPAWN_MC": self.fake_mc,
            "MC_SPAWN_PAUSE": "0",
            "MC_SPAWN_NO_WAITER": "1",
            "MC_SPAWN_POST_URL": "http://127.0.0.1:1/post",
            "MC_BOAT_MODE": "off",
            "IBKR_PASSWORD": "should-be-scrubbed",
        }

    def test_dry_run_auto_isolates_autogrind_and_skips_manual(self):
        p_man = subprocess.run(
            [sys.executable, os.path.join(HERE, "mc-spawn"), "--dry-run", "--no-worktree",
             "--label", "manual demo", "--cwd", self.repo, "--task", self.task_manual,
             "--stack", "chief", "--workspace", "w1"],
            capture_output=True, text=True, env=self.base_env, check=True,
        )
        d_man = json.loads(p_man.stdout)
        self.assertNotIn("isolate", d_man)
        self.assertFalse(os.path.exists(os.path.join(self.state, "isolated")))

        p_auto = subprocess.run(
            [sys.executable, os.path.join(HERE, "mc-spawn"), "--dry-run", "--no-worktree",
             "--label", "🤖 auto demo", "--cwd", self.repo, "--task", self.task_auto,
             "--card", "demo-code", "--stack", "chief", "--workspace", "w1"],
            capture_output=True, text=True, env=self.base_env, check=True,
        )
        d_auto = json.loads(p_auto.stdout)
        self.assertEqual(d_auto["isolate"], "autogrind")
        self.assertEqual(d_auto["isolation"]["profile"], "autogrind")
        self.assertFalse(os.path.exists(os.path.join(self.state, "isolated")))
        self.assertTrue(d_auto["isolation"]["push_broker"])
        self.assertEqual(d_auto["isolation"]["allowed_repo"], os.path.realpath(os.path.join(self.repo, ".git")))

        p_svc = subprocess.run(
            [sys.executable, os.path.join(HERE, "mc-spawn"), "--dry-run", "--no-worktree",
             "--label", "🤖 svc demo", "--cwd", self.repo, "--task", self.task_auto,
             "--card", "demo-svc", "--stack", "chief", "--workspace", "w1"],
            capture_output=True, text=True, env=self.base_env, check=True,
        )
        d_svc = json.loads(p_svc.stdout)
        # Card bwrap-elevated-profile-release-store: fields without the host-only release record stay autogrind.
        self.assertEqual(d_svc["isolate"], "autogrind")
        rel = os.path.join(self.home, ".local", "state", "mc-spawn", "releases")
        os.makedirs(rel, mode=0o700, exist_ok=True)
        with open(os.path.join(rel, "demo-svc.service-deploy.json"), "w") as f:
            json.dump({"card": "demo-svc", "profile": "service-deploy"}, f)
        p_svc = subprocess.run(
            [sys.executable, os.path.join(HERE, "mc-spawn"), "--dry-run", "--no-worktree",
             "--label", "🤖 svc demo", "--cwd", self.repo, "--task", self.task_auto,
             "--card", "demo-svc", "--stack", "chief", "--workspace", "w1"],
            capture_output=True, text=True, env=self.base_env, check=True,
        )
        self.assertEqual(json.loads(p_svc.stdout)["isolate"], "service-deploy")

    def test_real_spawn_passes_isolation_env_to_herdr_and_records_spawned_jsonl(self):
        p = subprocess.run(
            [sys.executable, os.path.join(HERE, "mc-spawn"), "--no-worktree",
             "--label", "🤖 auto demo", "--cwd", self.repo, "--task", self.task_auto,
             "--card", "demo-code", "--stack", "chief", "--workspace", "w1"],
            capture_output=True, text=True, env=self.base_env,
        )
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout)
        self.assertEqual(out["isolate"], "autogrind")

        with open(self.herdr_log, encoding="utf-8") as f:
            calls = [json.loads(ln) for ln in f if ln.strip()]
        tab_calls = [c for c in calls if c[:2] == ["tab", "create"]]
        self.assertEqual(len(tab_calls), 1)
        tc = tab_calls[0]
        envs = dict(tc[i + 1].split("=", 1) for i in range(len(tc) - 1) if tc[i] == "--env")
        self.assertEqual(envs["MC_AUTOGRIND_ISOLATED"], "1")
        self.assertEqual(envs["MC_CAPABILITY_PROFILE"], "autogrind")
        self.assertTrue(os.path.isfile(envs["MC_ISOLATED_SSH_CONFIG"]))
        self.assertTrue(os.access(envs["MC_ISOLATE_EXEC"], os.X_OK))
        self.assertEqual(envs["SSH_AUTH_SOCK"], "")
        self.assertEqual(envs["IBKR_PASSWORD"], "")
        self.assertEqual(envs["MC_ISOLATE_ALLOWED_REPO"], os.path.realpath(os.path.join(self.repo, ".git")))

        with open(os.path.join(self.state, "spawned.jsonl"), encoding="utf-8") as f:
            rows = [json.loads(ln) for ln in f if ln.strip()]
        self.assertEqual(rows[-1]["isolate"], "autogrind")

    def test_queued_cmd_preserves_isolate_flag(self):
        loader = SourceFileLoader("mc_spawn_iso_mod", os.path.join(HERE, "mc-spawn"))
        mod = module_from_spec(spec_from_loader(loader.name, loader))
        loader.exec_module(mod)
        cmd = mod.queued_cmd({
            "id": "q1", "label": "🤖 demo", "cwd": self.repo, "task": self.task_auto,
            "stack": "chief", "workspace": "w1", "card": "demo-code", "isolate": "autogrind",
        })
        self.assertIn("--isolate", cmd)
        self.assertEqual(cmd[cmd.index("--isolate") + 1], "autogrind")



class PushBrokerPolicyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-pb-policy-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = _make_fake_home(self.tmp)
        self.state = os.path.join(self.tmp, "state")
        self.info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        self.blocked_hashes = mc_isolate._load_blocked_hashes(self.info["blocked_hosts"])
        self.repo = os.path.join(self.tmp, "repo")
        self.remote = os.path.join(self.tmp, "remote.git")
        os.makedirs(self.repo, exist_ok=True)
        subprocess.run(["git", "init", "-q", "--bare", self.remote], check=True)
        subprocess.run(["git", "init", "-q", "-b", "main", self.repo], check=True)
        subprocess.run(["git", "-C", self.repo, "config", "user.email", "t@t"], check=True)
        subprocess.run(["git", "-C", self.repo, "config", "user.name", "t"], check=True)
        subprocess.run(["git", "-C", self.repo, "remote", "add", "origin", self.remote], check=True)
        with open(os.path.join(self.repo, "a.txt"), "w", encoding="utf-8") as f:
            f.write("hello\n")
        subprocess.run(["git", "-C", self.repo, "add", "a.txt"], check=True)
        subprocess.run(["git", "-C", self.repo, "commit", "-q", "-m", "init"], check=True)

    def test_parse_git_push_argv_allows_safe_pushes_and_blocks_force_delete_bypass(self):
        good_cases = [
            ["push"],
            ["push", "origin", "main"],
            ["-C", self.repo, "push", "-u", "origin", "ws/demo"],
            [f"-C{self.repo}", "push", "--dry-run", "origin", "HEAD"],
            ["--no-pager", "push", "-nv", "origin", "ws/demo"],
            ["push", "-o", "ci.skip", "--tags", "--follow-tags", "origin", "ws/demo"],
            ["push", "--repo=origin"],
        ]
        for argv in good_cases:
            ok, err, parsed = mc_push_broker.parse_git_push_argv(argv, cwd=self.repo)
            self.assertTrue(ok, f"expected allow for {argv}: {err}")
            self.assertEqual(os.path.realpath(parsed["effective_cwd"]), os.path.realpath(self.repo))
        bad_cases = [
            ["status"],
            ["fetch", "origin"],
            ["-c", "core.sshCommand=id", "push", "origin", "main"],
            ["--git-dir=/tmp/x", "push", "origin", "main"],
            ["--work-tree=/tmp/x", "push", "origin", "main"],
            ["--exec-path=/tmp/x", "push", "origin", "main"],
            ["push", "-f", "origin", "main"],
            ["push", "--force", "origin", "main"],
            ["push", "-uf", "origin", "main"],
            ["push", "--force-with-lease", "origin", "main"],
            ["push", "--force-with-lease=main", "origin", "main"],
            ["push", "--force-if-includes", "origin", "main"],
            ["push", "--mirror", "origin"],
            ["push", "--all", "origin"],
            ["push", "-d", "origin", "ws/old"],
            ["push", "--delete", "origin", "ws/old"],
            ["push", "--prune", "origin"],
            ["push", "--no-verify", "origin", "main"],
            ["push", "--receive-pack=evil", "origin", "main"],
            ["push", "--exec=evil", "origin", "main"],
            ["push", "origin", "+HEAD:main"],
            ["push", "origin", "+ws/demo"],
            ["push", "origin", ":main"],
            ["push", "--repo=origin", "ssh://remotevps/repo", "main"],
            ["push", "--repo=origin", "--", "ws/demo"],
        ]
        for argv in bad_cases:
            ok, err, _ = mc_push_broker.parse_git_push_argv(argv, cwd=self.repo)
            self.assertFalse(ok, f"expected block for {argv}")
            self.assertTrue(err)

    def test_snapshot_and_validate_repo_config_blocks_dangerous_keys_and_allows_husky(self):
        work_dir = os.path.join(self.tmp, "snap")
        os.makedirs(work_dir, exist_ok=True)
        git_bin = mc_push_broker.resolve_real_git()
        common = os.path.realpath(os.path.join(self.repo, ".git"))

        # Standard repo + relative .husky/_ hooksPath is allowed.
        os.makedirs(os.path.join(self.repo, ".husky", "_"), exist_ok=True)
        subprocess.run(["git", "-C", self.repo, "config", "core.hooksPath", ".husky/_"], check=True)
        ok, err, binds, _entries = mc_push_broker.snapshot_and_validate_repo_config(
            self.repo, common, common, work_dir=work_dir, home_dir=self.home, git_bin=git_bin
        )
        self.assertTrue(ok, err)
        self.assertEqual(len(binds), 1)

        # Escaping core.hooksPath is blocked.
        subprocess.run(["git", "-C", self.repo, "config", "core.hooksPath", "/tmp/evil-hooks"], check=True)
        ok, err, _, _ = mc_push_broker.snapshot_and_validate_repo_config(
            self.repo, common, common, work_dir=work_dir, home_dir=self.home, git_bin=git_bin
        )
        self.assertFalse(ok)
        self.assertIn("hooksPath", err)
        subprocess.run(["git", "-C", self.repo, "config", "--unset", "core.hooksPath"], check=True)

        # Dangerous execution/redirect keys are blocked.
        bad_configs = [
            ("core.sshCommand", "/bin/sh -c id"),
            ("core.fsmonitor", "/tmp/evil"),
            ("credential.helper", "!sh -c id"),
            ("alias.x", "!id"),
            ("protocol.ext.allow", "always"),
            ("remote.origin.receivepack", "/tmp/evil"),
            ("remote.origin.push", "+refs/heads/main:refs/heads/main"),
            ("remote.origin.mirror", "true"),
            ("url.https://evil.example/.pushInsteadOf", "https://github.com/"),
        ]
        for k, v in bad_configs:
            subprocess.run(["git", "-C", self.repo, "config", k, v], check=True)
            ok, err, _, _ = mc_push_broker.snapshot_and_validate_repo_config(
                self.repo, common, common, work_dir=work_dir, home_dir=self.home, git_bin=git_bin
            )
            self.assertFalse(ok, f"expected block for config {k}={v}")
            subprocess.run(["git", "-C", self.repo, "config", "--unset", k], check=True)

        # Repo with extensions.worktreeConfig=true and absent config.worktree is allowed, and
        # the read-only snapshot strips extensions.worktreeConfig so TOCTOU config.worktree is ignored.
        subprocess.run(["git", "-C", self.repo, "config", "core.repositoryformatversion", "1"], check=True)
        subprocess.run(["git", "-C", self.repo, "config", "extensions.worktreeConfig", "true"], check=True)
        try:
            ok, err, binds, snap_entries = mc_push_broker.snapshot_and_validate_repo_config(
                self.repo, common, common, work_dir=work_dir, home_dir=self.home, git_bin=git_bin
            )
            self.assertTrue(ok, err)
            self.assertEqual(len(binds), 1)
            snap_file = binds[0][0]
            chk = subprocess.run(
                [git_bin, "config", "--file", snap_file, "--get", "extensions.worktreeConfig"],
                capture_output=True, text=True,
            )
            self.assertNotEqual(chk.returncode, 0, "extensions.worktreeConfig must be stripped from snapshot")
            self.assertNotIn("extensions.worktreeconfig", {k.lower() for k in snap_entries})
            # Original repo .git/config on disk stays untouched.
            orig_chk = subprocess.run(
                [git_bin, "-C", self.repo, "config", "--local", "--get", "extensions.worktreeConfig"],
                capture_output=True, text=True, check=True,
            )
            self.assertEqual(orig_chk.stdout.strip(), "true")
        finally:
            subprocess.run(["git", "-C", self.repo, "config", "--unset-all", "extensions.worktreeConfig"], check=False)
            subprocess.run(["git", "-C", self.repo, "config", "core.repositoryformatversion", "0"], check=False)
        # Valueless `[extensions]\n\tworktreeConfig\n` (git treats as true) is also stripped in snapshot.
        cfg_raw_path = os.path.join(common, "config")
        saved_cfg = open(cfg_raw_path, encoding="utf-8").read()
        with open(cfg_raw_path, "a", encoding="utf-8") as f:
            f.write("\n[extensions]\n\tworktreeConfig\n")
        try:
            ok, err, binds, snap_entries = mc_push_broker.snapshot_and_validate_repo_config(
                self.repo, common, common, work_dir=work_dir, home_dir=self.home, git_bin=git_bin
            )
            self.assertTrue(ok, err)
            chk = subprocess.run(
                [git_bin, "config", "--file", binds[0][0], "--get", "extensions.worktreeConfig"],
                capture_output=True, text=True,
            )
            self.assertNotEqual(chk.returncode, 0, "valueless extensions.worktreeConfig must be stripped")
            self.assertNotIn("extensions.worktreeconfig", {k.lower() for k in snap_entries})
        finally:
            with open(cfg_raw_path, "w", encoding="utf-8") as f:
                f.write(saved_cfg)
        cfg_path = os.path.join(common, "config")
        orig = open(cfg_path, encoding="utf-8").read()
        with open(cfg_path, "a", encoding="utf-8") as f:
            f.write("\n[include]\n\tpath = /tmp/evil.gitconfig\n")
        try:
            ok, err, _, _ = mc_push_broker.snapshot_and_validate_repo_config(
                self.repo, common, common, work_dir=work_dir, home_dir=self.home, git_bin=git_bin
            )
            self.assertFalse(ok)
            self.assertIn("include", err.lower())
        finally:
            with open(cfg_path, "w", encoding="utf-8") as f:
                f.write(orig)

    def test_check_push_remote_validates_schemes_github_and_blocked_ssh_hosts(self):
        git_bin = mc_push_broker.resolve_real_git()
        entries = {
            "remote.origin.url": ["https://github.com/owner/vertex-research-public.git"],
            "remote.gitlab.url": ["ssh://git@gitlab-rig:2222/org/repo.git"],
            "remote.local.url": [self.remote],
            "remote.badhost.url": ["remotevps:/srv/repo.git"],
            "remote.badip.url": [f"ssh://root@{SAMPLE_IP}/srv/repo.git"],
            "remote.badext.url": ["ext::sh -c id"],
            "remote.badhttp.url": ["http://example.com/repo.git"],
        }
        ok, err, meta = mc_push_broker.check_push_remote(
            "origin", real_cwd=self.repo, snap_entries=entries, profile="autogrind",
            blocked_hashes=self.blocked_hashes, git_bin=git_bin,
        )
        self.assertTrue(ok, err)
        self.assertTrue(meta["needs_gh_token"])

        ok, err, meta = mc_push_broker.check_push_remote(
            "gitlab", real_cwd=self.repo, snap_entries=entries, profile="autogrind",
            blocked_hashes=self.blocked_hashes, git_bin=git_bin,
        )
        self.assertTrue(ok, err)
        self.assertFalse(meta["needs_gh_token"])

        ok, err, meta = mc_push_broker.check_push_remote(
            "local", real_cwd=self.repo, snap_entries=entries, profile="autogrind",
            blocked_hashes=self.blocked_hashes, git_bin=git_bin,
        )
        self.assertTrue(ok, err)
        self.assertFalse(meta["needs_gh_token"])

        for bad in ("badhost", "badip", "badext", "badhttp", "ext::sh -c id", f"root@{SAMPLE_IP}:/repo.git"):
            ok, _err, _ = mc_push_broker.check_push_remote(
                bad, real_cwd=self.repo, snap_entries=entries, profile="autogrind",
                blocked_hashes=self.blocked_hashes, git_bin=git_bin,
            )
            self.assertFalse(ok, f"expected block for remote {bad!r}")


class SystemdPushBrokerBuilderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-pb-systemd-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = _make_fake_home(self.tmp)
        self.state = os.path.join(self.tmp, "state")
        self.info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        self.runtime_dir = os.path.join(self.tmp, "run-user")
        os.makedirs(os.path.join(self.runtime_dir, "systemd"), exist_ok=True)
        os.makedirs(os.path.join(self.runtime_dir, "gnupg"), exist_ok=True)
        os.makedirs(os.path.join(self.runtime_dir, "keyring"), exist_ok=True)
        open(os.path.join(self.runtime_dir, "bus"), "w", encoding="utf-8").close()
        os.makedirs(os.path.join(self.home, ".config", "herdr"), exist_ok=True)
        open(os.path.join(self.home, ".config", "herdr", "herdr.sock"), "w", encoding="utf-8").close()
        os.makedirs(os.path.join(self.home, ".gnupg"), exist_ok=True)

    def test_write_broker_env_file_scrubs_dbus_herdr_secrets_and_sets_gh_token_only_when_given(self):
        env_path = os.path.join(self.tmp, "broker.env")
        base_env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "SAFE_VAR": "ok",
            "MULTILINE": "line1\nline2",
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus",
            "HERDR_SOCKET_PATH": "/home/u/.config/herdr/herdr.sock",
            "GPG_AGENT_INFO": "/tmp/gpg",
            "SSH_AUTH_SOCK": "/tmp/ssh.sock",
            "DOCKER_HOST": "unix:///var/run/docker.sock",
            "IBKR_PASSWORD": "secret",
            "VERTEX_AGENT_WRITE_KEY": "secret",
            "MC_PUSH_BROKER_SOCK": "/tmp/p.sock",
            "MC_PUSH_BROKER_TOKEN": "tok",
            "MC_ISOLATE_ALLOWED_REPO": "/repo/.git",
            "GH_TOKEN": "leaked-old-token",
        }
        base_env["HYPRLAND_INSTANCE_SIGNATURE"] = "sig123"
        base_env["MC_PUSH_BROKER_CUSTOM"] = "drop-me"
        written = mc_push_broker.write_broker_env_file(env_path, self.info, base_env=base_env, gh_token=None)
        self.assertEqual(os.stat(env_path).st_mode & 0o777, 0o600)
        for banned in (
            "HERDR_SOCKET_PATH",
            "GPG_AGENT_INFO",
            "SSH_AUTH_SOCK",
            "DOCKER_HOST",
            "HYPRLAND_INSTANCE_SIGNATURE",
            "IBKR_PASSWORD",
            "VERTEX_AGENT_WRITE_KEY",
            "MC_PUSH_BROKER_SOCK",
            "MC_PUSH_BROKER_TOKEN",
            "MC_PUSH_BROKER_CUSTOM",
            "MC_ISOLATE_ALLOWED_REPO",
            "MULTILINE",
            "GH_TOKEN",
        ):
            self.assertNotIn(banned, written)
        self.assertEqual(written["SAFE_VAR"], "ok")
        # Host bus address is scrubbed and replaced with "disabled:" so broker units never autolaunch D-Bus.
        self.assertEqual(written.get("DBUS_SESSION_BUS_ADDRESS"), mc_isolate.DBUS_DISABLED_ADDRESS)
        self.assertEqual(written["MC_ISOLATE_BACKEND"], "systemd-push-broker")
        self.assertEqual(written["MC_PUSH_BROKER_ACTIVE"], "1")
        self.assertEqual(written["GIT_CONFIG_GLOBAL"], "/dev/null")
        self.assertEqual(written["GIT_CONFIG_NOSYSTEM"], "1")
        self.assertEqual(written["GIT_ALLOW_PROTOCOL"], "https:ssh:file")

        written_gh = mc_push_broker.write_broker_env_file(env_path, self.info, base_env=base_env, gh_token="gho_test123")
        self.assertEqual(written_gh["GH_TOKEN"], "gho_test123")

        written_override = mc_push_broker.write_broker_env_file(
            env_path,
            self.info,
            base_env=base_env,
            extra_env={"DBUS_SESSION_BUS_ADDRESS": "unix:path=/host/bus"},
        )
        self.assertEqual(written_override.get("DBUS_SESSION_BUS_ADDRESS"), mc_isolate.DBUS_DISABLED_ADDRESS)

    def test_broker_env_file_sets_pnpm_verify_deps_false_and_drops_case_variants(self):
        env_path = os.path.join(self.tmp, "pnpm-broker.env")
        base_env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "pnpm_config_verify_deps_before_run": "install",
            "PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN": "install",
            "Pnpm_Config_Verify_Deps_Before_Run": "prompt",
        }
        built = mc_push_broker.build_broker_env(self.info, base_env=base_env, gh_token=None)
        self.assertEqual(built.get("pnpm_config_verify_deps_before_run"), "false")
        self.assertNotIn("PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN", built)
        self.assertNotIn("Pnpm_Config_Verify_Deps_Before_Run", built)

        written = mc_push_broker.write_broker_env_file(env_path, self.info, base_env=base_env, gh_token=None)
        self.assertEqual(os.stat(env_path).st_mode & 0o777, 0o600)
        self.assertEqual(written.get("pnpm_config_verify_deps_before_run"), "false")
        self.assertNotIn("PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN", written)
        self.assertNotIn("Pnpm_Config_Verify_Deps_Before_Run", written)
        with open(env_path, encoding="utf-8") as f:
            lines = f.read().splitlines()
        self.assertIn('pnpm_config_verify_deps_before_run="false"', lines)
        self.assertFalse(any(ln.startswith("PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=") for ln in lines))
        self.assertFalse(any(ln.startswith("Pnpm_Config_Verify_Deps_Before_Run=") for ln in lines))

    def test_build_systemd_push_argv_masks_credentials_runtime_dir_herdr_and_keeps_viewer(self):
        env_path = os.path.join(self.tmp, "broker.env")
        mc_push_broker.write_broker_env_file(env_path, self.info, base_env={"PATH": "/usr/bin:/bin"})
        sock_dir = os.path.join(self.info["dir"], "pb", "s-test")
        os.makedirs(sock_dir, exist_ok=True)
        snap = os.path.join(self.info["dir"], "pb", "git-config-snap")
        dest_cfg = os.path.join(self.tmp, "repo-git-config")
        open(snap, "w", encoding="utf-8").close()
        open(dest_cfg, "w", encoding="utf-8").close()
        custom_ssh_sock = os.path.join(self.tmp, "agent.sock")
        open(custom_ssh_sock, "w", encoding="utf-8").close()
        os.makedirs(os.path.join(self.runtime_dir, "hypr", "sig1"), exist_ok=True)
        open(os.path.join(self.runtime_dir, "hypr", "sig1", ".socket.sock"), "w", encoding="utf-8").close()

        argv = mc_push_broker.build_systemd_push_argv(
            self.info,
            ["/usr/bin/git", "push", "origin", "ws/demo"],
            cwd=self.tmp,
            env_file=env_path,
            unit_name="mc-push-test",
            sock_dir=sock_dir,
            config_binds=[(snap, dest_cfg)],
            uid=1000,
            gid=1000,
            runtime_dir=self.runtime_dir,
            timeout_s=600,
            env={"PATH": "/usr/bin:/bin", "SSH_AUTH_SOCK": custom_ssh_sock},
        )
        self.assertEqual(argv[:3], [mc_push_broker.SUDO_BIN, "-n", mc_push_broker.SYSTEMD_RUN_BIN])
        self.assertIn("--uid=1000", argv)
        self.assertIn("--gid=1000", argv)
        self.assertIn("--pipe", argv)
        self.assertIn("--wait", argv)
        self.assertIn("--collect", argv)
        self.assertIn("NoNewPrivileges=yes", argv)
        self.assertIn("RuntimeMaxSec=600", argv)
        self.assertIn(f"EnvironmentFile={env_path}", argv)
        self.assertIn(f"BindReadOnlyPaths={os.path.realpath(snap)}:{os.path.realpath(dest_cfg)}", argv)
        self.assertIn(f"BindReadOnlyPaths={os.path.realpath(self.info['ssh_config'])}:{os.path.realpath(os.path.join(self.home, '.ssh', 'config'))}", argv)
        self.assertIn(f"TemporaryFileSystem={os.path.realpath(os.path.join(self.home, '.config', 'broker-cli'))}:mode=0700", argv)
        # Entire /run/user/<uid> is masked as one tmpfs (covers hypr, bus, systemd, gnupg, keyring).
        self.assertIn(f"TemporaryFileSystem={os.path.realpath(self.runtime_dir)}:mode=0700", argv)

        inaccessible_vals = [argv[i + 1].split("=", 1)[1] for i in range(len(argv) - 1) if argv[i] == "-p" and argv[i + 1].startswith("InaccessiblePaths=")]
        for must_mask in (
            os.path.realpath(os.path.join(self.home, ".ssh", "id_ed25519_remotevps")),
            os.path.realpath(os.path.join(self.home, ".config", "vertex", "nautilus-worker-own-key")),
            os.path.realpath(os.path.join(self.home, ".gnupg")),
            os.path.realpath(os.path.join(self.home, ".config", "herdr")),
            os.path.realpath(custom_ssh_sock),
            os.path.realpath(sock_dir),
            os.path.realpath(env_path),
        ):
            self.assertIn(must_mask, inaccessible_vals, f"missing InaccessiblePaths for {must_mask}")
        self.assertNotIn(os.path.realpath(os.path.join(self.home, ".config", "vertex", "agent-viewer.env")), inaccessible_vals)

        # Colon in BindReadOnlyPaths fails closed; whitespace paths are systemd-quoted.
        with self.assertRaises(ValueError):
            mc_push_broker.build_systemd_push_argv(
                self.info,
                ["/usr/bin/git", "push"],
                cwd=self.tmp,
                env_file=env_path,
                unit_name="mc-push-colon",
                config_binds=[(snap, "/tmp/bad:colon")],
                uid=1000,
                gid=1000,
                runtime_dir=self.runtime_dir,
            )
        space_dir = os.path.join(self.tmp, "dir with space")
        os.makedirs(space_dir, exist_ok=True)
        space_env = os.path.join(space_dir, "broker.env")
        mc_push_broker.write_broker_env_file(space_env, self.info, base_env={"PATH": "/usr/bin:/bin"})
        argv_space = mc_push_broker.build_systemd_push_argv(
            self.info,
            ["/usr/bin/git", "push"],
            cwd=self.tmp,
            env_file=space_env,
            unit_name="mc-push-space",
            uid=1000,
            gid=1000,
            runtime_dir=self.runtime_dir,
        )
        self.assertIn(f'EnvironmentFile="{space_env}"', argv_space)

        # Non-/tmp production paths enable PrivateTmp=yes (isolates /tmp/tmux-<uid> and host /tmp sockets).
        non_tmp_info = {**self.info, "dir": "/var/lib/fake-state/isolated/autogrind", "home": "/home/fake-user"}
        argv_prod = mc_push_broker.build_systemd_push_argv(
            non_tmp_info,
            ["/usr/bin/git", "push"],
            cwd="/home/fake-user/Github/repo",
            env_file=env_path,
            unit_name="mc-push-prod",
            uid=1000,
            gid=1000,
            runtime_dir=self.runtime_dir,
        )
        self.assertIn("PrivateTmp=yes", argv_prod)

        # GitHub HTTPS push command restores gh credential helper explicitly since GIT_CONFIG_GLOBAL=/dev/null.
        gh_cmd = mc_push_broker.build_git_push_command(self.info, ["origin", "ws/demo"], needs_gh_token=True)
        self.assertIn("credential.https://github.com.helper=!/usr/bin/gh auth git-credential", gh_cmd)
    def test_systemd_run_push_unit_masks_credentials_and_preserves_root_uid_when_available(self):
        avail_ok, avail_err = mc_push_broker.check_systemd_push_available()
        if not avail_ok:
            self.skipTest(f"passwordless sudo systemd-run unavailable here: {avail_err}")
        env_path = os.path.join(self.tmp, "live.env")
        mc_push_broker.write_broker_env_file(
            env_path, self.info, base_env={**os.environ, "IBKR_PASSWORD": "secret"}
        )
        probe_code = (
            "import os, sys, subprocess; "
            "assert os.stat('/').st_uid == 0, os.stat('/').st_uid; "
            "assert os.stat('/usr/bin/git').st_uid == 0; "
            "assert not os.environ.get('IBKR_PASSWORD'); "
            "assert os.environ.get('DBUS_SESSION_BUS_ADDRESS') == 'disabled:'; "
            f"assert open({os.path.join(self.home, '.config', 'vertex', 'agent-viewer.env')!r}).read().startswith('VERTEX_URL='); "
            # A TemporaryFileSystem= mask is root-owned 0700: empty or not listable both mean masked.
            f"cc = {os.path.join(self.home, '.config', 'broker-cli')!r}\n"
            "try:\n"
            "  assert os.listdir(cc) == []\n"
            "except PermissionError:\n"
            "  pass\n"
            "for p in ("
            f"{os.path.join(self.home, '.ssh', 'id_ed25519_remotevps')!r}, "
            f"{os.path.join(self.home, '.config', 'vertex', 'nautilus-worker-own-key')!r}"
            "):\n"
            "  try:\n"
            "    open(p).read()\n"
            "    raise AssertionError('secret readable: ' + p)\n"
            "  except PermissionError:\n"
            "    pass\n"
            "assert subprocess.run(['sudo', '-n', 'true'], capture_output=True).returncode != 0; "
            "print('SYSTEMD_MASK_OK')"
        )
        argv = mc_push_broker.build_systemd_push_argv(
            self.info,
            [sys.executable, "-c", probe_code],
            cwd=self.tmp,
            env_file=env_path,
            unit_name=f"mc-push-e2e-{os.getpid()}",
            timeout_s=60,
        )
        p = subprocess.run(argv, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("SYSTEMD_MASK_OK", p.stdout)


class PushBrokerEndToEndTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-pb-e2e-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = _make_fake_home(self.tmp)
        self.state = os.path.join(self.tmp, "state")
        self.info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)

        self.real_git = mc_push_broker.resolve_real_git()
        self.remote = os.path.join(self.tmp, "remote.git")
        self.repo = os.path.join(self.tmp, "repo")
        self.wt = os.path.join(self.tmp, "repo-wt-feat")
        self.other_repo = os.path.join(self.tmp, "other-repo")
        subprocess.run([self.real_git, "init", "-q", "--bare", self.remote], check=True)
        subprocess.run([self.real_git, "init", "-q", "-b", "main", self.repo], check=True)
        subprocess.run([self.real_git, "-C", self.repo, "config", "user.email", "t@t"], check=True)
        subprocess.run([self.real_git, "-C", self.repo, "config", "user.name", "t"], check=True)
        subprocess.run([self.real_git, "-C", self.repo, "remote", "add", "origin", self.remote], check=True)
        with open(os.path.join(self.repo, "README.md"), "w", encoding="utf-8") as f:
            f.write("init\n")
        subprocess.run([self.real_git, "-C", self.repo, "add", "."], check=True)
        subprocess.run([self.real_git, "-C", self.repo, "commit", "-q", "-m", "init"], check=True)
        subprocess.run([self.real_git, "-C", self.repo, "push", "-q", "origin", "main"], check=True)
        subprocess.run([self.real_git, "-C", self.repo, "worktree", "add", "-q", "-b", "ws/feat", self.wt, "main"], check=True)
        with open(os.path.join(self.wt, "feat.txt"), "w", encoding="utf-8") as f:
            f.write("feature\n")
        subprocess.run([self.real_git, "-C", self.wt, "add", "feat.txt"], check=True)
        subprocess.run([self.real_git, "-C", self.wt, "commit", "-q", "-m", "feat"], check=True)

        subprocess.run([self.real_git, "init", "-q", "-b", "main", self.other_repo], check=True)
        subprocess.run([self.real_git, "-C", self.other_repo, "config", "user.email", "t@t"], check=True)
        subprocess.run([self.real_git, "-C", self.other_repo, "config", "user.name", "t"], check=True)
        subprocess.run([self.real_git, "-C", self.other_repo, "remote", "add", "origin", self.remote], check=True)
        with open(os.path.join(self.other_repo, "x.txt"), "w", encoding="utf-8") as f:
            f.write("other\n")
        subprocess.run([self.real_git, "-C", self.other_repo, "add", "."], check=True)
        subprocess.run([self.real_git, "-C", self.other_repo, "commit", "-q", "-m", "other"], check=True)

        self.common_dir = mc_push_broker.resolve_repo_common_dir(self.wt)
        self.assertIsNotNone(self.common_dir)

    def _direct_test_runner(self, *, conn, cwd, git_cmd, broker_env, timeout_s, **_kw):
        return mc_push_broker._stream_subprocess(git_cmd, conn, cwd=cwd, env=broker_env, timeout_s=timeout_s)

    def test_git_shim_fast_path_and_brokered_push_with_prepush_hook_and_audit(self):
        # Install a repo pre-push hook under .husky/_ that verifies broker env and prints to stdout+stderr.
        husky_dir = os.path.join(self.wt, ".husky", "_")
        os.makedirs(husky_dir, exist_ok=True)
        hook_path = os.path.join(husky_dir, "pre-push")
        with open(hook_path, "w", encoding="utf-8") as f:
            f.write(
                "#!/bin/sh\n"
                'echo "HOOK_OUT backend=$MC_ISOLATE_BACKEND active=$MC_PUSH_BROKER_ACTIVE dbus=${DBUS_SESSION_BUS_ADDRESS:-NONE} ibkr=${IBKR_PASSWORD:-NONE} global=${GIT_CONFIG_GLOBAL:-NONE}"\n'
                'echo "HOOK_ERR_LINE" >&2\n'
                'if [ -f "$PWD/.fail-hook" ]; then echo "HOOK_FAIL" >&2; exit 7; fi\n'
                "exit 0\n"
            )
        os.chmod(hook_path, 0o755)
        subprocess.run([self.real_git, "-C", self.repo, "config", "core.hooksPath", ".husky/_"], check=True)

        broker = mc_push_broker.PushBrokerServer(
            self.info,
            allowed_common_dirs=frozenset({self.common_dir}),
            state_dir=self.state,
            base_env={
                "PATH": os.environ.get("PATH") or "/usr/bin:/bin",
                "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus",
                "IBKR_PASSWORD": "secret",
            },
            runner=self._direct_test_runner,
        )
        broker.start()
        self.addCleanup(broker.stop)

        shim_env = _clean_host_env(
            PATH=mc_isolate._prepend_path(self.info["bin_dir"], os.environ.get("PATH") or "/usr/bin:/bin"),
            MC_PUSH_BROKER_SOCK=broker.sock_path,
            MC_PUSH_BROKER_TOKEN=broker.token,
        )

        # Non-push commands (even with "push" in commit message) bypass the broker completely.
        bad_sock_env = {**shim_env, "MC_PUSH_BROKER_SOCK": os.path.join(self.tmp, "missing.sock")}
        p_st = subprocess.run(["git", "-C", self.wt, "status", "--short"], capture_output=True, text=True, env=bad_sock_env)
        self.assertEqual(p_st.returncode, 0, p_st.stderr)

        # Real push via `git -C <wt> push -u origin ws/feat` routes through broker and executes pre-push hook.
        p_push = subprocess.run(
            ["git", "-C", self.wt, "push", "-u", "origin", "ws/feat"],
            capture_output=True, text=True, env=shim_env,
        )
        self.assertEqual(p_push.returncode, 0, p_push.stderr)
        self.assertIn("HOOK_OUT backend=systemd-push-broker active=1 dbus=disabled: ibkr=NONE global=/dev/null", p_push.stdout)
        self.assertIn("HOOK_ERR_LINE", p_push.stderr)

        # Verify commit landed on bare remote.
        refs = subprocess.run([self.real_git, "-C", self.remote, "branch", "--list", "ws/feat"], capture_output=True, text=True, check=True)
        self.assertIn("ws/feat", refs.stdout)

        # Failing pre-push hook returns non-zero and streams error.
        with open(os.path.join(self.wt, ".fail-hook"), "w", encoding="utf-8") as f:
            f.write("1\n")
        p_fail = subprocess.run(
            ["git", "-C", self.wt, "push", "--dry-run", "origin", "ws/feat"],
            capture_output=True, text=True, env=shim_env,
        )
        self.assertNotEqual(p_fail.returncode, 0)
        self.assertIn("HOOK_FAIL", p_fail.stderr)
        os.unlink(os.path.join(self.wt, ".fail-hook"))

        # Denials: wrong repo, force push, --no-verify, -c override, wrong token -> exit 126.
        for bad_cmd in (
            ["git", "-C", self.other_repo, "push", "origin", "main"],
            ["git", "-C", self.wt, "push", "--force", "origin", "ws/feat"],
            ["git", "-C", self.wt, "push", "--force-with-lease", "origin", "ws/feat"],
            ["git", "-C", self.wt, "push", "origin", "+HEAD:ws/feat"],
            ["git", "-C", self.wt, "push", "--no-verify", "origin", "ws/feat"],
            ["git", "-C", self.wt, "-c", "core.sshCommand=id", "push", "origin", "ws/feat"],
        ):
            pr = subprocess.run(bad_cmd, capture_output=True, text=True, env=shim_env)
            self.assertEqual(pr.returncode, 126, f"expected 126 for {bad_cmd}, got {pr.returncode}: {pr.stderr}")
            self.assertIn("mc-push-broker: refused:", pr.stderr)

        bad_tok_env = {**shim_env, "MC_PUSH_BROKER_TOKEN": "0" * 64}
        p_tok = subprocess.run(["git", "-C", self.wt, "push", "--dry-run", "origin", "ws/feat"], capture_output=True, text=True, env=bad_tok_env)
        self.assertEqual(p_tok.returncode, 126)
        self.assertIn("invalid session token", p_tok.stderr)

        # Audit log records allow and deny entries without leaking session token.
        audit_file = os.path.join(self.state, "push-broker.jsonl")
        raw_audit = open(audit_file, encoding="utf-8").read()
        self.assertNotIn(broker.token, raw_audit)
        rows = [json.loads(ln) for ln in raw_audit.splitlines() if ln.strip()]
        self.assertTrue(any(r["decision"] == "allow" and r["exit_code"] == 0 for r in rows))
        self.assertTrue(any(r["decision"] == "deny" and r["exit_code"] == 126 for r in rows))

    def test_broker_fails_closed_when_systemd_run_unavailable(self):
        broker = mc_push_broker.PushBrokerServer(
            self.info,
            allowed_common_dirs=frozenset({self.common_dir}),
            state_dir=self.state,
            sudo_bin=os.path.join(self.tmp, "missing-sudo"),
            systemd_run_bin=os.path.join(self.tmp, "missing-systemd-run"),
        )
        broker.start()
        self.addCleanup(broker.stop)

        shim_env = _clean_host_env(
            PATH=mc_isolate._prepend_path(self.info["bin_dir"], os.environ.get("PATH") or "/usr/bin:/bin"),
            MC_PUSH_BROKER_SOCK=broker.sock_path,
            MC_PUSH_BROKER_TOKEN=broker.token,
        )
        p = subprocess.run(["git", "-C", self.wt, "push", "--dry-run", "origin", "ws/feat"], capture_output=True, text=True, env=shim_env)
        self.assertEqual(p.returncode, 126)
        self.assertIn("systemd-run mount-namespace isolation unavailable", p.stderr)

    def test_client_disconnect_triggers_cancel_callback(self):
        cancelled = []
        started = mc_push_broker.threading.Event()

        def slow_runner(*, conn, cwd, timeout_s, **_kw):
            started.set()
            return mc_push_broker._stream_subprocess(
                [sys.executable, "-c", "import time; time.sleep(30)"],
                conn,
                cwd=cwd,
                timeout_s=timeout_s,
                on_cancel=lambda: cancelled.append(True),
            )

        broker = mc_push_broker.PushBrokerServer(
            self.info,
            allowed_common_dirs=frozenset({self.common_dir}),
            state_dir=self.state,
            runner=slow_runner,
        )
        broker.start()
        self.addCleanup(broker.stop)

        shim_env = _clean_host_env(
            PATH=mc_isolate._prepend_path(self.info["bin_dir"], os.environ.get("PATH") or "/usr/bin:/bin"),
            MC_PUSH_BROKER_SOCK=broker.sock_path,
            MC_PUSH_BROKER_TOKEN=broker.token,
        )
        proc = subprocess.Popen(["git", "-C", self.wt, "push", "--dry-run", "origin", "ws/feat"], env=shim_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertTrue(started.wait(timeout=5))
        proc.terminate()
        proc.wait(timeout=5)
        # Give broker server loop a brief moment to detect EOF and invoke on_cancel.
        deadline = mc_push_broker.time.monotonic() + 5.0
        while not cancelled and mc_push_broker.time.monotonic() < deadline:
            mc_push_broker.time.sleep(0.05)
        self.assertTrue(cancelled, "expected on_cancel to fire when client disconnected")

    def test_broker_dirs_under_profile_dir_are_erofs_and_live_bwrap_push_succeeds(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        captured_req_dirs = []

        def spy_runner(*, conn, cwd, git_cmd, broker_env, env_file, timeout_s, **_kw):
            captured_req_dirs.append(os.path.dirname(env_file))
            return mc_push_broker._stream_subprocess(git_cmd, conn, cwd=cwd, env=broker_env, timeout_s=timeout_s)

        broker = mc_push_broker.PushBrokerServer(
            self.info,
            allowed_common_dirs=frozenset({self.common_dir}),
            state_dir=self.state,
            runner=spy_runner,
        )
        broker.start()
        self.addCleanup(broker.stop)

        # sock_dir lives under info["dir"]/pb/ (read-only inside bwrap).
        self.assertTrue(
            os.path.realpath(broker.sock_dir).startswith(os.path.realpath(os.path.join(self.info["dir"], "pb")) + os.sep)
            or broker.sock_dir_needs_ro_bind
        )

        extra_ro = [(broker.sock_dir, broker.sock_dir)] if broker.sock_dir_needs_ro_bind else None
        bwrap_argv = mc_isolate.build_bwrap_argv(
            self.info,
            [
                "sh",
                "-c",
                f'if echo pwn > "{broker.sock_dir}/tamper" 2>/dev/null; then echo SOCK_WRITABLE; exit 9; fi; '
                f'if echo pwn > "{broker.pb_root}/tamper" 2>/dev/null; then echo PB_WRITABLE; exit 10; fi; '
                f'git -C "{self.wt}" push -u origin ws/feat',
            ],
            env=_clean_host_env(HOME=self.home),
            extra_env={"MC_PUSH_BROKER_SOCK": broker.sock_path, "MC_PUSH_BROKER_TOKEN": broker.token},
            unset_env=("MC_ISOLATE_ALLOWED_REPO",),
            extra_ro_binds=extra_ro,
        )
        p = subprocess.run(bwrap_argv, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, f"stdout={p.stdout}\nstderr={p.stderr}")
        self.assertTrue(captured_req_dirs)
        self.assertTrue(
            os.path.realpath(captured_req_dirs[0]).startswith(os.path.realpath(broker.pb_root) + os.sep),
            f"expected req_dir under {broker.pb_root}, got {captured_req_dirs[0]}",
        )

    def test_broker_rejects_oversized_request_and_enforces_stream_timeout(self):
        broker = mc_push_broker.PushBrokerServer(
            self.info,
            allowed_common_dirs=frozenset({self.common_dir}),
            state_dir=self.state,
            runner=self._direct_test_runner,
        )
        broker.start()
        self.addCleanup(broker.stop)

        # Oversized request (> 64 KiB) rejected cleanly with exit 126.
        shim_env = _clean_host_env(
            PATH=mc_isolate._prepend_path(self.info["bin_dir"], os.environ.get("PATH") or "/usr/bin:/bin"),
            MC_PUSH_BROKER_SOCK=broker.sock_path,
            MC_PUSH_BROKER_TOKEN=broker.token,
        )
        p_big = subprocess.run(
            ["git", "-C", self.wt, "push", "-o", "A" * 70000, "origin", "ws/feat"],
            capture_output=True, text=True, env=shim_env,
        )
        self.assertEqual(p_big.returncode, 126)
        self.assertIn("64 KiB", p_big.stderr)

        # _stream_subprocess enforces deadline and invokes on_cancel with exit 124.
        import socket as _sock
        s1, s2 = _sock.socketpair()
        self.addCleanup(s1.close)
        self.addCleanup(s2.close)
        timed_out = []
        rc = mc_push_broker._stream_subprocess(
            [sys.executable, "-c", "import time; time.sleep(10)"],
            s1,
            timeout_s=1,
            on_cancel=lambda: timed_out.append(True),
        )
        # _stream_subprocess clamps minimum timeout to 5s, so verify fast timeout via direct monkeypatch:
        self.assertEqual(rc, 124)
        self.assertTrue(timed_out)


class TestTailscaleServePorts(unittest.TestCase):
    def test_parse_tailscale_serve_ports(self):
        sample = json.dumps({
            "TCP": {
                "10000": {"TCPForward": "127.0.0.1:8797"},
                "443": {"HTTPS": True},
                "8443": {"TCPForward": "[::1]:9001"},
                "9002": {"TCPForward": "unix:/tmp/app:8080/my.sock"},
                "9003": {"TCPForward": "::1"},
                "9004": {"TCPForward": "fe80::1234"},
                "9005": {"TCPForward": "127.0.0.1:0"},
                "9006": {"TCPForward": "127.0.0.1:65536"},
            },
            "Web": {
                "omarchy-rig.example.ts.net:443": {
                    "Handlers": {
                        "/": {"Proxy": "http://127.0.0.1:8787"},
                        "/api": {"Proxy": "https+insecure://localhost:8443/v1"},
                        "/default-http": {"Proxy": "http://127.0.0.1"},
                        "/default-https": {"Proxy": "https://localhost/api"},
                        "/default-https-insecure": {"Proxy": "https+insecure://127.0.0.1"},
                        "/unix": {"Proxy": "unix:/run/app:9999/sock"},
                        "/static": {"Path": "/var/www"},
                    }
                }
            },
            "Foreground": {
                "sess1": {
                    "TCP": {"9999": {"TCPForward": "127.0.0.1:8797"}},
                    "Web": {
                        "omarchy-rig.example.ts.net:8080": {
                            "Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}
                        }
                    },
                }
            },
            "Services": {
                "svc:reports": {
                    "TCP": {"443": {"TCPForward": "127.0.0.1:4100"}},
                    "Web": {
                        "reports.example.ts.net:443": {
                            "Handlers": {"/": {"Proxy": "http://127.0.0.1:4200"}}
                        }
                    },
                }
            },
            "AllowFunnel": {"omarchy-rig.example.ts.net:10000": True},
        })
        self.assertEqual(
            mc_isolate.parse_tailscale_serve_ports(sample),
            [80, 443, 3000, 4100, 4200, 8443, 8787, 8797, 9001],
        )
        self.assertIsNone(mc_isolate.parse_tailscale_serve_ports(""))
        self.assertIsNone(mc_isolate.parse_tailscale_serve_ports("not-json"))
        self.assertIsNone(mc_isolate.parse_tailscale_serve_ports("null"))
        self.assertIsNone(mc_isolate.parse_tailscale_serve_ports("[]"))
        self.assertEqual(mc_isolate.parse_tailscale_serve_ports("{}"), [])
        self.assertEqual(mc_isolate._extract_backend_port("https://localhost/api"), 443)
        self.assertEqual(mc_isolate._extract_backend_port("https+insecure://127.0.0.1"), 443)

    def test_collect_tailscale_serve_ports_errors_and_success(self):
        import socket as _sock
        from unittest import mock

        with tempfile.TemporaryDirectory(prefix="mc-ts-sock-") as tmp:
            sock_path = os.path.join(tmp, "tailscaled.sock")
            s = _sock.socket(_sock.AF_UNIX, _sock.SOCK_STREAM)
            try:
                s.bind(sock_path)
                s.listen(1)
            finally:
                s.close()

            ok_json = json.dumps({"TCP": {"10000": {"TCPForward": "127.0.0.1:8797"}}})
            with mock.patch.object(
                mc_isolate.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(["tailscale"], 0, stdout=ok_json, stderr=""),
            ):
                self.assertEqual(mc_isolate.collect_tailscale_serve_ports(socket_path=sock_path), [8797])

            with mock.patch.object(
                mc_isolate.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(["tailscale"], 1, stdout="", stderr="err"),
            ):
                self.assertIsNone(mc_isolate.collect_tailscale_serve_ports(socket_path=sock_path))

            with mock.patch.object(mc_isolate.subprocess, "run", side_effect=FileNotFoundError("no tailscale")):
                self.assertIsNone(mc_isolate.collect_tailscale_serve_ports(socket_path=sock_path))

            with mock.patch.object(
                mc_isolate.subprocess, "run", side_effect=subprocess.TimeoutExpired(["tailscale"], 5)
            ):
                self.assertIsNone(mc_isolate.collect_tailscale_serve_ports(socket_path=sock_path))

            # Missing socket or regular file returns None immediately without spawning tailscale.
            missing = os.path.join(tmp, "missing.sock")
            reg_file = os.path.join(tmp, "not-a-sock")
            with open(reg_file, "w", encoding="utf-8") as f:
                f.write("x")
            with mock.patch.object(mc_isolate.subprocess, "run") as mock_run:
                self.assertIsNone(mc_isolate.collect_tailscale_serve_ports(socket_path=missing))
                self.assertIsNone(mc_isolate.collect_tailscale_serve_ports(socket_path=reg_file))
                mock_run.assert_not_called()

    def test_prepare_profile_and_bwrap_argv_expose_serve_ports(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            state = os.path.join(tmp, "state")
            os.makedirs(home, exist_ok=True)
            info = mc_isolate.prepare_profile(
                "autogrind",
                state_dir=state,
                home=home,
                tailscale_serve_ports=[8797, 8787, 8797],
            )
            self.assertEqual(info["tailscale_serve_ports"], [8787, 8797])
            ports_file = info["tailscale_serve_ports_file"]
            self.assertTrue(os.path.isfile(ports_file))
            with open(ports_file, encoding="utf-8") as f:
                self.assertEqual(f.read(), "8787\n8797\n")

            env_args = mc_isolate.herdr_env_args(info, base_env={"PATH": "/usr/bin:/bin"})
            self.assertIn("MC_TAILSCALE_SERVE_PORTS=8787,8797", env_args)
            self.assertIn(f"MC_TAILSCALE_SERVE_PORTS_FILE={ports_file}", env_args)

            spec = mc_isolate.build_isolation_spec(info, env={"PATH": "/usr/bin:/bin"})
            self.assertEqual(spec["base_set_env"]["MC_TAILSCALE_SERVE_PORTS"], "8787,8797")
            self.assertEqual(spec["base_set_env"]["MC_TAILSCALE_SERVE_PORTS_FILE"], ports_file)

            argv = mc_isolate.build_bwrap_argv(info, ["/bin/true"], env={"PATH": "/usr/bin:/bin"})
            self.assertIn("--setenv", argv)
            # Check both env vars and RO bind of profile dir (which contains tailscale-serve-ports.txt)
            setenv_pairs = {
                argv[i + 1]: argv[i + 2]
                for i in range(len(argv) - 2)
                if argv[i] == "--setenv"
            }
            self.assertEqual(setenv_pairs.get("MC_TAILSCALE_SERVE_PORTS"), "8787,8797")
            self.assertEqual(setenv_pairs.get("MC_TAILSCALE_SERVE_PORTS_FILE"), ports_file)
            ro_pairs = [
                (argv[i + 1], argv[i + 2])
                for i in range(len(argv) - 2)
                if argv[i] == "--ro-bind"
            ]
            self.assertIn((os.path.realpath(info["dir"]), os.path.realpath(info["dir"])), ro_pairs)

    def test_unknown_vs_empty_serve_ports(self):
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            state = os.path.join(tmp, "state")
            os.makedirs(home, exist_ok=True)
            # Verified empty list
            info_empty = mc_isolate.prepare_profile("autogrind", state_dir=state, home=home, tailscale_serve_ports=[])
            self.assertEqual(info_empty["tailscale_serve_ports"], [])
            with open(info_empty["tailscale_serve_ports_file"], encoding="utf-8") as f:
                self.assertEqual(f.read(), "")
            self.assertIn("MC_TAILSCALE_SERVE_PORTS=", mc_isolate.herdr_env_args(info_empty, base_env={"PATH": "/usr/bin:/bin"}))
            self.assertEqual(mc_isolate.build_isolation_spec(info_empty, env={"PATH": "/usr/bin:/bin"})["base_set_env"]["MC_TAILSCALE_SERVE_PORTS"], "")

            # Unknown (host query failed -> None)
            with mock.patch.object(mc_isolate, "collect_tailscale_serve_ports", return_value=None):
                info_unk = mc_isolate.prepare_profile("autogrind", state_dir=state, home=home)
            self.assertIsNone(info_unk["tailscale_serve_ports"])
            with open(info_unk["tailscale_serve_ports_file"], encoding="utf-8") as f:
                self.assertEqual(f.read(), "# unknown\n")
            self.assertIn("MC_TAILSCALE_SERVE_PORTS=unknown", mc_isolate.herdr_env_args(info_unk, base_env={"PATH": "/usr/bin:/bin"}))
            self.assertEqual(mc_isolate.build_isolation_spec(info_unk, env={"PATH": "/usr/bin:/bin"})["base_set_env"]["MC_TAILSCALE_SERVE_PORTS"], "unknown")

    def test_exec_isolated_env_shim_sets_serve_ports(self):
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            state = os.path.join(tmp, "state")
            os.makedirs(home, exist_ok=True)
            captured: list[dict[str, str]] = []

            def fake_execvpe(_file, _argv, env):
                captured.append(dict(env))

            with (
                mock.patch.dict(os.environ, {"MC_ISOLATE_ACTIVE": "0", "MC_ISOLATE_REQUIRE_BWRAP": "0"}, clear=False),
                mock.patch.object(mc_isolate, "bwrap_available", return_value=False),
                mock.patch.object(mc_isolate, "collect_tailscale_serve_ports", return_value=[8787, 8797]),
                mock.patch.object(os, "execvpe", side_effect=fake_execvpe),
            ):
                mc_isolate.exec_isolated("autogrind", ["/bin/true"], state_dir=state, home=home)
            self.assertEqual(len(captured), 1)
            self.assertEqual(captured[0]["MC_TAILSCALE_SERVE_PORTS"], "8787,8797")
            self.assertTrue(captured[0]["MC_TAILSCALE_SERVE_PORTS_FILE"].endswith("tailscale-serve-ports.txt"))

            captured.clear()
            with (
                mock.patch.dict(os.environ, {"MC_ISOLATE_ACTIVE": "0", "MC_ISOLATE_REQUIRE_BWRAP": "0"}, clear=False),
                mock.patch.object(mc_isolate, "bwrap_available", return_value=False),
                mock.patch.object(mc_isolate, "collect_tailscale_serve_ports", return_value=None),
                mock.patch.object(os, "execvpe", side_effect=fake_execvpe),
            ):
                mc_isolate.exec_isolated("autogrind", ["/bin/true"], state_dir=state, home=home)
            self.assertEqual(len(captured), 1)
            self.assertEqual(captured[0]["MC_TAILSCALE_SERVE_PORTS"], "unknown")

class ResolveGithubTokenDbusGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-dbus-guard-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _make_unix_socket(self, path: str) -> None:
        import socket as _sock

        s = _sock.socket(_sock.AF_UNIX, _sock.SOCK_STREAM)
        try:
            s.bind(path)
            s.listen(1)
        finally:
            s.close()

    def test_no_autolaunch_dbus_address_edge_cases(self):
        from unittest import mock

        # Missing socket -> disabled:
        empty_run = os.path.join(self.tmp, "empty-run")
        os.makedirs(empty_run, exist_ok=True)
        self.assertEqual(
            mc_push_broker._no_autolaunch_dbus_address({"XDG_RUNTIME_DIR": empty_run}),
            "disabled:",
        )

        # Existing owned Unix socket -> percent-escaped unix:path=
        special_run = os.path.join(self.tmp, "run dir,x")
        os.makedirs(special_run, exist_ok=True)
        sock_path = os.path.join(special_run, "bus")
        self._make_unix_socket(sock_path)
        pinned = mc_push_broker._no_autolaunch_dbus_address({"XDG_RUNTIME_DIR": special_run})
        self.assertTrue(pinned.startswith("unix:path="), pinned)
        self.assertIn("%20", pinned)
        self.assertIn("%2C", pinned)

        # Wrong-owner socket -> disabled:
        with mock.patch.object(os, "geteuid", return_value=os.geteuid() + 1):
            self.assertEqual(
                mc_push_broker._no_autolaunch_dbus_address({"XDG_RUNTIME_DIR": special_run}),
                "disabled:",
            )

        # Regular file at bus -> disabled:
        file_run = os.path.join(self.tmp, "file-run")
        os.makedirs(file_run, exist_ok=True)
        with open(os.path.join(file_run, "bus"), "w", encoding="utf-8") as f:
            f.write("not a socket")
        self.assertEqual(
            mc_push_broker._no_autolaunch_dbus_address({"XDG_RUNTIME_DIR": file_run}),
            "disabled:",
        )

        # Symlink to owned socket -> rejected by lstat -> disabled:
        link_run = os.path.join(self.tmp, "link-run")
        os.makedirs(link_run, exist_ok=True)
        os.symlink(sock_path, os.path.join(link_run, "bus"))
        self.assertEqual(
            mc_push_broker._no_autolaunch_dbus_address({"XDG_RUNTIME_DIR": link_run}),
            "disabled:",
        )

        # Relative XDG_RUNTIME_DIR -> fail closed to disabled:
        self.assertEqual(
            mc_push_broker._no_autolaunch_dbus_address({"XDG_RUNTIME_DIR": "rel/dir"}),
            "disabled:",
        )

        # Spawning, malformed, whitespace, and control-char addresses -> disabled:
        for bad in (
            "autolaunch:",
            "AUTOLAUNCH:scope=x",
            "autolaunch",
            "unixexec:path=/bin/true",
            " ;   ",
            "garbage",
            ":",
            ":foo",
            "unix:path=/run/user/1000/bus\nautolaunch:",
            "unix:path=/run/user/1000/bus\x00bad",
        ):
            self.assertEqual(
                mc_push_broker._no_autolaunch_dbus_address({"DBUS_SESSION_BUS_ADDRESS": bad}),
                "disabled:",
                bad,
            )

        # Mixed list strips autolaunch/unixexec and preserves safe entries:
        self.assertEqual(
            mc_push_broker._no_autolaunch_dbus_address(
                {"DBUS_SESSION_BUS_ADDRESS": "unix:path=/x;autolaunch:;unixexec:path=/bin/sh"}
            ),
            "unix:path=/x",
        )
        self.assertEqual(
            mc_push_broker._no_autolaunch_dbus_address(
                {"DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus"}
            ),
            "unix:path=/run/user/1000/bus",
        )
        # Control char or NUL in XDG_RUNTIME_DIR -> disabled:
        for bad_xdg in ("/tmp/bad\nrun", "/tmp/bad\x00run"):
            self.assertEqual(
                mc_push_broker._no_autolaunch_dbus_address({"XDG_RUNTIME_DIR": bad_xdg}),
                "disabled:",
                bad_xdg,
            )

    def test_resolve_github_token_sanitizes_env_without_mutating_caller(self):
        from unittest import mock

        empty_run = os.path.join(self.tmp, "empty-run-tok")
        os.makedirs(empty_run, exist_ok=True)
        caller_env = {"PATH": "/usr/bin:/bin", "XDG_RUNTIME_DIR": empty_run}
        seen_envs: list[dict[str, str]] = []

        def fake_run(argv, **kwargs):
            seen_envs.append(dict(kwargs["env"]))
            return subprocess.CompletedProcess(argv, 0, stdout="gho_mocked_token\n", stderr="")

        with (
            mock.patch.object(os.path, "isfile", return_value=True),
            mock.patch.object(os, "access", return_value=True),
            mock.patch.object(mc_push_broker.subprocess, "run", side_effect=fake_run),
        ):
            tok = mc_push_broker.resolve_github_token(gh_bin="/usr/bin/gh", env=caller_env)
        self.assertEqual(tok, "gho_mocked_token")
        self.assertNotIn("DBUS_SESSION_BUS_ADDRESS", caller_env)
        self.assertEqual(seen_envs[0]["DBUS_SESSION_BUS_ADDRESS"], "disabled:")

    def test_resolve_github_token_still_reads_gh_token_and_plaintext_hosts(self):
        if not (os.path.isfile("/usr/bin/gh") and os.access("/usr/bin/gh", os.X_OK)):
            self.skipTest("/usr/bin/gh unavailable")
        empty_run = os.path.join(self.tmp, "empty-run-gh")
        cfg_dir = os.path.join(self.tmp, "gh-cfg")
        os.makedirs(empty_run, exist_ok=True)
        os.makedirs(cfg_dir, exist_ok=True)

        tok_env = mc_push_broker.resolve_github_token(
            gh_bin="/usr/bin/gh",
            env={
                "PATH": "/usr/bin:/bin",
                "HOME": self.tmp,
                "XDG_RUNTIME_DIR": empty_run,
                "GH_CONFIG_DIR": cfg_dir,
                "GH_TOKEN": "gho_env_token_12345",
            },
        )
        self.assertEqual(tok_env, "gho_env_token_12345")

        with open(os.path.join(cfg_dir, "hosts.yml"), "w", encoding="utf-8") as f:
            f.write("github.com:\n    oauth_token: gho_plain_hosts_token\n    user: tester\n")
        tok_file = mc_push_broker.resolve_github_token(
            gh_bin="/usr/bin/gh",
            env={
                "PATH": "/usr/bin:/bin",
                "HOME": self.tmp,
                "XDG_RUNTIME_DIR": empty_run,
                "GH_CONFIG_DIR": cfg_dir,
            },
        )
        self.assertEqual(tok_file, "gho_plain_hosts_token")

    def test_resolve_github_token_real_gh_never_spawns_daemons(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        if not (os.path.isfile("/usr/bin/gh") and os.access("/usr/bin/gh", os.X_OK)):
            self.skipTest("/usr/bin/gh unavailable")
        probe = (
            "import os, socket, sys, tempfile, time\n"
            "sys.path.insert(0, sys.argv[1])\n"
            "import mc_push_broker\n"
            "tmp = tempfile.mkdtemp(prefix='mc-gh-live-')\n"
            "empty_run = os.path.join(tmp, 'empty-run')\n"
            "stale_run = os.path.join(tmp, 'stale-run')\n"
            "cfg_dir = os.path.join(tmp, 'gh-cfg')\n"
            "os.makedirs(empty_run); os.makedirs(stale_run); os.makedirs(cfg_dir)\n"
            "s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
            "s.bind(os.path.join(stale_run, 'bus')); s.listen(1); s.close()\n"
            "for label, rdir in (('empty', empty_run), ('stale', stale_run)):\n"
            "    env = {'PATH': '/usr/bin:/bin', 'HOME': tmp, 'XDG_RUNTIME_DIR': rdir, 'GH_CONFIG_DIR': cfg_dir}\n"
            "    t0 = time.monotonic()\n"
            "    tok = mc_push_broker.resolve_github_token(gh_bin='/usr/bin/gh', env=env)\n"
            "    dt = time.monotonic() - t0\n"
            "    assert tok is None, (label, tok)\n"
            "    assert dt < 5.0, (label, dt)\n"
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
            "print('REAL_GH_CLEAN')\n"
        )
        cmd = [
            "bwrap", "--unshare-pid", "--die-with-parent",
            "--dev-bind", "/", "/", "--proc", "/proc",
            "--perms", "01777", "--tmpfs", "/tmp",
            "--", sys.executable, "-c", probe, HERE,
        ]
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, f"stdout={p.stdout}\nstderr={p.stderr}")
        self.assertIn("REAL_GH_CLEAN", p.stdout)


class WritableAllowListTests(unittest.TestCase):
    """Card bwrap-writable-allowlist: only allow-listed sub-paths of ~/.cache, ~/.local/state, ~/Documents and ~/.omp
    are writable; the trees themselves stay read-only."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.realpath(os.path.join(self.tmp, "home"))
        for rel in (".cache/oh-my-posh", ".cache/omp", ".cache/uv", ".local/state/mise/trusted-configs",
                    ".local/state/herdr/plugins", ".local/state/mc-stacks", "Documents/reports", "Documents/medical",
                    ".omp/natives", ".omp/plugins", ".omp/agent/.git", ".omp/agent/sessions", ".omp/logs", ".omp/browser-profiles",
                    ".omp/antigravity-cli/gemini", ".omp/antigravity-cli/bin"):
            os.makedirs(os.path.join(self.home, rel), exist_ok=True)
        for rel in (".bash_history", ".omp/stats.db"):
            open(os.path.join(self.home, rel), "w").close()
        mc_isolate.ensure_host_protect_dirs(self.home)
        info = mc_isolate.prepare_profile("autogrind", state_dir=os.path.join(self.tmp, "state"), home=self.home,
                                          tailscale_serve_ports=[])
        self.argv = mc_isolate.build_bwrap_argv(info, ["/bin/true"], env={"PATH": "/usr/bin:/bin", "HOME": self.home})

    def _pairs(self, flag):
        return {self.argv[i + 2] for i in range(len(self.argv) - 2) if self.argv[i] == flag}

    def _h(self, rel):
        return os.path.join(self.home, rel)

    def test_trees_and_host_consumers_not_writable(self):
        rw = self._pairs("--bind")
        for rel in (".cache", ".local/state", "Documents", ".omp", ".bash_history", ".cache/oh-my-posh", ".cache/omp",
                    ".cache/uv", ".local/state/mise", ".local/state/herdr", "Documents/medical", ".omp/natives",
                    ".omp/plugins", ".omp/stats.db", ".omp/antigravity-cli/bin"):
            self.assertNotIn(self._h(rel), rw, rel)

    def test_allow_listed_paths_writable(self):
        rw = self._pairs("--bind")
        for rel in (".cache/mc-isolate", ".local/state/mc", ".local/state/mc-stacks",
                    "Documents/reports", ".omp/agent", ".omp/logs", ".omp/browser-profiles", ".omp/antigravity-cli/gemini"):
            self.assertIn(self._h(rel), rw, rel)
        self.assertEqual(os.stat(self._h(".cache/mc-isolate")).st_mode & 0o777, 0o700)

    def test_omp_agent_git_read_only_on_top(self):
        self.assertIn(self._h(".omp/agent/.git"), self._pairs("--ro-bind"))

    def test_cache_env_redirected(self):
        env = {self.argv[i + 1]: self.argv[i + 2] for i in range(len(self.argv) - 2) if self.argv[i] == "--setenv"}
        self.assertEqual(env["XDG_CACHE_HOME"], self._h(".cache/mc-isolate/xdg"))
        self.assertEqual(env["HISTFILE"], "/tmp/.mc_isolate_bash_history")
        self.assertEqual(env["PLAYWRIGHT_BROWSERS_PATH"], self._h(".cache/ms-playwright"))

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_live_writes(self):
        argv = self.argv[:-1] + ["sh", "-c",
            f'set -e; echo ok > "{self._h("Documents/reports/x")}"; echo ok > "$XDG_CACHE_HOME/x"; '
            f'for p in "{self._h(".cache/newdir")}" "{self._h(".omp/natives/x")}" "{self._h(".local/state/x")}" '
            f'"{self._h("Documents/x")}" "{self._h(".bash_history")}" "{self._h(".omp/agent/.git/x")}"; do '
            f'if echo pwn > "$p" 2>/dev/null; then echo "WRITABLE $p"; exit 3; fi; done']
        p = subprocess.run(argv, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)


class SharedLockFilesTests(unittest.TestCase):
    """Card fm-isolate-tmp-locks-not-shared: the host side of the shared repo lock files (mc-spawn's
    `/tmp/<repo>-integrate.lock` and `/tmp/<repo>-prepush.lock`) before bwrap binds them into the sandbox."""

    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp(prefix="mc-locks-"))
        self.addCleanup(shutil.rmtree, self.root, True)

    def p(self, name):
        return os.path.join(self.root, name)

    def test_shared_lock_paths_match_the_prompt_naming(self):
        self.assertEqual(mc_isolate.shared_lock_paths("/x/omp-discord-bot/", "/tmp"),
                         ["/tmp/omp-discord-bot-integrate.lock", "/tmp/omp-discord-bot-prepush.lock"])
        with mock.patch.object(mc_isolate, "SHARED_LOCK_TMP_ROOT", self.root):
            self.assertEqual(mc_isolate.shared_lock_paths("/x/a"), [self.p("a-integrate.lock"), self.p("a-prepush.lock")])

    def test_creates_refreshes_dedupes_and_skips_unsafe_files(self):
        import contextlib
        import io
        import io
        import stat as st_mod

        old = self.p("b-prepush.lock")
        with open(old, "w"):
            pass
        os.utime(old, (1_000_000, 1_000_000))
        os.symlink("/etc/hostname", self.p("c-integrate.lock"))
        os.mkdir(self.p("c-prepush.lock"))
        os.mkfifo(self.p("d-integrate.lock"))
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            got = mc_isolate.ensure_shared_lock_files(["/x/a", "/y/b/", "/z/c", "", "/x/a", "/w/d", "/z2/c"],
                                                      tmp_root=self.root)
        self.assertEqual(got, [self.p("a-integrate.lock"), self.p("a-prepush.lock"), self.p("b-integrate.lock"),
                               self.p("b-prepush.lock"), self.p("d-prepush.lock")])
        umask = os.umask(0)
        os.umask(umask)
        for path in got:
            st = os.lstat(path)
            self.assertTrue(st_mod.S_ISREG(st.st_mode), path)
            self.assertEqual(st.st_uid, os.getuid())
        self.assertEqual(st_mod.S_IMODE(os.lstat(self.p("a-integrate.lock")).st_mode), 0o644 & ~umask)
        self.assertGreater(os.stat(old).st_mtime, 1_000_000 + 86400)  # refreshed for the 10-day tmpfiles clean
        self.assertTrue(os.path.islink(self.p("c-integrate.lock")))  # never followed or replaced
        for bad, why in (("c-integrate.lock", "symlink"), ("c-prepush.lock", "not a regular file"),
                         ("d-integrate.lock", "not a regular file")):
            warning = f"mc-isolate: WARNING: lock file {self.p(bad)} is not shared with this job ({why})"
            self.assertEqual(err.getvalue().count(warning), 1, err.getvalue())  # once, also for the second "c" repo

    def test_resets_the_mode_and_refuses_hard_links(self):
        """Code review: a mode change on the host lock file is undone as `(mode & 0o644) | 0o600` (`000` -> `0o600`,
        `0777` -> `0o644`); a file with a second hard link is not bound (another file of this user would sit behind
        the bind)."""
        import contextlib
        import io
        import stat as st_mod

        locked_out = self.p("a-integrate.lock")
        with open(locked_out, "w"):
            pass
        os.chmod(locked_out, 0o000)
        wide = self.p("b-integrate.lock")
        with open(wide, "w"):
            pass
        os.chmod(wide, 0o777)
        other = self.p("victim.txt")
        with open(other, "w") as f:
            f.write("keep\n")
        os.link(other, self.p("a-prepush.lock"))
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            got = mc_isolate.ensure_shared_lock_files(["/x/a", "/x/b"], tmp_root=self.root)
        self.assertEqual(got, [locked_out, wide, self.p("b-prepush.lock")])
        self.assertEqual(st_mod.S_IMODE(os.lstat(locked_out).st_mode), 0o600)
        self.assertEqual(st_mod.S_IMODE(os.lstat(wide).st_mode), 0o644)
        self.assertIn(f"lock file {self.p('a-prepush.lock')} is not shared with this job (2 hard links)", err.getvalue())
        with open(other) as f:
            self.assertEqual(f.read(), "keep\n")

    def test_other_owner_is_not_shared(self):
        real_fstat = os.fstat

        def fstat(fd):
            st = real_fstat(fd)
            return os.stat_result((st.st_mode, st.st_ino, st.st_dev, st.st_nlink, st.st_uid + 1, *tuple(st)[5:]))

        with mock.patch.object(mc_isolate.os, "fstat", side_effect=fstat):
            with mock.patch("sys.stderr"):
                self.assertEqual(mc_isolate.ensure_shared_lock_files(["/x/e"], tmp_root=self.root), [])

    def test_shared_lock_binds_keeps_only_regular_files_directly_in_tmp(self):
        locks = mc_isolate.ensure_shared_lock_files(["/x/a"], tmp_root=self.root)
        os.symlink(locks[0], self.p("l-integrate.lock"))
        sub = os.path.join(self.root, "sub")
        os.mkdir(sub)
        nested = os.path.join(sub, "n-integrate.lock")
        with open(nested, "w"):
            pass
        got = mc_isolate.shared_lock_binds([*locks, locks[0], self.p("l-integrate.lock"), nested, self.p("gone.lock"),
                                            ""], self.root)
        self.assertEqual(got, locks)
        self.assertEqual(mc_isolate.shared_lock_binds(locks, ""), [])
        self.assertEqual(mc_isolate.shared_lock_binds(locks, os.path.join(self.root, "missing")), [])
        with mock.patch.object(mc_isolate, "SHARED_LOCK_TMP_ROOT", self.root):
            self.assertEqual(mc_isolate.shared_lock_binds(locks), locks)



class PnpmSandboxAndStaleNodeModulesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.realpath(os.path.join(self.tmp.name, "home"))
        os.makedirs(os.path.join(self.home, ".cache"), exist_ok=True)
        self.wt = os.path.join(self.home, "Github", "repo-wt-test")
        os.makedirs(self.wt, exist_ok=True)
        with open(os.path.join(self.wt, ".git"), "w") as f:
            f.write("gitdir: /tmp/fake-gitdir\n")

    def tearDown(self):
        self.tmp.cleanup()

    def test_pnpm_store_and_state_env_redirected_in_isolate_and_broker(self):
        info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")), "job_writable": [self.wt]}
        spec = mc_isolate.build_isolation_spec(info, env={"HOME": self.home, "PATH": "/usr/bin"})
        env_iso = spec["base_set_env"]
        expected_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store")
        expected_state = os.path.join(self.home, ".cache/mc-isolate/pnpm/state")
        self.assertEqual(env_iso["pnpm_config_store_dir"], expected_store)
        self.assertEqual(env_iso["pnpm_config_state_dir"], expected_state)
        self.assertEqual(env_iso["pnpm_config_package_import_method"], "copy")
        mc_isolate.ensure_host_protect_dirs(self.home)
        self.assertTrue(os.path.isdir(expected_store))
        self.assertTrue(os.path.isdir(expected_state))

        broker_env = mc_push_broker.build_broker_env(
            info,
            base_env={"HOME": self.home, "PATH": "/usr/bin"},
        )
        self.assertEqual(broker_env["pnpm_config_store_dir"], expected_store)
        self.assertEqual(broker_env["pnpm_config_state_dir"], expected_state)
        self.assertEqual(broker_env["pnpm_config_package_import_method"], "copy")

    def test_pnpm_home_redirected_in_isolate_and_broker(self):
        # Card fm-isolate-pinned-pnpm-host-state: pnpm keeps downloaded pinned versions in its home; the host's is read-only.
        want = os.path.join(self.home, ".cache/mc-isolate/pnpm/home")
        info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")), "job_writable": [self.wt]}
        host = os.path.join(self.home, ".local/share/pnpm")
        for env in ({"HOME": self.home, "PATH": "/usr/bin"}, {"HOME": self.home, "PATH": "/usr/bin", "PNPM_HOME": host}):
            with self.subTest(inherited="PNPM_HOME" in env):
                spec = mc_isolate.build_isolation_spec(info, env=env)
                self.assertEqual(spec["base_set_env"]["PNPM_HOME"], want)
                self.assertNotIn("PNPM_HOME", spec["unset_env"])
                self.assertEqual(mc_push_broker.build_broker_env(info, base_env=env)["PNPM_HOME"], want)
                argv = mc_isolate.build_bwrap_argv(info, ["true"], env=env)
                self.assertIn(["--setenv", "PNPM_HOME", want], [argv[i:i + 3] for i in range(len(argv))])
        mc_isolate.ensure_host_protect_dirs(self.home)
        self.assertEqual(os.stat(want).st_mode & 0o777, 0o700)
        # pnpm 9 and 10 without a pin put their store in the pnpm home; such a tree must still count as "other store".
        self.assertFalse(mc_isolate._is_under(want, mc_isolate._sandbox_pnpm_store_dir(self.home)))

    def test_live_pinned_pnpm_switch_does_not_need_the_host_pnpm_home(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        host_lock = os.path.join(self.home, ".local/share/pnpm/global/v11/pnpm-lock.yaml")
        os.makedirs(os.path.dirname(host_lock))
        with open(host_lock, "w", encoding="utf-8") as f:
            f.write("pnpm 11.16.0\n")
        # Same steps as pnpm 12 for a repo that pins pnpm 10: the pin differs from the lockfile, so write the new pin.
        switch = ('d="${PNPM_HOME:-$HOME/.local/share/pnpm}/global/v11"; mkdir -p "$d" && '
                  'echo "pnpm 10.34.5" > "$d/pnpm-lock.yaml" && cat "$d/pnpm-lock.yaml"')
        info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")), "job_writable": [self.wt]}
        env = {**os.environ, "HOME": self.home}
        mc_isolate.ensure_host_protect_dirs(self.home)
        for name, cmd, ok in (("sandbox home", switch, True), ("host home", "unset PNPM_HOME; " + switch, False)):
            with self.subTest(name):
                # The test home is below /tmp, so keep the real /tmp (tmp_dir names a missing dir).
                argv = mc_isolate.build_bwrap_argv(info, ["sh", "-c", cmd], env=env, tmp_dir=os.path.join(self.tmp.name, "none"))
                p = subprocess.run(argv, env=env, capture_output=True, text=True)
                self.assertEqual(p.returncode == 0, ok, p.stdout + p.stderr)
                self.assertEqual(p.stdout, "pnpm 10.34.5\n" if ok else "")
        with open(host_lock, encoding="utf-8") as f:
            self.assertEqual(f.read(), "pnpm 11.16.0\n")

    def _pnpm_env_pair(self, *worktrees):
        """The sandbox env and the push broker env for a job that may write `worktrees`."""
        info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")),
                "job_writable": list(worktrees)}
        env = {"HOME": self.home, "PATH": "/usr/bin"}
        return mc_isolate.build_isolation_spec(info, env=env)["base_set_env"], mc_push_broker.build_broker_env(info, base_env=env)

    def _write_package_json(self, wt, text):
        with open(os.path.join(wt, "package.json"), "w", encoding="utf-8") as f:
            f.write(text)

    def test_pnpm10_pin_adds_npm_config_store_names_in_isolate_and_broker(self):
        # Card fm-isolate-pnpm10-push-wipe: pnpm 10 and older ignore pnpm_config_*; they read npm_config_*.
        store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store")
        for pin in ("pnpm@10.34.5", "pnpm@10.34.5+sha512.abc123", "pnpm@10.0.0", "pnpm@10", "pnpm@9.15.9", "pnpm@8"):
            with self.subTest(pin=pin):
                self._write_package_json(self.wt, json.dumps({"packageManager": pin}))
                for env in self._pnpm_env_pair(self.wt):
                    self.assertEqual(env.get("npm_config_store_dir"), store)
                    self.assertEqual(env.get("npm_config_package_import_method"), "copy")
                    self.assertEqual(env["pnpm_config_store_dir"], store)
        # One pnpm 10 worktree among others is enough, in any order.
        other = os.path.join(self.home, "Github", "other-wt")
        os.makedirs(other)
        self._write_package_json(other, '{"packageManager": "pnpm@12.30.1"}')
        for wts in ((self.wt, other), (other, self.wt)):
            for env in self._pnpm_env_pair(*wts):
                self.assertEqual(env.get("npm_config_store_dir"), store)

    def test_pnpm10_pin_drops_case_variants_of_the_npm_config_names(self):
        # pnpm 10 reads npm_config_* in any case, so an inherited uppercase name could win over the sandbox value.
        info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")),
                "job_writable": [self.wt]}
        env = {"HOME": self.home, "PATH": "/usr/bin", "NPM_CONFIG_STORE_DIR": "/host/store", "npm_config_store_dir": "/host/store",
               "Npm_Config_Package_Import_Method": "hardlink", "NPM_CONFIG_REGISTRY": "https://registry.example"}
        for pinned in (False, True):
            self._write_package_json(self.wt, '{"packageManager": "pnpm@%s"}' % ("10.34.5" if pinned else "12.30.1"))
            unset = mc_isolate.build_isolation_spec(info, env=env)["unset_env"]
            built = mc_push_broker.build_broker_env(info, base_env=env)
            for k in ("NPM_CONFIG_STORE_DIR", "Npm_Config_Package_Import_Method"):
                self.assertEqual(k in unset, pinned, k)
                self.assertEqual(k in built, not pinned, k)
            self.assertNotIn("npm_config_store_dir", unset)
            self.assertNotIn("NPM_CONFIG_REGISTRY", unset)
            self.assertEqual(built["NPM_CONFIG_REGISTRY"], "https://registry.example")
            self.assertEqual(built["npm_config_store_dir"] == "/host/store", not pinned)

    def test_no_npm_config_store_names_without_a_pnpm10_pin(self):
        # npm prints "Unknown env config" warnings for these names on every call, so other repos must not get them.
        for text in (
            '{"packageManager": "pnpm@11.29.1"}', '{"packageManager": "pnpm@12.30.1"}', '{"packageManager": "pnpm@100.0.0"}',
            '{"packageManager": "pnpm@^10.0.0"}', '{"packageManager": "npm@10.9.0"}',
            '{"packageManager": "yarn@4.1.0"}', '{"packageManager": "xpnpm@10.0.0"}',
            '{"packageManager": "pnpm"}', '{"packageManager": "pnpm@latest"}', '{"packageManager": 10}',
            '{"packageManager": null}', '{"name": "x"}', '["pnpm@10.34.5"]', '{"packageManager": "pnpm@10', "", "[" * 200_000,
        ):
            with self.subTest(text=text[:40]):
                self._write_package_json(self.wt, text)
                for env in self._pnpm_env_pair(self.wt):
                    self.assertFalse(set(mc_isolate.PNPM10_CACHE_ENV) & set(env))
        # A symlinked package.json is not followed; a missing one and a missing worktree are no pin.
        real = os.path.join(self.tmp.name, "elsewhere.json")
        with open(real, "w", encoding="utf-8") as f:
            f.write('{"packageManager": "pnpm@10.34.5"}')
        os.unlink(os.path.join(self.wt, "package.json"))
        for wt in (self.wt, os.path.join(self.home, "Github", "gone")):
            for env in self._pnpm_env_pair(wt):
                self.assertNotIn("npm_config_store_dir", env)
        os.symlink(real, os.path.join(self.wt, "package.json"))
        for env in self._pnpm_env_pair(self.wt):
            self.assertNotIn("npm_config_store_dir", env)

    def test_pnpm10_pin_reads_only_a_regular_root_package_json_of_a_writable_worktree(self):
        pin = b'{"packageManager": "pnpm@10.34.5"}'
        pkg = os.path.join(self.wt, "package.json")
        for name, raw in (("bom", b"\xef\xbb\xbf" + pin), ("bad_utf8_elsewhere", b'{"author": "\xff\xfe", ' + pin[1:])):
            with self.subTest(name=name):
                with open(pkg, "wb") as f:
                    f.write(raw)
                self.assertTrue(mc_isolate._pins_pnpm10_or_older(self.wt))
        for extra, ok in ((0, True), (1, False)):  # valid JSON, padded with spaces up to and over the read limit
            with self.subTest("size limit", extra=extra):
                with open(pkg, "wb") as f:
                    f.write(pin.ljust(mc_isolate.MAX_PACKAGE_JSON_BYTES + extra))
                self.assertEqual(mc_isolate._pins_pnpm10_or_older(self.wt), ok)
        os.unlink(pkg)
        with self.subTest("directory"):
            os.mkdir(pkg)
            self.assertFalse(mc_isolate._pins_pnpm10_or_older(self.wt))
            os.rmdir(pkg)
        with self.subTest("fifo"):  # must return at once, not wait for a writer
            os.mkfifo(pkg)
            self.assertFalse(mc_isolate._pins_pnpm10_or_older(self.wt))
            os.unlink(pkg)
        with self.subTest("nested package and worktree outside job_writable"):
            nested, foreign = os.path.join(self.wt, "apps", "web"), os.path.join(self.home, "Github", "foreign")
            for d in (nested, foreign):
                os.makedirs(d)
                self._write_package_json(d, pin.decode())
            for env in self._pnpm_env_pair(self.wt):
                self.assertFalse(set(mc_isolate.PNPM10_CACHE_ENV) & set(env))

    def test_bwrap_argv_sets_pnpm10_names_and_unsets_case_variants(self):
        info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")),
                "job_writable": [self.wt]}
        env = {"HOME": self.home, "PATH": "/usr/bin", "NPM_CONFIG_STORE_DIR": "/host/store"}
        want = {"npm_config_store_dir": os.path.join(self.home, ".cache/mc-isolate/pnpm/store"),
                "npm_config_package_import_method": "copy"}
        for version, pinned in (("10.34.5", True), ("12.30.1", False)):
            with self.subTest(version=version):
                self._write_package_json(self.wt, json.dumps({"packageManager": f"pnpm@{version}"}))
                argv = mc_isolate.build_bwrap_argv(info, ["true"], env=env)
                opts = argv[:argv.index("--")]
                got = {opts[i + 1]: opts[i + 2] for i, a in enumerate(opts) if a == "--setenv"}
                unset = {opts[i + 1] for i, a in enumerate(opts) if a == "--unsetenv"}
                self.assertEqual({k: v for k, v in got.items() if k.startswith("npm_config_")}, want if pinned else {})
                self.assertEqual("NPM_CONFIG_STORE_DIR" in unset, pinned)
                self.assertFalse(set(want) & unset)

    def test_fresh_pnpm_worktree_keeps_node_modules_read_only(self):
        lock_bytes = b"lockfileVersion: '9.0'\n"
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(lock_bytes)
        nm = os.path.join(self.wt, "node_modules")
        os.makedirs(os.path.join(nm, ".pnpm"), exist_ok=True)
        with open(os.path.join(nm, ".pnpm", "lock.yaml"), "wb") as f:
            f.write(lock_bytes)

        self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt))
        self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt]), [])
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt))

        info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")), "job_writable": [self.wt]}
        bwrap_argv = mc_isolate.build_bwrap_argv(info, ["true"])
        self.assertIn(nm, bwrap_argv)
        sd_argv = mc_push_broker.build_systemd_push_argv(
            info,
            ["git", "push"],
            cwd=self.wt,
            env_file=os.path.join(self.tmp.name, "env"),
            unit_name="test-unit",
            sock_dir=os.path.join(self.tmp.name, "sock"),
        )
        self.assertTrue(any(f"ReadOnlyPaths=-{nm}" in a for a in sd_argv))

    def test_pnpm10_sandbox_store_tree_stays_writable_only_without_hard_links(self):
        # An up-to-date `pnpm install` of pnpm 10 still writes node_modules/.modules.yaml, so a read-only mount would break
        # install hooks (EROFS). pnpm 11+ and every tree with a hard link stay read-only.
        lock = b"lockfileVersion: '9.0'\n"
        store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v10")
        nm = os.path.join(self.wt, "node_modules")
        nested = os.path.join(self.wt, "apps", "web", "node_modules")
        os.makedirs(os.path.join(nm, ".pnpm"))
        os.makedirs(nested)
        for path, data in ((("pnpm-lock.yaml",), lock), (("node_modules", ".pnpm", "lock.yaml"), lock),
                           (("node_modules", ".modules.yaml"), json.dumps({"storeDir": store}).encode()),
                           (("apps", "web", "node_modules", "pkg.js"), b"copy")):
            with open(os.path.join(self.wt, *path), "wb") as f:
                f.write(data)

        def ro():
            dirs = mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home)
            info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")),
                    "job_writable": [self.wt]}
            sd_argv = mc_push_broker.build_systemd_push_argv(
                info, ["git", "push"], cwd=self.wt, env_file=os.path.join(self.tmp.name, "env"), unit_name="test-unit",
                sock_dir=os.path.join(self.tmp.name, "sock"),
            )
            for d in (nm, nested):
                self.assertEqual(any(a == f"ReadOnlyPaths=-{d}" for a in sd_argv), d in dirs, d)
            return dirs

        for pin, expected in (("pnpm@10.34.5", []), ("pnpm@9.15.9", []), ("pnpm@11.29.1", [nested, nm]), ("pnpm@12.30.1", [nested, nm])):
            with self.subTest(pin=pin):
                self._write_package_json(self.wt, json.dumps({"packageManager": pin}))
                self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=os.path.dirname(store)))
                self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home), [])
                self.assertEqual(sorted(ro()), sorted(expected))
        self._write_package_json(self.wt, '{"packageManager": "pnpm@10.34.5"}')
        os.link(os.path.join(nested, "pkg.js"), os.path.join(self.tmp.name, "store-file"))
        self.assertEqual(ro(), [nested])
        # An unknown store (no .modules.yaml) stays read-only as before.
        os.unlink(os.path.join(self.tmp.name, "store-file"))
        os.unlink(os.path.join(nm, ".modules.yaml"))
        self.assertEqual(sorted(ro()), sorted([nested, nm]))

    def test_stale_pnpm_worktree_unlinks_hardlinks_and_leaves_node_modules_writable(self):
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\nnew: true\n")
        nm = os.path.join(self.wt, "node_modules")
        ws_nm = os.path.join(self.wt, "apps", "web", "node_modules")
        venv = os.path.join(self.wt, ".venv")
        os.makedirs(os.path.join(nm, ".pnpm"), exist_ok=True)
        os.makedirs(ws_nm, exist_ok=True)
        os.makedirs(venv, exist_ok=True)
        with open(os.path.join(nm, ".pnpm", "lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\nold: true\n")

        # Simulate a hard-linked file from a host pnpm store.
        host_store_file = os.path.join(self.tmp.name, "host-store-pkg.js")
        with open(host_store_file, "wb") as f:
            f.write(b"host-store-content")
        os.link(host_store_file, os.path.join(nm, "pkg.js"))
        os.link(host_store_file, os.path.join(ws_nm, "pkg.js"))
        self.assertEqual(os.stat(host_store_file).st_nlink, 3)

        self.assertTrue(mc_isolate.is_pnpm_worktree_stale(self.wt))
        unlinked = mc_isolate.unlink_stale_pnpm_node_modules([self.wt])
        self.assertEqual(sorted(unlinked), sorted([nm, ws_nm]))
        self.assertEqual(os.stat(host_store_file).st_nlink, 1)
        with open(host_store_file, "rb") as f:
            self.assertEqual(f.read(), b"host-store-content")
        self.assertTrue(os.path.isdir(nm))
        self.assertTrue(os.path.isdir(ws_nm))
        self.assertEqual(os.listdir(nm), [])
        self.assertEqual(os.listdir(ws_nm), [])

        ro_deps = mc_isolate.worktree_ro_dep_dirs(self.wt)
        self.assertNotIn(nm, ro_deps)
        self.assertNotIn(ws_nm, ro_deps)
        self.assertIn(venv, ro_deps)

        info = {**mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state")), "job_writable": [self.wt]}
        bwrap_argv = mc_isolate.build_bwrap_argv(info, ["true"])
        self.assertNotIn(nm, bwrap_argv)
        self.assertNotIn(ws_nm, bwrap_argv)
        self.assertIn(venv, bwrap_argv)

        sd_argv = mc_push_broker.build_systemd_push_argv(
            info,
            ["git", "push"],
            cwd=self.wt,
            env_file=os.path.join(self.tmp.name, "env"),
            unit_name="test-unit",
            sock_dir=os.path.join(self.tmp.name, "sock"),
        )
        self.assertFalse(any(nm in a for a in sd_argv if a.startswith("ReadOnlyPaths=")))
        self.assertFalse(any(ws_nm in a for a in sd_argv if a.startswith("ReadOnlyPaths=")))
        self.assertTrue(any(f"ReadOnlyPaths=-{venv}" in a for a in sd_argv))


    def test_stale_worktree_fails_closed_if_hardlinks_remain(self):
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\nnew: true\n")
        nm = os.path.join(self.wt, "node_modules")
        os.makedirs(nm, exist_ok=True)
        host_store_file = os.path.join(self.tmp.name, "host-store-file.js")
        with open(host_store_file, "wb") as f:
            f.write(b"store")
        os.link(host_store_file, os.path.join(nm, "pkg.js"))

        # Absent node_modules/.pnpm/lock.yaml -> stale, but hard links still present -> fail closed (RO).
        self.assertTrue(mc_isolate.is_pnpm_worktree_stale(self.wt))
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt))

    def test_symlinked_node_modules_and_non_pnpm_stay_safe_and_ro(self):
        outside = os.path.join(self.tmp.name, "outside_nm")
        os.makedirs(outside, exist_ok=True)
        sentinel = os.path.join(outside, "keep.txt")
        with open(sentinel, "w") as f:
            f.write("do-not-delete")

        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\n")
        os.symlink(outside, os.path.join(self.wt, "node_modules"))

        # Symlinked node_modules must NOT be treated as stale and must NOT be unlinked.
        self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt))
        self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt]), [])
        self.assertTrue(os.path.isfile(sentinel))

        # Non-pnpm worktree (no pnpm-lock.yaml) keeps node_modules RO.
        wt2 = os.path.join(self.home, "Github", "repo-wt-nonpnpm")
        nm2 = os.path.join(wt2, "node_modules")
        os.makedirs(nm2, exist_ok=True)
        with open(os.path.join(wt2, ".git"), "w") as f:
            f.write("gitdir: /tmp/fake2\n")
        self.assertFalse(mc_isolate.is_pnpm_worktree_stale(wt2))
        self.assertIn(nm2, mc_isolate.worktree_ro_dep_dirs(wt2))


    def test_unreadable_subdir_in_node_modules_fails_closed(self):
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\n")
        nm = os.path.join(self.wt, "node_modules")
        sub = os.path.join(nm, "locked")
        os.makedirs(sub, exist_ok=True)
        host_store_file = os.path.join(self.tmp.name, "host-store-locked.js")
        with open(host_store_file, "wb") as f:
            f.write(b"store")
        os.link(host_store_file, os.path.join(sub, "pkg.js"))
        os.chmod(sub, 0o000)
        try:
            self.assertFalse(mc_isolate._is_dir_without_outside_hardlinks(nm))
            self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt))
        finally:
            os.chmod(sub, 0o700)

    def test_fifo_pnpm_lock_does_not_block(self):
        fifo = os.path.join(self.wt, "pnpm-lock.yaml")
        os.mkfifo(fifo)
        self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt))

    def test_unlink_skips_symlinked_workspace_node_modules(self):
        outside = os.path.join(self.tmp.name, "outside_ws_nm")
        os.makedirs(outside, exist_ok=True)
        sentinel = os.path.join(outside, "keep.txt")
        with open(sentinel, "w") as f:
            f.write("do-not-delete")
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\nnew: true\n")
        nm = os.path.join(self.wt, "node_modules")
        os.makedirs(os.path.join(nm, ".pnpm"), exist_ok=True)
        with open(os.path.join(nm, ".pnpm", "lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\nold: true\n")
        ws_dir = os.path.join(self.wt, "apps", "web")
        os.makedirs(ws_dir, exist_ok=True)
        os.symlink(outside, os.path.join(ws_dir, "node_modules"))

        unlinked = mc_isolate.unlink_stale_pnpm_node_modules([self.wt])
        self.assertEqual(unlinked, [nm])
        self.assertTrue(os.path.isfile(sentinel))


    def test_store_dir_mismatch_in_modules_yaml_treated_as_stale(self):
        lock_bytes = b"lockfileVersion: '9.0'\n"
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(lock_bytes)
        nm = os.path.join(self.wt, "node_modules")
        os.makedirs(os.path.join(nm, ".pnpm"), exist_ok=True)
        with open(os.path.join(nm, ".pnpm", "lock.yaml"), "wb") as f:
            f.write(lock_bytes)
        with open(os.path.join(nm, ".modules.yaml"), "w") as f:
            f.write(f"storeDir: {os.path.join(self.home, '.local/share/pnpm/store/v11')}\n")

        expected_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store")
        self.assertTrue(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=expected_store))
        unlinked = mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home)
        self.assertEqual(unlinked, [nm])
        self.assertNotIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home))

    def _seed_matching_pnpm_locks(self, wt: str) -> str:
        lock_bytes = b"lockfileVersion: '9.0'\n"
        with open(os.path.join(wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(lock_bytes)
        nm = os.path.join(wt, "node_modules")
        os.makedirs(os.path.join(nm, ".pnpm"), exist_ok=True)
        with open(os.path.join(nm, ".pnpm", "lock.yaml"), "wb") as f:
            f.write(lock_bytes)
        return nm

    def test_pnpm11_json_modules_yaml_mismatch_unlinks_and_updates_bwrap_and_broker(self):
        nm = self._seed_matching_pnpm_locks(self.wt)
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v11")
        with open(os.path.join(nm, ".modules.yaml"), "w", encoding="utf-8") as f:
            json.dump({"layoutVersion": 5, "packageManager": "pnpm@11.16.0", "storeDir": host_store + "/"}, f, indent=2)

        host_store_file = os.path.join(self.tmp.name, "host-json-pkg.js")
        with open(host_store_file, "wb") as f:
            f.write(b"host-store-pkg")
        os.link(host_store_file, os.path.join(nm, "pkg.js"))

        expected_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store")
        self.assertEqual(mc_isolate._pnpm_modules_store_dir(os.path.realpath(self.wt)), os.path.normpath(host_store))
        self.assertTrue(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=expected_store))
        # Fail-closed: while hard links remain, node_modules stays in worktree_ro_dep_dirs.
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home))

        unlinked = mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home)
        self.assertEqual(unlinked, [nm])
        self.assertEqual(os.stat(host_store_file).st_nlink, 1)
        self.assertNotIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home))

        info = {
            **mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state-json-mismatch")),
            "job_writable": [self.wt],
        }
        bwrap_argv = mc_isolate.build_bwrap_argv(info, ["true"])
        self.assertNotIn(nm, bwrap_argv)
        sd_argv = mc_push_broker.build_systemd_push_argv(
            info,
            ["git", "push"],
            cwd=self.wt,
            env_file=os.path.join(self.tmp.name, "env"),
            unit_name="test-unit",
            sock_dir=os.path.join(self.tmp.name, "sock"),
        )
        self.assertFalse(any(nm in a for a in sd_argv if a.startswith("ReadOnlyPaths=")))

    def test_pnpm11_json_modules_yaml_matching_sandbox_store_and_symlinked_cache_is_fresh(self):
        real_cache = os.path.join(self.tmp.name, "external-cache")
        os.makedirs(os.path.join(real_cache, "mc-isolate/pnpm/store/v11"), exist_ok=True)
        os.makedirs(os.path.join(self.home, ".cache"), exist_ok=True)
        iso_cache_link = os.path.join(self.home, ".cache", "mc-isolate")
        if os.path.isdir(iso_cache_link) and not os.path.islink(iso_cache_link):
            shutil.rmtree(iso_cache_link)
        os.symlink(os.path.join(real_cache, "mc-isolate"), iso_cache_link)

        nm = self._seed_matching_pnpm_locks(self.wt)
        expected_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store")
        for store_val in (
            expected_store,
            os.path.join(expected_store, "v11"),
            os.path.join(expected_store, "v11") + "/",
            os.path.join(real_cache, "mc-isolate/pnpm/store/v11"),
        ):
            with self.subTest(store_val=store_val):
                with open(os.path.join(nm, ".modules.yaml"), "w", encoding="utf-8") as f:
                    json.dump({"layoutVersion": 5, "storeDir": store_val}, f)
                self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=expected_store))
                self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home), [])
                self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home))

        info = {
            **mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state-json-match")),
            "job_writable": [self.wt],
        }
        # A job's own install (sandbox store, no hard links) is writable for the job, read-only for push hooks.
        bwrap_argv = mc_isolate.build_bwrap_argv(info, ["true"])
        self.assertNotIn(nm, bwrap_argv)
        sd_argv = mc_push_broker.build_systemd_push_argv(
            info,
            ["git", "push"],
            cwd=self.wt,
            env_file=os.path.join(self.tmp.name, "env"),
            unit_name="test-unit",
            sock_dir=os.path.join(self.tmp.name, "sock"),
        )
        self.assertTrue(any(f"ReadOnlyPaths=-{nm}" in a for a in sd_argv))

    def _set_store_dir(self, nm: str, store: str) -> None:
        with open(os.path.join(nm, ".modules.yaml"), "w", encoding="utf-8") as f:
            json.dump({"layoutVersion": 5, "storeDir": store}, f)

    def test_resumed_job_install_with_hard_link_stays_read_only(self):
        nm = self._seed_matching_pnpm_locks(self.wt)
        self._set_store_dir(nm, os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v11"))
        ws_nm = os.path.join(self.wt, "apps", "web", "node_modules")
        os.makedirs(ws_nm)
        host_file = os.path.join(self.tmp.name, "host-pkg.js")
        with open(host_file, "wb") as f:
            f.write(b"host")
        os.link(host_file, os.path.join(ws_nm, "pkg.js"))
        ro = mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True)
        self.assertNotIn(nm, ro)
        self.assertIn(ws_nm, ro)
        os.link(host_file, os.path.join(nm, "pkg.js"))
        ro = mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True)
        self.assertIn(nm, ro)
        self.assertIn(ws_nm, ro)
        info = {
            **mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state-linked")),
            "job_writable": [self.wt],
        }
        bwrap_argv = mc_isolate.build_bwrap_argv(info, ["true"])
        self.assertIn(nm, bwrap_argv)
        self.assertIn(ws_nm, bwrap_argv)

    def test_hard_links_inside_node_modules_only_are_not_host_links(self):
        nm = self._seed_matching_pnpm_locks(self.wt)
        self._set_store_dir(nm, os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v11"))
        bin_a = os.path.join(nm, "esbuild-linux")
        with open(bin_a, "wb") as f:
            f.write(b"bin")
        os.link(bin_a, os.path.join(nm, "esbuild"))
        self.assertTrue(mc_isolate._is_dir_without_outside_hardlinks(nm))
        self.assertNotIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True))
        # A stale lockfile on push keeps the job's own tree.
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "ab") as f:
            f.write(b"new: true\n")
        self.assertEqual(
            mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home, only_if_hardlinked=True), [])
        # A third name outside the tree is a host link again.
        os.link(bin_a, os.path.join(self.tmp.name, "host-esbuild"))
        self.assertFalse(mc_isolate._is_dir_without_outside_hardlinks(nm))
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True))

    def test_resumed_job_install_keeps_venv_and_cross_linked_trees_read_only(self):
        nm = self._seed_matching_pnpm_locks(self.wt)
        self._set_store_dir(nm, os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v11"))
        venv = os.path.join(self.wt, ".venv")
        os.makedirs(venv)
        ro = mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True)
        self.assertIn(venv, ro)
        self.assertNotIn(nm, ro)
        # One file with a name in each of two node_modules dirs: outside for both.
        ws_nm = os.path.join(self.wt, "apps", "web", "node_modules")
        os.makedirs(ws_nm)
        with open(os.path.join(nm, "shared.js"), "wb") as f:
            f.write(b"x")
        os.link(os.path.join(nm, "shared.js"), os.path.join(ws_nm, "shared.js"))
        ro = mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True)
        self.assertIn(nm, ro)
        self.assertIn(ws_nm, ro)

    def test_pnpm_lock_main_document_forms(self):
        main = b"lockfileVersion: '9.0'\n"
        two = b"---\nenv: 1\n\n---\n" + main
        for data, want in (
            (main, main),
            (two, main),
            (b"---\n" + main, b"---\n" + main),  # single document that starts with the marker
            (two.replace(b"\n", b"\r\n"), two.replace(b"\n", b"\r\n")),
            (two + b"---\nextra: 1\n", main + b"---\nextra: 1\n"),  # third document: never equal to the installed lock
            (b"", b""),
        ):
            with self.subTest(data=data):
                self.assertEqual(mc_isolate._pnpm_lock_main_document(data), want)

    def test_resumed_install_without_sandbox_store_proof_stays_read_only(self):
        nm = self._seed_matching_pnpm_locks(self.wt)
        # No .modules.yaml: origin unknown.
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True))
        self._set_store_dir(nm, os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v11"))
        # No home: no expected store to prove it against.
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, writable_job_installs=True))
        # No pnpm-lock.yaml: not a pnpm worktree.
        os.unlink(os.path.join(self.wt, "pnpm-lock.yaml"))
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True))

    def test_pnpm12_two_document_lockfile_is_fresh_and_tree_is_kept(self):
        nm = self._seed_matching_pnpm_locks(self.wt)
        self._set_store_dir(nm, os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v11"))
        with open(os.path.join(nm, "pkg.js"), "w") as f:
            f.write("x")
        lock = os.path.join(self.wt, "pnpm-lock.yaml")
        with open(lock, "rb") as f:
            project = f.read()
        env_doc = b"---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    packageManagerDependencies: {}\n"
        with open(lock, "wb") as f:
            f.write(env_doc + b"\n---\n" + project)
        store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store")
        self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=store))
        self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home), [])
        self.assertTrue(os.path.isfile(os.path.join(nm, "pkg.js")))
        self.assertNotIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True))
        info = {
            **mc_isolate.prepare_profile("autogrind", home=self.home, state_dir=os.path.join(self.tmp.name, "state-two-doc")),
            "job_writable": [self.wt],
        }
        sd_argv = mc_push_broker.build_systemd_push_argv(
            info,
            ["git", "push"],
            cwd=self.wt,
            env_file=os.path.join(self.tmp.name, "env"),
            unit_name="test-unit",
            sock_dir=os.path.join(self.tmp.name, "sock"),
        )
        self.assertTrue(any(f"ReadOnlyPaths=-{nm}" in a for a in sd_argv))
        # Kept, but read-only for the job: one outside hard link, or no .modules.yaml.
        os.link(os.path.join(nm, "pkg.js"), os.path.join(self.tmp.name, "host-pkg.js"))
        self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home), [])
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True))
        os.unlink(os.path.join(self.tmp.name, "host-pkg.js"))
        os.unlink(os.path.join(nm, ".modules.yaml"))
        self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home), [])
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home, writable_job_installs=True))
        self._set_store_dir(nm, os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v11"))
        # A changed project document, or a file with only the first document, is still stale.
        for data in (env_doc + b"\n---\n" + project + b"new: true\n", env_doc):
            with self.subTest(data=data[-20:]):
                with open(lock, "wb") as f:
                    f.write(data)
                self.assertTrue(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=store))

    def test_pnpm11_json_modules_yaml_prefix_collision_traversal_relative_and_symlink_escape_stale(self):
        nm = self._seed_matching_pnpm_locks(self.wt)
        expected_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store")
        outside_store = os.path.join(self.tmp.name, "outside-store")
        os.makedirs(outside_store, exist_ok=True)
        os.makedirs(expected_store, exist_ok=True)
        escape_link = os.path.join(expected_store, "escape")
        os.symlink(outside_store, escape_link)

        for store_val in (
            expected_store + "-evil",
            os.path.join(expected_store, "v11", "..", ".."),
            "../.pnpm-store",
            escape_link,
        ):
            with self.subTest(store_val=store_val):
                with open(os.path.join(nm, ".modules.yaml"), "w", encoding="utf-8") as f:
                    json.dump({"storeDir": store_val}, f)
                self.assertTrue(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=expected_store))

    def test_pnpm_modules_yaml_bom_yaml_quotes_and_edge_cases(self):
        nm = self._seed_matching_pnpm_locks(self.wt)
        w_real = os.path.realpath(self.wt)
        mod_yaml = os.path.join(nm, ".modules.yaml")
        expected_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store")
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v11")

        # UTF-8 BOM JSON parses cleanly.
        with open(mod_yaml, "wb") as f:
            f.write(b"\xef\xbb\xbf" + json.dumps({"storeDir": f"  {host_store}/  "}).encode("utf-8"))
        self.assertEqual(mc_isolate._pnpm_modules_store_dir(w_real), os.path.normpath(host_store))
        self.assertTrue(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=expected_store))

        # Legacy YAML with whitespace-padded matching single/double quotes parses cleanly.
        for yaml_line in (
            f'storeDir: "  {host_store}/  "\n',
            f"storeDir: ' {host_store} '\n",
        ):
            with self.subTest(yaml_line=yaml_line):
                with open(mod_yaml, "w", encoding="utf-8") as f:
                    f.write("layoutVersion: 5\n" + yaml_line)
                self.assertEqual(mc_isolate._pnpm_modules_store_dir(w_real), os.path.normpath(host_store))

        # Edge cases that return None and fail closed (node_modules kept un-deleted and RO).
        edge_payloads: list[tuple[str, bytes]] = [
            ("missing_key", json.dumps({"layoutVersion": 5}).encode()),
            ("null_value", json.dumps({"storeDir": None}).encode()),
            ("int_value", json.dumps({"storeDir": 123}).encode()),
            ("list_value", json.dumps({"storeDir": [host_store]}).encode()),
            ("empty_str", json.dumps({"storeDir": ""}).encode()),
            ("whitespace_str", json.dumps({"storeDir": "   "}).encode()),
            ("nul_byte", json.dumps({"storeDir": f"{host_store}\x00bad"}).encode()),
            ("newline_in_val", json.dumps({"storeDir": f"{host_store}\nbad"}).encode()),
            ("lone_surrogate", b'{"storeDir": "/tmp/\\ud800"}'),
            ("json_list", b"[]"),
            ("json_int", b"123"),
            ("json_string_no_yaml_fallthrough", json.dumps(f"storeDir: {host_store}").encode()),
            ("json_dict_nested_no_yaml_fallthrough", json.dumps({"note": f"x\nstoreDir: {host_store}"}).encode()),
            ("deeply_nested_json", (b"[" * 2000) + (b"]" * 2000)),
            ("truncated_json", f'{{"storeDir": "{host_store}"'.encode()),
            ("yaml_empty_quotes", b'storeDir: "   "\n'),
        ]
        for label, payload in edge_payloads:
            with self.subTest(edge=label):
                with open(mod_yaml, "wb") as f:
                    f.write(payload)
                self.assertIsNone(mc_isolate._pnpm_modules_store_dir(w_real))
                self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=expected_store))
                self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home), [])
                self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home))

        # Symlinked .modules.yaml returns None and fails closed.
        outside_mod = os.path.join(self.tmp.name, "outside-modules.yaml")
        with open(outside_mod, "w", encoding="utf-8") as f:
            json.dump({"storeDir": host_store}, f)
        os.unlink(mod_yaml)
        os.symlink(outside_mod, mod_yaml)
        self.assertIsNone(mc_isolate._pnpm_modules_store_dir(w_real))
        self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=expected_store))
        self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home), [])
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home))

        # FIFO .modules.yaml does not block and returns None.
        os.unlink(mod_yaml)
        os.mkfifo(mod_yaml)
        self.assertIsNone(mc_isolate._pnpm_modules_store_dir(w_real))
        self.assertFalse(mc_isolate.is_pnpm_worktree_stale(self.wt, expected_store_dir=expected_store))
        self.assertEqual(mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home), [])
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home))



class PerPushBrokerUnlinkTests(unittest.TestCase):
    """Card fm-push-broker-unlink-new-wt: per-push TOCTOU-safe unlinking of stale pnpm node_modules."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-push-unlink-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.realpath(os.path.join(self.tmp, "home"))
        os.makedirs(os.path.join(self.home, "Github"), exist_ok=True)
        self.state = os.path.join(self.tmp, "state")
        self.real_git = mc_push_broker.resolve_real_git()

        self.remote = os.path.join(self.tmp, "remote.git")
        subprocess.run([self.real_git, "init", "--bare", self.remote], check=True, capture_output=True)

        self.repo = os.path.realpath(os.path.join(self.home, "Github", "demo"))
        os.makedirs(self.repo, exist_ok=True)
        subprocess.run([self.real_git, "-C", self.repo, "init", "-b", "main"], check=True, capture_output=True)
        subprocess.run([self.real_git, "-C", self.repo, "config", "user.email", "test@example.com"], check=True, capture_output=True)
        subprocess.run([self.real_git, "-C", self.repo, "config", "user.name", "Test"], check=True, capture_output=True)
        subprocess.run([self.real_git, "-C", self.repo, "remote", "add", "origin", self.remote], check=True, capture_output=True)
        with open(os.path.join(self.repo, "README.md"), "w", encoding="utf-8") as f:
            f.write("hello\n")
        subprocess.run([self.real_git, "-C", self.repo, "add", "README.md"], check=True, capture_output=True)
        subprocess.run([self.real_git, "-C", self.repo, "commit", "-m", "init"], check=True, capture_output=True)

        self.wt = os.path.realpath(os.path.join(self.home, "Github", "demo-wt-feat"))
        subprocess.run([self.real_git, "-C", self.repo, "worktree", "add", "-b", "ws/feat", self.wt, "main"], check=True, capture_output=True)
        self.wt_other = os.path.realpath(os.path.join(self.home, "Github", "demo-wt-other"))
        subprocess.run([self.real_git, "-C", self.repo, "worktree", "add", "-b", "ws/other", self.wt_other, "main"], check=True, capture_output=True)

        self.common_dir = os.path.realpath(os.path.join(self.repo, ".git"))
        base_info = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home)
        self.info = {
            **base_info,
            "repo_common_dirs": [self.common_dir],
            "job_writable": [self.common_dir, self.wt],
        }

    def _seed_stale_worktree(
        self,
        wt: str,
        *,
        hardlink: bool = True,
        store_dir: str | None = None,
        lock_mismatch: bool = True,
    ) -> tuple[str, str, str, str]:
        with open(os.path.join(wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\nnew: true\n" if lock_mismatch else b"lockfileVersion: '9.0'\n")
        nm = os.path.join(wt, "node_modules")
        acad_nm = os.path.join(wt, "packages", "academy", "node_modules")
        venv = os.path.join(wt, ".venv")
        os.makedirs(os.path.join(nm, ".pnpm"), exist_ok=True)
        os.makedirs(os.path.join(acad_nm, ".bin"), exist_ok=True)
        os.makedirs(venv, exist_ok=True)
        with open(os.path.join(nm, ".pnpm", "lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\nold: true\n" if lock_mismatch else b"lockfileVersion: '9.0'\n")
        if store_dir is not None:
            with open(os.path.join(nm, ".modules.yaml"), "w", encoding="utf-8") as f:
                json.dump({"layoutVersion": 5, "storeDir": store_dir}, f)
        host_store_file = os.path.join(self.tmp, f"host-store-{os.path.basename(wt)}.js")
        with open(host_store_file, "wb") as f:
            f.write(b"host-store-content")
        if hardlink:
            os.link(host_store_file, os.path.join(nm, "pkg.js"))
            os.link(host_store_file, os.path.join(acad_nm, ".bin", "tool"))
        else:
            with open(os.path.join(nm, "pkg.js"), "wb") as f:
                f.write(b"sandbox-copy-content")
            with open(os.path.join(acad_nm, ".bin", "tool"), "wb") as f:
                f.write(b"sandbox-bin")
        return nm, acad_nm, venv, host_store_file

    def _run_brokered_push(self, cwd: str, branch: str = "ws/feat") -> tuple[subprocess.CompletedProcess[str], list[list[str]]]:
        captured: list[list[str]] = []

        def fake_stream(argv, conn, **_kw):
            captured.append(list(argv))
            return 0

        broker = mc_push_broker.PushBrokerServer(
            self.info,
            allowed_common_dirs=frozenset({self.common_dir}),
            state_dir=self.state,
            base_env={"PATH": os.environ.get("PATH") or "/usr/bin:/bin", "HOME": self.home},
            runner=None,
        )
        broker.start()
        self.addCleanup(broker.stop)
        shim_env = _clean_host_env(
            PATH=mc_isolate._prepend_path(self.info["bin_dir"], os.environ.get("PATH") or "/usr/bin:/bin"),
            MC_PUSH_BROKER_SOCK=broker.sock_path,
            MC_PUSH_BROKER_TOKEN=broker.token,
        )
        with (
            mock.patch.object(mc_push_broker, "check_systemd_push_available", return_value=(True, "")),
            mock.patch.object(mc_push_broker, "_stream_subprocess", side_effect=fake_stream),
        ):
            proc = subprocess.run(
                ["git", "-C", cwd, "push", "-u", "origin", branch],
                capture_output=True,
                text=True,
                env=shim_env,
            )
        return proc, captured

    def test_per_push_unlinks_stale_hardlinked_worktree_and_omits_ro_binds(self):
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v11")
        nm, acad_nm, venv, host_store_file = self._seed_stale_worktree(
            self.wt, hardlink=True, store_dir=host_store, lock_mismatch=False
        )
        self.assertEqual(os.stat(host_store_file).st_nlink, 3)

        proc, captured = self._run_brokered_push(self.wt)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(captured), 1)
        sd_argv = captured[0]

        # Hard-linked files and stale metadata removed; host store untouched; at most empty cache dirs remain.
        self.assertEqual(os.stat(host_store_file).st_nlink, 1)
        with open(host_store_file, "rb") as f:
            self.assertEqual(f.read(), b"host-store-content")
        self.assertFalse(os.path.exists(os.path.join(nm, "pkg.js")))
        self.assertFalse(os.path.exists(os.path.join(nm, ".pnpm")))
        self.assertFalse(os.path.exists(os.path.join(nm, ".modules.yaml")))
        self.assertFalse(os.path.exists(os.path.join(acad_nm, ".bin")))
        self.assertTrue(set(os.listdir(nm)).issubset(set(mc_isolate.NODE_MODULES_CACHE_DIRS)))
        self.assertTrue(set(os.listdir(acad_nm)).issubset(set(mc_isolate.NODE_MODULES_CACHE_DIRS)))
        self.assertTrue(mc_isolate._is_dir_without_outside_hardlinks(nm, root=self.wt))
        self.assertTrue(mc_isolate._is_dir_without_outside_hardlinks(acad_nm, root=self.wt))

        ro_args = [a for a in sd_argv if a.startswith("ReadOnlyPaths=")]
        self.assertFalse(any(nm in a for a in ro_args), ro_args)
        self.assertFalse(any(acad_nm in a for a in ro_args), ro_args)
        self.assertTrue(any(f"ReadOnlyPaths=-{venv}" in a for a in ro_args), ro_args)

    def test_per_push_from_subdirectory_unlinks_worktree_root(self):
        nm, acad_nm, venv, host_store_file = self._seed_stale_worktree(
            self.wt, hardlink=True, store_dir=None, lock_mismatch=True
        )
        subdir = os.path.join(self.wt, "packages", "academy")
        proc, captured = self._run_brokered_push(subdir)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(captured), 1)
        self.assertEqual(os.stat(host_store_file).st_nlink, 1)
        self.assertFalse(os.path.exists(os.path.join(nm, "pkg.js")))
        self.assertFalse(os.path.exists(os.path.join(acad_nm, ".bin")))
        ro_args = [a for a in captured[0] if a.startswith("ReadOnlyPaths=")]
        self.assertFalse(any(nm in a for a in ro_args), ro_args)
        self.assertFalse(any(acad_nm in a for a in ro_args), ro_args)
        self.assertTrue(any(f"ReadOnlyPaths=-{venv}" in a for a in ro_args), ro_args)

    def test_per_push_preserves_hardlink_free_sandbox_store_node_modules(self):
        sandbox_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v11")
        nm, acad_nm, venv, _ = self._seed_stale_worktree(
            self.wt, hardlink=False, store_dir=sandbox_store, lock_mismatch=True
        )
        proc, captured = self._run_brokered_push(self.wt)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(captured), 1)
        # Sandbox-copied node_modules preserved (not wiped), yet still left writable (not RO).
        self.assertTrue(os.path.isfile(os.path.join(nm, "pkg.js")))
        self.assertTrue(os.path.isfile(os.path.join(acad_nm, ".bin", "tool")))
        ro_args = [a for a in captured[0] if a.startswith("ReadOnlyPaths=")]
        self.assertFalse(any(nm in a for a in ro_args), ro_args)
        self.assertFalse(any(acad_nm in a for a in ro_args), ro_args)
        self.assertTrue(any(f"ReadOnlyPaths=-{venv}" in a for a in ro_args), ro_args)

    def test_per_push_keeps_hardlink_free_node_modules_from_another_store_with_equal_lockfile(self):
        # Card fm-isolate-pnpm10-push-wipe: a store mismatch alone (pnpm 10 default store, reflinked host deps) keeps the
        # tree. It has no inode in common with the host store and its packages match the lockfile.
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v10")
        nm, acad_nm, venv, _ = self._seed_stale_worktree(
            self.wt, hardlink=False, store_dir=host_store, lock_mismatch=False
        )
        for _ in range(2):
            proc, captured = self._run_brokered_push(self.wt)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(len(captured), 1)
            for kept in ((nm, "pkg.js"), (nm, ".modules.yaml"), (nm, ".pnpm", "lock.yaml"), (acad_nm, ".bin", "tool")):
                self.assertTrue(os.path.isfile(os.path.join(*kept)), kept)
            ro_args = [a for a in captured[0] if a.startswith("ReadOnlyPaths=")]
            self.assertFalse(any(nm in a for a in ro_args), ro_args)
            self.assertFalse(any(acad_nm in a for a in ro_args), ro_args)
            self.assertTrue(any(f"ReadOnlyPaths=-{venv}" in a for a in ro_args), ro_args)

    def test_per_push_unlinks_hardlink_free_node_modules_when_store_and_lockfile_both_differ(self):
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v11")
        nm, acad_nm, _venv, _ = self._seed_stale_worktree(
            self.wt, hardlink=False, store_dir=host_store, lock_mismatch=True
        )
        proc, captured = self._run_brokered_push(self.wt)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(captured), 1)
        self.assertFalse(os.path.exists(os.path.join(nm, ".modules.yaml")))
        self.assertFalse(os.path.exists(os.path.join(nm, "pkg.js")))
        self.assertFalse(os.path.exists(os.path.join(acad_nm, ".bin")))
        ro_args = [a for a in captured[0] if a.startswith("ReadOnlyPaths=")]
        self.assertFalse(any(nm in a for a in ro_args), ro_args)
        self.assertFalse(any(acad_nm in a for a in ro_args), ro_args)

    def _seed_esbuild_links(self, nm: str) -> tuple[str, str]:
        """The esbuild install script links its platform binary over the JS stub: two names, both inside node_modules."""
        platform = os.path.join(nm, ".pnpm", "@esbuild+linux-x64@0.25.0", "bin")
        launcher = os.path.join(nm, ".pnpm", "esbuild@0.25.0", "bin")
        os.makedirs(platform)
        os.makedirs(launcher)
        a, b = os.path.join(platform, "esbuild"), os.path.join(launcher, "esbuild")
        with open(a, "wb") as f:
            f.write(b"esbuild-binary")
        os.link(a, b)
        return a, b

    def test_per_push_keeps_tree_with_in_tree_links_and_wipes_it_after_one_outside_link(self):
        # Card fm-isolate-internal-hardlinks. pnpm 12: sandbox store, lockfile bytes differ (second YAML document).
        sandbox_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v12")
        nm, acad_nm, _venv, _ = self._seed_stale_worktree(
            self.wt, hardlink=False, store_dir=sandbox_store, lock_mismatch=True
        )
        a, b = self._seed_esbuild_links(nm)
        for _ in range(2):
            proc, captured = self._run_brokered_push(self.wt)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue(os.path.samefile(a, b))
            self.assertTrue(os.path.isfile(os.path.join(acad_nm, ".bin", "tool")))
            self.assertFalse(any(nm in x for x in captured[0] if x.startswith("ReadOnlyPaths=")))

        # The same inode gets a third name in the host store: protected again, and the store file is unchanged.
        outside = os.path.join(self.tmp, "store-esbuild")
        os.link(a, outside)
        self.assertIn(nm, mc_isolate.worktree_ro_dep_dirs(self.wt, home=self.home))
        proc, captured = self._run_brokered_push(self.wt)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(os.path.exists(a))
        self.assertFalse(os.path.exists(b))
        self.assertEqual(os.stat(outside).st_nlink, 1)
        with open(outside, "rb") as f:
            self.assertEqual(f.read(), b"esbuild-binary")

    def test_pnpm10_tree_with_in_tree_links_is_writable_in_push_hooks(self):
        sandbox_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v10")
        nm, _acad, _venv, _ = self._seed_stale_worktree(
            self.wt, hardlink=False, store_dir=sandbox_store, lock_mismatch=False
        )
        with open(os.path.join(self.wt, "package.json"), "w", encoding="utf-8") as f:
            f.write('{"packageManager": "pnpm@10.34.5"}')
        a, _b = self._seed_esbuild_links(nm)
        proc, captured = self._run_brokered_push(self.wt)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(os.path.isfile(a))
        self.assertNotIn(f"ReadOnlyPaths=-{nm}", captured[0])
        # An outside link on a fresh (equal lockfile, same store) tree: kept, but read-only.
        os.link(a, os.path.join(self.tmp, "store-esbuild"))
        proc, captured = self._run_brokered_push(self.wt)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(os.path.isfile(a))
        self.assertIn(f"ReadOnlyPaths=-{nm}", captured[0])

    def test_outside_hardlink_check_counts_every_name_and_fails_closed(self):
        check = lambda d: mc_isolate._is_dir_without_outside_hardlinks(d, root=self.wt)
        nm = os.path.join(self.wt, "node_modules")
        a, b = self._seed_esbuild_links(nm)
        self.assertTrue(check(nm))
        self.assertTrue(mc_isolate._is_dir_without_outside_hardlinks(nm))
        third = os.path.join(nm, "third")
        os.link(a, third)
        self.assertTrue(check(nm))

        # A link to another node_modules or into the source tree of the same worktree is outside too.
        other_nm = os.path.join(self.wt, "packages", "academy", "node_modules")
        os.makedirs(other_nm)
        for outside in (os.path.join(other_nm, "x"), os.path.join(self.wt, "x"), os.path.join(self.tmp, "x")):
            with self.subTest(outside=outside):
                os.link(a, outside)
                self.assertFalse(check(nm))
                os.unlink(outside)
                self.assertTrue(check(nm))

        # Symlinks to a linked file or to its dir do not count as names: with one outside link the count stays short.
        os.unlink(third)
        os.link(a, os.path.join(self.tmp, "x"))
        os.symlink(a, third)
        os.symlink(os.path.dirname(a), os.path.join(nm, "dir-link"))
        self.assertFalse(check(nm))
        os.unlink(os.path.join(self.tmp, "x"))
        self.assertTrue(check(nm))

        # Scan errors: an unreadable subtree and a failing scandir.
        if os.getuid() != 0:
            os.chmod(os.path.dirname(b), 0)
            try:
                self.assertFalse(check(nm))
            finally:
                os.chmod(os.path.dirname(b), 0o755)
        with mock.patch.object(mc_isolate.os, "scandir", side_effect=OSError("io")):
            self.assertFalse(check(nm))
        self.assertTrue(check(nm))

        # Linked files on another device (a file bind mount): the inode number alone is no safe key there.
        real_scandir = os.scandir

        def other_dev_scandir(fd):
            entries = []
            with real_scandir(fd) as it:
                for e in it:
                    st = e.stat(follow_symlinks=False)
                    dev = st.st_dev + (1 if stat.S_ISREG(st.st_mode) else 0)
                    fake = types.SimpleNamespace(st_mode=st.st_mode, st_ino=st.st_ino, st_dev=dev, st_nlink=st.st_nlink,
                                                 st_ctime_ns=st.st_ctime_ns)
                    entries.append(types.SimpleNamespace(name=e.name, stat=lambda follow_symlinks, r=fake: r))
            return contextlib.nullcontext(entries)

        with mock.patch.object(mc_isolate.os, "scandir", side_effect=other_dev_scandir):
            self.assertFalse(check(nm))

    def test_outside_hardlink_check_rejects_a_tree_that_changes_during_the_scan(self):
        # One in-tree file with one outside link. A change between two directory listings would show its name twice.
        real_scandir = os.scandir

        def scan(case: str) -> tuple[bool, bool]:
            nm = os.path.join(self.wt, case, "node_modules")
            for d in ("d1/sub", "d2/sub"):
                os.makedirs(os.path.join(nm, d))
            first: dict[str, str] = {}
            for d in ("d1", "d2"):
                f = os.path.join(nm, d, "sub", f"bin-{d}")
                with open(f, "wb") as fh:
                    fh.write(b"x")
                os.link(f, os.path.join(self.tmp, f"{case}-{d}"))
                first[d] = f
            calls: list[str] = []

            def scandir(fd):
                path = os.readlink(f"/proc/self/fd/{fd}")
                rel = os.path.relpath(path, nm)
                # The first `sub` is finished when the walk lists the second top dir.
                done = [c for c in calls if c.endswith("/sub")]
                if len(done) == 1 and rel in ("d1", "d2"):
                    time.sleep(0.02)  # kernels without multigrain timestamps: the change must land in a later clock tick
                    src, dst = done[0].split("/")[0], rel
                    if case == "rename":
                        os.rename(first[src], os.path.join(nm, dst, "moved"))
                    elif case == "dir-move":
                        os.rename(os.path.join(nm, src, "sub"), os.path.join(nm, dst, "sub-moved"))
                    elif case == "new-link":
                        os.link(first[src], os.path.join(nm, dst, "new"))
                    # The other file has an outside link too: remove it, so only the changed inode decides.
                    os.unlink(os.path.join(self.tmp, f"{case}-{dst}"))
                    changed.append(dst)
                calls.append(rel)
                return real_scandir(fd)

            changed: list[str] = []
            with mock.patch.object(mc_isolate.os, "scandir", side_effect=scandir):
                got = mc_isolate._is_dir_without_outside_hardlinks(nm, root=self.wt)
            return got, bool(changed)

        for case in ("rename", "dir-move", "new-link"):
            with self.subTest(case=case):
                self.assertEqual(scan(case), (False, True))

    def test_per_push_wipes_all_when_only_a_nested_workspace_has_a_hard_link(self):
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v10")
        nm, acad_nm, _venv, host_file = self._seed_stale_worktree(
            self.wt, hardlink=False, store_dir=host_store, lock_mismatch=False
        )
        os.link(host_file, os.path.join(acad_nm, "linked.js"))
        proc, _captured = self._run_brokered_push(self.wt)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(os.stat(host_file).st_nlink, 1)
        for d in (nm, acad_nm):
            self.assertLessEqual(set(os.listdir(d)), set(mc_isolate.NODE_MODULES_CACHE_DIRS))

    def test_per_push_rule_for_missing_legacy_yaml_and_relative_store_metadata(self):
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v10")
        sandbox_store = os.path.join(self.home, ".cache/mc-isolate/pnpm/store/v10")
        # (name, .modules.yaml text, wiped when the lockfile differs). An equal lockfile always keeps the tree.
        for name, text, wiped in (
            ("missing", None, False),
            ("legacy_yaml_host", f"layoutVersion: 5\nstoreDir: {host_store}\n", True),
            ("legacy_yaml_sandbox", f"layoutVersion: 5\nstoreDir: '{sandbox_store}'\n", False),
            ("relative", '{"storeDir": ".pnpm-store/v10"}', True),
        ):
            for lock_mismatch in (False, True):
                with self.subTest(name=name, lock_mismatch=lock_mismatch):
                    nm, acad_nm, _venv, _ = self._seed_stale_worktree(self.wt, hardlink=False, lock_mismatch=lock_mismatch)
                    if text is not None:
                        with open(os.path.join(nm, ".modules.yaml"), "w", encoding="utf-8") as f:
                            f.write(text)
                    got = mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home, only_if_hardlinked=True)
                    expect_wipe = wiped and lock_mismatch
                    self.assertEqual(sorted(got), sorted([nm, acad_nm]) if expect_wipe else [])
                    self.assertEqual(os.path.exists(os.path.join(nm, "pkg.js")), not expect_wipe)
                    shutil.rmtree(nm)

    def test_lockfile_change_between_two_pushes_wipes_once(self):
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v10")
        nm, _acad_nm, _venv, _ = self._seed_stale_worktree(
            self.wt, hardlink=False, store_dir=host_store, lock_mismatch=False
        )
        pkg = os.path.join(nm, "pkg.js")
        self.assertEqual(self._run_brokered_push(self.wt)[0].returncode, 0)
        self.assertTrue(os.path.isfile(pkg))
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "ab") as f:
            f.write(b"new: true\n")
        self.assertEqual(self._run_brokered_push(self.wt)[0].returncode, 0)
        self.assertFalse(os.path.exists(pkg))
        # The recreated dir has no store metadata: files written after the wipe survive the next push.
        with open(pkg, "wb") as f:
            f.write(b"written after the wipe")
        self.assertEqual(self._run_brokered_push(self.wt)[0].returncode, 0)
        self.assertTrue(os.path.isfile(pkg))

    def test_pnpm10_pin_added_between_two_pushes_reaches_the_next_push_env(self):
        built: list[dict[str, str]] = []
        real_build = mc_push_broker.build_broker_env

        def record(*args, **kwargs):
            built.append(real_build(*args, **kwargs))
            return built[-1]

        # Both pushes go to one broker, as in a real job, so an env cached at broker start would fail here.
        real_server = mc_push_broker.PushBrokerServer
        brokers = []

        def one_broker(*args, **kwargs):
            if brokers:
                brokers[0].start = lambda: None
            else:
                brokers.append(real_server(*args, **kwargs))
            return brokers[0]

        seen = []
        with (
            mock.patch.object(mc_push_broker, "build_broker_env", side_effect=record),
            mock.patch.object(mc_push_broker, "PushBrokerServer", side_effect=one_broker),
        ):
            for version in ("12.30.1", "10.34.5"):
                with open(os.path.join(self.wt, "package.json"), "w", encoding="utf-8") as f:
                    json.dump({"packageManager": f"pnpm@{version}"}, f)
                built.clear()
                proc, captured = self._run_brokered_push(self.wt)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual(len(captured), 1)
                self.assertTrue(built)
                seen.append(built[-1].get("npm_config_store_dir"))
        self.assertEqual(seen, [None, os.path.join(self.home, ".cache/mc-isolate/pnpm/store")])

    def test_sandbox_start_still_wipes_a_store_mismatch_that_a_push_keeps(self):
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v10")
        nm, acad_nm, _venv, _ = self._seed_stale_worktree(
            self.wt, hardlink=False, store_dir=host_store, lock_mismatch=False
        )
        wipe = mc_isolate.unlink_stale_pnpm_node_modules
        self.assertEqual(wipe([self.wt], home=self.home, only_if_hardlinked=True), [])
        self.assertTrue(os.path.isfile(os.path.join(nm, "pkg.js")))
        self.assertEqual(sorted(wipe([self.wt], home=self.home, only_if_hardlinked=False)), sorted([nm, acad_nm]))
        self.assertEqual((os.listdir(nm), os.listdir(acad_nm)), ([], []))

    def test_per_push_never_unlinks_main_checkout_sibling_worktree_or_common_dir(self):
        host_store = os.path.join(self.home, ".local/share/pnpm/store/v11")
        main_nm, _main_acad, _main_venv, main_store = self._seed_stale_worktree(
            self.repo, hardlink=True, store_dir=host_store, lock_mismatch=True
        )
        other_nm, _other_acad, _other_venv, other_store = self._seed_stale_worktree(
            self.wt_other, hardlink=True, store_dir=host_store, lock_mismatch=True
        )
        # Drop a dummy .git file + stale node_modules inside common_dir to ensure .git common dirs are filtered out.
        with open(os.path.join(self.common_dir, ".git"), "w", encoding="utf-8") as f:
            f.write("gitdir: fake\n")
        common_nm, _, _, _ = self._seed_stale_worktree(
            self.common_dir, hardlink=True, store_dir=host_store, lock_mismatch=True
        )

        # Push with cwd in main checkout -> main checkout and common_dir remain untouched.
        proc_main, _ = self._run_brokered_push(self.repo, branch="main")
        self.assertEqual(proc_main.returncode, 0, proc_main.stderr)
        self.assertTrue(os.path.isfile(os.path.join(main_nm, "pkg.js")))
        self.assertEqual(os.stat(main_store).st_nlink, 3)
        self.assertTrue(os.path.isfile(os.path.join(common_nm, "pkg.js")))

        # Push with cwd in sibling worktree outside job_writable -> sibling worktree remains untouched.
        proc_other, _ = self._run_brokered_push(self.wt_other, branch="ws/other")
        self.assertEqual(proc_other.returncode, 0, proc_other.stderr)
        self.assertTrue(os.path.isfile(os.path.join(other_nm, "pkg.js")))
        self.assertEqual(os.stat(other_store).st_nlink, 3)

    def test_fd_anchored_unlink_cache_dirs_and_hardlink_check_reject_symlinks(self):
        outside = os.path.join(self.tmp, "outside-target")
        outside_nm = os.path.join(outside, "node_modules")
        os.makedirs(outside_nm, exist_ok=True)
        sentinel = os.path.join(outside_nm, "keep.txt")
        with open(sentinel, "w", encoding="utf-8") as f:
            f.write("do-not-delete")

        # Symlinked intermediate dir (`packages/linked -> outside`) and symlinked root node_modules.
        os.makedirs(os.path.join(self.wt, "packages"), exist_ok=True)
        os.symlink(outside, os.path.join(self.wt, "packages", "linked"))
        os.symlink(outside_nm, os.path.join(self.wt, "node_modules"))
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\n")

        self.assertEqual(mc_isolate.worktree_dep_dirs(self.wt), [])
        self.assertFalse(mc_isolate._is_dir_without_outside_hardlinks(os.path.join(self.wt, "node_modules"), root=self.wt))
        self.assertFalse(mc_isolate._is_dir_without_outside_hardlinks(os.path.join(self.wt, "packages", "linked", "node_modules"), root=self.wt))
        self.assertFalse(mc_isolate._unlink_and_recreate_dir_nofollow(self.wt, ("node_modules",)))
        self.assertFalse(mc_isolate._unlink_and_recreate_dir_nofollow(self.wt, ("packages", "linked", "node_modules")))
        for bad_parts in ((), ("other",), ("..", "node_modules"), ("a/b", "node_modules"), ("", "node_modules")):
            self.assertFalse(mc_isolate._unlink_and_recreate_dir_nofollow(self.wt, bad_parts))
        mc_isolate.ensure_node_modules_cache_dirs([self.wt])
        self.assertTrue(os.path.isfile(sentinel))
        for c in mc_isolate.NODE_MODULES_CACHE_DIRS:
            self.assertFalse(os.path.exists(os.path.join(outside_nm, c)))

        # Direct unlink_stale_pnpm_node_modules still recreates strictly empty directories.
        os.unlink(os.path.join(self.wt, "node_modules"))
        nm, acad_nm, _venv, host_store_file = self._seed_stale_worktree(self.wt, hardlink=True, lock_mismatch=True)
        unlinked = mc_isolate.unlink_stale_pnpm_node_modules([self.wt, self.wt], home=self.home)
        self.assertEqual(sorted(unlinked), sorted([nm, acad_nm]))
        self.assertEqual(os.listdir(nm), [])
        self.assertEqual(os.listdir(acad_nm), [])
        self.assertEqual(os.stat(host_store_file).st_nlink, 1)

    def test_internal_symlink_wide_dir_fd_bound_and_cross_device_guards(self):
        # 1. Symlink inside real node_modules (pnpm workspace layout): skipped safely without escaping or deleting target.
        outside = os.path.join(self.tmp, "outside-pkg")
        os.makedirs(outside, exist_ok=True)
        sentinel = os.path.join(outside, "keep.txt")
        with open(sentinel, "w", encoding="utf-8") as f:
            f.write("keep")
        hard_target = os.path.join(self.tmp, "hard-outside.txt")
        with open(hard_target, "w", encoding="utf-8") as f:
            f.write("hard")
        os.link(hard_target, os.path.join(outside, "linked.txt"))

        nm = os.path.join(self.wt, "node_modules")
        os.makedirs(nm, exist_ok=True)
        os.symlink(outside, os.path.join(nm, "pkg-link"))
        with open(os.path.join(self.wt, "pnpm-lock.yaml"), "wb") as f:
            f.write(b"lockfileVersion: '9.0'\n")

        self.assertTrue(mc_isolate._is_dir_without_outside_hardlinks(nm, root=self.wt))
        unlinked = mc_isolate.unlink_stale_pnpm_node_modules([self.wt], home=self.home)
        self.assertEqual(unlinked, [nm])
        self.assertEqual(os.listdir(nm), [])
        self.assertTrue(os.path.isfile(sentinel))
        self.assertEqual(os.stat(hard_target).st_nlink, 2)

        # 2. Wide directory (150 sibling subdirs, mimicking pnpm .pnpm): peak open FDs stay O(depth), never O(breadth).
        pnpm_dir = os.path.join(nm, ".pnpm")
        for i in range(150):
            os.makedirs(os.path.join(pnpm_dir, f"pkg-{i:03d}", "node_modules"), exist_ok=True)
        orig_open = os.open
        orig_close = os.close
        open_fds: set[int] = set()
        peak_fds = 0

        def tracking_open(*args, **kwargs):
            nonlocal peak_fds
            fd = orig_open(*args, **kwargs)
            open_fds.add(fd)
            if len(open_fds) > peak_fds:
                peak_fds = len(open_fds)
            return fd

        def tracking_close(fd):
            open_fds.discard(fd)
            return orig_close(fd)

        with (
            mock.patch.object(mc_isolate.os, "open", side_effect=tracking_open),
            mock.patch.object(mc_isolate.os, "close", side_effect=tracking_close),
        ):
            self.assertTrue(mc_isolate._is_dir_without_outside_hardlinks(nm, root=self.wt))
        self.assertEqual(open_fds, set())
        self.assertLessEqual(peak_fds, 8, f"expected O(depth) peak FDs, got {peak_fds}")

        # 3. Cross-device (st_dev != root_dev) fails closed across _open_dir_chain_nofollow, _is_dir_without_outside_hardlinks, and _remove_tree_at_fd.
        sub_nm = os.path.join(self.wt, "..dotpref", "node_modules")
        os.makedirs(sub_nm, exist_ok=True)
        self.assertTrue(mc_isolate._is_dir_without_outside_hardlinks(sub_nm, root=self.wt))

        orig_fstat = os.fstat
        fstat_calls = {"n": 0}

        def cross_dev_fstat(fd):
            st = orig_fstat(fd)
            fstat_calls["n"] += 1
            if fstat_calls["n"] >= 2:
                return os.stat_result((st.st_mode, st.st_ino, st.st_dev + 999, st.st_nlink, st.st_uid, st.st_gid, st.st_size, st.st_atime, st.st_mtime, st.st_ctime))
            return st

        with mock.patch.object(mc_isolate.os, "fstat", side_effect=cross_dev_fstat):
            self.assertIsNone(mc_isolate._open_dir_chain_nofollow(self.wt, ("..dotpref", "node_modules")))

        fstat_calls["n"] = 0
        with mock.patch.object(mc_isolate.os, "fstat", side_effect=cross_dev_fstat):
            self.assertFalse(mc_isolate._is_dir_without_outside_hardlinks(nm))

        pfd = os.open(self.wt, mc_isolate._DIR_NOFOLLOW_FLAGS)
        try:
            real_dev = os.fstat(pfd).st_dev
            self.assertFalse(mc_isolate._remove_tree_at_fd(pfd, "node_modules", real_dev + 999))
            self.assertTrue(os.path.isdir(nm))
        finally:
            os.close(pfd)


class ServiceDeployStateFilesTests(unittest.TestCase):
    """Card fm-isolate-service-deploy-restart-lock: narrow 2-file RW allowlist in service-deploy ONLY for
    ~/.local/state/vertex-web-restart.lock and ~/.local/state/vertex-nautilus-worker.pause."""

    LOCK_REL = ".local/state/vertex-web-restart.lock"
    PAUSE_REL = ".local/state/vertex-nautilus-worker.pause"

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-svc-state-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.realpath(os.path.join(self.tmp, "home"))
        os.makedirs(os.path.join(self.home, ".local", "state"), exist_ok=True)
        self.state_dir = os.path.join(self.tmp, "iso-state")

    def _h(self, rel: str) -> str:
        return os.path.join(self.home, rel)

    def _bwrap_pairs(self, argv: list[str], flag: str) -> set[str]:
        return {argv[i + 2] for i in range(len(argv) - 2) if argv[i] == flag}

    def test_ensure_creates_validates_backdates_pause_and_normalizes_modes(self):
        import contextlib
        import io
        import stat as st_mod
        import time

        now = 1_800_000_000.0
        got = mc_isolate.ensure_profile_rw_files(self.home, "service-deploy", now=now)
        self.assertEqual(got, [self._h(self.LOCK_REL), self._h(self.PAUSE_REL)])

        # Newly created pause file is backdated well past nautilus-worker's 90-min window.
        pause_st = os.lstat(self._h(self.PAUSE_REL))
        self.assertTrue(st_mod.S_ISREG(pause_st.st_mode))
        self.assertEqual(st_mod.S_IMODE(pause_st.st_mode), 0o600)
        self.assertAlmostEqual(pause_st.st_mtime, now - mc_isolate.STALE_PAUSE_AGE_S, delta=2.0)

        # Pre-existing pause file keeps its fresh mtime and content intact on repeat ensure.
        with open(self._h(self.PAUSE_REL), "w") as f:
            f.write("pid 99\n")
        os.utime(self._h(self.PAUSE_REL), (now, now))
        got2 = mc_isolate.ensure_profile_rw_files(self.home, "service-deploy", now=now + 60)
        self.assertEqual(got2, got)
        self.assertAlmostEqual(os.lstat(self._h(self.PAUSE_REL)).st_mtime, now, delta=2.0)
        with open(self._h(self.PAUSE_REL)) as f:
            self.assertEqual(f.read(), "pid 99\n")

        # Permission normalization: 0o000 -> 0o600, 0o777 -> 0o644, 0o644 preserved, setuid stripped.
        lock_p = self._h(self.LOCK_REL)
        for before, expected in ((0o000, 0o600), (0o777, 0o644), (0o644, 0o644), (0o4600, 0o600)):
            os.chmod(lock_p, before)
            mc_isolate.ensure_profile_rw_files(self.home, "service-deploy")
            self.assertEqual(st_mod.S_IMODE(os.lstat(lock_p).st_mode), expected, oct(before))

        # Symlinked $HOME root works while segments below realpath($HOME) stay strict.
        home_link = os.path.join(self.tmp, "home-link")
        os.symlink(self.home, home_link)
        self.assertEqual(mc_isolate.ensure_profile_rw_files(home_link, "service-deploy"), got)

        # Missing .local/.local/state in a fresh home is created with 0o700.
        fresh_home = os.path.realpath(os.path.join(self.tmp, "fresh-home"))
        os.mkdir(fresh_home)
        fresh_got = mc_isolate.ensure_profile_rw_files(fresh_home, "service-deploy", now=now)
        self.assertEqual(fresh_got, [os.path.join(fresh_home, self.LOCK_REL), os.path.join(fresh_home, self.PAUSE_REL)])
        self.assertEqual(st_mod.S_IMODE(os.lstat(os.path.join(fresh_home, ".local", "state")).st_mode), 0o700)

        # Deduplication works on explicit rels.
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            dedup = mc_isolate.ensure_profile_rw_files(
                self.home, "service-deploy", rels=(self.LOCK_REL, self.LOCK_REL, self.PAUSE_REL)
            )
        self.assertEqual(dedup, got)
        self.assertEqual(err.getvalue(), "")

    def test_non_service_deploy_profiles_do_not_create_or_bind_files(self):
        for prof in ("off", "autogrind", "ingest-install"):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(self.home, prof), [], prof)
        self.assertFalse(os.path.lexists(self._h(self.LOCK_REL)))
        self.assertFalse(os.path.lexists(self._h(self.PAUSE_REL)))

        # Even when both files already exist on the host, non-service-deploy profiles never bind them.
        for rel in (self.LOCK_REL, self.PAUSE_REL):
            open(self._h(rel), "w").close()
        for prof in ("off", "autogrind", "ingest-install"):
            self.assertEqual(mc_isolate.profile_rw_file_binds(self.home, prof), [], prof)
        for prof in ("autogrind", "ingest-install"):
            info = mc_isolate.prepare_profile(prof, state_dir=self.state_dir, home=self.home, tailscale_serve_ports=[])
            argv = mc_isolate.build_bwrap_argv(info, ["/bin/true"], env={"PATH": "/usr/bin:/bin", "HOME": self.home})
            rw = self._bwrap_pairs(argv, "--bind")
            self.assertNotIn(self._h(self.LOCK_REL), rw, prof)
            self.assertNotIn(self._h(self.PAUSE_REL), rw, prof)
            self.assertNotIn(self._h(".local/state"), rw, prof)

    def test_build_bwrap_argv_service_deploy_binds_only_two_files_and_handles_missing(self):
        info = mc_isolate.prepare_profile("service-deploy", state_dir=self.state_dir, home=self.home, tailscale_serve_ports=[])
        # Direct build_bwrap_argv without ensure_profile_rw_files: missing files silently omitted.
        argv_missing = mc_isolate.build_bwrap_argv(info, ["/bin/true"], env={"PATH": "/usr/bin:/bin", "HOME": self.home})
        rw_missing = self._bwrap_pairs(argv_missing, "--bind")
        self.assertNotIn(self._h(self.LOCK_REL), rw_missing)
        self.assertNotIn(self._h(self.PAUSE_REL), rw_missing)
        self.assertNotIn(self._h(".local/state"), rw_missing)

        mc_isolate.ensure_profile_rw_files(self.home, "service-deploy")
        argv = mc_isolate.build_bwrap_argv(info, ["/bin/true"], env={"PATH": "/usr/bin:/bin", "HOME": self.home})
        rw = self._bwrap_pairs(argv, "--bind")
        self.assertIn(self._h(self.LOCK_REL), rw)
        self.assertIn(self._h(self.PAUSE_REL), rw)
        self.assertNotIn(self._h(".local/state"), rw)

    def test_data_exts_pause_prevents_re_ro_override_even_with_unit_ref_and_shebang(self):
        # EGM F1 regression: user unit referencing ~/.local/state/vertex-nautilus-worker.pause + #! content on line 1
        # must NOT place the pause file in host_protect / re_ro (which would emit --ro-bind-try over --bind).
        mc_isolate.ensure_profile_rw_files(self.home, "service-deploy")
        with open(self._h(self.PAUSE_REL), "w") as f:
            f.write("#!/bin/sh\npid 1\n")
        unit_dir = self._h(".config/systemd/user")
        os.makedirs(unit_dir, exist_ok=True)
        with open(os.path.join(unit_dir, "vertex-nautilus-worker.service"), "w") as f:
            f.write(
                "[Service]\n"
                f"ExecStart=/usr/bin/node /srv/worker.js --pause %h/{self.PAUSE_REL} --lock %h/{self.LOCK_REL}\n"
            )
        info = mc_isolate.prepare_profile("service-deploy", state_dir=self.state_dir, home=self.home, tailscale_serve_ports=[])
        argv = mc_isolate.build_bwrap_argv(info, ["/bin/true"], env={"PATH": "/usr/bin:/bin", "HOME": self.home})
        self.assertIn(self._h(self.PAUSE_REL), self._bwrap_pairs(argv, "--bind"))
        self.assertNotIn(self._h(self.PAUSE_REL), self._bwrap_pairs(argv, "--ro-bind-try"))
        self.assertNotIn(self._h(self.PAUSE_REL), self._bwrap_pairs(argv, "--ro-bind"))
        self.assertNotIn(self._h(self.LOCK_REL), self._bwrap_pairs(argv, "--ro-bind-try"))

    def test_rejects_symlinks_ancestors_hardlinks_nonregular_uid_and_traversal(self):
        import contextlib
        import io

        victim = os.path.join(self.tmp, "victim.txt")
        with open(victim, "w") as f:
            f.write("secret\n")

        # 1. Symlinked leaf + hard-linked leaf.
        os.symlink(victim, self._h(self.LOCK_REL))
        os.link(victim, self._h(self.PAUSE_REL))
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(self.home, "service-deploy"), [])
        self.assertEqual(mc_isolate.profile_rw_file_binds(self.home, "service-deploy"), [])
        self.assertTrue(os.path.islink(self._h(self.LOCK_REL)))
        self.assertIn("mc-isolate: WARNING: profile rw file", err.getvalue())
        self.assertIn("(symlink)", err.getvalue())
        self.assertIn("(2 hard links)", err.getvalue())

        # 2. Directory and FIFO at leaf paths (FIFO must not block).
        os.unlink(self._h(self.LOCK_REL))
        os.unlink(self._h(self.PAUSE_REL))
        os.mkdir(self._h(self.LOCK_REL))
        os.mkfifo(self._h(self.PAUSE_REL))
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(self.home, "service-deploy"), [])
        self.assertEqual(mc_isolate.profile_rw_file_binds(self.home, "service-deploy"), [])
        self.assertEqual(err.getvalue().count("(not a regular file)"), 2)

        # 3. Symlinked ancestor (.local/state and .local).
        sym_home1 = os.path.realpath(os.path.join(self.tmp, "sym-home1"))
        outside_dir = os.path.join(self.tmp, "outside-state")
        os.makedirs(outside_dir)
        open(os.path.join(outside_dir, "vertex-web-restart.lock"), "w").close()
        os.makedirs(os.path.join(sym_home1, ".local"))
        os.symlink(outside_dir, os.path.join(sym_home1, ".local", "state"))
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(sym_home1, "service-deploy"), [])
        self.assertEqual(mc_isolate.profile_rw_file_binds(sym_home1, "service-deploy"), [])
        self.assertIn("symlink ancestor", err.getvalue())

        sym_home2 = os.path.realpath(os.path.join(self.tmp, "sym-home2"))
        os.mkdir(sym_home2)
        os.symlink(outside_dir, os.path.join(sym_home2, ".local"))
        with mock.patch("sys.stderr"):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(sym_home2, "service-deploy"), [])
        self.assertEqual(mc_isolate.profile_rw_file_binds(sym_home2, "service-deploy"), [])

        # 4. Foreign-owned file and foreign-owned ancestor directory.
        uid_home = os.path.realpath(os.path.join(self.tmp, "uid-home"))
        os.makedirs(os.path.join(uid_home, ".local", "state"))
        open(os.path.join(uid_home, self.LOCK_REL), "w").close()
        real_fstat = os.fstat

        def foreign_fstat(fd):
            st = real_fstat(fd)
            return os.stat_result((st.st_mode, st.st_ino, st.st_dev, st.st_nlink, st.st_uid + 1, *tuple(st)[5:]))

        with mock.patch.object(mc_isolate.os, "fstat", side_effect=foreign_fstat):
            with mock.patch("sys.stderr"):
                self.assertEqual(mc_isolate.ensure_profile_rw_files(uid_home, "service-deploy"), [])
            self.assertEqual(mc_isolate.profile_rw_file_binds(uid_home, "service-deploy"), [])

        # 5. Path traversal and invalid relative paths rejected in both helpers.
        bad_rels = ("", "../escape", ".local/state/../../etc/passwd", "/etc/passwd", "a\x00b", "a\\b", ".local//state/x", "./x")
        with mock.patch("sys.stderr"):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(uid_home, "service-deploy", rels=bad_rels), [])
        self.assertEqual(mc_isolate.profile_rw_file_binds(uid_home, "service-deploy", rels=bad_rels), [])

    @unittest.skipUnless(shutil.which("bwrap") and shutil.which("flock"), "bwrap or flock missing")
    def test_live_bwrap_service_deploy_rw_and_other_profiles_ro(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        import fcntl

        mc_isolate.ensure_profile_rw_files(self.home, "service-deploy")
        unrelated = self._h(".local/state/other.lock")
        bak = self._h(".local/state/vertex-web-restart.lock.bak")
        rel_dir = self._h(".local/state/mc-spawn/releases")
        os.makedirs(rel_dir, exist_ok=True)
        rel_file = os.path.join(rel_dir, "c1.service-deploy.json")
        for p in (unrelated, bak, rel_file):
            with open(p, "w") as f:
                f.write("keep\n")

        info = mc_isolate.prepare_profile("service-deploy", state_dir=self.state_dir, home=self.home, tailscale_serve_ports=[])
        base_argv = mc_isolate.build_bwrap_argv(info, ["/bin/true"], env={"PATH": "/usr/bin:/bin", "HOME": self.home})
        lock_p = self._h(self.LOCK_REL)
        pause_p = self._h(self.PAUSE_REL)
        new_p = self._h(".local/state/new-evil.pause")

        # 1. Host holds flock -> sandbox `exec 9> lock; flock -n 9` must see host lock (exit 1 on flock)!
        with open(lock_p, "r+") as host_f:
            fcntl.flock(host_f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                probe_held = base_argv[:-1] + [
                    "bash", "-c",
                    f'set -uo pipefail; exec 9>"{lock_p}"; flock -n 9; echo "flock_rc=$?"',
                ]
                p = subprocess.run(probe_held, capture_output=True, text=True, timeout=15)
                self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
                self.assertIn("flock_rc=1", p.stdout)
            finally:
                fcntl.flock(host_f.fileno(), fcntl.LOCK_UN)

        # 2. Host lock free -> sandbox locks host inode, writes pause file, EXIT trap `rm -f` exits 0,
        #    and unrelated/new files in ~/.local/state remain EROFS!
        script = f"""set -uo pipefail
exec 9>"{lock_p}" || exit 11
flock -n 9 || exit 8
PAUSE_FILE="{pause_p}"
trap 'rm -f "$PAUSE_FILE"' EXIT
printf 'pid 123\n' >"$PAUSE_FILE" || exit 12
for bad in "{unrelated}" "{bak}" "{rel_file}" "{new_p}"; do
  if printf 'pwn\n' >"$bad" 2>/dev/null; then
    echo "WRITABLE $bad"
    exit 13
  fi
done
echo "SVC_OK"
exit 0
"""
        p = subprocess.run(base_argv[:-1] + ["bash", "-c", script], capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("SVC_OK", p.stdout)
        with open(pause_p) as f:
            self.assertEqual(f.read(), "pid 123\n")
        for pth in (unrelated, bak, rel_file):
            with open(pth) as f:
                self.assertEqual(f.read(), "keep\n")
        self.assertFalse(os.path.exists(new_p))

        # 3. Non-service-deploy profiles (autogrind, ingest-install) get EROFS on both files.
        for prof in ("autogrind", "ingest-install"):
            p_info = mc_isolate.prepare_profile(prof, state_dir=self.state_dir, home=self.home, tailscale_serve_ports=[])
            p_argv = mc_isolate.build_bwrap_argv(p_info, ["/bin/true"], env={"PATH": "/usr/bin:/bin", "HOME": self.home})
            check_ro = p_argv[:-1] + [
                "sh", "-c",
                f'for f in "{lock_p}" "{pause_p}"; do if (exec 9>"$f") 2>/dev/null; then echo "RW $f"; exit 3; fi; done; echo "RO_OK"',
            ]
            r = subprocess.run(check_ro, capture_output=True, text=True, timeout=15)
            self.assertEqual(r.returncode, 0, f"{prof}: {r.stdout}{r.stderr}")
            self.assertIn("RO_OK", r.stdout)

    def test_pause_expiry_and_proc_locks_edge_cases(self):
        import fcntl

        t0 = 1_800_000_000.0
        mc_isolate.ensure_profile_rw_files(self.home, "service-deploy", now=t0)
        lock_p = self._h(self.LOCK_REL)
        pause_p = self._h(self.PAUSE_REL)
        snaps = mc_isolate.snapshot_profile_pause_files(self.home, "service-deploy")
        self.assertEqual(len(snaps), 1)

        # Unchanged pause file -> not expired.
        self.assertEqual(mc_isolate.expire_profile_pause_files(snaps, home=self.home, now=t0 + 100), [])

        # Write pause file (fresh mtime).
        with open(pause_p, "w") as f:
            f.write("pid 7\n")
        os.utime(pause_p, (t0 + 50, t0 + 50))

        # Live host flock on lock_p -> real /proc/locks blocks expiry!
        with open(lock_p, "r+") as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                self.assertEqual(mc_isolate.expire_profile_pause_files(snaps, home=self.home, now=t0 + 100), [])
                self.assertAlmostEqual(os.lstat(pause_p).st_mtime, t0 + 50, delta=2.0)
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)

        # Synthetic /proc/locks: waiter line (`->`) blocks; different device (major != 0) does NOT falsely block;
        # unreadable /proc/locks fails safe (blocks); Btrfs-style major==0 matches by inode.
        lst = os.lstat(lock_p)
        maj_hex = f"{os.major(lst.st_dev):02x}"
        min_hex = f"{os.minor(lst.st_dev):02x}"
        other_maj_hex = f"{(os.major(lst.st_dev) + 1) or 1:02x}"
        fake_locks = os.path.join(self.tmp, "proc_locks")

        # Waiter line matches.
        with open(fake_locks, "w") as f:
            f.write(f"1: -> FLOCK  ADVISORY  WRITE 123 {maj_hex}:{min_hex}:{lst.st_ino} 0 EOF\n")
        self.assertEqual(mc_isolate.expire_profile_pause_files(snaps, home=self.home, proc_locks_path=fake_locks, now=t0 + 100), [])

        # Unreadable / missing /proc/locks fails safe.
        self.assertEqual(
            mc_isolate.expire_profile_pause_files(snaps, home=self.home, proc_locks_path=os.path.join(self.tmp, "nope"), now=t0 + 100),
            [],
        )

        # Btrfs anonymous st_dev (major == 0) matches by inode even when backing major:minor differs.
        with open(fake_locks, "w") as f:
            f.write(f"1: FLOCK  ADVISORY  WRITE 123 {other_maj_hex}:{min_hex}:{lst.st_ino} 0 EOF\n")
        with mock.patch.object(mc_isolate.os, "major", return_value=0):
            self.assertTrue(mc_isolate._inode_locked_in_proc_locks(self.home, self.LOCK_REL, proc_locks_path=fake_locks))

        # Different device when major != 0 does NOT block expiry, and expiry backdates mtime while keeping content!
        if os.major(lst.st_dev) != 0:
            got_exp = mc_isolate.expire_profile_pause_files(snaps, home=self.home, proc_locks_path=fake_locks, now=t0 + 100)
            self.assertEqual(got_exp, [pause_p])
            self.assertAlmostEqual(os.lstat(pause_p).st_mtime, (t0 + 100) - mc_isolate.STALE_PAUSE_AGE_S, delta=2.0)
            with open(pause_p) as f:
                self.assertEqual(f.read(), "pid 7\n")

        # Concurrent lock acquisition between pre-check and post-check restores original mtime.
        os.utime(pause_p, (t0 + 200, t0 + 200))
        with mock.patch.object(mc_isolate, "_inode_locked_in_proc_locks", side_effect=[False, True]):
            self.assertEqual(mc_isolate.expire_profile_pause_files(snaps, home=self.home, now=t0 + 300), [])
            self.assertAlmostEqual(os.lstat(pause_p).st_mtime, t0 + 200, delta=2.0)

        # Inode swap on pause file skips expiry (os.replace with a second live file guarantees a new inode).
        old_ino = os.lstat(pause_p).st_ino
        replacement = pause_p + ".replacement"
        with open(replacement, "w") as f:
            f.write("new-inode\n")
        os.replace(replacement, pause_p)
        self.assertNotEqual(os.lstat(pause_p).st_ino, old_ino)
        os.utime(pause_p, (t0 + 400, t0 + 400))
        self.assertEqual(mc_isolate.expire_profile_pause_files(snaps, home=self.home, now=t0 + 500), [])
        self.assertAlmostEqual(os.lstat(pause_p).st_mtime, t0 + 400, delta=2.0)

        # Symlinked lock file fails safe (returns locked=True).
        os.unlink(lock_p)
        os.symlink("/etc/hostname", lock_p)
        self.assertTrue(mc_isolate._inode_locked_in_proc_locks(self.home, self.LOCK_REL, proc_locks_path=fake_locks))

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_run_bwrap_with_push_broker_pause_lifecycle_abort_and_xdg_warn(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        import contextlib
        import io
        import time

        info = mc_isolate.prepare_profile("service-deploy", state_dir=self.state_dir, home=self.home, tailscale_serve_ports=[])
        pause_p = self._h(self.PAUSE_REL)
        base_env = {
            "PATH": "/usr/bin:/bin",
            "HOME": self.home,
            "MC_ISOLATE_NETNS": "0",
        }

        # 1. Normal service-deploy run writes pause file -> content kept on host, mtime expired on exit.
        with mock.patch.dict(os.environ, base_env, clear=True), mock.patch("sys.stderr"):
            rc = mc_push_broker.run_bwrap_with_push_broker(
                info,
                ["sh", "-c", f'printf "pid 42\n" > "{pause_p}"'],
                state_dir=self.state_dir,
                home=self.home,
            )
        self.assertEqual(rc, 0)
        with open(pause_p) as f:
            self.assertEqual(f.read(), "pid 42\n")
        self.assertLess(os.lstat(pause_p).st_mtime, time.time() - 5400)

        # 2. Aborted launch (child is None via pasta_available=False) does NOT invoke expire_profile_pause_files.
        with mock.patch.object(mc_isolate, "expire_profile_pause_files") as m_exp:
            import mc_netns
            abort_env = {"PATH": "/usr/bin:/bin", "HOME": self.home, "MC_ISOLATE_NETNS": "1"}
            with mock.patch.dict(os.environ, abort_env, clear=True), mock.patch.object(
                mc_netns, "pasta_available", return_value=False
            ), mock.patch("sys.stderr"):
                rc_abort = mc_push_broker.run_bwrap_with_push_broker(
                    info,
                    ["/bin/true"],
                    state_dir=self.state_dir,
                    home=self.home,
                )
        self.assertEqual(rc_abort, 126)
        m_exp.assert_not_called()

        # 3. OSError inside expire_profile_pause_files does not alter exit code or skip broker.stop().
        with mock.patch.dict(os.environ, base_env, clear=True), mock.patch.object(
            mc_isolate, "expire_profile_pause_files", side_effect=OSError("boom")
        ), mock.patch("sys.stderr"):
            rc_err = mc_push_broker.run_bwrap_with_push_broker(
                info,
                ["/bin/true"],
                state_dir=self.state_dir,
                home=self.home,
            )
        self.assertEqual(rc_err, 0)

        # 4. Non-default XDG_STATE_HOME emits one warning without redirecting the fixed host bind paths.
        other_xdg = os.path.join(self.tmp, "custom-state")
        os.mkdir(other_xdg)
        err = io.StringIO()
        with mock.patch.dict(os.environ, {**base_env, "XDG_STATE_HOME": other_xdg}, clear=True), contextlib.redirect_stderr(err):
            rc_xdg = mc_push_broker.run_bwrap_with_push_broker(
                info,
                ["/bin/true"],
                state_dir=self.state_dir,
                home=self.home,
            )
        self.assertEqual(rc_xdg, 0)
        self.assertIn("mc-isolate: WARNING: XDG_STATE_HOME=", err.getvalue())
        self.assertFalse(os.path.exists(os.path.join(other_xdg, "vertex-web-restart.lock")))

    def test_unchanged_consumers_mc_gates_and_systemd_push_broker(self):
        import mc_gates

        self.assertFalse(mc_gates.sandbox_writable(self.LOCK_REL))
        self.assertFalse(mc_gates.sandbox_writable(self.PAUSE_REL))

        mc_isolate.ensure_profile_rw_files(self.home, "service-deploy")
        info = mc_isolate.prepare_profile("service-deploy", state_dir=self.state_dir, home=self.home, tailscale_serve_ports=[])
        repo = os.path.join(self.tmp, "repo")
        os.mkdir(repo)
        env_file = os.path.join(self.tmp, "env")
        open(env_file, "w").close()
        argv = mc_push_broker.build_systemd_push_argv(
            info,
            ["push", "origin", "HEAD"],
            cwd=repo,
            env_file=env_file,
            unit_name="mc-push-test",
        )
        joined = "\n".join(argv)
        self.assertNotIn("vertex-web-restart.lock", joined)
        self.assertNotIn("vertex-nautilus-worker.pause", joined)

    def test_edge_cases_non_dir_ancestors_missing_home_clamping_profile_norm_and_fd_leaks(self):
        import contextlib
        import io

        before_fds = len(os.listdir("/proc/self/fd"))

        # Missing $HOME and $HOME as a regular file both fail closed without raising.
        missing_home = os.path.join(self.tmp, "missing-home")
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(missing_home, "service-deploy"), [])
        self.assertEqual(mc_isolate.profile_rw_file_binds(missing_home, "service-deploy"), [])
        self.assertEqual(mc_isolate.snapshot_profile_pause_files(missing_home, "service-deploy"), [])

        file_home = os.path.join(self.tmp, "file-home")
        open(file_home, "w").close()
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(file_home, "service-deploy"), [])

        # Non-directory regular file at .local or .local/state fails closed.
        h_nondir1 = os.path.join(self.tmp, "h-nondir-local")
        os.mkdir(h_nondir1)
        open(os.path.join(h_nondir1, ".local"), "w").close()
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(h_nondir1, "service-deploy"), [])

        h_nondir2 = os.path.join(self.tmp, "h-nondir-state")
        os.makedirs(os.path.join(h_nondir2, ".local"))
        open(os.path.join(h_nondir2, ".local", "state"), "w").close()
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(mc_isolate.ensure_profile_rw_files(h_nondir2, "service-deploy"), [])

        # Profile casing/whitespace normalization and now=0 / now < STALE_PAUSE_AGE_S clamping to 1.0.
        h_clamp = os.path.join(self.tmp, "h-clamp")
        os.mkdir(h_clamp)
        bound = mc_isolate.ensure_profile_rw_files(h_clamp, " Service-Deploy ", now=0)
        self.assertEqual(len(bound), 2)
        pause_p = os.path.join(h_clamp, ".local", "state", "vertex-nautilus-worker.pause")
        self.assertEqual(os.stat(pause_p).st_mtime, 1.0)

        # Invalid profile raises ValueError across entrypoints.
        for fn in (
            mc_isolate.ensure_profile_rw_files,
            mc_isolate.profile_rw_file_binds,
            mc_isolate.snapshot_profile_pause_files,
        ):
            with self.assertRaises(ValueError):
                fn(self.home, "not-a-real-profile")

        self.assertEqual(len(os.listdir("/proc/self/fd")), before_fds)

    def test_edge_cases_proc_locks_and_expire_allowlist_and_concurrent_writer(self):
        before_fds = len(os.listdir("/proc/self/fd"))

        # _inode_locked_in_proc_locks: missing parent -> False, missing lock file -> False.
        h_empty = os.path.join(self.tmp, "h-empty-locks")
        os.mkdir(h_empty)
        self.assertFalse(mc_isolate._inode_locked_in_proc_locks(h_empty, self.LOCK_REL))
        os.makedirs(os.path.join(h_empty, ".local", "state"))
        self.assertFalse(mc_isolate._inode_locked_in_proc_locks(h_empty, self.LOCK_REL))

        # Symlinked .local/state ancestor -> True (fail-safe).
        h_sym = os.path.join(self.tmp, "h-sym-locks")
        os.makedirs(os.path.join(h_sym, ".local"))
        real_state = os.path.join(self.tmp, "real-state-locks")
        os.mkdir(real_state)
        os.symlink(real_state, os.path.join(h_sym, ".local", "state"))
        self.assertTrue(mc_isolate._inode_locked_in_proc_locks(h_sym, self.LOCK_REL))

        # Hard-linked lock file -> True (fail-safe).
        lock_p = os.path.join(h_empty, ".local", "state", "vertex-web-restart.lock")
        open(lock_p, "w").close()
        hl_p = os.path.join(self.tmp, "hardlink-lock")
        os.link(lock_p, hl_p)
        try:
            self.assertTrue(mc_isolate._inode_locked_in_proc_locks(h_empty, self.LOCK_REL))
        finally:
            os.unlink(hl_p)

        # Malformed /proc/locks lines are ignored cleanly (returns False).
        proc_locks = os.path.join(self.tmp, "malformed-proc-locks")
        with open(proc_locks, "w") as f:
            f.write("\n1:\n1: ->\n1: FLOCK ADVISORY WRITE 1234 bad:dev\n2: FLOCK ADVISORY WRITE 1234 zz:yy:xx\n")
        self.assertFalse(mc_isolate._inode_locked_in_proc_locks(h_empty, self.LOCK_REL, proc_locks_path=proc_locks))

        # expire_profile_pause_files refuses paths outside PROFILE_PAUSE_EXPIRY.
        mc_isolate.ensure_profile_rw_files(self.home, "service-deploy")
        bashrc = self._h(".bashrc")
        other_lock = self._h(".local/state/other.lock")
        for p in (bashrc, other_lock):
            with open(p, "w") as f:
                f.write("keep\n")
        st_b, st_o = os.stat(bashrc), os.stat(other_lock)
        expired = mc_isolate.expire_profile_pause_files(
            [
                (bashrc, st_b.st_dev, st_b.st_ino, st_b.st_mtime_ns - 1000),
                (other_lock, st_o.st_dev, st_o.st_ino, st_o.st_mtime_ns - 1000),
            ],
            home=self.home,
            profile="service-deploy",
            proc_locks_path=proc_locks,
        )
        self.assertEqual(expired, [])
        self.assertEqual(os.stat(bashrc).st_mtime_ns, st_b.st_mtime_ns)
        self.assertEqual(os.stat(other_lock).st_mtime_ns, st_o.st_mtime_ns)

        # expire_profile_pause_files aborts if a concurrent writer bumps mtime between st1 and st2.
        pause_p = self._h(self.PAUSE_REL)
        snaps = mc_isolate.snapshot_profile_pause_files(self.home, "service-deploy")
        with open(pause_p, "w") as f:
            f.write("paused\n")
        st_written = os.stat(pause_p)
        real_fstat = os.fstat
        seen = {"n": 0}

        def bump_on_second_fstat(fd):
            st = real_fstat(fd)
            if st.st_ino == st_written.st_ino:
                seen["n"] += 1
                if seen["n"] == 2:
                    os.utime(pause_p, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000))
                    return real_fstat(fd)
            return st

        with mock.patch("os.fstat", side_effect=bump_on_second_fstat):
            exp_race = mc_isolate.expire_profile_pause_files(
                snaps,
                home=self.home,
                profile="service-deploy",
                proc_locks_path=proc_locks,
            )
        self.assertEqual(exp_race, [])
        self.assertEqual(os.stat(pause_p).st_mtime_ns, st_written.st_mtime_ns + 5_000_000)
        self.assertEqual(len(os.listdir("/proc/self/fd")), before_fds)

    @unittest.skipUnless(shutil.which("bwrap"), "bwrap missing")
    def test_edge_cases_live_bwrap_cannot_unlink_rename_symlink_and_preserves_ssh_masking(self):
        if not mc_isolate.bwrap_available():
            self.skipTest("bwrap unavailable in this environment")
        os.makedirs(self._h(".ssh"), exist_ok=True)
        with open(self._h(".ssh/config"), "w") as f:
            f.write("Host remotevps\n  HostName 1.2.3.4\n\nHost remotevps-ibkrmon-1\n  HostName 5.6.7.8\n")
        with open(self._h(".ssh/id_ed25519_remotevps"), "w") as f:
            f.write("KEY_OK\n")
        with open(self._h(".ssh/id_ed25519_broker"), "w") as f:
            f.write("SECRET_broker\n")

        mc_isolate.ensure_profile_rw_files(self.home, "service-deploy")
        info = mc_isolate.prepare_profile("service-deploy", state_dir=self.state_dir, home=self.home, tailscale_serve_ports=[])
        lock_p = self._h(self.LOCK_REL)
        pause_p = self._h(self.PAUSE_REL)
        script = f"""set -u
LOCK="{lock_p}"
PAUSE="{pause_p}"
rm "$LOCK" 2>/dev/null && exit 10
rm "$PAUSE" 2>/dev/null && exit 11
mv "$LOCK" "$LOCK.bak" 2>/dev/null && exit 12
mv "$PAUSE" "$PAUSE.bak" 2>/dev/null && exit 13
ln -sf /tmp/x "$LOCK" 2>/dev/null && exit 14
ln -sf /tmp/x "$PAUSE" 2>/dev/null && exit 15
grep -q "^Host remotevps$" "{self.home}/.ssh/config" || exit 16
grep -q "5.6.7.8" "{self.home}/.ssh/config" && exit 17
grep -q "blocked-by-autogrind-isolation.invalid" "{self.home}/.ssh/config" || exit 19
grep -q "SECRET_broker" "{self.home}/.ssh/id_ed25519_broker" 2>/dev/null && exit 18
echo "EDGE_BWRAP_OK"
"""
        argv = mc_isolate.build_bwrap_argv(info, ["/bin/sh", "-c", script], env={"PATH": "/usr/bin:/bin", "HOME": self.home})
        p = subprocess.run(argv, capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("EDGE_BWRAP_OK", p.stdout)

    def test_utime_failure_on_new_pause_file_unlinks_and_fails_closed(self):
        # Independent Step 5 catch: if os.utime fails right after O_CREAT|O_EXCL on a new pause file,
        # _prepare_profile_rw_file must unlink the file so it is not left behind with mtime=now.
        pause_p = self._h(self.PAUSE_REL)
        self.assertFalse(os.path.lexists(pause_p))
        with mock.patch.object(mc_isolate.os, "utime", side_effect=OSError("utime denied")), mock.patch("sys.stderr"):
            got = mc_isolate.ensure_profile_rw_files(self.home, "service-deploy")
        self.assertEqual(got, [self._h(self.LOCK_REL)])
        self.assertFalse(os.path.lexists(pause_p))

    def test_chief_traildepot_secrets_masked_in_all_isolated_profiles(self):
        self.assertEqual(len(set(mc_isolate.CHIEF_TRAILDEPOT_SECRETS_RELS)), 2)  # old and new checkout name
        secrets_dirs = [self._h(rel) for rel in mc_isolate.CHIEF_TRAILDEPOT_SECRETS_RELS]
        for secrets_dir in secrets_dirs:
            os.makedirs(secrets_dir, exist_ok=True)
            with open(os.path.join(secrets_dir, "admin-password"), "w") as f:
                f.write("super-secret\n")
        for prof in ("autogrind", "service-deploy", "ingest-install"):
            _files, dirs = mc_isolate.collect_masked_paths(self.home, prof)
            for secrets_dir in secrets_dirs:
                self.assertIn(secrets_dir, dirs, f"traildepot/secrets must be masked in {prof}")

    def test_renamed_state_folder_link(self):
        """Card chief-internal-rename: only the exact link old name -> new real folder beside it is accepted."""
        home = os.path.realpath(tempfile.mkdtemp(dir=self.home))
        state = os.path.join(home, ".local", "state")
        os.makedirs(os.path.join(state, "mc-spawn"))
        old = os.path.join(state, "fm-spawn")  # old-name-ok: old folder
        os.symlink("mc-spawn", old)
        got = mc_isolate.mandatory_ro_paths(home, [home])
        self.assertIn(os.path.join(state, "mc-spawn"), got)
        elsewhere = os.path.join(home, "elsewhere")
        os.makedirs(elsewhere)
        for text in (elsewhere, "../../elsewhere", os.path.join(state, "mc-spawn"), "mc-tabwatch", "missing"):
            os.unlink(old)
            os.symlink(text, old)
            with self.assertRaises(RuntimeError, msg=text):
                mc_isolate.mandatory_ro_paths(home, [home])
        os.unlink(old)
        os.symlink("mc-spawn", old)
        os.rmdir(os.path.join(state, "mc-spawn"))
        os.symlink(elsewhere, os.path.join(state, "mc-spawn"))
        with self.assertRaises(RuntimeError):
            mc_isolate.mandatory_ro_paths(home, [home])

    def test_chief_dashboard_and_systemctl_shims_only_in_service_deploy(self):
        info_sd = mc_isolate.prepare_profile(
            "service-deploy", state_dir=self.state_dir, home=self.home, ssh_config_src="/dev/null", tailscale_serve_ports=[]
        )
        deploy_shim = os.path.join(info_sd["bin_dir"], "mc-dashboard-deploy")
        sc_shim = os.path.join(info_sd["bin_dir"], "systemctl")
        self.assertTrue(os.path.isfile(deploy_shim))
        self.assertTrue(os.path.isfile(sc_shim))
        with open(deploy_shim, encoding="utf-8") as f:
            self.assertIn("host-op mc-dashboard-deploy", f.read())
        with open(sc_shim, encoding="utf-8") as f:
            sc_body = f.read()
        self.assertIn("host-op mc-front-systemctl", sc_body)
        self.assertIn("MC_PUSH_BROKER_ACTIVE", sc_body)

        for other in ("autogrind", "ingest-install"):
            other_bin = mc_isolate.profile_paths(self.state_dir, other)["bin_dir"]
            os.makedirs(other_bin, exist_ok=True)
            for name in ("mc-dashboard-deploy", "systemctl"):
                with open(os.path.join(other_bin, name), "w") as f:
                    f.write("stale\n")
            info_o = mc_isolate.prepare_profile(
                other, state_dir=self.state_dir, home=self.home, ssh_config_src="/dev/null", tailscale_serve_ports=[]
            )
            self.assertFalse(os.path.exists(os.path.join(info_o["bin_dir"], "mc-dashboard-deploy")))
            self.assertFalse(os.path.exists(os.path.join(info_o["bin_dir"], "systemctl")))


class SystemdUserGuardTests(unittest.TestCase):
    """Card sandbox-systemd-user-guard: a job sandbox starts no second systemd user manager with the real units.

    A stand-in program replaces systemd, so no test starts a real manager."""

    def setUp(self):
        # The guard accepts only folders below /tmp, so TMPDIR must not move the fixture.
        self.tmp = tempfile.mkdtemp(prefix="mc-sdguard-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = _make_fake_home(self.tmp)
        self.state = os.path.join(self.tmp, "state")
        self.manager = os.path.join(self.tmp, "systemd")
        self._write_manager("REAL")
        patcher = mock.patch.object(mc_isolate, "SYSTEMD_MANAGER_BIN", self.manager)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.units = os.path.join(self.tmp, "units dir")
        os.makedirs(self.units)

    def _write_manager(self, tag: str) -> None:
        with open(self.manager, "w", encoding="utf-8") as f:
            f.write(f"#!/bin/sh\nprintf '{tag}:%s:%s' \"$SYSTEMD_UNIT_PATH\" \"$*\"\n")
        os.chmod(self.manager, 0o755)

    def _prepare(self, profile: str = "autogrind") -> dict:
        return mc_isolate.prepare_profile(
            profile, state_dir=self.state, home=self.home, ssh_config_src="/dev/null", tailscale_serve_ports=[]
        )

    def _guard(self, *args: str, units: str | None = None, cwd: str | None = None) -> subprocess.CompletedProcess[str]:
        env = {"PATH": "/usr/bin:/bin"}
        if units is not None:
            env["SYSTEMD_UNIT_PATH"] = units
        return subprocess.run([self._prepare()["systemd_guard"], *args], capture_output=True, text=True, env=env, cwd=cwd)

    def test_refuses_a_manager_that_would_read_the_real_unit_folders(self):
        real_units = os.path.join(self.home, ".config", "systemd", "user")
        os.makedirs(real_units, exist_ok=True)
        link_out = os.path.join(self.tmp, "link-out")
        os.symlink("/etc", link_out)
        for name, args, units in (
            ("no unit path", ("--user",), None),
            ("no arguments", (), None),
            ("empty unit path", ("--user",), ""),
            ("trailing colon adds the default folders", ("--user",), self.units + ":"),
            ("leading colon", ("--user",), ":" + self.units),
            ("empty middle entry", ("--user",), f"{self.units}::{self.units}"),
            ("real folder", ("--user",), "/usr/lib/systemd/user"),
            ("real folder after a test folder", ("--user",), f"{self.units}:/usr/lib/systemd/user"),
            ("dot-dot out of /tmp", ("--user",), "/tmp/../usr/lib/systemd/user"),
            ("link to a folder outside /tmp", ("--user",), link_out),
            ("/tmp itself", ("--user",), "/tmp"),
            ("missing folder", ("--user",), os.path.join(self.tmp, "missing")),
            ("a file", ("--user",), self.manager),
            ("relative folder", ("--user",), "units dir"),
            ("info option next to a start option", ("--user", "--unit", "--test"), None),
        ):
            with self.subTest(name):
                p = self._guard(*args, units=units, cwd=self.tmp)
                self.assertEqual((p.returncode, p.stdout), (126, ""), p.stderr)
                self.assertIn("systemd user manager blocked", p.stderr)
                self.assertIn("SYSTEMD_UNIT_PATH=/tmp/<folder>", p.stderr)

    def test_refuses_links_to_real_units_and_allows_packaged_targets_and_masks(self):
        wants = os.path.join(self.units, "default.target.wants")
        os.makedirs(wants)
        open(os.path.join(self.units, "t.service"), "w", encoding="utf-8").close()
        os.symlink("../t.service", os.path.join(wants, "t.service"))
        os.symlink("/dev/null", os.path.join(self.units, "masked.service"))
        os.symlink("/usr/lib/systemd/user/exit.target", os.path.join(self.units, "exit.target"))
        p = self._guard("--user", units=self.units)
        self.assertEqual((p.returncode, p.stdout), (0, f"REAL:{self.units}:--user"), p.stderr)

        for target in (
            "/etc/systemd/user/real.service",
            "/usr/lib/systemd/user/real.service",
            "/usr/lib/systemd/user/sockets.target.wants",
        ):
            with self.subTest(target):
                link = os.path.join(wants, "real.service")
                os.symlink(target, link)
                p = self._guard("--user", units=self.units)
                os.unlink(link)
                self.assertEqual((p.returncode, p.stdout), (126, ""))
                self.assertIn(f"points to {target}", p.stderr)

    def test_runs_the_real_program_for_test_folders_and_information_options(self):
        other = os.path.join(self.tmp, "more")
        os.makedirs(other)
        both = f"{self.units}:{other}"
        p = self._guard("--user", "--unit=a b.target", units=both)
        self.assertEqual((p.returncode, p.stdout), (0, f"REAL:{both}:--user --unit=a b.target"), p.stderr)
        for args in (("--version",), ("--help",), ("-h",), ("--dump-bus-properties",), ("--dump-configuration-items",),
                     ("--user", "--test"), ("--test", "--system", "--no-pager"),
                     ("--user", "--test", "--unit=x.target", "--log-level=debug")):
            with self.subTest(args):
                p = self._guard(*args)
                self.assertEqual((p.returncode, p.stdout), (0, f"REAL::{' '.join(args)}"), p.stderr)

    def test_prepare_refreshes_the_copy_and_adds_no_guard_without_systemd(self):
        dry = mc_isolate.prepare_profile("autogrind", state_dir=self.state, home=self.home, dry_run=True)
        self.assertFalse(os.path.exists(dry["systemd_guard"]))
        self._prepare()
        real = mc_isolate.profile_paths(self.state, "autogrind")["systemd_real"]
        ino = os.stat(real).st_ino
        self._prepare()
        self.assertEqual(os.stat(real).st_ino, ino, "an unchanged program must not be copied again")
        self._write_manager("NEW")
        self.assertEqual(self._guard("--version").stdout, "NEW::--version")
        os.unlink(self.manager)
        self.assertNotIn(self.manager, mc_isolate.build_bwrap_argv(self._prepare(), ["true"], env={"HOME": self.home}))

    def test_guard_is_mounted_in_every_profile_and_in_brokered_host_ops(self):
        for prof in ("autogrind", "service-deploy", "ingest-install"):
            with self.subTest(prof):
                info = self._prepare(prof)
                argv = mc_isolate.build_bwrap_argv(info, ["true"], env={"HOME": self.home})
                self.assertIn(
                    ["--ro-bind", info["systemd_guard"], self.manager], [argv[i:i + 3] for i in range(len(argv))]
                )
                unit = mc_push_broker.build_systemd_push_argv(
                    info, ["git", "push"], cwd=self.tmp, env_file=os.path.join(self.tmp, "env"), unit_name="mc-push-test",
                    env={"HOME": self.home},
                )
                self.assertIn(f"BindReadOnlyPaths={info['systemd_guard']}:{self.manager}", unit)

    def test_live_sandbox_replaces_the_program_file(self):
        real_bin = "/usr/lib/systemd/systemd"
        if not mc_isolate.bwrap_available() or not os.path.isfile(real_bin):
            self.skipTest("bwrap or systemd unavailable in this environment")
        # Two checks before the real path runs with --user, so a regression starts no real manager: the rules refuse with
        # the stand-in program, and the guard text is at the mounted path.
        self.assertEqual(self._guard("--user").returncode, 126)
        with mock.patch.object(mc_isolate, "SYSTEMD_MANAGER_BIN", real_bin):
            info = self._prepare()
        env = _clean_host_env(HOME=self.home, MC_ISOLATE_ALLOWED_REPO=self.tmp)
        env.pop("SYSTEMD_UNIT_PATH", None)
        probe = f"grep -q 'user manager blocked' {real_bin} || exit 99; {real_bin} --version | head -n 1; exec {real_bin} --user"
        p = subprocess.run(
            [info["launcher"], "--", "sh", "-c", probe], capture_output=True, text=True, env=env, timeout=60
        )
        host = subprocess.run([real_bin, "--version"], capture_output=True, text=True)
        self.assertEqual(p.returncode, 126, p.stderr)
        self.assertEqual(p.stdout.strip(), host.stdout.splitlines()[0])
        self.assertIn("SYSTEMD_UNIT_PATH is not set", p.stderr)


if __name__ == "__main__":
    unittest.main()
