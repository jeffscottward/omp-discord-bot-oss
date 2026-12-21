#!/usr/bin/env python3
"""Unit tests for P0-1 kit/bin/fm atomic writes, schema validation, repair-ids, and crash-safe archival."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
FM = os.path.join(REPO, "kit", "bin", "fm")


def run_fm(args, fm_dir, extra_env=None):
    env = os.environ.copy()
    env.pop("HERDR_PANE_ID", None)
    env["FM_DIR"] = fm_dir
    env["FM_ITEMS"] = os.path.join(fm_dir, "items.json")
    env["FM_NO_HERDR"] = "1"
    env["FM_NO_REFRESH"] = "1"
    env["FM_NO_WORKTREE_CLEAN"] = "1"
    env["FM_OUTCOME_LOG"] = "0"
    env["FM_FOUND_BY_GUARD"] = "0"
    if extra_env:
        env.update(extra_env)
    return subprocess.run([sys.executable, FM, *args], capture_output=True, text=True, env=env, timeout=15)


def write_items(fm_dir, items):
    os.makedirs(fm_dir, exist_ok=True)
    p = os.path.join(fm_dir, "items.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump({"updated": "2026-12-20 00:00 UTC", "items": items}, f)
    return p


class TestFmArchiveAndSchema(unittest.TestCase):
    def test_rollout_safe_legacy_missing_id_and_repair_ids(self):
        with tempfile.TemporaryDirectory() as td:
            now_ms = int(time.time() * 1000)
            write_items(td, [
                {"id": "active-1", "t": "Active card", "area": "ops", "s": "planned", "cts": now_ms},
                {"t": "Rotate keys exposed in repo", "area": "security", "s": "done", "cts": now_ms - 60 * 86400_000},
                {"t": "Rotate keys exposed in repo", "area": "security", "s": "done", "cts": now_ms - 61 * 86400_000},
            ])
            # Hot writes still succeed with warning before repair-ids runs (no deploy outage)
            r = run_fm(["beat", "active-1"], td)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("legacy card(s) missing 'id'", r.stderr)

            # No items.json.* temp files left behind
            leftovers = [f for f in os.listdir(td) if f.startswith("items.json.") and not f.endswith(".lock")]
            self.assertEqual(leftovers, [])

            # repair-ids --dry-run does not modify items.json
            r_dry = run_fm(["repair-ids", "--dry-run"], td)
            self.assertEqual(r_dry.returncode, 0, r_dry.stderr)
            self.assertIn("2 card(s) would be repaired", r_dry.stdout)
            after_dry = json.load(open(os.path.join(td, "items.json")))["items"]
            self.assertIsNone(after_dry[1].get("id"))

            # repair-ids repairs deterministically and deduplicates colliding titles
            r_fix = run_fm(["repair-ids"], td)
            self.assertEqual(r_fix.returncode, 0, r_fix.stderr)
            self.assertIn("2 card(s) repaired", r_fix.stdout)
            after_fix = json.load(open(os.path.join(td, "items.json")))["items"]
            self.assertEqual(after_fix[1]["id"], "repaired-rotate-keys-exposed-in-repo")
            self.assertEqual(after_fix[2]["id"], "repaired-rotate-keys-exposed-in-repo-2")

    def test_archive_dbsync_guard_fail_closed(self):
        with tempfile.TemporaryDirectory() as td:
            old_ms = int((time.time() - 45 * 86400) * 1000)
            write_items(td, [
                {"id": "old-done", "t": "Old task", "area": "ops", "s": "done", "doneAt": old_ms, "cts": old_ms},
            ])
            # 1. Missing fmdb-sync.py -> refused
            r1 = run_fm(["archive", "--apply", "--days", "30"], td, {"FM_DBSYNC_SCRIPT": os.path.join(td, "missing.py")})
            self.assertNotEqual(r1.returncode, 0)
            self.assertIn("TrailBase safety guard", r1.stderr)

            # 2. Comment/docstring-only mention of items-archive- -> still refused (AST check)
            fake_sync = os.path.join(td, "fmdb-sync.py")
            with open(fake_sync, "w", encoding="utf-8") as f:
                f.write('"""TODO: support items-archive-*.json later."""\n# items-archive-\ndef want():\n    return 1\n')
            r2 = run_fm(["archive", "--apply", "--days", "30"], td, {"FM_DBSYNC_SCRIPT": fake_sync})
            self.assertNotEqual(r2.returncode, 0)
            self.assertIn("TrailBase safety guard", r2.stderr)

            # 3. Executable code referencing items-archive- -> allowed
            with open(fake_sync, "w", encoding="utf-8") as f:
                f.write('import glob, os\ndef want(src):\n    return glob.glob(os.path.join(src, "items-archive-*.json"))\n')
            r3 = run_fm(["archive", "--apply", "--days", "30"], td, {"FM_DBSYNC_SCRIPT": fake_sync})
            self.assertEqual(r3.returncode, 0, r3.stderr)
            self.assertIn("moved 1 card(s)", r3.stdout)

    def test_archive_filtering_active_refs_get_find_add_and_corrupt_fail_closed(self):
        with tempfile.TemporaryDirectory() as td:
            now_ms = int(time.time() * 1000)
            old_ms = 1736899200000  # 2025-01-15T00:00:00Z
            recent_ms = now_ms - 5 * 86400_000
            os.makedirs(os.path.join(td, "receipts"), exist_ok=True)
            with open(os.path.join(td, "receipts", "active-blocked.json"), "w", encoding="utf-8") as f:
                json.dump({"card": "active-blocked", "blockedBy": ["done-receipt-blocker"]}, f)

            write_items(td, [
                {"id": "active-blocked", "t": "Waiting", "area": "ops", "s": "blocked", "blockedBy": ["done-blocker"], "cts": now_ms},
                {"id": "done-blocker", "t": "Referenced blocker", "area": "ops", "s": "done", "doneAt": old_ms, "cts": old_ms},
                {"id": "done-receipt-blocker", "t": "Receipt blocker", "area": "ops", "s": "done", "doneAt": old_ms, "cts": old_ms},
                {"id": "done-recent", "t": "Recent done", "area": "ops", "s": "done", "doneAt": recent_ms, "cts": recent_ms},
                {"id": "done-unknown-age", "t": "Unknown age", "area": "ops", "s": "done"},
                {"id": "done-changed-only", "t": "Changed fallback", "area": "ops", "s": "done", "changed": "2025-01-10 12:00"},
                {"id": "done-archivable", "t": "Archivable old card", "area": "ops", "s": "done", "doneAt": old_ms, "cts": old_ms},
            ])

            # Corrupt target archive bucket must fail closed without altering items.json
            corrupt_bucket = os.path.join(td, "items-archive-2025-01.json")
            with open(corrupt_bucket, "w", encoding="utf-8") as f:
                f.write("{broken json")
            r_bad = run_fm(["archive", "--apply", "--days", "30", "--allow-dbsync-drift"], td)
            self.assertNotEqual(r_bad.returncode, 0)
            self.assertIn("corrupt archive", r_bad.stderr)
            self.assertEqual(len(json.load(open(os.path.join(td, "items.json")))["items"]), 7)
            os.remove(corrupt_bucket)

            # Clean archive run
            r = run_fm(["archive", "--apply", "--days", "30", "--allow-dbsync-drift"], td)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("moved 2 card(s)", r.stdout)

            kept_ids = [i["id"] for i in json.load(open(os.path.join(td, "items.json")))["items"]]
            self.assertEqual(
                set(kept_ids),
                {"active-blocked", "done-blocker", "done-receipt-blocker", "done-recent", "done-unknown-age"},
            )
            arch_data = json.load(open(corrupt_bucket))
            arch_ids = {i["id"] for i in arch_data["items"]}
            self.assertEqual(arch_ids, {"done-archivable", "done-changed-only"})

            # fm get & fm show fall back to archive
            rg = run_fm(["get", "done-archivable"], td)
            self.assertEqual(rg.returncode, 0, rg.stderr)
            self.assertEqual(json.loads(rg.stdout)["id"], "done-archivable")
            rs = run_fm(["show", "done-changed-only"], td)
            self.assertEqual(rs.returncode, 0, rs.stderr)
            self.assertEqual(json.loads(rs.stdout)["id"], "done-changed-only")

            # fm find without --all does not see archived card; --all finds it
            rf1 = run_fm(["find", "archivable"], td)
            self.assertNotIn("done-archivable", rf1.stdout)
            rf2 = run_fm(["find", "--all", "archivable"], td)
            self.assertIn("done-archivable", rf2.stdout)

            # fm add refuses duplicate ID already in archive
            ra = run_fm(["add", "done-archivable", "planned", "ops", "Duplicate"], td)
            self.assertNotEqual(ra.returncode, 0)
            self.assertIn("id exists: done-archivable", ra.stderr)


if __name__ == "__main__":
    unittest.main()
