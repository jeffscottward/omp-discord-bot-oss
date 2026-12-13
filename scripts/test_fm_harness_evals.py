#!/usr/bin/env python3
"""Unit tests for scripts/fm-harness-evals using isolated fixtures."""

from __future__ import annotations

import datetime as dt
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPT_PATH = pathlib.Path(__file__).resolve().parent / "fm-harness-evals"


def load_module():
    loader = importlib.machinery.SourceFileLoader("fm_harness_evals", str(SCRIPT_PATH))
    spec = importlib.util.spec_from_loader("fm_harness_evals", loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def to_ms(date_str: str) -> int:
    d = dt.datetime.fromisoformat(date_str + "T12:00:00+00:00")
    return int(d.timestamp() * 1000)


def sha256_file(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class TestHarnessEvals(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = load_module()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)

        self.items_path = self.root / "items.json"
        self.spawned_path = self.root / "spawned.jsonl"
        self.spawn_log_path = self.root / "fm-spawn.log"
        self.ag_json_path = self.root / "autogrind.json"
        self.ag_log_path = self.root / "autogrind.log"

        items = {
            "updated": "2026-11-24T12:00:00Z",
            "items": [
                {
                    "id": "card-1",
                    "s": "done",
                    "doneAt": to_ms("2026-11-23"),
                    "receipt": "1001",
                    "n": "🧾 Receipt done: PR #10 merged (CI green); fresh-context review clean; fixed needs check and no receipt handling.",
                },
                {
                    "id": "card-2",
                    "s": "done",
                    "doneAt": to_ms("2026-11-22"),
                    "receipt": "1002",
                    "n": "🧾 Receipt done: CI failed first, re-ran CI green; 2 review/fix rounds.",
                },
                {
                    "id": "card-3",
                    "s": "partial",
                    "changed": to_ms("2026-11-21"),
                    "n": "job ended; no receipt; needs check",
                },
                {
                    "id": "card-4",
                    "s": "blocked",
                    "changed": to_ms("2026-11-12"),
                    "n": "timed out after 4 h cap",
                },
                {
                    "id": "card-5",
                    "s": "done",
                    "doneAt": to_ms("2026-11-11"),
                    "receipt": "1005",
                    "n": "🧾 Receipt done: pipeline green; 3 review rounds.",
                },
                {
                    "id": "card-planned-noise",
                    "s": "planned",
                    "changed": to_ms("2026-11-23"),
                    "n": "needs check later",
                },
            ],
        }
        self.items_path.write_text(json.dumps(items), encoding="utf-8")

        spawned_lines = [
            json.dumps({"tsMs": to_ms("2026-11-23"), "card": "card-1"}),
            json.dumps({"tsMs": to_ms("2026-11-22"), "card": "card-2"}),
            json.dumps({"tsMs": to_ms("2026-11-21"), "card": "card-3"}),
            json.dumps({"tsMs": to_ms("2026-11-20"), "card": "card-x"}),
            json.dumps({"tsMs": to_ms("2026-11-12"), "card": "card-4"}),
            json.dumps({"tsMs": to_ms("2026-11-11"), "card": "card-5"}),
        ]
        self.spawned_path.write_text("\n".join(spawned_lines) + "\n", encoding="utf-8")

        spawn_log_lines = [
            "2026-11-23 10:00:00 spawned card-1",
            "2026-11-22 10:00:00 REFUSED card-99: claim held",
            "2026-11-12 10:00:00 FAILED card-4: worktree error",
        ]
        self.spawn_log_path.write_text("\n".join(spawn_log_lines) + "\n", encoding="utf-8")

        ag_json = {
            "on": True,
            "skipped": [
                {"card": "a", "reason": "trading orders/arming"},
                {"card": "b", "reason": "trading orders/arming"},
                {"card": "c", "reason": "blocked by foo-card"},
                {"card": "d", "reason": "blocked by bar-card"},
                {"card": "e", "reason": "no repo (the card names no git repo)"},
                {"card": "f", "reason": "waits until 2026-12-01 (date in the card)"},
            ],
        }
        self.ag_json_path.write_text(json.dumps(ag_json), encoding="utf-8")

        ag_log_lines = [
            "2026-11-23 12:00:00 launched card-1 (planned, firstmate)",
            "2026-11-23 12:05:00 nothing to start",
        ]
        self.ag_log_path.write_text("\n".join(ag_log_lines) + "\n", encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_metrics_computation(self) -> None:
        data = self.mod.compute_evals(
            items_path=self.items_path,
            spawned_path=self.spawned_path,
            spawn_log_path=self.spawn_log_path,
            autogrind_json_path=self.ag_json_path,
            autogrind_log_path=self.ag_log_path,
            now_date=dt.date(2026, 11, 24),
            weeks=4,
        )

        # Rolling 7d (2026-11-18..2026-11-24): card-1 (done), card-2 (done), card-3 (partial/stalled)
        r7 = data["rolling_7d"]
        self.assertEqual(r7["done"], 2)
        self.assertEqual(r7["partial"], 1)
        self.assertEqual(r7["stalled"], 1)
        self.assertEqual(r7["spawns"], 4)
        self.assertEqual(r7["completion_rate_pct"], 66.7)
        self.assertEqual(r7["stall_rate_pct"], 33.3)
        self.assertEqual(r7["ci_recorded"], 2)
        self.assertEqual(r7["ci_first_pass"], 1)
        self.assertEqual(r7["first_pass_ci_pct"], 50.0)
        # card-1: review clean -> 1 round; card-2: 2 review/fix rounds -> avg 1.5
        self.assertEqual(r7["review_rounds_count"], 2)
        self.assertEqual(r7["avg_review_rounds"], 1.5)
        self.assertEqual(r7["spawn_refused"], 1)
        self.assertEqual(r7["ag_launched"], 1)

        # Rolling 30d: includes card-4 (blocked/stalled) and card-5 (done, CI green, 3 rounds)
        r30 = data["rolling_30d"]
        self.assertEqual(r30["done"], 3)
        self.assertEqual(r30["stalled"], 2)
        self.assertEqual(r30["ci_recorded"], 3)
        self.assertEqual(r30["ci_first_pass"], 2)
        self.assertEqual(r30["first_pass_ci_pct"], 66.7)
        self.assertEqual(r30["avg_review_rounds"], 2.0)

        # Normalized autogrind skips
        self.assertEqual(data["autogrind_skipped_total"], 6)
        skips = {s["reason"]: s["count"] for s in data["autogrind_top_skips"]}
        self.assertEqual(skips["trading orders/arming"], 2)
        self.assertEqual(skips["blocked by another card"], 2)
        self.assertEqual(skips["no repo configured"], 1)
        self.assertEqual(skips["time gate (future date)"], 1)

    def test_non_mutating_and_render(self) -> None:
        inputs = [
            self.items_path,
            self.spawned_path,
            self.spawn_log_path,
            self.ag_json_path,
            self.ag_log_path,
        ]
        before = {p: (sha256_file(p), p.stat().st_mtime_ns) for p in inputs}

        # Create mock report-page script
        mock_rp = self.root / "mock-report-page"
        mock_rp.write_text(
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "mkdir -p \"$3/$2\"\n"
            "cp \"$1\" \"$3/$2/index.html\"\n",
            encoding="utf-8",
        )
        mock_rp.chmod(mock_rp.stat().st_mode | stat.S_IEXEC)

        web_root = self.root / "web"
        res = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_PATH),
                "--items",
                str(self.items_path),
                "--spawned",
                str(self.spawned_path),
                "--spawn-log",
                str(self.spawn_log_path),
                "--autogrind-json",
                str(self.ag_json_path),
                "--autogrind-log",
                str(self.ag_log_path),
                "--now",
                "2026-11-24",
                "--weeks",
                "4",
                "--render",
                "--topic",
                "harness-evals",
                "--web-root",
                str(web_root),
                "--report-page-bin",
                str(mock_rp),
                "--json",
            ],
            capture_output=True,
            text=True,
            check=True,
        )

        # Verify inputs were untouched
        after = {p: (sha256_file(p), p.stat().st_mtime_ns) for p in inputs}
        self.assertEqual(before, after)

        # Verify JSON output and rendered report
        parsed = json.loads(res.stdout)
        self.assertEqual(parsed["as_of"], "2026-11-24")
        out_html = web_root / "harness-evals" / "index.html"
        self.assertTrue(out_html.exists())
        text = out_html.read_text(encoding="utf-8")
        self.assertIn("<svg", text)
        self.assertIn("#0f1117", text)
        self.assertIn("Weekly completion rate vs stall/timeout rate", text)
        self.assertIn("<details><summary>Method</summary>", text)



    def test_future_events_excluded_when_now_set(self) -> None:
        # Running with --now 2026-11-15 must exclude 2026-11-20..2026-11-23 records.
        data = self.mod.compute_evals(
            items_path=self.items_path,
            spawned_path=self.spawned_path,
            spawn_log_path=self.spawn_log_path,
            autogrind_json_path=self.ag_json_path,
            autogrind_log_path=self.ag_log_path,
            now_date=dt.date(2026, 11, 15),
            weeks=2,
        )
        self.assertEqual(data["all_time"]["done"], 1)  # only card-5
        self.assertEqual(data["all_time"]["blocked"], 1)  # only card-4
        self.assertEqual(data["all_time"]["spawns"], 2)  # only 11-11 and 11-12
        self.assertEqual(data["rolling_7d"]["done"], 1)
        self.assertEqual(data["rolling_7d"]["spawn_failed"], 1)
        self.assertEqual(data["rolling_7d"]["spawn_refused"], 0)

    def test_markdown_and_svg_escaping(self) -> None:
        ag_xss = {
            "on": True,
            "skipped": [
                {"card": "x", "reason": "<script>alert(1)</script> | bad\nline"},
            ],
        }
        self.ag_json_path.write_text(json.dumps(ag_xss), encoding="utf-8")
        data = self.mod.compute_evals(
            items_path=self.items_path,
            spawned_path=self.spawned_path,
            spawn_log_path=self.spawn_log_path,
            autogrind_json_path=self.ag_json_path,
            autogrind_log_path=self.ag_log_path,
            now_date=dt.date(2026, 11, 24),
            weeks=2,
        )
        md = self.mod.render_markdown(data)
        self.assertNotIn("<script>", md)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", md)
        self.assertIn(r"\|", md)

    def test_missing_input_files_handled_gracefully(self) -> None:
        missing = self.root / "does-not-exist"
        data = self.mod.compute_evals(
            items_path=missing,
            spawned_path=missing,
            spawn_log_path=missing,
            autogrind_json_path=missing,
            autogrind_log_path=missing,
            now_date=dt.date(2026, 11, 24),
            weeks=0,
        )
        self.assertEqual(len(data["weekly"]), 1)
        self.assertIsNone(data["rolling_7d"]["completion_rate_pct"])
        md = self.mod.render_markdown(data)
        self.assertIn("# Harness session evals", md)


    def test_token_and_routine_audit_deterministic(self) -> None:
        sdir = self.root / "sessions"
        (sdir / "stack-discord").mkdir(parents=True)
        (sdir / "firstmate").mkdir(parents=True)
        (sdir / "firstmate.old-12345").mkdir(parents=True)
        (sdir / "1450000001027604480").mkdir(parents=True)

        # Bloated Claude router (>= 180K)
        (sdir / "stack-discord" / "s1.jsonl").write_text(
            json.dumps({
                "type": "message",
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-5-5",
                    "usage": {"input": 100, "output": 200, "cacheRead": 240000, "cacheWrite": 1000, "cost": {"total": 1.25}},
                },
            }) + "\n",
            encoding="utf-8",
        )
        # Gemini router: cumulative cacheRead 3M, actual contextTokens 120K (< 180K -> NOT bloated!)
        (sdir / "firstmate" / "f1.jsonl").write_text(
            json.dumps({
                "type": "message",
                "message": {
                    "role": "assistant",
                    "model": "gemini-4-neon",
                    "usage": {"input": 100000, "output": 5000, "cacheRead": 3000000, "cacheWrite": 0, "contextTokens": 120000, "cost": {"total": 0.0}},
                },
            }) + "\n",
            encoding="utf-8",
        )
        # Archived .old-* dir MUST be skipped!
        (sdir / "firstmate.old-12345" / "old.jsonl").write_text(
            json.dumps({
                "type": "message",
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-5-5",
                    "usage": {"input": 10, "output": 10, "cacheRead": 900000, "cacheWrite": 0, "cost": {"total": 99.0}},
                },
            }) + "\n",
            encoding="utf-8",
        )
        # Non-router channel with > 180K context -> NOT in bloated_routers
        (sdir / "1450000001027604480" / "c1.jsonl").write_text(
            json.dumps({
                "type": "message",
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-5-5",
                    "usage": {"input": 100, "output": 100, "cacheRead": 250000, "cacheWrite": 0, "cost": {"total": 0.75}},
                },
            }) + "\n",
            encoding="utf-8",
        )
        rot_log = self.root / "session-rotations.jsonl"
        rot_log.write_text(
            json.dumps({"at": "2026-11-24T12:00:00Z", "key": "stack-discord", "prevUsed": 241100, "maxTokens": 180000}) + "\n",
            encoding="utf-8",
        )
        timers_file = self.root / "timers.json"
        timers_file.write_text(
            json.dumps([
                {"unit": "fm-tick.timer", "next": None, "last": 1795550000000000},
                {"unit": "old-oneshot.timer", "next": None, "last": 1794000000000000},
                {"unit": "active-hourly.timer", "next": 1795600000000000, "last": 1795500000000000},
            ]),
            encoding="utf-8",
        )

        data = self.mod.compute_evals(
            items_path=self.items_path,
            spawned_path=self.spawned_path,
            spawn_log_path=self.spawn_log_path,
            autogrind_json_path=self.ag_json_path,
            autogrind_log_path=self.ag_log_path,
            now_date=dt.date(2026, 11, 24),
            weeks=2,
            sessions_dir=sdir,
            rotations_log=rot_log,
            rotate_threshold=180_000,
            timers_json=timers_file,
            skip_host_timers=True,
        )
        ta = data["token_audit"]
        self.assertTrue(ta["available"])
        self.assertEqual(ta["sessions_scanned"], 3)  # .old-* excluded
        self.assertEqual(ta["rotation_count"], 1)
        self.assertAlmostEqual(ta["api_equiv_cost_usd"], 2.0, places=2)  # $99 archived excluded
        self.assertEqual([r["key"] for r in ta["bloated_routers"]], ["stack-discord"])

        ra = data["routine_audit"]
        self.assertTrue(ra["available"])
        self.assertEqual(ra["total_timers"], 3)
        self.assertEqual(ra["expired_oneshots_count"], 1)
        self.assertEqual(ra["expired_units"], ["old-oneshot.timer"])

        md = self.mod.render_markdown(data)
        self.assertIn("## Token Re-Read and Session Bloat Audit", md)
        self.assertIn("## Routine and Timer Hygiene", md)
        self.assertIn("old-oneshot.timer", md)

    def test_audit_timers_substate_elapsed_vs_running_and_waiting(self) -> None:
        units_file = self.root / "timer-units.json"
        units_file.write_text(
            json.dumps([
                {"unit": "fm-jobwatch.timer", "load": "loaded", "active": "active", "sub": "running"},
                {"unit": "land-lane.timer", "load": "loaded", "active": "active", "sub": "waiting"},
                {"unit": "old-oneshot.timer", "load": "loaded", "active": "active", "sub": "elapsed"},
                {"unit": "stopped-oneshot.timer", "load": "loaded", "active": "inactive", "sub": "dead"},
                {"unit": "missing-phantom.timer", "load": "not-found", "active": "inactive", "sub": "dead"},
            ]),
            encoding="utf-8",
        )
        ra = self.mod.audit_timers(timers_json=units_file, skip_host=True)
        self.assertTrue(ra["available"])
        self.assertEqual(ra["total_timers"], 4)
        self.assertEqual(ra["expired_oneshots_count"], 1)
        self.assertEqual(ra["expired_units"], ["old-oneshot.timer"])

    def test_hermetic_defaults_do_not_probe_host(self) -> None:
        data = self.mod.compute_evals(
            items_path=self.items_path,
            spawned_path=self.spawned_path,
            spawn_log_path=self.spawn_log_path,
            autogrind_json_path=self.ag_json_path,
            autogrind_log_path=self.ag_log_path,
            now_date=dt.date(2026, 11, 24),
            weeks=2,
        )
        self.assertFalse(data["token_audit"]["available"])
        self.assertFalse(data["routine_audit"]["available"])
        self.assertFalse(data["lead_curve"]["available"])
        self.assertNotIn("unreachable", data["routine_audit"])
        self.assertNotIn("## Routine and Timer Hygiene", self.mod.render_markdown(data))

    def test_unreachable_user_bus_renders_visible_gap(self) -> None:
        # Card harness-evals-host-render: a host probe that fails (isolated job, no user bus) shows a note, not silence.
        orig_run = self.mod.subprocess.run
        self.mod.subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a[0], 1, "", "Failed to connect to user scope bus")
        try:
            ra = self.mod.audit_timers(skip_host=False)
        finally:
            self.mod.subprocess.run = orig_run
        self.assertFalse(ra["available"])
        self.assertTrue(ra["unreachable"])
        md = self.mod.render_markdown({**self._minimal_data(), "routine_audit": ra})
        self.assertIn("## Routine and Timer Hygiene", md)
        self.assertIn("without the user systemd bus", md)

    def _minimal_data(self) -> dict:
        return self.mod.compute_evals(
            items_path=self.items_path,
            spawned_path=self.spawned_path,
            spawn_log_path=self.spawn_log_path,
            autogrind_json_path=self.ag_json_path,
            autogrind_log_path=self.ag_log_path,
            now_date=dt.date(2026, 11, 24),
            weeks=2,
        )


