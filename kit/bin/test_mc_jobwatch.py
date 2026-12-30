#!/usr/bin/env python3
"""Unit tests for kit/bin/mc-jobwatch (30-second self-healing watcher)."""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))


def _load_jobwatch():
    path = os.path.join(HERE, "mc-jobwatch")
    loader = importlib.machinery.SourceFileLoader("mc_jobwatch_mod", path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


jw = _load_jobwatch()


class TestMcJobwatch(unittest.TestCase):
    def _mk_env(self, td: str):
        paths = {
            "spawned_path": os.path.join(td, "spawned.jsonl"),
            "spawn_log_path": os.path.join(td, "mc-spawn.log"),
            "state_path": os.path.join(td, "jobwatch-state.json"),
            "paused_path": os.path.join(td, "paused.json"),
            "agents_path": os.path.join(td, "agents.json"),
            "items_path": os.path.join(td, "items.json"),
            "receipts_dir": os.path.join(td, "receipts"),
            "worker_bin": "/opt/fake/mc-boat-worker",
            "herdr_bin": "herdr",
            "mc_bin": "mc",
            "boat_bin": "boat",
        }
        os.makedirs(paths["receipts_dir"], exist_ok=True)
        return paths

    def test_tab_thread_is_a_dedicated_channel(self):
        """Card desktop-medic: a permanent tab thread needs no mirror sync; a fallback thread still does."""
        row = {"machine": "rig", "paneId": "w1:p1", "tabId": "w1:t1", "channelId": "1450000001023410176", "threadOnly": True}
        self.assertEqual(jw._dedicated_channel_for_pane([row], "w1:p1", None), ("1450000001023410176", True))
        self.assertEqual(jw._dedicated_channel_for_pane([{**row, "tabThread": True}], "w1:p1", None), ("1450000001023410176", False))

    def test_paused_flag_skips_all_healing(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            with open(p["paused_path"], "w", encoding="utf-8") as f:
                f.write('{"reason":"test"}\n')
            res = jw.run_once(now_ms=1_800_000_000_000, **p)
            self.assertTrue(res["paused"])
            self.assertEqual(res["actions"], [])

    def test_w1_relaunch_stuck_boat_pane_respects_cap_and_guards(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_120_000
            spawn_ts = now - 100_000
            task_file = os.path.join(td, "t1.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write("# Task 1\n")

            rows = [
                {"tsMs": spawn_ts, "pane": "wB:p1", "tab": "wB:t1", "card": "c-stuck", "stack": "vertex", "label": "Stuck Boat", "mode": "boat", "boat_env": "omp-public", "task": task_file},
                {"tsMs": spawn_ts, "pane": "wB:p2", "tab": "wB:t2", "card": "c-focused", "stack": "vertex", "label": "Focused Boat", "mode": "boat", "boat_env": "omp-public", "task": task_file},
                {"tsMs": spawn_ts, "pane": "wB:p3", "tab": "wB:t3", "card": "c-running", "stack": "vertex", "label": "Active Boat", "mode": "boat", "boat_env": "omp-public", "task": task_file},
                {"tsMs": spawn_ts, "pane": "wB:p4", "tab": "wB:t4", "card": "c-receipt", "stack": "vertex", "label": "Done Boat", "mode": "boat", "boat_env": "omp-public", "task": task_file},
            ]
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "c-stuck", "s": "planned"}, {"id": "c-focused", "s": "planned"}, {"id": "c-running", "s": "running", "job": "wB:p3"}, {"id": "c-receipt", "s": "partial"}], f)
            with open(os.path.join(p["receipts_dir"], "c-receipt.json"), "w", encoding="utf-8") as f:
                json.dump({"tsMs": spawn_ts + 5000, "result": "failed"}, f)
            with open(p["agents_path"], "w", encoding="utf-8") as f:
                json.dump([{"paneId": "wB:p1", "channelId": "1450000001010827264", "machine": "rig"}], f)
            with open(p["spawn_log_path"], "w", encoding="utf-8") as f:
                f.write("channel: wB:p1 (Stuck Boat) -> 1450000001010827264: posted ok\n")

            cmds: list[list[str]] = []

            def fake_run(cmd, timeout=20.0):
                cmds.append(cmd)
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [
                        {"pane_id": "wB:p1", "focused": False},
                        {"pane_id": "wB:p2", "focused": True},
                        {"pane_id": "wB:p3", "focused": False},
                        {"pane_id": "wB:p4", "focused": False},
                    ]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "python3 mc-boat-worker --pane wB:p3\n", "")
                if cmd[:2] == ["boat", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"sandboxes":[]}', "")
                if cmd[0] == "journalctl":
                    jline = json.dumps({
                        "pane": "wB:p1",
                        "boat_worker": [
                            "/old/mc-boat-worker", "--env", "omp-public", "--name", "c-stuck--Stuck-Boat",
                            "--task", task_file, "--card", "c-stuck", "--stack", "vertex",
                            "--branch", "ws/stuck-boat-2",
                        ],
                    })
                    return subprocess.CompletedProcess(cmd, 0, jline + "\n", "")
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}), "")
                if cmd[:3] == ["herdr", "pane", "wait-output"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"result":{"matched":true}}', "")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            def fake_http(method, url, body=None, timeout=15.0):
                return 200, {"ok": True}

            # Attempt 1 relaunches ONLY wB:p1
            res1 = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=fake_http, **p)
            w1_acts = [a for a in res1["actions"] if a["rule"].startswith("W1")]
            self.assertEqual(len(w1_acts), 1)
            self.assertEqual(w1_acts[0]["pane"], "wB:p1")
            self.assertEqual(w1_acts[0]["attempt"], 1)
            self.assertTrue(any(c[:3] == ["mc", "field", "c-stuck"] for c in cmds))
            self.assertTrue(any(c[:3] == ["mc", "set", "c-stuck"] for c in cmds))
            # Relaunch sends short `bash <launcher.sh>` instead of raw long argv
            pane_runs = [c[4] for c in cmds if c[:3] == ["herdr", "pane", "run"] and not c[4].startswith("printf")]
            self.assertEqual(len(pane_runs), 1)
            self.assertTrue(pane_runs[0].startswith("bash ") and pane_runs[0].endswith("wB_p1.sh"))
            # Never calls herdr agent prompt
            self.assertFalse(any(c[:3] == ["herdr", "agent", "prompt"] for c in cmds))

            # Within 90s cooldown: no second relaunch
            res_cool = jw.run_once(now_ms=now + 30_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual([a for a in res_cool["actions"] if a["rule"].startswith("W1")], [])

            # After 95s: attempt 2
            res2 = jw.run_once(now_ms=now + 95_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual([a["attempt"] for a in res2["actions"] if a["rule"] == "W1-relaunch"], [2])

            # After cap hit: writes failed receipt once, then stops
            res3 = jw.run_once(now_ms=now + 200_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual([a["rule"] for a in res3["actions"] if a["rule"].startswith("W1")], ["W1-cap"])
            self.assertTrue(any(c[:4] == ["mc", "receipt", "c-stuck", "failed"] for c in cmds))
            res4 = jw.run_once(now_ms=now + 300_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual([a for a in res4["actions"] if a["rule"].startswith("W1")], [])

    def test_w1_leaves_the_pane_of_a_job_that_moved_off_boat(self):
        """Card boat-404-recurs: the worker already started the job again elsewhere (or queued it). A restart in the old
        pane made the queue drop the job, and the cap then filed a failed receipt."""
        for event, moved in (("start-moved", "c-moved"), ("login-moved", "c-moved"), ("billing-moved", "c-moved"), ("start-moved", None)):
            with self.subTest(event, card=moved), tempfile.TemporaryDirectory() as td:
                p, now = self._mk_env(td), 1_800_000_120_000
                argv = ["/old/mc-boat-worker", "--env", "omp-public", "--name", "n", "--task", "t.md"]
                with open(p["spawned_path"], "w", encoding="utf-8") as f:
                    for card, pane in ((moved, "wB:p1"), ("c-stuck", "wB:p2")):
                        f.write(json.dumps({"tsMs": now - 100_000, "pane": pane, "tab": pane, "card": card, "label": "x", "mode": "boat", "boat_worker": argv}) + "\n")
                with open(p["items_path"], "w", encoding="utf-8") as f:
                    json.dump([{"id": "c-moved", "s": "planned", "job": "wB:p1"}, {"id": "c-stuck", "s": "planned"}], f)
                with open(os.path.join(td, "boat-sandboxes.jsonl"), "wb") as f:  # a bad byte must not stop the whole run
                    f.write(b"\xff\n" + json.dumps({"tsMs": now - 60_000, "event": event, "card": moved, "pane": "wB:p1"}).encode() + b"\n")
                with open(p["state_path"], "w", encoding="utf-8") as f:  # the moved pane is at the cap: no failed receipt
                    json.dump({"boatRelaunch": {"wB:p1": {"count": 2, "at": now - 200_000, "failed": False}}}, f)
                cmds: list[list[str]] = []

                def fake_run(cmd, timeout=20.0):
                    cmds.append(cmd)
                    out = ""
                    if cmd[:3] == ["herdr", "pane", "list"]:
                        out = json.dumps({"result": {"panes": [{"pane_id": "wB:p1"}, {"pane_id": "wB:p2"}]}})
                    elif cmd[:2] == ["boat", "list"]:
                        out = '{"sandboxes":[]}'
                    elif cmd[:3] == ["herdr", "pane", "process-info"]:
                        out = json.dumps({"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}})
                    elif cmd[:3] == ["herdr", "pane", "wait-output"]:
                        out = '{"result":{"matched":true}}'
                    return subprocess.CompletedProcess(cmd, 0, out, "")

                res = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=lambda *a, **k: (200, {"ok": True}), **p)
                self.assertEqual([(a["rule"], a["card"]) for a in res["actions"] if a["rule"].startswith("W1")], [("W1-relaunch", "c-stuck")])
                self.assertFalse([c for c in cmds if c[0] == "mc" and "c-moved" in c])

    def test_w2_ensures_channel_posts_task_and_links_stack_thread_once(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_200_000
            spawn_ts = now - 150_000
            task_file = os.path.join(td, "t2.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write("# Fix channel healing\nDetails here.\n")
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "tsMs": spawn_ts, "pane": "wB:p9", "tab": "wB:t9", "card": "c-noch",
                    "stack": "vertex", "label": "Vertex job", "mode": "boat", "boat_env": "omp-public", "task": task_file,
                    "boat_worker": ["/old/mc-boat-worker", "--env", "omp-public", "--name", jw.mc_boat.sanitize_sandbox_name("Live SB", "c-live-sb"), "--task", task_file, "--branch", "ws/live-sb-2"],
                }) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "c-noch", "s": "running", "job": "wB:p9"}], f)
            with open(p["agents_path"], "w", encoding="utf-8") as f:
                json.dump([], f)
            with open(p["spawn_log_path"], "w", encoding="utf-8") as f:
                f.write("2026-11-22 channel: no mirrored channel for wB:p9 (Vertex job) within 120 s; posted in vertex\n")

            http_calls: list[tuple[str, str, dict | None]] = []

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [{"pane_id": "wB:p9", "focused": False}]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "python3 mc-boat-worker --pane wB:p9\n", "")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            def fake_http(method, url, body=None, timeout=15.0):
                http_calls.append((method, url, body))
                if url.endswith("/mirror/ensure"):
                    return 200, {"ok": True, "channelId": "1450000001023410176", "threadOnly": False, "synced": True, "pausedUntil": 0}
                if url.endswith("/health"):
                    return 200, {"stacks": [{"stack": "vertex", "threadId": "1450000000264241152"}]}
                if url.endswith("/post"):
                    return 200, {"id": "999"}
                return 404, {}

            res1 = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=fake_http, **p)
            rules = [a["rule"] for a in res1["actions"]]
            self.assertEqual(rules, ["W2a-ensure", "W2b-post"])
            self.assertTrue(res1["actions"][1]["stackNotified"])
            post_calls = [b for _, u, b in http_calls if u.endswith("/post")]
            self.assertEqual(len(post_calls), 2)
            self.assertEqual(post_calls[0]["channel"], "1450000001023410176")
            self.assertIn("healed channel", post_calls[0]["text"])
            self.assertEqual(post_calls[1]["channel"], "1450000000264241152")
            self.assertIn("- 💬 **Job:** <#1450000001023410176>", post_calls[1]["text"])
            self.assertIn("- **Card:** ⚓", post_calls[1]["text"])
            self.assertNotIn("⚓ item:", post_calls[1]["text"])
            self.assertNotIn("card `c-heal`", post_calls[1]["text"])
            # Second tick after agents.json now has the channel: NO duplicate posts
            with open(p["agents_path"], "w", encoding="utf-8") as f:
                json.dump([{"paneId": "wB:p9", "channelId": "1450000001023410176", "machine": "rig"}], f)
            http_calls.clear()
            res2 = jw.run_once(now_ms=now + 30_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual(res2["actions"], [])
            self.assertEqual(http_calls, [])

    def test_w2_respects_discord_rate_limit_paused_until(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_200_000
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "tsMs": now - 60_000, "pane": "wB:p8", "tab": "wB:t8", "card": "c-rl",
                    "stack": "vertex", "label": "RL Job", "mode": "boat", "boat_env": "omp-public",
                }) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "c-rl", "s": "running", "job": "wB:p8"}], f)
            with open(p["agents_path"], "w", encoding="utf-8") as f:
                json.dump([], f)

            ensures = 0

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [{"pane_id": "wB:p8", "focused": False}]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "python3 mc-boat-worker --pane wB:p8\n", "")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            def fake_http(method, url, body=None, timeout=15.0):
                nonlocal ensures
                if url.endswith("/mirror/ensure"):
                    ensures += 1
                    return 200, {"ok": False, "channelId": None, "threadOnly": False, "synced": False, "pausedUntil": now + 600_000}
                return 200, {}

            jw.run_once(now_ms=now, run_fn=fake_run, http_fn=fake_http, **p)
            jw.run_once(now_ms=now + 120_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual(ensures, 1)

    def test_w3_requeues_stranded_partial_cards_skips_owner_gates(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_300_000
            items = [
                {"id": "c-stranded", "s": "partial", "n": "resumed [job ended; no receipt; needs check]"},
                {"id": "c-gated", "s": "partial", "risk": "orders", "n": "resumed [job ended; no receipt; needs check]"},
                {"id": "c-paused", "s": "partial", "n": "⏹️ Paused [job ended; no receipt; needs check]"},
                {"id": "c-asked", "s": "partial", "q": "https://discord.com/channels/1/2/3", "n": "[job ended; no receipt; needs check]"},
                {"id": "c-blocked", "s": "partial", "blockedBy": ["c-open-dep"], "n": "[job ended; no receipt; needs check]"},
                {"id": "c-open-dep", "s": "planned"},
            ]
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump(items, f)

            mc_cmds: list[list[str]] = []

            def fake_run(cmd, timeout=20.0):
                if cmd[0] == "mc":
                    mc_cmds.append(cmd)
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"result":{"panes":[]}}', "")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            res1 = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual([a["card"] for a in res1["actions"]], ["c-stranded"])
            self.assertEqual(mc_cmds[0][:4], ["mc", "set", "c-stranded", "planned"])

            # Cap at 2 per 6 hours
            res2 = jw.run_once(now_ms=now + 60_000, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual(len(res2["actions"]), 1)
            res3 = jw.run_once(now_ms=now + 120_000, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual(res3["actions"], [])


    def test_w1_skips_when_sandbox_exists_or_boat_list_fails(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_120_000
            task_file = os.path.join(td, "t1.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write("# Task\n")
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "tsMs": now - 100_000, "pane": "wB:p5", "tab": "wB:t5", "card": "c-live-sb",
                    "stack": "vertex", "label": "Live SB", "mode": "boat", "boat_env": "omp-public", "task": task_file,
                    "boat_worker": ["/old/mc-boat-worker", "--env", "omp-public", "--name", jw.mc_boat.sanitize_sandbox_name("Live SB", "c-live-sb"), "--task", task_file, "--branch", "ws/live-sb-2"],
                }) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "c-live-sb", "s": "planned"}], f)

            sb_name = jw.mc_boat.sanitize_sandbox_name("Live SB", "c-live-sb")

            def mk_run(boat_rc, boat_out):
                def _run(cmd, timeout=20.0):
                    if cmd[:3] == ["herdr", "pane", "list"]:
                        return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [{"pane_id": "wB:p5", "focused": False}]}}), "")
                    if cmd[:2] == ["ps", "-eo"]:
                        return subprocess.CompletedProcess(cmd, 0, "", "")
                    if cmd[:3] == ["herdr", "pane", "process-info"]:
                        return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}), "")
                    if cmd[:2] == ["boat", "list"]:
                        return subprocess.CompletedProcess(cmd, boat_rc, boat_out, "")
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                return _run

            # Existing sandbox -> skipped, never relaunched
            res_exist = jw.run_once(
                now_ms=now,
                run_fn=mk_run(0, json.dumps({"sandboxes": [{"id": "bx_existing1", "name": sb_name}]})),
                http_fn=lambda *a, **kw: (200, {}),
                **p,
            )
            self.assertEqual([a["rule"] for a in res_exist["actions"]], ["W1-skip-existing-sandbox"])

            # `boat list` error -> fail closed, never relaunched
            res_err = jw.run_once(
                now_ms=now,
                run_fn=mk_run(1, ""),
                http_fn=lambda *a, **kw: (200, {}),
                **p,
            )
            self.assertEqual([a["rule"] for a in res_err["actions"]], ["W1-skip-boat-list-err"])


    def test_w1_skips_owner_stopped_paused_partial_and_failed_cards(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_120_000
            task_file = os.path.join(td, "t.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write("# T\n")
            rows = [
                {"tsMs": now - 100_000, "pane": "wB:p10", "tab": "wB:t10", "card": "c-stop", "stack": "vertex", "label": "Stop", "mode": "boat", "boat_env": "omp-public", "task": task_file},
                {"tsMs": now - 100_000, "pane": "wB:p11", "tab": "wB:t11", "card": "c-partial", "stack": "vertex", "label": "Part", "mode": "boat", "boat_env": "omp-public", "task": task_file},
                {"tsMs": now - 100_000, "pane": "wB:p12", "tab": "wB:t12", "card": "c-failed", "stack": "vertex", "label": "Fail", "mode": "boat", "boat_env": "omp-public", "task": task_file},
                {"tsMs": now - 100_000, "pane": "wB:p13", "tab": "wB:t13", "card": "c-gated", "stack": "vertex", "label": "Gate", "mode": "boat", "boat_env": "omp-public", "task": task_file},
            ]
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([
                    {"id": "c-stop", "s": "running", "job": "wB:p10", "n": "⏹️ Stopped by owner"},
                    {"id": "c-partial", "s": "partial", "n": "needs check"},
                    {"id": "c-failed", "s": "failed", "n": "failed"},
                    {"id": "c-gated", "s": "planned", "risk": "orders"},
                ], f)

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [
                        {"pane_id": f"wB:p{i}", "focused": False} for i in (10, 11, 12, 13)
                    ]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}), "")
                if cmd[:2] == ["boat", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"sandboxes":[]}', "")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            res = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual([a for a in res["actions"] if a["rule"].startswith("W1")], [])

    def test_w1_shell_not_ready_and_pane_run_error_consume_retry_budget(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_120_000
            task_file = os.path.join(td, "t.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write("# T\n")
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "tsMs": now - 100_000, "pane": "wB:p20", "tab": "wB:t20", "card": "c-err",
                    "stack": "vertex", "label": "Err", "mode": "boat", "boat_env": "omp-public", "task": task_file,
                    "boat_worker": ["/old/mc-boat-worker", "--env", "omp-public", "--name", "c-err--Err", "--task", task_file, "--branch", "ws/c-err-2"],
                }) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "c-err", "s": "planned"}], f)

            mode = {"wait_ok": False}
            launched: list[list[str]] = []

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [{"pane_id": "wB:p20", "focused": False}]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}), "")
                if cmd[:2] == ["boat", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"sandboxes":[]}', "")
                if cmd[:3] == ["herdr", "pane", "wait-output"]:
                    return subprocess.CompletedProcess(cmd, 0 if mode["wait_ok"] else 1, '{"result":{"matched":true}}' if mode["wait_ok"] else "", "")
                if cmd[:3] == ["herdr", "pane", "run"] and not cmd[4].startswith("printf"):
                    launched.append(cmd)
                    return subprocess.CompletedProcess(cmd, 1, "", "pane run failed")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            # Attempt 1: handshake fails -> does NOT run bash launcher, consumes attempt 1 & enforces cooldown
            r1 = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual([a["rule"] for a in r1["actions"] if a["rule"].startswith("W1")], ["W1-shell-not-ready"])
            self.assertEqual(launched, [])

            # Inside 90s cooldown -> skipped
            r_cool = jw.run_once(now_ms=now + 30_000, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual([a for a in r_cool["actions"] if a["rule"].startswith("W1")], [])

            # Attempt 2: handshake passes, pane run fails -> consumes attempt 2
            mode["wait_ok"] = True
            r2 = jw.run_once(now_ms=now + 95_000, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual([a["rule"] for a in r2["actions"] if a["rule"].startswith("W1")], ["W1-err"])
            self.assertEqual(len(launched), 1)

            # Attempt 3: cap reached -> writes failed receipt
            r3 = jw.run_once(now_ms=now + 200_000, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual([a["rule"] for a in r3["actions"] if a["rule"].startswith("W1")], ["W1-cap"])

    def test_w2b_does_not_duplicate_post_on_timeout_and_cools_down_on_500(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_200_000
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "tsMs": now - 150_000, "pane": "wB:p30", "tab": "wB:t30", "card": "c-to",
                    "stack": "vertex", "label": "TO", "mode": "boat", "boat_env": "omp-public",
                }) + "\n")
                f.write(json.dumps({
                    "tsMs": now - 150_000, "pane": "wB:p31", "tab": "wB:t31", "card": "c-500",
                    "stack": "vertex", "label": "E500", "mode": "boat", "boat_env": "omp-public",
                }) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "c-to", "s": "running", "job": "wB:p30"}, {"id": "c-500", "s": "running", "job": "wB:p31"}], f)
            with open(p["agents_path"], "w", encoding="utf-8") as f:
                json.dump([
                    {"paneId": "wB:p30", "channelId": "1450000001015021568", "machine": "rig"},
                    {"paneId": "wB:p31", "channelId": "1450000001019215872", "machine": "rig"},
                ], f)

            posts: list[str] = []

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [
                        {"pane_id": "wB:p30", "focused": False}, {"pane_id": "wB:p31", "focused": False}
                    ]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "python3 mc-boat-worker --pane wB:p30\npython3 mc-boat-worker --pane wB:p31\n", "")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            def fake_http(method, url, body=None, timeout=15.0):
                ch = (body or {}).get("channel", "")
                posts.append(ch)
                return (0, {"error": "timed out"}) if ch.endswith("330") else (500, {"error": "boom"})

            r1 = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual(sorted(a["rule"] for a in r1["actions"]), ["W2b-err", "W2b-timeout"])
            self.assertEqual(len(posts), 2)

            # 30s later: NEITHER retries (timeout treated as maybe-posted; 500 in 300s cooldown)
            r2 = jw.run_once(now_ms=now + 30_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual(r2["actions"], [])
            self.assertEqual(len(posts), 2)

            # After 305s: ONLY the 500 channel retries; timeout channel stays settled
            r3 = jw.run_once(now_ms=now + 305_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual([a["pane"] for a in r3["actions"]], ["wB:p31"])

    def test_default_run_handles_timeout_and_missing_binary(self):
        r_miss = jw._default_run(["/nonexistent-binary-for-jobwatch-test"])
        self.assertEqual(r_miss.returncode, 124)
        r_to = jw._default_run(["python3", "-c", "import time; time.sleep(5)"], timeout=0.05)
        self.assertEqual(r_to.returncode, 124)


    def test_default_http_json_returns_minus_one_on_connection_refused_and_w2b_retries(self):
        import socket
        # Bind an ephemeral port and close it immediately so connect() refuses reliably
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        code, _ = jw._default_http_json("GET", f"http://127.0.0.1:{port}/health", timeout=1.0)
        self.assertEqual(code, -1)

        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_200_000
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "tsMs": now - 150_000, "pane": "wB:p40", "tab": "wB:t40", "card": "c-refused",
                    "stack": "vertex", "label": "Refused", "mode": "boat", "boat_env": "omp-public",
                }) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "c-refused", "s": "running", "job": "wB:p40"}], f)
            with open(p["agents_path"], "w", encoding="utf-8") as f:
                json.dump([{"paneId": "wB:p40", "channelId": "1450000001027604480", "machine": "rig"}], f)

            calls = 0

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [{"pane_id": "wB:p40", "focused": False}]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "python3 mc-boat-worker --pane wB:p40\n", "")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            def fake_http(method, url, body=None, timeout=15.0):
                nonlocal calls
                calls += 1
                return (-1, {"error": "connection refused"}) if calls == 1 else (200, {"id": "ok"})

            r1 = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual([a["rule"] for a in r1["actions"]], ["W2b-err"])
            r2 = jw.run_once(now_ms=now + 305_000, run_fn=fake_run, http_fn=fake_http, **p)
            self.assertEqual([a["rule"] for a in r2["actions"]], ["W2b-post"])


    def test_w1_uses_exact_suffixed_branch_from_journal_and_skips_when_missing(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_120_000
            task_file = os.path.join(td, "t.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write("# Task\n")
            # Note: card id is "vertex-stock-pc-tile-oi-dashes", whose rebuilt slug would differ from "ws/put-call-oi-tile-shows-a-2"
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "tsMs": now - 100_000, "pane": "wB:p50", "tab": "wB:t50", "card": "vertex-stock-pc-tile-oi-dashes",
                    "stack": "vertex", "label": "Put/call OI tile shows a", "mode": "boat", "boat_env": "omp-public", "task": task_file,
                }) + "\n")
                f.write(json.dumps({
                    "tsMs": now - 100_000, "pane": "wB:p51", "tab": "wB:t51", "card": "c-no-argv",
                    "stack": "vertex", "label": "No Argv", "mode": "boat", "boat_env": "omp-public", "task": task_file,
                }) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "vertex-stock-pc-tile-oi-dashes", "s": "planned"}, {"id": "c-no-argv", "s": "planned"}], f)

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [
                        {"pane_id": "wB:p50", "focused": False}, {"pane_id": "wB:p51", "focused": False}
                    ]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}), "")
                if cmd[:2] == ["boat", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"sandboxes":[]}', "")
                if cmd[0] == "journalctl":
                    jline = json.dumps({
                        "pane": "wB:p50",
                        "boat_worker": [
                            "/old/mc-boat-worker", "--env", "omp-public", "--name", "vertex-stock-pc-tile-oi-dashes--Put-call-OI",
                            "--task", task_file, "--card", "vertex-stock-pc-tile-oi-dashes", "--stack", "vertex",
                            "--repo-slug", "owner/vertex-research-public",
                            "--base-branch", "vertex/rebuild-darkfactory-20260921",
                            "--branch", "ws/put-call-oi-tile-shows-a-2",
                        ],
                    })
                    return subprocess.CompletedProcess(cmd, 0, jline + "\n", "")
                if cmd[:3] == ["herdr", "pane", "wait-output"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"result":{"matched":true}}', "")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            res = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            w1 = {a["pane"]: a["rule"] for a in res["actions"] if a["rule"].startswith("W1")}
            self.assertEqual(w1, {"wB:p50": "W1-relaunch", "wB:p51": "W1-skip-no-argv"})
            # Launcher script for wB:p50 MUST contain the exact suffixed branch from journal, NOT a rebuilt slug
            launcher = os.path.join(td, "boat-launch", "wB_p50.sh")
            ltxt = open(launcher, encoding="utf-8").read()
            self.assertIn("--branch ws/put-call-oi-tile-shows-a-2", ltxt)
            self.assertIn("/opt/fake/mc-boat-worker", ltxt)
            self.assertNotIn("ws/vertex-stock-pc-tile-oi-dashes", ltxt)

    def test_w1_heals_r8_demoted_partial_card_with_live_job_pane_and_skips_guarded_partials(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 1_800_000_120_000
            task_file = os.path.join(td, "t.md")
            with open(task_file, "w", encoding="utf-8") as f:
                f.write("# T\n")
            def _row(pane, card):
                return {
                    "tsMs": now - 100_000, "pane": pane, "tab": "t-" + pane, "card": card,
                    "stack": "vertex", "label": card, "mode": "boat", "boat_env": "omp-public",
                    "task": task_file,
                    "boat_worker": ["/opt/fake/mc-boat-worker", "--env", "omp-public", "--name", card, "--task", task_file, "--card", card],
                }
            rows = [
                _row("wB:p60", "c-r8-ok"),
                _row("wB:p61", "c-r8-other-job"),
                _row("wB:p62", "c-r8-owner-act"),
                _row("wB:p63", "c-r8-blocked"),
                _row("wB:p64", "c-r8-stopped"),
                _row("wB:p65", "c-plain-partial-job"),
            ]
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([
                    {"id": "c-r8-ok", "s": "partial", "job": "wB:p60", "n": "working [job stopped; no receipt; needs check]"},
                    {"id": "c-r8-other-job", "s": "partial", "job": "wB:p99", "n": "[job stopped; no receipt; needs check]"},
                    {"id": "c-r8-owner-act", "s": "partial", "job": "wB:p62", "action": "Check PR", "n": "[job stopped; no receipt; needs check]"},
                    {"id": "c-r8-blocked", "s": "partial", "job": "wB:p63", "blockedBy": "c-open-dep", "n": "[job stopped; no receipt; needs check]"},
                    {"id": "c-r8-stopped", "s": "partial", "job": "wB:p64", "n": "⏹️ Stopped by owner [job stopped; no receipt; needs check]"},
                    {"id": "c-plain-partial-job", "s": "partial", "job": "wB:p65", "n": "needs check"},
                    {"id": "c-open-dep", "s": "running"},
                    {"id": "c-w3-str-blk", "s": "partial", "blockedBy": "c-open-dep", "n": "[job ended; no receipt; needs check]"},
                ], f)

            mc_cmds: list[list[str]] = []

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [
                        {"pane_id": f"wB:p{i}", "focused": False} for i in range(60, 66)
                    ]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}), "")
                if cmd[:2] == ["boat", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"sandboxes":[]}', "")
                if cmd[:3] == ["herdr", "pane", "wait-output"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"result":{"matched":true}}', "")
                if cmd[:1] == ["mc"]:
                    mc_cmds.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, "", "")

            res = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            w1 = [a for a in res["actions"] if a["rule"].startswith("W1")]
            w3 = [a for a in res["actions"] if a["rule"].startswith("W3")]
            self.assertEqual([(a["rule"], a["pane"], a["card"]) for a in w1], [("W1-relaunch", "wB:p60", "c-r8-ok")])
            set_cmd = [c for c in mc_cmds if c[:4] == ["mc", "set", "c-r8-ok", "running"]]
            self.assertTrue(set_cmd, mc_cmds)
            self.assertEqual(set_cmd[0][-2:], ["--from", "partial"], set_cmd[0])
            self.assertEqual(w3, [], "W3 must also skip string-typed blockedBy with open dep")

    def test_w1_passes_from_guard_and_skips_pause_emoji_marker(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 2_000_000_000_000
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump(
                    [
                        {"id": "c-plan", "s": "planned", "job": "wB:p70"},
                        {"id": "c-pause-emoji", "s": "running", "job": "wB:p71", "n": "⏸️ holding for review"},
                    ],
                    f,
                )
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                for pane, card in [("wB:p70", "c-plan"), ("wB:p71", "c-pause-emoji")]:
                    f.write(
                        json.dumps(
                            {
                                "tsMs": now - 120_000,
                                "pane": pane,
                                "mode": "boat",
                                "card": card,
                                "label": card,
                                "boat_worker": ["mc-boat-worker", "--env", "omp-public", "--name", card, "--pane", pane, "--card", card],
                            }
                        )
                        + "\n"
                    )

            mc_cmds = []

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        json.dumps({"result": {"panes": [{"pane_id": "wB:p70", "focused": False}, {"pane_id": "wB:p71", "focused": False}]}}),
                        "",
                    )
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    return subprocess.CompletedProcess(
                        cmd, 0, json.dumps({"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}), ""
                    )
                if cmd[:2] == ["boat", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"sandboxes":[]}', "")
                if cmd[:3] == ["herdr", "pane", "wait-output"]:
                    return subprocess.CompletedProcess(cmd, 0, '{"result":{"matched":true}}', "")
                if cmd[:1] == ["mc"]:
                    mc_cmds.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, "", "")

            res = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            w1 = [a for a in res["actions"] if a["rule"].startswith("W1")]
            self.assertEqual([(a["rule"], a["pane"], a["card"]) for a in w1], [("W1-relaunch", "wB:p70", "c-plan")])
            set_cmd = [c for c in mc_cmds if c[:4] == ["mc", "set", "c-plan", "running"]]
            self.assertTrue(set_cmd, mc_cmds)
            self.assertEqual(set_cmd[0][-2:], ["--from", "planned"], set_cmd[0])

    def test_w1_rejects_subshell_and_state_write_falls_back_to_tmpfs(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._mk_env(td)
            now = 2_000_000_000_000
            with open(p["items_path"], "w", encoding="utf-8") as f:
                json.dump([{"id": "c-sub", "s": "running", "job": "wB:p80"}], f)
            with open(p["spawned_path"], "w", encoding="utf-8") as f:
                f.write(
                    json.dumps(
                        {
                            "tsMs": now - 120_000,
                            "pane": "wB:p80",
                            "mode": "boat",
                            "card": "c-sub",
                            "label": "c-sub",
                            "boat_worker": ["mc-boat-worker", "--env", "omp-public", "--name", "c-sub", "--pane", "wB:p80"],
                        }
                    )
                    + "\n"
                )

            def fake_run(cmd, timeout=20.0):
                if cmd[:3] == ["herdr", "pane", "list"]:
                    return subprocess.CompletedProcess(cmd, 0, json.dumps({"result": {"panes": [{"pane_id": "wB:p80", "focused": False}]}}), "")
                if cmd[:2] == ["ps", "-eo"]:
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[:3] == ["herdr", "pane", "process-info"]:
                    # Subshell running `bash -c ...` with pid != shell_pid must NOT be treated as idle shell!
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        json.dumps({"result": {"process_info": {"shell_pid": 100, "foreground_processes": [{"name": "bash", "pid": 200, "argv": ["bash", "-c", "sleep 60"]}]}}}),
                        "",
                    )
                return subprocess.CompletedProcess(cmd, 0, "", "")

            res = jw.run_once(now_ms=now, run_fn=fake_run, http_fn=lambda *a, **kw: (200, {}), **p)
            self.assertEqual([a for a in res["actions"] if a["rule"].startswith("W1")], [])

            # ENOSPC fallback: unwritable primary state path falls back to XDG_RUNTIME_DIR tmpfs
            rt_dir = os.path.join(td, "runtime")
            os.makedirs(rt_dir, exist_ok=True)
            old_rt = os.environ.get("XDG_RUNTIME_DIR")
            os.environ["XDG_RUNTIME_DIR"] = rt_dir
            try:
                # Point primary path under a regular file so makedirs/open raises OSError (simulating ENOSPC)
                blocker = os.path.join(td, "not-a-dir")
                with open(blocker, "w", encoding="utf-8") as fh:
                    fh.write("x")
                bad_state = os.path.join(blocker, "jobwatch-state.json")
                saved = jw._save_json_atomic(bad_state, {"requeued": {"c1": [now]}})
                self.assertTrue(saved)
                loaded = jw._load_state(bad_state)
                self.assertEqual(loaded, {"requeued": {"c1": [now]}})
                # Another directory using the same basename must NOT read bad_state's fallback
                other_dir = os.path.join(td, "other")
                os.makedirs(other_dir, exist_ok=True)
                other_state = os.path.join(other_dir, "jobwatch-state.json")
                self.assertNotEqual(jw._runtime_fallback_path(bad_state), jw._runtime_fallback_path(other_state))
                self.assertEqual(jw._load_state(other_state), {})
            finally:
                if old_rt is None:
                    os.environ.pop("XDG_RUNTIME_DIR", None)
                else:
                    os.environ["XDG_RUNTIME_DIR"] = old_rt


if __name__ == "__main__":
    unittest.main()
