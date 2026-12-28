#!/usr/bin/env python3
"""Unit tests for card blocked-receipt-structured-autoresume:
structured time-gated blocked receipt auto-resume (--until / --window only, no prose parser),
non-poisoning R11 handling for time/sandbox waits, fail-closed loop/security guards,
mc-audit F1/F8/F5/buckets, and mc-unblock own_gates isolate-off trace.
Run: python3 scripts/test_mc_blocked_autoresume.py"""
import contextlib
import datetime
import importlib.machinery
import importlib.util
import os
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "kit", "bin"))
# Card boat-out-of-hours-rig-fallback: run() with a test clock must not write the live mc-spawn state or call Boat.
_STATE_TD = tempfile.TemporaryDirectory()
os.environ["MC_SPAWN_STATE"] = _STATE_TD.name
os.environ["MC_BOAT_BILLING_CHECK"] = "0"

import mc_gates  # noqa: E402


def _load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


AG = _load("mc_autogrind_autoresume_mod", os.path.join(HERE, "mc-autogrind"))
AC = _load("mc_autoclear_autoresume_mod", os.path.join(ROOT, "kit", "bin", "mc-autoclear"))
AU = _load("mc_audit_autoresume_mod", os.path.join(HERE, "mc-audit"))
UB = _load("mc_unblock_autoresume_mod", os.path.join(HERE, "mc-unblock"))

# 2026-11-27 12:30:00 EST (-05:00)
REC_DT = datetime.datetime(2026, 11, 27, 12, 30, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=-5)))
REC_MS = int(REC_DT.timestamp() * 1000)
BEFORE_1315_MS = int(datetime.datetime(2026, 11, 27, 13, 0, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=-5))).timestamp() * 1000)
AFTER_1315_MS = int(datetime.datetime(2026, 11, 27, 13, 55, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=-5))).timestamp() * 1000)
ISO_MSG = "Chief starts it outside the sandbox: mc-spawn --isolate service-deploy|off"


class ReceiptGatesTests(unittest.TestCase):
    def test_receipt_time_gate_structured_only(self):
        # 1) Structured until
        u, src = mc_gates.receipt_time_gate({"result": "blocked", "until": "2026-11-28T06:30:00-05:00", "tsMs": REC_MS})
        self.assertEqual((u, src), ("2026-11-28T06:30:00-05:00", "until"))
        # 2) Structured window (with valid tsMs)
        u, src = mc_gates.receipt_time_gate({"result": "blocked", "window": "remotevps-deploy", "tsMs": REC_MS})
        self.assertEqual(src, "window")
        self.assertTrue(u and mc_gates.until_valid(u))
        # 3) Prose-only timestamps MUST NOT be parsed (no prose parser)
        for prose in (
            "Waiting for 13:15 ET rollout.",
            "Recheck at 2026-11-28 06:30 ET.",
            "Resume after 2026-11-30.",
            "After 09:00-10:00 ET open, feed had 0 rows.",
            "After 2026-11-27 14:00-15:00 UTC, feed had 0 rows.",
        ):
            self.assertEqual(
                mc_gates.receipt_time_gate({"result": "blocked", "summary": prose, "tsMs": REC_MS}),
                (None, ""),
                prose,
            )

    def test_receipt_time_gate_fail_closed_negatives(self):
        # Unstamped --window receipt fails closed
        self.assertEqual(
            mc_gates.receipt_time_gate({"result": "blocked", "window": "remotevps-deploy"}),
            (None, ""),
        )
        # Non-finite / boolean tsMs fails closed
        self.assertIsNone(mc_gates.receipt_ts_s({"tsMs": True}))
        self.assertIsNone(mc_gates.receipt_ts_s({"tsMs": float("nan")}))
        # Invalid until or unknown window fails closed
        self.assertEqual(mc_gates.receipt_time_gate({"result": "blocked", "until": "not-a-date", "tsMs": REC_MS}), (None, ""))
        self.assertEqual(mc_gates.receipt_time_gate({"result": "blocked", "window": "unknown-win", "tsMs": REC_MS}), (None, ""))
        # NO_AUTO_RESUME / CI / external / isolate-off reject even structured until
        for bad_summ in (
            "Do not let autogrind start it; waits until tomorrow",
            "Don’t let mc-autogrind resume; wait until tomorrow",
            "Blocked by the job sandbox; retry later",
            "waiting on CI for PR #42",
            "gh pr checks still pending",
            "⛔ External: waiting on Blueprint API",
            "external dependency unresolved",
            "Needs mc-spawn --isolate off",
            "Needs an unisolated host run",
        ):
            self.assertEqual(
                mc_gates.receipt_time_gate({
                    "result": "blocked", "until": "2026-11-28T06:30:00-05:00", "summary": bad_summ, "tsMs": REC_MS
                }),
                (None, ""),
                bad_summ,
            )
        # Non-blocked receipt returns (None, "")
        self.assertEqual(
            mc_gates.receipt_time_gate({"result": "done", "until": "2026-11-28T06:30:00-05:00", "tsMs": REC_MS}),
            (None, ""),
        )

    def test_receipt_and_note_isolate_off_and_active_receipt(self):
        for summ in (
            "Needs Chief: start outside the job sandbox (mc-spawn --isolate off)",
            "Blocked by bwrap; run with --isolate=off on the rig",
            "Requires unsandboxed host run to touch ~/.local/share/harness-tick",
            "Needs an unisolated run for host cleanup",
            "For Chief: start outside mc-isolate to run systemctl --user",
            "Needs a non-isolated session for host agents line",
            "Needs a non isolated session; do not auto-start in the sandbox again",
            "Do not auto-start it in the sandbox again",
            "Don\u2019t auto-start in the sandbox again",
            "Needs a host-level (isolate-off) rig session to run restart-when-idle.sh",
            "This /tmp isolated session has empty MC_ISOLATE_BROKERED_CHECKOUTS so mc-push-broker refused host-op systemd-run",
            # Card autogrind-outside-the-sandbox-wording: the 05:04 receipt of orphan-pr-example-org-os-217 and the one of
            # vertex-web-release-add-pr719.
            "The mailbox folder is read-only in this job sandbox, so the login email cannot be read here. A session on "
            "omarchy-rig outside the sandbox runs: node check.mjs, posts the 4 pictures",
            "Left for Chief: run bash install-follower.sh on omarchy-rig outside the sandbox; exit 0 = close this card",
            "Needs Chief: start outside the sandbox (owner approved)",
            "One step must run outside of this sandbox",
            "Run it outside this job sandbox",
            "mc-push-broker: refused: empty MC_ISOLATE_BROKERED_CHECKOUTS",
        ):
            self.assertTrue(mc_gates.receipt_needs_isolate_off({"result": "blocked", "summary": summ}), summ)
        for summ in (
            "Needs Chief: start outside the boat sandbox",
            # A Boat job's sandbox: a start on the rig (in the job sandbox) already leaves it.
            "RemoteVPS web deploy is outside Boat sandbox scope",
            "Run it outside the boat.dev sandbox",
            "Run it outside the cloud sandbox",
            "The file is outside the sandbox-image folder",
            "Observed the words 'start it outside the sandbox' in a receipt",
            "The login works in the sandbox; the outside page is down",
            "Sandbox auto-start works; isolated tests pass",
            "Do not auto-start yet, rerun in the sandbox again",
            "Fix: never auto-start daemons in the sandbox",
            "Observed card note 'Needs mc-spawn --isolate off' in meta-dev bug",
            "Card fix-isolate-off-bug is waiting on CI",
            "Document how MC_ISOLATE_BROKERED_CHECKOUTS works in docs/README.md",
        ):
            self.assertFalse(mc_gates.receipt_needs_isolate_off({"result": "blocked", "summary": summ}), summ)
        self.assertFalse(mc_gates.receipt_needs_isolate_off({"result": "done", "summary": "mc-spawn --isolate off"}))
        self.assertTrue(mc_gates.note_needs_isolate_off("🧾 Receipt blocked: host run [waits for host run outside sandbox]"))
        self.assertTrue(mc_gates.note_needs_isolate_off("Needs Chief: start outside the job sandbox"))
        self.assertFalse(mc_gates.note_needs_isolate_off("📨 answered 10:11: A session outside the sandbox does the check"))
        self.assertFalse(mc_gates.note_needs_isolate_off("Observed 'Needs mc-spawn --isolate off' in test"))
        self.assertFalse(mc_gates.note_needs_isolate_off("Resolved task [autogrind: releasable-card menu open (isolate-off)]"))

        # active_blocked_receipt freshness & card-id checks
        c = {"id": "c1", "receipt": str(REC_MS)}
        r_ok = {"card": "c1", "result": "blocked", "tsMs": REC_MS}
        r_newer = {"card": "c1", "result": "blocked", "tsMs": REC_MS + 1000}
        r_old = {"card": "c1", "result": "blocked", "tsMs": REC_MS - 1000}
        r_wrong = {"card": "c2", "result": "blocked", "tsMs": REC_MS}
        self.assertIs(mc_gates.active_blocked_receipt(c, r_ok), r_ok)
        self.assertIs(mc_gates.active_blocked_receipt(c, r_newer), r_newer)
        self.assertIsNone(mc_gates.active_blocked_receipt(c, r_old))
        self.assertIsNone(mc_gates.active_blocked_receipt(c, r_wrong))


