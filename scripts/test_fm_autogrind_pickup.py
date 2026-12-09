#!/usr/bin/env python3
"""Unit tests for card zero-idle-pickup: fm-autogrind starts a blocked card whose blockers are done or whose question
the owner answered, and its brief says why. Run: python3 scripts/test_fm_autogrind_pickup.py"""
import importlib.machinery
import importlib.util
import os
import unittest
import sys as _sys, os as _os
_sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
# Card bwrap-elevated-profile-release-store: these tests cover the card-field rules; every card counts as having its
# host-only release record (test_fm_release_store.py covers the record itself).
import fm_release_store as _frs  # noqa: E402
_frs.is_released = lambda card, profile, home=None: True


HERE = os.path.dirname(os.path.abspath(__file__))
_l = importlib.machinery.SourceFileLoader("fm_autogrind_pickup_mod", os.path.join(HERE, "fm-autogrind"))
_s = importlib.util.spec_from_loader(_l.name, _l)
AG = importlib.util.module_from_spec(_s)
_l.exec_module(AG)

TS = 1_700_000_000_000


def rec(**kw):
    return {"card": "c1", "result": "blocked", "tsMs": TS, "summary": "needs the owner", **kw}


class Pickup(unittest.TestCase):
    def test_blockers_done(self):
        by = {"b1": {"id": "b1", "s": "done"}, "b2": {"id": "b2", "s": "done"}}
        c = {"id": "c1", "s": "partial"}
        r = {"c1": rec(blockedBy=["b1", "b2"])}
        self.assertEqual(AG.pickup_reason(c, r, by), "blockers done")
        self.assertTrue(AG.is_candidate(c, r, by))

    def test_blocker_open(self):
        by = {"b1": {"id": "b1", "s": "done"}, "b2": {"id": "b2", "s": "running"}}
        c = {"id": "c1", "s": "partial"}
        self.assertIsNone(AG.pickup_reason(c, {"c1": rec(blockedBy=["b1", "b2"])}, by))
        self.assertFalse(AG.is_candidate(c, {"c1": rec(blockedBy=["b1", "b2"])}, by))

    def test_answered(self):
        c = {"id": "c1", "s": "partial", "queued": str(TS + 5), "q": "https://discord.com/channels/1/2/3"}
        r = {"c1": rec(q="https://discord.com/channels/1/2/3")}
        self.assertEqual(AG.pickup_reason(c, r, {}), "answered")
        self.assertTrue(AG.is_candidate(c, r, {}))

    def test_answer_older_than_receipt(self):
        c = {"id": "c1", "s": "partial", "queued": str(TS - 5)}
        self.assertIsNone(AG.pickup_reason(c, {"c1": rec(q="https://discord.com/channels/1/2/3")}, {}))

    def test_answered_menu(self):
        import json, tempfile
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump({"sets": [], "closed": [
                {"questions": [{"id": "a"}], "answers": {"a": ["Go"]}, "messageIds": {"0": "333"}},
                {"questions": [{"id": "b"}], "answers": {"b": ["Go"]}, "messageIds": {"0": "444"}, "cancelled": True}]}, f)
        old = AG.ASKS_FILE
        AG.ASKS_FILE = f.name
        try:
            r = {"c1": rec(q="u")}
            self.assertEqual(AG.pickup_reason({"id": "c1", "s": "partial", "q": "https://discord.com/channels/1/2/333"}, r, {}), "answered")
            self.assertIsNone(AG.pickup_reason({"id": "c1", "s": "partial", "q": "https://discord.com/channels/1/2/444"}, r, {}))
            self.assertIsNone(AG.pickup_reason({"id": "c1", "s": "partial", "q": "https://discord.com/channels/1/2/555"}, r, {}))
        finally:
            AG.ASKS_FILE = old
            os.unlink(f.name)

    def test_guards(self):
        by = {"b1": {"id": "b1", "s": "done"}}
        r = {"c1": rec(blockedBy=["b1"])}
        self.assertIsNone(AG.pickup_reason({"id": "c1", "s": "partial", "job": "w1:p1"}, r, by))  # live job
        self.assertIsNone(AG.pickup_reason({"id": "c1", "s": "partial", "n": "⏹️ Paused: x"}, r, by))  # paused
        self.assertIsNone(AG.pickup_reason({"id": "c1", "s": "done"}, r, by))
        self.assertIsNone(AG.pickup_reason({"id": "c1", "s": "partial"}, {"c1": rec(result="failed", blockedBy=["b1"])}, by))

    def test_skip_reason_ignores_stale_q_when_answered(self):
        c = {"id": "c1", "s": "partial", "queued": str(TS + 5), "q": "https://discord.com/channels/1/2/3", "action": "x"}
        ctx = {"byId": {}, "cfg": dict(AG.DEFAULTS) if hasattr(AG, "DEFAULTS") else {}, "receipts": {"c1": rec(q="u")}}
        why = AG.skip_reason(c, ctx)
        self.assertNotIn(why, ("owner action open", "open question (q)"))
        ctx["receipts"] = {"c1": rec(q="u", tsMs=TS + 10)}  # receipt newer than the answer: still the owner's
        self.assertEqual(AG.skip_reason(c, ctx), "owner action open")

    def test_brief_says_why(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            old = AG.FMDIR
            AG.FMDIR = d
            os.makedirs(os.path.join(d, "tasks"))
            try:
                p = AG.write_brief({"id": "c1", "t": "T", "s": "partial"}, "infra", "t.md", "Flow: full\n", pickup="answered")
                self.assertIn("▶️ Restarting with your answer", open(p).read())
                p = AG.write_brief({"id": "c1", "t": "T", "s": "partial"}, "infra", "t.md", "Flow: full\n", pickup="blockers done")
                self.assertIn("▶️ Restarting: blockers done", open(p).read())
                # Card trace-start-e2e-go: a Start-button start with no blocked receipt claims no answer.
                p = AG.write_brief({"id": "c1", "t": "T", "s": "planned"}, "infra", "t.md", "Flow: full\n", pickup="start button")
                txt = open(p).read()
                self.assertIn("▶️ Started by the owner's Start button", txt)
                self.assertNotIn("Restarting with your answer", txt)
                self.assertIn("`fm get c1`", txt)
                self.assertNotIn("fm show", txt)  # fm has no show command
                self.assertNotIn("Open blockers", txt)
                # Card omp-bot-post-hard-gate-contracts-false-positive: a press on a card whose blockers are open.
                p = AG.write_brief({"id": "c1", "t": "T", "s": "partial"}, "discord", "t.md", "Flow: full\n",
                                   pickup="start button", open_blockers=["b2"])
                txt = open(p).read()
                self.assertIn("⚠️ Open blockers: b2 (not done yet)", txt)
                self.assertIn("`fm board --stack discord`", txt)
                p = AG.write_brief({"id": "c1", "t": "T", "s": "blocked"}, "discord", "t.md", "Flow: full\n", pickup="agent step")
                txt = open(p).read()
                self.assertIn("▶️ Auto-started from agent-step blocked receipt (owner approval verified)", txt)
                self.assertIn("`fm get c1`", txt)
            finally:
                AG.FMDIR = old

    def test_start_now_pickup_kind(self):
        """Card trace-start-e2e-go: the Start button says "answered" only for a card with a blocked receipt."""
        from unittest import mock
        seen = []

        def brief(c, stack, tp, text, pickup=None, open_blockers=None, **kw):
            seen.append((pickup, open_blockers))
            raise RuntimeError("stop before fm-spawn")

        card = {"id": "c1", "t": "T", "s": "planned"}
        others = [{"id": "b1", "s": "done"}, {"id": "b2", "s": "running", "job": "w1:p9"}]
        patches = [mock.patch.object(AG.SP, "card_list", lambda: [card, *others]),
                   mock.patch.object(AG.SP, "card_live_job", lambda *a, **k: None),
                   mock.patch.object(AG.SP, "panes", lambda: []),
                   mock.patch.object(AG.SP, "card_stack", lambda c: "discord"),
                   mock.patch.object(AG, "task_path", lambda c: "t.md"),
                   mock.patch.object(AG, "open", mock.mock_open(read_data="Flow: short\n"), create=True),
                   mock.patch.object(AG, "holds", lambda: {}), mock.patch.object(AG, "cfg", lambda: {}),
                   mock.patch.object(AG, "gates_of", lambda c, ctx: []),
                   mock.patch.object(AG, "repo_choice", lambda c, t, s: ("/r", "task")),
                   mock.patch.object(AG, "base_for", lambda cwd: "origin/main"),
                   mock.patch.object(AG, "write_brief", brief)]
        for p in patches:
            p.start()
        try:
            cases = ((None, "start button", []), (rec(result="done"), "start button", []), (rec(), "answered", []),
                     (rec(q="https://discord.com/channels/1/2/3"), "answered", []),
                     # blockedBy only: the press answers no owner question; open blockers are listed
                     (rec(blockedBy=["b1", "b2"]), "start button", ["b2"]),
                     (rec(blockedBy=["b1"], q="https://discord.com/channels/1/2/3"), "answered", []),
                     (rec(blockedBy="b2"), "start button", ["b2"]))  # a plain string blockedBy
            for r, want, waits in cases:
                with mock.patch.object(AG, "receipts_map", lambda cards, r=r: {"c1": r} if r else {}):
                    with self.assertRaises(RuntimeError):
                        AG.start_now("c1")
                self.assertEqual(seen[-1], (want, waits))
            # The card's own blockedBy counts too (receipt names none): no owner answer, open blocker listed.
            card["blockedBy"] = "b2"
            with mock.patch.object(AG, "receipts_map", lambda cards: {"c1": rec()}):
                with self.assertRaises(RuntimeError):
                    AG.start_now("c1")
            self.assertEqual(seen[-1], ("start button", ["b2"]))
        finally:
            for p in patches:
                p.stop()

    def test_agent_step_start_requires_verified_approval(self):
        """Card needsyou-agent-step-autostart: 'Needs FIRSTMATE: start ...' auto-starts only with a verified
        answered menu in asks.json, never on free text alone and never when an open q is present."""
        from unittest import mock
        ans_url = "https://discord.com/channels/1/2/999"
        open_url = "https://discord.com/channels/1/2/888"
        summ = "Needs FIRSTMATE: start this card outside the boat sandbox (owner approved, answer 2)"
        card = {"id": "c1", "t": "T", "s": "blocked", "src": ans_url}
        r_ok = rec(summary=summ, src=ans_url)
        with mock.patch.object(AG, "answered_menu_ids", return_value={"999"}), \
             mock.patch.object(AG, "approved_menu_ids", return_value={"999"}):
            self.assertEqual(AG.pickup_reason(card, {"c1": r_ok}), "agent step")
            self.assertTrue(AG.is_candidate(card, {"c1": r_ok}))
            # For FIRSTMATE: start ... also qualifies when verified.
            r_for = rec(summary="For FIRSTMATE: start this card (owner approved)", src=ans_url)
            self.assertEqual(AG.pickup_reason(card, {"c1": r_for}), "agent step")
            # Unverified free-text "(owner approved)" without an answered menu ID is refused.
            card_unv = {"id": "c1", "t": "T", "s": "blocked", "src": open_url}
            r_unv = rec(summary=summ, src=open_url)
            self.assertIsNone(AG.pickup_reason(card_unv, {"c1": r_unv}))
            # Open unanswered q on receipt or card is never bypassed.
            r_open_q = rec(summary=summ, src=ans_url, q=open_url)
            self.assertIsNone(AG.pickup_reason(card, {"c1": r_open_q}))
            card_open_q = {"id": "c1", "t": "T", "s": "blocked", "src": ans_url, "q": open_url}
            self.assertIsNone(AG.pickup_reason(card_open_q, {"c1": r_ok}))
            # Non-start agent-step receipt does not auto-start.
            r_nonstart = rec(summary="Needs FIRSTMATE: review the diff", src=ans_url)
            self.assertIsNone(AG.pickup_reason(card, {"c1": r_nonstart}))
        # Card fm-isolate-rig-ingest-profile: "outside the job sandbox" (fm-isolate) restarts only when the card selects an
        # elevated profile; otherwise an autogrind restart would be sandboxed again and loop.
        job = "Needs FIRSTMATE: start this card outside the job sandbox (owner approved, answer 2)"
        with mock.patch.object(AG, "answered_menu_ids", return_value={"999"}), \
             mock.patch.object(AG, "approved_menu_ids", return_value={"999"}):
            self.assertIsNone(AG.pickup_reason(card, {"c1": rec(summary=job, src=ans_url)}))
            rel = {**card, "risk": "ingest-install", "autostart": "1"}
            self.assertEqual(AG.pickup_reason(rel, {"c1": rec(summary=job, src=ans_url)}), "agent step")
            self.assertIsNone(AG.pickup_reason({**card, "risk": "ingest-install"}, {"c1": rec(summary=job, src=ans_url)}))
        # Sandbox fallback regex matches "outside the job sandbox" and "outside the sandbox".
        self.assertTrue(AG.AGENT_STEP_SANDBOX.search(job))
        self.assertTrue(AG.AGENT_STEP_SANDBOX.search(summ))
        self.assertTrue(AG.AGENT_STEP_SANDBOX.search("Needs FIRSTMATE: start outside the sandbox"))
        self.assertFalse(AG.AGENT_STEP_SANDBOX.search("Needs FIRSTMATE: start this card"))

    def test_agent_step_start_blocks_declined_menu(self):
        """Card needsyou-agent-step-autostart: an answered menu where the owner declined (real string[] schema,
        emoji prefix, Other: free-text, or declined rec['q'] with older approved c['src']) must NOT auto-start."""
        import json, tempfile
        with tempfile.TemporaryDirectory() as d:
            asks_p = os.path.join(d, "asks.json")
            with open(asks_p, "w", encoding="utf-8") as f:
                json.dump({
                    "sets": [{
                        "questions": [
                            {"id": "q_ok"}, {"id": "q_no"}, {"id": "q_emoji"}, {"id": "q_other_no"},
                            {"id": "q_empty"}, {"id": "q_later"}, {"id": "q_other_mon"},
                        ],
                        "messageIds": {"0": "1001", "1": "1002", "2": "1003", "3": "1004", "4": "1005", "5": "1006", "6": "1007"},
                        "answers": {
                            "q_ok": ["Yes, run outside sandbox"],
                            "q_no": ["No — keep blocked"],
                            "q_emoji": ["❌ Cancel"],
                            "q_other_no": ["Other: No, keep blocked"],
                            "q_later": ["Later"],
                            "q_other_mon": ["Other: start it Monday"],
                        },
                        "responded": {"4": True},
                    }]
                }, f)
            old_asks = AG.ASKS_FILE
            AG.ASKS_FILE = asks_p
            AG._ANSWERED_CACHE.clear()
            AG._APPROVED_CACHE.clear()
            try:
                # (not "job sandbox": that restart needs an elevated card profile, test above)
                summ = "Needs FIRSTMATE: start this card outside the sandbox (owner approved)"
                u_ok = "https://discord.com/channels/1/2/1001"
                self.assertEqual(AG.pickup_reason({"id": "c1", "s": "blocked", "src": u_ok}, {"c1": rec(summary=summ, src=u_ok)}), "agent step")
                # Declined list answers (plain, emoji-prefixed, Other: free-text) -> rejected
                for mid in ("1002", "1003", "1004", "1005", "1006", "1007"):
                    u = f"https://discord.com/channels/1/2/{mid}"
                    self.assertIn(mid, AG.answered_menu_ids())
                    self.assertIsNone(AG.pickup_reason({"id": "c1", "s": "blocked", "src": u}, {"c1": rec(summary=summ, src=u)}), mid)
                # Declined rec['q'] must NOT be bypassed by an older approved c['src']
                u_no = "https://discord.com/channels/1/2/1002"
                self.assertIsNone(AG.pickup_reason({"id": "c1", "s": "blocked", "src": u_ok}, {"c1": rec(summary=summ, q=u_no)}))
                # Sandbox agent-step receipt routes locally (_boat_routable returns False)
                self.assertFalse(AG._boat_routable({"id": "c1", "s": "blocked"}, "discord", "", "auto", receipt=rec(summary=summ, src=u_ok)))
            finally:
                AG.ASKS_FILE = old_asks
                AG._ANSWERED_CACHE.clear()
                AG._APPROVED_CACHE.clear()

    def test_job_sandbox_guard_blocks_answered_and_blockers_done_loop(self):
        """Card bwrap-ro-omp-notify-state: an 'outside the job sandbox' / 'outside fm-isolate' receipt without an
        elevated card profile must NOT return 'answered' (queued > rec_ts or answered c['q']) or 'blockers done',
        otherwise autogrind restarts inside fm-isolate and loops. Elevated profiles and boat-sandbox receipts still qualify."""
        from unittest import mock
        ans_url = "https://discord.com/channels/1/2/999"
        by = {"b1": {"id": "b1", "s": "done"}}
        job_rec = rec(
            summary="Needs FIRSTMATE: start outside the job sandbox (fm-spawn --isolate off) to patch host notify.mjs",
            q=ans_url,
            blockedBy=["b1"],
        )
        iso_rec = rec(
            summary="For FIRSTMATE: start outside fm-isolate to patch host file",
            q=ans_url,
        )
        boat_rec = rec(
            summary="Needs FIRSTMATE: start outside the boat sandbox",
            q=ans_url,
        )
        with mock.patch.object(AG, "answered_menu_ids", return_value={"999"}), \
             mock.patch.object(AG, "approved_menu_ids", return_value={"999"}):
            # Non-elevated card: queued newer than receipt -> blocked from auto-restart
            c_queued = {"id": "c1", "s": "partial", "queued": str(TS + 5)}
            self.assertIsNone(AG.pickup_reason(c_queued, {"c1": job_rec}, by))
            self.assertFalse(AG.is_candidate(c_queued, {"c1": job_rec}, by))
            # Non-elevated card: answered menu q -> blocked from auto-restart
            c_q = {"id": "c1", "s": "blocked", "q": ans_url}
            self.assertIsNone(AG.pickup_reason(c_q, {"c1": job_rec}, by))
            self.assertIsNone(AG.pickup_reason(c_q, {"c1": iso_rec}, by))
            # Non-elevated card: both queued > rec_ts and answered q -> blocked
            c_both = {"id": "c1", "s": "partial", "queued": str(TS + 5), "q": ans_url}
            self.assertIsNone(AG.pickup_reason(c_both, {"c1": job_rec}, by))
            # Non-elevated card: blockers done -> blocked from auto-restart
            c_bb = {"id": "c1", "s": "partial", "blockedBy": ["b1"]}
            self.assertIsNone(AG.pickup_reason(c_bb, {"c1": job_rec}, by))
            # Unreleased ingest-install (missing autostart) is NOT elevated -> still blocked
            c_unrel = {**c_both, "risk": "ingest-install"}
            self.assertIsNone(AG.pickup_reason(c_unrel, {"c1": job_rec}, by))
            # Elevated profiles still pick up on owner answer
            c_svc = {**c_both, "risk": "service-deploy", "autostart": "1"}  # released (card bwrap-elevated-profile-release-store)
            self.assertEqual(AG.pickup_reason(c_svc, {"c1": job_rec}, by), "answered")
            c_ing = {**c_q, "risk": "ingest-install", "autostart": "1"}
            self.assertEqual(AG.pickup_reason(c_ing, {"c1": job_rec}, by), "answered")
            # Non-job-sandbox ("outside the boat sandbox") still picks up on owner answer
            self.assertEqual(AG.pickup_reason(c_both, {"c1": boat_rec}, by), "answered")


if __name__ == "__main__":
    unittest.main()
