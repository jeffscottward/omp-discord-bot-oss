#!/usr/bin/env python3
"""Tests for auto-starting isolate-off blocked receipts via host-only verified owner approval
(card blocked-receipt-isolate-elevation)."""
from __future__ import annotations

import contextlib
import datetime
import importlib.machinery
import importlib.util
import itertools
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fm_gates  # noqa: E402
import fm_releasable  # noqa: E402
import fm_release_store as rs  # noqa: E402
import fm_start_policy  # noqa: E402

_loader = importlib.machinery.SourceFileLoader("fm_autogrind_mod", os.path.join(HERE, "fm-autogrind"))
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
AG = importlib.util.module_from_spec(_spec)
_loader.exec_module(AG)

TS = 1_700_000_000_000


def make_receipt(**kw):
    r = {
        "card": "c1",
        "result": "blocked",
        "tsMs": TS,
        "summary": "Needs FIRSTMATE: start outside the job sandbox (fm-spawn --isolate service-deploy|off) for deploy",
    }
    r.update(kw)
    return r


class TestIsolateElevation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.releases_dir = os.path.join(self.tmp, "releases")
        os.makedirs(self.releases_dir, mode=0o700, exist_ok=True)  # a group-writable dir (umask 002) is not trusted
        self.patch_rel = mock.patch.object(rs, "releases_dir", lambda home=None: self.releases_dir)
        self.patch_rel.start()
        self.addCleanup(self.patch_rel.stop)
        self.asks_file = os.path.join(self.tmp, "asks.json")
        self.ledger_file = os.path.join(self.tmp, "ingest-releases.json")
        os.environ.pop("FM_ISOLATE_ACTIVE", None)

    def write_asks(self, sets):
        with open(self.asks_file, "w", encoding="utf-8") as f:
            json.dump({"sets": sets}, f)
        AG._ANSWERED_CACHE.clear()
        AG._APPROVED_CACHE.clear()

    def test_card_needs_isolate_off_with_elevated_card(self):
        """An elevated card with [waits for host run outside sandbox] tag in note must NOT trigger card_needs_isolate_off."""
        c_elev = {
            "id": "c1",
            "risk": "service-deploy",
            "autostart": "1",
            "n": "🧾 Receipt blocked: Needs host run [waits for host run outside sandbox]",
        }
        rs.grant("c1", "service-deploy")
        self.assertTrue(rs.card_profile_released(c_elev, "service-deploy"))
        self.assertFalse(fm_gates.card_needs_isolate_off(c_elev))

        # A non-elevated card with the same tag DOES trigger card_needs_isolate_off
        c_nonelev = {
            "id": "c2",
            "risk": "code",
            "n": "🧾 Receipt blocked: Needs host run [waits for host run outside sandbox]",
        }
        self.assertTrue(fm_gates.card_needs_isolate_off(c_nonelev))

    def test_card_needs_isolate_off_elevated_root_paths_still_hold(self):
        """Even an elevated card requiring true root or system-level paths must trigger card_needs_isolate_off."""
        c_root = {
            "id": "c1",
            "risk": "service-deploy",
            "autostart": "1",
            "n": "Needs to run as root to edit /etc/systemd/system/x.service",
        }
        rs.grant("c1", "service-deploy")
        self.assertTrue(fm_gates.card_needs_isolate_off(c_root))

    def test_is_release_answer_vocabulary(self):
        """Vocabulary check for _is_release_answer: matches release and approve options, rejects declines."""
        # Positive release options
        self.assertTrue(AG._is_release_answer("Release"))
        self.assertTrue(AG._is_release_answer("Release (outside sandbox)"))
        self.assertTrue(AG._is_release_answer("Release: proceed with service deploy"))
        self.assertTrue(AG._is_release_answer("Release and rerun"))
        self.assertTrue(AG._is_release_answer("Release it"))
        self.assertTrue(AG._is_release_answer("Release the job"))
        # Positive approve options
        self.assertTrue(AG._is_release_answer("Approve"))
        self.assertTrue(AG._is_release_answer("Approved"))
        self.assertTrue(AG._is_release_answer("Proceed"))
        self.assertTrue(AG._is_release_answer("Yes, run outside sandbox"))
        # Negative / decline options
        self.assertFalse(AG._is_release_answer("No"))
        self.assertFalse(AG._is_release_answer("Decline"))
        self.assertFalse(AG._is_release_answer("Cancel"))
        self.assertFalse(AG._is_release_answer("Don't run"))
        self.assertFalse(AG._is_release_answer("Other: run as root"))
        self.assertFalse(AG._is_release_answer(""))

    def test_release_pick_menu_ids_with_approvals(self):
        """release_pick_menu_ids extracts verified button picks for Release/Approve."""
        sets = [
            {
                "card": "card-svc",
                "answerVia": "pick",
                "messageIds": {"0": "1001"},
                "questions": [{"id": "q1"}],
                "answers": {"q1": ["Approve outside sandbox"]},
            },
            {
                "card": "card-ing",
                "answerVia": "pick",
                "messageIds": {"0": "1002"},
                "questions": [{"id": "q2"}],
                "answers": {"q2": ["Release"]},
            },
            {
                "card": "card-declined",
                "answerVia": "pick",
                "messageIds": {"0": "1003"},
                "questions": [{"id": "q3"}],
                "answers": {"q3": ["Cancel"]},
            },
            {
                "card": "card-freetext",
                "answerVia": "free_text",
                "messageIds": {"0": "1004"},
                "questions": [{"id": "q4"}],
                "answers": {"q4": ["Approve"]},
            },
        ]
        self.write_asks(sets)
        rel = AG.release_pick_menu_ids(self.asks_file)
        self.assertIn("1001", rel.get("card-svc", set()))
        self.assertIn("1002", rel.get("card-ing", set()))
        self.assertNotIn("card-declined", rel)
        self.assertNotIn("card-freetext", rel)

    def test_elevated_release_due_profiles(self):
        """elevated_release_due matches both service-deploy and ingest-install cards."""
        rel_ids = {"card-svc": {"2001"}, "card-ing": {"2002"}}

        # service-deploy due
        c_svc = {"id": "card-svc", "risk": "service-deploy", "q": "https://discord.com/channels/1/2/2001"}
        self.assertEqual(AG.ingest_release_due(c_svc, rel_ids), "2001")

        # ingest-install due
        c_ing = {"id": "card-ing", "risk": "ingest-install", "src": "https://discord.com/channels/1/2/2002"}
        self.assertEqual(AG.ingest_release_due(c_ing, rel_ids), "2002")

        # autostart=1 without host release record is still due so apply_releases writes the host record
        c_svc_done = dict(c_svc, autostart="1")
        self.assertEqual(AG.ingest_release_due(c_svc_done, rel_ids), "2001")

        # already released (autostart=1 + host release record)
        rs.grant("card-svc", "service-deploy", by="test")
        self.assertIsNone(AG.ingest_release_due(c_svc_done, rel_ids))
        rs.revoke("card-svc")

        # code risk cannot release via this mechanism
        c_code = dict(c_svc, risk="code")
        self.assertIsNone(AG.ingest_release_due(c_code, rel_ids))

        # already applied in ledger
        self.assertIsNone(AG.ingest_release_due(c_svc, rel_ids, applied={"card-svc": ["2001"]}))

    def test_skip_reason_unreleased_service_deploy(self):
        """Unreleased service-deploy card gets specific informative message, not generic --isolate off."""
        c_svc = {
            "id": "card-svc-unrel",
            "t": "Deploy vertex web service",
            "risk": "service-deploy",
            "n": "Needs an unsandboxed host run outside the job sandbox (FIRSTMATE: fm-spawn --isolate off)",
        }
        ctx = {
            "cfg": {},
            "byId": {c_svc["id"]: c_svc},
            "receipts": {},
            "now": 1_700_000_000_000,
            "taskText": "Deploy service to host\n",
        }
        res = AG.skip_reason(c_svc, ctx)
        self.assertIn("needs host run: service deploy", res or "")
        self.assertIn("fm-spawn --isolate service-deploy", res or "")


    def test_skip_reason_released_service_deploy_not_skipped_by_past_receipt(self):
        """A released service-deploy card with --isolate off in past receipt note is NOT skipped by isolate-off."""
        c_svc = {
            "id": "card-svc-rel",
            "t": "Deploy vertex web service",
            "risk": "service-deploy",
            "autostart": "1",
            "n": "🧾 Receipt blocked: Needs an unsandboxed host run outside the job sandbox (FIRSTMATE: fm-spawn --isolate off) [waits for host run outside sandbox]",
        }
        rs.grant("card-svc-rel", "service-deploy")
        self.assertTrue(rs.card_profile_released(c_svc, "service-deploy"))
        eve = datetime.datetime(2026, 11, 27, 18, 0)  # evening after close
        ctx = {
            "cfg": {},
            "byId": {c_svc["id"]: c_svc},
            "receipts": {},
            "now": int(eve.timestamp() * 1000),
            "nowDt": eve,
            "taskText": "Deploy service to host\n",
        }
        tf = os.path.join(self.tmp, "task.md")
        with open(tf, "w", encoding="utf-8") as f:
            f.write("Flow: full\n## Acceptance check\nPassed\n")
        with mock.patch.object(AG, "task_path", return_value=tf):
            res = AG.skip_reason(c_svc, ctx)
            self.assertIsNone(res)
    def test_skip_reason_planned_with_active_isolate_off_receipt_after_note_replaced(self):
        """Planned card whose note was replaced after owner answer still skips bwrap via active blocked receipt."""
        c = {
            "id": "card-iso-answered",
            "t": "Fix boat-gitlab.on CI boundary trip",
            "s": "planned",
            "n": "📨 answered 00:09: Release (outside sandbox) [reconcile: owner answer -> planned]",
            "receipt": str(TS),
        }
        rec = {
            "card": "card-iso-answered",
            "result": "blocked",
            "tsMs": TS,
            "summary": "Needs FIRSTMATE: start outside the job sandbox (fm-spawn --isolate off) to write ~/.local/state/fm-spawn/boat-gitlab.on",
        }
        explain = {}
        ctx = {
            "cfg": {},
            "byId": {c["id"]: c},
            "receipts": {c["id"]: rec},
            "now": TS + 60_000,
            "taskText": "Flow: full\n## Acceptance check\nPassed\n",
            "explain": explain,
        }
        res = AG.skip_reason(c, ctx)
        self.assertEqual(res, "needs unsandboxed host run (FIRSTMATE: fm-spawn --isolate off)")
        self.assertIn("outside the job sandbox", explain.get("hit", ""))

    def test_skip_reason_released_service_deploy_not_skipped_by_active_isolate_off_receipt(self):
        """A released service-deploy card is not blocked by its prior isolate-off blocked receipt."""
        c_svc = {
            "id": "card-svc-rel-rec",
            "t": "Deploy vertex web service",
            "s": "planned",
            "risk": "service-deploy",
            "autostart": "1",
            "n": "📨 answered 00:09: Approve outside sandbox",
            "receipt": str(TS),
        }
        rec = {
            "card": "card-svc-rel-rec",
            "result": "blocked",
            "tsMs": TS,
            "summary": "Needs FIRSTMATE: start outside the job sandbox (fm-spawn --isolate off)",
        }
        rs.grant("card-svc-rel-rec", "service-deploy")
        eve = datetime.datetime(2026, 11, 27, 18, 0)
        ctx = {
            "cfg": {},
            "byId": {c_svc["id"]: c_svc},
            "receipts": {c_svc["id"]: rec},
            "now": int(eve.timestamp() * 1000),
            "nowDt": eve,
            "taskText": "Deploy service to host\n",
        }
        tf = os.path.join(self.tmp, "task-rel-rec.md")
        with open(tf, "w", encoding="utf-8") as f:
            f.write("Flow: full\n## Acceptance check\nPassed\n")
        with mock.patch.object(AG, "task_path", return_value=tf):
            self.assertIsNone(AG.skip_reason(c_svc, ctx))

    def test_skip_reason_stale_isolate_off_receipt_ignored(self):
        """A blocked isolate-off receipt strictly older than card['receipt'] does not block a planned card."""
        c = {
            "id": "card-iso-stale",
            "t": "Fix boat-gitlab.on CI boundary trip",
            "s": "planned",
            "n": "Updated plan",
            "receipt": str(TS + 10_000),
        }
        rec = {
            "card": "card-iso-stale",
            "result": "blocked",
            "tsMs": TS,
            "summary": "Needs FIRSTMATE: start outside the job sandbox (fm-spawn --isolate off)",
        }
        ctx = {
            "cfg": {},
            "byId": {c["id"]: c},
            "receipts": {c["id"]: rec},
            "now": TS + 60_000,
            "taskText": "Flow: full\n## Acceptance check\nPassed\n",
        }
        tf = os.path.join(self.tmp, "task-stale.md")
        with open(tf, "w", encoding="utf-8") as f:
            f.write("Flow: full\n## Acceptance check\nPassed\n")
        with mock.patch.object(AG, "task_path", return_value=tf):
            self.assertIsNone(AG.skip_reason(c, ctx))

    def test_apply_releases_service_deploy_live(self):
        """apply_releases sets autostart 1 and updates ledger for service-deploy cards."""
        sets = [
            {
                "card": "card-svc-rel",
                "answerVia": "pick",
                "messageIds": {"0": "3001"},
                "questions": [{"id": "q1"}],
                "answers": {"q1": ["Approve outside sandbox"]},
            }
        ]
        self.write_asks(sets)
        c = {
            "id": "card-svc-rel",
            "risk": "service-deploy",
            "q": "https://discord.com/channels/1/2/3001",
        }
        with mock.patch("subprocess.run") as mock_run, mock.patch.object(rs, "is_released", return_value=True):
            mock_run.return_value = mock.MagicMock(returncode=0, stdout="ok", stderr="")
            done = AG.apply_releases([c], dry_run=False, path=self.asks_file, ledger_path=self.ledger_file)
            self.assertEqual(done, ["card-svc-rel"])
            self.assertEqual(c.get("autostart"), "1")
            # Verify ledger updated
            with open(self.ledger_file, "r", encoding="utf-8") as f:
                ledger = json.load(f)
            self.assertEqual(ledger.get("card-svc-rel"), ["3001"])