class AutoclearR11Tests(unittest.TestCase):
    def test_r11_structured_time_gate_and_isolate_off_with_nonlive_src(self):
        src_url = "https://discord.com/channels/1/2/999"
        # 1) Structured --until + non-live src -> partial + until (NOT blocked / "must post an ask")
        rec_struct = {"result": "blocked", "summary": "Rollout later", "until": "2026-11-28T06:30:00-05:00", "src": src_url, "tsMs": REC_MS}
        acts = AC.r11({"id": "c-u", "s": "running"}, rec_struct, REC_MS, live_ids=set())
        set_act = next(a for a in acts if a[0] == "set")
        self.assertEqual(set_act[1][1], "partial")
        self.assertIn("[waits until 2026-11-28T06:30:00-05:00]", set_act[1][2])
        self.assertNotIn("must post an ask", set_act[1][2])
        self.assertIn(("field", ["c-u", "until", "2026-11-28T06:30:00-05:00", "--expect", "-"], "R11 receipt until"), acts)
        self.assertIn(("field", ["c-u", "src", src_url], "R11 receipt link"), acts)

        # 2) Structured --window + non-live src -> partial + until (window opening)
        rec_win = {"result": "blocked", "summary": "Wait for deploy window", "window": "remotevps-deploy", "src": src_url, "tsMs": REC_MS}
        acts_w = AC.r11({"id": "c-w", "s": "running"}, rec_win, REC_MS, live_ids=set())
        set_w = next(a for a in acts_w if a[0] == "set")
        self.assertEqual(set_w[1][1], "partial")
        self.assertIn("(remotevps-deploy window)", set_w[1][2])
        self.assertNotIn("must post an ask", set_w[1][2])

        # 3) Prose-only time wait + non-live src is NOT parsed -> stays blocked ("must post an ask")
        rec_prose = {"result": "blocked", "summary": "Waiting for 13:15 ET rollout", "src": src_url, "tsMs": REC_MS}
        acts_p = AC.r11({"id": "c-p", "s": "running"}, rec_prose, REC_MS, live_ids=set())
        set_p = next(a for a in acts_p if a[0] == "set")
        self.assertEqual(set_p[1][1], "blocked")
        self.assertIn("no open menu", set_p[1][2])

        # 4) Live open menu q still goes to waiting + action even if until present
        q_url = "https://discord.com/channels/1/2/777"
        rec_live_q = {"result": "blocked", "summary": "Need owner choice", "q": q_url, "until": "2026-11-28T06:30:00-05:00", "tsMs": REC_MS}
        acts_q = AC.r11({"id": "c-q", "s": "running"}, rec_live_q, REC_MS, live_ids={"777"})
        set_q = next(a for a in acts_q if a[0] == "set")
        self.assertEqual(set_q[1][1], "waiting")
        self.assertIn("--action", set_q[1])

        # 5) Outside-sandbox receipt + non-live src -> partial, flag does NOT inject literal "--isolate off"
        rec_iso = {"result": "blocked", "summary": "Needs Chief: start outside the job sandbox for ingest", "src": src_url, "tsMs": REC_MS}
        acts_iso = AC.r11({"id": "c-iso", "s": "running"}, rec_iso, REC_MS, live_ids=set())
        set_iso = next(a for a in acts_iso if a[0] == "set")
        self.assertEqual(set_iso[1][1], "partial")
        self.assertIn("[waits for host run outside sandbox]", set_iso[1][2])
        self.assertNotIn("--isolate off", set_iso[1][2])
        self.assertNotIn("must post an ask", set_iso[1][2])

        # Card autogrind-outside-the-sandbox-wording: the bare words get the same tag; "the Boat sandbox" gets none.
        for where, tagged in (("the sandbox", True), ("the Boat sandbox", False)):
            rec_bare = {"result": "blocked", "summary": f"A session on omarchy-rig outside {where} runs: node check.mjs", "tsMs": REC_MS}
            set_bare = next(a for a in AC.r11({"id": "c-bare", "s": "running"}, rec_bare, REC_MS, live_ids=set()) if a[0] == "set")
            self.assertEqual("[waits for host run outside sandbox]" in set_bare[1][2], tagged, where)

        # Elevated-profile card after R11 applies "outside the job sandbox" receipt is NOT poisoned by ISOLATE_OFF_NOTE
        elev = {"id": "c-iso", "s": "planned", "risk": "ingest-install", "autostart": "1", "n": set_iso[1][2]}
        ctx = {"byId": {}, "cfg": dict(AG.DEFAULTS), "stack": "vertex", "now": AFTER_1315_MS,
               "taskText": "Flow: short\nRisk: ingest-install\n## Acceptance check\n- ok\n"}
        self.assertNotEqual(AG.skip_reason(elev, ctx), "needs unsandboxed host run (Chief: mc-spawn --isolate off)")
        # Non-elevated card manually moved to planned with [waits for host run outside sandbox] STILL skips isolate-off!
        non_elev = {"id": "c-iso", "s": "planned", "risk": "code", "n": "🧾 Receipt blocked: host step [waits for host run outside sandbox]"}
        self.assertEqual(AG.skip_reason(non_elev, ctx), "needs unsandboxed host run (Chief: mc-spawn --isolate off)")

        # 6) External wait with non-live src stays blocked
        rec_ext = {"result": "blocked", "summary": "Part B waits on Blueprint API access", "src": src_url, "tsMs": REC_MS}
        acts_ext = AC.r11({"id": "c-ext", "s": "running"}, rec_ext, REC_MS, live_ids=set())
        set_ext = next(a for a in acts_ext if a[0] == "set")
        self.assertEqual(set_ext[1][1], "blocked")
        self.assertIn("no open menu", set_ext[1][2])


