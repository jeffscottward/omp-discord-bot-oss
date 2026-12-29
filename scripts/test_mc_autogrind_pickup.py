#!/usr/bin/env python3
"""Unit tests for card zero-idle-pickup: mc-autogrind starts a blocked card whose blockers are done or whose question
the owner answered, and its brief says why. Run: python3 scripts/test_mc_autogrind_pickup.py"""
import contextlib
import importlib.machinery
import importlib.util
import os
import unittest
import sys as _sys, os as _os
_sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
# Card bwrap-elevated-profile-release-store: these tests cover the card-field rules; every card counts as having its
# host-only release record (test_mc_release_store.py covers the record itself).
import mc_release_store as _frs  # noqa: E402
_frs.is_released = lambda card, profile, home=None: True


HERE = os.path.dirname(os.path.abspath(__file__))
_l = importlib.machinery.SourceFileLoader("mc_autogrind_pickup_mod", os.path.join(HERE, "mc-autogrind"))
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
            old = AG.MCDIR
            AG.MCDIR = d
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
                self.assertIn("`mc get c1`", txt)
                self.assertNotIn("mc show", txt)  # mc has no show command
                self.assertNotIn("Open blockers", txt)
                # Card omp-bot-post-hard-gate-contracts-false-positive: a press on a card whose blockers are open.
                p = AG.write_brief({"id": "c1", "t": "T", "s": "partial"}, "discord", "t.md", "Flow: full\n",
                                   pickup="start button", open_blockers=["b2"])
                txt = open(p).read()
                self.assertIn("⚠️ Open blockers: b2 (not done yet)", txt)
                self.assertIn("`mc board --stack discord`", txt)
                p = AG.write_brief({"id": "c1", "t": "T", "s": "blocked"}, "discord", "t.md", "Flow: full\n", pickup="agent step")
                txt = open(p).read()
                self.assertIn("▶️ Auto-started from agent-step blocked receipt (owner approval verified)", txt)
                self.assertIn("`mc get c1`", txt)
            finally:
                AG.MCDIR = old

    def test_start_now_pickup_kind(self):
        """Card trace-start-e2e-go: the Start button says "answered" only for a card with a blocked receipt."""
        from unittest import mock
        seen, notes, texts = [], [], []

        def brief(c, stack, tp, text, pickup=None, open_blockers=None, folder_note="", **kw):
            seen.append((pickup, open_blockers))
            notes.append(folder_note)
            texts.append(text)
            raise RuntimeError("stop before mc-spawn")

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
            # Card autogrind-job-inherits-repo: the brief of a start without a repo says so.
            self.assertEqual(set(notes), {""})
            with mock.patch.object(AG, "receipts_map", lambda cards: {}), mock.patch.object(AG, "resolve_run_cwd", lambda *a: ("/tmp", "repoless")):
                with self.assertRaises(RuntimeError):
                    AG.start_now("c1")
            self.assertIn("This job has no repo", notes[-1])
            # Card autogrind-unit-card-example-org-repo: the brief names the default repo that the task does not know.
            with (mock.patch.object(AG, "receipts_map", lambda cards: {}), mock.patch.object(AG, "resolve_run_cwd", lambda *a: ("/r", "stack-default")),
                  mock.patch.object(AG, "open", mock.mock_open(read_data="# T\nRepo: (unknown: find it)\n"), create=True)):
                with self.assertRaises(RuntimeError):
                    AG.start_now("c1")
            self.assertEqual(texts[-1], "# T\nRepo: /r (chosen by mc-autogrind; the job works in a worktree of it)\n")
        finally:
            for p in patches:
                p.stop()

    def test_agent_step_start_requires_verified_approval(self):
        """Card needsyou-agent-step-autostart: 'Needs Chief: start ...' auto-starts only with a verified
        answered menu in asks.json, never on free text alone and never when an open q is present."""
        from unittest import mock
        ans_url = "https://discord.com/channels/1/2/999"
        open_url = "https://discord.com/channels/1/2/888"
        summ = "Needs Chief: start this card outside the boat sandbox (owner approved, answer 2)"
        card = {"id": "c1", "t": "T", "s": "blocked", "src": ans_url}
        r_ok = rec(summary=summ, src=ans_url)
        with mock.patch.object(AG, "answered_menu_ids", return_value={"999"}), \
             mock.patch.object(AG, "approved_menu_ids", return_value={"999"}):
            self.assertEqual(AG.pickup_reason(card, {"c1": r_ok}), "agent step")
            self.assertTrue(AG.is_candidate(card, {"c1": r_ok}))
            # For Chief: start ... also qualifies when verified.
            r_for = rec(summary="For Chief: start this card (owner approved)", src=ans_url)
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
            r_nonstart = rec(summary="Needs Chief: review the diff", src=ans_url)
            self.assertIsNone(AG.pickup_reason(card, {"c1": r_nonstart}))
        # Card fm-isolate-rig-ingest-profile: "outside the job sandbox" (mc-isolate) restarts only when the card selects an
        # elevated profile; otherwise an autogrind restart would be sandboxed again and loop.
        job = "Needs Chief: start this card outside the job sandbox (owner approved, answer 2)"
        with mock.patch.object(AG, "answered_menu_ids", return_value={"999"}), \
             mock.patch.object(AG, "approved_menu_ids", return_value={"999"}):
            self.assertIsNone(AG.pickup_reason(card, {"c1": rec(summary=job, src=ans_url)}))
            rel = {**card, "risk": "ingest-install", "autostart": "1"}
            self.assertEqual(AG.pickup_reason(rel, {"c1": rec(summary=job, src=ans_url)}), "agent step")
            self.assertIsNone(AG.pickup_reason({**card, "risk": "ingest-install"}, {"c1": rec(summary=job, src=ans_url)}))
            # Card autogrind-outside-the-sandbox-wording: a bare "the sandbox" is the job sandbox too.
            bare = "Needs Chief: start this card outside the sandbox (owner approved, answer 2)"
            self.assertIsNone(AG.pickup_reason(card, {"c1": rec(summary=bare, src=ans_url)}))
            self.assertEqual(AG.pickup_reason(rel, {"c1": rec(summary=bare, src=ans_url)}), "agent step")
        # Sandbox fallback regex matches "outside the job sandbox" and "outside the sandbox".
        self.assertTrue(AG.AGENT_STEP_SANDBOX.search(job))
        self.assertTrue(AG.AGENT_STEP_SANDBOX.search(summ))
        self.assertTrue(AG.AGENT_STEP_SANDBOX.search("Needs Chief: start outside the sandbox"))
        self.assertFalse(AG.AGENT_STEP_SANDBOX.search("Needs Chief: start this card"))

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
                # (not "job sandbox" or a bare "the sandbox": that restart needs an elevated card profile, test above)
                summ = "Needs Chief: start this card outside the boat sandbox (owner approved)"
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
        """Card bwrap-ro-omp-notify-state: an 'outside the job sandbox' / 'outside mc-isolate' receipt without an
        elevated card profile must NOT return 'answered' (queued > rec_ts or answered c['q']) or 'blockers done',
        otherwise autogrind restarts inside mc-isolate and loops. Elevated profiles and boat-sandbox receipts still qualify."""
        from unittest import mock
        ans_url = "https://discord.com/channels/1/2/999"
        by = {"b1": {"id": "b1", "s": "done"}}
        job_rec = rec(
            summary="Needs Chief: start outside the job sandbox (mc-spawn --isolate off) to patch host notify.mjs",
            q=ans_url,
            blockedBy=["b1"],
        )
        iso_rec = rec(
            summary="For Chief: start outside mc-isolate to patch host file",
            q=ans_url,
        )
        bare_rec = rec(
            summary="The folder is read-only in this job sandbox. A session on omarchy-rig outside the sandbox runs: node check.mjs",
            q=ans_url,
        )
        # Card autogrind-outside-the-sandbox-wording: with no link, this receipt was "transient" and restarted after 15 min.
        self.assertFalse(AG.is_transient_blocked(rec(summary=bare_rec["summary"])))
        self.assertTrue(AG.is_transient_blocked(rec(summary="The network was down for a moment")))
        boat_rec = rec(
            summary="Needs Chief: start outside the boat sandbox",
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
            self.assertIsNone(AG.pickup_reason(c_q, {"c1": bare_rec}, by))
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


class RetryCap(unittest.TestCase):
    """Card autogrind-never-park (owner 2026-12-26): a card at the retry cap waits, blocked, for the card that fixes its
    cause, and starts again when that card is done. Software never parks it. Uses the real mc on a test tracker."""

    CAP = "auto-started 4 times already (needs a person)"
    MC = os.path.join(HERE, "..", "kit", "bin", "mc")

    def setUp(self):
        import tempfile
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.d = self.tmp.name
        self.items = os.path.join(self.d, "items.json")
        self.state = os.path.join(self.d, "spawn")
        self.env = {"MC_DIR": self.d, "MC_ITEMS": self.items, "REPORTS_WEB_DIR": self.d, "MC_SPAWN_STATE": self.state,
                    "OMP_BOT_STATE_DIR": os.path.join(self.d, "bot"), "MC_BOT_STATE_DIR": os.path.join(self.d, "bot"), "OMP_KIT_ENV": "/nonexistent"}
        old = {k: os.environ.get(k) for k in self.env}
        os.environ.update(self.env)
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v) for k, v in old.items()])
        saved = AG.SP.MC, AG.STATE, AG.MCDIR, AG.log
        self.addCleanup(lambda: (setattr(AG.SP, "MC", saved[0]), setattr(AG, "STATE", saved[1]), setattr(AG, "MCDIR", saved[2]), setattr(AG, "log", saved[3])))
        self.logs = []
        AG.SP.MC, AG.STATE, AG.MCDIR, AG.log = self.MC, self.state, self.d, lambda m: self.logs.append(m)

    def write(self, *cards):
        import json
        with open(self.items, "w") as f:
            json.dump({"updated": "", "items": [{"t": "Do the work of this card", "area": "x", "stack": "chief", **c} for c in cards]}, f)

    def cards(self):
        import json
        with open(self.items) as f:
            return {c["id"]: c for c in json.load(f)["items"]}

    def at_cap(self, *ids, receipts=None):
        by = self.cards()
        return AG.block_retry_caps([(by[i], self.CAP, "") for i in ids], by, receipts or {}, {}, False)

    def finish(self, cid):
        import json
        with open(self.items) as f:
            d = json.load(f)
        for c in d["items"]:
            if c["id"] == cid:
                c["s"] = "done"
        with open(self.items, "w") as f:
            json.dump(d, f)

    def resume(self, **kw):
        return AG.mc_retry_cause.resume(list(self.cards().values()), mc_bin=self.MC, state_dir=self.state, log=AG.log, **kw)

    def test_cap_blocks_on_a_cause_card_and_never_parks(self):
        for state in ("planned", "backlog", "partial", "blocked"):
            with self.subTest(state=state):
                self.write({"id": f"c-{state}", "s": state, "n": "keep this note"})
                self.assertEqual(self.at_cap(f"c-{state}"), [], self.logs)
                c, cause = self.cards()[f"c-{state}"], self.cards()[f"retry-cause-c-{state}"]
                self.assertEqual(c["s"], "blocked")
                self.assertIn(cause["id"], str(c["blockedBy"]))
                self.assertIn("keep this note", c["n"])
                self.assertEqual((cause["s"], cause["risk"], cause["priority"]), ("planned", "code", "p1"))

    def test_the_cause_card_can_start_by_itself(self):
        self.write({"id": "vertex-arm-gate-ui", "s": "planned", "n": "secrets"})
        self.at_cap("vertex-arm-gate-ui")
        by = self.cards()
        cause = by["retry-cause-vertex-arm-gate-ui"]
        text = open(os.path.join(self.d, "tasks", cause["id"] + "-task.md")).read()
        self.assertEqual(AG.flow_lint(text), [])
        ctx = {"byId": by, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": AG.SP._now_ms(), "stack": cause.get("stack") or "meta-dev", "taskText": text}
        self.assertIsNone(AG.skip_reason(cause, ctx))
        for name in ("vertex-arm-live-badge", "remotevps-restart-exec-node"):  # the risk rules never read the waiting card's id
            self.assertIsNone(AG.skip_reason({**cause, "id": f"retry-cause-{name}"}, ctx), name)
        self.assertIn("blocked by", AG.skip_reason(by["vertex-arm-gate-ui"], ctx))

    def test_starts_again_when_the_cause_is_fixed_and_not_before(self):
        self.write({"id": "c1", "s": "planned", "n": "keep this note"})
        self.at_cap("c1")
        self.assertEqual(self.resume(), [])
        self.assertEqual(self.cards()["c1"]["s"], "blocked")
        self.finish("retry-cause-c1")
        self.assertEqual(self.resume(pending=lambda refs, by: {refs[0]: "PR open"}), [], "an unmerged fix still holds")
        self.assertEqual(self.resume(), ["c1"])
        c = self.cards()["c1"]
        self.assertEqual((c["s"], c["n"], c.get("blockedBy")), ("planned", "keep this note", None))
        rows = [{"card": "c1", "result": "failed", "tsMs": 1000 + i} for i in range(4)]
        self.assertEqual(AG.history(rows)[1], {"c1": 4})
        self.assertEqual(AG.history(rows, AG.progress_ms([c], receipts={}))[1], {}, "the retry count starts again")

    def test_no_endless_loop(self):
        self.write({"id": "c1", "s": "planned"})
        for cause in ("retry-cause-c1", "retry-cause-c1-2"):
            self.assertEqual(self.at_cap("c1"), [])
            self.assertEqual(self.cards()["c1"]["blockedBy"], cause)
            self.finish(cause)
            self.assertEqual(self.resume(), ["c1"])
        self.assertEqual([c["id"] for c, _w, _h in self.at_cap("c1")], ["c1"], "two fixes did not help: one menu")
        self.write({"id": "retry-cause-x", "s": "planned"})
        self.assertEqual([c["id"] for c, _w, _h in self.at_cap("retry-cause-x")], ["retry-cause-x"], "no cause card of a cause card")

    def test_same_failure_shares_one_cause_card(self):
        why = "mc-spawn could not start the job: no model answered on host {}"
        rc = {f"c{i}": {"result": "failed", "summary": why.format(i)} for i in (1, 2)}
        self.write({"id": "c1", "s": "planned"}, {"id": "c2", "s": "partial"}, {"id": "c3", "s": "planned"})
        self.at_cap("c1", "c2", "c3", receipts={**rc, "c3": {"result": "failed", "summary": "failed"}})
        by = self.cards()
        self.assertEqual([by[c]["blockedBy"] for c in ("c1", "c2", "c3")], ["retry-cause-c1", "retry-cause-c1", "retry-cause-c3"])
        self.assertEqual({k for k, e in AG.mc_retry_cause.load(self.state)["cards"].items() if e["cause"] == "retry-cause-c1"}, {"c1", "c2"})
        self.finish("retry-cause-c1")
        self.assertEqual(sorted(self.resume()), ["c1", "c2"])

    def test_mc_error_changes_nothing_for_good(self):
        self.write({"id": "c1", "s": "planned"})
        real, AG.SP.MC = AG.SP.MC, "/nonexistent/mc"
        self.assertEqual(self.at_cap("c1"), [], "no menu for a tracker error: the next tick tries again")
        self.assertEqual(self.cards()["c1"]["s"], "planned")
        AG.SP.MC = real
        self.at_cap("c1")
        self.assertEqual(self.cards()["c1"]["s"], "blocked")

    def test_owner_park_stays(self):
        import json
        os.makedirs(os.environ["OMP_BOT_STATE_DIR"])
        ask = {"messageIds": {"0": "333"}, "card": "ses", "questions": [{"id": "a", "question": "🔁 `menu`: x"}, {"id": "b", "question": "🔁 `other`: x"}],
               "answers": {"a": ["Park it in backlog"], "b": ["Try once more"]}}
        auto = {"messageIds": {"0": "444"}, "card": "auto", "questions": [{"id": "a"}], "answers": {"a": ["Park it in backlog"]}, "answerVia": "auto"}
        with open(os.path.join(os.environ["OMP_BOT_STATE_DIR"], "asks.json"), "w") as f:
            json.dump({"sets": [], "closed": [ask, auto]}, f)
        url = "https://discord.com/channels/1/2/3"
        self.write({"id": "own", "s": "backlog", "parkedBy": url}, {"id": "note", "s": "backlog", "n": "Parked by the owner 12-01"},
                   {"id": "menu", "s": "backlog", "askedQ": ["333"]}, {"id": "other", "s": "backlog", "askedQ": ["333"]},
                   {"id": "auto", "s": "backlog", "askedQ": ["444"]}, {"id": "money", "s": "backlog", "risk": "money"},
                   {"id": "soft", "s": "backlog", "n": "parked: retry cap"}, {"id": "new", "s": "backlog", "n": "a follow-up"})
        gate = "owner gate in a park note: new paid costs"
        self.write(*self.cards().values(), {"id": "buy", "s": "backlog", "n": "Park: buy the paid API plan"},
                   {"id": "unsure", "s": "backlog", "n": "Parked by autogrind, the owner did not answer"}, {"id": "talk", "s": "backlog", "n": "Owner said: ship the header now, the backlog count later"})
        skips = {"auto": self.CAP, "own": self.CAP, "other": self.CAP, "talk": self.CAP, "buy": gate}
        kinds = {c["id"]: k for c, k, _w in AG.parked_cards(list(self.cards().values()), skips)}
        self.assertEqual(kinds, {"own": "owner", "note": "owner", "menu": "owner", "money": "owner", "other": "software",
                                 "auto": "software", "soft": "software", "new": "queue", "buy": "held", "unsure": "held", "talk": "software"})
        self.assertEqual(self.at_cap("own", "note", "menu", "money"), [])
        self.assertEqual(AG.owner_holds(list(self.cards().values())) - set(AG.holds()), {"own", "note", "menu"}, "autogrind starts no card he parked")
        self.assertNotIn("note", AG.owner_holds([{**self.cards()["note"], "autostart": "1"}]), "a later release ends a park note")
        os.makedirs(self.state)
        by = self.cards()
        moved = AG.unpark_once(list(by.values()), by, [({"id": "going"}, "x")], list(skips.items()), {})
        self.assertEqual(sorted(moved), ["auto", "other", "soft", "talk"])
        self.assertIn("retry-cause-auto", by, "the same run knows the new cause card")
        self.assertEqual(AG.unpark_once(list(by.values()), by, [], list(skips.items()), {}), [], "one time")
        st = {k: c["s"] for k, c in self.cards().items() if not k.startswith("retry-cause-")}
        self.assertEqual(st, {"own": "backlog", "note": "backlog", "menu": "backlog", "money": "backlog", "new": "backlog",
                              "buy": "backlog", "unsure": "backlog", "talk": "blocked", "other": "blocked", "auto": "blocked", "soft": "planned"})

    def test_what_counts_as_his_park(self):
        G = AG.mc_gates
        for n in ("📨 answered 10:11: Park it", "📨 answered 10:11: Not now, park it", "📨 answered: Park it, do not retry", "Parked by the owner 12-01",
                  "Owner said park it", "📨 answered 10:00: let's park it for now", "📨 answered 1:00: You can park it", "Parked per owner 12-01",
                  "Parked (owner, 12-01)", "Parked on owner request", "Parked as Jeff asked", "Owner wants this parked", "Parked at the owner's request", "Owner 12-01: park it", "Jeff: keep it parked", "📨 answered 9:05: 🗃️ Park it in backlog ⏪ before: x"):
            self.assertTrue(G.owner_parked({"id": "x", "n": n}), n)
        for n in ("Owner rule: never park this card", "📨 answered 10:00: Don't park it, start it now", "Owner: autogrind parked it by mistake, start it",
                  "Jeff wants the parking page fixed", "📨 answered 10:00: Start it now, I will test later", "🤖 auto-decided: parked",
                  "Owner said: ship the header now, footer later", "📨 answered 1:00: no need to park, retry", "not parked by the owner", "Owner asked for a blue header [parked blocker removed: kid]",
                  "🤖 auto-decided (owner rule 2026-11-19, no hard gate): Park it in backlog", "🤖 auto-decided (not an owner answer): Keep parked",
                  "Parked by autogrind at the retry cap, the owner did not answer", "Parked by Chief without the owner's word",
                  "Parked after 4 failed starts, owner asked to retry", "📨 answered 1:00: start the parked card", "📨 answered 1:00: why is it parked?", "📨 answered 9:05: Start it ⏪ before: Park it?"):
            self.assertFalse(G.owner_parked({"id": "x", "n": n}), n)

    def test_owner_answer_is_never_lost(self):
        self.write({"id": "c1", "s": "partial", "n": "old"})
        stale = dict(self.cards()["c1"])
        self.write({"id": "c1", "s": "partial", "n": "📨 answered 10:00: Drop this card", "queued": "1700000000000"})
        AG.block_retry_caps([(stale, self.CAP, "")], {"c1": stale}, {}, {}, False)
        c = self.cards()["c1"]
        self.assertEqual((c["s"], c["queued"], c["n"]), ("partial", "1700000000000", "📨 answered 10:00: Drop this card"))
        self.write({"id": "c2", "s": "planned"})
        self.at_cap("c2")
        self.finish("retry-cause-c2")
        by = self.cards()
        self.write({**by["c2"], "s": "partial", "queued": "1700000000000"}, by["retry-cause-c2"])
        self.assertEqual(self.resume(), [])
        self.assertEqual(self.cards()["c2"]["queued"], "1700000000000")

    def test_a_parked_cause_card_strands_nothing(self):
        self.write({"id": "c1", "s": "planned"})
        self.at_cap("c1")
        by = self.cards()
        self.write(by["c1"], {**by["retry-cause-c1"], "s": "backlog"})
        self.assertEqual(self.resume(), ["c1"])

    def test_dry_run_writes_nothing(self):
        self.write({"id": "c1", "s": "planned"})
        by = self.cards()
        self.assertEqual(AG.block_retry_caps([(by["c1"], self.CAP, "")], by, {}, {}, True), [])
        self.assertEqual((sorted(os.listdir(self.d)), self.cards()["c1"]["s"]), (["items.json"], "planned"))

    def test_menu_offers_no_park(self):
        text, ask = AG.skipheal_ask([({"id": "c1", "t": "T"}, self.CAP, "")])
        self.assertNotIn("park", text.lower())
        self.assertEqual([o["label"] for o in ask["questions"][0]["options"][:-1]], ["Try once more", "Drop the card"])

    def test_a_long_note_keeps_its_gate(self):
        note = "Needs the owner's approval to buy the paid API plan. " + "The job log says the same as before. " * 20
        self.write({"id": "c1", "s": "partial", "n": note.strip()})
        ctx = {"byId": {}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": AG.SP._now_ms(), "stack": "chief", "taskText": ""}
        gate = AG.skip_reason({**self.cards()["c1"], "s": "planned"}, ctx)
        self.assertTrue(gate)
        self.at_cap("c1")
        self.finish("retry-cause-c1")
        self.assertEqual(self.resume(), ["c1"])
        c = self.cards()["c1"]
        self.assertEqual(c["n"], note.strip())
        self.assertEqual(AG.skip_reason(c, ctx), gate, "the card comes back with its owner gate")

    def test_unclear_park_at_the_cap_gets_a_menu(self):
        self.write({"id": "c1", "s": "backlog", "n": "Parked by autogrind, the owner did not answer"}, {"id": "c2", "s": "backlog", "n": "parked: retry cap"})
        by = self.cards()
        kinds = {c["id"]: k for c, k, _w in AG.parked_cards(list(by.values()), {"c1": self.CAP, "c2": self.CAP})}
        self.assertEqual(kinds, {"c1": "held", "c2": "software"})
        self.assertEqual([c["id"] for c, _w, _h in self.at_cap("c1", "c2")], ["c1"], "a person says who parked it")
        self.assertEqual((self.cards()["c1"]["s"], self.cards()["c2"]["s"]), ("backlog", "blocked"))
        text, _ask = AG.skipheal_ask([(by["c1"], self.CAP, "")])
        self.assertNotIn("work on its cause", text)

    def test_a_shared_cause_never_closes_a_cycle(self):
        why = {"result": "failed", "summary": "mc-spawn could not start the job: no model answered on the host"}
        for ref in ("b", "Title of b"):
            with self.subTest(ref=ref):
                self.write({"id": "a", "s": "planned"}, {"id": "b", "s": "planned", "t": "Title of b"})
                with contextlib.suppress(FileNotFoundError):
                    os.remove(os.path.join(self.state, "retry-cause.json"))
                self.at_cap("a", receipts={"a": why})
                by = self.cards()
                by["retry-cause-a"].update(s="blocked", blockedBy=[ref])  # the cause job found that b must be done first
                self.write(*by.values())
                self.at_cap("b", receipts={"b": why})
                b = self.cards()["b"]
                self.assertEqual((b["s"], b["blockedBy"]), ("blocked", "retry-cause-b"), self.logs)

    def test_a_cause_that_waits_through_blocks_closes_no_cycle(self):
        why = {"result": "failed", "summary": "mc-spawn could not start the job: no model answered on the host"}
        self.write({"id": "a", "s": "planned"}, {"id": "b", "s": "planned", "blocks": ["retry-cause-a"]})
        self.at_cap("a", receipts={"a": why})
        self.at_cap("b", receipts={"b": why})
        self.assertEqual((self.cards()["b"]["s"], self.cards()["b"]["blockedBy"]), ("blocked", "retry-cause-b"), self.logs)

    def test_a_cause_card_that_waits_for_its_own_card_is_replaced(self):
        self.write({"id": "c1", "s": "planned"})
        self.at_cap("c1")
        for cause, new in (("retry-cause-c1", "retry-cause-c1-2"), ("retry-cause-c1-2", None)):
            by = self.cards()
            by["c1"].update(s="partial", blockedBy=[])  # taken out of the wait by hand
            by[cause].update(s="blocked", blockedBy=["c1"])
            self.write(*by.values())
            rest = [c["id"] for c, _w, _h in self.at_cap("c1")]
            self.assertEqual(rest, [] if new else ["c1"], self.logs)
            if new:
                self.assertEqual((self.cards()["c1"]["s"], self.cards()["c1"]["blockedBy"]), ("blocked", new))

    def test_a_start_by_hand_keeps_the_fresh_retry_count(self):
        for ended in ({"s": "partial", "n": "[job ended; needs check]", "blockedBy": []}, {"s": "partial", "n": "x"}):
            with self.subTest(ended=ended):
                with contextlib.suppress(FileNotFoundError):
                    os.remove(os.path.join(self.state, "retry-cause.json"))
                self.write({"id": "c1", "s": "planned"})
                self.at_cap("c1")
                by = self.cards()
                by["c1"].update(s="running", job="code")
                self.write(*by.values())
                self.assertEqual(self.resume(), [])
                by["c1"].update(ended)
                self.write(*by.values())
                self.assertEqual(self.resume(), [], "the cause is still open")
                self.assertEqual(self.at_cap("c1"), [])
                self.assertEqual(self.cards()["c1"]["blockedBy"], "retry-cause-c1", "same cause card, no second one")
                by = self.cards()
                self.assertNotIn("retry-cause-c1-2", by)
                by["c1"].update(ended)
                self.write(*by.values())
                self.finish("retry-cause-c1")
                seen = list(self.cards().values())
                again = AG.mc_retry_cause.resume(seen, mc_bin=self.MC, state_dir=self.state, log=AG.log)
                c = self.cards()["c1"]
                self.assertTrue(c.get("triesFrom"))
                self.assertEqual(next(x for x in seen if x["id"] == "c1").get("triesFrom"), c["triesFrom"], "this run counts from it too")
                self.assertEqual((again, c["s"]), ([], "partial") if "blockedBy" in ended else (["c1"], "planned"), "a card that left the wait keeps its state")

    def test_an_answer_while_the_cause_card_is_filed_is_not_lost(self):
        R = AG.mc_retry_cause
        answer = {"id": "c1", "s": "partial", "n": "📨 answered 10:00: Drop this card", "queued": "1700000000000"}
        # Before the second check, and between the link and the state. An answer to a blocked card also moves its state.
        for step, state, links in (("add", "partial", None), ("field", "partial", None), ("field", "blocked", "dep")):
            with self.subTest(step=step, state=state):
                with contextlib.suppress(FileNotFoundError):
                    os.remove(os.path.join(self.state, "retry-cause.json"))
                self.write({"id": "c1", "s": state, "n": "old", **({"blockedBy": links} if links else {})}, {"id": "dep", "s": "planned"})
                real = R._Mc.run

                def run(mc, *args):
                    out = real(mc, *args)
                    if args[0] == step and (step == "add" or args[1:3] == ("c1", "blockedBy")) and not self.cards()["c1"].get("queued"):
                        by = self.cards()
                        self.write({**by["c1"], **answer}, *[c for i, c in by.items() if i != "c1"])
                    return out
                R._Mc.run = run
                try:
                    self.assertEqual(self.at_cap("c1"), [])
                finally:
                    R._Mc.run = real
                c = self.cards()["c1"]
                self.assertEqual((c["s"], c["n"], c.get("queued"), c.get("blockedBy")), ("partial", answer["n"], answer["queued"], links), self.logs)

    def test_a_park_after_the_card_was_read_stays(self):
        self.write({"id": "c1", "s": "backlog", "n": "keep this note"})
        stale = self.cards()
        self.write({**stale["c1"], "parkedBy": "https://discord.com/channels/1/2/3"})  # the note and the state stay the same
        self.assertEqual(AG.block_retry_caps([(stale["c1"], self.CAP, "")], stale, {}, {}, False), [])
        c = self.cards()["c1"]
        self.assertEqual((c["s"], bool(c.get("parkedBy")), c.get("blockedBy")), ("backlog", True, None), self.logs)

    def test_a_park_right_before_the_write_stays(self):
        """Closed under the lock of mc: the park comes after the last read of each writer that moves a backlog card."""
        R, url = AG.mc_retry_cause, "https://discord.com/channels/1/2/3"
        real, subrun = R._Mc.run, AG._ag_park.subprocess.run

        def park():
            by = self.cards()
            by["c1"]["parkedBy"] = url
            self.write(*by.values())

        def run(mc, *args):
            if args[:2] == ("set", "c1"):
                park()
            return real(mc, *args)

        def sub(cmd, *a, **kw):
            if cmd[1:4] == ["set", "c1", "planned"]:
                park()
            return subrun(cmd, *a, **kw)
        os.makedirs(self.state)
        self.addCleanup(lambda: (setattr(R._Mc, "run", real), setattr(AG._ag_park.subprocess, "run", subrun)))
        for writer in ("hold", "resume", "unpark_once"):
            with self.subTest(writer=writer):
                self.write({"id": "c1", "s": "backlog", "n": "parked by autogrind at the retry cap"})
                if writer == "resume":
                    self.at_cap("c1")
                    self.finish("retry-cause-c1")
                    by = self.cards()
                    by["c1"]["s"] = "backlog"
                    self.write(*by.values())
                R._Mc.run, AG._ag_park.subprocess.run = run, sub
                by = self.cards()
                if writer == "hold":
                    self.assertEqual(self.at_cap("c1"), [])
                elif writer == "resume":
                    self.assertEqual(self.resume(), [])
                else:
                    self.assertEqual(AG.unpark_once(list(by.values()), by, [], [], {}), [])
                R._Mc.run, AG._ag_park.subprocess.run = real, subrun
                c = self.cards()["c1"]
                self.assertEqual((c["s"], c.get("parkedBy"), c.get("blockedBy")), ("backlog", url, None), self.logs)
                with contextlib.suppress(FileNotFoundError):
                    os.remove(os.path.join(self.state, "retry-cause.json"))

    def test_a_menu_about_a_longer_id_parks_no_other_card(self):
        import json
        qs = [{"id": "a", "question": "What about vertex-ui-pause?"}, {"id": "b", "question": "What about other?"}]
        self.bot_asks(json.dumps({"sets": [], "closed": [{"messageIds": {"0": "1"}, "questions": qs, "answers": {"a": "Keep it parked"}}]}))
        self.assertTrue(AG.mc_gates.owner_parked({"id": "vertex-ui-pause", "asked": ["1"]}))
        self.assertFalse(AG.mc_gates.owner_parked({"id": "vertex-ui", "asked": ["1"]}))

    def test_a_card_without_a_note_starts_again(self):
        self.write({"id": "vertex-arm-live-badge", "s": "planned"})
        self.at_cap("vertex-arm-live-badge")
        self.finish("retry-cause-vertex-arm-live-badge")
        self.assertEqual(self.resume(), ["vertex-arm-live-badge"])
        self.assertNotIn("arm-live", self.cards()["vertex-arm-live-badge"]["n"])

    def test_a_released_card_at_the_cap_is_not_stuck(self):
        url = "https://discord.com/channels/1/2/3"
        self.write({"id": "field", "s": "backlog", "parkedBy": url, "autostart": "1"}, {"id": "tag", "s": "backlog", "parkedBy": url, "tags": ["autostart"]},
                   {"id": "his", "s": "backlog", "parkedBy": url})
        self.assertEqual(self.at_cap("field", "tag", "his"), [])
        self.assertEqual({k: self.cards()[k]["s"] for k in ("field", "tag", "his")}, {"field": "blocked", "tag": "blocked", "his": "backlog"})

    def test_an_open_question_is_not_taken_away(self):
        self.write({"id": "c1", "s": "planned"})
        self.at_cap("c1")
        self.finish("retry-cause-c1")
        by = self.cards()
        by["c1"].update(q="https://discord.com/channels/1/2/3", action="Answer the menu")
        self.write(*by.values())
        self.assertEqual(self.resume(), [])
        self.assertEqual(self.cards()["c1"]["s"], "blocked")
        self.write({k: v for k, v in by["c1"].items() if k not in ("q", "action")}, by["retry-cause-c1"])
        self.assertEqual(self.resume(), ["c1"])

    def bot_asks(self, text):
        os.makedirs(os.environ["OMP_BOT_STATE_DIR"], exist_ok=True)
        with open(os.path.join(os.environ["OMP_BOT_STATE_DIR"], "asks.json"), "w") as f:
            f.write(text)

    def test_no_other_answer_releases_his_park(self):
        import json
        ask = lambda at, a, card: {"messageIds": {"0": str(at)}, "card": card, "questions": [{"id": "a", "question": "x"}], "answers": {"a": a}, "answeredAt": at}
        for later in ("▶️ Start bar now", "Retry with backoff", "Start repoless (/tmp)", "Release: start it"):
            self.bot_asks(json.dumps({"sets": [], "closed": [ask(1, "Keep it parked", "c1"), ask(2, later, "bar")]}))
            self.write({"id": "c1", "s": "backlog", "asked": ["1", "2"]})
            self.assertEqual(AG.owner_holds(list(self.cards().values())), {"c1"} | set(AG.holds()), later)

    def test_his_menu_park_outlives_the_menu(self):
        import json
        self.bot_asks(json.dumps({"sets": [], "closed": [{"messageIds": {"0": "1"}, "card": "c1", "questions": [{"id": "a", "question": "x"}], "answers": {"a": "Keep it parked"}}]}))
        self.write({"id": "c1", "s": "backlog", "n": "keep this note", "autostart": "1"}, {"id": "c2", "s": "backlog"})
        os.makedirs(self.state)
        by = self.cards()
        self.assertEqual(AG.unpark_once(list(by.values()), by, [], [], {}), [])
        c = self.cards()["c1"]
        self.assertTrue(c.get("parkedBy"))
        self.assertEqual((c["s"], c["n"], c.get("autostart")), ("backlog", "keep this note", "1"), "a later release stays")
        self.assertIsNone(self.cards()["c2"].get("parkedBy"))
        self.bot_asks('{"sets": [], "closed": []}')
        self.assertTrue(AG.mc_gates.owner_parked(c))

    def test_unreadable_records_release_nothing(self):
        self.bot_asks("{broken")
        self.write({"id": "c1", "s": "backlog", "asked": ["1"], "n": "parked"}, {"id": "c2", "s": "backlog", "n": "parked"})
        cards = list(self.cards().values())
        self.assertEqual(AG.owner_holds(cards), {"c1"} | set(AG.holds()))
        os.makedirs(self.state)
        self.assertEqual(AG.unpark_once(cards, self.cards(), [], [], {}), [])
        self.assertFalse(os.path.exists(AG.unpark_stamp()), "the move waits until the menus can be read")
        self.write({"id": "c3", "s": "planned"})
        self.at_cap("c3")
        AG.mc_retry_cause.resume([], mc_bin=self.MC, state_dir=self.state, log=AG.log)
        self.assertIn("c3", AG.mc_retry_cause.load(self.state)["cards"], "an unreadable tracker keeps the round count")

    def run_ag(self, starts, skipped=(), at_launch=None, where=("/tmp", "named")):
        """One real mc-autogrind run on the test tracker; returns the ids it launched. `at_launch` changes the tracker after
        the pick, before the re-check."""
        import argparse
        from unittest import mock
        os.makedirs(self.state, exist_ok=True)
        launched, p = [], lambda n: os.path.join(self.state, n)

        def pick(cards, ctx, free):
            by = {c["id"]: c for c in cards}
            if at_launch:
                at_launch()
            return [(by[i], "chief") for i in starts], [(i, self.CAP) for i in skipped]
        with contextlib.ExitStack() as st:
            for m in (mock.patch.multiple(AG, RUN_LOCK=p("run.lock"), OFF_FLAG=p("off"), LEDGER=p("autogrind.jsonl"), STATUS=p("autogrind.json"),
                                          LOG=p("log"), SKIPHEAL=p("skipheal.json"), STARVE=p("starve.json"), pick=pick,
                                          cfg=lambda: {**AG.DEFAULTS, "neonModel": "", "boatClaudeModel": ""}, confirm_started=lambda *a, **k: [],
                                          holds=lambda: set(), usage_high=lambda *a, **k: (False, "ok"), probes=lambda *a, **k: {},
                                          stale_findings=lambda *a, **k: [], repo_choice=lambda *a, **k: ("/tmp/x", "named"),
                                          resolve_run_cwd=lambda *a, **k: where, free_slots=lambda *a, **k: ({"chief": 2}, {"chief": "0/2"}),
                                          ask_skipheal=lambda due, *a, **k: self.logs.append(("menu", [d[0]["id"] for d in due])),
                                          skipheal_due=lambda cards, sk, *a, **k: [(c, dict(sk)[c["id"]], "") for c in cards if c["id"] in dict(sk)],
                                          launch=lambda c, *a, **k: (launched.append(c["id"]), (True, "ok"))[1]),
                      mock.patch.multiple(AG.SP, maint_pause=lambda *a, **k: None, dev_freeze=lambda *a, **k: None, card_list=lambda: list(self.cards().values()),
                                          card_stack=lambda c: "chief", panes=lambda *a, **k: [], read_jsonl=lambda *a, **k: [], tab_cap=lambda *a, **k: None,
                                          reservations=lambda *a, **k: [])):
                st.enter_context(m)
            AG.run(argparse.Namespace(dry_run=False, report=False, explain=False, boat="auto"))
        return launched

    def good(self, cid, **kw):
        task = os.path.join(self.d, "tasks", f"{cid}-task.md")
        os.makedirs(os.path.dirname(task), exist_ok=True)
        with open(task, "w") as f:
            f.write("# Task\nFlow: full\nHost: rig (rig files)\n\n## Goal\nMake the report page show the build date in the page footer.\n\n"
                    "## Acceptance check\n- The page footer shows the build date.\n")
        return {"id": cid, "t": "Show the build date on the report page", "s": "planned", "task": task, **kw}

    def test_run_names_the_default_repo_in_the_brief_and_the_task(self):
        """Card autogrind-unit-card-example-org-repo: the task of a unit fix card says that its repo is unknown."""
        for how, named in (("stack-default", True), ("named", False)):
            card = self.good("c1")
            with open(card["task"]) as f:
                text = f.read().replace("Host:", "Repo: (unknown: find the repo that owns x.service first)\nHost:", 1)
            with open(card["task"], "w") as f:
                f.write(text)
            self.write(card)
            self.assertEqual(self.run_ag(["c1"], where=("/tmp", how)), ["c1"])
            for path in (card["task"], os.path.join(AG.MCDIR, "tasks", "c1-autogrind.md")):
                with open(path) as f:
                    got = f.read()
                self.assertEqual(("Repo: /tmp (chosen by mc-autogrind" in got, "Repo: (unknown" in got), (named, not named), (how, path))

    def test_run_blocks_a_card_at_the_cap(self):
        self.write(self.good("c1"))
        self.assertEqual(self.run_ag([], ["c1"]), [])
        self.assertEqual((self.cards()["c1"]["s"], self.cards()["c1"]["blockedBy"]), ("blocked", "retry-cause-c1"), self.logs)
        self.assertNotIn("menu", [m[0] for m in self.logs if isinstance(m, tuple)])
        self.finish("retry-cause-c1")
        self.run_ag([])
        self.assertEqual(self.cards()["c1"]["s"], "planned")

    def test_run_starts_no_card_that_he_parked_after_the_pick(self):
        self.write(self.good("c1"), self.good("c2"))
        by = self.cards()
        park = lambda: self.write({**by["c1"], "s": "backlog", "parkedBy": "https://discord.com/channels/1/2/3"}, by["c2"])
        self.assertEqual(self.run_ag(["c1", "c2"], at_launch=park), ["c2"], self.logs)

    def test_run_says_where_the_job_starts(self):
        """Card autogrind-job-inherits-repo: the note is in the brief, and the repo of the finder is not fixed in the task file."""
        for where, words in ((("/tmp", "repoless"), "This job has no repo"), (("/tmp", "found-by"), "used the repo of the job that filed the card")):
            c = self.good("c1", foundBy="c9")
            self.write(c)
            self.assertEqual(self.run_ag(["c1"], where=where), ["c1"], self.logs)
            with open(os.path.join(AG.MCDIR, "tasks", "c1-autogrind.md"), encoding="utf-8") as f:
                self.assertIn(words, f.read())
            with open(c["task"], encoding="utf-8") as f:
                self.assertNotIn("Repo:", f.read())

    def test_old_menu_holds_no_card(self):
        led = {"c1": {"reason": self.CAP, "askedMs": 5}, "c2": {"reason": "trading engine deploy", "askedMs": 5}}
        AG.forget_old_cap_asks([("c1", self.CAP), ("c2", "trading engine deploy")], led)
        self.assertEqual(list(led), ["c2"])


if __name__ == "__main__":
    unittest.main()
