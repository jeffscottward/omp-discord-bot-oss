#!/usr/bin/env python3
"""Unit and E2E tests for blockedBy retargeting to active orphan-pr-* cards.

Card: autoclear-retarget-blockedby-to-orphan-pr
Covers:
  - kit/bin/fm_retarget.py (pure matching, cycle/self safety, note rewriting, lazy receipt reads)
  - kit/bin/fm-orphanheal (retargeting on new orphan-pr-* creation, existing orphan-pr-*, dry-run,
    hold/skip-area guards, non-done blocker preservation, legacy non-card refs, incident !257 replay)
  - kit/bin/fm-autoclear (standalone retargeting, R11 same-run post-pass, idle.json exclusion,
    premature R15 recovery, unblock once orphan-pr-* lands)
"""
import importlib.machinery
import importlib.util
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

BIN = os.path.dirname(os.path.realpath(__file__))
ROOT = os.path.dirname(os.path.dirname(BIN))
FM = os.path.join(BIN, "fm")
ORPHANHEAL = os.path.join(BIN, "fm-orphanheal")
AUTOCLEAR = os.path.join(BIN, "fm-autoclear")

if BIN not in sys.path:
    sys.path.insert(0, BIN)

import fm_links  # noqa: E402
import fm_retarget  # noqa: E402


class TestRetargetPure(unittest.TestCase):
    def test_parse_blocked_by_variants(self):
        items = [
            {"id": "card-a", "t": "Route ci-config to rig", "s": "done"},
            {"id": "card-b", "t": "Other card", "s": "running"},
        ]
        res, by = fm_links.resolver(items)
        self.assertEqual(fm_retarget.parse_blocked_by(None, res, by), [])
        self.assertEqual(fm_retarget.parse_blocked_by("", res, by), [])
        self.assertEqual(fm_retarget.parse_blocked_by("card-a", res, by), ["card-a"])
        self.assertEqual(fm_retarget.parse_blocked_by("card-a, card-b", res, by), ["card-a", "card-b"])
        self.assertEqual(fm_retarget.parse_blocked_by(["card-a", " ", "card-b"], res, by), ["card-a", "card-b"])
        self.assertEqual(fm_retarget.parse_blocked_by("Route ci-config to rig", res, by), ["Route ci-config to rig"])
        self.assertEqual(fm_retarget.parse_blocked_by("card-a card-b", res, by), ["card-a", "card-b"])

    def test_url_matching_github_and_gitlab_aliases(self):
        gh_url = "https://github.com/owner/omp-discord-bot/pull/42"
        gl_url_a = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/257"
        gl_url_b = "https://omarchy-rig:8446/owner/omp-discord-bot/-/merge_requests/257"
        items = [
            {"id": "b-gh", "s": "done", "l": gh_url},
            {"id": "orphan-pr-omp-discord-bot-42", "s": "planned", "l": gh_url},
            {"id": "b-gl", "s": "done", "l": gl_url_a},
            {"id": "orphan-pr-omp-discord-bot-257", "s": "running", "l": gl_url_b},
            {"id": "b-done-orphan", "s": "done", "l": "https://github.com/owner/omp-discord-bot/pull/99"},
            {"id": "orphan-pr-omp-discord-bot-99", "s": "done", "l": "https://github.com/owner/omp-discord-bot/pull/99"},
            {"id": "b-partial", "s": "partial", "l": "https://github.com/owner/omp-discord-bot/pull/55"},
            {"id": "orphan-pr-omp-discord-bot-55", "s": "planned", "l": "https://github.com/owner/omp-discord-bot/pull/55"},
        ]
        omap = fm_retarget.active_orphan_map(items)
        self.assertEqual(omap, {
            "b-gh": ["orphan-pr-omp-discord-bot-42"],
            "b-gl": ["orphan-pr-omp-discord-bot-257"],
        })

    def test_no_cross_host_basename_collision(self):
        """An active orphan-pr-* whose l points to GitHub must not match a done card whose l is a different GitLab MR."""
        items = [
            {"id": "b-gl", "s": "done", "l": "https://omarchy-rig.example-tailnet.ts.net:8446/owner/app/-/merge_requests/10"},
            {"id": "orphan-pr-app-10", "s": "planned", "l": "https://github.com/alice/app/pull/10"},
        ]
        self.assertEqual(fm_retarget.active_orphan_map(items), {})

        # When the orphan card has no URL in `l`, canonical card_id match applies.
        items_no_l = [
            {"id": "b-gl", "s": "done", "l": "https://omarchy-rig.example-tailnet.ts.net:8446/owner/app/-/merge_requests/10"},
            {"id": "orphan-pr-app-10", "s": "planned"},
        ]
        self.assertEqual(fm_retarget.active_orphan_map(items_no_l), {"b-gl": ["orphan-pr-app-10"]})

    def test_title_and_receipt_matching_and_lazy_receipt_reads(self):
        pr_url = "https://github.com/owner/omp-discord-bot/pull/300"
        items = [
            {"id": "b-title", "s": "done"},
            {"id": "orphan-pr-omp-discord-bot-301", "s": "planned",
             "t": "Finish PR #301 (omp-discord-bot): left open after card b-title ended"},
            {"id": "b-rec", "s": "done"},
            {"id": "orphan-pr-omp-discord-bot-300", "s": "planned", "l": pr_url},
            {"id": "non-orphan-fu", "s": "planned"},
            {"id": "b-unreferenced", "s": "done"},
            {"id": "dep", "s": "partial", "blockedBy": "b-rec"},
        ]
        read_calls = []

        def fake_rec(cid):
            read_calls.append(cid)
            if cid == "b-rec":
                return {
                    "card": "b-rec",
                    "result": "done",
                    "followup": ["non-orphan-fu", "orphan-pr-omp-discord-bot-300"],
                    "summary": f"Opened follow-up PR {pr_url} still open.",
                }
            return None

        omap = fm_retarget.active_orphan_map(items, receipt_fn=fake_rec)
        self.assertEqual(omap["b-title"], ["orphan-pr-omp-discord-bot-301"])
        self.assertEqual(omap["b-rec"], ["orphan-pr-omp-discord-bot-300"])
        self.assertNotIn("non-orphan-fu", omap["b-rec"])
        # Only referenced done blockers trigger receipt reads (never unreferenced historical done cards).
        self.assertEqual(read_calls, ["b-rec"])

    def test_multiple_orphans_dedupe_and_title_resolution(self):
        u1 = "https://github.com/owner/omp-discord-bot/pull/10"
        u2 = "https://github.com/owner/omp-discord-bot/pull/11"
        items = [
            {"id": "b-multi", "t": "Ship two PRs", "s": "done", "l": u1},
            {"id": "orphan-pr-omp-discord-bot-10", "s": "planned", "l": u1},
            {"id": "orphan-pr-omp-discord-bot-11", "s": "planned", "l": u2,
             "t": "Finish PR #11 (omp-discord-bot): left open after card b-multi ended"},
            {"id": "other", "s": "running"},
            {"id": "dep", "s": "planned", "blockedBy": ["Ship two PRs", "other", "orphan-pr-omp-discord-bot-10"]},
        ]
        omap = fm_retarget.active_orphan_map(items)
        self.assertEqual(omap["b-multi"], ["orphan-pr-omp-discord-bot-10", "orphan-pr-omp-discord-bot-11"])
        new_bb, reps, nf = fm_retarget.retarget_list(items, "dep", items[-1]["blockedBy"], omap)
        self.assertEqual(new_bb, ["orphan-pr-omp-discord-bot-10", "orphan-pr-omp-discord-bot-11", "other"])
        self.assertEqual(reps, [("b-multi", "orphan-pr-omp-discord-bot-10"), ("b-multi", "orphan-pr-omp-discord-bot-11")])
        self.assertFalse(nf)

        # Idempotent once retargeted
        new_bb2, reps2, nf2 = fm_retarget.retarget_list(items, "dep", new_bb, omap)
        self.assertEqual(new_bb2, new_bb)
        self.assertEqual(reps2, [])
        self.assertFalse(nf2)

    def test_self_and_cycle_prevention_and_legacy_missing_ref(self):
        u = "https://github.com/owner/omp-discord-bot/pull/70"
        items = [
            {"id": "b1", "s": "done", "l": u},
            {"id": "orphan-pr-omp-discord-bot-70", "s": "planned", "l": u, "blockedBy": "dep-cyc"},
            {"id": "dep-cyc", "s": "partial", "blockedBy": "b1"},
            {"id": "dep-legacy", "s": "partial", "blockedBy": ["b1", "legacy-ghost"]},
        ]
        omap = fm_retarget.active_orphan_map(items)
        # Direct cycle: orphan -> dep-cyc -> orphan refused (fail closed)
        new_bb, reps, _ = fm_retarget.retarget_list(items, "dep-cyc", ["b1"], omap)
        self.assertEqual(new_bb, ["b1"])
        self.assertEqual(reps, [])
        # Self-link: orphan itself referencing b1 is never retargeted to itself
        new_bb_self, reps_self, _ = fm_retarget.retarget_list(items, "orphan-pr-omp-discord-bot-70", ["b1"], omap)
        self.assertEqual(new_bb_self, ["b1"])
        self.assertEqual(reps_self, [])
        # Legacy unknown ref retained -> need_force=True (no cycle)
        new_bb_leg, reps_leg, nf = fm_retarget.retarget_list(items, "dep-legacy", ["b1", "legacy-ghost"], omap)
        self.assertEqual(new_bb_leg, ["orphan-pr-omp-discord-bot-70", "legacy-ghost"])
        self.assertEqual(reps_leg, [("b1", "orphan-pr-omp-discord-bot-70")])
        self.assertTrue(nf)

    def test_retarget_note_formats(self):
        self.assertEqual(
            fm_retarget.retarget_note("🧾 Receipt blocked: waits. [blocked by b1]", ["orphan-pr-x-1"]),
            "🧾 Receipt blocked: waits. [blocked by orphan-pr-x-1]",
        )
        self.assertEqual(
            fm_retarget.retarget_note("🧾 Receipt blocked: waits. [blocked by b1, c2]", ["orphan-pr-x-1", "c2"]),
            "🧾 Receipt blocked: waits. [blocked by orphan-pr-x-1, c2]",
        )
        self.assertEqual(
            fm_retarget.retarget_note("🧾 Receipt blocked: waits. [blocker done; needs check]", ["orphan-pr-x-1"]),
            "🧾 Receipt blocked: waits. [blocked by orphan-pr-x-1]",
        )
        self.assertEqual(
            fm_retarget.retarget_note("Plain note with no marker", ["orphan-pr-x-1"]),
            "Plain note with no marker",
        )
        long_note = fm_retarget.retarget_note("x" * 700 + " [blocked by b1]", ["orphan-pr-x-1"])
        self.assertLessEqual(len(long_note), 600)
        self.assertTrue(long_note.endswith(" [blocked by orphan-pr-x-1]"))