class AutogrindTimeGateTests(unittest.TestCase):
    def setUp(self):
        AG._ANSWERED_CACHE.clear()
        AG._APPROVED_CACHE.clear()

    def test_structured_time_gate_blocked_lifecycle(self):
        rec = {"card": "c-tg", "result": "blocked", "until": "2026-11-27T13:15:00-05:00",
               "summary": "Waiting for 13:15 ET rollout",
               "src": "https://discord.com/channels/1/2/10", "tsMs": REC_MS}
        card = {"id": "c-tg", "t": "Rollout feature", "s": "partial", "risk": "code",
                "n": "🧾 Receipt blocked (11-27 12:30): Waiting for 13:15 ET rollout. [waits until 2026-11-27T13:15:00-05:00]",
                "receipt": str(REC_MS), "src": "https://discord.com/channels/1/2/10"}
        rmap = {"c-tg": rec}
        # Before 13:15 ET: candidate is True, pickup is None, skip_reason holds with until + exact ETA in gates_of
        self.assertTrue(AG.time_gate_blocked_candidate(card, rmap))
        self.assertTrue(AG.is_candidate(card, rmap, {}, now=BEFORE_1315_MS))
        self.assertIsNone(AG.pickup_reason(card, rmap, {}, now=BEFORE_1315_MS))
        ctx_before = {"byId": {}, "cfg": dict(AG.DEFAULTS), "stack": "infra", "now": BEFORE_1315_MS,
                      "today": datetime.date(2026, 11, 27), "receipts": rmap,
                      "taskText": "Flow: short\n## Acceptance check\n- ok\n"}
        why = AG.skip_reason(card, ctx_before)
        self.assertTrue(why and "2026-11-27T13:15:00-05:00" in why, why)
        gs = AG.gates_of(card, ctx_before)
        self.assertEqual(gs[0]["rule"], "until")
        self.assertEqual(gs[0]["eta"], "2026-11-27T13:15:00-05:00")
        # riskOnly (spawnq) does not hold on receipt until
        self.assertIsNone(AG.skip_reason(card, {**ctx_before, "riskOnly": True}))

        # After 13:15 ET: pickup_reason == "time gate passed", skip_reason == None (even without risk=code)
        unstructured = {k: v for k, v in card.items() if k != "risk"}
        self.assertEqual(AG.pickup_reason(unstructured, rmap, {}, now=AFTER_1315_MS), "time gate passed")
        ctx_after = {**ctx_before, "now": AFTER_1315_MS}
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as tf:
            tf.write("Flow: short\n## Acceptance check\n- ok\n")
            tpath = tf.name
        try:
            with mock.patch.object(AG, "task_path", return_value=tpath):
                self.assertIsNone(AG.skip_reason(unstructured, ctx_after))
                # Hard 6-gate cards (destructive/orders/secrets/money/paid-cost/risk-settings) STILL held after expiry!
                self.assertIn("destructive", AG.skip_reason({**card, "risk": "destructive"}, ctx_after))
                self.assertIn("orders/arming", AG.skip_reason({**card, "risk": "orders"}, ctx_after))
                self.assertIn("secrets", AG.skip_reason({**card, "risk": "secrets"}, ctx_after))
        finally:
            os.unlink(tpath)

        # Prose-only blocked receipt without card/receipt until or window is NOT a time_gate_blocked_candidate
        rec_prose = {"card": "c-pr", "result": "blocked", "summary": "Waiting for 13:15 ET rollout",
                     "src": "https://discord.com/channels/1/2/10", "tsMs": REC_MS}
        card_prose = {"id": "c-pr", "t": "Prose card", "s": "blocked", "risk": "code", "receipt": str(REC_MS)}
        self.assertFalse(AG.time_gate_blocked_candidate(card_prose, {"c-pr": rec_prose}))
        self.assertIsNone(AG.pickup_reason(card_prose, {"c-pr": rec_prose}, {}, now=AFTER_1315_MS))

    def test_guards_stale_planned_newer_receipt_no_auto_resume_isolate_off_and_loop(self):
        rec = {"card": "c-bb", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "blockedBy": ["b1"], "tsMs": REC_MS}
        card = {"id": "c-bb", "s": "partial", "until": "2026-11-27T13:15:00-05:00", "receipt": str(REC_MS)}
        # by_id=None with blockedBy -> fail closed (None)
        self.assertIsNone(AG.pickup_reason(card, {"c-bb": rec}, None, now=AFTER_1315_MS))
        # open blocker -> None
        self.assertIsNone(AG.pickup_reason(card, {"c-bb": rec}, {"b1": {"id": "b1", "s": "running"}}, now=AFTER_1315_MS))
        # blocker done -> resumes
        self.assertIn(AG.pickup_reason(card, {"c-bb": rec}, {"b1": {"id": "b1", "s": "done"}}, now=AFTER_1315_MS),
                      ("blockers done", "time gate passed"))
        # Unsynced rec["blockedBy"] on expired time-gate card MUST still hold in skip_reason() & gates_of()!
        bb_ctx = {"byId": {"b1": {"id": "b1", "s": "running"}}, "cfg": dict(AG.DEFAULTS), "stack": "infra",
                  "now": AFTER_1315_MS, "receipts": {"c-bb": rec}, "taskText": "Flow: short\n## Acceptance check\n- ok\n"}
        self.assertEqual(AG.skip_reason(card, bb_ctx), "blocked by b1")
        self.assertEqual(AG.gates_of(card, bb_ctx)[0]["rule"], "blocked-by")
        # Stale receipt blockedBy on a planned card MUST NOT block it
        pl_bb = {"id": "c-pl-bb", "s": "planned", "risk": "code"}
        pl_rec = {"card": "c-pl-bb", "result": "blocked", "blockedBy": ["b1"], "tsMs": REC_MS}
        self.assertNotEqual(AG.skip_reason(pl_bb, {**bb_ctx, "receipts": {"c-pl-bb": pl_rec}}), "blocked by b1")
        # Newer receipt than card["receipt"] -> accepted; strictly older -> rejected
        self.assertTrue(AG.time_gate_blocked_candidate({**card, "receipt": str(REC_MS - 5000)}, {"c-bb": rec}))
        self.assertFalse(AG.time_gate_blocked_candidate({**card, "receipt": str(REC_MS + 5000)}, {"c-bb": rec}))

        # Stale receipt on a planned/backlog card MUST NOT re-impose until via _effective_time_card
        planned_c = {"id": "c-pl", "s": "planned", "risk": "code"}
        stale_rec = {"card": "c-pl", "result": "blocked", "until": "2099-01-01T00:00:00Z", "tsMs": REC_MS}
        self.assertEqual(AG._effective_time_card(planned_c, stale_rec), planned_c)
        self.assertIsNone(AG._gate_eta("until", "", planned_c, {"receipts": {"c-pl": stale_rec}}))

        # Open card window + future receipt until MUST still hold on receipt until!
        c_ow = {"id": "c-ow", "t": "Window plus until", "s": "partial", "risk": "code",
                "window": "remotevps-deploy", "receipt": str(REC_MS)}
        r_ow = {"card": "c-ow", "result": "blocked", "until": "2026-11-29T18:00:00-05:00",
                "summary": "Recheck Sunday evening", "tsMs": REC_MS}
        sat_ms = int(datetime.datetime(2026, 11, 28, 12, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=-5))).timestamp() * 1000)
        self.assertIsNone(AG.pickup_reason(c_ow, {"c-ow": r_ow}, {}, now=sat_ms))
        why_ow = AG.skip_reason(c_ow, {"byId": {}, "cfg": dict(AG.DEFAULTS), "stack": "infra", "now": sat_ms, "receipts": {"c-ow": r_ow}})
        self.assertTrue(why_ow and "2026-11-29T18:00:00-05:00" in why_ow, why_ow)

        # Card-level until paired with an unstructured blocked receipt STILL returns "time gate passed" & skips transient cooldown
        c_card_u = {"id": "c-cu", "t": "Card until", "s": "partial", "risk": "code",
                    "until": "2026-11-27T13:15:00-05:00", "receipt": str(REC_MS)}
        r_unstruct = {"card": "c-cu", "result": "blocked", "summary": "Temporary stall, retry later", "tsMs": AFTER_1315_MS - 60_000}
        self.assertTrue(AG.is_transient_blocked(r_unstruct))
        self.assertTrue(AG.time_gate_blocked_candidate(c_card_u, {"c-cu": r_unstruct}))
        self.assertEqual(AG.pickup_reason(c_card_u, {"c-cu": r_unstruct}, {}, now=AFTER_1315_MS), "time gate passed")
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as tf:
            tf.write("Flow: short\n## Acceptance check\n- ok\n")
            tpath = tf.name
        try:
            with mock.patch.object(AG, "task_path", return_value=tpath):
                self.assertIsNone(AG.skip_reason(c_card_u, {
                    "byId": {}, "cfg": dict(AG.DEFAULTS), "stack": "infra", "now": AFTER_1315_MS,
                    "receipts": {"c-cu": r_unstruct}, "taskText": "Flow: short\n## Acceptance check\n- ok\n",
                }))
        finally:
            os.unlink(tpath)

        # NO_AUTO_RESUME / isolate-off / external / unanswered rec.q refuse time_gate_blocked_candidate
        for bad_summ in (
            "Do not let autogrind start; waits until 13:15 ET",
            "Needs an unisolated host run; waits until 13:15 ET",
            "Needs mc-spawn --isolate off; waits until 13:15 ET",
            "⛔ External: vendor maintenance until 13:15 ET",
        ):
            r_bad = {"card": "c-bad", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "summary": bad_summ, "tsMs": REC_MS}
            c_bad = {"id": "c-bad", "s": "partial", "until": "2026-11-27T13:15:00-05:00", "receipt": str(REC_MS)}
            self.assertFalse(AG.time_gate_blocked_candidate(c_bad, {"c-bad": r_bad}), bad_summ)
            self.assertFalse(AG.is_candidate(c_bad, {"c-bad": r_bad}, {}, now=AFTER_1315_MS), bad_summ)
            self.assertIsNone(AG.pickup_reason(c_bad, {"c-bad": r_bad}, {}, now=AFTER_1315_MS), bad_summ)

        # Unanswered rec.q refuses time_gate_blocked_candidate
        r_uq = {"card": "c-uq", "result": "blocked", "until": "2026-11-27T13:15:00-05:00",
                "q": "https://discord.com/channels/1/2/555", "tsMs": REC_MS}
        c_uq = {"id": "c-uq", "s": "partial", "until": "2026-11-27T13:15:00-05:00", "receipt": str(REC_MS)}
        with mock.patch.object(AG, "answered_menu_ids", return_value=set()):
            self.assertFalse(AG.time_gate_blocked_candidate(c_uq, {"c-uq": r_uq}))

        # Bare gh pr checks / external dependency receipt is NOT transient-blocked
        for non_trans in ("gh pr checks still pending", "⛔ External: waiting on vendor", "external dependency unresolved"):
            self.assertFalse(AG.is_transient_blocked({"card": "c-nt", "result": "blocked", "summary": non_trans, "tsMs": REC_MS}), non_trans)

        # Unisolated receipt is NOT transient-blocked, NOT boat-routable, and caught by ISOLATE_OFF_NOTE
        r_uniso = {"card": "c-uniso", "result": "blocked", "summary": "Needs an unisolated host run", "tsMs": REC_MS}
        self.assertFalse(AG.is_transient_blocked(r_uniso))
        self.assertFalse(AG._boat_routable({"id": "c-uniso", "s": "partial"}, "infra", "", "auto", receipt=r_uniso))
        self.assertIn("--isolate off", AG.skip_reason(
            {"id": "c-uniso", "s": "planned", "n": "Needs an unisolated host run " + "x" * 20},
            {"byId": {}, "cfg": dict(AG.DEFAULTS), "stack": "infra", "now": AFTER_1315_MS},
        ))

        # Non-elevated --isolate off receipt refuses pickup_reason even after queued; elevated card with explicit --isolate off note still skips in skip_reason
        c_nonelev_off = {"id": "c-eo", "s": "partial", "risk": "code",
                         "queued": str(REC_MS + 10_000), "receipt": str(REC_MS)}
        r_elev_off = {"card": "c-eo", "result": "blocked", "summary": "Needs mc-spawn --isolate off", "tsMs": REC_MS}
        self.assertIsNone(AG.pickup_reason(c_nonelev_off, {"c-eo": r_elev_off}, {}, now=AFTER_1315_MS))
        c_elev_off_note = {"id": "c-eo", "s": "partial", "risk": "ingest-install", "autostart": "1",
                           "n": "🧾 Receipt blocked: Needs mc-spawn --isolate off", "queued": str(REC_MS + 10_000), "receipt": str(REC_MS)}
        # card ingest-release-answer-to-autostart: the card still skips, but an ingest card is never pointed at --isolate off
        why_elev = AG.skip_reason(c_elev_off_note, {"byId": {}, "cfg": dict(AG.DEFAULTS), "stack": "infra", "now": AFTER_1315_MS, "receipts": {"c-eo": r_elev_off}})
        self.assertIn("--isolate ingest-install", why_elev)
        self.assertNotIn("--isolate off", why_elev)

        # Already-expired time-gate receipt (until <= rec_ts) does NOT count as progress EVEN WITH --src!
        rec_past_src = {
            "card": "c-loop", "result": "blocked", "until": "2026-11-27T12:00:00-05:00",
            "src": "https://discord.com/channels/1/2/999", "tsMs": REC_MS,
        }
        self.assertNotIn("c-loop", AG.progress_ms([{"id": "c-loop", "s": "partial"}], receipts={"c-loop": rec_past_src}))
        # Genuine future time-gate receipt (until > rec_ts) DOES count as progress
        rec_fut = {"card": "c-ok", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "tsMs": REC_MS}
        self.assertEqual(AG.progress_ms([{"id": "c-ok", "s": "partial"}], receipts={"c-ok": rec_fut}).get("c-ok"), REC_MS)


