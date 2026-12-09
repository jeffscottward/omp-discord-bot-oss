#!/usr/bin/env python3
"""Tests for fm_agquota (card usage-antigravity-quota-groups)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import fm_agquota as q  # noqa: E402

# Shape of `agy -p /usage --output-format json` (antigravity CLI 1.5.14, 2026-11-22), descriptions shortened.
SAMPLE = {"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": [
    {"name": "Gemini Models", "description": "Models within this group: Gemini 4 Neon, ...", "buckets": [
        {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0,
         "reset_time": "2026-11-28T11:24:05Z"},
        {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h", "disabled": True,
         "remaining_fraction": 0.1265}]},
    {"name": "Claude and GPT models", "description": "Models within this group: Claude Opus 5.5, ...", "buckets": [
        {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.98996, "reset_time": "2026-11-30T01:01:31Z"},
        {"id": "3p-5h", "window": "5h", "remaining_fraction": 0.987, "reset_time": "2026-11-23T06:01:31Z"}]}]}}}
GEM_RESET = 1795865045000  # 2026-11-28T11:24:05Z


class T(unittest.TestCase):
    def test_model_group(self):
        self.assertEqual(q.model_group("antigravity-cli/claude-opus-5-5"), "3p")
        self.assertEqual(q.model_group("antigravity-cli/gpt-oss-120b-medium"), "3p")
        self.assertEqual(q.model_group("antigravity-cli/gemini-4-neon"), "gemini")
        self.assertEqual(q.model_group("antigravity-cli/gemini-pro-orchestrator"), "gemini")
        self.assertEqual(q.model_group(None), "all")
        self.assertEqual(q.model_group("m"), "all")

    def test_parse(self):
        gs = q.parse(SAMPLE)
        self.assertEqual([g["key"] for g in gs], ["gemini", "3p"])
        self.assertEqual(gs[0]["buckets"][0]["resetMs"], GEM_RESET)
        self.assertTrue(gs[0]["buckets"][1]["disabled"])
        self.assertEqual(gs[0]["buckets"][1]["resetMs"], 0)
        self.assertEqual(q.parse({}), [])
        self.assertEqual(q.parse({"command": {"data": {"groups": [{"name": "X", "buckets": [{"remaining_fraction": "?"}]}]}}}),
                         [{"key": "x", "name": "X", "buckets": []}])

    def test_exhausted(self):
        gs = q.parse(SAMPLE)
        until, why = q.exhausted(gs, "gemini", 0)
        self.assertEqual(until, GEM_RESET)
        self.assertIn("Gemini Models weekly", why)
        self.assertIsNone(q.exhausted(gs, "3p", 0))
        self.assertIsNone(q.exhausted(gs, "all", 0))
        self.assertIsNone(q.exhausted(None, "gemini", 0))
        # A disabled (not in force) bucket at 0 does not count; a reset in the past falls back to 1 h.
        gs[1]["buckets"][1].update(remaining=0, disabled=True)
        self.assertIsNone(q.exhausted(gs, "3p", 0))
        self.assertEqual(q.exhausted(gs, "gemini", GEM_RESET + 1)[0], GEM_RESET + 1 + 3_600_000)

    def test_pause_state(self):
        st = q.with_pause({"pausedUntilMs": 50, "why": "old", "okMs": 7}, "gemini", 100, "g", 1)
        self.assertEqual(st["groups"]["all"]["pausedUntilMs"], 50)  # legacy pause kept as 'all'
        self.assertNotIn("pausedUntilMs", st)
        self.assertEqual(st["okMs"], 7)
        self.assertEqual(q.pause_until(st, "gemini"), 100)
        self.assertEqual(q.pause_until(st, "3p"), 50)
        self.assertEqual(q.pause_until(st, "all"), 100)
        st = q.with_pause(st, "gemini", 80, "shorter", 2)  # never shortened
        self.assertEqual(st["groups"]["gemini"], {"pausedUntilMs": 100, "why": "g", "atMs": 1})
        self.assertEqual(q.pause_why(st, "gemini"), "g")
        self.assertEqual(q.pause_why(st, "3p"), "old")
        ok = q.with_ok(st, 9)
        self.assertEqual((ok["okMs"], ok["groups"]), (9, st["groups"]))

    def test_fetch_missing_cli(self):
        os.environ["FM_AGY_BIN"] = "/nonexistent/agy"
        try:
            self.assertIsNone(q.fetch(timeout=2))
        finally:
            del os.environ["FM_AGY_BIN"]

    def test_fetch_empty_success_is_a_failed_read(self):
        """Card agy-fleet-fallback (2026-11-25): the Mac's unauthenticated `agy` answers SUCCESS with an empty
        response, which parses to no groups. That must read as a failed read (None), so the pool with its own
        account tokens decides, not as 'this host has no Antigravity quota'."""
        import json
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            fake = os.path.join(d, "agy")
            with open(fake, "w") as f:
                f.write("#!/bin/sh\nprintf '%s' '" + json.dumps({"status": "SUCCESS", "response": "", "num_turns": 0}) + "'\n")
            os.chmod(fake, 0o755)
            os.environ["FM_AGY_BIN"] = fake
            try:
                self.assertIsNone(q.fetch(timeout=5))
            finally:
                del os.environ["FM_AGY_BIN"]

    def test_pool_reads_every_account(self):
        """Card agy-fleet-fallback (2026-11-25): a group is usable when at least ONE account has every in-force bucket
        above zero (OMP now routes around a drained account). When all accounts are dry, the pause names the bucket and
        the earliest reset of the pool. A pool read that fails falls back to the single-account CLI read."""
        full = [{"key": "3p", "name": "Claude and GPT models",
                 "buckets": [{"id": "3p-5h", "window": "5h", "remaining": 0.9, "resetMs": 1, "disabled": False},
                             {"id": "3p-weekly", "window": "weekly", "remaining": 0.5, "resetMs": 2, "disabled": False}]}]
        one_hourly_dry = [{"key": "3p", "name": "Claude and GPT models",
                           "buckets": [{"id": "3p-5h", "window": "5h", "remaining": 0.0, "resetMs": 77, "disabled": False},
                                       {"id": "3p-weekly", "window": "weekly", "remaining": 0.9, "resetMs": 2, "disabled": False}]}]
        seen = []
        orig = q.pool_accounts, q.account_groups, q.fetch, q.fetch_cli_pool
        try:
            q.pool_accounts = lambda db=None: [{"email": "a@x", "access": "t1", "refresh": "r1", "expires": 9e15},
                                               {"email": "b@x", "access": "t2", "refresh": "r2", "expires": 9e15}]
            # both accounts healthy -> lane open, each bucket reported
            q.account_groups = lambda a, t=20: full
            groups, who = q.pool_groups()
            self.assertEqual(len(groups), 1)
            self.assertEqual(sorted(b["bucketId"] for b in groups[0]["buckets"]), ["3p-5h", "3p-weekly"])
            self.assertIn("a@x", who)
            self.assertIsNone(q.exhausted(groups, "3p", 10))
            # one account's 5h bucket dry, the other healthy -> the group is usable (best account decides)
            seen.clear()
            q.account_groups = lambda a, t=20: (seen.append(a["email"]), full if a["email"] == "a@x" else one_hourly_dry)[1]
            groups, _ = q.pool_groups()
            self.assertEqual(seen, ["a@x", "b@x"])
            self.assertIsNone(q.exhausted(groups, "3p", 10))
            # both accounts dry -> paused, naming the bucket, with the earliest reset among the accounts
            later_dry = [{"key": "3p", "name": "Claude and GPT models",
                          "buckets": [{"id": "3p-5h", "window": "5h", "remaining": 0.0, "resetMs": 99, "disabled": False}]}]
            q.account_groups = lambda a, t=20: one_hourly_dry if a["email"] == "a@x" else later_dry
            ex = q.exhausted(q.pool_groups()[0], "3p", 10)
            self.assertIsNotNone(ex)
            self.assertEqual(ex[0], 77)
            self.assertIn("3p-5h", ex[1])
            # a failed pool read must not close the lane: fetch_pool falls back to the CLI read
            q.account_groups = lambda a, t=20: None
            q.fetch_cli_pool = lambda **kw: (None, "stubbed")
            q.fetch = lambda **kw: full
            self.assertEqual(q.fetch_pool(), full)
        finally:
            q.pool_accounts, q.account_groups, q.fetch, q.fetch_cli_pool = orig

    def test_pool_empty_without_db(self):
        self.assertEqual(q.pool_accounts("/nonexistent/agent.db"), [])
        self.assertEqual(q.pool_groups(["/nonexistent/agent.db"]), (None, "no pooled account"))

    def test_lane_models_and_active_model(self):
        """Card lane-auto-group-switch: the lane takes the first model whose quota group is open."""
        claude, gem = "antigravity-cli/claude-opus-5-5", "antigravity-cli/gemini-4-neon"
        conf = {"neonModel": gem, "neonModels": [claude, gem, claude, ""]}
        self.assertEqual(q.lane_models(conf), [claude, gem])
        self.assertEqual(q.lane_models({"neonModel": gem}), [gem])
        self.assertEqual(q.lane_models({"neonModel": gem, "neonModels": []}), [gem])
        self.assertEqual(q.lane_models({"neonModel": ""}), [])
        models, now = [claude, gem], 1_000
        self.assertEqual(q.active_model(models, {}, now), claude)  # both groups open: Claude first
        st = q.with_pause({}, "3p", 5_000, "3p-weekly used up", 0)
        self.assertEqual(q.active_model(models, st, now), gem)  # 3p exhausted -> Gemini
        self.assertEqual(q.lane_until(models, st), 0)  # the lane stays open
        st2 = q.with_pause(st, "gemini", 9_000, "gemini used up", 0)
        self.assertEqual(q.lane_until(models, st2), 5_000)  # both exhausted -> closed until the first reset
        self.assertEqual(q.active_model(models, st2, now), claude)  # the model whose group opens first
        self.assertEqual(q.active_model(models, st, 5_000), claude)  # reset passed -> back to Claude
        self.assertEqual(q.active_model([], st, now), None)
        # A job asking for a used-up group's model starts on the active model; other models stay as asked.
        self.assertEqual(q.start_model(claude, models, st, now), gem)
        self.assertEqual(q.start_model(gem, models, {}, now), gem)  # explicit choice with quota stays
        self.assertEqual(q.start_model("anthropic/claude-opus-5-5", models, st, now), "anthropic/claude-opus-5-5")
        self.assertIsNone(q.start_model(None, models, st, now))

    def test_ok_and_recheck_per_group(self):
        st = q.with_ok({}, 100, "gemini")
        self.assertEqual(q.ok_ms(st, "gemini"), 100)
        self.assertEqual(q.ok_ms(st, "3p"), 0)  # a Gemini probe never vouches for the Claude group
        self.assertEqual(q.ok_ms({"okMs": 50}, "3p"), 50)  # legacy file: top-level okMs
        st = q.with_recheck({"recheckMs": 7}, "3p", 200)
        self.assertEqual((q.recheck_ms(st, "3p"), q.recheck_ms(st, "gemini")), (200, 0))
        self.assertEqual(q.recheck_ms({"recheckMs": 7}, "gemini"), 7)


    def test_ag_account_dirs_filters_hex64_with_token(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            h1 = "a" * 64
            h2 = "b" * 64
            h3 = "c" * 64  # missing token file
            bad = "not-64-hex"
            for name, with_tok in [(h1, True), (h2, True), (h3, False), (bad, True)]:
                p = os.path.join(td, name, "antigravity-cli")
                os.makedirs(p, exist_ok=True)
                if with_tok:
                    open(os.path.join(p, "antigravity-oauth-token"), "w").close()
            dirs = q.ag_account_dirs(td)
            self.assertEqual(dirs, [os.path.join(td, h1), os.path.join(td, h2)])
            self.assertEqual(q.ag_account_dirs(os.path.join(td, "missing")), [])

    def test_fetch_cli_account_and_pool_match_usage_ts(self):
        import json
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            h1, h2 = "1" * 64, "2" * 64
            for h in (h1, h2):
                p = os.path.join(td, h, "antigravity-cli")
                os.makedirs(p, exist_ok=True)
                open(os.path.join(p, "antigravity-oauth-token"), "w").close()

            seen_envs = []

            def fake_run(cmd, **kw):
                env = kw.get("env") or {}
                home = env.get("HOME", "")
                seen_envs.append((cmd, env.get("DBUS_SESSION_BUS_ADDRESS"), os.path.realpath(os.path.join(home, ".gemini"))))
                target = os.path.realpath(os.path.join(home, ".gemini"))
                if target.endswith(h1):
                    # Account 1: Gemini 80%/90%, 3p exhausted resetting later
                    doc = {"command": {"data": {"groups": [
                        {"name": "Gemini Models", "buckets": [
                            {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.90, "reset_time": "2026-12-08T06:00:00Z"},
                            {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.80, "reset_time": "2026-12-02T02:00:00Z"},
                        ]},
                        {"name": "Claude and GPT models", "buckets": [
                            {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.0, "reset_time": "2026-12-07T05:00:00Z"},
                        ]},
                    ]}}}
                else:
                    # Account 2: Gemini 70%/92%, 3p exhausted resetting earlier
                    doc = {"command": {"data": {"groups": [
                        {"name": "Gemini Models", "buckets": [
                            {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.92, "reset_time": "2026-12-08T06:00:00Z"},
                            {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.70, "reset_time": "2026-12-02T01:00:00Z"},
                        ]},
                        {"name": "Claude and GPT models", "buckets": [
                            {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.0, "reset_time": "2026-12-02T22:00:00Z"},
                        ]},
                    ]}}}
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(doc), stderr="")

            groups, who = q.fetch_cli_pool(gemini_dir=td, agy="agy", run=fake_run)
            self.assertEqual(who, "2/2 agy accounts")
            self.assertEqual(len(seen_envs), 2)
            for cmd, dbus, real_gem in seen_envs:
                self.assertEqual(cmd, ["agy", "-p", "/usage", "--output-format", "json"])
                self.assertEqual(dbus, "unix:path=/nonexistent")
                self.assertTrue(real_gem.endswith(h1) or real_gem.endswith(h2))
            by_key = {g["key"]: g for g in groups}
            self.assertIn("gemini", by_key)
            self.assertIn("3p", by_key)
            # Gemini picks Account 1 (min bucket 0.80 > Account 2's 0.70)
            gem_bkts = {b["bucketId"]: b["remaining"] for b in by_key["gemini"]["buckets"]}
            self.assertAlmostEqual(gem_bkts["gemini-5h"], 0.80)
            # 3p picks Account 2 (earliest reset 2026-12-02T22:00:00Z)
            self.assertEqual(by_key["3p"]["buckets"][0]["resetMs"], q._iso_ms("2026-12-02T22:00:00Z"))

    def test_fetch_anthropic_and_live_usage(self):
        import json
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            h1 = "f" * 64
            os.makedirs(os.path.join(td, h1, "antigravity-cli"), exist_ok=True)
            open(os.path.join(td, h1, "antigravity-cli", "antigravity-oauth-token"), "w").close()

            def fake_run(cmd, **kw):
                if cmd[0] == "omp":
                    self.assertEqual(cmd, ["omp", "usage", "-p", "anthropic", "--json", "--redact"])
                    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"reports": [{"provider": "anthropic"}]}), stderr="")
                doc = {"command": {"data": {"groups": [
                    {"name": "Gemini Models", "buckets": [{"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.5, "reset_time": "2026-12-02T02:00:00Z"}]},
                ]}}}
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(doc), stderr="")

            res = q.fetch_live_usage(omp_bin="omp", agy="agy", gemini_dir=td, run=fake_run)
            self.assertEqual(res["antigravitySource"], "1/1 agy accounts")
            self.assertEqual(len(res["antigravity"]), 1)
            self.assertEqual(res["antigravity"][0]["key"], "gemini")
            self.assertEqual(res["anthropic"]["reports"][0]["provider"], "anthropic")


    def test_fetch_anthropic_empty_stdout_returns_none(self):
        import subprocess
        r_empty = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, stdout="   \n", stderr="")
        self.assertIsNone(q.fetch_anthropic_usage(omp_bin="omp", run=r_empty))

    def test_fetch_live_usage_fallback_does_not_repeat_cli_pool(self):
        import subprocess
        cli_calls = 0
        orig = q.fetch_cli_pool, q.pool_groups, q.fetch
        try:
            def stub_cli(**kw):
                nonlocal cli_calls
                cli_calls += 1
                return None, "no dirs"
            q.fetch_cli_pool = stub_cli
            q.pool_groups = lambda **kw: ([{"key": "3p", "name": "Claude and GPT models", "buckets": []}], "pool")
            q.fetch = lambda **kw: None
            r_anth = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, stdout='{"reports": []}', stderr="")
            res = q.fetch_live_usage(omp_bin="omp", run=r_anth)
            self.assertEqual(cli_calls, 1)
            self.assertEqual(res["antigravitySource"], "pool_groups")
            self.assertEqual(res["antigravity"][0]["key"], "3p")
        finally:
            q.fetch_cli_pool, q.pool_groups, q.fetch = orig


    def test_is_ag_disabled_error(self):
        self.assertEqual(q.ANTHROPIC_FALLBACK_MODEL, "anthropic/claude-opus-5-5")
        for msg in (
            "This service has been disabled in this account for violation of Terms of Service",
            '403 {"error":{"message":"This service has been disabled in this account for violation of Terms of Service"}}',
            "Error: account temporarily disabled",
            "Request rejected due to violation of Terms of Service",
        ):
            self.assertTrue(q.is_ag_disabled_error(msg, "antigravity-cli/gemini-4-neon"), msg)
            self.assertTrue(q.is_ag_disabled_error(msg, "google-antigravity/gemini-4-neon"), msg)
            self.assertTrue(q.is_ag_disabled_error(msg, "antigravity-cli"), msg)
            self.assertFalse(q.is_ag_disabled_error(msg, "anthropic/claude-opus-5-5"), msg)
            self.assertFalse(q.is_ag_disabled_error(msg, "venice/zai-org-glm-5-2"), msg)
            self.assertFalse(q.is_ag_disabled_error(msg, None), msg)
            self.assertFalse(q.is_ag_disabled_error(msg, ""), msg)
        for non_match in (
            "",
            "Antigravity CLI requires sign-in. Run /login antigravity-cli.",
            "429 RESOURCE_EXHAUSTED",
            "503 Service Unavailable",
        ):
            self.assertFalse(q.is_ag_disabled_error(non_match, "antigravity-cli/gemini-4-neon"), non_match)


if __name__ == "__main__":
    unittest.main()
