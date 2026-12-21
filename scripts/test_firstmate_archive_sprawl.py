#!/usr/bin/env python3
"""Unit tests for scripts/firstmate-archive-sprawl.py (P2-2)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
SCRIPT = os.path.join(REPO, "scripts", "firstmate-archive-sprawl.py")


class TestFirstmateArchiveSprawl(unittest.TestCase):
    def test_moves_only_old_done_tasks_respects_skips_no_overwrite_and_receipts_flag(self):
        with tempfile.TemporaryDirectory() as td:
            old_ms = 1736899200000  # 2025-01-15T00:00:00Z
            recent_ms = 1900000000000  # far future relative to cutoff check
            with open(os.path.join(td, "items.json"), "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "updated": "2026-12-20 00:00 UTC",
                        "items": [
                            {"id": "old-done", "s": "done", "doneAt": old_ms, "cts": old_ms},
                            {"id": "recent-done", "s": "done", "doneAt": recent_ms, "cts": recent_ms},
                            {"id": "still-open", "s": "planned", "cts": old_ms},
                            {"id": "existing-dst", "s": "done", "doneAt": old_ms, "cts": old_ms},
                        ],
                    },
                    f,
                )
            with open(os.path.join(td, "items-archive-2025-01.json"), "w", encoding="utf-8") as f:
                json.dump({"updated": "2026-12-20", "items": [{"id": "from-archive", "s": "done", "doneAt": old_ms}]}, f)

            for fn in [
                "old-done-task.md",
                "from-archive-task.md",
                "recent-done-task.md",
                "still-open-task.md",
                "orphan-unknown-task.md",
                "sweep-task.md",
                "existing-dst-task.md",
            ]:
                with open(os.path.join(td, fn), "w", encoding="utf-8") as f:
                    f.write(f"# {fn}\n")

            os.makedirs(os.path.join(td, "archive", "2025-01", "tasks"), exist_ok=True)
            with open(os.path.join(td, "archive", "2025-01", "tasks", "existing-dst-task.md"), "w", encoding="utf-8") as f:
                f.write("original archived copy\n")

            os.makedirs(os.path.join(td, "receipts"), exist_ok=True)
            with open(os.path.join(td, "receipts", "old-done.json"), "w", encoding="utf-8") as f:
                json.dump({"card": "old-done", "result": "done"}, f)

            # Dry run moves nothing
            r_dry = subprocess.run([sys.executable, SCRIPT, "--dir", td, "--days", "30"], capture_output=True, text=True, timeout=15)
            self.assertEqual(r_dry.returncode, 0, r_dry.stderr)
            self.assertIn("(dry run)", r_dry.stdout)
            self.assertIn("tasks=2 moved", r_dry.stdout)
            self.assertTrue(os.path.isfile(os.path.join(td, "old-done-task.md")))

            # Apply (default: tasks only, receipts untouched)
            r_apply = subprocess.run([sys.executable, SCRIPT, "--dir", td, "--days", "30", "--apply"], capture_output=True, text=True, timeout=15)
            self.assertEqual(r_apply.returncode, 0, r_apply.stderr)
            self.assertIn("tasks=2 moved", r_apply.stdout)
            self.assertIn("receipts=0 moved", r_apply.stdout)

            self.assertFalse(os.path.exists(os.path.join(td, "old-done-task.md")))
            self.assertFalse(os.path.exists(os.path.join(td, "from-archive-task.md")))
            self.assertTrue(os.path.isfile(os.path.join(td, "archive", "2025-01", "tasks", "old-done-task.md")))
            self.assertTrue(os.path.isfile(os.path.join(td, "archive", "2025-01", "tasks", "from-archive-task.md")))

            # Untouched: recent, open, orphan, sweep-task.md, existing destination, and receipts
            self.assertTrue(os.path.isfile(os.path.join(td, "recent-done-task.md")))
            self.assertTrue(os.path.isfile(os.path.join(td, "still-open-task.md")))
            self.assertTrue(os.path.isfile(os.path.join(td, "orphan-unknown-task.md")))
            self.assertTrue(os.path.isfile(os.path.join(td, "sweep-task.md")))
            self.assertTrue(os.path.isfile(os.path.join(td, "existing-dst-task.md")))
            with open(os.path.join(td, "archive", "2025-01", "tasks", "existing-dst-task.md"), encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "original archived copy\n")
            self.assertTrue(os.path.isfile(os.path.join(td, "receipts", "old-done.json")))

            # Explicit --include-receipts archives old done receipt
            r_rec = subprocess.run([sys.executable, SCRIPT, "--dir", td, "--days", "30", "--apply", "--include-receipts"], capture_output=True, text=True, timeout=15)
            self.assertEqual(r_rec.returncode, 0, r_rec.stderr)
            self.assertIn("receipts=1 moved", r_rec.stdout)
            self.assertFalse(os.path.exists(os.path.join(td, "receipts", "old-done.json")))
            self.assertTrue(os.path.isfile(os.path.join(td, "archive", "2025-01", "receipts", "old-done.json")))


if __name__ == "__main__":
    unittest.main()
