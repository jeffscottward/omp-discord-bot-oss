#!/usr/bin/env python3
"""Unit tests for card autogrind-auto-resume-blocked:
- Strict transient/Boat blocked receipt auto-resume in mc-autogrind (bounded retries, backoff, skipheal, stale auto-rescope).
- Automatic Boat-to-local-rig fallback on sandbox/local-network limitations (including boat=off persistence & lane safety).
- Negative guards: CI_WAIT, arbitrary partial cards, R5/R8/R15/R19 markers, owner asks, external waits, 6 hard owner gates.
- mc-audit coordination (buckets() gated classification + F5 unclear guard).
- service-deploy invariants (autostart=1 required, 16:00-04:00 ET / weekends kept, trading-tagged release reason).

Run: python3 scripts/test_mc_autogrind_blocked_resume.py
"""
from __future__ import annotations

import argparse
import contextlib
import datetime
import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
# Card boat-out-of-hours-rig-fallback: run() with the test clock wrote a 2027 check time into the live boat-billing.json,
# which stopped the live Boat billing checks. No test here may read or write the live mc-spawn state or call Boat.
_STATE_TD = tempfile.TemporaryDirectory()
os.environ["MC_SPAWN_STATE"] = _STATE_TD.name
os.environ["MC_BOAT_BILLING_CHECK"] = "0"

# Card bwrap-elevated-profile-release-store: these tests cover the card-field rules; every card counts as having its
# host-only release record (test_mc_release_store.py covers the record itself).
import mc_release_store as _frs  # noqa: E402
_frs.is_released = lambda card, profile, home=None: True



def _load(name: str, filename: str):
    path = os.path.join(HERE, filename)
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


AG = _load("mc_autogrind_test_mod", "mc-autogrind")
AUDIT = _load("mc_audit_test_mod", "mc-audit")
import mc_boat  # noqa: E402


GOOD_TASK = (
    "# Fix chart layout\n"
    "Flow: full\n"
    "Risk: code\n\n"
    "## Acceptance check\n"
    "- unit tests pass\n"
)


