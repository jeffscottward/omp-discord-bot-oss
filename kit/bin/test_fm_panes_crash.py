#!/usr/bin/env python3
"""Unit & property tests for zombie/crashed-to-shell OMP detection in kit/bin/fm_panes.py
(card job-stall-sigbus-zombie-pane-audit)."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import fm_panes  # noqa: E402


def _mk_session(td: str, name: str, entries: list[dict], mtime: float) -> str:
    p = os.path.join(td, f"{name}.jsonl")
    with open(p, "w", encoding="utf-8") as fh:
        for e in entries:
            fh.write(json.dumps(e) + "\n")
    os.utime(p, (mtime, mtime))
    return p


class TestFmPanesCrash(unittest.TestCase):
    def test_is_plain_shell_fg_invariants(self):
        # Accept interactive plain shells (with or without login '-' prefix)
        self.assertTrue(fm_panes.is_plain_shell_fg([{"name": "bash", "pid": 100, "argv": ["/usr/bin/bash"]}], shell_pid=100))
        self.assertTrue(fm_panes.is_plain_shell_fg([{"name": "-bash", "pid": 100}], shell_pid=100))
        self.assertTrue(fm_panes.is_plain_shell_fg([{"name": "zsh"}]))
        self.assertTrue(fm_panes.is_plain_shell_fg([{"name": "bash"}]))  # minimal test fixture without pid

        # Fail closed on empty / None / malformed / live omp / child process / subshell
        self.assertFalse(fm_panes.is_plain_shell_fg(None))
        self.assertFalse(fm_panes.is_plain_shell_fg([]))
        self.assertFalse(fm_panes.is_plain_shell_fg("bash"))
        self.assertFalse(fm_panes.is_plain_shell_fg(["bash"]))
        self.assertFalse(fm_panes.is_plain_shell_fg([{"name": "bash", "pid": 100}, {"name": "omp", "pid": 101}], shell_pid=100))
        self.assertFalse(fm_panes.is_plain_shell_fg([{"name": "bash", "pid": 100}, {"name": "agy", "pid": 102}], shell_pid=100))
        self.assertFalse(fm_panes.is_plain_shell_fg([{"name": "python3", "pid": 105}], shell_pid=100))
        # Subshell pid != shell_pid rejected
        self.assertFalse(fm_panes.is_plain_shell_fg([{"name": "bash", "pid": 205}], shell_pid=100))
        # Non-interactive `bash -c ...` rejected even without shell_pid
        self.assertFalse(fm_panes.is_plain_shell_fg([{"name": "bash", "argv": ["bash", "-c", "sleep 300"]}]))

    def test_normalize_fg_accepts_list_dict_and_callable(self):
        # Plain list
        self.assertEqual(fm_panes._normalize_fg("wB:p1", [{"name": "bash"}]), (None, [{"name": "bash"}]))
        # Raw process_info dict
        pi = {"shell_pid": 42, "foreground_processes": [{"name": "bash", "pid": 42}]}
        self.assertEqual(fm_panes._normalize_fg("wB:p1", pi), (42, [{"name": "bash", "pid": 42}]))
        # Wrapped herdr JSON dict
        wrapped = {"result": {"process_info": pi}}
        self.assertEqual(fm_panes._normalize_fg("wB:p1", wrapped), (42, [{"name": "bash", "pid": 42}]))
        # Callable returning process_info dict
        self.assertEqual(fm_panes._normalize_fg("wB:p1", lambda pid: pi if pid == "wB:p1" else {}), (42, [{"name": "bash", "pid": 42}]))
        # omp_open_sessions accepts process_info dict without raising AttributeError
        self.assertIsNone(fm_panes.omp_open_sessions(pi))

    def test_detect_crash_reason_signals_and_enospc_combo(self):
        self.assertEqual(
            fm_panes.detect_crash_reason('bash: line 1: 2781234 Bus error (core dumped) "$_omp_private" "$@"\n$ '),
            "SIGBUS (Bus error)",
        )
        self.assertEqual(
            fm_panes.detect_crash_reason("OSError: [Errno 28] No space left on device\nBus error (core dumped)\n$ "),
            "SIGBUS (Bus error; ENOSPC)",
        )
        self.assertEqual(
            fm_panes.detect_crash_reason("\x1b[31mSegmentation fault (core dumped)\x1b[0m\n$ "),
            "SIGSEGV (Segmentation fault)",
        )
        self.assertEqual(
            fm_panes.detect_crash_reason("bash: line 4: 9912 Killed omp\n$ "),
            "SIGKILL / OOM (Killed)",
        )
        self.assertEqual(
            fm_panes.detect_crash_reason("Aborted (core dumped)\n$ "),
            "SIGABRT (Aborted)",
        )
        self.assertEqual(
            fm_panes.detect_crash_reason("ENOSPC: no space left on device, write\n$ "),
            "ENOSPC (No space left on device)",
        )
        # Bottom-up precedence: latest signal wins
        self.assertEqual(
            fm_panes.detect_crash_reason("Segmentation fault\n...later...\nBus error (core dumped)\n"),
            "SIGBUS (Bus error)",
        )
        # Ordinary prose mentioning "killed" mid-sentence does not false-trigger
        self.assertIsNone(fm_panes.detect_crash_reason("mutants killed: 2/2\nall tests passed\n"))
        self.assertIsNone(fm_panes.detect_crash_reason(""))

    def test_crashed_shell_pane_and_quiet_fast_path(self):
        now = 1_800_000_500.0
        with tempfile.TemporaryDirectory() as td:
            sp = _mk_session(
                td,
                "midtool",
                [{"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": [{"type": "toolCall"}]}}],
                mtime=now - 150,
            )
            pane = {
                "pane_id": "wB:p45B",
                "agent": "omp",
                "agent_status": "working",
                "terminal_title": "tools",
                "terminal_title_stripped": "tools",
                "agent_session": {"kind": "path", "value": sp},
            }
            pi = {"shell_pid": 500, "foreground_processes": [{"name": "bash", "pid": 500}]}

            # Crashed pane quiet >= 120s -> detected!
            hit = fm_panes.crashed_shell_pane(pane, fg=pi, now=now)
            self.assertIsNotNone(hit)
            self.assertEqual(hit["kind"], "crashed-shell")
            self.assertEqual(hit["staleStatus"], "working")
            self.assertFalse(hit["cleanExit"])
            self.assertEqual(hit["quietS"], 150)

            # Boundary: quiet == 119s MUST NOT trigger AND MUST NOT call fg()!
            fg_calls = []
            def spy_fg(pid):
                fg_calls.append(pid)
                return pi
            self.assertIsNone(fm_panes.crashed_shell_pane(pane, fg=spy_fg, now=now - 31))
            self.assertEqual(fg_calls, [], "fg() must not be called before quiet threshold")

            # Boundary: quiet == 120s triggers and calls fg once
            hit120 = fm_panes.crashed_shell_pane(pane, fg=spy_fg, now=now - 30)
            self.assertIsNotNone(hit120)
            self.assertEqual(fg_calls, ["wB:p45B"])

            # Healthy working pane with omp in foreground_processes -> None
            live_pi = {"shell_pid": 500, "foreground_processes": [{"name": "bash", "pid": 500}, {"name": "omp", "pid": 501}]}
            self.assertIsNone(fm_panes.crashed_shell_pane(pane, fg=live_pi, now=now))

            # Spinner in title -> None
            spin_pane = {**pane, "terminal_title": "π ⢰ Working"}
            self.assertIsNone(fm_panes.crashed_shell_pane(spin_pane, fg=pi, now=now))

            # Clean session_exit sets cleanExit=True
            sp_exit = _mk_session(
                td,
                "exited",
                [
                    {"type": "message", "message": {"role": "assistant", "stopReason": "stop", "content": [{"type": "text", "text": "done"}]}},
                    {"type": "custom", "customType": "session_exit"},
                ],
                mtime=now - 200,
            )
            exit_pane = {**pane, "agent_status": "done", "agent_session": {"kind": "path", "value": sp_exit}}
            hit_exit = fm_panes.crashed_shell_pane(exit_pane, fg=pi, now=now)
            self.assertIsNotNone(hit_exit)
            self.assertTrue(hit_exit["cleanExit"])

            # Missing session file falls back to spawn_ts_s, else started_at, else fail closed None
            no_sess = {**pane, "agent_session": None}
            self.assertIsNone(fm_panes.crashed_shell_pane(no_sess, fg=pi, now=now))
            self.assertIsNotNone(fm_panes.crashed_shell_pane(no_sess, fg=pi, now=now, spawn_ts_s=now - 180))
            self.assertIsNone(fm_panes.crashed_shell_pane(no_sess, fg=pi, now=now, spawn_ts_s=now - 60))

    def test_dead_pane_include_crashed_opt_in_and_single_fg_call(self):
        now = 1_800_000_500.0
        with tempfile.TemporaryDirectory() as td:
            sp = _mk_session(
                td,
                "sigbus",
                [{"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": [{"type": "toolCall"}]}}],
                mtime=now - 180,
            )
            pane = {
                "pane_id": "wB:p45H",
                "agent": "omp",
                "agent_status": "working",
                "terminal_title": "os-wt",
                "agent_session": {"kind": "path", "value": sp},
            }
            pi = {"shell_pid": 700, "foreground_processes": [{"name": "bash", "pid": 700}]}

            # Default include_crashed=False (fm-tabwatch safety): does NOT flag mid-tool zombie pane
            self.assertIsNone(fm_panes.dead_pane(pane, now=now, fg=lambda _p: pi))

            # include_crashed=True (fm-spawn slot release): flags crashed zombie pane in 1 fg call
            calls = []
            def counting_fg(pid):
                calls.append(pid)
                return pi
            why = fm_panes.dead_pane(pane, now=now, fg=counting_fg, include_crashed=True)
            self.assertIsNotNone(why)
            self.assertIn("crashed to bare shell", why)
            self.assertIn("Herdr status working", why)
            self.assertEqual(len(calls), 1)

            # Clean done exit is NOT flagged as crashed dead pane even with include_crashed=True
            sp_clean = _mk_session(
                td,
                "clean_done",
                [{"type": "custom", "customType": "session_exit"}],
                mtime=now - 180,
            )
            clean_pane = {**pane, "agent_status": "done", "agent_session": {"kind": "path", "value": sp_clean}}
            self.assertIsNone(fm_panes.dead_pane(clean_pane, now=now, fg=lambda _p: pi, include_crashed=True))

    def test_terminal_replay_limit_dead_pane_and_pane_working(self):
        now = 1_800_000_900.0
        with tempfile.TemporaryDirectory() as td:
            sp_replay = _mk_session(
                td,
                "replay_limit",
                [
                    {
                        "type": "message",
                        "message": {
                            "role": "assistant",
                            "stopReason": "error",
                            "provider": "antigravity-cli",
                            "model": "gemini-4-neon",
                            "errorMessage": "Antigravity CLI conversation replay is 304171 bytes, above the 150000-byte limit. Compact the conversation or start a new session.",
                        },
                    }
                ],
                mtime=now - 360,  # 6 min quiet (> 5 min TERMINAL_ERR_DEAD_QUIET_S)
            )
            blocked_pane = {
                "pane_id": "wB:p46J",
                "agent": "omp",
                "agent_status": "blocked",
                "terminal_title": "π > SIGNAL: Complete task",
                "agent_session": {"kind": "path", "value": sp_replay},
            }
            why = fm_panes.dead_pane(blocked_pane, now=now)
            self.assertIsNotNone(why, "replay-limit error blocked pane must be dead after 5 min")
            self.assertIn("conversation replay", why)
            self.assertFalse(fm_panes.pane_working(blocked_pane, now=now))

            # Under 5 min quiet -> not yet dead
            self.assertIsNone(fm_panes.dead_pane(blocked_pane, now=now - 200))

            # Sign-in / 401 auth errors are strictly excluded from fast terminal-error death
            sp_auth = _mk_session(
                td,
                "auth_err",
                [
                    {
                        "type": "message",
                        "message": {
                            "role": "assistant",
                            "stopReason": "error",
                            "errorMessage": "401 Unauthorized: prompt is too long auth sign-in required",
                        },
                    }
                ],
                mtime=now - 360,
            )
            auth_pane = {**blocked_pane, "agent_session": {"kind": "path", "value": sp_auth}}
            self.assertIsNone(fm_panes.dead_pane(auth_pane, now=now), "401 auth error must not trigger fast dead_pane")

            # Active working pane with no error -> pane_working True; done/idle -> False
            sp_ok = _mk_session(
                td,
                "working_ok",
                [{"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": [{"type": "toolCall"}]}}],
                mtime=now - 10,
            )
            work_pane = {**blocked_pane, "agent_status": "working", "agent_session": {"kind": "path", "value": sp_ok}}
            self.assertTrue(fm_panes.pane_working(work_pane, now=now))
            self.assertFalse(fm_panes.pane_working({**work_pane, "agent_status": "done"}, now=now))
            self.assertFalse(fm_panes.pane_working({**work_pane, "agent_status": "idle"}, now=now))
            # Dead working pane (replay-limit error + no spinner) -> pane_working False
            self.assertFalse(fm_panes.pane_working({**blocked_pane, "agent_status": "working"}, now=now))

    def test_turn1_e2big_and_generic_turn1_error_detection(self):
        now = 1_800_000_000.0
        with tempfile.TemporaryDirectory() as td:
            sp_e2big = _mk_session(
                td,
                "turn1_e2big",
                [
                    {"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": "do task"}]}},
                    {
                        "type": "message",
                        "message": {
                            "role": "assistant",
                            "content": [],
                            "provider": "antigravity-cli",
                            "model": "gemini-4-neon",
                            "stopReason": "error",
                            "errorMessage": "E2BIG: argument list too long, posix_spawn '/home/u/.omp/antigravity-cli/bin/1.5.30/agy'",
                        },
                    },
                ],
                mtime=now - 75,  # 75s quiet (> 60s TURN1_ERROR_QUIET_S)
            )
            hit = fm_panes.session_turn1_error(sp_e2big)
            self.assertIsNotNone(hit)
            self.assertEqual(hit["kind"], "e2big-agy")
            self.assertEqual(hit["fallbackModel"], fm_panes.ANTIGRAVITY_DISABLED_FALLBACK_MODEL)
            pane = {"pane_id": "wB:pE2", "agent": "omp", "agent_status": "working", "terminal_title": "os", "agent_session": {"kind": "path", "value": sp_e2big}}
            self.assertIsNotNone(fm_panes.dead_pane(pane, now=now))
            self.assertIsNone(fm_panes.dead_pane(pane, now=now - 30))  # 45s < 60s

            # Reverse-order E2BIG message (posix_spawn/argument list too long before E2BIG) also triggers e2big-agy
            sp_e2big_rev = _mk_session(
                td,
                "turn1_e2big_rev",
                [
                    {"type": "message", "message": {"role": "user", "content": "hi"}},
                    {
                        "type": "message",
                        "message": {
                            "role": "assistant",
                            "content": [],
                            "provider": "antigravity-cli",
                            "model": "gemini-4-neon",
                            "stopReason": "error",
                            "errorMessage": "posix_spawn '/home/u/.omp/antigravity-cli/bin/1.5.31/agy' failed: E2BIG",
                        },
                    },
                ],
                mtime=now - 75,
            )
            hit_rev = fm_panes.session_turn1_error(sp_e2big_rev)
            self.assertIsNotNone(hit_rev)
            self.assertEqual(hit_rev["kind"], "e2big-agy")

            # Generic non-transient turn-1 error -> turn1-error
            sp_gen = _mk_session(
                td,
                "turn1_gen",
                [
                    {"type": "message", "message": {"role": "user", "content": "hi"}},
                    {"type": "message", "message": {"role": "assistant", "content": [], "stopReason": "error", "errorMessage": "Invalid request payload schema"}},
                ],
                mtime=now - 75,
            )
            hit_gen = fm_panes.session_turn1_error(sp_gen)
            self.assertIsNotNone(hit_gen)
            self.assertEqual(hit_gen["kind"], "turn1-error")
            self.assertIsNone(hit_gen["fallbackModel"])

            # Transient 503 error on turn 1 is excluded so stall.ts 2-min auto-continue runs first
            sp_503 = _mk_session(
                td,
                "turn1_503",
                [
                    {"type": "message", "message": {"role": "user", "content": "hi"}},
                    {"type": "message", "message": {"role": "assistant", "content": [], "stopReason": "error", "errorMessage": "503 Service Unavailable overloaded"}},
                ],
                mtime=now - 75,
            )
            self.assertIsNone(fm_panes.session_turn1_error(sp_503))

            # Session with prior tool call is NOT a turn-1 error
            sp_tools = _mk_session(
                td,
                "turn2_err",
                [
                    {"type": "message", "message": {"role": "user", "content": "hi"}},
                    {"type": "message", "message": {"role": "assistant", "stopReason": "toolUse", "content": [{"type": "toolCall", "name": "bash"}]}},
                    {"type": "message", "message": {"role": "toolResult", "toolCallId": "1", "content": "ok"}},
                    {"type": "message", "message": {"role": "assistant", "content": [], "stopReason": "error", "errorMessage": "E2BIG: posix_spawn agy"}},
                ],
                mtime=now - 75,
            )
            self.assertIsNone(fm_panes.session_turn1_error(sp_tools))


if __name__ == "__main__":
    unittest.main()