class TestReleaseLinkCleared(unittest.TestCase):
    """Card autogrind-release-link-cleared: the reconcile clears an answered q before autogrind reads it. A pick on
    autogrind's own release menu still counts, once, until a later decision or `autostart -` replaces it."""

    CID = "vertex-valuation-scan-install"
    RELEASE, PARK = "Release: start it", "Keep it parked"
    RULE = {"service-deploy": "svc-release", "ingest-install": "ingest-release"}

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.releases_dir = os.path.join(self.tmp, "releases")
        os.makedirs(self.releases_dir, mode=0o700)
        p = mock.patch.object(rs, "releases_dir", lambda home=None: self.releases_dir)
        p.start()
        self.addCleanup(p.stop)
        os.environ.pop("FM_ISOLATE_ACTIVE", None)
        self.asks = os.path.join(self.tmp, "asks.json")
        self.ledger = os.path.join(self.tmp, "state", "ledger.json")

    def menu(self, mid, answer=None, at=1000, answered=None, via="pick", rule="svc-release", card=None, **kw):
        """One closed or open set as src/ask/ask.ts stores it, with the real releasable-card question."""
        cid = card or self.CID
        _, ask = fm_releasable.releasable_ask_payload({"id": cid, "t": "Install the scan", "risk": "service-deploy"}, rule, "waits")
        q = ask["questions"][0]
        labels = [o["label"] if isinstance(o, dict) else o for o in q["options"]]
        s = {"card": cid, "createdAt": at, "questions": [{"id": q["id"], "options": labels}], "messageIds": {"0": mid},
             "answers": {q["id"]: [answer]} if answer else {}}
        if answer:
            s.update(answered=True, answerVia=via, answeredAt=answered or at + 10)
        s.update(kw)
        return s

    def other_menu(self, mid, answer, options=("Unblock & start it", "Keep it parked", "Drop the card"), qid="other", at=2000):
        """A menu of the card that offers no release of its own (unless `options` say so)."""
        s = {"card": self.CID, "createdAt": at, "questions": [{"id": qid, "question": "Next step?", "options": list(options)}],
             "messageIds": {"0": mid}, "answers": {qid: [answer]} if answer else {}}
        return {**s, "answered": True, "answerVia": "pick", "answeredAt": at + 10} if answer else s

    def card(self, **kw):
        return {"id": self.CID, "s": "planned", "risk": "service-deploy", "n": "📨 answered 10:07: Release: start it", **kw}

    def run_apply(self, closed, card, open_sets=(), dry_run=False, broken=""):
        """apply_releases with a fake `fm` that keeps the host release store in step, as `fm field` does. `broken`: how
        `fm field <id> autostart 1` fails ("exit 1", "timeout", "no record", or "lowered": the owner set risk code just before), or "risk" when
        `fm field <id> risk` fails."""
        with open(self.asks, "w", encoding="utf-8") as f:
            json.dump({"sets": list(open_sets), "closed": list(closed)}, f)
        self.calls = []

        def fake_fm(argv, **kw):
            with mock.patch.dict(os.environ, kw.get("env") or {}):
                return run_fm(argv)

        def run_fm(argv):
            self.calls.append(argv[1:])
            if argv[1:] == ["field", self.CID, "autostart", "1"]:
                if broken == "timeout":
                    raise AG.subprocess.TimeoutExpired(argv, 30)
                if broken == "lowered":
                    rs.set_host_risk(self.CID, "code")
                    return mock.Mock(returncode=0, stdout="", stderr="")
                if broken == "exit 1":
                    return mock.Mock(returncode=1, stdout="", stderr="items.json is locked")
                with mock.patch.object(rs, "grant", side_effect=OSError("disk full")) if broken == "no record" else contextlib.nullcontext():
                    rs.sync_card({**card, "autostart": "1"}, by="test")
            elif argv[1:4] == ["field", self.CID, "risk"]:
                if broken == "risk":
                    return mock.Mock(returncode=1, stdout="", stderr="lowering it needs the owner's answer")
                rs.set_host_risk(self.CID, argv[4])
                rs.sync_card({**card, "risk": argv[4]}, by="test", grant_ok=False)
            return mock.Mock(returncode=0, stdout="", stderr="")

        with mock.patch.object(AG.subprocess, "run", side_effect=fake_fm), mock.patch("builtins.print"):
            return AG.apply_releases([card], dry_run=dry_run, path=self.asks, ledger_path=self.ledger)

    def take_back(self, at_ms):
        """The owner takes the release back: a host `fm field <id> autostart -`."""
        with mock.patch.object(rs.time, "time", return_value=at_ms / 1000):
            rs.sync_card({"id": self.CID, "risk": "service-deploy"})

    def read_ledger(self):
        if not os.path.exists(self.ledger):
            return {}
        with open(self.ledger, encoding="utf-8") as f:
            return json.load(f)

    def reset(self):
        rs.revoke(self.CID)
        for kind in ("risk", "held"):
            if os.path.exists(os.path.join(self.releases_dir, f"{self.CID}.{kind}")):
                os.unlink(os.path.join(self.releases_dir, f"{self.CID}.{kind}"))
        if os.path.exists(self.ledger):
            os.unlink(self.ledger)

    def test_pick_applies_when_q_and_src_were_cleared(self):
        for risk, rule in self.RULE.items():
            for links in ({}, {"q": "", "src": ""}, {"q": "-"}, {"src": "https://discord.com/channels/1/2/7"}):
                with self.subTest(risk=risk, links=links):
                    self.reset()
                    c = self.card(risk=risk, **links)
                    self.assertEqual(self.run_apply([self.menu("501", self.RELEASE, rule=rule)], c), [self.CID])
                    self.assertEqual(c["autostart"], "1")
                    self.assertTrue(rs.card_profile_released(c, risk))
                    self.assertEqual(self.read_ledger(), {self.CID: ["501"]})

    def test_waiting_card_moves_to_planned(self):
        c = self.card(s="waiting")
        self.assertEqual(self.run_apply([self.menu("501", self.RELEASE)], c), [self.CID])
        self.assertEqual(c["s"], "planned")

    def test_dry_run_changes_nothing(self):
        c = self.card()
        self.assertEqual(self.run_apply([self.menu("501", self.RELEASE)], c, dry_run=True), [self.CID])
        self.assertEqual((self.calls, c.get("autostart"), self.read_ledger()), ([], None, {}))
        replaced = [self.menu("501", self.RELEASE), self.menu("502", self.PARK, at=2000)]
        self.assertEqual(self.run_apply(replaced, c, dry_run=True), [])
        self.assertEqual(self.read_ledger(), {})

    def test_pick_applies_once(self):
        closed = [self.menu("501", self.RELEASE)]
        self.assertEqual(self.run_apply(closed, self.card()), [self.CID])
        rs.revoke(self.CID)
        self.assertEqual(self.run_apply(closed, self.card()), [])

    def test_take_back_holds_a_pick_that_was_never_applied(self):
        closed = [self.menu("501", self.RELEASE, answered=1010)]
        self.take_back(1500)
        self.assertEqual(self.run_apply(closed, self.card()), [])
        linked = self.card(q="https://discord.com/channels/1/2/501")
        self.assertEqual(self.run_apply(closed, linked), [])
        # a Release picked after the take-back counts
        self.assertEqual(self.run_apply([*closed, self.menu("502", self.RELEASE, at=2000)], self.card()), [self.CID])

    def test_pick_of_an_already_released_card_does_not_release_it_again(self):
        """The host set autostart 1 itself; later a sandboxed job clears it and cannot write the hold time."""
        closed = [self.menu("501", self.RELEASE, at=20_000)]
        newer = self.menu("502", self.RELEASE, at=40_000)
        for links in ({}, {"src": "https://discord.com/channels/1/2/501"}):
            for name, granted, tick_between in (("pick, release, no tick", 30, False), ("pick, release, tick", 30, True),
                                                ("release, pick, tick", 10, True)):
                with self.subTest(name, links=links):
                    self.reset()
                    with mock.patch.object(rs.time, "time", return_value=granted):
                        rs.grant(self.CID, "service-deploy", by="test")
                    if tick_between:
                        self.assertEqual(self.run_apply(closed, self.card(autostart="1", **links)), [])
                    self.assertEqual(self.run_apply(closed, self.card(**links)), [])
                    self.assertEqual(self.calls, [])
                    self.assertEqual(self.run_apply([*closed, newer], self.card()), [self.CID])  # a newer pick still counts

    def test_host_risk_change_after_a_sandboxed_clear_does_not_release_again(self):
        """The pick was used by a host release, a sandboxed job cleared autostart, then the host ran `fm field risk`."""
        closed = [self.menu("501", self.RELEASE, at=20_000)]
        with mock.patch.object(rs.time, "time", return_value=30):
            rs.grant(self.CID, "service-deploy", by="test")
        with mock.patch.object(rs.time, "time", return_value=50):
            rs.sync_card(self.card(), grant_ok=False)
        self.assertEqual(self.run_apply(closed, self.card()), [])
        self.assertEqual(self.calls, [])
        newer = self.menu("502", self.RELEASE, at=40_000)  # picked after that release, before the risk change
        self.assertEqual(self.run_apply([*closed, newer], self.card()), [self.CID])

    def test_failed_release_is_tried_again_after_a_profile_change(self):
        """The card changed from ingest-install to service-deploy and the owner picked Release; the first `fm` run fails."""
        closed = [self.menu("501", self.RELEASE, at=20_000)]
        for autostart in ("1", None):
            for broken, host_risk in itertools.product(("exit 1", "timeout", "no record", "risk"), self.RULE):
                if broken == "risk" and host_risk == "service-deploy":
                    continue  # the marker is right already: no `fm field risk` runs
                with self.subTest(autostart=autostart, broken=broken, host_risk=host_risk):
                    self.reset()
                    rs.set_host_risk(self.CID, host_risk)
                    with mock.patch.object(rs.time, "time", return_value=10):
                        rs.grant(self.CID, "ingest-install", by="test")
                    c = self.card(autostart=autostart)
                    self.assertEqual(self.run_apply(closed, c, broken=broken), [])
                    self.assertEqual(self.read_ledger(), {})
                    self.assertFalse(rs.card_profile_released(self.card(autostart="1"), "service-deploy"))
                    self.assertEqual(self.run_apply(closed, c), [self.CID])
                    self.assertTrue(rs.card_profile_released(c, "service-deploy"))
                    self.assertFalse(rs.is_released(self.CID, "ingest-install"))

    def test_risk_lowered_during_the_release_uses_up_the_pick(self):
        """The owner lowers the risk just before `autostart 1`; a job that writes the old risk back gets no release."""
        closed = [self.menu("501", self.RELEASE, at=20_000)]
        rs.set_host_risk(self.CID, "service-deploy")
        self.run_apply(closed, self.card(), broken="lowered")
        self.assertEqual(self.read_ledger(), {self.CID: ["501"]})
        self.assertEqual(self.run_apply(closed, self.card()), [])
        self.assertFalse(rs.is_released(self.CID, "service-deploy"))

    def test_owner_risk_change_before_the_release_step_is_kept(self):
        """The tick read service-deploy, then the owner lowered the card to code: the real fm refuses the risk step."""
        fm = os.path.join(HERE, "..", "kit", "bin", "fm")
        items = os.path.join(self.tmp, "items.json")
        with open(items, "w", encoding="utf-8") as f:
            json.dump({"items": [self.card(t="Install the scan", risk="code")]}, f)
        with open(self.asks, "w", encoding="utf-8") as f:
            json.dump({"sets": [], "closed": [self.menu("501", self.RELEASE, at=20_000)]}, f)
        self.releases_dir = os.path.join(self.tmp, ".local", "state", "fm-spawn", "releases")
        env = {k: v for k, v in os.environ.items() if k != "FM_ITEMS"}
        env.update(HOME=self.tmp, FM_DIR=self.tmp)
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(AG.SP, "FM", fm), mock.patch("builtins.print"):
            self.assertEqual(AG.apply_releases([self.card()], path=self.asks, ledger_path=self.ledger), [])
        with open(items, encoding="utf-8") as f:
            card = json.load(f)["items"][0]
        self.assertEqual((card["risk"], card.get("autostart")), ("code", None))
        self.assertFalse(rs.is_released(self.CID, "service-deploy"))

    def test_failed_release_is_tried_again_with_the_real_fm(self):
        fm = os.path.join(HERE, "..", "kit", "bin", "fm")
        broken = os.path.join(self.tmp, "fm-broken")  # the real fm, but `autostart 1` fails
        with open(broken, "w", encoding="utf-8") as f:
            f.write(f'#!/bin/sh\n[ "$3" = autostart ] && exit 1\nexec "{sys.executable}" "{fm}" "$@"\n')
        os.chmod(broken, 0o755)
        items = os.path.join(self.tmp, "items.json")
        with open(items, "w", encoding="utf-8") as f:
            json.dump({"items": [self.card(t="Install the scan", autostart="1")]}, f)
        with open(self.asks, "w", encoding="utf-8") as f:
            json.dump({"sets": [], "closed": [self.menu("501", self.RELEASE, at=20_000)]}, f)
        self.releases_dir = os.path.join(self.tmp, ".local", "state", "fm-spawn", "releases")  # fm: next to a test tracker
        rs.set_host_risk(self.CID, "ingest-install")
        with mock.patch.object(rs.time, "time", return_value=10):
            rs.grant(self.CID, "ingest-install", by="test")
        env = {k: v for k, v in os.environ.items() if k != "FM_ITEMS"}
        env.update(HOME=self.tmp, FM_DIR=self.tmp)
        for path, want in ((broken, []), (fm, [self.CID])):
            with open(items, encoding="utf-8") as f:
                cards = json.load(f)["items"]
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(AG.SP, "FM", path), mock.patch("builtins.print"):
                self.assertEqual(AG.apply_releases(cards, path=self.asks, ledger_path=self.ledger), want)
            self.assertFalse(rs.is_released(self.CID, "ingest-install"))
            self.assertEqual(rs.held_at(self.CID), 10_999)
        self.assertTrue(rs.is_released(self.CID, "service-deploy"))

    def test_release_of_another_hold_never_grants_an_elevated_profile(self):
        for rule in ("task-lint", "unclear", "isolate-off", "ingest-release"):
            with self.subTest(rule):
                self.assertEqual(self.run_apply([self.menu("501", self.RELEASE, rule=rule)], self.card()), [])
        own = self.menu("501", self.RELEASE)
        own["questions"][0]["id"] = "go"  # a job's own menu: it needs the q/src link, as before
        own["answers"] = {"go": [self.RELEASE]}
        self.assertEqual(self.run_apply([own], self.card()), [])
        self.assertEqual(self.run_apply([own], self.card(q="https://discord.com/channels/1/2/501")), [self.CID])

    def test_later_decision_replaces_the_pick_for_good(self):
        old = self.menu("501", self.RELEASE)
        untouched = self.other_menu("502", None, at=900)
        later = {
            "parked": self.menu("502", self.PARK, at=2000),
            "older menu parked later": self.menu("502", self.PARK, at=900, answered=2000),
            "cancelled": self.menu("502", at=900, cancelled=True, cancelledAt=2000),
            "newer release menu, auto-answered": self.menu("502", self.RELEASE, at=2000, via="auto"),
            "asked back": self.menu("502", at=900, responded={"0": {"at": 2000, "via": "text"}}),
            "same time": self.menu("502", self.PARK),
            "newer release menu that expired": self.menu("502", at=2000, closedAt=9000, reason="expired"),
            # a ✅ set answeredAt before the pick on 501; the later button pick only moved closedAt (AskStore.answer)
            "reacted, then parked": self.menu("502", self.PARK, at=900, answered=950, closedAt=2000, reason="closed"),
            # any other menu, whatever the answer says: autogrind never reads it
            **{f"answered: {t}": self.other_menu("502", t) for t in (
                "Keep it parked", "Stop now", "Do nothing", "Release it after 16:00", "Other: forget it", "Use the other repo", "Yes")},
            # the shapes of src/ask/ask.ts that keep no later answer time or text: only ownerAt shows them
            "✅, then a typed stop": {**untouched, "answered": True, "answeredAt": 950, "answerVia": "reaction", "answer": "stop", "ownerAt": 2000},
            "partly answered, then closed": {**untouched, "answers": {}, "closedAt": 2500, "reason": "closed", "ownerAt": 2000},
            "reply to a cancelled menu": {**untouched, "cancelled": True, "cancelledAt": 950, "ownerAt": 2000},
            "deferred in a reply": {**untouched, "ownerAt": 2000},
            "auto-answered after an owner reply": {**self.other_menu("502", "Yes", at=900), "answerVia": "auto", "ownerAt": 2000},
        }
        for name, m in later.items():
            for closed in ([old, m], [m, old]):
                with self.subTest(name):
                    self.reset()
                    self.assertEqual(self.run_apply(closed, self.card()), [])
                    self.assertEqual(self.read_ledger(), {self.CID: ["501"]})
                    self.assertEqual(self.run_apply([old], self.card()), [])  # the bot dropped the later menu

    def test_reply_to_the_release_menu_after_the_pick_undoes_it(self):
        self.assertEqual(self.run_apply([self.menu("501", self.RELEASE, ownerAt=5000)], self.card()), [])
        self.reset()
        self.assertEqual(self.run_apply([self.menu("501", self.RELEASE, ownerAt=1010)], self.card()), [self.CID])

    def test_later_question_link_undoes_the_pick(self):
        """A job's menu without a card is linked as q after the pick; its answer clears q and names no card."""
        rel = [self.menu("501", self.RELEASE), {**self.other_menu("502", "Keep it parked"), "card": None}]
        self.assertEqual(self.run_apply(rel, self.card(qAt=900)), [self.CID])  # the link of the release menu itself
        self.reset()
        self.assertEqual(self.run_apply(rel, self.card(qAt=1500, q="https://discord.com/channels/1/2/502")), [])
        self.assertEqual(self.run_apply(rel, self.card(qAt=1500)), [])
        self.assertEqual(self.read_ledger(), {self.CID: ["501"]})

    def test_menu_linked_before_the_pick_and_answered_after_it_undoes_the_pick(self):
        rel, link = self.menu("501", self.RELEASE), "https://discord.com/channels/1/2/502"
        for name, m in {
            "answered": {**self.other_menu("502", "Keep it parked", at=900), "answeredAt": 2000},
            "cancelled": {**self.other_menu("502", None, at=900), "cancelled": True, "cancelledAt": 2000},
            "first part of a split menu": {**self.other_menu("503", None, at=900), "partIds": ["502", "503"], "ownerAt": 2000},
        }.items():
            for kw in ({"asked": ["502"]}, {"src": link}, {"asked": ["502"], "src": link}):
                with self.subTest(name, **kw):
                    self.reset()
                    self.assertEqual(self.run_apply([rel, {**m, "card": None}], self.card(qAt=950, **kw)), [])
                    self.assertEqual(self.read_ledger(), {self.CID: ["501"]})
        self.reset()  # still open and untouched: it only holds the card while it is linked
        waits = {**self.other_menu("502", None, at=900), "card": None}
        self.assertEqual(self.run_apply([rel], self.card(q=link, qAt=950), open_sets=[waits]), [])
        self.assertEqual(self.read_ledger(), {})
        self.assertEqual(self.run_apply([rel, {**waits, "card": "other-card"}], self.card(qAt=950, asked=["502", 7, None, ["x"], {"a": 1}])), [self.CID])

    def test_other_menus_do_not_replace_the_pick(self):
        old = self.menu("501", self.RELEASE)
        for name, m in {
            "open question": self.other_menu("502", None),
            "answered before the pick": self.other_menu("502", "Keep it parked", at=900),
            "answered by the bot": {**self.other_menu("502", "Keep it parked"), "answerVia": "auto"},
            "copy of the release": self.menu("502", self.RELEASE, at=2000, via="copy"),
            "other card": self.menu("502", self.PARK, at=2000, card="other-card"),
            "older menu that expired": self.menu("502", at=900, closedAt=9000, reason="expired"),
            "broken record": {**self.other_menu("502", None), "responded": ["x"], "ownerAt": "x"},
        }.items():
            with self.subTest(name):
                self.assertEqual(self.run_apply([old, m], self.card(), dry_run=True), [self.CID])

    def test_open_release_menu_only_pauses_the_pick(self):
        old, later = self.menu("501", self.RELEASE), self.menu("502", at=2000)
        c = self.card()
        self.assertEqual(self.run_apply([old], c, open_sets=[later]), [])
        self.assertEqual(self.read_ledger(), {})
        self.assertEqual(self.run_apply([old, self.menu("502", self.RELEASE, at=2000)], c), [self.CID])
        self.assertEqual(self.read_ledger(), {self.CID: ["501", "502"]})  # 501 is replaced, 502 is applied
        self.take_back(3000)
        self.assertEqual(self.run_apply([old], self.card()), [])

    def test_release_on_the_dashboard_menu(self):
        def dash(wall):
            m = self.other_menu("501", self.RELEASE, options=[self.RELEASE, self.PARK], qid="da-vertex-valuation-scan-ins-abc123")
            m["questions"][0]["question"] = f"New dashboard request for `x`: Install\nBlocked by `{wall}`: waits.\nChoose:"
            return m

        self.assertEqual(self.run_apply([dash("svc-release")], self.card(risk="ingest-install")), [])
        self.assertEqual(self.run_apply([dash("task-lint")], self.card()), [])
        self.assertEqual(self.run_apply([dash("svc-release")], self.card()), [self.CID])

    def test_release_on_the_plain_word_dashboard_menu(self):
        def dash(line):
            m = self.other_menu("501", self.RELEASE, options=[self.RELEASE, self.PARK], qid="da-vertex-valuation-scan-ins-abc123")
            m["questions"][0]["question"] = f"🔓 May this job go ahead?\n**Install**\n{line}\nCard: `x`"
            return m

        walls = fm_releasable.PLAIN_WALL
        self.assertEqual(self.run_apply([dash(walls["svc-release"])], self.card(risk="ingest-install")), [])
        self.assertEqual(self.run_apply([dash("It has to change something on the rig itself, so it needs your yes.")], self.card()), [])
        self.assertEqual(self.run_apply([dash(walls["svc-release"])], self.card()), [self.CID])

    def test_pick_time_is_the_button_pick_not_an_earlier_reaction(self):
        reacted_first = self.menu("501", self.RELEASE, answered=1010, closedAt=2000, reason="closed")
        self.take_back(1500)
        self.assertEqual(self.run_apply([reacted_first], self.card()), [self.CID])

    def test_open_q_other_risk_and_done_cards_stay_held(self):
        rel = [self.menu("501", self.RELEASE)]
        for kw in ({"q": "https://discord.com/channels/1/2/999"}, {"risk": "code"}, {"s": "done"}):
            with self.subTest(kw):
                self.assertEqual(self.run_apply(rel, self.card(**kw)), [])

    def test_unused_pick_of_a_done_card_does_not_release_it_when_reopened(self):
        rel = [self.menu("501", self.RELEASE)]
        self.assertEqual(self.run_apply(rel, self.card(s="done")), [])
        self.assertEqual(self.run_apply(rel, self.card()), [])
        self.assertEqual(self.run_apply([*rel, self.menu("502", self.RELEASE, at=2000)], self.card()), [self.CID])

    def test_linked_pick_of_a_done_card_does_not_release_it_when_reopened(self):
        rel, link = [self.menu("501", self.RELEASE)], "https://discord.com/channels/1/2/501"
        for k in ("q", "src"):
            with self.subTest(k):
                self.reset()
                self.assertEqual(self.run_apply(rel, self.card(s="done", **{k: link})), [])
                self.assertEqual(self.read_ledger(), {self.CID: ["501"]})
                self.assertEqual(self.run_apply(rel, self.card(**{k: link})), [])

    def test_unwritable_ledger_does_not_stop_the_tick(self):
        with open(os.path.join(self.tmp, "state"), "w", encoding="utf-8"):
            pass  # a file where the state folder should be
        self.assertEqual(self.run_apply([self.menu("501", self.RELEASE), self.menu("502", self.PARK, at=2000)], self.card()), [])
        c = self.card()  # a due pick that cannot be recorded is not applied
        self.assertEqual(self.run_apply([self.menu("501", self.RELEASE)], c), [])
        self.assertEqual((self.calls, c.get("autostart")), ([], None))

    def test_svc_release_hold_ends_after_the_pick(self):
        """The seen case end to end: svc-release holds the card, the pick with no link releases it, the hold is gone."""
        eve = datetime.datetime(2026, 12, 23, 18, 0)
        tf = os.path.join(self.tmp, "task.md")
        with open(tf, "w", encoding="utf-8") as f:
            f.write("Flow: full\n## Acceptance check\nPassed\n")
        c = self.card(t="Install the valuation scan timer")

        def reason():
            return AG.skip_reason(c, {"cfg": {}, "byId": {self.CID: c}, "receipts": {}, "now": int(eve.timestamp() * 1000),
                                      "nowDt": eve, "taskText": "Deploy service to host\n"})

        with mock.patch.object(AG, "task_path", return_value=tf):
            self.assertIn("release", reason() or "")
            self.run_apply([self.menu("501", self.RELEASE)], c)
            self.assertIsNone(reason())


if __name__ == "__main__":
    unittest.main()