class AutogrindEndToEndRunTests(unittest.TestCase):
    def _run_with_cards(self, cards_before, cards_after_launch, receipts_by_id, launch_ok=True):
        with tempfile.TemporaryDirectory() as d:
            tasks_dir = os.path.join(d, "tasks")
            os.makedirs(tasks_dir)
            for c in cards_before:
                tp = os.path.join(tasks_dir, f"{c['id']}-task.md")
                with open(tp, "w", encoding="utf-8") as f:
                    f.write("Flow: short\nRepo: /tmp/fake-repo\n## Acceptance check\n- ok\n")
                c["task"] = tp
            launched = []
            mc_calls = []

            def fake_launch(c, stack, cwd, brief, dry_run, ws=None, boat=None, model=None, reuse_wt=None, rig_need=None):
                launched.append({"id": c["id"], "brief": open(brief, encoding="utf-8").read() if os.path.isfile(brief) else ""})
                return launch_ok, "ok" if launch_ok else "err"

            def fake_subproc(cmd, **kw):
                mc_calls.append(cmd)
                return SimpleNamespace(returncode=0, stdout="", stderr="")

            call_idx = {"n": 0}
            def fake_card_list():
                call_idx["n"] += 1
                return cards_before if call_idx["n"] <= 2 else cards_after_launch

            old_vals = {k: getattr(AG, k) for k in ("MCDIR", "LEDGER", "STATUS", "STARVE", "SKIPHEAL")}
            AG.MCDIR = d
            AG.LEDGER = os.path.join(d, "autogrind.jsonl")
            AG.STATUS = os.path.join(d, "autogrind.json")
            AG.STARVE = os.path.join(d, "starve.json")
            AG.SKIPHEAL = os.path.join(d, "skipheal.json")
            try:
                args = SimpleNamespace(dry_run=False, report=False, explain=False, boat="auto", max=2)
                patches = [
                    mock.patch.object(AG, "OFF_FLAG", os.path.join(d, "off")),
                    mock.patch.object(AG, "RUN_LOCK", os.path.join(d, "autogrind.lock")),
                    mock.patch.object(AG, "STATE", d),
                    mock.patch.object(AG, "LOG", os.path.join(d, "autogrind.log")),
                    mock.patch.object(AG, "cfg", return_value={**AG.DEFAULTS, "maxPerRun": 2}),
                    mock.patch.object(AG, "usage_high", return_value=(False, "ok")),
                    mock.patch.object(AG, "quiet_now", return_value=False),
                    mock.patch.object(AG, "holds", return_value={}),
                    mock.patch.object(AG, "ledger", return_value=[]),
                    mock.patch.object(AG, "confirm_started", side_effect=lambda rows: rows),
                    mock.patch.object(AG, "clear_auto_boat_off", return_value=None),
                    mock.patch.object(AG, "quota_watch", return_value=False),
                    mock.patch.object(AG, "neon_lane_pick", return_value=(False, "off", set())),
                    mock.patch.object(AG, "boat_claude_lane_open", return_value=(False, "off")),
                    mock.patch.object(AG, "free_slots", return_value=({"infra": 2}, {"infra": "0/2"})),
                    mock.patch.object(AG, "repo_choice", return_value=("/tmp/fake-repo", "task")),
                    mock.patch.object(AG, "stale_findings", return_value=[]),
                    mock.patch.object(AG, "write_gates", return_value=None),
                    mock.patch.object(AG, "write_status", return_value=None),
                    mock.patch.object(AG, "starve_check", return_value=None),
                    mock.patch.object(AG, "save_starve", return_value=None),
                    mock.patch.object(AG, "launch", side_effect=fake_launch),
                    mock.patch.object(AG, "receipts_map", side_effect=lambda cs: {x["id"]: receipts_by_id[x["id"]] for x in cs if x["id"] in receipts_by_id}),
                    mock.patch.object(AG.SP, "card_list", side_effect=fake_card_list),
                    mock.patch.object(AG.SP, "panes", return_value=[]),
                    mock.patch.object(AG.SP, "read_jsonl", return_value=[]),
                    mock.patch.object(AG.SP, "_now_ms", return_value=AFTER_1315_MS),
                    mock.patch.object(AG.SP, "card_stack", side_effect=lambda c: c["stack"]),
                    mock.patch.object(AG.subprocess, "run", side_effect=fake_subproc),
                ]
                with contextlib.ExitStack() as stack:
                    for pm in patches:
                        stack.enter_context(pm)
                    rc = AG.run(args)
                return rc, launched, mc_calls
            finally:
                for k, v in old_vals.items():
                    setattr(AG, k, v)

    def test_run_launches_time_gate_and_cas_clears_only_when_unchanged_and_ok(self):
        c_tg = {"id": "c-tg", "t": "Time gate card", "s": "partial", "risk": "code", "stack": "infra",
                "until": "2026-11-27T13:15:00-05:00", "receipt": str(REC_MS)}
        r_tg = {"card": "c-tg", "result": "blocked", "until": "2026-11-27T13:15:00-05:00",
                "summary": "Waiting for 13:15 ET", "tsMs": REC_MS}
        # 1) Normal success + unchanged until -> launches and clears until
        rc, launched, mc_calls = self._run_with_cards([dict(c_tg)], [dict(c_tg)], {"c-tg": r_tg}, launch_ok=True)
        self.assertEqual(rc, 0)
        self.assertEqual([x["id"] for x in launched], ["c-tg"])
        self.assertIn("▶️ Restarting: time gate passed", launched[0]["brief"])
        self.assertTrue(any(cmd[-4:] == ["field", "c-tg", "until", "-"] for cmd in mc_calls), mc_calls)

        # 2) Concurrent update wrote a new future until before post-launch clear -> CAS refuses to clobber it
        c_tg_concurrent = {**c_tg, "until": "2026-11-28T06:30:00-05:00"}
        rc2, _, mc_calls2 = self._run_with_cards([dict(c_tg)], [c_tg_concurrent], {"c-tg": r_tg}, launch_ok=True)
        self.assertEqual(rc2, 0)
        self.assertFalse(any(cmd[-4:] == ["field", "c-tg", "until", "-"] for cmd in mc_calls2), mc_calls2)

        # 3) Failed launch -> never clears until
        rc3, _, mc_calls3 = self._run_with_cards([dict(c_tg)], [dict(c_tg)], {"c-tg": r_tg}, launch_ok=False)
        self.assertEqual(rc3, 0)
        self.assertFalse(any(cmd[-4:] == ["field", "c-tg", "until", "-"] for cmd in mc_calls3), mc_calls3)


