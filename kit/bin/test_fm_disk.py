#!/usr/bin/env python3
"""Unit & property tests for kit/bin/fm_disk.py (card job-stall-sigbus-zombie-pane-audit)."""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace

HERE = os.path.dirname(os.path.realpath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fm_disk  # noqa: E402

GIB = 1024 ** 3


def _fake_statvfs(free_gib: float, total_gib: float = 600.0):
    frsize = 4096
    return SimpleNamespace(
        f_frsize=frsize,
        f_bsize=frsize,
        f_bavail=int(round(free_gib * GIB / frsize)),
        f_blocks=int(round(total_gib * GIB / frsize)),
    )


class TestFmDisk(unittest.TestCase):
    def test_thresholds_ok_warn_critical_hard_floor_free_space(self):
        # Monotonic invariant over free_gib with btrfs healthy (20 GiB unallocated)
        cases = [
            (40.0, 20.0, "ok", True, False),
            (25.0, 6.0, "ok", True, False),        # exact warn boundary is ok
            (24.99, 20.0, "warn", True, True),     # just below warn
            (12.0, 20.0, "warn", True, True),      # exact critical boundary is warn (not critical)
            (11.99, 20.0, "critical", False, True),
            (2.0, 20.0, "critical", False, True),  # exact hard_floor boundary is critical
            (1.99, 20.0, "hard_floor", False, True),
            (0.0, 20.0, "hard_floor", False, True),
        ]
        for free_g, btrfs_g, want_lvl, want_ok, want_warn in cases:
            st = fm_disk.check_disk_headroom(
                "/",
                statvfs_fn=lambda _p, fg=free_g: _fake_statvfs(fg),
                btrfs_fn=lambda _p, bg=btrfs_g: int(bg * GIB),
                env={},
            )
            self.assertEqual(st["level"], want_lvl, f"free={free_g} btrfs={btrfs_g}: {st}")
            self.assertEqual(st["ok"], want_ok)
            self.assertEqual(st["warn"], want_warn)
            self.assertFalse(st["guardDisabled"])
            for k in ("level", "ok", "warn", "freeGib", "totalGib", "usedPct", "btrfsUnallocGib", "reason", "guardDisabled"):
                self.assertIn(k, st)

    def test_thresholds_btrfs_unallocated_even_with_plenty_df_free(self):
        # Reproduces 2026-12-12 incident: df shows 25-40 GiB free, but btrfs unallocated drops to 2 MiB
        cases = [
            (40.0, 6.0, "ok"),
            (40.0, 5.99, "warn"),
            (40.0, 3.0, "warn"),
            (40.0, 2.99, "critical"),
            (40.0, 1.0, "critical"),
            (40.0, 0.99, "hard_floor"),
            (25.0, 0.002, "hard_floor"),  # 2 MiB unallocated -> hard_floor!
        ]
        for free_g, btrfs_g, want_lvl in cases:
            st = fm_disk.check_disk_headroom(
                "/",
                statvfs_fn=lambda _p, fg=free_g: _fake_statvfs(fg),
                btrfs_fn=lambda _p, bg=btrfs_g: int(bg * GIB),
                env={},
            )
            self.assertEqual(st["level"], want_lvl, f"free={free_g} btrfs={btrfs_g}: {st}")

    def test_non_btrfs_returns_none_and_evaluates_free_only(self):
        st = fm_disk.check_disk_headroom(
            "/",
            statvfs_fn=lambda _p: _fake_statvfs(30.0),
            btrfs_fn=lambda _p: None,
            env={},
        )
        self.assertEqual(st["level"], "ok")
        self.assertIsNone(st["btrfsUnallocGib"])

    def test_statvfs_error_degrades_to_warn_with_none_numerics(self):
        def boom(_p):
            raise OSError("statvfs failed")

        st = fm_disk.check_disk_headroom("/", statvfs_fn=boom, btrfs_fn=lambda _p: None, env={})
        self.assertEqual(st["level"], "warn")
        self.assertTrue(st["ok"])
        self.assertTrue(st["warn"])
        self.assertIsNone(st["freeGib"])
        self.assertIsNone(st["totalGib"])
        self.assertIsNone(st["usedPct"])
        self.assertIsNone(st["btrfsUnallocGib"])
        self.assertIn("unreadable", st["reason"])

    def test_btrfs_unallocated_sysfs_math_and_empty_devices_fail_closed(self):
        with tempfile.TemporaryDirectory() as td:
            uuid = "11111111-2222-3333-4444-555555555555"
            base = os.path.join(td, uuid)
            os.makedirs(os.path.join(base, "devices", "dm-0"))
            os.makedirs(os.path.join(base, "devices", "dm-1"))
            for kind in ("data", "metadata", "system"):
                os.makedirs(os.path.join(base, "allocation", kind))
            # Two devices: 300 GiB + 300 GiB = 600 GiB total, expressed in 512-byte sectors!
            with open(os.path.join(base, "devices", "dm-0", "size"), "w") as f:
                f.write(str((300 * GIB) // 512))
            with open(os.path.join(base, "devices", "dm-1", "size"), "w") as f:
                f.write(str((300 * GIB) // 512))
            # Allocated: 540 GiB data + 48 GiB metadata + 1 GiB system = 589 GiB -> 11 GiB unallocated
            with open(os.path.join(base, "allocation", "data", "disk_total"), "w") as f:
                f.write(str(540 * GIB))
            with open(os.path.join(base, "allocation", "metadata", "disk_total"), "w") as f:
                f.write(str(48 * GIB))
            with open(os.path.join(base, "allocation", "system", "disk_total"), "w") as f:
                f.write(str(1 * GIB))

            fake_findmnt = lambda cmd: subprocess.CompletedProcess(cmd, 0, f"{uuid} btrfs\n", "")
            got = fm_disk.btrfs_unallocated_bytes("/", btrfs_root=td, run_fn=fake_findmnt)
            self.assertEqual(got, 11 * GIB)

            # Non-btrfs mount -> None
            fake_ext4 = lambda cmd: subprocess.CompletedProcess(cmd, 0, f"{uuid} ext4\n", "")
            self.assertIsNone(fm_disk.btrfs_unallocated_bytes("/", btrfs_root=td, run_fn=fake_ext4))

            # Empty devices/ dir -> None (NEVER falsely returns 0 GiB!)
            os.remove(os.path.join(base, "devices", "dm-0", "size"))
            os.remove(os.path.join(base, "devices", "dm-1", "size"))
            os.rmdir(os.path.join(base, "devices", "dm-0"))
            os.rmdir(os.path.join(base, "devices", "dm-1"))
            self.assertIsNone(fm_disk.btrfs_unallocated_bytes("/", btrfs_root=td, run_fn=fake_findmnt))

    def test_spawn_gate_local_vs_remote_vs_bypass_vs_kill_switch(self):
        crit = fm_disk.check_disk_headroom(
            "/", statvfs_fn=lambda _p: _fake_statvfs(8.0), btrfs_fn=lambda _p: int(2.0 * GIB), env={}
        )
        self.assertEqual(crit["level"], "critical")
        # Local blocked on critical
        blk, why, _ = fm_disk.spawn_gate({"id": "c1", "tags": ["meta-dev"]}, "", is_remote=False, status=crit)
        self.assertTrue(blk)
        self.assertIn("critically low", why)
        # Remote (Boat / Mac overflow) allowed on critical
        blk_r, why_r, _ = fm_disk.spawn_gate({"id": "c1"}, "", is_remote=True, status=crit)
        self.assertFalse(blk_r)
        self.assertIsNone(why_r)
        # Cleanup bypasses allowed on critical AND hard_floor
        for card, txt, expl in [
            ({"id": "rig-disk-cleanup-1"}, "", False),
            ({"id": "c2", "tags": ["disk-cleanup"]}, "", False),
            ({"id": "c3", "tags": ["enospc-rescue"]}, "", False),
            ({"id": "c4"}, "# Task\nAllow-Low-Disk: true\n", False),
            ({"id": "c5"}, "", True),
        ]:
            blk_b, _, _ = fm_disk.spawn_gate(card, txt, is_remote=False, explicit_bypass=expl, status=crit)
            self.assertFalse(blk_b, f"should bypass for {card}/{txt}/{expl}")

        # Hard floor blocks BOTH local AND remote (unless bypass/kill-switch)
        hf = fm_disk.check_disk_headroom(
            "/", statvfs_fn=lambda _p: _fake_statvfs(1.5), btrfs_fn=lambda _p: int(10.0 * GIB), env={}
        )
        self.assertEqual(hf["level"], "hard_floor")
        self.assertTrue(fm_disk.spawn_gate({"id": "c1"}, "", is_remote=False, status=hf)[0])
        self.assertTrue(fm_disk.spawn_gate({"id": "c1"}, "", is_remote=True, status=hf)[0])
        self.assertFalse(fm_disk.spawn_gate({"id": "rig-disk-rescue"}, "", is_remote=False, status=hf)[0])

        # Kill switch FM_DISK_GUARD=0 disables blocking even on hard_floor
        hf_off = fm_disk.check_disk_headroom(
            "/", statvfs_fn=lambda _p: _fake_statvfs(0.5), btrfs_fn=lambda _p: int(0.1 * GIB), env={"FM_DISK_GUARD": "0"}
        )
        self.assertTrue(hf_off["guardDisabled"])
        self.assertFalse(fm_disk.spawn_gate({"id": "c1"}, "", is_remote=False, status=hf_off)[0])

    def test_allow_low_disk_header_ignores_body_after_line_25(self):
        body = "\n".join([f"line {i}" for i in range(30)]) + "\nAllow-Low-Disk: true\n"
        self.assertFalse(fm_disk.allow_low_disk({"id": "normal"}, body, explicit=False))

    def test_env_overrides_and_invalid_env_fallback(self):
        st = fm_disk.check_disk_headroom(
            "/",
            statvfs_fn=lambda _p: _fake_statvfs(15.0),
            btrfs_fn=lambda _p: int(10.0 * GIB),
            env={"FM_DISK_MIN_FREE_GIB": "20", "FM_DISK_WARN_FREE_GIB": "not-a-number"},
        )
        self.assertEqual(st["level"], "critical")


if __name__ == "__main__":
    unittest.main()