NOW = dt.date(2026, 11, 24)
NOW_EPOCH = dt.datetime(2026, 11, 24, 12, 0, tzinfo=dt.timezone.utc).timestamp()


def write_session(
    path: pathlib.Path,
    turns: list[tuple],
    first_user: str = "hello",
    start: float = NOW_EPOCH - 3600,
    mtime: float = NOW_EPOCH,
) -> None:
    """OMP-shaped JSONL. Each turn: (cost, context) or (cost, context, output_cost) or None for a zero-token row."""
    path.parent.mkdir(parents=True, exist_ok=True)
    iso = lambda ts: dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc).isoformat().replace("+00:00", "Z")
    lines = [
        json.dumps({"type": "session", "version": 3, "timestamp": iso(start), "cwd": "/x"}),
        json.dumps(
            {
                "type": "message",
                "timestamp": iso(start),
                "message": {"role": "user", "content": [{"type": "text", "text": first_user}]},
            },
            separators=(",", ":"),
        ),
    ]
    for i, turn in enumerate(turns):
        if turn is None:
            usage = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0}
        else:
            cost, ctx = turn[0], turn[1]
            out_cost = turn[2] if len(turn) > 2 else 0.0
            usage = {
                "input": 1,
                "output": 10,
                "cacheRead": max(0, ctx - 1),
                "cacheWrite": 0,
                "contextTokens": ctx,
                "cost": {"total": cost, "output": out_cost},
            }
        lines.append(
            json.dumps(
                {
                    "type": "message",
                    "timestamp": iso(start + 10 * (i + 1)),
                    "message": {"role": "assistant", "model": "claude-opus-5-5", "usage": usage},
                },
                separators=(",", ":"),
            )
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.utime(path, (mtime, mtime))


def step_curve() -> list[tuple[float, int]]:
    """30 turns: m(1)=30 (cold cache), m(2..25)=1, m(26..30)=10. Context grows 10K per turn."""
    costs = [30.0] + [1.0] * 24 + [10.0] * 5
    return [(c, 10_000 * (i + 1)) for i, c in enumerate(costs)]


class TestLeadCurve(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = load_module()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.routers = self.root / "bot-sessions"
        self.panes = self.root / "pane-sessions"
        self.routers.mkdir()
        self.panes.mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def curve(self, days: int = 30, rotations_log: pathlib.Path | None = None) -> dict:
        return self.mod.audit_lead_curve(self.routers, self.panes, NOW, days, rotations_log)

    def write_router_chain(self, n: int = 5) -> None:
        for i in range(n):
            first = "[Session auto-rotated: previous firstmate session reached 181K tokens" if i else "hi"
            write_session(
                self.routers / "firstmate" / f"2026-11-2{i}T00-00-00-000Z_x.jsonl",
                step_curve(),
                first_user=first,
                start=NOW_EPOCH - 86400 * (5 - i),
            )

    def test_step_curve_measures(self) -> None:
        self.write_router_chain()
        g = self.curve()["routers"]
        self.assertTrue(g["available"])
        self.assertEqual((g["sessions"], g["turns"], g["priced_turns"]), (5, 150, 150))
        self.assertAlmostEqual(g["cost_usd"], 520.0)
        best = g["best_handoff"]
        # (C(N)+0)/N: N=25 -> 54/25 = 2.16 (lowest from N=20); N=26 -> 64/26 = 2.46 (> 10 % above).
        self.assertEqual(best["turn"], 25)
        self.assertAlmostEqual(best["cost_per_turn_usd"], 2.16)
        self.assertEqual(best["near_best_turn"], 25)
        self.assertEqual(best["median_context"], 250_000)
        self.assertEqual(best["max_turn_considered"], 30)
        self.assertFalse(best["at_edge"])
        self.assertEqual(best["cohort_turn"], 25)
        # Threshold: baseline = median(m(1..20)) = 1; the window 17..26 has mean 1.9 > 1.5.
        self.assertEqual(g["threshold"], {"baseline_usd": 1.0, "limit_usd": 1.5, "turn": 26})
        # Cumulative: 104 per session; 52 reached at turn 23, 83.2 at turn 28.
        self.assertEqual(g["cumulative"], {"turn_at_50pct": 23.0, "turn_at_80pct": 28.0})
        self.assertEqual([(b["from_turn"], b["sessions"]) for b in g["curve"]], [(1, 5), (26, 5)])
        self.assertAlmostEqual(g["curve"][1]["mean_cost_usd"], 10.0)
        self.assertEqual(g["buckets"][0]["turns"], 150)
        self.assertEqual(g["past_marks"][0], {"turn": 200, "turns_pct": 0.0, "cost_pct": 0.0})
        ho = g["handoffs"]
        self.assertEqual(ho["count"], 4)
        self.assertAlmostEqual(ho["successor_first_turns_cost_usd"], 32.0)
        self.assertEqual(ho["note_cost_usd"], 0.0)
        self.assertFalse(ho["note_cost_is_estimate"])
        self.assertEqual(ho["predecessor_turns"], 30.0)
        self.assertTrue(g["overhead_measured"])
        bands = {b["from_context"]: b for b in g["context_curve"]}
        self.assertAlmostEqual(bands[260_000]["mean_cost_usd"], 10.0)

    def test_best_handoff_null_and_edge(self) -> None:
        for i in range(4):  # 4 sessions: under MIN_BEST_SESSIONS
            write_session(self.routers / "stack-x" / f"s{i}.jsonl", step_curve())
        self.assertIsNone(self.curve()["routers"]["best_handoff"])
        rising_down = [(30.0 - i, 1000) for i in range(25)]  # cost falls to the end: minimum at the last turn
        write_session(self.routers / "stack-x" / "s4.jsonl", rising_down)
        for i in range(5):
            write_session(self.routers / "stack-y" / f"d{i}.jsonl", rising_down)
        best = self.curve()["routers"]["best_handoff"]
        self.assertTrue(best["at_edge"])

    def test_tie_goes_to_smaller_n(self) -> None:
        for i in range(5):
            write_session(self.routers / "stack-t" / f"s{i}.jsonl", [(1.0, 1000)] * 30)
        self.assertEqual(self.curve()["routers"]["best_handoff"]["turn"], 20)

    def test_unpriced_and_zero_token_rows(self) -> None:
        write_session(self.panes / "-p" / "free.jsonl", [(0.0, 1000)] * 10)
        write_session(self.panes / "-p" / "mixed.jsonl", [(2.0, 1000), None, (0.0, 2000), (4.0, 3000)])
        g = self.curve()["panes"]
        self.assertEqual(g["unpriced_sessions"], 1)
        self.assertEqual(g["sessions"], 1)
        self.assertEqual(g["turns"], 4)  # zero-token and free rows keep their positions
        self.assertEqual(g["priced_turns"], 2)
        self.assertAlmostEqual(g["cost_usd"], 6.0)
        self.assertEqual(g["buckets"][0]["priced_turns"], 2)
        self.assertAlmostEqual(g["buckets"][0]["mean_cost_usd"], 3.0)

    def test_pane_handoff_pairing_and_note(self) -> None:
        write_session(
            self.panes / "-proj" / "a.jsonl",
            [(1.0, 1000, 0.1), (1.0, 1000, 0.5), (1.0, 1000, 0.2)],
            start=NOW_EPOCH - 7200,
        )
        write_session(
            self.panes / "-proj" / "b.jsonl",
            [(2.0, 1000), (3.0, 1000), (4.0, 1000), (9.0, 1000)],
            first_user="Read the Hand-Off note first",
            start=NOW_EPOCH - 600,
        )
        write_session(self.panes / "-other" / "c.jsonl", [(1.0, 1000)], first_user="handoff, but no earlier session")
        g = self.curve()["panes"]
        ho = g["handoffs"]
        self.assertEqual(ho["count"], 1)
        self.assertAlmostEqual(ho["successor_first_turns_cost_usd"], 9.0)
        self.assertAlmostEqual(ho["note_cost_usd"], 0.5)
        self.assertTrue(ho["note_cost_is_estimate"])
        self.assertEqual(ho["predecessor_turns"], 3.0)
        self.assertTrue(g["overhead_measured"])

    def test_no_pane_handoff_flags_overhead(self) -> None:
        write_session(self.panes / "-proj" / "a.jsonl", [(1.0, 1000)] * 3)
        g = self.curve()["panes"]
        self.assertEqual(g["handoffs"]["count"], 0)
        self.assertIsNone(g["handoffs"]["note_cost_usd"])
        self.assertFalse(g["overhead_measured"])

    def test_scope_window_and_bad_lines(self) -> None:
        write_session(self.routers / "firstmate" / "in.jsonl", [(1.0, 1000)])
        write_session(self.routers / "firstmate" / "old.jsonl", [(1.0, 1000)], mtime=NOW_EPOCH - 40 * 86400)
        write_session(self.routers / "firstmate" / "future.jsonl", [(1.0, 1000)], mtime=NOW_EPOCH + 3 * 86400)
        write_session(self.routers / "1450000001027604480" / "job.jsonl", [(1.0, 1000)])  # non-router channel
        write_session(self.routers / "firstmate.old-1" / "arch.jsonl", [(1.0, 1000)])  # archived folder
        write_session(self.panes / "-proj" / "sub" / "subagent.jsonl", [(1.0, 1000)])  # subagent transcript
        write_session(self.panes / "-proj" / "p.jsonl", [(1.0, 1000)])
        with (self.panes / "-proj" / "p.jsonl").open("a", encoding="utf-8") as fh:
            fh.write('{"usage": broken json\n')
        os.utime(self.panes / "-proj" / "p.jsonl", (NOW_EPOCH, NOW_EPOCH))
        lc = self.curve()
        self.assertEqual(lc["routers"]["sessions"], 1)
        self.assertEqual(lc["panes"]["sessions"], 1)
        self.assertEqual(lc["panes"]["turns"], 1)

    def test_missing_folder_and_rotation_regime(self) -> None:
        self.write_router_chain()
        rot = self.root / "session-rotations.jsonl"
        first_rot = dt.datetime.fromtimestamp(NOW_EPOCH - 86400 * 3, tz=dt.timezone.utc).isoformat()
        rot.write_text(json.dumps({"at": first_rot, "key": "firstmate"}) + "\n", encoding="utf-8")
        lc = self.mod.audit_lead_curve(self.routers, self.root / "missing", NOW, 30, rot)
        self.assertTrue(lc["available"])
        self.assertEqual(lc["panes"], {"available": False})
        self.assertEqual(lc["routers"]["segments_before_first_rotation"], 2)

    def test_output_has_no_names_or_text(self) -> None:
        write_session(
            self.routers / "stack-secretstack" / "2026-11-20T00-00-00-000Z_filesecret.jsonl",
            step_curve(),
            first_user="TOPSECRET words",
        )
        for i in range(5):
            write_session(
                self.panes / "-home-secretproj" / f"panefile{i}.jsonl",
                step_curve(),
                first_user="TOPSECRET handoff",
                start=NOW_EPOCH - 86400 * (5 - i),
            )
        lc = self.curve()
        md = "\n".join(self.mod.render_lead_curve_lines(lc))
        blob = json.dumps(lc) + md
        for needle in ("secretstack", "filesecret", "TOPSECRET", "secretproj", "panefile"):
            self.assertNotIn(needle, blob)
        self.assertIn("## Lead-session cost curve", md)
        self.assertIn("N*=25", md)
        self.assertIn("router rotation 180K", md)
        lc_off = dict(lc, rotate_threshold_tokens=0)
        md_off = "\n".join(self.mod.render_lead_curve_lines(lc_off))
        self.assertNotIn("router rotation 180K", md_off)
        self.assertIn("): off.", md_off)
        lc_none = dict(lc, rotate_threshold_tokens=None)
        md_none = "\n".join(self.mod.render_lead_curve_lines(lc_none))
        self.assertIn("router rotation 180K", md_none)
        self.assertIn("Mean cost per turn by context size", md)
        self.assertIn("<svg", md)

    def test_threshold_not_reached(self) -> None:
        for i in range(5):
            write_session(self.routers / "stack-f" / f"s{i}.jsonl", [(1.0, 1000)] * 40)
        g = self.curve()["routers"]
        self.assertEqual(g["threshold"]["turn"], None)
        self.assertEqual(g["threshold_safo"]["turn"], None)

    def test_unpriced_file_stays_in_handoff_chain(self) -> None:
        rot = "[Session auto-rotated: previous stack-c session reached 181K tokens"
        write_session(self.routers / "stack-c" / "2026-11-20T00_a.jsonl", [(1.0, 1000)] * 9, start=NOW_EPOCH - 9000)
        write_session(self.routers / "stack-c" / "2026-11-21T00_b.jsonl", [(0.0, 1000)] * 2, first_user=rot, start=NOW_EPOCH - 5000)
        write_session(self.routers / "stack-c" / "2026-11-22T00_c.jsonl", [(2.0, 1000)] * 4, first_user=rot, start=NOW_EPOCH - 1000)
        g = self.curve()["routers"]
        self.assertEqual(g["sessions"], 2)
        self.assertEqual(g["unpriced_sessions"], 1)
        ho = g["handoffs"]
        self.assertEqual(ho["count"], 2)  # (a, b) and (b, c): c is paired with the unpriced b, not with a
        self.assertEqual(ho["predecessor_turns"], 5.5)  # median of 9 and 2
        self.assertAlmostEqual(ho["successor_first_turns_cost_usd"], 6.0)  # only the priced successor c

    def test_failed_requests_take_no_position(self) -> None:
        path = self.panes / "-p" / "e.jsonl"
        write_session(path, [(1.0, 1000), (2.0, 2000)])
        failed = {
            "type": "message",
            "timestamp": "2026-11-24T11:00:00Z",
            "message": {"role": "assistant", "stopReason": "error", "usage": {"input": 5, "output": 0, "cost": {"total": 0.5}}},
        }
        with path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(failed) + "\n")
        os.utime(path, (NOW_EPOCH, NOW_EPOCH))
        g = self.curve()["panes"]
        self.assertEqual((g["turns"], g["priced_turns"]), (2, 2))
        self.assertAlmostEqual(g["cost_usd"], 3.0)

    def test_window_edges(self) -> None:
        start = dt.datetime(2026, 11, 18, tzinfo=dt.timezone.utc).timestamp()  # 7-day window starts here
        until = dt.datetime(2026, 11, 25, tzinfo=dt.timezone.utc).timestamp()
        write_session(self.panes / "-p" / "at_start.jsonl", [(1.0, 1000)], mtime=start)
        write_session(self.panes / "-p" / "before.jsonl", [(1.0, 1000)], mtime=start - 1)
        write_session(self.panes / "-p" / "at_until.jsonl", [(1.0, 1000)], mtime=until)
        self.assertEqual(self.curve(days=7)["panes"]["sessions"], 1)

    def test_empty_group_renders_one_line(self) -> None:
        write_session(self.panes / "-p" / "free.jsonl", [(0.0, 1000)])
        md = "\n".join(self.mod.render_lead_curve_lines(self.curve()))
        self.assertIn("No priced session in the window (1 without a priced turn).", md)
        self.assertNotIn("not reached", md)

    def test_near_best_and_cohort_on_rising_tail(self) -> None:
        def tail(k: int) -> float:  # cold first turn, then cost rising 0.05 per turn
            return 20.0 if k == 1 else 1.0 + 0.05 * (k - 2)

        for i in range(5):
            write_session(self.routers / "stack-r" / f"long{i}.jsonl", [(tail(k), 1000 * k) for k in range(1, 41)])
        for i in range(5):  # short flat sessions change the pooled curve at positions 1..22 only
            write_session(self.routers / "stack-r" / f"short{i}.jsonl", [(20.0, 1000)] + [(0.5, 1000 * k) for k in range(2, 23)])

        def argmin(curve: list[float], lo: int = 20) -> tuple[int, list[float]]:
            prof, run = [], 0.0
            for n, m in enumerate(curve, 1):
                run += m
                prof.append(run / n)
            best = min(range(lo, len(curve) + 1), key=lambda n: (prof[n - 1], n))
            return best, prof

        long_curve = [tail(k) for k in range(1, 41)]
        pooled = [(5 * tail(k) + 5 * (20.0 if k == 1 else 0.5)) / 10 if k <= 22 else tail(k) for k in range(1, 41)]
        exp_turn, prof = argmin(pooled)
        exp_near = max(n for n in range(exp_turn, 41) if prof[n - 1] <= 1.10 * prof[exp_turn - 1])
        exp_cohort, _ = argmin(long_curve)
        best = self.curve()["routers"]["best_handoff"]
        self.assertEqual(best["turn"], exp_turn)
        self.assertEqual(best["near_best_turn"], exp_near)
        self.assertGreater(best["near_best_turn"], best["turn"])
        self.assertEqual(best["near_best_median_context"], 1000 * exp_near)
        self.assertEqual(best["cohort_turn"], exp_cohort)
        self.assertNotEqual(best["cohort_turn"], best["turn"])
        self.assertEqual(best["cohort_sessions"], 5)

    def test_safo_threshold_differs_on_skewed_costs(self) -> None:
        for i, c in enumerate((1.0, 1.0, 4.0)):  # position means are 2; the pooled median is 1
            write_session(self.routers / "stack-s" / f"s{i}.jsonl", [(c, 1000)] * 40)
        g = self.curve()["routers"]
        self.assertIsNone(g["threshold"]["turn"])  # mean 2 never passes 1.5 x 2
        self.assertEqual(g["threshold_safo"]["turn"], 21)  # mean 2 passes 1.5 x 1 at once
        self.assertEqual(g["threshold_safo"]["baseline_usd"], 1.0)

    def test_zero_token_turns_set_start_and_end(self) -> None:
        path = self.panes / "-p" / "z.jsonl"
        write_session(path, [None, (1.0, 1000), None], start=NOW_EPOCH - 100)
        sess = self.mod.read_curve_session(path, "panes", NOW_EPOCH)
        self.assertEqual(sess.start, NOW_EPOCH - 90)  # first turn (zero-token) at start + 10 s
        self.assertEqual(sess.end, NOW_EPOCH - 70)  # last turn (zero-token) at start + 30 s

    def test_compute_evals_and_cli_flags(self) -> None:
        self.write_router_chain()
        missing = self.root / "none"
        res = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_PATH),
                "--items",
                str(missing),
                "--sessions-dir",
                str(self.routers),
                "--pane-sessions-dir",
                str(self.panes),
                "--curve-days",
                "7",
                "--rotate-threshold",
                "150000",
                "--now",
                NOW.isoformat(),
                "--json",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        lc = json.loads(res.stdout)["lead_curve"]
        self.assertEqual(lc["window_days"], 7)
        self.assertEqual(lc["rotate_threshold_tokens"], 150_000)
        self.assertEqual(lc["routers"]["best_handoff"]["turn"], 25)
        self.assertEqual(lc["panes"]["sessions"], 0)


if __name__ == "__main__":
    unittest.main()
