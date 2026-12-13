#!/usr/bin/env python3
"""Unit tests for zombie/crashed-to-shell OMP pane cross-checking in kit/dashboard/build-running.py
(card job-stall-sigbus-zombie-pane-audit)."""
from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
BR_PATH = os.path.realpath(os.path.join(HERE, "..", "build-running.py"))


def _load_br():
    spec = importlib.util.spec_from_file_location("build_running_crash_mod", BR_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestBuildRunningCrash(unittest.TestCase):
    def test_zombie_pane_emits_idle_status_and_crashed_turn_without_screen_turn(self):
        br = _load_br()
        now = time.time()
        with tempfile.TemporaryDirectory() as td:
            sp_crashed = os.path.join(td, "crashed.jsonl")
            with open(sp_crashed, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "session", "timestamp": "2026-12-12T19:00:00Z"}) + "\n")
                fh.write(json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": [{"type": "toolCall"}]}}) + "\n")
            os.utime(sp_crashed, (now - 300, now - 300))

            sp_live = os.path.join(td, "live.jsonl")
            with open(sp_live, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "session", "timestamp": "2026-12-12T22:00:00Z"}) + "\n")
                fh.write(json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": [{"type": "toolCall"}]}}) + "\n")
            os.utime(sp_live, (now - 300, now - 300))

            sp_exited = os.path.join(td, "exited.jsonl")
            with open(sp_exited, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "session", "timestamp": "2026-12-12T19:00:00Z"}) + "\n")
                fh.write(json.dumps({"type": "custom", "customType": "session_exit"}) + "\n")
            os.utime(sp_exited, (now - 300, now - 300))

            panes = [
                {
                    "pane_id": "wB:pCRASH",
                    "tab_id": "wB:t1",
                    "agent": "omp",
                    "agent_status": "working",
                    "terminal_title": "tools",
                    "terminal_title_stripped": "tools",
                    "cwd": td,
                    "agent_session": {"kind": "path", "value": sp_crashed},
                },
                {
                    "pane_id": "wB:pLIVE",
                    "tab_id": "wB:t2",
                    "agent": "omp",
                    "agent_status": "working",
                    "terminal_title": "tools",
                    "terminal_title_stripped": "tools",
                    "cwd": td,
                    "agent_session": {"kind": "path", "value": sp_live},
                },
                {
                    "pane_id": "wB:pEXIT",
                    "tab_id": "wB:t3",
                    "agent": "omp",
                    "agent_status": "working",
                    "terminal_title": "tools",
                    "terminal_title_stripped": "tools",
                    "cwd": td,
                    "agent_session": {"kind": "path", "value": sp_exited},
                },
            ]
            tabs = [{"tab_id": f"wB:t{i}", "label": f"tab{i}", "number": i} for i in (1, 2, 3)]
            screen_calls = []

            def fake_run(cmd, timeout=15):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return 0, json.dumps({"result": {"panes": panes}})
                if cmd[:3] == ["herdr", "tab", "list"]:
                    return 0, json.dumps({"result": {"tabs": tabs}})
                if cmd[:2] == ["ps", "-eo"]:
                    return 0, ""
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    pid = cmd[-1]
                    if pid in ("wB:pCRASH", "wB:pEXIT"):
                        return 0, json.dumps({"result": {"process_info": {"shell_pid": 100, "foreground_processes": [{"name": "bash", "pid": 100}]}}})
                    return 0, json.dumps({"result": {"process_info": {"shell_pid": 200, "foreground_processes": [{"name": "bash", "pid": 200}, {"name": "omp", "pid": 201}]}}})
                if cmd[:3] == ["herdr", "agent", "read"]:
                    screen_calls.append(cmd[3])
                    return 0, ""
                return 1, ""

            br.run = fake_run
            rows = br.jobs()
            by_id = {r["id"]: r for r in rows}

            self.assertEqual(by_id["wB:pCRASH"]["status"], "idle")
            self.assertEqual(by_id["wB:pCRASH"]["turn"], "crashed")
            self.assertTrue(by_id["wB:pCRASH"]["crashedToShell"])
            self.assertEqual(by_id["wB:pCRASH"]["staleHerdrStatus"], "working")

            self.assertEqual(by_id["wB:pLIVE"]["status"], "working")
            self.assertEqual(by_id["wB:pLIVE"]["turn"], "tool")
            self.assertNotIn("crashedToShell", by_id["wB:pLIVE"])

            self.assertEqual(by_id["wB:pEXIT"]["status"], "done")
            self.assertEqual(by_id["wB:pEXIT"]["turn"], "exited")
            self.assertTrue(by_id["wB:pEXIT"]["crashedToShell"])

            # Crashed panes skip screen_turn / herdr agent read
            self.assertNotIn("wB:pCRASH", screen_calls)

    def test_old_crashed_zombie_pane_over_12h_is_kept_in_running_json(self):
        br = _load_br()
        now = time.time()
        with tempfile.TemporaryDirectory() as td:
            sp_old = os.path.join(td, "old_crashed.jsonl")
            with open(sp_old, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "session", "timestamp": "2026-12-10T00:00:00Z"}) + "\n")
                fh.write(json.dumps({"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": []}}) + "\n")
            # 24 hours old (> DONE_KEEP_H = 12h)
            os.utime(sp_old, (now - 24 * 3600, now - 24 * 3600))
            panes = [{
                "pane_id": "wB:pOLDCRASH",
                "tab_id": "wB:tOLD",
                "agent": "omp",
                "agent_status": "working",
                "terminal_title": "tools",
                "terminal_title_stripped": "tools",
                "cwd": td,
                "agent_session": {"kind": "path", "value": sp_old},
            }]
            tabs = [{"tab_id": "wB:tOLD", "label": "old-crash", "number": 1}]

            def fake_run(cmd, timeout=15):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return 0, json.dumps({"result": {"panes": panes}})
                if cmd[:3] == ["herdr", "tab", "list"]:
                    return 0, json.dumps({"result": {"tabs": tabs}})
                if cmd[:2] == ["ps", "-eo"]:
                    return 0, ""
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    return 0, json.dumps({"result": {"process_info": {"shell_pid": 900, "foreground_processes": [{"name": "bash", "pid": 900}]}}})
                return 1, ""

            br.run = fake_run
            rows = br.jobs()
            by_id = {r["id"]: r for r in rows}
            self.assertIn("wB:pOLDCRASH", by_id)
            self.assertEqual(by_id["wB:pOLDCRASH"]["status"], "idle")
            self.assertEqual(by_id["wB:pOLDCRASH"]["turn"], "crashed")
            self.assertTrue(by_id["wB:pOLDCRASH"]["crashedToShell"])

    def test_turn_error_emits_crashed_status_and_scrubbed_error_respects_spinner_signin_and_aging(self):
        br = _load_br()
        now = time.time()
        with tempfile.TemporaryDirectory() as td:
            sp_e2big = os.path.join(td, "e2big.jsonl")
            with open(sp_e2big, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "session", "timestamp": "2026-12-13T22:10:27Z"}) + "\n")
                fh.write(json.dumps({"type": "message", "message": {
                    "role": "assistant", "stopReason": "error", "content": [],
                    "errorMessage": "E2BIG: argument list too long, posix_spawn '/home/owner/.omp/antigravity-cli/bin/1.5.30/agy'",
                }}) + "\n")
            os.utime(sp_e2big, (now - 30, now - 30))

            sp_spin = os.path.join(td, "spin.jsonl")
            with open(sp_spin, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "session", "timestamp": "2026-12-13T22:10:27Z"}) + "\n")
                fh.write(json.dumps({"type": "message", "message": {
                    "role": "assistant", "stopReason": "error", "content": [],
                    "errorMessage": "503 overloaded",
                }}) + "\n")
            os.utime(sp_spin, (now - 10, now - 10))

            sp_auth = os.path.join(td, "auth.jsonl")
            with open(sp_auth, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "session", "timestamp": "2026-12-13T22:10:27Z"}) + "\n")
                fh.write(json.dumps({"type": "message", "message": {
                    "role": "assistant", "stopReason": "error", "content": [],
                    "errorMessage": "401 Unauthorized: please run /login",
                }}) + "\n")
            os.utime(sp_auth, (now - 30, now - 30))

            sp_old_err = os.path.join(td, "old_err.jsonl")
            with open(sp_old_err, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "session", "timestamp": "2026-12-10T00:00:00Z"}) + "\n")
                fh.write(json.dumps({"type": "message", "message": {
                    "role": "assistant", "stopReason": "error", "content": [],
                    "errorMessage": "E2BIG old crash",
                }}) + "\n")
            os.utime(sp_old_err, (now - 24 * 3600, now - 24 * 3600))

            panes = [
                {
                    "pane_id": "wB:pE2BIG", "tab_id": "wB:tE2", "agent": "omp", "agent_status": "done",
                    "terminal_title": "os", "terminal_title_stripped": "os", "cwd": td,
                    "agent_session": {"kind": "path", "value": sp_e2big},
                },
                {
                    "pane_id": "wB:pSPIN", "tab_id": "wB:tSP", "agent": "omp", "agent_status": "working",
                    "terminal_title": "\u280b retrying", "terminal_title_stripped": "\u280b retrying", "cwd": td,
                    "agent_session": {"kind": "path", "value": sp_spin},
                },
                {
                    "pane_id": "wB:pAUTH", "tab_id": "wB:tAU", "agent": "omp", "agent_status": "blocked",
                    "terminal_title": "auth", "terminal_title_stripped": "auth", "cwd": td,
                    "agent_session": {"kind": "path", "value": sp_auth},
                },
                {
                    "pane_id": "wB:pOLDERR", "tab_id": "wB:tOE", "agent": "omp", "agent_status": "done",
                    "terminal_title": "old", "terminal_title_stripped": "old", "cwd": td,
                    "agent_session": {"kind": "path", "value": sp_old_err},
                },
            ]
            tabs = [{"tab_id": p["tab_id"], "label": p["terminal_title"], "number": i + 1} for i, p in enumerate(panes)]

            def fake_run(cmd, timeout=15):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return 0, json.dumps({"result": {"panes": panes}})
                if cmd[:3] == ["herdr", "tab", "list"]:
                    return 0, json.dumps({"result": {"tabs": tabs}})
                if cmd[:2] == ["ps", "-eo"]:
                    return 0, ""
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    return 0, json.dumps({"result": {"process_info": {"shell_pid": 500, "foreground_processes": [{"name": "omp", "pid": 501}]}}})
                if cmd[:3] == ["herdr", "agent", "read"]:
                    return 0, ""
                return 1, ""

            br.run = fake_run
            rows = br.jobs()
            by_id = {r["id"]: r for r in rows}

            self.assertEqual(by_id["wB:pE2BIG"]["status"], "crashed")
            self.assertEqual(by_id["wB:pE2BIG"]["turn"], "crashed")
            self.assertIn("E2BIG: argument list too long", by_id["wB:pE2BIG"]["error"])
            self.assertNotIn("/home/owner", by_id["wB:pE2BIG"]["error"])

            # Braille spinner active -> stays working, not crashed
            self.assertEqual(by_id["wB:pSPIN"]["status"], "working")
            self.assertNotEqual(by_id["wB:pSPIN"]["turn"], "crashed")

            # Sign-in 401 -> stays blocked, not crashed
            self.assertEqual(by_id["wB:pAUTH"]["status"], "blocked")
            self.assertNotEqual(by_id["wB:pAUTH"]["turn"], "crashed")

            # Non-crashedToShell crashed pane older than DONE_KEEP_H ages out
            self.assertNotIn("wB:pOLDERR", by_id)


if __name__ == "__main__":
    unittest.main()