class TestRetargetE2E(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.fmdir = self.td.name
        self.home_dir = os.path.join(self.fmdir, "home")
        self.items_path = os.path.join(self.fmdir, "items.json")
        self.running_path = os.path.join(self.fmdir, "running.json")
        self.state_path = os.path.join(self.fmdir, "orphan-state.json")
        self.log_path = os.path.join(self.fmdir, "orphan.log")
        os.makedirs(self.home_dir, exist_ok=True)
        os.makedirs(os.path.join(self.fmdir, "receipts"), exist_ok=True)
        os.makedirs(os.path.join(self.fmdir, "tasks"), exist_ok=True)
        with open(self.running_path, "w") as f:
            json.dump({"generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "jobsOk": True, "jobs": []}, f)
    def tearDown(self):
        self.td.cleanup()

    def write_items(self, items):
        with open(self.items_path, "w") as f:
            json.dump({"updated": "2026-12-05 00:00 EST", "items": items}, f)

    def read_items(self):
        with open(self.items_path) as f:
            return {i["id"]: i for i in json.load(f)["items"]}

    def base_env(self, extra=None):
        env = {
            **os.environ,
            "HOME": self.home_dir,
            "OMP_KIT_ENV": "/dev/null",
            "FM_DIR": self.fmdir,
            "FM_ITEMS": self.items_path,
            "FM_BIN": FM,
            "FM_BOT_STATE_DIR": os.path.join(self.fmdir, "bot-state"),
            "FM_SPAWN_STATE": os.path.join(self.fmdir, "spawn-state"),
            "FM_PRWATCH_RUNNING": self.running_path,
            "FM_ORPHAN_STATE": self.state_path,
            "FM_ORPHAN_LOG": self.log_path,
            "FM_ORPHAN_POST_URL": "off",
            "FM_PRGUARD_STATE": os.path.join(self.fmdir, "no-prguard.json"),
            "FM_AUTOCLEAR_POST_URL": "off",
            "FM_SKIP_AREAS": "",
        }
        if extra:
            env.update(extra)
        return env

    def test_incident_257_full_replay_orphanheal_and_autoclear(self):
        """Replay 2026-12-05 incident: autogrind-route-ci-config-to-rig done with open MR !257."""
        mr257 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/257"
        self.write_items([
            {
                "id": "autogrind-route-ci-config-to-rig",
                "t": "Route ci-config to rig",
                "area": "meta-dev",
                "stack": "meta-dev",
                "s": "done",
                "l": mr257,
                "n": "Receipt done",
            },
            {
                "id": "safo-review-sha-ci-config-example-org-title-factory",
                "t": "Wire review-freshness job into example-org-title-factory.yml",
                "area": "meta-dev",
                "stack": "meta-dev",
                "s": "partial",
                "blockedBy": "autogrind-route-ci-config-to-rig",
                "n": "🧾 Receipt blocked (12-05 00:00): waits on rig routing. [blocked by autogrind-route-ci-config-to-rig]",
            },
        ])
        gh_fx = os.path.join(self.fmdir, "gh-fixture.json")
        with open(gh_fx, "w") as f:
            json.dump({"gitlab:owner/omp-discord-bot#257": "OPEN"}, f)
        env = self.base_env({"FM_ORPHAN_GH": gh_fx})

        # 1. Dry-run writes nothing
        rdry = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep", "--dry-run"], env=env, capture_output=True, text=True)
        self.assertEqual(rdry.returncode, 0, rdry.stderr)
        self.assertIn("would retarget blockedBy", rdry.stdout)
        items_after_dry = self.read_items()
        self.assertNotIn("orphan-pr-omp-discord-bot-257", items_after_dry)
        self.assertEqual(items_after_dry["safo-review-sha-ci-config-example-org-title-factory"]["blockedBy"],
                         "autogrind-route-ci-config-to-rig")

        # 2. Real fm-orphanheal creates orphan-pr-omp-discord-bot-257 AND retargets dependent in one pass
        r = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep"], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("1 new card(s), 1 blockedBy retargeted", r.stdout)
        items = self.read_items()
        self.assertIn("orphan-pr-omp-discord-bot-257", items)
        self.assertEqual(items["orphan-pr-omp-discord-bot-257"]["s"], "planned")
        dep = items["safo-review-sha-ci-config-example-org-title-factory"]
        self.assertEqual(dep["blockedBy"], "orphan-pr-omp-discord-bot-257")
        self.assertTrue(dep["n"].endswith("[blocked by orphan-pr-omp-discord-bot-257]"), dep["n"])

        # 3. Second fm-orphanheal run is idempotent
        r2 = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep"], env=env, capture_output=True, text=True)
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertIn("0 new card(s)", r2.stdout)
        self.assertNotIn("retargeted", r2.stdout)

        # 4. fm-autoclear keeps dependent blocked while orphan-pr-omp-discord-bot-257 is planned (no premature R15)
        rac1 = subprocess.run([sys.executable, AUTOCLEAR], env=env, capture_output=True, text=True)
        self.assertEqual(rac1.returncode, 0, rac1.stderr)
        dep = self.read_items()["safo-review-sha-ci-config-example-org-title-factory"]
        self.assertEqual(dep["blockedBy"], "orphan-pr-omp-discord-bot-257")
        self.assertIn("[blocked by orphan-pr-omp-discord-bot-257]", dep["n"])
        self.assertNotIn("[blocker done; needs check]", dep["n"])

        # 5. Once MR !257 merges and orphan-pr-omp-discord-bot-257 is marked done, fm-autoclear R15 unblocks it
        with open(self.items_path) as f:
            raw = json.load(f)
        for it in raw["items"]:
            if it["id"] == "orphan-pr-omp-discord-bot-257":
                it["s"] = "done"
        with open(self.items_path, "w") as f:
            json.dump(raw, f)
        rac2 = subprocess.run([sys.executable, AUTOCLEAR], env=env, capture_output=True, text=True)
        self.assertEqual(rac2.returncode, 0, rac2.stderr)
        dep = self.read_items()["safo-review-sha-ci-config-example-org-title-factory"]
        self.assertIn("[blocker done; needs check]", dep["n"])

    def test_autoclear_same_run_r11_done_postpass_and_holds(self):
        """When blocker goes done via R11 in fm-autoclear while orphan-pr-* exists, dependents retarget in same run."""
        pr_url = "https://github.com/owner/omp-discord-bot/pull/999"
        now_ms = int(time.time() * 1000)
        old_ms = now_ms - 5 * 3600 * 1000  # 5 h old so idle_scan would flag it if not blocked
        self.write_items([
            # Dependent appears BEFORE blocker in items.json to verify the post-pass catches order-independent transitions.
            {
                "id": "dep-before",
                "t": "Dependent partial card",
                "area": "meta-dev",
                "s": "partial",
                "blockedBy": "blocker-card",
                "changed": "2026-12-04 00:00",
                "cts": old_ms,
                "n": "🧾 Receipt blocked: waits. [blocked by blocker-card]",
            },
            {
                "id": "dep-held",
                "t": "Held card",
                "area": "meta-dev",
                "s": "partial",
                "blockedBy": "blocker-card",
                "n": "🧾 Receipt blocked: waits. [blocked by blocker-card]",
            },
            {
                "id": "blocker-card",
                "t": "Blocker card",
                "area": "meta-dev",
                "s": "running",
                "l": pr_url,
                "cts": now_ms - 10_000,
                "n": "working",
            },
            {
                "id": "orphan-pr-omp-discord-bot-999",
                "t": "Finish PR #999 (omp-discord-bot): left open after card blocker-card ended",
                "area": "meta-dev",
                "s": "planned",
                "l": pr_url,
                "n": "orphan finish card",
            },
            {
                "id": "other-open",
                "t": "Other running card",
                "area": "meta-dev",
                "s": "running",
                "n": "working",
            },
            {
                "id": "dep-planned",
                "t": "Dependent planned card",
                "area": "meta-dev",
                "s": "planned",
                "blockedBy": ["blocker-card", "other-open"],
                "n": "planned",
            },
        ])
        with open(os.path.join(self.fmdir, "hold.json"), "w") as f:
            json.dump({"cards": {"dep-held": "owner holds this"}}, f)
        with open(os.path.join(self.fmdir, "receipts", "blocker-card.json"), "w") as f:
            json.dump({
                "card": "blocker-card",
                "result": "done",
                "summary": "Pushed branch; MR pending",
                "evidence": [pr_url],
                "verified": "tests",
                "decisionsNone": True,
                "tsMs": now_ms,
            }, f)

        r = subprocess.run([sys.executable, AUTOCLEAR], env=self.base_env(), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        items = self.read_items()
        self.assertEqual(items["blocker-card"]["s"], "done")
        self.assertEqual(items["dep-before"]["blockedBy"], "orphan-pr-omp-discord-bot-999")
        self.assertIn("[blocked by orphan-pr-omp-discord-bot-999]", items["dep-before"]["n"])
        self.assertEqual(items["dep-planned"]["blockedBy"], ["orphan-pr-omp-discord-bot-999", "other-open"])
        self.assertEqual(items["dep-planned"]["s"], "planned")
        # Owner-held card untouched
        self.assertEqual(items["dep-held"]["blockedBy"], "blocker-card")
        # dep-before must NOT be flagged idle in idle.json and must appear in skipped for orphan-pr-omp-discord-bot-999
        with open(os.path.join(self.fmdir, "idle.json")) as f:
            idle_doc = json.load(f)
        self.assertNotIn("dep-before", {x["id"] for x in idle_doc.get("items", [])})
        skipped_by_id = {x["id"]: x.get("reason", "") for x in idle_doc.get("skipped", [])}
        self.assertIn("dep-before", skipped_by_id)
        self.assertIn("blocked by orphan-pr-omp-discord-bot-999", skipped_by_id["dep-before"])

    def test_orphanheal_existing_orphan_recovers_premature_r15_and_skips_guards(self):
        """Even when orphan-pr-* already existed (e.g. from fm_prguard), fm-orphanheal retargets & respects guards."""
        pr_url = "https://github.com/owner/omp-discord-bot/pull/888"
        pr_partial = "https://github.com/owner/omp-discord-bot/pull/889"
        self.write_items([
            {"id": "b-done", "t": "Done blocker", "area": "meta-dev", "s": "done", "l": pr_url},
            {"id": "orphan-pr-omp-discord-bot-888", "t": "Finish PR #888", "area": "meta-dev", "s": "planned", "l": pr_url},
            {"id": "b-partial", "t": "Partial blocker", "area": "meta-dev", "s": "partial", "l": pr_partial},
            {"id": "orphan-pr-omp-discord-bot-889", "t": "Finish PR #889", "area": "meta-dev", "s": "planned", "l": pr_partial},
            {
                "id": "dep-recover",
                "t": "Prematurely marked blocker-done",
                "area": "meta-dev",
                "s": "partial",
                "blockedBy": "b-done",
                "n": "🧾 Receipt blocked: waits. [blocker done; needs check]",
            },
            {
                "id": "dep-legacy",
                "t": "Has legacy non-card ref",
                "area": "meta-dev",
                "s": "planned",
                "blockedBy": ["b-done", "deleted-legacy-id"],
                "n": "planned",
            },
            {
                "id": "dep-skip-area",
                "t": "Skipped area",
                "area": "trading",
                "s": "planned",
                "blockedBy": "b-done",
                "n": "planned",
            },
            {
                "id": "dep-on-partial",
                "t": "Depends on partial blocker",
                "area": "meta-dev",
                "s": "planned",
                "blockedBy": "b-partial",
                "n": "planned",
            },
        ])
        env = self.base_env({"FM_SKIP_AREAS": "trading"})
        r = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep"], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        items = self.read_items()
        self.assertEqual(items["dep-recover"]["blockedBy"], "orphan-pr-omp-discord-bot-888")
        self.assertTrue(items["dep-recover"]["n"].endswith("[blocked by orphan-pr-omp-discord-bot-888]"))
        self.assertEqual(items["dep-legacy"]["blockedBy"], ["orphan-pr-omp-discord-bot-888", "deleted-legacy-id"])
        self.assertEqual(items["dep-skip-area"]["blockedBy"], "b-done")
        self.assertEqual(items["dep-on-partial"]["blockedBy"], "b-partial")

    def test_autogrind_pickup_waits_for_retargeted_orphan_pr(self):
        """fm-autogrind pickup_reason stays None while retargeted orphan-pr-* is open and resumes once it lands."""
        import importlib.machinery
        import importlib.util
        scripts_dir = os.path.join(ROOT, "scripts")
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        ag_path = os.path.join(scripts_dir, "fm-autogrind")

        mr257 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/257"
        self.write_items([
            {"id": "autogrind-route-ci-config-to-rig", "t": "Route ci-config to rig", "area": "meta-dev", "s": "done", "l": mr257},
            {"id": "orphan-pr-omp-discord-bot-257", "t": "Finish PR #257", "area": "meta-dev", "s": "planned", "l": mr257},
            {
                "id": "safo-review-sha-ci-config-example-org-title-factory",
                "t": "Wire review-freshness job",
                "area": "meta-dev",
                "s": "partial",
                "blockedBy": "autogrind-route-ci-config-to-rig",
                "n": "🧾 Receipt blocked: waits. [blocked by autogrind-route-ci-config-to-rig]",
            },
        ])
        r = subprocess.run([sys.executable, AUTOCLEAR], env=self.base_env(), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        items = self.read_items()
        dep = items["safo-review-sha-ci-config-example-org-title-factory"]
        self.assertEqual(dep["blockedBy"], "orphan-pr-omp-discord-bot-257")
        # Immutable blocked receipt still cites the original done blocker; pickup_reason must wait for orphan-pr-*.
        receipts = {
            dep["id"]: {
                "card": dep["id"],
                "result": "blocked",
                "summary": "Waiting on rig routing",
                "blockedBy": ["autogrind-route-ci-config-to-rig"],
                "tsMs": int(time.time() * 1000) - 60_000,
            }
        }
        from unittest import mock
        with mock.patch.dict(os.environ, {"HOME": self.home_dir, "FM_BOT_STATE_DIR": os.path.join(self.fmdir, "bot-state")}):
            loader = importlib.machinery.SourceFileLoader("fm_autogrind_retarget_test", ag_path)
            spec = importlib.util.spec_from_loader("fm_autogrind_retarget_test", loader)
            ag = importlib.util.module_from_spec(spec)
            loader.exec_module(ag)
            self.assertIsNone(ag.pickup_reason(dep, receipts, by_id=items))
            # Once orphan-pr-* is done (MR merged), pickup_reason resumes the dependent card.
            items["orphan-pr-omp-discord-bot-257"]["s"] = "done"
            self.assertEqual(ag.pickup_reason(dep, receipts, by_id=items), "blockers done")

    def test_orphanheal_partial_dependent_with_own_open_pr_no_spurious_orphan(self):
        """Partial dependent D with its own open PR #52 must not spawn orphan-pr-*-52 when blocker B has open MR !257."""
        mr257 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/257"
        pr52 = "https://github.com/owner/example-org-title-factory/pull/52"
        gh_fx = os.path.join(self.fmdir, "gh-pr52.json")
        with open(gh_fx, "w") as f:
            json.dump({
                "gitlab:owner/omp-discord-bot#257": "OPEN",
                "owner/example-org-title-factory#52": "OPEN",
            }, f)
        env = self.base_env({"FM_ORPHAN_GH": gh_fx})

        # Subcase A: orphan-pr-omp-discord-bot-257 does not exist yet, and partial dependent D appears BEFORE done blocker B.
        self.write_items([
            {
                "id": "safo-review-sha-ci-config-example-org-title-factory",
                "t": "Wire review-freshness job",
                "area": "meta-dev",
                "stack": "meta-dev",
                "s": "partial",
                "l": pr52,
                "blockedBy": "autogrind-route-ci-config-to-rig",
                "n": "🧾 Receipt blocked: waits. [blocked by autogrind-route-ci-config-to-rig]",
            },
            {
                "id": "autogrind-route-ci-config-to-rig",
                "t": "Route ci-config to rig",
                "area": "meta-dev",
                "stack": "meta-dev",
                "s": "done",
                "l": mr257,
                "n": "Receipt done",
            },
        ])
        rdry = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep", "--dry-run"], env=env, capture_output=True, text=True)
        self.assertEqual(rdry.returncode, 0, rdry.stderr)
        self.assertIn("orphan-pr-omp-discord-bot-257", rdry.stdout)
        self.assertNotIn("orphan-pr-example-org-title-factory-52", rdry.stdout)

        r = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep"], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        items = self.read_items()
        self.assertIn("orphan-pr-omp-discord-bot-257", items)
        self.assertNotIn("orphan-pr-example-org-title-factory-52", items)
        self.assertEqual(items["safo-review-sha-ci-config-example-org-title-factory"]["blockedBy"],
                         "orphan-pr-omp-discord-bot-257")

        # Subcase B: orphan-pr-omp-discord-bot-257 already exists before fm-orphanheal runs, while D still points at B.
        self.write_items([
            {
                "id": "safo-review-sha-ci-config-example-org-title-factory",
                "t": "Wire review-freshness job",
                "area": "meta-dev",
                "stack": "meta-dev",
                "s": "partial",
                "l": pr52,
                "blockedBy": "autogrind-route-ci-config-to-rig",
                "n": "🧾 Receipt blocked: waits. [blocked by autogrind-route-ci-config-to-rig]",
            },
            {
                "id": "autogrind-route-ci-config-to-rig",
                "t": "Route ci-config to rig",
                "area": "meta-dev",
                "stack": "meta-dev",
                "s": "done",
                "l": mr257,
                "n": "Receipt done",
            },
            {
                "id": "orphan-pr-omp-discord-bot-257",
                "t": "Finish PR #257 (omp-discord-bot): left open after card autogrind-route-ci-config-to-rig ended",
                "area": "meta-dev",
                "stack": "meta-dev",
                "s": "planned",
                "l": mr257,
            },
        ])
        r2 = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep"], env=env, capture_output=True, text=True)
        self.assertEqual(r2.returncode, 0, r2.stderr)
        items2 = self.read_items()
        self.assertNotIn("orphan-pr-example-org-title-factory-52", items2)
        self.assertEqual(items2["safo-review-sha-ci-config-example-org-title-factory"]["blockedBy"],
                         "orphan-pr-omp-discord-bot-257")

    def test_orphanheal_multi_pr_done_blocker_keeps_all_orphans_and_blocks_partial_pr(self):
        """A done blocker with 2 open PRs retargets dependent to BOTH orphan-pr-* cards (both new, or 1 existing + 1 new)."""
        pr10 = "https://github.com/owner/omp-discord-bot/pull/10"
        pr11 = "https://github.com/owner/omp-discord-bot/pull/11"
        pr52 = "https://github.com/owner/example-org-title-factory/pull/52"
        gh_fx = os.path.join(self.fmdir, "gh-multi.json")
        with open(gh_fx, "w") as f:
            json.dump({
                "owner/omp-discord-bot#10": "OPEN",
                "owner/omp-discord-bot#11": "OPEN",
                "owner/example-org-title-factory#52": "OPEN",
            }, f)
        env = self.base_env({"FM_ORPHAN_GH": gh_fx})

        # Receipt for blocker-multi promises PR #11 while blocker-multi.l points to PR #10
        with open(os.path.join(self.fmdir, "receipts", "blocker-multi.json"), "w") as f:
            json.dump({
                "card": "blocker-multi",
                "result": "done",
                "summary": f"Follow-up PR {pr11} still open.",
                "evidence": [pr10, pr11],
                "ts": "2026-12-05T00:00:00-0500",
                "tsMs": int(time.time() * 1000) - 60_000,
            }, f)

        # Variant 1: both orphan-pr-*-10 and orphan-pr-*-11 are created in the same fm-orphanheal run
        self.write_items([
            {
                "id": "dep-partial",
                "t": "Partial dependent with own open PR",
                "area": "meta-dev",
                "s": "partial",
                "l": pr52,
                "blockedBy": "blocker-multi",
                "n": "🧾 Receipt blocked: waits. [blocked by blocker-multi]",
            },
            {
                "id": "blocker-multi",
                "t": "Multi-PR done blocker",
                "area": "meta-dev",
                "s": "done",
                "l": pr10,
                "n": "Receipt done",
            },
        ])
        r1 = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep"], env=env, capture_output=True, text=True)
        self.assertEqual(r1.returncode, 0, r1.stderr)
        items1 = self.read_items()
        self.assertIn("orphan-pr-omp-discord-bot-10", items1)
        self.assertIn("orphan-pr-omp-discord-bot-11", items1)
        self.assertNotIn("orphan-pr-example-org-title-factory-52", items1)
        self.assertEqual(items1["dep-partial"]["blockedBy"],
                         ["orphan-pr-omp-discord-bot-10", "orphan-pr-omp-discord-bot-11"])
        self.assertIn("[blocked by orphan-pr-omp-discord-bot-10, orphan-pr-omp-discord-bot-11]",
                      items1["dep-partial"]["n"])

        # Variant 2: orphan-pr-*-10 pre-exists while orphan-pr-*-11 is created in this run
        self.write_items([
            {
                "id": "dep-partial",
                "t": "Partial dependent with own open PR",
                "area": "meta-dev",
                "s": "partial",
                "l": pr52,
                "blockedBy": "blocker-multi",
                "n": "🧾 Receipt blocked: waits. [blocked by blocker-multi]",
            },
            {
                "id": "blocker-multi",
                "t": "Multi-PR done blocker",
                "area": "meta-dev",
                "s": "done",
                "l": pr10,
                "n": "Receipt done",
            },
            {
                "id": "orphan-pr-omp-discord-bot-10",
                "t": "Finish PR #10 (omp-discord-bot): left open after card blocker-multi ended",
                "area": "meta-dev",
                "s": "planned",
                "l": pr10,
            },
        ])
        r2 = subprocess.run([sys.executable, ORPHANHEAL, "--no-sweep"], env=env, capture_output=True, text=True)
        self.assertEqual(r2.returncode, 0, r2.stderr)
        items2 = self.read_items()
        self.assertIn("orphan-pr-omp-discord-bot-11", items2)
        self.assertNotIn("orphan-pr-example-org-title-factory-52", items2)
        self.assertEqual(set(items2["dep-partial"]["blockedBy"]),
                         {"orphan-pr-omp-discord-bot-10", "orphan-pr-omp-discord-bot-11"})
        self.assertEqual(len(items2["dep-partial"]["blockedBy"]), 2)


class TestBoatMrPendingHold(unittest.TestCase):
    """Card autoclear-boat-mr-retarget-race: hold blockedBy unblock on Boat-run done cards until MR & orphan-pr-* exist."""

    def setUp(self):
        self._env_patch = mock.patch.dict(os.environ, {"FM_BOAT_MR_HOLD_S": ""}, clear=False)
        self._env_patch.start()

    def tearDown(self):
        self._env_patch.stop()

    def test_pure_boat_mr_pending_signals_ttl_and_no_false_positives(self):
        now_ms = 1_800_000_000_000
        mr263 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/263"
        gh50 = "https://github.com/owner/omp-discord-bot/pull/50"
        # Non-finite FM_BOAT_MR_HOLD_S / hold_s fall back cleanly to DEFAULT_BOAT_MR_HOLD_S (no OverflowError/ValueError)
        for bad in ("inf", "-inf", "nan", "NaN"):
            with mock.patch.dict(os.environ, {"FM_BOAT_MR_HOLD_S": bad}, clear=False):
                self.assertEqual(fm_retarget.default_boat_mr_hold_s(), fm_retarget.DEFAULT_BOAT_MR_HOLD_S)
        self.assertIn(
            "b1",
            fm_retarget.boat_mr_pending_blockers(
                [{"id": "b1", "s": "done", "boatMrPending": str(now_ms - 60_000), "doneAt": now_ms - 60_000},
                 {"id": "d1", "s": "partial", "blockedBy": "b1"}],
                now_ms=now_ms,
                hold_s=float("inf"),
            ),
        )
        self.assertIn(
            "b1",
            fm_retarget.boat_mr_pending_blockers(
                [{"id": "b1", "s": "done", "boatMrPending": str(now_ms - 60_000), "doneAt": now_ms - 60_000},
                 {"id": "d1", "s": "partial", "blockedBy": "b1"}],
                now_ms=now_ms,
                hold_s=float("nan"),
            ),
        )
        # Signal P1: explicit boatMrPending (even if stamped 40 min ago on a long job, anchor uses max(pending, doneAt))
        items_p1 = [
            {"id": "b1", "s": "done", "boatMrPending": str(now_ms - 40 * 60_000), "doneAt": now_ms - 60_000},
            {"id": "d1", "s": "partial", "blockedBy": "b1"},
        ]
        p1 = fm_retarget.boat_mr_pending_blockers(items_p1, now_ms=now_ms)
        self.assertIn("b1", p1)
        # Expired after 15 min (900 s) -> lifts cleanly, no deadlock
        self.assertEqual(fm_retarget.boat_mr_pending_blockers(items_p1, now_ms=now_ms + 900_000), {})
        # Disabled via hold_s=0
        self.assertEqual(fm_retarget.boat_mr_pending_blockers(items_p1, now_ms=now_ms, hold_s=0), {})

        # Signal P2: Gap #2 — Boat done card has rig GitLab MR in card.l without boatMrPending and no orphan-pr-* yet
        items_p2 = [
            {"id": "b2", "s": "done", "l": mr263, "doneAt": now_ms - 180_000, "beatNote": "Boat bx_hd7 running"},
            {"id": "d2", "s": "planned", "blockedBy": "b2"},
        ]
        p2 = fm_retarget.boat_mr_pending_blockers(items_p2, now_ms=now_ms)
        self.assertIn("b2", p2)
        # Once orphan-pr-* for MR #263 exists as done (already merged/closed), hold lifts immediately even within 15 min
        items_p2_done_orphan = items_p2 + [
            {"id": "orphan-pr-omp-discord-bot-263", "s": "done", "l": mr263,
             "t": "Finish PR #263 (omp-discord-bot): left open after card b2 ended"},
        ]
        self.assertEqual(fm_retarget.boat_mr_pending_blockers(items_p2_done_orphan, now_ms=now_ms), {})

        # Signal P3a: Gap #1 fallback without boatMrPending — fm-boat/<id>/ branch in note/receipt, l still empty
        items_p3a = [
            {"id": "b3a", "s": "done", "doneAt": now_ms - 120_000, "n": "Receipt done (branch fm-boat/b3a/work)"},
            {"id": "d3a", "s": "partial", "blockedBy": "b3a"},
        ]
        self.assertIn("b3a", fm_retarget.boat_mr_pending_blockers(items_p3a, now_ms=now_ms))

        # Signal P3b: Gap #1 fallback — Boat receipt + pane still working in running_jobs
        items_p3b = [
            {"id": "b3b", "s": "done", "doneAt": now_ms - 60_000, "job": "wB:p3VN"},
            {"id": "d3b", "s": "partial", "blockedBy": "b3b"},
        ]
        recs_p3b = {"b3b": {"card": "b3b", "result": "done", "host": "boat", "tsMs": now_ms - 60_000}}
        self.assertIn(
            "b3b",
            fm_retarget.boat_mr_pending_blockers(
                items_p3b,
                receipt_fn=recs_p3b.get,
                now_ms=now_ms,
                running_jobs=[{"id": "wB:p3VN", "status": "working"}],
            ),
        )
        # Same Boat card once worker pane exited with no MR / no fm-boat/ branch -> unblocks immediately
        self.assertEqual(
            fm_retarget.boat_mr_pending_blockers(
                items_p3b,
                receipt_fn=recs_p3b.get,
                now_ms=now_ms,
                running_jobs=[],
            ),
            {},
        )

        # No false positives: rig-run done card (host=rig) with its own merged MR, even with stale Boat beatNote
        items_rig = [
            {"id": "r1", "s": "done", "l": mr263, "doneAt": now_ms - 60_000, "beatNote": "Boat bx_old started"},
            {"id": "dr1", "s": "partial", "blockedBy": "r1"},
        ]
        self.assertEqual(
            fm_retarget.boat_mr_pending_blockers(
                items_rig,
                receipt_fn=lambda cid: {"card": cid, "result": "done", "host": "rig", "tsMs": now_ms - 60_000},
                now_ms=now_ms,
            ),
            {},
        )

        # No false positives: Boat GitHub job that merged its own PR (boatMrPending cleared, github PR not gitlab MR)
        items_gh = [
            {"id": "g1", "s": "done", "l": gh50, "doneAt": now_ms - 60_000, "beatNote": "Boat bx_gh running"},
            {"id": "dg1", "s": "partial", "blockedBy": "g1"},
        ]
        self.assertEqual(fm_retarget.boat_mr_pending_blockers(items_gh, now_ms=now_ms), {})

        # No false positives: orphan-pr-* card itself never holds
        items_orph = [
            {"id": "orphan-pr-omp-discord-bot-263", "s": "done", "l": mr263, "doneAt": now_ms - 60_000,
             "boatMrPending": str(now_ms - 60_000)},
            {"id": "do1", "s": "partial", "blockedBy": "orphan-pr-omp-discord-bot-263"},
        ]
        self.assertEqual(fm_retarget.boat_mr_pending_blockers(items_orph, now_ms=now_ms), {})

        # include_sources lets fm-boat-worker retarget dependents even while source card is still running
        items_run = [
            {"id": "b-run", "s": "running", "l": mr263},
            {"id": "orphan-pr-omp-discord-bot-263", "s": "planned", "l": mr263},
            {"id": "d-run", "s": "planned", "blockedBy": "b-run"},
        ]
        self.assertEqual(fm_retarget.active_orphan_map(items_run), {})
        self.assertEqual(
            fm_retarget.active_orphan_map(items_run, include_sources={"b-run"}),
            {"b-run": ["orphan-pr-omp-discord-bot-263"]},
        )


class TestIncident263RaceE2E(unittest.TestCase):
    """Full E2E replay of 2026-12-06 incident: autogrind-route-legacy-sync-to-rig -> MR !263 -> firstmate-dashboard-sync-force-start."""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.td = self._td.name
        self.fmdir = os.path.join(self.td, "firstmate")
        os.makedirs(os.path.join(self.fmdir, "receipts"), exist_ok=True)
        os.makedirs(os.path.join(self.fmdir, "tasks"), exist_ok=True)
        self.items_path = os.path.join(self.fmdir, "items.json")
        self.running_path = os.path.join(self.fmdir, "running.json")
        with open(self.running_path, "w") as f:
            json.dump({"generated": time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime()), "jobsOk": True, "jobs": [], "itemJobs": {}, "services": []}, f)
        clean = os.environ.copy()
        for k in ("FM_ISOLATE_ACTIVE", "FM_BOAT_MR_HOLD_S", "FM_RECEIPT_HOST", "FM_SKIP_AREAS", "PI_SESSION_FILE"):
            clean.pop(k, None)
        self._env_patch = mock.patch.dict(os.environ, clean, clear=True)
        self._env_patch.start()

    def tearDown(self):
        self._env_patch.stop()
        self._td.cleanup()
    def write_items(self, items):
        with open(self.items_path, "w") as f:
            json.dump({"updated": "2026-12-06 02:00 EST", "items": items}, f)

    def read_items(self):
        return {i["id"]: i for i in json.load(open(self.items_path))["items"]}

    def base_env(self, extra=None):
        env = os.environ.copy()
        for k in ("FM_ISOLATE_ACTIVE", "FM_BOAT_MR_HOLD_S", "FM_RECEIPT_HOST", "FM_SKIP_AREAS", "PI_SESSION_FILE"):
            env.pop(k, None)
        env.update({
            "HOME": self.td,
            "FM_DIR": self.fmdir,
            "FM_ITEMS": self.items_path,
            "FM_BIN": FM,
            "FM_PRWATCH_RUNNING": self.running_path,
            "FM_ORPHAN_LOG": os.path.join(self.fmdir, "orphanheal.log"),
            "FM_ORPHAN_STATE": os.path.join(self.td, "orphan-state.json"),
            "FM_SPAWN_STATE": os.path.join(self.td, "fm-spawn-state"),
            "OMP_BOT_STATE_DIR": os.path.join(self.td, "bot-state"),
            "FM_NO_BOT": "1",
            "FM_NO_HERDR": "1",
        })
        if extra:
            env.update(extra)
        return env

    def test_incident_263_held_across_gap1_and_gap2_then_retargeted_immediately_by_boat_worker(self):
        mr263 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/263"
        now_ms = int(time.time() * 1000)
        env = self.base_env({
            "FM_ORPHAN_POST_URL": "off",
            "FM_REVIEW_GATE": "0",
        })
        self.write_items([
            {
                "id": "autogrind-route-legacy-sync-to-rig",
                "t": "Route legacy-sync to rig",
                "area": "meta-dev",
                "stack": "meta-dev",
                "s": "running",
                "job": "wB:p3VN",
                "beatNote": "Boat bx_hd7ke84a (base) running",
                "boatMrPending": str(now_ms - 120_000),
                "n": "fm-spawn: tab in Boat (base)",
            },
            {
                "id": "firstmate-dashboard-sync-force-start",
                "t": "Sync firstmate-dashboard legacy-app.js",
                "area": "dashboard",
                "stack": "devops",
                "s": "partial",
                "blockedBy": "autogrind-route-legacy-sync-to-rig",
                "n": "🧾 Receipt blocked: waits on routing card. [blocked by autogrind-route-legacy-sync-to-rig]",
                "changed": "2026-12-05 20:00",
            },
        ])
        with open(os.path.join(self.fmdir, "receipts", "firstmate-dashboard-sync-force-start.json"), "w") as f:
            json.dump({
                "card": "firstmate-dashboard-sync-force-start",
                "result": "blocked",
                "summary": "waits on autogrind-route-legacy-sync-to-rig",
                "blockedBy": ["autogrind-route-legacy-sync-to-rig"],
                "ts": "2026-12-06T01:40:00-0500",
                "tsMs": now_ms - 600_000,
            }, f)

        # Phase 1 (Gap #1 @ 01:58): Boat agent files bridged done receipt (FM_RECEIPT_HOST=boat) before MR opens
        env_boat = {**env, "FM_RECEIPT_HOST": "boat"}
        rr = subprocess.run(
            [
                FM, "receipt", "autogrind-route-legacy-sync-to-rig", "done",
                "Routed legacy-sync to rig",
                "--verified", "tests",
                "--evidence", "commit fd1cd10211259f2c6fb2e3eb572ffe5e08381128 (branch fm-boat/autogrind-route-legacy-sync-to-rig/work)",
                "--decisions-none",
                "--flow", "short",
            ],
            env=env_boat, capture_output=True, text=True,
        )
        self.assertEqual(rr.returncode, 0, rr.stderr + rr.stdout)
        rc_written = json.load(open(os.path.join(self.fmdir, "receipts", "autogrind-route-legacy-sync-to-rig.json")))
        self.assertEqual(rc_written.get("host"), "boat")

        # fm-autoclear processes the receipt and marks autogrind-route-legacy-sync-to-rig done,
        # while holding dependent firstmate-dashboard-sync-force-start blocked across R15 + idle.json
        rac1 = subprocess.run([sys.executable, AUTOCLEAR], env=env, capture_output=True, text=True)
        self.assertEqual(rac1.returncode, 0, rac1.stderr)
        # Second pass immediately after (now blocker is already done with boatMrPending set, no MR yet)
        rac2 = subprocess.run([sys.executable, AUTOCLEAR], env=env, capture_output=True, text=True)
        self.assertEqual(rac2.returncode, 0, rac2.stderr)

        items_gap1 = self.read_items()
        self.assertEqual(items_gap1["autogrind-route-legacy-sync-to-rig"]["s"], "done")
        dep_gap1 = items_gap1["firstmate-dashboard-sync-force-start"]
        self.assertIn("[blocked by autogrind-route-legacy-sync-to-rig]", dep_gap1["n"])
        self.assertNotIn("blocker done; needs check", dep_gap1["n"])
        idle_gap1 = json.load(open(os.path.join(self.fmdir, "idle.json")))
        self.assertFalse(any(x.get("id") == "firstmate-dashboard-sync-force-start" for x in idle_gap1.get("items") or []))
        self.assertTrue(any(
            x.get("id") == "firstmate-dashboard-sync-force-start" and "awaiting Boat MR" in x.get("reason", "")
            for x in idle_gap1.get("skipped") or []
        ))

        # Check fm-autogrind (pickup_reason + skip_reason) and fm-unblock (_open_ref) during Gap #1
        ag_path = os.path.join(ROOT, "scripts", "fm-autogrind")
        ub_path = os.path.join(ROOT, "scripts", "fm-unblock")
        with mock.patch.dict(os.environ, env, clear=True):
            ag_loader = importlib.machinery.SourceFileLoader("fm_autogrind_263", ag_path)
            ag_spec = importlib.util.spec_from_loader("fm_autogrind_263", ag_loader)
            ag = importlib.util.module_from_spec(ag_spec)
            ag_loader.exec_module(ag)
            ub_loader = importlib.machinery.SourceFileLoader("fm_unblock_263", ub_path)
            ub_spec = importlib.util.spec_from_loader("fm_unblock_263", ub_loader)
            ub = importlib.util.module_from_spec(ub_spec)
            ub_loader.exec_module(ub)

        with mock.patch.dict(os.environ, env, clear=True):
            # Exercise real ag.receipts_map() so production done-blocker receipt loading is verified
            recs_map = ag.receipts_map(list(items_gap1.values()), receipts_dir=os.path.join(self.fmdir, "receipts"))
            self.assertIn("autogrind-route-legacy-sync-to-rig", recs_map)
            self.assertIsNone(ag.pickup_reason(dep_gap1, recs_map, items_gap1, now=now_ms + 5000))
            skip_gap1 = ag.skip_reason(
                dep_gap1,
                {"byId": items_gap1, "holds": {}, "cfg": {}, "queued": set(), "receipts": recs_map, "now": now_ms + 5000, "stack": "devops"},
            )
            self.assertIsNotNone(skip_gap1)
            self.assertIn("awaiting Boat MR", skip_gap1)
            ub_inp1 = {"cards": list(items_gap1.values()), "byId": items_gap1, "receipts": recs_map, "now": now_ms + 5000}
            self.assertTrue(ub._open_ref("autogrind-route-legacy-sync-to-rig", ub_inp1))

            # Phase 2 (Gap #2 @ 02:01): MR #263 is set on card.l and boatMrPending cleared, BEFORE orphan-pr-263 exists
            subprocess.run([FM, "field", "autogrind-route-legacy-sync-to-rig", "l", mr263], env=env, check=True, capture_output=True)
            subprocess.run([FM, "field", "autogrind-route-legacy-sync-to-rig", "boatMrPending", "-"], env=env, check=True, capture_output=True)
            rac_gap2 = subprocess.run([sys.executable, AUTOCLEAR], env=env, capture_output=True, text=True)
            self.assertEqual(rac_gap2.returncode, 0, rac_gap2.stderr)
            items_gap2 = self.read_items()
            dep_gap2 = items_gap2["firstmate-dashboard-sync-force-start"]
            self.assertNotIn("blocker done; needs check", dep_gap2["n"])
            self.assertIsNone(ag.pickup_reason(dep_gap2, recs_map, items_gap2, now=now_ms + 60_000))
            ub_inp2 = {"cards": list(items_gap2.values()), "byId": items_gap2, "receipts": recs_map, "now": now_ms + 60_000}
            self.assertTrue(ub._open_ref("autogrind-route-legacy-sync-to-rig", ub_inp2))

            # Phase 3: fm-boat-worker._ensure_orphan_and_retarget immediately creates orphan-pr-omp-discord-bot-263 & retargets
            bw_path = os.path.join(ROOT, "scripts", "fm-boat-worker")
            with mock.patch.dict(os.environ, {**env, "FM_SPAWN_FM": FM}, clear=True):
                bw_loader = importlib.machinery.SourceFileLoader("fm_boat_worker_263", bw_path)
                bw_spec = importlib.util.spec_from_loader("fm_boat_worker_263", bw_loader)
                bw = importlib.util.module_from_spec(bw_spec)
                bw_loader.exec_module(bw)
                cid, ok_handoff = bw._ensure_orphan_and_retarget(
                    "autogrind-route-legacy-sync-to-rig",
                    mr263,
                    sandbox_id="bx_hd7ke84a",
                    stack="meta-dev",
                    summary="Routed legacy-sync to rig",
                    confirmed_open=True,
                )
            self.assertTrue(ok_handoff)
            self.assertEqual(cid, "orphan-pr-omp-discord-bot-263")
            items_p3 = self.read_items()
            self.assertIn("orphan-pr-omp-discord-bot-263", items_p3)
            self.assertEqual(items_p3["orphan-pr-omp-discord-bot-263"]["boat"], "off")
            self.assertEqual(items_p3["firstmate-dashboard-sync-force-start"]["blockedBy"], "orphan-pr-omp-discord-bot-263")
            self.assertIn("[blocked by orphan-pr-omp-discord-bot-263]", items_p3["firstmate-dashboard-sync-force-start"]["n"])
            self.assertIsNone(ag.pickup_reason(items_p3["firstmate-dashboard-sync-force-start"], recs_map, items_p3, now=now_ms + 90_000))

            # Phase 4: orphan-pr-omp-discord-bot-263 merges and goes done -> dependent unblocks cleanly
            subprocess.run([FM, "set", "orphan-pr-omp-discord-bot-263", "done", "MR !263 merged"], env=env, check=True, capture_output=True)
            rac_p4 = subprocess.run([sys.executable, AUTOCLEAR], env=env, capture_output=True, text=True)
            self.assertEqual(rac_p4.returncode, 0, rac_p4.stderr)
            items_p4 = self.read_items()
            dep_p4 = items_p4["firstmate-dashboard-sync-force-start"]
            self.assertIn("[blocker done; needs check]", dep_p4["n"])
            self.assertEqual(ag.pickup_reason(dep_p4, recs_map, items_p4, now=now_ms + 120_000), "blockers done")
            ub_inp4 = {"cards": list(items_p4.values()), "byId": items_p4, "receipts": recs_map, "now": now_ms + 120_000}
            self.assertFalse(ub._open_ref("orphan-pr-omp-discord-bot-263", ub_inp4))
    def test_boat_worker_retargets_while_source_card_still_running_and_fm_prwatch_jobwatch_hold(self):
        """fm-boat-worker retargets dependents even before fm-autoclear marks source done; fm-prwatch & fm-jobwatch hold pending Boat blockers."""
        mr264 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/264"
        now_ms = int(time.time() * 1000)
        env = self.base_env({"FM_ORPHAN_POST_URL": "off"})
        self.write_items([
            {"id": "b-src", "t": "Source still running", "area": "meta-dev", "stack": "meta-dev",
             "s": "running", "l": mr264, "boatMrPending": str(now_ms - 30_000)},
            {"id": "d-wait", "t": "Dependent planned", "area": "meta-dev", "s": "planned", "blockedBy": "b-src"},
        ])
        bw_path = os.path.join(ROOT, "scripts", "fm-boat-worker")
        with mock.patch.dict(os.environ, {**env, "FM_SPAWN_FM": FM}, clear=True):
            bw_loader = importlib.machinery.SourceFileLoader("fm_boat_worker_264", bw_path)
            bw_spec = importlib.util.spec_from_loader("fm_boat_worker_264", bw_loader)
            bw = importlib.util.module_from_spec(bw_spec)
            bw_loader.exec_module(bw)
            cid, ok_handoff = bw._ensure_orphan_and_retarget(
                "b-src", mr264, sandbox_id="bx_264", stack="meta-dev", summary="Done", confirmed_open=True
            )
        self.assertTrue(ok_handoff)
        self.assertEqual(cid, "orphan-pr-omp-discord-bot-264")
        items_after = self.read_items()
        self.assertEqual(items_after["d-wait"]["blockedBy"], "orphan-pr-omp-discord-bot-264")

        # fm-prwatch unblock() must not unblock a dependent whose other blocker (by ID or title) is a pending Boat done card
        pw_path = os.path.join(ROOT, "kit", "bin", "fm-prwatch")
        with mock.patch.dict(os.environ, env, clear=True):
            pw_loader = importlib.machinery.SourceFileLoader("fm_prwatch_264", pw_path)
            pw_spec = importlib.util.spec_from_loader("fm_prwatch_264", pw_loader)
            pw = importlib.util.module_from_spec(pw_spec)
            pw_loader.exec_module(pw)
            self.write_items([
                {"id": "x-merged", "t": "Merged blocker", "area": "meta-dev", "s": "done"},
                {"id": "b-pend", "t": "Boat pending blocker", "area": "meta-dev", "s": "done",
                 "boatMrPending": str(now_ms - 60_000), "doneAt": now_ms - 60_000},
                {"id": "d-both", "t": "Waits on both", "area": "meta-dev", "s": "partial",
                 "blockedBy": ["x-merged", "b-pend"], "n": "waits [blocked by x-merged, b-pend]"},
                {"id": "d-title", "t": "Waits by title", "area": "meta-dev", "s": "partial",
                 "blockedBy": ["x-merged", "Boat pending blocker"], "n": "waits [blocked by x-merged, Boat pending blocker]"},
            ])
            pw_items = json.load(open(self.items_path))["items"]
            pw.unblock(pw_items, "x-merged")
            after_pw = self.read_items()
            self.assertIn("[blocked by x-merged, b-pend]", after_pw["d-both"]["n"])
            self.assertIn("[blocked by x-merged, Boat pending blocker]", after_pw["d-title"]["n"])

        # fm-jobwatch W3 must not requeue a stranded partial card blocked on a pending Boat done card
        jw_path = os.path.join(ROOT, "kit", "bin", "fm-jobwatch")
        with mock.patch.dict(os.environ, env, clear=True):
            jw_loader = importlib.machinery.SourceFileLoader("fm_jobwatch_264", jw_path)
            jw_spec = importlib.util.spec_from_loader("fm_jobwatch_264", jw_loader)
            jw = importlib.util.module_from_spec(jw_spec)
            jw_loader.exec_module(jw)
        self.write_items([
            {"id": "b-pend", "t": "Boat pending blocker", "area": "meta-dev", "s": "done",
             "boatMrPending": str(now_ms - 60_000), "doneAt": now_ms - 60_000},
            {"id": "d-strand", "t": "Stranded partial", "area": "meta-dev", "s": "partial",
             "blockedBy": "b-pend", "n": "failed [job ended; no receipt; needs check]"},
        ])
        fm_calls = []
        def _fake_run(cmd):
            fm_calls.append(cmd)
            if "pane" in cmd:
                return subprocess.CompletedProcess(cmd, 0, '{"result": {"panes": []}}', "")
            return subprocess.CompletedProcess(cmd, 0, "", "")
        res_jw = jw.run_once(
            dry_run=False,
            now_ms=now_ms,
            spawned_path=os.path.join(self.fmdir, "spawned.jsonl"),
            spawn_log_path=os.path.join(self.fmdir, "fm-spawn.log"),
            state_path=os.path.join(self.fmdir, "jw-state.json"),
            paused_path=os.path.join(self.fmdir, "paused.json"),
            agents_path=os.path.join(self.fmdir, "agents.json"),
            items_path=self.items_path,
            receipts_dir=os.path.join(self.fmdir, "receipts"),
            run_fn=_fake_run,
            http_fn=lambda *a, **kw: (200, {}),
        )
        self.assertFalse(any(a.get("card") == "d-strand" for a in res_jw.get("actions") or []))

    def test_boat_worker_main_mr_handoff_pending_and_failure_keep(self):
        """fm-boat-worker.main(): sets boatMrPending pre-OMP, creates orphan-pr-* & retargets on MR open, clears on success/no-MR, keeps on MR-open failure."""
        mr265 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/265"
        env = self.base_env({
            "FM_SPAWN_FM": FM,
            "FM_SPAWN_POST_URL": "http://127.0.0.1:1/noop",
            "FM_ORPHAN_POST_URL": "off",
            "FM_BOAT_HEARTBEAT_S": "0",
            "FM_REVIEW_GATE": "0",
        })
        task = os.path.join(self.td, "task.md")
        auth_tar = os.path.join(self.td, "auth.tar.gz")
        ledger = os.path.join(self.td, "ledger.jsonl")
        with open(task, "w") as tf:
            tf.write("# Task\nFlow: short\n")
        with open(auth_tar, "wb") as af:
            af.write(b"fake-tar")
        fake_boat = os.path.join(self.td, "fake-boat")
        with open(fake_boat, "w") as f:
            f.write(
                """#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args and args[0] == "new":
    print(json.dumps({"id": "bx_gl265", "state": "running"}))
elif "fm-boat-receipt.json" in " ".join(args):
    print(json.dumps({"status": "done", "summary": "Shipped MR 265", "verified": "tests", "evidence": "commit abc1234"}))
sys.exit(0)
"""
            )
        os.chmod(fake_boat, 0o755)

        def _run_worker(card_id, *, write_obs, mr_url, open_mr_exc=None, handoff_exc=None, bridge_done=None, bridge_pr="", gitlab=True):
            observed_pending_during_omp = []
            old_term = signal.getsignal(signal.SIGTERM)
            old_int = signal.getsignal(signal.SIGINT)

            class _FakeGL:
                def __init__(self, **kw):
                    self.repo_url = "http://127.0.0.1:9999/owner/omp-discord-bot.git"
                    self.vm_port = 9999
                    self.write_observed = write_obs

                def start(self):
                    return self

                def forward_alive(self):
                    return True

                def open_mr(self, minter, title, review="", existing_mr_url=""):
                    if open_mr_exc is not None:
                        raise open_mr_exc
                    return mr_url

                def close(self, stop_sandbox=None, alert=None):
                    return []

                def scrub(self, text):
                    return text

            class _FakeBridge:
                def __init__(self):
                    self.port = 55555
                    self.receipt_filed = bridge_done
                    self.pr_url = bridge_pr

                def scrub(self, text):
                    return text

                def stop(self):
                    pass

            bw_path = os.path.join(ROOT, "scripts", "fm-boat-worker")
            try:
                with mock.patch.dict(os.environ, env, clear=True):
                    bw_loader = importlib.machinery.SourceFileLoader(f"fm_bw_{card_id}", bw_path)
                    bw_spec = importlib.util.spec_from_loader(f"fm_bw_{card_id}", bw_loader)
                    bw = importlib.util.module_from_spec(bw_spec)
                    bw_loader.exec_module(bw)

                    def _fake_run_tee(cmd, keep=400):
                        cur = self.read_items().get(card_id, {})
                        observed_pending_during_omp.append(cur.get("boatMrPending"))
                        return 0, "done\n"

                    real_ensure = bw._ensure_orphan_and_retarget

                    def _maybe_ensure(*a, **kw):
                        if handoff_exc is not None:
                            raise handoff_exc
                        return real_ensure(*a, **kw)

                    argv = [
                        "--env", "base",
                        "--name", card_id,
                        "--card", card_id,
                        "--stack", "meta-dev",
                        "--task", task,
                        "--auth-tar", auth_tar,
                        "--boat-bin", fake_boat,
                        "--ledger", ledger,
                    ]
                    if gitlab:
                        argv += ["--gitlab-project", "owner/omp-discord-bot"]
                    if bridge_done is None:
                        argv += ["--no-fm-bridge"]

                    patches = [
                        mock.patch.object(bw.fm_boat_gitlab, "GitLabSession", _FakeGL),
                        mock.patch.object(bw.fm_boat_gitlab, "read_minter_token", return_value="fake-tok"),
                        mock.patch.object(bw.fm_boat_gitlab, "GitLabAPI", lambda tok: object()),
                        mock.patch.object(bw, "_run_tee", _fake_run_tee),
                        mock.patch.object(bw, "_setup_repo_and_context", return_value=("/home/user/work/omp-discord-bot", "fm-boat/x/work", False)),
                        mock.patch.object(bw, "_inject_credentials", lambda *a, **kw: None),
                        mock.patch.object(bw, "_ensure_orphan_and_retarget", _maybe_ensure),
                        mock.patch.object(bw.fm_boat, "record_fast_fail", lambda *a, **kw: None),
                        mock.patch.object(bw.fm_boat, "read_rig_omp_version", return_value="19.8.6"),
                        mock.patch.object(bw, "_ensure_sandbox_omp_version", return_value="19.8.6"),
                    ]
                    if bridge_done is not None:
                        patches.append(mock.patch.object(bw, "_start_fm_bridge", return_value=(_FakeBridge(), None)))
                    import contextlib
                    with contextlib.ExitStack() as stack:
                        for p in patches:
                            stack.enter_context(p)
                        rc = bw.main(argv)
            finally:
                signal.signal(signal.SIGTERM, old_term)
                signal.signal(signal.SIGINT, old_int)
            return rc, observed_pending_during_omp

        # Case 1: MR opened -> orphan-pr-265 created, dependent retargeted, fallback receipt passes with --followup, boatMrPending cleared
        self.write_items([
            {"id": "b-ok", "t": "Boat MR ok", "area": "meta-dev", "stack": "meta-dev", "s": "running"},
            {"id": "d-ok", "t": "Dep ok", "area": "meta-dev", "stack": "meta-dev", "s": "planned", "blockedBy": "b-ok"},
        ])
        rc1, pend1 = _run_worker("b-ok", write_obs=True, mr_url=mr265)
        self.assertEqual(rc1, 0)
        self.assertTrue(pend1 and str(pend1[0]).isdigit())
        it1 = self.read_items()
        self.assertEqual(it1["b-ok"].get("l"), mr265)
        self.assertNotIn("boatMrPending", it1["b-ok"])
        self.assertIn("orphan-pr-omp-discord-bot-265", it1)
        self.assertEqual(it1["d-ok"]["blockedBy"], "orphan-pr-omp-discord-bot-265")
        with open(os.path.join(self.fmdir, "receipts", "b-ok.json")) as f:
            rc1_json = json.load(f)
        self.assertEqual(rc1_json.get("host"), "boat")
        self.assertEqual(rc1_json.get("followup"), ["orphan-pr-omp-discord-bot-265"])

        # Case 2: write_observed=True but open_mr returns None -> boatMrPending MUST stay armed so dependents stay held
        self.write_items([
            {"id": "b-fail", "t": "Boat MR failed", "area": "meta-dev", "stack": "meta-dev", "s": "running"},
            {"id": "d-fail", "t": "Dep fail", "area": "meta-dev", "stack": "meta-dev", "s": "planned", "blockedBy": "b-fail"},
        ])
        rc2, pend2 = _run_worker("b-fail", write_obs=True, mr_url=None)
        self.assertEqual(rc2, 0)
        self.assertTrue(pend2 and str(pend2[0]).isdigit())
        it2 = self.read_items()
        self.assertTrue(str(it2["b-fail"].get("boatMrPending") or "").isdigit())

        # Case 3: write_observed=False (no push, no MR needed) -> boatMrPending cleared immediately on exit
        self.write_items([
            {"id": "b-nomr", "t": "Boat no MR", "area": "meta-dev", "stack": "meta-dev", "s": "running"},
            {"id": "d-nomr", "t": "Dep nomr", "area": "meta-dev", "stack": "meta-dev", "s": "planned", "blockedBy": "b-nomr"},
        ])
        rc3, pend3 = _run_worker("b-nomr", write_obs=False, mr_url=None)
        self.assertEqual(rc3, 0)
        self.assertTrue(pend3 and str(pend3[0]).isdigit())
        it3 = self.read_items()
        self.assertNotIn("boatMrPending", it3["b-nomr"])

        # Case 4 (P1 #2): SIGTERM (SystemExit) during open_mr after bridged done receipt MUST keep boatMrPending
        self.write_items([
            {"id": "b-sig", "t": "Boat SIGTERM in open_mr", "area": "meta-dev", "stack": "meta-dev", "s": "running"},
        ])
        with self.assertRaises(SystemExit):
            _run_worker(
                "b-sig",
                write_obs=True,
                mr_url=mr265,
                open_mr_exc=SystemExit(143),
                bridge_done={"status": "done", "summary": "pushed", "verified": "tests", "evidence": "", "pr": ""},
            )
        self.assertTrue(str(self.read_items()["b-sig"].get("boatMrPending") or "").isdigit())

        # Case 5 (P2 #3): GitHub Boat job interrupted by SystemExit during handoff after bridged done + PR URL keeps boatMrPending
        self.write_items([
            {"id": "b-ghsig", "t": "Boat GH SIGTERM in handoff", "area": "meta-dev", "stack": "meta-dev", "s": "running"},
        ])
        with self.assertRaises(SystemExit):
            _run_worker(
                "b-ghsig",
                write_obs=False,
                mr_url=None,
                handoff_exc=SystemExit(143),
                bridge_done={"status": "done", "summary": "opened PR", "verified": "tests",
                             "evidence": "https://github.com/owner/omp-discord-bot/pull/99", "pr": "https://github.com/owner/omp-discord-bot/pull/99"},
                bridge_pr="https://github.com/owner/omp-discord-bot/pull/99",
                gitlab=False,
            )
        self.assertTrue(str(self.read_items()["b-ghsig"].get("boatMrPending") or "").isdigit())

    def test_review_r1_regressions_rig_stale_pending_reopen_future_and_unblock(self):
        """Regressions for review r1: stale boatMrPending+rig, reopened card with prior done orphan, future validation, fm-unblock edges/fast_forward."""
        now_ms = int(time.time() * 1000)
        mr100 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/100"
        env = self.base_env({"FM_ORPHAN_POST_URL": "off"})

        # P2 #4: Stale boatMrPending from a crashed Boat worker must NOT override newer host="rig" done receipt
        items_rig = [
            {"id": "b-rig", "t": "Fell back to rig", "s": "done", "l": mr100,
             "boatMrPending": str(now_ms - 300_000), "beatNote": "Boat bx_old started", "doneAt": now_ms - 60_000},
            {"id": "d-rig", "t": "Dep", "s": "partial", "blockedBy": "b-rig"},
        ]
        recs_rig = {"b-rig": {"card": "b-rig", "result": "done", "host": "rig", "tsMs": now_ms - 60_000}}
        self.assertEqual(
            fm_retarget.boat_mr_pending_blockers(items_rig, receipt_fn=recs_rig.get, now_ms=now_ms),
            {},
        )

        # P2 #5: Reopened Boat card with prior done orphan-pr-* (completed before this run) MUST still hold on new boatMrPending
        items_reopen = [
            {"id": "b-reopen", "t": "Reopened card", "s": "done", "l": mr100,
             "boatMrPending": str(now_ms - 60_000), "doneAt": now_ms - 30_000},
            {"id": "orphan-pr-omp-discord-bot-100", "t": "Finish PR #100 (omp-discord-bot): left open after card b-reopen ended",
             "s": "done", "l": mr100, "doneAt": now_ms - 86_400_000},
            {"id": "d-reopen", "t": "Dep", "s": "planned", "blockedBy": "b-reopen"},
        ]
        self.assertIn("b-reopen", fm_retarget.boat_mr_pending_blockers(items_reopen, now_ms=now_ms))
        # Same when card.l is empty (title match on old done orphan must not release new boatMrPending)
        items_reopen_nol = [dict(items_reopen[0], l=""), items_reopen[1], items_reopen[2]]
        self.assertIn("b-reopen", fm_retarget.boat_mr_pending_blockers(items_reopen_nol, now_ms=now_ms))

        # P2 #6: kit/bin/fm validates boatMrPending (rejects future & FM_ISOLATE_ACTIVE=1) and fm_retarget caps future pending_ms & handles inf
        self.assertEqual(fm_retarget._parse_ms(float("inf")), 0)
        items_future = [
            {"id": "b-fut", "t": "Future pending", "s": "done",
             "boatMrPending": str(now_ms + 9_999_999_000), "doneAt": now_ms - 1_200_000},
            {"id": "d-fut", "t": "Dep", "s": "planned", "blockedBy": "b-fut"},
        ]
        self.assertEqual(fm_retarget.boat_mr_pending_blockers(items_future, now_ms=now_ms), {})
        self.write_items([{"id": "c-val", "t": "Validate", "area": "meta-dev", "s": "running"}])
        r_fut = subprocess.run([FM, "field", "c-val", "boatMrPending", str(now_ms + 3600_000)], env=env, capture_output=True, text=True)
        self.assertNotEqual(r_fut.returncode, 0)
        r_iso = subprocess.run([FM, "field", "c-val", "boatMrPending", str(now_ms)], env={**env, "FM_ISOLATE_ACTIVE": "1"}, capture_output=True, text=True)
        self.assertNotEqual(r_iso.returncode, 0)
        r_ok = subprocess.run([FM, "field", "c-val", "boatMrPending", "now"], env=env, capture_output=True, text=True)
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)

        # P1 #1: fm-autogrind receipts_map() loads done blockers referenced in blockedBy (catches host=rig and receipt-only Signal 4/P3a)
        with open(os.path.join(self.fmdir, "receipts", "b-rig-rm.json"), "w") as f:
            json.dump({"card": "b-rig-rm", "result": "done", "host": "rig", "tsMs": now_ms - 60_000}, f)
        with open(os.path.join(self.fmdir, "receipts", "b-boat-ev.json"), "w") as f:
            json.dump({"card": "b-boat-ev", "result": "done", "host": "boat", "evidence": ["branch fm-boat/b-boat-ev/work"], "tsMs": now_ms - 60_000}, f)
        ag_cards = [
            {"id": "b-rig-rm", "s": "done", "l": mr100, "doneAt": now_ms - 60_000, "beatNote": "Boat bx_old started"},
            {"id": "d-rig-rm", "s": "planned", "blockedBy": "b-rig-rm", "t": "Dep rig", "area": "meta-dev"},
            {"id": "b-boat-ev", "s": "done", "doneAt": now_ms - 60_000, "n": "Receipt done"},
            {"id": "d-boat-ev", "s": "planned", "blockedBy": "b-boat-ev", "t": "Dep boat ev", "area": "meta-dev"},
        ]
        ag_path = os.path.join(ROOT, "scripts", "fm-autogrind")
        with mock.patch.dict(os.environ, env, clear=True):
            ag_loader = importlib.machinery.SourceFileLoader("fm_autogrind_r1", ag_path)
            ag_spec = importlib.util.spec_from_loader("fm_autogrind_r1", ag_loader)
            ag = importlib.util.module_from_spec(ag_spec)
            ag_loader.exec_module(ag)
            rm = ag.receipts_map(ag_cards, receipts_dir=os.path.join(self.fmdir, "receipts"))
            self.assertIn("b-rig-rm", rm)
            self.assertIn("b-boat-ev", rm)
            by_id = {c["id"]: c for c in ag_cards}
            self.assertEqual(ag._pending_done_blockers(["b-rig-rm"], by_id, receipts=rm, now=now_ms), {})
            self.assertIn("b-boat-ev", ag._pending_done_blockers(["b-boat-ev"], by_id, receipts=rm, now=now_ms))

        # P2 #7: fm-unblock _open_ref sees receipt-only/blocks-only Boat blockers AND fast_forward respects _open_ref
        ub_path = os.path.join(ROOT, "scripts", "fm-unblock")
        with mock.patch.dict(os.environ, env, clear=True):
            ub_loader = importlib.machinery.SourceFileLoader("fm_unblock_r1", ub_path)
            ub_spec = importlib.util.spec_from_loader("fm_unblock_r1", ub_loader)
            ub = importlib.util.module_from_spec(ub_spec)
            ub_loader.exec_module(ub)
            ub_cards = [
                {"id": "b-rec-only", "s": "done", "boatMrPending": str(now_ms - 30_000), "doneAt": now_ms - 30_000, "blocks": ["d-rev"]},
                {"id": "d-rev", "s": "planned"},
            ]
            ub_inp = {
                "cards": ub_cards,
                "byId": {c["id"]: c for c in ub_cards},
                "receipts": {},
                "now": now_ms,
                "units": [{"name": "fm-gate-test", "kind": "market-closed", "enabled": True, "card": "d-rev", "after": ["b-rec-only"]}],
            }
            self.assertTrue(ub._open_ref("b-rec-only", ub_inp))
            with mock.patch.object(ub.fm_gates, "window_open", return_value=True):
                self.assertEqual(ub.fast_forward(ub_inp, dry=True), [])

        # boatMrPending writes must not bump cts (else a bridged done receipt >120 s older would be skipped as stale by R11)
        old_cts = now_ms - 600_000
        self.write_items([{"id": "c-cts", "t": "No cts bump", "area": "meta-dev", "s": "running", "cts": old_cts}])
        subprocess.run([FM, "field", "c-cts", "boatMrPending", str(now_ms - 30_000)], env=env, check=True, capture_output=True)
        self.assertEqual(self.read_items()["c-cts"].get("cts"), old_cts)
        subprocess.run([FM, "field", "c-cts", "boatMrPending", "-"], env=env, check=True, capture_output=True)
        self.assertEqual(self.read_items()["c-cts"].get("cts"), old_cts)

        # Active pre-existing followup_card without l (where ensure_card returns (None, False)) still retargets & succeeds
        mr266 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/266"
        self.write_items([
            {"id": "b-fc", "t": "Source", "area": "meta-dev", "stack": "meta-dev", "s": "running", "l": mr266},
            {"id": "orphan-pr-omp-discord-bot-266", "t": "Finish PR #266 (omp-discord-bot): left open after card b-fc ended",
             "area": "meta-dev", "stack": "meta-dev", "s": "planned"},
            {"id": "d-fc", "t": "Dep", "area": "meta-dev", "s": "planned", "blockedBy": "b-fc"},
        ])
        bw_path = os.path.join(ROOT, "scripts", "fm-boat-worker")
        with mock.patch.dict(os.environ, {**env, "FM_SPAWN_FM": FM}, clear=True):
            bw_loader = importlib.machinery.SourceFileLoader("fm_bw_fc266", bw_path)
            bw_spec = importlib.util.spec_from_loader("fm_bw_fc266", bw_loader)
            bw = importlib.util.module_from_spec(bw_spec)
            bw_loader.exec_module(bw)
            cid_fc, ok_fc = bw._ensure_orphan_and_retarget(
                "b-fc", mr266, sandbox_id="bx_266", stack="meta-dev", summary="Done", confirmed_open=True
            )
        self.assertTrue(ok_fc)
        self.assertEqual(cid_fc, "orphan-pr-omp-discord-bot-266")
        self.assertEqual(self.read_items()["d-fc"]["blockedBy"], "orphan-pr-omp-discord-bot-266")


    def test_mr264_review_fixes(self):
        """Regression tests for MR #264 fresh-context review findings (fm-audit, future/corrupt boatMrPending, non-dict/non-done receipts, reopen/stop/prwatch clear, non-PR card.l)."""
        now_s = 1_796_546_000
        now_ms = now_s * 1000
        env = {k: v for k, v in os.environ.items() if k not in ("FM_AUTO", "FM_BY", "FM_ISOLATE_ACTIVE")}
        env["FM_ITEMS"] = self.items_path

        # 1. scripts/fm-audit: holds F1 unblocked, avoids F5 unclear/unknown, and classify() gates dependents
        au_path = os.path.join(ROOT, "scripts", "fm-audit")
        with mock.patch.dict(os.environ, env, clear=True):
            au_loader = importlib.machinery.SourceFileLoader("fm_audit_r264", au_path)
            au_spec = importlib.util.spec_from_loader("fm_audit_r264", au_loader)
            au = importlib.util.module_from_spec(au_spec)
            au_loader.exec_module(au)
            au_items = [
                {"id": "b-pend", "t": "Boat done pending", "area": "meta-dev", "s": "done",
                 "doneAt": now_ms - 60_000, "boatMrPending": str(now_ms - 60_000)},
                {"id": "dep-partial", "t": "Dep partial", "area": "meta-dev", "s": "partial",
                 "blockedBy": "b-pend", "cts": now_ms - 7200_000},
                {"id": "dep-blocked", "t": "Dep blocked", "area": "meta-dev", "s": "blocked",
                 "blockedBy": "b-pend", "cts": now_ms - 7200_000},
                {"id": "dep-rec", "t": "Dep via receipt", "area": "meta-dev", "s": "blocked",
                 "cts": now_ms - 7200_000},
            ]
            au_recs = {
                "dep-rec": {"card": "dep-rec", "result": "blocked", "blockedBy": ["b-pend"], "tsMs": now_ms - 3600_000},
            }
            au_ctx = {
                "now": now_s, "jobs": [], "item_jobs": {}, "item_units": {}, "services": set(),
                "holds": {}, "receipts": au_recs, "spawnq": {}, "plannable": lambda it: True,
            }
            findings = au.audit(au_items, au_ctx)
            f_ids = {(f["id"], f["kind"]) for f in findings}
            self.assertNotIn(("dep-partial", "unblocked"), f_ids)
            self.assertNotIn(("dep-blocked", "unblocked"), f_ids)
            self.assertNotIn(("dep-partial", "unclear"), f_ids)
            self.assertNotIn(("dep-blocked", "unclear"), f_ids)
            classified = au.buckets(au_items, findings, au_ctx, {})
            gated_ids = {x["id"] for x in classified["gated"]}
            self.assertIn("dep-partial", gated_ids)
            self.assertIn("dep-blocked", gated_ids)
            self.assertIn("dep-rec", gated_ids)

        # 2. Future or corrupt boatMrPending with RECENT doneAt (60 s ago) must NOT hold a non-Boat card
        bogus_items = [
            {"id": "b-fut-recent", "s": "done", "doneAt": now_ms - 60_000, "boatMrPending": str(now_ms + 3_600_000)},
            {"id": "d-fut-recent", "s": "planned", "blockedBy": "b-fut-recent"},
            {"id": "b-corrupt-recent", "s": "done", "doneAt": now_ms - 60_000, "boatMrPending": "not-a-timestamp"},
            {"id": "d-corrupt-recent", "s": "planned", "blockedBy": "b-corrupt-recent"},
        ]
        self.assertEqual(fm_retarget.boat_mr_pending_blockers(bogus_items, now_ms=now_ms), {})

        # 3. Non-dict receipt, non-done receipt with newer tsMs, and huge int in _parse_ms
        self.assertEqual(fm_retarget._parse_ms(10**400), 10**400)
        exp_items = [
            {"id": "b-nondict", "s": "done", "doneAt": now_ms - 60_000, "boatMrPending": str(now_ms - 60_000)},
            {"id": "d-nondict", "s": "planned", "blockedBy": "b-nondict"},
            {"id": "b-old-done", "s": "done", "doneAt": now_ms - 3_600_000, "boatMrPending": str(now_ms - 3_600_000)},
            {"id": "d-old-done", "s": "planned", "blockedBy": "b-old-done"},
        ]
        recs_bad = {
            "b-nondict": ["not", "a", "dict"],
            "b-old-done": {"card": "b-old-done", "result": "failed", "tsMs": now_ms - 10_000},
        }
        res_bad = fm_retarget.boat_mr_pending_blockers(exp_items, receipt_fn=recs_bad.get, now_ms=now_ms)
        self.assertIn("b-nondict", res_bad)
        self.assertNotIn("b-old-done", res_bad)

        # 4. kit/bin/fm clears boatMrPending on reopen (done->partial), --reopen, and fm stop, but keeps it on running->done
        self.write_items([
            {"id": "c-done-keep", "t": "Done keep", "area": "meta-dev", "s": "running", "boatMrPending": str(now_ms - 30_000)},
            {"id": "c-reopen", "t": "Reopen", "area": "meta-dev", "s": "done", "boatMrPending": str(now_ms - 30_000)},
            {"id": "c-stop", "t": "Stop", "area": "meta-dev", "s": "running", "job": "wB:p99", "boatMrPending": str(now_ms - 30_000)},
        ])
        subprocess.run([FM, "set", "c-done-keep", "done", "finished"], env=env, check=True, capture_output=True)
        subprocess.run([FM, "set", "c-reopen", "partial", "reopened"], env=env, check=True, capture_output=True)
        subprocess.run([FM, "stop", "c-stop", "stopped"], env=env, check=True, capture_output=True)
        after_fm = self.read_items()
        self.assertTrue(after_fm["c-done-keep"].get("boatMrPending"))
        self.assertNotIn("boatMrPending", after_fm["c-reopen"])
        self.assertNotIn("boatMrPending", after_fm["c-stop"])

        # 5. scripts/fm-boat-worker _extract_receipt_pr_url: non-PR card.l does not shadow GitHub PR URL or cause false hold
        bw_path = os.path.join(ROOT, "scripts", "fm-boat-worker")
        with mock.patch.dict(os.environ, {**env, "FM_SPAWN_FM": FM}, clear=True):
            bw_loader = importlib.machinery.SourceFileLoader("fm_bw_prurl", bw_path)
            bw_spec = importlib.util.spec_from_loader("fm_bw_prurl", bw_loader)
            bw = importlib.util.module_from_spec(bw_spec)
            bw_loader.exec_module(bw)
            report_url = "https://omarchy-rig.example-tailnet.ts.net/reports/demo/"
            gh_pr = "https://github.com/owner/demo-repo/pull/42"
            self.assertEqual(
                bw._extract_receipt_pr_url(report_url, {"evidence": f"Opened {gh_pr}", "summary": "done"}),
                gh_pr,
            )
            self.assertEqual(
                bw._extract_receipt_pr_url(report_url, {"evidence": "no pr", "summary": "report only"}),
                "",
            )


if __name__ == "__main__":
    unittest.main()