class AutogrindBlockedResumeTests(unittest.TestCase):
    def setUp(self):
        self.now = 1_800_000_000_000  # deterministic epoch ms
        self.base_ctx = {
            "byId": {},
            "holds": set(),
            "cfg": dict(AG.DEFAULTS),
            "now": self.now,
            "recent": {},
            "tries": {},
            "progress": {},
            "receipts": {},
            "freeze": None,
            "queued": set(),
            "budget": 2,
            "stackOf": lambda c: c.get("stack") or "vertex",
            "nowDt": datetime.datetime(2026, 11, 23, 17, 0),  # Mon 17:00 ET (service window open)
            "today": datetime.date(2026, 11, 23),
        }

    def _transient_card(self, cid="c-boat-1", *, status="partial", summary=None, rec_ts=None, extra_card=None, extra_rec=None):
        ts = self.now - 20 * 60_000 if rec_ts is None else rec_ts
        summ = summary or "Boat bx_94vvxc42: omp exited after 6668 s without /tmp/mc-boat-receipt.json (rc=0)."
        rec = {
            "card": cid,
            "result": "blocked",
            "summary": summ,
            "tsMs": ts,
            "ts": "2026-11-23T20:43:00-0500",
        }
        if extra_rec:
            rec.update(extra_rec)
        card = {
            "id": cid,
            "t": "Smart money PR 7 backtests finish and verify",
            "s": status,
            "stack": "vertex",
            "risk": "code",
            "priority": "p1",
            "receipt": str(ts),  # stored as str in real items.json
            "n": f"🧾 Receipt blocked (11-23 20:43, pane wB:p2S4): {summ} [blocked; not an owner step]",
            "src": "https://discord.com/channels/1/2/3",
        }
        if extra_card:
            card.update(extra_card)
        return card, rec

    def test_transient_blocked_partial_picked_after_cooldown_and_not_before(self):
        c, rec = self._transient_card(rec_ts=self.now - 5 * 60_000)
        # 5 min ago < 15 min cooldown -> skipped with cooldown reason
        ctx = {
            **self.base_ctx,
            "byId": {c["id"]: c},
            "receipts": {c["id"]: rec},
            "recent": {c["id"]: (self.now - 40 * 60_000, "started", "", 0)},
            "tries": {c["id"]: 1},
            "repo": lambda card, st, txt: ("/tmp/repo", "named"),
            "taskText": GOOD_TASK,
        }
        with mock.patch.object(AG, "task_path", return_value=None), mock.patch.object(AG, "clear_enough", return_value=True):
            starts, skipped = AG.pick([c], ctx, {"vertex": 2})
        self.assertEqual(starts, [])
        self.assertEqual(len(skipped), 1)
        self.assertIn("blocked receipt 5 min ago (cooldown 15 min)", skipped[0][1])

        # Clock skew: future rec_ts clamps age_min to 0 (no negative minutes)
        c_skew, rec_skew = self._transient_card(rec_ts=self.now + 30_000)
        ctx_skew = {**ctx, "byId": {c_skew["id"]: c_skew}, "receipts": {c_skew["id"]: rec_skew}}
        with mock.patch.object(AG, "task_path", return_value=None), mock.patch.object(AG, "clear_enough", return_value=True):
            _, skipped_skew = AG.pick([c_skew], ctx_skew, {"vertex": 2})
        self.assertIn("blocked receipt 0 min ago (cooldown 15 min)", skipped_skew[0][1])

        # 20 min ago >= 15 min cooldown -> picked WITHOUT falling through to 24 h retryHours!
        c2, rec2 = self._transient_card(rec_ts=self.now - 20 * 60_000)
        ctx2 = {
            **ctx,
            "byId": {c2["id"]: c2},
            "receipts": {c2["id"]: rec2},
            "recent": {c2["id"]: (self.now - 40 * 60_000, "started", "", 0)},
            "tries": {c2["id"]: 1},
        }
        with mock.patch.object(AG, "task_path", return_value=None), mock.patch.object(AG, "clear_enough", return_value=True):
            starts2, skipped2 = AG.pick([c2], ctx2, {"vertex": 2})
        self.assertEqual([x[0]["id"] for x in starts2], [c2["id"]])
        self.assertEqual(skipped2, [])

    def test_subsecond_iso_ts_without_tsMs_does_not_fall_into_24h_retryHours(self):
        # Launch at 20:00:00.700Z; receipt has ISO ts "2026-11-23T20:00:00Z" (truncated to .000) with no tsMs
        launch_ms = int(datetime.datetime(2026, 11, 23, 20, 0, 0, 700_000, tzinfo=datetime.timezone.utc).timestamp() * 1000)
        now_ms = launch_ms + 20 * 60_000
        rec = {"card": "c-iso", "result": "blocked", "summary": "Boat bx_abc123: exited", "ts": "2026-11-23T20:00:00Z"}
        rec_ts = AG.receipt_ts_ms(rec)
        c = {
            "id": "c-iso",
            "t": "Subsecond ISO timestamp resume check",
            "s": "partial",
            "stack": "vertex",
            "risk": "code",
            "receipt": str(rec_ts),
            "n": "🧾 Receipt blocked (11-23 20:00): Boat bx_abc123: exited [blocked; not an owner step]",
            "src": "https://discord.com/channels/1/2/3",
        }
        ctx = {
            **self.base_ctx,
            "now": now_ms,
            "byId": {"c-iso": c},
            "receipts": {"c-iso": rec},
            "recent": {"c-iso": (launch_ms, "started", "", 0)},
            "tries": {"c-iso": 1},
            "repo": lambda card, st, txt: ("/tmp/repo", "named"),
        }
        with mock.patch.object(AG, "task_path", return_value=None), mock.patch.object(AG, "clear_enough", return_value=True):
            starts, skipped = AG.pick([c], ctx, {"vertex": 2})
        self.assertEqual([x[0]["id"] for x in starts], ["c-iso"], msg=f"skipped={skipped}")

    def test_max_tries_caps_transient_blocked_and_skipheal_uses_partial_blocked_from(self):
        c, rec = self._transient_card(rec_ts=self.now - 30 * 60_000)
        # Transient blocked receipt is NOT progress -> history() keeps both prior starts as tries=2
        prog = AG.progress_ms([c], receipts={c["id"]: rec})
        self.assertNotIn(c["id"], prog)
        rows = [
            {"tsMs": self.now - 120 * 60_000, "card": c["id"], "result": "started"},
            {"tsMs": self.now - 60 * 60_000, "card": c["id"], "result": "started"},
        ]
        recent, tries = AG.history(rows, prog)
        self.assertEqual(tries[c["id"]], 2)

        ctx = {
            **self.base_ctx,
            "cfg": {**AG.DEFAULTS, "maxTries": 2},  # the cap mechanism at 2 tries (default is 4 since zero-idle)
            "byId": {c["id"]: c},
            "receipts": {c["id"]: rec},
            "recent": recent,
            "tries": tries,
            "progress": prog,
            "repo": lambda card, st, txt: ("/tmp/repo", "named"),
        }
        with mock.patch.object(AG, "task_path", return_value=None), mock.patch.object(AG, "clear_enough", return_value=True):
            starts, skipped = AG.pick([c], ctx, {"vertex": 2})
        self.assertEqual(starts, [])
        self.assertTrue(AG.retry_cap(skipped[0][1]), msg=skipped)

        # skipheal_due accepts partial/blocked for retry_cap after 1 h (and NOT for risk-rule skips)
        led = {}
        self.assertEqual(AG.skipheal_due([c], skipped, {}, led, self.now), [])
        due = AG.skipheal_due([c], skipped, {}, led, self.now + 3700_000)
        self.assertEqual([x[0]["id"] for x in due], [c["id"]])

        risk_led = {}
        self.assertEqual(AG.skipheal_due([c], [(c["id"], "trading engine deploy")], {}, risk_led, self.now), [])
        self.assertEqual(AG.skipheal_due([c], [(c["id"], "trading engine deploy")], {}, risk_led, self.now + 25 * 3600_000), [])

        # _skipheal_from + ask_skipheal monkeypatch verify --from planned,backlog,partial,blocked
        self.assertEqual(AG._skipheal_from(skipped[0][1]), "planned,backlog,partial,blocked")
        self.assertEqual(AG._skipheal_from("trading engine deploy"), "planned,backlog")

        mc_calls = []

        def fake_run(cmd, **kw):
            mc_calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        qid = AG._heal_qid(c["id"])
        fake_resp = io.BytesIO(json.dumps({
            "url": "https://discord.com/channels/1/2/990",
            "asks": [{"setId": "sh1", "questions": [{"id": qid, "url": "https://discord.com/channels/1/2/999"}]}],
        }).encode())
        with mock.patch("urllib.request.urlopen", return_value=fake_resp), mock.patch("subprocess.run", side_effect=fake_run), mock.patch.object(AG, "log"):
            AG.ask_skipheal(due, led, dry_run=False)
        set_cmds = [cmd for cmd in mc_calls if len(cmd) > 2 and cmd[1] == "set"]
        self.assertEqual(len(set_cmds), 1)
        self.assertIn("--from", set_cmds[0])
        self.assertEqual(set_cmds[0][set_cmds[0].index("--from") + 1], "planned,backlog,partial,blocked")

        # Owner standing rule 2026-12-01 (card autogrind-stale-auto-rescope): stale-setup ask menu is removed;
        # transient-blocked partial cards with stale assumptions auto-rescope into the brief and launch with zero asks.
        self.assertFalse(hasattr(AG, "ask_stale"))
        with tempfile.TemporaryDirectory() as td:
            state_dir = os.path.join(td, "state")
            rec_dir = os.path.join(td, "receipts")
            os.makedirs(os.path.join(td, "tasks"), exist_ok=True)
            os.makedirs(state_dir, exist_ok=True)
            os.makedirs(rec_dir, exist_ok=True)
            c_st, rec_st = self._transient_card(cid="c-stale-resume", rec_ts=self.now - 30 * 60_000)
            tp = os.path.join(td, "tasks", "c-stale-resume-task.md")
            with open(tp, "w", encoding="utf-8") as f:
                f.write("# Task: fix it\nFlow: full\n\nUse the OpenRouter Opus fallback.\n\n## Acceptance check\n- ok\n")
            c_st["task"] = tp
            with open(os.path.join(rec_dir, "c-stale-resume.json"), "w", encoding="utf-8") as f:
                json.dump(rec_st, f)
            launched_st, mc_st = [], []

            def fake_launch_st(*a, **kw):
                launched_st.append((a, kw))
                return True, "ok"

            def fake_subproc_st(cmd, **kw):
                mc_st.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            old_env = os.environ.get("MC_SPAWN_RECEIPTS")
            os.environ["MC_SPAWN_RECEIPTS"] = rec_dir
            try:
                patches = [
                    mock.patch.object(AG, "MCDIR", td),
                    mock.patch.object(AG, "STATE", state_dir),
                    mock.patch.object(AG, "RUN_LOCK", os.path.join(state_dir, "run.lock")),
                    mock.patch.object(AG, "OFF_FLAG", os.path.join(state_dir, "off")),
                    mock.patch.object(AG, "LEDGER", os.path.join(state_dir, "ledger.jsonl")),
                    mock.patch.object(AG, "STATUS", os.path.join(state_dir, "status.json")),
                    mock.patch.object(AG, "LOG", os.path.join(state_dir, "log")),
                    mock.patch.object(AG, "SKIPHEAL", os.path.join(state_dir, "skipheal.json")),
                    mock.patch.object(AG, "STARVE", os.path.join(state_dir, "starve.json")),
                    mock.patch.object(AG, "cfg", return_value={**AG.DEFAULTS, "neonModel": "", "boatClaudeModel": ""}),
                    mock.patch.object(AG, "confirm_started", return_value=[]),
                    mock.patch.object(AG, "holds", return_value=set()),
                    mock.patch.object(AG, "usage_high", return_value=(False, "ok")),
                    mock.patch.object(AG, "probes", return_value={"exists": lambda p: True, "unit": lambda u: True, "hosts": lambda: set(), "tool": lambda t: True}),
                    mock.patch.object(AG, "repo_choice", return_value=("/tmp/vertex-research-public", "named")),
                    mock.patch.object(AG, "launch", side_effect=fake_launch_st),
                    mock.patch.object(AG, "free_slots", return_value=({"vertex": 2}, {"vertex": "0/2"})),
                    mock.patch.object(AG.SP, "maint_pause", return_value=None),
                    mock.patch.object(AG.SP, "dev_freeze", return_value=None),
                    mock.patch.object(AG.SP, "card_list", return_value=[c_st]),
                    mock.patch.object(AG.SP, "card_stack", return_value="vertex"),
                    mock.patch.object(AG.SP, "panes", return_value=[]),
                    mock.patch.object(AG.SP, "read_jsonl", return_value=[]),
                    mock.patch.object(AG.SP, "tab_cap", return_value=None),
                    mock.patch.object(AG.SP, "_now_ms", return_value=self.now),
                    mock.patch("urllib.request.urlopen", side_effect=AssertionError("must not post stale ask")),
                    mock.patch("subprocess.run", side_effect=fake_subproc_st),
                ]
                with contextlib.ExitStack() as stack_cm:
                    for p in patches:
                        stack_cm.enter_context(p)
                    AG.run(argparse.Namespace(dry_run=False, report=False, explain=False, boat="auto"))
            finally:
                if old_env is None:
                    os.environ.pop("MC_SPAWN_RECEIPTS", None)
                else:
                    os.environ["MC_SPAWN_RECEIPTS"] = old_env
            self.assertEqual(len(launched_st), 1)
            brief_txt = open(os.path.join(td, "tasks", "c-stale-resume-autogrind.md"), encoding="utf-8").read()
            self.assertIn("Auto-rescoped stale setup", brief_txt)
            self.assertIn("OpenRouter Opus fallback was removed", brief_txt)
            self.assertFalse(any(len(cmd) > 3 and cmd[1] == "set" and cmd[3] == "waiting" for cmd in mc_st))
            self.assertFalse(any(len(cmd) > 1 and cmd[1] == "q" for cmd in mc_st))

    def test_ci_wait_and_owner_and_structured_blocked_are_not_transient_and_count_as_progress(self):
        # 1) "waiting on CI: PR #422" in partial -> NOT picked up, IS progress
        c_ci, rec_ci = self._transient_card(
            cid="c-ci-wait",
            summary="waiting on CI: PR #422, run https://github.com/o/r/actions/runs/1",
        )
        self.assertTrue(AG.is_ci_wait_blocked(rec_ci))
        self.assertFalse(AG.is_transient_blocked(rec_ci))
        self.assertFalse(AG.transient_blocked_candidate(c_ci, {"c-ci-wait": rec_ci}))
        self.assertEqual(AG.progress_ms([c_ci], receipts={"c-ci-wait": rec_ci}).get("c-ci-wait"), rec_ci["tsMs"])

        # 2) Owner-blocked receipt (q or src) -> NOT transient, IS progress
        c_q, rec_q = self._transient_card(cid="c-owner-q", extra_rec={"q": "https://discord.com/channels/1/2/3"})
        c_src, rec_src = self._transient_card(cid="c-owner-src", extra_rec={"src": "https://discord.com/channels/1/2/4"})
        self.assertFalse(AG.is_transient_blocked(rec_q))
        self.assertFalse(AG.is_transient_blocked(rec_src))
        self.assertEqual(AG.progress_ms([c_q], receipts={"c-owner-q": rec_q}).get("c-owner-q"), rec_q["tsMs"])
        self.assertEqual(AG.progress_ms([c_src], receipts={"c-owner-src": rec_src}).get("c-owner-src"), rec_src["tsMs"])

        # 3) Structured blocked (until / window / blockedBy) -> NOT transient, IS progress; whitespace ignored
        rec_until = {"result": "blocked", "until": "2026-11-24T11:30:00Z", "tsMs": self.now - 1000}
        rec_win = {"result": "blocked", "window": "remotevps-deploy", "tsMs": self.now - 1000}
        rec_bb = {"result": "blocked", "blockedBy": ["other-card"], "tsMs": self.now - 1000}
        rec_blank = {"result": "blocked", "until": "   ", "window": "", "blockedBy": [" "], "summary": "transient", "tsMs": self.now - 1000}
        self.assertTrue(AG.is_structured_blocked(rec_until))
        self.assertTrue(AG.is_structured_blocked(rec_win))
        self.assertTrue(AG.is_structured_blocked(rec_bb))
        self.assertFalse(AG.is_structured_blocked(rec_blank))
        self.assertTrue(AG.is_transient_blocked(rec_blank))
        # progress_ms with explicit empty {} must NOT hit disk
        with mock.patch.object(AG, "receipts_map", side_effect=AssertionError("should not read disk")):
            self.assertEqual(AG.progress_ms([{"id": "c-empty", "s": "partial"}], receipts={}), {})

    def test_no_auto_resume_markers_and_sandbox_blocks_are_not_transient(self):
        # Card fm-isolate-rig-ingest-profile gap (b): the 2026-11-26 vertex-openbb restart ran the card into the same
        # sandbox block 15 min after a receipt that said not to start it again.
        for summary in (
            "Sandbox blocks the install (openbb-key masked). Do not let autogrind start this card again.",
            "needs a run with mc-spawn --isolate off",
            "ssh refused: mc-isolate (profile=autogrind): restricted ssh host target is blocked",
            "openbb.env is masked by the job sandbox",
            "no auto-resume: waits for the owner",
        ):
            c, rec = self._transient_card(cid="c-noresume", summary=summary)
            self.assertFalse(AG.is_transient_blocked(rec), summary)
            self.assertFalse(AG.transient_blocked_candidate(c, {"c-noresume": rec}), summary)
            self.assertEqual(AG.progress_ms([c], receipts={"c-noresume": rec}).get("c-noresume"), rec["tsMs"], summary)
        for summary in ("gitlab runner busy, retry later", "autogrind started it; tests flaky", "sandbox test fixture failed",
                        "dependency card has no autostart", "the unit has no auto-restart configured"):
            _c, rec = self._transient_card(cid="c-plain", summary=summary)
            self.assertTrue(AG.is_transient_blocked(rec), summary)

    def test_arbitrary_partial_and_check_markers_and_clear_enough_rejected(self):
        # Manual partial card (no transient blocked receipt)
        c_manual = {"id": "boat-claude-login-bundle", "s": "partial", "t": "Add separate Anthropic login", "n": "Lane works, pinned to 0."}
        self.assertFalse(AG.transient_blocked_candidate(c_manual, {}))
        self.assertFalse(AG.is_candidate(c_manual, {}))

        # Failed receipt -> rejected
        c_fail, rec_fail = self._transient_card(cid="c-fail", extra_rec={"result": "failed"})
        self.assertFalse(AG.transient_blocked_candidate(c_fail, {"c-fail": rec_fail}))

        # R19 dead link, R5/R8 needs check / job ended / job stopped, R15 blocker done, R3 working: -> ALL rejected
        for suffix in (
            " 🔧 Needs a check: dead link",
            " [needs check]",
            " [blocker done; needs check]",
            " [job ended without a report]",
            " [job stopped; queued]",
        ):
            c_bad, rec_bad = self._transient_card(cid="c-bad")
            c_bad["n"] = c_bad["n"] + suffix
            self.assertFalse(AG.transient_blocked_candidate(c_bad, {"c-bad": rec_bad}), msg=f"leaked suffix={suffix!r}")

        c_r3, rec_r3 = self._transient_card(cid="c-r3")
        c_r3["n"] = "working: wB:p9. " + c_r3["n"]
        self.assertFalse(AG.transient_blocked_candidate(c_r3, {"c-r3": rec_r3}))

        # Stale card.receipt mismatch -> rejected
        c_stale, rec_stale = self._transient_card(cid="c-stale")
        c_stale["receipt"] = str(rec_stale["tsMs"] - 5000)
        self.assertFalse(AG.transient_blocked_candidate(c_stale, {"c-stale": rec_stale}))

        # Task-less card with ONLY an R11 blocked-receipt note and no src -> clear_enough() returns False
        c_notask, _ = self._transient_card(cid="c-notask")
        c_notask.pop("src", None)
        self.assertFalse(AG.clear_enough(c_notask))

        # Path traversal / bad JSON safety in receipts_map()
        with tempfile.TemporaryDirectory() as td:
            with open(os.path.join(td, "bad.json"), "w", encoding="utf-8") as f:
                f.write("[1, 2, 3]")
            with open(os.path.join(td, "mismatch.json"), "w", encoding="utf-8") as f:
                json.dump({"card": "other", "result": "blocked"}, f)
            rmap = AG.receipts_map(
                [
                    {"id": "../escape", "s": "partial"},
                    {"id": ".hidden", "s": "partial"},
                    {"id": "bad", "s": "partial"},
                    {"id": "mismatch", "s": "partial"},
                ],
                receipts_dir=td,
            )
            self.assertEqual(rmap, {})

    def test_owner_gates_holds_jobs_and_external_waits_stay_held(self):
        # Active job (str or list) in non-running state
        c_job_str, rec_j = self._transient_card(cid="c-timer", extra_card={"job": "remotevps-kernel-watch.timer"})
        c_job_list, _ = self._transient_card(cid="c-timer-list", extra_card={"job": ["a.timer", "b.service"]})
        self.assertEqual(AG.skip_reason(c_job_str, {**self.base_ctx, "taskText": GOOD_TASK}), "already has a job (remotevps-kernel-watch.timer)")
        self.assertEqual(AG.skip_reason(c_job_list, {**self.base_ctx, "taskText": GOOD_TASK}), "already has a job (a.timer, b.service)")

        # External waits (ext field or ⛔ External note)
        c_ext, _ = self._transient_card(cid="c-ext", extra_card={"ext": "Blueprint API"})
        c_ext_note, _ = self._transient_card(cid="c-ext-n", extra_card={"n": "⛔ External: waiting on vendor"})
        self.assertEqual(AG.skip_reason(c_ext, {**self.base_ctx, "taskText": GOOD_TASK}), "external wait")
        self.assertEqual(AG.skip_reason(c_ext_note, {**self.base_ctx, "taskText": GOOD_TASK}), "external wait")

        # Open owner ask (q/action), hold.json, STOPNOTE, do not auto-start, open blockedBy, bootGate
        for label, patch_card, extra_ctx in [
            ("open q", {"q": "https://discord.com/channels/1/2/3"}, {}),
            ("open action", {"action": "Review PR"}, {}),
            ("hold.json", {}, {"holds": {"c-gate"}}),
            ("STOPNOTE", {"n": "⏹️ Stopped by owner"}, {}),
            ("PARKED_TEXT+gate", {"n": "Parked by owner until live orders arming is approved"}, {}),
            ("do not auto-start", {"n": "Do not auto-start this card"}, {}),
            ("bootGate", {"bootGate": "boot-123"}, {}),
            ("open blockedBy", {"blockedBy": "open-dep"}, {"byId": {"open-dep": {"id": "open-dep", "s": "planned"}}}),
        ]:
            c_g, _ = self._transient_card(cid="c-gate", extra_card=patch_card)
            why = AG.skip_reason(c_g, {**self.base_ctx, **extra_ctx, "taskText": GOOD_TASK})
            self.assertIsNotNone(why, msg=f"{label} should be skipped")

        # All 6 hard owner gates + engine-deploy
        for risk in ("orders", "arming", "risk-settings", "money", "secrets", "destructive", "paid-cost", "engine-deploy"):
            c_r, _ = self._transient_card(cid=f"c-{risk}", extra_card={"risk": risk})
            why = AG.skip_reason(c_r, {**self.base_ctx, "taskText": GOOD_TASK})
            self.assertIsNotNone(why, msg=f"risk={risk} must skip")

    def test_order_key_and_free_slots_include_transient_partial_candidates(self):
        c_part, rec_p = self._transient_card(cid="c-part", extra_card={"priority": "p1", "cts": 200})
        c_back = {"id": "c-back", "s": "backlog", "priority": "p0", "cts": 100}
        self.assertLess(AG.order_key(c_part), AG.order_key(c_back))

        with (
            mock.patch.object(AG.SP, "stack_caps", return_value={"vertex": 3}),
            mock.patch.object(AG.SP, "read_jsonl", return_value=[]),
            mock.patch.object(AG.SP, "reservations", return_value=[]),
            mock.patch.object(AG.SP, "boat_tabs", return_value=[]),
            mock.patch.object(AG.SP, "live_slots", return_value={}),
            mock.patch.object(AG.SP, "card_stack", return_value="vertex"),
        ):
            lanes = {}
            free, _ = AG.free_slots([c_part], AG.DEFAULTS, [], lanes=lanes, receipts={"c-part": rec_p})
            self.assertIn("vertex", free)
            self.assertGreater(free["vertex"], 0)
            # Without matching receipt, arbitrary partial card does NOT register the stack
            free_none, _ = AG.free_slots([c_part], AG.DEFAULTS, [], lanes={}, receipts={})
            self.assertEqual(free_none, {})

    def test_boat_fallback_routing_and_run_persists_boat_off_and_defers_boatclaude(self):
        c_fb, rec_fb = self._transient_card(
            cid="c-fb-422",
            summary="PR #422 CI green. Blocked only on final serialized merge inside Boat sandbox because AGENTS.md forbids plain gh pr merge.",
        )
        c_norec, rec_norec = self._transient_card(
            cid="c-norec",
            summary="Boat bx_94vvxc42: omp exited after 6668 s without /tmp/mc-boat-receipt.json (rc=0).",
        )
        with (
            mock.patch.object(AG, "repo_choice", return_value=("/tmp/vertex-research-public", "named")),
            mock.patch.object(mc_boat, "BOAT_OFF_FLAG", ""),
        ):
            self.assertFalse(AG._boat_routable(c_fb, "vertex", GOOD_TASK, "auto", receipt=rec_fb))
            self.assertTrue(AG._boat_routable(c_norec, "vertex", GOOD_TASK, "auto", receipt=rec_norec))

        # End-to-end run() verifies: (1) boat=off persisted via mc field, (2) --boat off passed to launch,
        # (3) write_brief notes local fallback, (4) --dry-run prints [local-fallback: ...]
        with tempfile.TemporaryDirectory() as td:
            tasks_dir = os.path.join(td, "tasks")
            rec_dir = os.path.join(td, "receipts")
            state_dir = os.path.join(td, "state")
            os.makedirs(tasks_dir)
            os.makedirs(rec_dir)
            os.makedirs(state_dir)
            tp = os.path.join(tasks_dir, "c-fb-422-task.md")
            with open(tp, "w", encoding="utf-8") as f:
                f.write(GOOD_TASK)
            c_fb["task"] = tp
            with open(os.path.join(rec_dir, "c-fb-422.json"), "w", encoding="utf-8") as f:
                json.dump(rec_fb, f)

            launched = []
            mc_cmds = []

            def fake_launch(card, stack, cwd, brief, dry_run, ws=None, boat=None, model=None, reuse_wt=None, rig_need=None):
                launched.append({"card": card["id"], "boat": boat, "rig_need": rig_need, "brief": brief, "model": model, "dry": dry_run})
                return True, "ok"

            def fake_subproc(cmd, **kw):
                mc_cmds.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            old_env = os.environ.get("MC_SPAWN_RECEIPTS")
            os.environ["MC_SPAWN_RECEIPTS"] = rec_dir
            try:
                patches = [
                    mock.patch.object(AG, "MCDIR", td),
                    mock.patch.object(AG, "STATE", state_dir),
                    mock.patch.object(AG, "RUN_LOCK", os.path.join(state_dir, "run.lock")),
                    mock.patch.object(AG, "OFF_FLAG", os.path.join(state_dir, "off")),
                    mock.patch.object(AG, "LEDGER", os.path.join(state_dir, "ledger.jsonl")),
                    mock.patch.object(AG, "STATUS", os.path.join(state_dir, "status.json")),
                    mock.patch.object(AG, "LOG", os.path.join(state_dir, "log")),
                    mock.patch.object(AG, "SKIPHEAL", os.path.join(state_dir, "skipheal.json")),
                    mock.patch.object(AG, "STARVE", os.path.join(state_dir, "starve.json")),
                    mock.patch.object(AG, "cfg", return_value={**AG.DEFAULTS, "neonModel": "", "boatClaudeModel": ""}),
                    mock.patch.object(AG, "confirm_started", return_value=[]),
                    mock.patch.object(AG, "holds", return_value=set()),
                    mock.patch.object(AG, "usage_high", return_value=(False, "ok")),
                    mock.patch.object(AG, "probes", return_value={}),
                    mock.patch.object(AG, "stale_findings", return_value=[]),
                    mock.patch.object(AG, "repo_choice", return_value=("/tmp/vertex-research-public", "named")),
                    mock.patch.object(AG, "launch", side_effect=fake_launch),
                    mock.patch.object(AG, "free_slots", return_value=({"vertex": 2}, {"vertex": "0/2"})),
                    mock.patch.object(AG.SP, "maint_pause", return_value=None),
                    mock.patch.object(AG.SP, "dev_freeze", return_value=None),
                    mock.patch.object(AG.SP, "card_list", return_value=[c_fb]),
                    mock.patch.object(AG.SP, "card_stack", return_value="vertex"),
                    mock.patch.object(AG.SP, "panes", return_value=[]),
                    mock.patch.object(AG.SP, "read_jsonl", return_value=[]),
                    mock.patch.object(AG.SP, "tab_cap", return_value=None),
                    mock.patch.object(AG.SP, "_now_ms", return_value=self.now),
                    mock.patch("subprocess.run", side_effect=fake_subproc),
                ]
                with contextlib.ExitStack() as stack_cm:
                    for p in patches:
                        stack_cm.enter_context(p)
                    # 1) Dry run prints [local-fallback: ...]
                    buf = io.StringIO()
                    with mock.patch("sys.stdout", buf):
                        AG.run(argparse.Namespace(dry_run=True, report=False, explain=False, boat="auto"))
                    self.assertIn("--boat off", buf.getvalue())
                    self.assertIn("[local-fallback:", buf.getvalue())

                    # 2) Real run persists boat=off, passes boat="off", writes fallback note in brief
                    launched.clear()
                    mc_cmds.clear()
                    AG.run(argparse.Namespace(dry_run=False, report=False, explain=False, boat="auto"))
                    self.assertEqual(len(launched), 1)
                    self.assertEqual(launched[0]["boat"], "off")
                    self.assertTrue(str(launched[0]["rig_need"]).startswith("Boat fallback: "))  # card boat-override-guard
                    brief_text = open(launched[0]["brief"], encoding="utf-8").read()
                    self.assertIn("Local rig fallback", brief_text)
                    self.assertTrue(
                        any(cmd[-4:] == ["field", "c-fb-422", "boat", "off"] for cmd in mc_cmds),
                        msg=f"expected mc field boat off, got {mc_cmds}",
                    )

                    # 3) If pre-launch fallback collides with lane == "boatclaude", defer instead of spilling onto rig Claude
                    launched.clear()
                    mc_cmds.clear()
                    def pick_as_boatclaude(cards, ctx, free):
                        ctx.setdefault("laneOf", {})[c_fb["id"]] = "boatclaude"
                        return [(c_fb, "vertex")], []
                    with mock.patch.object(AG, "pick", side_effect=pick_as_boatclaude):
                        AG.run(argparse.Namespace(dry_run=False, report=False, explain=False, boat="auto"))
                    self.assertEqual(launched, [])
            finally:
                if old_env is None:
                    os.environ.pop("MC_SPAWN_RECEIPTS", None)
                else:
                    os.environ["MC_SPAWN_RECEIPTS"] = old_env

    def test_service_deploy_invariants_kept_and_trading_tag_reports_release_reason(self):
        svc_task = GOOD_TASK.replace("Risk: code", "Risk: service-deploy") + "\nDeploy: RemoteVPS vertex-web\n"
        mkt = datetime.datetime(2026, 11, 23, 11, 0)     # Mon 11:00 ET
        pre = datetime.datetime(2026, 11, 23, 7, 36)     # Mon 07:36 ET (still closed: 16:00-04:00 only)
        eve = datetime.datetime(2026, 11, 23, 17, 0)     # Mon 17:00 ET (open)
        sun = datetime.datetime(2026, 11, 22, 12, 0)     # Sun 12:00 ET (open)

        # Unreleased trading-tagged service-deploy reports the exact service-deploy release reason (NOT trading stack)
        c_unrel = {"id": "c-svc-1", "s": "planned", "stack": "vertex", "risk": "service-deploy", "tags": ["vertex", "trading"], "t": "Fix vertex-web deploy status", "src": "https://discord.com/channels/1/2/3"}
        why_unrel = AG.skip_reason(c_unrel, {**self.base_ctx, "nowDt": eve, "taskText": svc_task})
        self.assertEqual(why_unrel, "service deploy waits for the owner's release (autostart)")

        # Released service-deploy held at 07:36 and 11:00 ET, starts at 17:00 ET and Sunday
        c_rel = {**c_unrel, "autostart": "1"}
        self.assertTrue((AG.skip_reason(c_rel, {**self.base_ctx, "nowDt": mkt, "taskText": svc_task}) or "").startswith("service deploy starts only"))
        self.assertTrue((AG.skip_reason(c_rel, {**self.base_ctx, "nowDt": pre, "taskText": svc_task}) or "").startswith("service deploy starts only"))
        self.assertIsNone(AG.skip_reason(c_rel, {**self.base_ctx, "nowDt": eve, "taskText": svc_task}))
        self.assertIsNone(AG.skip_reason(c_rel, {**self.base_ctx, "nowDt": sun, "taskText": svc_task}))

        # Released service-deploy STILL blocks engine-deploy and orders/arming
        self.assertEqual(
            AG.skip_reason(c_rel, {**self.base_ctx, "nowDt": eve, "taskText": svc_task + "Then restart exec-node.\n"}),
            "trading engine deploy",
        )
        self.assertEqual(
            AG.skip_reason(c_rel, {**self.base_ctx, "nowDt": eve, "taskText": svc_task + "Then arm the node.\n"}),
            "trading orders/arming",
        )

    def test_mc_audit_buckets_and_f5_unclear_coordination(self):
        c_part, rec_p = self._transient_card(cid="c-aud-p", status="partial")
        c_blk, rec_b = self._transient_card(cid="c-aud-b", status="blocked")
        c_blk.pop("src", None)
        c_wait_slot, rec_ws = self._transient_card(cid="c-wait-slot", status="partial")
        c_bare_blk = {"id": "c-bare-b", "s": "blocked", "t": "Bare blocked card with no receipt", "n": "stuck"}
        c_stale_blk, _ = self._transient_card(cid="c-stale-b", status="blocked")
        c_stale_blk.pop("src", None)
        now_s = self.now / 1000
        ctx = {
            "now": now_s,
            "holds": {},
            "item_units": {},
            "jobs": [],
            "item_jobs": {},
            "services": [],
            "panes": [],
            "units": [],
            "receipts": {"c-aud-p": rec_p, "c-aud-b": rec_b, "c-wait-slot": rec_ws},
            "fail_tries": {},
            "skipheal": {},
            "boot_id": "boot-1",
            "boot_age": 3600,
            "spawn_queue": {},
        }
        # buckets() classifies skipped partial/blocked cards as gated AND non-skipped ready transient-blocked cards as moving
        skips = {
            "c-aud-p": "blocked receipt 5 min ago (cooldown 15 min)",
            "c-aud-b": "auto-started 2 times already (needs a person)",
        }
        b = AUDIT.buckets([c_part, c_blk, c_wait_slot], [], ctx, skips)
        self.assertEqual({x["id"] for x in b["gated"]}, {"c-aud-p", "c-aud-b"})
        self.assertEqual({x["id"] for x in b["moving"]}, {"c-wait-slot"})
        self.assertEqual({x["id"] for x in b["unclassified"]}, set())

        # audit() F5 unclear skips transient-blocked s=="blocked" WITH matching receipt, but flags bare & missing-receipt s=="blocked"
        found = AUDIT.audit([c_blk, c_bare_blk, c_stale_blk], ctx)
        unclear_ids = {f["id"] for f in found if f["kind"] == "unclear"}
        self.assertNotIn("c-aud-b", unclear_ids)
        self.assertIn("c-bare-b", unclear_ids)
        self.assertIn("c-stale-b", unclear_ids)

    def test_backoff_tries2_triesfrom_infinity_null_and_prelaunch_recheck(self):
        # 1) receipt_ts_ms safely ignores float("inf") without OverflowError
        self.assertEqual(AG.receipt_ts_ms({"tsMs": float("inf")}), 0)
        self.assertEqual(AG.receipt_ts_ms({"tsMs": float("nan")}), 0)

        # 2) blockedRetryMin=None in config falls back to 15 min; tries=2 with maxTries=3 uses 30 min backoff
        c, rec = self._transient_card(cid="c-bo", rec_ts=self.now - 20 * 60_000)
        ctx_null = {
            **self.base_ctx,
            "cfg": {**AG.DEFAULTS, "blockedRetryMin": None, "maxTries": 3},
            "byId": {"c-bo": c},
            "receipts": {"c-bo": rec},
            "recent": {"c-bo": (self.now - 40 * 60_000, "started", "", 0)},
            "tries": {"c-bo": 2},
            "taskText": GOOD_TASK,
        }
        with mock.patch.object(AG, "task_path", return_value=None), mock.patch.object(AG, "clear_enough", return_value=True):
            why = AG.skip_reason(c, ctx_null)
        self.assertEqual(why, "blocked receipt 20 min ago (cooldown 30 min)")

        # 3) triesFrom > rec_ts (owner clicked Try once more) clears old blocked-receipt cooldown
        c_tf = {**c, "triesFrom": str(self.now - 1000)}
        prog_tf = AG.progress_ms([c_tf], receipts={"c-bo": rec})
        ctx_tf = {**ctx_null, "progress": prog_tf, "tries": {"c-bo": 0}}
        with mock.patch.object(AG, "task_path", return_value=None), mock.patch.object(AG, "clear_enough", return_value=True):
            self.assertIsNone(AG.skip_reason(c_tf, ctx_tf))

        # 4) Pre-launch re-check rejects a card whose receipt disappeared between pick() and launch()
        c_race, rec_race = self._transient_card(cid="c-race", rec_ts=self.now - 25 * 60_000)
        with tempfile.TemporaryDirectory() as td:
            tasks_dir = os.path.join(td, "tasks")
            rec_dir = os.path.join(td, "receipts")
            state_dir = os.path.join(td, "state")
            os.makedirs(tasks_dir)
            os.makedirs(rec_dir)
            os.makedirs(state_dir)
            tp = os.path.join(tasks_dir, "c-race-task.md")
            with open(tp, "w", encoding="utf-8") as f:
                f.write(GOOD_TASK)
            c_race["task"] = tp
            rec_path = os.path.join(rec_dir, "c-race.json")
            with open(rec_path, "w", encoding="utf-8") as f:
                json.dump(rec_race, f)
            launched = []
            card_list_calls = {"n": 0}

            def card_list_race():
                card_list_calls["n"] += 1
                if card_list_calls["n"] >= 2 and os.path.exists(rec_path):
                    os.remove(rec_path)  # receipt disappeared right before pre-launch re-check
                return [c_race]

            old_env = os.environ.get("MC_SPAWN_RECEIPTS")
            os.environ["MC_SPAWN_RECEIPTS"] = rec_dir
            try:
                patches = [
                    mock.patch.object(AG, "MCDIR", td),
                    mock.patch.object(AG, "STATE", state_dir),
                    mock.patch.object(AG, "RUN_LOCK", os.path.join(state_dir, "run.lock")),
                    mock.patch.object(AG, "OFF_FLAG", os.path.join(state_dir, "off")),
                    mock.patch.object(AG, "LEDGER", os.path.join(state_dir, "ledger.jsonl")),
                    mock.patch.object(AG, "STATUS", os.path.join(state_dir, "status.json")),
                    mock.patch.object(AG, "LOG", os.path.join(state_dir, "log")),
                    mock.patch.object(AG, "SKIPHEAL", os.path.join(state_dir, "skipheal.json")),
                    mock.patch.object(AG, "STARVE", os.path.join(state_dir, "starve.json")),
                    mock.patch.object(AG, "cfg", return_value={**AG.DEFAULTS, "neonModel": "", "boatClaudeModel": ""}),
                    mock.patch.object(AG, "confirm_started", return_value=[]),
                    mock.patch.object(AG, "holds", return_value=set()),
                    mock.patch.object(AG, "usage_high", return_value=(False, "ok")),
                    mock.patch.object(AG, "probes", return_value={}),
                    mock.patch.object(AG, "stale_findings", return_value=[]),
                    mock.patch.object(AG, "repo_choice", return_value=("/tmp/vertex-research-public", "named")),
                    mock.patch.object(AG, "launch", side_effect=lambda *a, **k: (launched.append(a), (True, "ok"))[1]),
                    mock.patch.object(AG, "free_slots", return_value=({"vertex": 2}, {"vertex": "0/2"})),
                    mock.patch.object(AG.SP, "maint_pause", return_value=None),
                    mock.patch.object(AG.SP, "dev_freeze", return_value=None),
                    mock.patch.object(AG.SP, "card_list", side_effect=card_list_race),
                    mock.patch.object(AG.SP, "card_stack", return_value="vertex"),
                    mock.patch.object(AG.SP, "panes", return_value=[]),
                    mock.patch.object(AG.SP, "read_jsonl", return_value=[]),
                    mock.patch.object(AG.SP, "tab_cap", return_value=None),
                    mock.patch.object(AG.SP, "_now_ms", return_value=self.now),
                ]
                with contextlib.ExitStack() as stack_cm:
                    for p in patches:
                        stack_cm.enter_context(p)
                    AG.run(argparse.Namespace(dry_run=False, report=False, explain=False, boat="auto"))
                self.assertEqual(launched, [])
            finally:
                if old_env is None:
                    os.environ.pop("MC_SPAWN_RECEIPTS", None)
                else:
                    os.environ["MC_SPAWN_RECEIPTS"] = old_env