class AuditIntegrationTests(unittest.TestCase):
    def test_f1_f8_buckets_and_f5_with_freshness_and_precedence(self):
        src_url = "https://discord.com/channels/1/2/10"
        c_past = {"id": "c-past", "s": "blocked", "src": src_url, "until": "2026-11-27T13:15:00-05:00",
                  "cts": REC_MS, "receipt": str(REC_MS), "task": "/tmp/t.md",
                  "n": "🧾 Receipt blocked (11-27 12:30): Waiting for 13:15 ET."}
        c_fut = {"id": "c-fut", "s": "blocked", "src": src_url, "cts": REC_MS, "receipt": str(REC_MS),
                 "task": "/tmp/t.md", "n": "🧾 Receipt blocked (11-27 12:30): Waiting for 13:15 ET."}
        c_iso = {"id": "c-iso", "s": "partial", "cts": REC_MS, "receipt": str(REC_MS), "task": "/tmp/t.md",
                 "n": "🧾 Receipt blocked (11-27 12:30): Needs host run [waits for host run outside sandbox]"}
        c_open_b = {"id": "open-b", "s": "running", "job": "w1"}
        c_bb_open = {"id": "c-bb", "s": "partial", "until": "2026-11-27T13:15:00-05:00",
                     "blockedBy": ["open-b"], "cts": REC_MS, "receipt": str(REC_MS), "task": "/tmp/t.md"}
        recs = {
            "c-past": {"card": "c-past", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "tsMs": REC_MS, "summary": "Wait"},
            "c-fut": {"card": "c-fut", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "tsMs": REC_MS, "summary": "Wait"},
            "c-iso": {"card": "c-iso", "result": "blocked", "tsMs": REC_MS, "summary": "Needs mc-spawn --isolate off"},
            "c-bb": {"card": "c-bb", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "blockedBy": ["open-b"], "tsMs": REC_MS},
        }
        base_ctx = {
            "now": AFTER_1315_MS / 1000.0,
            "holds": {},
            "receipts": recs,
            "jobs": [],
            "item_jobs": {},
            "item_units": {},
            "services": [],
            "flow": set(),
            "qflow": set(),
            "jobs_ok": True,
            "boot": "b1",
            "fail_tries": {},
            "skipheal": {},
            "task_exists": lambda _it: True,
        }

        # 1) F8 fires on expired structured time gate even for legacy s=blocked+src
        found = AU.audit([c_past], base_ctx)
        self.assertTrue(any(f["id"] == "c-past" and f["kind"] == "gate-passed" for f in found), found)

        # 2) Newer future receipt until suppresses F8 even when card holds an older expired until
        r_newer_fut = {"card": "c-past", "result": "blocked", "until": "2026-11-28T06:30:00-05:00", "tsMs": REC_MS + 1000, "summary": "Later"}
        found_nf = AU.audit([c_past], {**base_ctx, "receipts": {**recs, "c-past": r_newer_fut}})
        self.assertFalse(any(f["id"] == "c-past" and f["kind"] == "gate-passed" for f in found_nf), found_nf)

        # 3) buckets before 13:15 ET: structured time gate -> gated; isolate-off -> gated (unified trace msg); 0 unclassified
        b_before = AU.buckets([c_fut, c_iso], [], {**base_ctx, "now": BEFORE_1315_MS / 1000.0}, {})
        self.assertEqual(b_before["unclassified"], [])
        self.assertIn("c-fut", [x["id"] for x in b_before["gated"]])
        iso_entry = next(x for x in b_before["gated"] if x["id"] == "c-iso")
        self.assertEqual(iso_entry["why"], ISO_MSG)

        # 3b) Isolate-off note fallback in buckets when receipt is absent
        b_iso_note = AU.buckets([c_iso], [], {**base_ctx, "receipts": {}, "now": AFTER_1315_MS / 1000.0}, {})
        iso_note_entry = next(x for x in b_iso_note["gated"] if x["id"] == "c-iso")
        self.assertEqual(iso_note_entry["why"], ISO_MSG)

        # 4) buckets after 13:15 ET: expired time gate -> moving; open blockedBy + expired until -> gated (NOT moving)
        b_after = AU.buckets([c_past, c_bb_open, c_open_b], [], {**base_ctx, "now": AFTER_1315_MS / 1000.0}, {})
        self.assertIn("c-past", [x["id"] for x in b_after["moving"]])
        self.assertIn("c-bb", [x["id"] for x in b_after["gated"]])
        self.assertNotIn("c-bb", [x["id"] for x in b_after["moving"]])
        self.assertEqual(b_after["unclassified"], [])

        # 5) Expired until paired with NO_AUTO_RESUME receipt MUST NOT fire F8 or land in buckets['moving']
        c_nar = {"id": "c-nar", "s": "partial", "until": "2026-11-27T13:15:00-05:00", "cts": REC_MS,
                 "receipt": str(REC_MS), "task": "/tmp/t.md"}
        r_nar = {"card": "c-nar", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "tsMs": REC_MS,
                 "summary": "Do not let autogrind start; waits until 13:15 ET"}
        nar_ctx = {**base_ctx, "receipts": {**recs, "c-nar": r_nar}, "now": AFTER_1315_MS / 1000.0}
        self.assertFalse(any(f["id"] == "c-nar" and f["kind"] == "gate-passed" for f in AU.audit([c_nar], nar_ctx)))
        b_nar = AU.buckets([c_nar], [], nar_ctx, {})
        self.assertIn("c-nar", [x["id"] for x in b_nar["gated"]])
        self.assertNotIn("c-nar", [x["id"] for x in b_nar["moving"]])

        # 6) Open card window + future receipt until lands in buckets['gated'] (NOT 'moving')
        c_ow = {"id": "c-ow", "s": "partial", "window": "remotevps-deploy", "cts": REC_MS, "receipt": str(REC_MS)}
        r_ow = {"card": "c-ow", "result": "blocked", "until": "2026-11-29T18:00:00-05:00", "tsMs": REC_MS,
                "summary": "Recheck Sunday evening"}
        sat_s = datetime.datetime(2026, 11, 28, 12, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=-5))).timestamp()
        b_ow = AU.buckets([c_ow], [], {**base_ctx, "receipts": {"c-ow": r_ow}, "now": sat_s}, {})
        self.assertIn("c-ow", [x["id"] for x in b_ow["gated"]])
        self.assertNotIn("c-ow", [x["id"] for x in b_ow["moving"]])

        # 7) Unsynced rec["q"] or open rec["blockedBy"] alongside expired until MUST NOT fire F8 or land in buckets['moving']
        c_rq = {"id": "c-rq", "s": "partial", "until": "2026-11-27T13:15:00-05:00", "cts": REC_MS, "receipt": str(REC_MS), "task": "/tmp/t.md"}
        r_rq = {"card": "c-rq", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "q": "https://discord.com/channels/1/2/88", "tsMs": REC_MS, "summary": "Needs answer"}
        rq_ctx = {**base_ctx, "receipts": {"c-rq": r_rq}, "now": AFTER_1315_MS / 1000.0}
        self.assertFalse(any(f["id"] == "c-rq" and f["kind"] == "gate-passed" for f in AU.audit([c_rq], rq_ctx)))
        self.assertIn("c-rq", [x["id"] for x in AU.buckets([c_rq], [], rq_ctx, {})["asked"]])

        c_rbb = {"id": "c-rbb", "s": "partial", "until": "2026-11-27T13:15:00-05:00", "cts": REC_MS, "receipt": str(REC_MS), "task": "/tmp/t.md"}
        r_rbb = {"card": "c-rbb", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "blockedBy": ["open-b"], "tsMs": REC_MS, "summary": "Waits on blocker"}
        rbb_ctx = {**base_ctx, "receipts": {"c-rbb": r_rbb}, "now": AFTER_1315_MS / 1000.0}
        self.assertFalse(any(f["id"] == "c-rbb" and f["kind"] == "gate-passed" for f in AU.audit([c_rbb, c_open_b], rbb_ctx)))
        self.assertIn("c-rbb", [x["id"] for x in AU.buckets([c_rbb, c_open_b], [], rbb_ctx, {})["gated"]])

        # 8) Bare external/gh pr checks receipt is NOT classified as transient moving in buckets()
        c_ext_bare = {"id": "c-eb", "s": "partial", "cts": REC_MS, "receipt": str(REC_MS),
                      "n": "🧾 Receipt blocked (11-27 12:30): gh pr checks pending. [blocked; not an owner step]"}
        r_ext_bare = {"card": "c-eb", "result": "blocked", "tsMs": REC_MS, "summary": "gh pr checks pending"}
        eb_ctx = {**base_ctx, "receipts": {"c-eb": r_ext_bare}, "now": AFTER_1315_MS / 1000.0}
        self.assertFalse(AU.is_transient_blocked_card(c_ext_bare, eb_ctx))
        self.assertIn("c-eb", [x["id"] for x in AU.buckets([c_ext_bare], [], eb_ctx, {})["gated"]])

        # 9) F5 unclear skips isolate-off blocked card without src
        c_iso_blk = {**c_iso, "s": "blocked"}
        found_iso = AU.audit([c_iso_blk], {**base_ctx, "now": AFTER_1315_MS / 1000.0})
        self.assertFalse(any(f["id"] == "c-iso" and f["kind"] == "unclear" for f in found_iso), found_iso)


