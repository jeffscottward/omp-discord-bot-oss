#!/usr/bin/env python3
"""Tests for auto-starting isolate-off blocked receipts via host-only verified owner approval
(card blocked-receipt-isolate-elevation)."""
from __future__ import annotations

import datetime
import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fm_gates  # noqa: E402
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
        os.makedirs(self.releases_dir, exist_ok=True)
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
        with mock.patch("subprocess.run") as mock_run:
            mock_run.return_value = mock.MagicMock(returncode=0, stdout="ok", stderr="")
            done = AG.apply_releases([c], dry_run=False, path=self.asks_file, ledger_path=self.ledger_file)
            self.assertEqual(done, ["card-svc-rel"])
            self.assertEqual(c.get("autostart"), "1")
            # Verify ledger updated
            with open(self.ledger_file, "r", encoding="utf-8") as f:
                ledger = json.load(f)
            self.assertEqual(ledger.get("card-svc-rel"), ["3001"])


if __name__ == "__main__":
    unittest.main()
