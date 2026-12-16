#!/usr/bin/env python3
"""Unit tests for kit/bin/fm_status_msg.py (card bot-status-msg-bullet-links)."""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import fm_status_msg as sm


class StatusMsgTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp(prefix="test-status-msg-")
        self.orig_env = {
            k: os.environ.get(k)
            for k in ("FM_DASHBOARD_URL", "FM_BOT_CONFIG", "FM_SPAWN_AGENTS", "FM_COORD_AGENTS")
        }
        for k in self.orig_env:
            os.environ.pop(k, None)

    def tearDown(self):
        for k, v in self.orig_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        import shutil

        shutil.rmtree(self.td, ignore_errors=True)

    def test_single_card_full_bullet_list(self):
        msg = sm.format_status_message(
            "🔁 **Auto-resumed stalled job**",
            card_id="boat-usage-data-parity",
            channel_id="1450000001245708288",
            prs=[("https://github.com/org/repo/pull/412", ("green", "3 checks passed"))],
            reason="pane idle 31m, pane done",
            base_url="https://omarchy-rig.example.ts.net/reports/firstmate/",
        )
        self.assertEqual(
            msg,
            "\n".join([
                "🔁 **Auto-resumed stalled job**",
                "- 💬 **Job:** <#1450000001245708288>",
                "- **Card:** ⚓ [Card ↗](<https://omarchy-rig.example.ts.net/reports/firstmate/?item=boat-usage-data-parity>)",
                "- 🔀 **PR:** [PR #412 ↗](<https://github.com/org/repo/pull/412>) (CI green)",
                "- 📝 **Reason:** pane idle 31m, pane done",
            ]),
        )
        self.assertNotIn("⚓ item:", msg)
        self.assertNotIn("card boat-usage-data-parity", msg)

    def test_no_pr_omits_pr_bullet_and_handles_pane_fallback(self):
        msg = sm.format_status_message(
            "⚠️ **Stalled job — needs check**",
            card_id="my-card",
            pane_id="wK:p9",
            reason="pane idle 31m, pane done; no PR",
            base_url="https://dash.test/reports/firstmate",
        )
        self.assertIn("- 💬 **Job:** pane `wK:p9`", msg)
        self.assertIn("- **Card:** ⚓ [Card ↗](<https://dash.test/reports/firstmate/?item=my-card>)", msg)
        self.assertNotIn("🔀 **PR:**", msg)
        self.assertIn("- 📝 **Reason:** pane idle 31m, pane done; no PR", msg)

    def test_invalid_channel_id_never_emits_unknown_mention(self):
        msg = sm.format_status_message(
            "🔁 **Auto-resumed stalled job**",
            card_id="my-card",
            channel_id="not-a-snowflake",
            pane_id="wB:p2",
            base_url="https://dash.test/reports/firstmate/",
        )
        self.assertNotIn("<#not-a-snowflake>", msg)
        self.assertIn("- 💬 **Job:** pane `wB:p2`", msg)

    def test_multi_card_uses_distinct_labels_and_gitlab_mr(self):
        msg = sm.format_status_message(
            "🛡️ **PR guard — unowned PR**",
            card_ids=["card-a", "card-b"],
            prs=[("https://gitlab.example/org/repo/-/merge_requests/19", "conflict")],
            reason="requeued as planned p0",
            base_url="https://dash.test/reports/firstmate/",
        )
        self.assertIn(
            "- **Cards:** ⚓ [card-a ↗](<https://dash.test/reports/firstmate/?item=card-a>) · "
            "⚓ [card-b ↗](<https://dash.test/reports/firstmate/?item=card-b>)",
            msg,
        )
        self.assertIn("- 🔀 **PR:** [MR !19 ↗](<https://gitlab.example/org/repo/-/merge_requests/19>) (conflict)", msg)

    def test_missing_dashboard_url_degrades_cleanly(self):
        os.environ["FM_DASHBOARD_URL"] = ""
        msg = sm.format_status_message(
            "🔁 **Auto-resumed stalled job**",
            card_id="abc",
            reason="pane idle 30m",
        )
        self.assertIn("- **Card:** ⚓ `abc`", msg)
        self.assertNotIn("](<>)", msg)

    def test_job_channel_id_priority_machine_filter_and_archived_fallback(self):
        agents = os.path.join(self.td, "agents.json")
        with open(agents, "w", encoding="utf-8") as f:
            json.dump([
                {"machine": "mac", "paneId": "wB:p1", "channelId": "111111111111111111", "archived": False},
                {"machine": "rig", "paneId": "wB:p1", "channelId": "222222222222222222", "archived": True},
                {"machine": "rig", "paneId": "wB:p2", "tabId": "wB:t2", "channelId": "333333333333333333", "archived": False},
                {"machine": "rig", "paneId": "wB:p3", "channelId": "bad-id", "archived": False},
            ], f)
        # Ignores mac entry, falls back to archived rig entry for wB:p1
        self.assertEqual(sm.job_channel_id(["wB:p1"], agents_path=agents), "222222222222222222")
        # Non-archived wB:p2 wins over archived wB:p1 even when wB:p1 is listed first
        self.assertEqual(sm.job_channel_id(["wB:p1", "wB:p2"], agents_path=agents), "333333333333333333")
        # Matches by tabId too
        self.assertEqual(sm.job_channel_id(["wB:t2"], agents_path=agents), "333333333333333333")
        # Rejects non-snowflake channelId
        self.assertIsNone(sm.job_channel_id(["wB:p3"], agents_path=agents))

    def test_extract_spawned_target(self):
        stdout = 'some log line\n{"pane": "wK:p9", "tab": "wK:t9", "channel": "1450000001245708288"}\n'
        self.assertEqual(sm.extract_spawned_target(stdout), ("wK:p9", "wK:t9", "1450000001245708288"))
        self.assertEqual(sm.extract_spawned_target('{"pane": "wB:pFIX"}'), ("wB:pFIX", None, None))
        self.assertEqual(sm.extract_spawned_target("not json"), (None, None, None))

    def test_extract_pr_urls(self):
        text = "https://github.com/a/b/pull/10 and https://gitlab.local/a/b/-/merge_requests/4 and https://github.com/a/b/pull/10"
        self.assertEqual(
            sm.extract_pr_urls(text),
            ["https://github.com/a/b/pull/10", "https://gitlab.local/a/b/-/merge_requests/4"],
        )

    def test_dashboard_base_url_reads_config_file(self):
        os.environ["FM_DASHBOARD_URL"] = "https://env.example/reports/firstmate/"
        cfg = os.path.join(self.td, "config.json")
        with open(cfg, "w", encoding="utf-8") as f:
            json.dump({"dashboardUrl": "https://rig.ts.net/reports/firstmate"}, f)
        self.assertEqual(sm.dashboard_base_url(cfg), "https://rig.ts.net/reports/firstmate/")

    def test_pr_links_accepts_bare_string(self):
        self.assertEqual(
            sm.pr_links("https://github.com/org/repo/pull/7"),
            ["[PR #7 ↗](<https://github.com/org/repo/pull/7>)"],
        )

if __name__ == "__main__":
    unittest.main()