class UnblockOwnGatesTests(unittest.TestCase):
    def _inp(self, cards, receipts=None, now_ms=BEFORE_1315_MS):
        return {
            "cards": cards,
            "byId": {c["id"]: c for c in cards},
            "receipts": receipts or {},
            "gates": {"cards": {}},
            "units": [],
            "kinds": mc_gates.load_gate_kinds(),
            "now": now_ms,
            "gatesStale": False,
        }

    def test_isolate_off_and_unsynced_structured_time_gate(self):
        # 1) Active isolate-off blocked receipt emits isolate-off rule with unified message
        c1 = {"id": "u-iso", "s": "partial", "receipt": str(REC_MS),
              "n": "🧾 Receipt blocked (11-27 12:30): Needs host run [waits for host run outside sandbox]"}
        r1 = {"card": "u-iso", "result": "blocked", "summary": "Needs Chief: start outside the job sandbox", "tsMs": REC_MS}
        gs1 = UB.own_gates(c1, self._inp([c1], {"u-iso": r1}), {})
        iso1 = next((x for x in gs1 if x["rule"] == "isolate-off"), None)
        self.assertIsNotNone(iso1, gs1)
        self.assertEqual(iso1["reason"], ISO_MSG)
        self.assertEqual(iso1["clears"], "agent")

        # 2) Note fallback when receipt is absent
        c2 = {"id": "u-note", "s": "blocked", "n": "🧾 Receipt blocked: Needs mc-spawn --isolate off"}
        gs2 = UB.own_gates(c2, self._inp([c2], {}), {})
        iso2 = next((x for x in gs2 if x["rule"] == "isolate-off"), None)
        self.assertIsNotNone(iso2, gs2)
        self.assertEqual(iso2["reason"], ISO_MSG)

        # 3) Stale superseded isolate-off receipt does NOT emit isolate-off when note is normal
        c3 = {"id": "u-stale", "s": "partial", "receipt": str(REC_MS + 10_000), "n": "Normal follow-up work"}
        r3 = {"card": "u-stale", "result": "blocked", "summary": "Needs mc-spawn --isolate off", "tsMs": REC_MS}
        gs3 = UB.own_gates(c3, self._inp([c3], {"u-stale": r3}), {})
        self.assertFalse(any(x["rule"] == "isolate-off" for x in gs3), gs3)

        # 4) Unsynced active structured receipt until emits until hold + ETA when g is None
        c4 = {"id": "u-tg", "s": "partial", "receipt": str(REC_MS)}
        r4 = {"card": "u-tg", "result": "blocked", "until": "2026-11-27T13:15:00-05:00", "tsMs": REC_MS}
        gs4 = UB.own_gates(c4, self._inp([c4], {"u-tg": r4}, now_ms=BEFORE_1315_MS), {})
        tg4 = next((x for x in gs4 if x["rule"] == "until"), None)
        self.assertIsNotNone(tg4, gs4)
        self.assertEqual(tg4["eta"], "2026-11-27T13:15:00-05:00")