class UxAuditQSkiphealTests(unittest.TestCase):
    """Card ux-audit-q: _heal_qid <= 40, ask_skipheal batch[:5] & menu-only URL, skipheal_due latches & sinceMs."""

    def setUp(self):
        self.now = 1_796_000_000_000

    def test_heal_qid_strictly_at_most_40_chars(self):
        ids = [
            "fm-isolate-service-deploy-restart-lock",
            "omp-antigravity-cli-scoped-blocks",
            "deploy-firstmate-dashboard-878daef",
            "x" * 70,
            "x" * 69 + "y",
        ]
        seen = set()
        for cid in ids:
            q = AG._heal_qid(cid)
            self.assertLessEqual(len(q), 40, (cid, q))
            self.assertNotIn(q, seen)
            seen.add(q)

    def test_ask_skipheal_batch_limit_5_and_mixed_responses_never_link_prose(self):
        cards = [
            ({"id": "omp-antigravity-cli-scoped-blocks-a", "s": "planned", "t": "A"}, "trading engine deploy", ""),
            ({"id": "omp-antigravity-cli-scoped-blocks-b", "s": "planned", "t": "B"}, "trading engine deploy", ""),
            ({"id": "omp-antigravity-cli-scoped-blocks-c", "s": "planned", "t": "C"}, "trading engine deploy", ""),
            ({"id": "omp-antigravity-cli-scoped-blocks-d", "s": "planned", "t": "D"}, "trading engine deploy", ""),
            ({"id": "omp-antigravity-cli-scoped-blocks-e", "s": "planned", "t": "E"}, "trading engine deploy", ""),
            ({"id": "overflow-card-6", "s": "planned", "t": "F"}, "trading engine deploy", ""),
        ]
        led = {}
        qid_a = AG._heal_qid(cards[0][0]["id"])
        qid_d = AG._heal_qid(cards[3][0]["id"])
        payload = {
            "url": "https://discord.com/channels/1/2/100",
            "asks": [{"setId": "s1", "questions": [{"id": qid_a, "url": "https://discord.com/channels/1/2/201"}]}],
            "stillOpen": [{"question": f"🧱 `{cards[1][0]['id']}`: B", "url": "https://discord.com/channels/1/2/202"}],
            "alreadyAnswered": [{"question": f"🧱 `{cards[2][0]['id']}`: C", "answer": ["Mistake: start it"], "url": "https://discord.com/channels/1/2/50"}],
            "decided": [{"setId": "d1", "id": qid_d, "question": f"🧱 `{cards[3][0]['id']}`: D", "choice": "Keep parked", "kind": "pick", "url": "https://discord.com/channels/1/2/51"}],
        }
        mc_calls = []
        def fake_run(cmd, **kw):
            mc_calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with mock.patch("urllib.request.urlopen", return_value=io.BytesIO(json.dumps(payload).encode())), \
             mock.patch("subprocess.run", side_effect=fake_run), \
             mock.patch.object(AG.SP, "_now_ms", return_value=self.now), \
             mock.patch.object(AG, "log"):
            AG.ask_skipheal(cards, led, dry_run=False)

        q_calls = [cmd for cmd in mc_calls if len(cmd) > 2 and cmd[1] == "q"]
        self.assertEqual(q_calls, [
            [AG.SP.MC, "q", cards[0][0]["id"], "https://discord.com/channels/1/2/201"],
            [AG.SP.MC, "q", cards[1][0]["id"], "https://discord.com/channels/1/2/202"],
        ])
        self.assertEqual(led[cards[2][0]["id"]].get("alreadyAnsweredMs"), self.now)
        self.assertNotIn("askedMs", led[cards[2][0]["id"]])
        self.assertEqual(led[cards[3][0]["id"]].get("decidedMs"), self.now)
        self.assertNotIn("askedMs", led[cards[3][0]["id"]])
        self.assertEqual(led[cards[4][0]["id"]].get("postFailedMs"), self.now)
        self.assertNotIn("overflow-card-6", led)

    def test_skipheal_due_preserves_latches_and_handles_missing_sincems(self):
        c = {"id": "c-latch", "s": "planned", "t": "T"}
        led_no_since = {"c-latch": {"postFailedMs": self.now - 7 * 3600_000, "reason": "trading engine deploy"}}
        due = AG.skipheal_due([c], [("c-latch", "trading engine deploy")], {}, led_no_since, self.now)
        self.assertEqual(due, [])
        self.assertEqual(led_no_since["c-latch"]["sinceMs"], self.now)

        led = {"c-latch": {"sinceMs": self.now, "reason": "trading engine deploy", "alreadyAnsweredMs": self.now, "answeredReason": "trading engine deploy"}}
        AG.skipheal_due([{"id": "c-latch", "s": "backlog", "t": "T"}], [("c-latch", "trading engine deploy")], {}, led, self.now + 60_000)
        self.assertIn("c-latch", led)
        AG.skipheal_due([c], [], {}, led, self.now + 120_000)
        self.assertIn("c-latch", led)
        self.assertEqual(AG.skipheal_due([c], [("c-latch", "trading engine deploy")], {}, led, self.now + 48 * 3600_000), [])

        c_rc = {"id": "c-rc", "s": "partial", "t": "RC", "triesFrom": str(self.now + 1000)}
        why_rc = "auto-started 2 times already (needs a person)"
        led_rc = {"c-rc": {"sinceMs": self.now - 4000_000, "reason": why_rc, "alreadyAnsweredMs": self.now, "answeredReason": why_rc}}
        AG.skipheal_due([c_rc], [("c-rc", why_rc)], {}, led_rc, self.now + 2000)
        self.assertNotIn("alreadyAnsweredMs", led_rc["c-rc"])

    def test_classify_card_jobs_stale_vs_live_fail_closed_and_tab_labels(self):
        """Card fix-queued-already-running-limbo: mc-autogrind does not skip a planned card when its old pane is
        gone/done/dead/stale-blocked, skips when live/unit/reserved/recent-idle, and fails closed on Herdr outage."""
        now_ms = int(AG.datetime.datetime(2026, 12, 1, 18, 0, 0, tzinfo=AG.datetime.timezone.utc).timestamp() * 1000)
        old_iso = "2026-12-01T17:00:00+00:00"
        recent_iso = "2026-12-01T17:58:00+00:00"
        base = {
            "byId": {},
            "holds": {},
            "cfg": dict(AG.DEFAULTS),
            "queued": set(),
            "recent": {},
            "tries": {},
            "progress": {},
            "receipts": {},
            "freeze": None,
            "stack": "meta-dev",
            "now": now_ms,
            "taskText": GOOD_TASK,
            "panesAtMs": now_ms,
            "deadPaneFn": lambda _p: None,
        }
        c_pl = {
            "id": "pl-1",
            "s": "planned",
            "t": "Planned code card ready for restart",
            "n": "Detailed note explaining the exact bugfix scope and verification steps.",
            "src": "https://discord.com/channels/1/2/3",
            "risk": "code",
            "job": "wB:p46J",
            "cts": now_ms - 600_000,
        }

        # 1. Fail closed whenever Herdr returns empty [] (panesOk=False), EVEN if running.json is fresh
        run_fresh_done = {"jobsOk": True, "jobs": [{"id": "wB:p46J", "status": "done", "active": old_iso}]}
        self.assertEqual(
            AG.skip_reason(c_pl, {**base, "allPanes": [], "panesOk": False, "running": None}),
            "already has a job (wB:p46J)",
        )
        self.assertEqual(
            AG.skip_reason(c_pl, {**base, "allPanes": [], "panesOk": False, "running": run_fresh_done}),
            "already has a job (wB:p46J)",
        )
        # 1b. Non-planned (partial) card with stale pane stays gated (never exempts sweep-dup-live-job)
        c_part = {**c_pl, "s": "partial"}
        self.assertEqual(
            AG.skip_reason(c_part, {**base, "allPanes": [], "panesOk": True}),
            "already has a job (wB:p46J)",
        )

        # 2. Gone pane (panesOk=True, pane absent) -> stale -> NOT skipped
        self.assertIsNone(AG.skip_reason(c_pl, {**base, "allPanes": [], "panesOk": True}))

        # 3. Done pane -> stale -> NOT skipped
        p_done = {"pane_id": "wB:p46J", "tab_id": "wB:t1", "agent_status": "done", "terminal_title": "repo"}
        self.assertIsNone(AG.skip_reason(c_pl, {**base, "allPanes": [p_done], "panesOk": True}))

        # 4. Stale blocked pane (no activity within RECENT_S) -> stale -> NOT skipped
        p_blk = {"pane_id": "wB:p46J", "tab_id": "wB:t1", "agent_status": "blocked", "terminal_title": "π > SIGNAL"}
        self.assertIsNone(AG.skip_reason(c_pl, {**base, "allPanes": [p_blk], "panesOk": True}))

        # 5. Live working pane -> live -> skipped
        p_work = {"pane_id": "wB:p46J", "tab_id": "wB:t1", "agent_status": "working", "terminal_title": "π ⠇ WORK"}
        self.assertEqual(
            AG.skip_reason(c_pl, {**base, "allPanes": [p_work], "panesOk": True}),
            "already has a job (wB:p46J)",
        )

        # 6. Dead working pane (deadPaneFn returns reason) -> stale -> NOT skipped
        self.assertIsNone(
            AG.skip_reason(c_pl, {**base, "allPanes": [p_work], "panesOk": True, "deadPaneFn": lambda _p: "dead OMP pane"})
        )

        # 7. Active Boat/Mac worker pane -> live -> skipped
        self.assertEqual(
            AG.skip_reason(c_pl, {**base, "allPanes": [p_blk], "panesOk": True, "workerPanes": {"wB:p46J"}}),
            "already has a job (wB:p46J)",
        )

        # 8. Active reservation -> live -> skipped
        self.assertEqual(
            AG.skip_reason(c_pl, {**base, "allPanes": [], "panesOk": True, "reservations": [{"card": "pl-1"}]}),
            "already has a job (wB:p46J)",
        )

        # 9. Fresh spawn within SP.LAUNCH_HOLD_S (180 s) -> live -> skipped
        self.assertEqual(
            AG.skip_reason(c_pl, {**base, "allPanes": [p_blk], "panesOk": True,
                                  "spawned": [{"card": "pl-1", "pane": "wB:p46J", "tsMs": now_ms - 60_000}]}),
            "already has a job (wB:p46J)",
        )

        # 10. Newer card (cts > panesAtMs) -> live -> skipped
        self.assertEqual(
            AG.skip_reason({**c_pl, "cts": now_ms + 1000}, {**base, "allPanes": [], "panesOk": True}),
            "already has a job (wB:p46J)",
        )

        # 11. Idle OMP pane with recent activity (< 600 s) -> live; with old activity (> 600 s) -> stale
        p_idle = {"pane_id": "wB:p46J", "tab_id": "wB:t1", "agent_status": "idle", "terminal_title": "π > IDLE"}
        run_recent = {"jobsOk": True, "jobs": [{"id": "wB:p46J", "status": "idle", "active": recent_iso}]}
        run_old = {"jobsOk": True, "jobs": [{"id": "wB:p46J", "status": "idle", "active": old_iso}]}
        self.assertEqual(
            AG.skip_reason(c_pl, {**base, "allPanes": [p_idle], "panesOk": True, "running": run_recent}),
            "already has a job (wB:p46J)",
        )
        self.assertIsNone(
            AG.skip_reason(c_pl, {**base, "allPanes": [p_idle], "panesOk": True, "running": run_old})
        )

        # 12. Non-ID job tag (tabLabel): fail closed without fresh running.json; resolved via running.json
        c_lbl = {**c_pl, "job": "MyTabLabel"}
        self.assertEqual(
            AG.skip_reason(c_lbl, {**base, "allPanes": [p_done], "panesOk": True, "running": None}),
            "already has a job (MyTabLabel)",
        )
        run_lbl_done = {"jobsOk": True, "jobs": [{"id": "wB:p46J", "tabLabel": "MyTabLabel", "status": "done", "active": old_iso}]}
        self.assertIsNone(
            AG.skip_reason(c_lbl, {**base, "allPanes": [p_done], "panesOk": True, "running": run_lbl_done})
        )
        run_lbl_work = {"jobsOk": True, "jobs": [{"id": "wB:p46J", "tabLabel": "MyTabLabel", "status": "working", "active": recent_iso}]}
        self.assertEqual(
            AG.skip_reason(c_lbl, {**base, "allPanes": [p_work], "panesOk": True, "running": run_lbl_work}),
            "already has a job (MyTabLabel)",
        )


if __name__ == "__main__":
    unittest.main()