class IsolateOffHostWriteAccessTests(unittest.TestCase):
    """Card autogrind-skip-host-write-access-notes: detect host write access and read-only inside mc-isolate."""

    def test_isolate_off_note_matches_host_write_access_and_ro_inside_isolate(self):
        for note in (
            "Run on rig with host write access to update ~/Github/trading/vertex-research-public-spreads-runner",
            "separate rig worktree mounted read-only inside mc-isolate",
            "Target directory is read only inside mc-isolate",
            "Checkout is mounted read-only in mc-isolate",
            "Worktree is read-only inside the job sandbox",
        ):
            self.assertTrue(mc_gates.ISOLATE_OFF_NOTE.search(note), note)
            self.assertTrue(mc_gates.note_needs_isolate_off(note), note)
            self.assertTrue(mc_gates.card_needs_isolate_off({"id": "c-hw", "s": "partial", "n": note}), note)
            why = AG.skip_reason(
                {"id": "c-hw", "s": "planned", "n": note + " " + "x" * 20},
                {"byId": {}, "cfg": dict(AG.DEFAULTS), "stack": "infra", "now": AFTER_1315_MS},
            )
            self.assertIn("--isolate off", why or "", note)

    def test_isolate_off_note_ignores_negated_or_unrelated_phrases(self):
        for note in (
            "Runs fine with no host write access needed",
            "Can run without host write access in a normal worktree",
            "Read-only audit of the dashboard layout",
            "Card note quotes 'host write access' as an example only",
        ):
            self.assertFalse(mc_gates.note_needs_isolate_off(note), note)
            self.assertFalse(mc_gates.card_needs_isolate_off({"id": "c-ok", "s": "partial", "n": note}), note)
if __name__ == "__main__":
    unittest.main()
