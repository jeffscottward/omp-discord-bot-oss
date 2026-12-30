#!/usr/bin/env python3
"""e2e fixtures for orphaned follow-up PRs (card orphan-followup-pr-heal). Run: python3 scripts/test_mc_orphans.py"""
import json, os, shutil, subprocess, sys, tempfile, time, unittest
from unittest import mock

KIT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "kit", "bin")
sys.path.insert(0, KIT)
# Card prguard-harness-gate: no test reads the live ask record of the bot or a live PR (a set MC_PRGUARD_GH turns the PR reads off).
os.environ["MC_BOT_STATE_DIR"] = tempfile.mkdtemp(prefix="orphans-bot-state-")
os.environ["MC_PRGUARD_GH"] = os.devnull
import mc_orphans as O  # noqa: E402

PR220 = {  # the incident receipt (vertex-no-unknown-status, 2026-11-13), shortened
    "summary": "Part B: CI guard merged and active in CI (PR #219, 88bdc9c1). NOT merged: follow-up PR #220 (reviewed, CI was running; its merge-pr run is stopped).",
    "evidence": ["PR https://github.com/owner/vertex-research-public/pull/219 merged 88bdc9c1 (CI guard, not deployed); "
                 "PR https://github.com/owner/vertex-research-public/pull/220 open, not merged"],
}
REPO = "owner/vertex-research-public"


class Parse(unittest.TestCase):
    def test_pr220(self):
        self.assertEqual(O.promised_prs(PR220["summary"], PR220["evidence"]), [(REPO, "220")])

    def test_merged_only(self):
        self.assertEqual(O.promised_prs("PR https://github.com/a/b/pull/5 merged abc; deployed", []), [])

    def test_bare_without_repo(self):
        self.assertEqual(O.promised_prs("follow-up PR #9 open", []), [])

    def test_gitlab_mr(self):
        self.assertEqual(O.promised_prs("MR https://gitlab.com/owner/x/-/merge_requests/4 still open", []),
                         [("gitlabcom:owner/x", "4")])
        self.assertEqual(O.promised_prs("MR https://omarchy-rig.example-tailnet.ts.net:8446/owner/y/-/merge_requests/7 still open", []), [("gitlab:owner/y", "7")])

    def test_named_gitlab_mr(self):
        self.assertEqual(O.promised_prs("ibkr-monitor MR 5 still open, merges via merge-pr", []),
                         [("gitlab:owner/ibkr-monitor", "5")])
        self.assertEqual(O.promised_prs("ibkr-monitor MR 5 merged 263cbaf0", []), [])

    def test_negated_promises(self):
        for t in ("No follow-up PR needed.", "Deployed live at 12:00; no follow-up job needed.",
                  "Merged; CI will deploy on the next tag (already tagged, live 1.4.2)."):
            self.assertEqual(O.later_promises(t), [], t)
        self.assertEqual(O.later_promises("Not deployed yet: ships with the next deploy."), ["Not deployed yet"])
        self.assertEqual(O.promised_prs("follow-up MR !12 open", []), [])

    def test_own_repo(self):
        self.assertTrue(O.own_repo(REPO))
        self.assertFalse(O.own_repo("can1357/oh-my-pi"))


    def test_review_cases(self):
        u = "https://github.com/owner/foo/pull/12"
        self.assertEqual(O.promised_prs(f"Merged https://github.com/owner/foo/pull/5; follow-up PR #12 open in bar.", []), [])
        own = [{"id": "x", "s": "running", "n": u.replace("owner", "owner")}]
        self.assertEqual([i["id"] for i in O.owning_cards(own, "owner/foo", "12")], ["x"])

    def test_followup_card_and_owning_cards_separation(self):
        u = "https://github.com/owner/foo/pull/12"
        for st in ("done", "partial"):
            items = [{"id": "orphan-pr-foo-12", "s": st, "l": u}]
            self.assertEqual([i["id"] for i in O.owning_cards(items, "owner/foo", "12", exclude=("orphan-pr-foo-12",))], [])
            self.assertEqual(O.followup_card(items, "owner/foo", "12")["id"], "orphan-pr-foo-12")
        # Active non-done owner wins even when done cid precedes it in items.
        items_mixed = [
            {"id": "orphan-pr-foo-12", "s": "done", "l": u},
            {"id": "other-active", "s": "running", "l": u},
        ]
        self.assertEqual([i["id"] for i in O.owning_cards(items_mixed, "owner/foo", "12", exclude=("other-src",))], ["other-active"])
        self.assertEqual([i["id"] for i in O.owning_cards(items_mixed, "owner/foo", "12", exclude=("orphan-pr-foo-12",))], ["other-active"])

    def test_ensure_card_self_dedupe_done_cid_and_write_after_add(self):
        u = "https://github.com/owner/foo/pull/12"
        cid = "orphan-pr-foo-12"
        with tempfile.TemporaryDirectory(prefix="orphan-unit-") as td:
            tpath = os.path.join(td, cid + "-task.md")
            open(tpath, "w").write("SENTINEL-TASK")
            logs = []
            # Failing sentinel binary: must not be called when deduped.
            bad_mc = "/nonexistent-mc-must-not-run"
            # 1) source == cid alone (done and partial) -> (None, False), no mc call, task untouched
            for st in ("done", "partial"):
                items = [{"id": cid, "s": st, "l": u}]
                self.assertEqual(O.ensure_card(bad_mc, items, "owner/foo", "12", cid, "infra", "why", td, log=logs.append), (None, False))
                self.assertEqual(open(tpath).read(), "SENTINEL-TASK")
            # 2) source != cid when cid is done alone -> (None, False), never leaks done cid
            items_done = [{"id": cid, "s": "done", "l": u}]
            self.assertEqual(O.ensure_card(bad_mc, items_done, "owner/foo", "12", "other-src", "infra", "why", td, log=logs.append), (None, False))
            self.assertEqual(open(tpath).read(), "SENTINEL-TASK")
            # 3) done cid precedes active owner -> returns active owner for both source == cid and source != cid
            items_mixed = [{"id": cid, "s": "done", "l": u}, {"id": "other-active", "s": "planned", "l": u}]
            self.assertEqual(O.ensure_card(bad_mc, items_mixed, "owner/foo", "12", cid, "infra", "why", td, log=logs.append), ("other-active", False))
            self.assertEqual(O.ensure_card(bad_mc, items_mixed, "owner/foo", "12", "other-src", "infra", "why", td, log=logs.append), ("other-active", False))
            self.assertEqual(logs, [])
            # 4) Write-after-mc-add inversion on stale-snapshot race (mc add fails): sentinel task untouched
            fail_mc = os.path.join(td, "fail-mc")
            open(fail_mc, "w").write("#!/bin/sh\necho 'id exists: " + cid + "' >&2\nexit 1\n")
            os.chmod(fail_mc, 0o755)
            self.assertEqual(O.ensure_card(fail_mc, [], "owner/foo", "12", "stale-src", "infra", "why", td, log=logs.append), (None, False))
            self.assertEqual(open(tpath).read(), "SENTINEL-TASK")
            self.assertTrue(any("mc add FAILED" in m for m in logs))
            # 5) Same write-after-mc-add inversion for ensure_promise_card
            pcid = O.promise_card_id("stale-promise")
            ptpath = os.path.join(td, pcid + "-task.md")
            open(ptpath, "w").write("SENTINEL-PROMISE")
            logs.clear()
            self.assertEqual(O.ensure_promise_card(fail_mc, [], "stale-promise", ["will deploy"], "will deploy", "infra", td, log=logs.append), (None, False))
            self.assertEqual(open(ptpath).read(), "SENTINEL-PROMISE")
            self.assertTrue(any("mc add FAILED" in m for m in logs))


class BlockedSource(unittest.TestCase):
    """A source card whose blockedBy is still open owns its PR (incident: openbb-iv-history-caveat, PR #411)."""

    def test_skip_blocked(self):
        import importlib.machinery, importlib.util
        d = tempfile.mkdtemp(prefix="orphan-blocked-")
        os.makedirs(os.path.join(d, "receipts"))
        os.environ["MC_ITEMS"] = os.path.join(d, "items.json")
        os.environ["MC_PRWATCH_RUNNING"] = os.path.join(d, "running.json")
        ld = importlib.machinery.SourceFileLoader("mc_orphanheal_t", os.path.join(KIT, "mc-orphanheal"))
        H = importlib.util.module_from_spec(importlib.util.spec_from_loader(ld.name, ld)); ld.exec_module(H)
        now = time.time() * 1000
        url = f"https://github.com/{REPO}/pull/411"
        rc = {"card": "src", "result": "done", "tsMs": now, "summary": f"PR {url} open, not merged", "evidence": []}
        json.dump(rc, open(os.path.join(d, "receipts", "src.json"), "w"))
        gate = {"id": "gate", "s": "waiting"}
        src = {"id": "src", "s": "partial", "l": url, "blockedBy": ["gate"]}
        self.assertEqual(H.candidates([src, gate], now), [])
        src["blockedBy"] = "gate"  # string form too
        self.assertEqual(H.candidates([src, gate], now), [])
        gate["s"] = "done"  # gate cleared: the PR is an orphan again
        self.assertEqual([c[2] for c in H.candidates([src, gate], now)], ["src"])


class E2E(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="orphan-e2e-")
        os.makedirs(os.path.join(self.d, "receipts"))
        self.items = os.path.join(self.d, "items.json")
        now = int(time.time() * 1000)
        items = [
            {"id": "vertex-no-unknown-status", "t": "x", "area": "vertex", "s": "done", "stack": "vertex", "job": "wB:gone"},
            {"id": "e2e-own-open", "t": "y", "area": "mc", "s": "done", "l": "https://github.com/owner/omp-discord-bot/pull/77"},
            {"id": "e2e-owned", "t": "z", "area": "mc", "s": "done", "l": "https://github.com/owner/omp-discord-bot/pull/78"},
            {"id": "e2e-owner-card", "t": "finish 78", "area": "mc", "s": "running", "n": "https://github.com/owner/omp-discord-bot/pull/78"},
            {"id": "e2e-merged", "t": "m", "area": "mc", "s": "done", "l": "https://github.com/owner/omp-discord-bot/pull/79"},
            {"id": "e2e-adr", "t": "Example Org OS: tool", "area": "example org", "s": "done", "n": "Proposed ADR in PR #16, CI green, not merged",
             "l": "https://github.com/ExampleOrgAltAI/example-org-os/pull/16"},
            {"id": "e2e-foreign", "t": "f", "area": "mc", "s": "done", "l": "https://github.com/can1357/oh-my-pi/pull/1"},
        ]
        json.dump({"items": items}, open(self.items, "w"))
        json.dump({"card": "vertex-no-unknown-status", "result": "done", "tsMs": now, "ts": "2026-11-13", **PR220},
                  open(os.path.join(self.d, "receipts", "vertex-no-unknown-status.json"), "w"))
        self.gh = os.path.join(self.d, "gh.json")
        json.dump({f"{REPO}#220": "OPEN", "owner/omp-discord-bot#77": "OPEN", "owner/omp-discord-bot#78": "OPEN",
                   "owner/omp-discord-bot#79": "MERGED", "can1357/oh-my-pi#1": "OPEN",
                   "ExampleOrgAltAI/example-org-os#16": {"state": "OPEN", "title": "docs: propose Langfuse for agent observability"}}, open(self.gh, "w"))
        json.dump({"generated": "2026-11-19T00:00:00+00:00", "jobs": []}, open(os.path.join(self.d, "running.json"), "w"))
        self.env = {**os.environ, "MC_ITEMS": self.items, "MC_ORPHAN_GH": self.gh, "MC_ORPHAN_LOG": os.path.join(self.d, "log"),
                    "MC_ORPHAN_STATE": os.path.join(self.d, "state.json"), "MC_BIN": os.path.join(KIT, "mc"),
                    "MC_PRWATCH_RUNNING": os.path.join(self.d, "running.json"), "MC_ORPHAN_POST_URL": "off", "HERDR_PANE_ID": "", "OMP_GATE_RUN": "",
                    "MC_ORPHAN_SWEEP": os.path.join(self.d, "sweep.json")}
        json.dump([], open(self.env["MC_ORPHAN_SWEEP"], "w"))  # the open-PR sweep never calls gh in tests

    def ids(self):
        return {i["id"]: i for i in json.load(open(self.items))["items"]}

    def run_heal(self):
        return subprocess.run([os.path.join(KIT, "mc-orphanheal")], env=self.env, capture_output=True, text=True, timeout=60)

    def test_scan_once_and_dedupe(self):
        r = self.run_heal()
        self.assertEqual(r.returncode, 0, r.stderr)
        ids = self.ids()
        c220 = ids.get("orphan-pr-vertex-research-public-220")
        self.assertIsNotNone(c220, r.stdout)
        self.assertEqual(c220["s"], "planned")
        self.assertEqual(c220["l"], f"https://github.com/{REPO}/pull/220")
        self.assertEqual(c220.get("stack"), "vertex")
        self.assertIn("## Acceptance check", open(c220["task"]).read())
        self.assertIn("orphan-pr-omp-discord-bot-77", ids)
        self.assertNotIn("orphan-pr-omp-discord-bot-78", ids)  # owned by a running card
        self.assertNotIn("orphan-pr-omp-discord-bot-79", ids)  # merged
        self.assertNotIn("orphan-pr-oh-my-pi-1", ids)  # not our repo
        adr = ids["orphan-pr-example-org-os-16"]  # a proposal waits on the owner: backlog + owner, never planned
        self.assertEqual(adr["s"], "backlog")
        self.assertIn(adr.get("owner"), (True, "1", 1, "true"))  # the values mc-autogrind skips
        self.assertEqual(c220.get("owner"), None)
        n = len(ids)
        r2 = self.run_heal()
        self.assertIn("0 new card", r2.stdout)
        self.assertEqual(len(self.ids()), n)

    def test_promise_without_pr(self):
        now = int(time.time() * 1000)
        json.dump({"card": "e2e-merged", "result": "done", "tsMs": now, "ts": "2026-11-19",
                   "summary": "PR merged. Not deployed yet: web fix ships with next deploy.", "evidence": []},
                  open(os.path.join(self.d, "receipts", "e2e-merged.json"), "w"))
        self.run_heal(); self.run_heal()
        ids = self.ids()
        self.assertEqual(ids["orphan-promise-e2e-merged"]["s"], "planned")
        self.assertEqual(sum(1 for i in ids if i.startswith("orphan-promise-")), 1)

    def test_old_promise_no_card(self):
        old = int(time.time() * 1000) - 5 * 86400_000
        json.dump({"card": "e2e-merged", "result": "done", "tsMs": old, "ts": "2026-11-06",
                   "summary": "PR merged. Not deployed yet: web fix ships with next deploy.", "evidence": []},
                  open(os.path.join(self.d, "receipts", "e2e-merged.json"), "w"))
        self.run_heal()
        self.assertNotIn("orphan-promise-e2e-merged", self.ids())

    def test_live_job_owns(self):
        d = json.load(open(self.items))
        d["items"][0]["s"] = "running"; d["items"][0]["job"] = "wB:p1"
        json.dump(d, open(self.items, "w"))
        from datetime import datetime, timezone
        json.dump({"generated": datetime.now(timezone.utc).isoformat(), "jobs": [{"id": "wB:p1", "status": "working"}]},
                  open(self.env["MC_PRWATCH_RUNNING"], "w"))
        self.run_heal()
        self.assertNotIn("orphan-pr-vertex-research-public-220", self.ids())

    def test_live_claim_owns_partial_card(self):
        """MR !306 (2026-12-23): a Discord run took over an ended pane job, so `job` was empty while it held the branch claim."""
        env_coord = os.path.join(self.d, "coord.json")
        self.env["MC_COORD"] = env_coord
        now = int(time.time() * 1000)
        old = now - 31 * 60_000
        d = json.load(open(self.items))
        own = next(i for i in d["items"] if i["id"] == "e2e-own-open")
        own["s"] = "partial"
        json.dump(d, open(self.items, "w"))
        rcpt = os.path.join(self.d, "receipts", "e2e-own-open.json")
        orphan = "orphan-pr-omp-discord-bot-77"

        def coord(card, ts, status_ts=None):
            st = {card: {"line": "CI running", "ts": status_ts, "pane": ""}} if status_ts else {}
            json.dump({"claims": [{"resource": "branch:omp-discord-bot:ws/x", "card": card, "pane": "wB:p1", "ts": ts, "renewed": ts}],
                       "status": st, "waits": []}, open(env_coord, "w"))

        json.dump({"card": "e2e-own-open", "result": "blocked", "tsMs": old - 1, "summary": "waits", "q": "x"}, open(rcpt, "w"))
        coord("e2e-own-open", now)  # fresh claim, older blocked receipt
        self.run_heal()
        self.assertNotIn(orphan, self.ids())
        coord("e2e-own-open", old, now)  # old claim, fresh board status
        self.run_heal()
        self.assertNotIn(orphan, self.ids())
        coord("e2e-merged", old, None)  # the claim was deleted (its old pane closed), the status stays
        c = json.load(open(env_coord)); c["status"] = {"e2e-own-open": {"line": "CI", "ts": now, "pane": ""}}
        json.dump(c, open(env_coord, "w"))
        self.run_heal()
        self.assertNotIn(orphan, self.ids())
        for case, setup in (("another card's claim", lambda: coord("e2e-merged", now)),
                            ("expired claim", lambda: coord("e2e-own-open", old)),
                            ("bad claim row", lambda: coord("e2e-own-open", "abc"))):
            with self.subTest(case):
                json.dump(d, open(self.items, "w"))
                setup()
                self.run_heal()
                self.assertIn(orphan, self.ids())
        with self.subTest("receipt after the claim"):
            json.dump(d, open(self.items, "w"))
            coord("e2e-own-open", now - 60_000)
            json.dump({"card": "e2e-own-open", "result": "blocked", "tsMs": now, "summary": "waits", "q": "x"}, open(rcpt, "w"))
            self.run_heal()
            self.assertIn(orphan, self.ids())
        with self.subTest("done card with a leftover claim"):
            own["s"] = "done"
            json.dump(d, open(self.items, "w"))
            coord("e2e-own-open", now)
            os.unlink(rcpt)
            self.run_heal()
            self.assertIn(orphan, self.ids())

    def mc(self, *args):
        return subprocess.run([os.path.join(KIT, "mc"), *args], env=self.env, capture_output=True, text=True, timeout=60)

    def test_receipt_autocreates_followup(self):
        r = self.mc("receipt", "e2e-merged", "done", PR220["summary"], "--evidence", PR220["evidence"][0],
                    "--verified", "tests", "--evidence", "tests ok", "--flow", "short", "--decisions-none")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("orphan-pr-vertex-research-public-220", r.stderr)
        rc = json.load(open(os.path.join(self.d, "receipts", "e2e-merged.json")))
        self.assertEqual(rc["followup"], ["orphan-pr-vertex-research-public-220"])
        self.assertEqual(self.ids()["orphan-pr-vertex-research-public-220"]["s"], "planned")

    def test_receipt_merged_pr_no_card(self):
        r = self.mc("receipt", "e2e-merged", "done", "Merged https://github.com/owner/omp-discord-bot/pull/79, no follow-up needed.",
                    "--verified", "tests", "--evidence", "tests ok", "--flow", "short", "--decisions-none")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("orphan-pr-omp-discord-bot-79", self.ids())

    def test_refused_receipt_makes_no_card(self):
        r = self.mc("receipt", "e2e-merged", "done", PR220["summary"], "--evidence", PR220["evidence"][0], "--flow", "short")
        self.assertNotEqual(r.returncode, 0)  # no --verified: refused
        self.assertNotIn("orphan-pr-vertex-research-public-220", self.ids())

    def test_followup_flag_respected_by_tick(self):
        r = self.mc("receipt", "vertex-no-unknown-status", "done", PR220["summary"], "--evidence", PR220["evidence"][0],
                    "--followup", "e2e-owner-card", "--verified", "tests", "--evidence", "tests ok", "--flow", "short", "--decisions-none")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.run_heal()
        self.assertNotIn("orphan-pr-vertex-research-public-220", self.ids())

    def test_followup_flag_respected_for_card_link(self):
        r = self.mc("receipt", "e2e-own-open", "done", "PR https://github.com/owner/omp-discord-bot/pull/77 still open",
                    "--followup", "e2e-owner-card", "--verified", "tests", "--evidence", "tests ok", "--flow", "short", "--decisions-none")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.run_heal()
        self.assertNotIn("orphan-pr-omp-discord-bot-77", self.ids())

    def test_receipt_followup_flag(self):
        r = self.mc("receipt", "e2e-merged", "done", PR220["summary"], "--followup", "e2e-nope", "--verified", "tests",
                    "--evidence", "tests ok", "--flow", "short", "--decisions-none")
        self.assertNotEqual(r.returncode, 0)
        r = self.mc("receipt", "e2e-merged", "done", PR220["summary"], "--followup", "e2e-owner-card", "--verified", "tests",
                    "--evidence", "tests ok", "--flow", "short", "--decisions-none")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("orphan-pr-vertex-research-public-220", self.ids())

    def test_self_dedupe_done_and_partial_no_errors_or_api(self):
        from datetime import datetime, timezone
        import importlib.machinery, importlib.util
        u407 = f"https://github.com/{REPO}/pull/407"
        u410 = f"https://github.com/{REPO}/pull/410"
        c407 = "orphan-pr-vertex-research-public-407"
        c410 = "orphan-pr-vertex-research-public-410"
        d = json.load(open(self.items))
        d["items"].extend([
            {"id": c407, "t": "Finish PR #407", "area": "vertex", "s": "done", "l": u407},
            {"id": c410, "t": "Finish PR #410", "area": "vertex", "s": "partial", "job": "wB:gone", "l": u410},
        ])
        json.dump(d, open(self.items, "w"))
        # Fresh running.json timestamp so job_live() returns False for partial card c410 (no vacuous pass).
        json.dump({"generated": datetime.now(timezone.utc).isoformat(), "jobs": []},
                  open(self.env["MC_PRWATCH_RUNNING"], "w"))
        gh = json.load(open(self.gh))
        gh[f"{REPO}#407"] = "OPEN"
        gh[f"{REPO}#410"] = "OPEN"
        json.dump(gh, open(self.gh, "w"))
        tdir = os.path.join(self.d, "tasks")
        os.makedirs(tdir, exist_ok=True)
        t407 = os.path.join(tdir, c407 + "-task.md")
        t410 = os.path.join(tdir, c410 + "-task.md")
        open(t407, "w").write("SENTINEL-407")
        open(t410, "w").write("SENTINEL-410")
        # Confirm candidates() genuinely emits both c407 (done) and c410 (partial, dead job).
        keys = ("MC_ITEMS", "MC_PRWATCH_RUNNING", "MC_ORPHAN_GH", "MC_ORPHAN_LOG", "MC_ORPHAN_STATE",
                "MC_ORPHAN_POST_URL", "MC_BIN", "HERDR_PANE_ID", "OMP_GATE_RUN", "MC_ORPHAN_SWEEP")
        old_env = {k: os.environ.get(k) for k in keys}
        for k in keys:
            os.environ[k] = self.env[k]
        try:
            ld = importlib.machinery.SourceFileLoader("mc_orphanheal_self_t", os.path.join(KIT, "mc-orphanheal"))
            H = importlib.util.module_from_spec(importlib.util.spec_from_loader(ld.name, ld)); ld.exec_module(H)
            cands = H.candidates(json.load(open(self.items))["items"], time.time() * 1000)
            self.assertIn(c407, [c[2] for c in cands])
            self.assertIn(c410, [c[2] for c in cands])
            # Verify pr_state is never called for already-existing orphan-pr cards.
            import contextlib, io
            pr_calls = []
            orig_pr_state = H.O.pr_state
            H.O.pr_state = lambda r, n, *a, **kw: (pr_calls.append((r, n)), orig_pr_state(r, n, *a, **kw))[1]
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    H.main()
            finally:
                H.O.pr_state = orig_pr_state
            self.assertNotIn((REPO, "407"), pr_calls)
            self.assertNotIn((REPO, "410"), pr_calls)
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        # Subprocess E2E run: 0 new cards on second pass, 0 mc add FAILED lines, sentinel task files untouched.
        before_n = len(self.ids())
        r = self.run_heal()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(self.ids()), before_n)
        log_text = open(self.env["MC_ORPHAN_LOG"]).read() if os.path.exists(self.env["MC_ORPHAN_LOG"]) else ""
        self.assertNotIn("mc add FAILED", log_text)
        self.assertEqual(open(t407).read(), "SENTINEL-407")
        self.assertEqual(open(t410).read(), "SENTINEL-410")

    def test_receipt_self_dedupe_and_done_cid_no_followup_leak(self):
        u407 = f"https://github.com/{REPO}/pull/407"
        c407 = "orphan-pr-vertex-research-public-407"
        d = json.load(open(self.items))
        d["items"].append({"id": c407, "t": "Finish PR #407", "area": "vertex", "s": "done", "l": u407})
        json.dump(d, open(self.items, "w"))
        gh = json.load(open(self.gh))
        gh[f"{REPO}#407"] = "OPEN"
        json.dump(gh, open(self.gh, "w"))
        tdir = os.path.join(self.d, "tasks")
        os.makedirs(tdir, exist_ok=True)
        t407 = os.path.join(tdir, c407 + "-task.md")
        open(t407, "w").write("SENTINEL-407")
        # 1) Done receipt on orphan-pr-* itself while its own PR is open: refused since card pr-lifecycle-guard (owner
        #    hard rule 2026-11-25; before, it was accepted and the PR lost its owner). No receipt, no card, task untouched.
        r1 = self.mc("receipt", c407, "done", f"PR {u407} still open pending merge",
                     "--verified", "tests", "--evidence", "tests ok", "--flow", "short", "--decisions-none")
        self.assertNotEqual(r1.returncode, 0, r1.stdout)
        self.assertIn("still OPEN", r1.stderr)
        self.assertNotIn("mc add FAILED", r1.stdout + r1.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.d, "receipts", c407 + ".json")))
        self.assertEqual(open(t407).read(), "SENTINEL-407")
        # 2) Receipt on another card mentioning open PR whose orphan-pr-* card is already done: no done-card followup leak.
        r2 = self.mc("receipt", "e2e-merged", "done", f"PR {u407} still open pending merge",
                     "--verified", "tests", "--evidence", "tests ok", "--flow", "short", "--decisions-none")
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertNotIn("mc add FAILED", r2.stdout + r2.stderr)
        rc2 = json.load(open(os.path.join(self.d, "receipts", "e2e-merged.json")))
        self.assertNotIn("followup", rc2)
        self.assertEqual(open(t407).read(), "SENTINEL-407")

    def test_open_pr_sweep_digest_card(self):
        """card safo-pr-card-sweep: open PRs with no live card land on ONE digest card; a 'Card:' line owns a PR."""
        gh = "https://github.com/owner/omp-discord-bot/pull/"
        prs = [{"repo": "owner/omp-discord-bot", "num": "78", "url": gh + "78", "title": "owned by URL", "body": ""},
               {"repo": "owner/omp-discord-bot", "num": "90", "url": gh + "90", "title": "hidden", "body": "x"},
               {"repo": "owner/omp-discord-bot", "num": "91", "url": gh + "91", "title": "card line",
                "body": "Does a thing.\n\nCard: e2e-owner-card\n"},
               {"repo": "owner/omp-discord-bot", "num": "92", "url": gh + "92", "title": "done card", "body": "**Card:** `e2e-merged`"},
               {"repo": "can1357/oh-my-pi", "num": "5", "url": "https://github.com/can1357/oh-my-pi/pull/5", "title": "upstream", "body": ""}]
        json.dump(prs, open(self.env["MC_ORPHAN_SWEEP"], "w"))
        self.env["MC_ORPHAN_SWEEP_HOURS"] = "0"
        r = self.run_heal()
        self.assertEqual(r.returncode, 0, r.stderr)
        ids = self.ids()
        card = ids["pr-sweep-unowned"]
        self.assertEqual(card["s"], "backlog")
        self.assertIn("3 open PR/MR(s)", card["n"])
        dig = open(os.path.join(self.d, "pr-sweep.md")).read()
        self.assertIn(gh + "90", dig); self.assertIn(gh + "92", dig); self.assertIn("Upstream repos", dig)
        self.assertNotIn(gh + "78", dig); self.assertNotIn(gh + "91", dig)
        self.assertIn("## Acceptance check", open(card["task"]).read())
        self.assertEqual(ids["e2e-owner-card"].get("l"), gh + "91")  # its Card: line gives the live card its PR link
        # same list again: no write; empty list: the digest card closes
        n = card["n"]; self.run_heal(); self.assertEqual(self.ids()["pr-sweep-unowned"]["n"], n)
        json.dump([], open(self.env["MC_ORPHAN_SWEEP"], "w"))
        self.run_heal()
        self.assertEqual(self.ids()["pr-sweep-unowned"]["s"], "done")
        # a new hidden PR reopens the done digest card with the new count
        json.dump(prs[1:2], open(self.env["MC_ORPHAN_SWEEP"], "w"))
        self.run_heal()
        c = self.ids()["pr-sweep-unowned"]
        self.assertEqual(c["s"], "backlog"); self.assertIn("1 open PR/MR(s)", c["n"])
        # the list changes while the card is open: the note follows
        json.dump(prs[1:2] + prs[4:5], open(self.env["MC_ORPHAN_SWEEP"], "w"))
        self.run_heal()
        self.assertIn("2 open PR/MR(s)", self.ids()["pr-sweep-unowned"]["n"])

    def test_card_line_sets_pr_link(self):
        d = json.load(open(self.items))
        d["items"].append({"id": "e2e-live", "t": "live", "area": "mc", "s": "running"})
        json.dump(d, open(self.items, "w"))
        url = "https://github.com/owner/omp-discord-bot/pull/93"
        json.dump([{"repo": "owner/omp-discord-bot", "num": "93", "url": url, "title": "t", "body": "Card: e2e-live"}],
                  open(self.env["MC_ORPHAN_SWEEP"], "w"))
        self.env["MC_ORPHAN_SWEEP_HOURS"] = "0"
        self.run_heal()
        ids = self.ids()
        self.assertEqual(ids["e2e-live"].get("l"), url)
        self.assertNotIn("pr-sweep-unowned", ids)

    def test_live_claim_owns_pr(self):
        """card orphan-sweep-skip-live-claims: a live claim owns the PR and sets an empty link; a done card's claim does not."""
        gh = "https://github.com/owner/omp-discord-bot/pull/"
        d = json.load(open(self.items))
        d["items"] += [{"id": "e2e-claim-pr", "t": "a", "area": "mc", "s": "running"},
                       {"id": "e2e-claim-branch", "t": "b", "area": "mc", "s": "running", "l": gh + "1"},
                       {"id": "e2e-claim-old", "t": "c", "area": "mc", "s": "running"},
                       {"id": "e2e-claim-review", "t": "e", "area": "mc", "s": "running", "n": gh + "96 is open"},
                       {"id": "pr-sweep-unowned", "t": "d", "area": "mc", "s": "running", "l": "x"}]
        json.dump(d, open(self.items, "w"))
        now = int(time.time() * 1000)
        row = lambda res, card, ts=now: {"resource": res, "card": card, "pane": "", "ts": ts, "renewed": ts}  # noqa: E731
        json.dump({"claims": [row("pr:omp-discord-bot#90", "e2e-claim-pr"), row("branch:omp-discord-bot:ws/b", "e2e-claim-branch"),
                              row("pr:omp-discord-bot#92", "e2e-merged"),  # done card
                              row("pr:omp-discord-bot#93", "e2e-claim-old", now - 3 * 3600_000),  # no sign of life for 3 h
                              row("pr:omp-discord-bot#95", "e2e-claim-review"),  # its own PR is #96
                              row("pr:omp-discord-bot#94", "pr-sweep-unowned")], "status": {}, "waits": []},
                  open(os.path.join(self.d, "coord.json"), "w"))
        json.dump([{"repo": "owner/omp-discord-bot", "num": str(n), "url": gh + str(n), "title": "t", "body": "", "head": h}
                   for n, h in ((90, "ws/a"), (91, "ws/b"), (92, "ws/c"), (93, "ws/d"), (94, "ws/e"), (95, "ws/f"), (96, "ws/g"))],
                  open(self.env["MC_ORPHAN_SWEEP"], "w"))
        self.env.update(MC_ORPHAN_SWEEP_HOURS="0", MC_COORD=os.path.join(self.d, "coord.json"), HOME=self.d)  # HOME: no real checkouts
        r = self.run_heal()
        self.assertEqual(r.returncode, 0, r.stderr)
        dig = open(os.path.join(self.d, "pr-sweep.md")).read()
        self.assertEqual([n for n in range(90, 97) if gh + str(n) in dig], [92, 93, 94])
        ids = self.ids()
        self.assertEqual(ids["e2e-claim-pr"].get("l"), gh + "90")
        self.assertEqual(ids["e2e-claim-branch"]["l"], gh + "1")  # a filled link stays
        self.assertFalse(ids["e2e-claim-review"].get("l"))
        self.assertFalse(ids["e2e-claim-old"].get("l")); self.assertFalse(ids["e2e-merged"]["l"].endswith("/92"))

    def test_claims_unreadable_keeps_digest(self):
        json.dump([{"repo": "a/b", "num": "1", "url": "https://github.com/a/b/pull/1", "title": "t", "body": "", "head": ""}],
                  open(self.env["MC_ORPHAN_SWEEP"], "w"))
        self.env.update(MC_ORPHAN_SWEEP_HOURS="0", MC_BIN="/bin/false")
        r = self.run_heal()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("live claims failed", open(self.env["MC_ORPHAN_LOG"]).read())
        self.assertFalse(os.path.exists(os.path.join(self.d, "pr-sweep.md")))
        bad = os.path.join(self.d, "coord.json")  # mc reads a damaged claims file as "no claims"
        open(bad, "w").write("{")
        self.env.update(MC_BIN=os.path.join(KIT, "mc"), MC_COORD=bad)
        self.run_heal()
        self.assertEqual(open(self.env["MC_ORPHAN_LOG"]).read().count("live claims failed"), 2)
        self.assertFalse(os.path.exists(os.path.join(self.d, "pr-sweep.md")))

    def test_sweep_source_error_keeps_digest(self):
        self.env["MC_ORPHAN_SWEEP"] = os.path.join(self.d, "missing.json")
        self.env["MC_ORPHAN_SWEEP_HOURS"] = "0"
        r = self.run_heal()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("open PR list or live claims failed", open(self.env["MC_ORPHAN_LOG"]).read())
        self.assertNotIn("pr-sweep-unowned", self.ids())

    def test_lookup_budget_defers_and_saves(self):
        self.env["MC_ORPHAN_LOOKUP_S"] = "0.000001"
        r = self.run_heal()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("orphan-pr-vertex-research-public-220", self.ids())
        self.assertIn("left for the next run", open(self.env["MC_ORPHAN_LOG"]).read())
        self.assertTrue(os.path.exists(self.env["MC_ORPHAN_STATE"]))
        del self.env["MC_ORPHAN_LOOKUP_S"]
        self.run_heal()
        self.assertIn("orphan-pr-vertex-research-public-220", self.ids())

    def test_sweep_alerts_once_after_three_failures(self):
        good = self.env["MC_ORPHAN_SWEEP"]
        self.env["MC_ORPHAN_SWEEP_HOURS"] = "0"
        alerts = lambda: [ln for ln in open(self.env["MC_ORPHAN_LOG"]) if "sweep alert:" in ln]  # noqa: E731
        self.env["MC_ORPHAN_SWEEP"] = os.path.join(self.d, "missing.json")
        for want in (0, 0, 1, 1):
            self.run_heal()
            self.assertEqual(len(alerts()), want)
        self.assertIn("failed 3 times in a row", alerts()[0])
        self.env["MC_ORPHAN_SWEEP"] = good
        for _ in range(2):
            self.run_heal()
            self.assertEqual(len(alerts()), 2)
        self.assertIn("works again", alerts()[1])


class GitlabList(unittest.TestCase):
    def test_filter(self):
        import io, urllib.request
        archived = [{"id": 40, "path_with_namespace": "owner/old-repo"},
                    {"id": 41, "path_with_namespace": "ExampleOrgAI/retired"}]
        rows = [{"iid": 1, "project_id": 10, "title": "feat: x", "author": {"username": "root"}, "references": {"full": "owner/oil!1"}},
                {"iid": 2, "project_id": 10, "title": "chore(deps): bump y", "author": {"username": "root"}, "references": {"full": "owner/oil!2"}},
                {"iid": 3, "project_id": 11, "title": "imported", "author": {"username": "owner_placeholder_ab"}, "references": {"full": "a/b!3"}},
                {"iid": 4, "project_id": 12, "title": "Draft: docs", "author": {"username": "jsward"}, "references": {"full": "ExampleOrgAI/docs!4"}, "draft": True},
                {"iid": 5, "project_id": 40, "title": "archived by id", "author": {"username": "root"}, "references": {"full": "owner/old-repo!5"}},
                {"iid": 6, "title": "archived by path", "author": {"username": "jsward"}, "references": {"full": "ExampleOrgAI/retired!6"}}]
        orig_url = urllib.request.urlopen
        tok = tempfile.NamedTemporaryFile("w", delete=False); tok.write("t"); tok.close()

        class R(io.BytesIO):
            def __enter__(self): return self
            def __exit__(self, *a): pass

        def fake_urlopen(req, *a, **k):
            url = req.full_url if hasattr(req, "full_url") else str(req)
            if "/projects?archived=true" in url:
                return R(json.dumps(archived).encode())
            return R(json.dumps(rows).encode())

        urllib.request.urlopen = fake_urlopen
        old = os.path.expanduser
        os.path.expanduser = lambda p: tok.name if p.endswith("gitlab-rig/token") else old(p)
        try:
            out = O._gitlab_open_mrs(5)
        finally:
            urllib.request.urlopen, os.path.expanduser = orig_url, old
            os.unlink(tok.name)
        self.assertEqual([(r["repo"], r["num"], r["draft"]) for r in out],
                         [("gitlab:owner/oil", "1", False), ("gitlab:ExampleOrgAI/docs", "4", True)])
        self.assertTrue(out[0]["url"].endswith("/owner/oil/-/merge_requests/1"))


class GithubSearchArchived(unittest.TestCase):
    def test_gh_search_passes_archived_false(self):
        seen_cmds = []
        orig_run = subprocess.run

        def fake_run(cmd, *a, **k):
            seen_cmds.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout="[]", stderr="")

        O.subprocess.run = fake_run
        try:
            O._gh_search(["--author", "owner"], timeout=5)
        finally:
            O.subprocess.run = orig_run
        self.assertEqual(len(seen_cmds), 1)
        self.assertIn("--archived=false", seen_cmds[0])


class ClaimOwners(unittest.TestCase):
    """Card orphan-sweep-skip-live-claims."""
    OS = {"repo": "ExampleOrgAltAI/example-org-os", "num": "255", "head": "ws/x"}
    BOT = {"repo": "gitlab:owner/omp-discord-bot", "num": "400", "head": "ws/Hours"}
    KEY = "ExampleOrgAltAI/example-org-os#255"

    def owners(self, prs, *claims, folders=None):
        return O.claim_owners(prs, [{"resource": r, "card": c} for r, c in claims], folders or {})

    def test_repo_names(self):
        for res in ("pr:exampleorgaltai/example-org-os#255", "pr:example-org-os#255", "branch:example-org-os:ws/x"):
            self.assertEqual(self.owners([self.OS], (res, "c")), ({self.KEY}, {self.KEY: "c"}), res)
        self.assertEqual(self.owners([self.OS], ("pr:os#255", "c")), (set(), {}))
        self.assertEqual(self.owners([self.OS], ("pr:os#255", "c"), folders={"exampleorgaltai/example-org-os": {"os"}})[1], {self.KEY: "c"})
        for res in ("pr:gitlab:owner/omp-discord-bot#400", "pr:omp-discord-bot#400", "branch:omp-discord-bot:ws/hours",
                    "branch:gitlab:owner/omp-discord-bot:ws/hours"):
            self.assertEqual(list(self.owners([self.BOT], (res, "c"))[1].values()), ["c"], res)

    def test_no_match(self):
        for res in ("pr:example-org-os#25", "pr:docs#255", "branch:docs:ws/x", "branch:example-org-os:ws/x2"):
            self.assertEqual(self.owners([self.OS], (res, "c")), (set(), {}), res)
        self.assertEqual(self.owners([{**self.OS, "head": "main"}], ("branch:example-org-os:main", "c")), (set(), {}))
        self.assertEqual(self.owners([{**self.OS, "head": "master"}], ("branch:example-org-os:master", "c")), (set(), {}))

    def test_name_of_two_repos_owns_none(self):
        a, b, z = ({"repo": r, "num": n, "head": "ws/h"} for r, n in (("a/tool", "5"), ("b/tool", "5"), ("a/z", "7")))
        self.assertEqual(self.owners([a, b], ("pr:tool#5", "c")), (set(), {}))
        self.assertEqual(self.owners([a, b], ("branch:tool:ws/h", "c")), (set(), {}))
        self.assertEqual(self.owners([a, b], ("pr:b/tool#5", "c")), ({"b/tool#5"}, {"b/tool#5": "c"}))
        # the unclear claim still counts as a second PR of the card, and as a second card of the PR: no link
        self.assertEqual(self.owners([a, b, z], ("pr:tool#5", "c"), ("pr:z#7", "c")), ({"a/z#7"}, {}))
        self.assertEqual(self.owners([a, b], ("pr:tool#5", "c"), ("pr:a/tool#5", "d")), ({"a/tool#5"}, {}))

    def test_link_only_when_clear(self):
        two = [self.OS, {**self.OS, "num": "256", "head": "ws/y"}]
        k2 = "ExampleOrgAltAI/example-org-os#256"
        self.assertEqual(self.owners(two, ("pr:example-org-os#255", "c"), ("branch:example-org-os:ws/y", "c")), ({self.KEY, k2}, {}))
        self.assertEqual(self.owners(two, ("pr:example-org-os#255", "c"), ("branch:example-org-os:ws/x", "d")), ({self.KEY}, {}))
        self.assertEqual(self.owners(two, ("pr:example-org-os#255", "c"), ("branch:example-org-os:ws/x", "c")), ({self.KEY}, {self.KEY: "c"}))
        named = [self.OS, {**self.OS, "num": "256", "head": "ws/y", "body": "Card: c-1"}]  # its own PR gets the link
        self.assertEqual(self.owners(named, ("pr:example-org-os#255", "c-1")), ({self.KEY}, {}))

    def test_github_heads(self):
        calls = []

        def heads(repo, timeout):
            calls.append((repo, timeout <= 20))
            return {"1": "ws/a", "2": "ws/b"}
        prs = [{"repo": "o/r", "num": "1", "head": None}, {"repo": "o/r", "num": "2", "head": None}, {"repo": "o/z", "num": "1", "head": None}]
        with mock.patch.object(O, "_github_heads", heads):
            self.assertEqual(self.owners(prs, ("branch:r:ws/b", "c"))[0], {"o/r#2"})
            self.assertEqual(self.owners(prs, ("pr:z#1", "c"))[0], {"o/z#1"})
            self.assertEqual(calls, [("o/r", True)])  # one call, only for the repo that a branch claim names
            with self.assertRaises(RuntimeError):
                O.claim_owners(prs, [{"resource": "branch:r:ws/b", "card": "c"}], {}, budget=0)

    def test_github_heads_read(self):
        def run(rc, rows):
            return mock.patch.object(O.subprocess, "run", return_value=subprocess.CompletedProcess([], rc, json.dumps(rows), "HTTP 502"))
        with run(0, [{"number": 7, "headRefName": "ws/q"}]) as m:
            self.assertEqual(O._github_heads("o/r"), {"7": "ws/q"})
            self.assertIn("owner", m.call_args[0][0])
        for rc, rows in ((1, []), (0, [{"number": 1, "headRefName": "x"}] * 200)):
            with run(rc, rows), self.assertRaises(RuntimeError):
                O._github_heads("o/r")

    def test_live_claims_errors(self):
        none = "/nonexistent/coord.json"
        rows = [{"resource": r, "card": c} for r, c in (("pr:a#1", "x"), ("file:a:b", "x"), ("branch:a:b", O.SWEEP_CARD))]
        with mock.patch.object(O.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(rows), "")):
            self.assertEqual(O.live_claims("mc", none), rows[:1])
        with mock.patch.object(O.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "no json", "")):
            self.assertRaises(RuntimeError, O.live_claims, "mc", none)
        with mock.patch.object(O.subprocess, "run", side_effect=subprocess.TimeoutExpired("mc", 20)):
            self.assertRaises(RuntimeError, O.live_claims, "mc", none)

    def test_checkout_names(self):
        home = tempfile.mkdtemp(prefix="orphan-co-")
        for folder, url in (("example-org/os", "https://github.com/ExampleOrgAI/example-org-os.git"),
                            ("tools/bot", "gitlab-rig:owner/omp-discord-bot.git"), ("tools/copy", "/tmp/omp-discord-bot")):
            d = os.path.join(home, "Github", folder)
            subprocess.run(["git", "init", "-q", d], check=True)
            subprocess.run(["git", "-C", d, "remote", "add", "origin", url], check=True)
        with mock.patch.dict(os.environ, {"HOME": home}):
            self.assertEqual(O.checkout_names(), {"exampleorgaltai/example-org-os": {"os"}, "gitlab:owner/omp-discord-bot": {"bot"}})


class CardLine(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(O.card_from_body("text\n\nCard: safo-pr-card-sweep\n"), "safo-pr-card-sweep")
        self.assertEqual(O.card_from_body("**Card:** `abc-1`"), "abc-1")
        self.assertEqual(O.card_from_body("> Card: x-y."), "x-y")
        self.assertIsNone(O.card_from_body("The Card: field is described here and more words"))
        self.assertIsNone(O.card_from_body(None))
        self.assertEqual(O.card_from_body("Card: x-y (the second part)"), "x-y")
        self.assertEqual(O.card_from_body("**Card:** `x-y` (see x-z).\nmore"), "x-y")
        self.assertEqual(O.card_from_body("Risk: low.\n\nCard boat-hours.\n"), "boat-hours")
        self.assertEqual(O.card_from_body("Card x-y.\r\nmore"), "x-y")
        self.assertEqual(O.card_from_body("Card: x-y-z. Owner approval: https://x"), "x-y-z")
        self.assertEqual(O.card_from_body("- **Card:** `x-y`, [owner message](https://x)"), "x-y")
        self.assertEqual(O.card_from_body("Card: follow-up of the menu work", "fix (card x-y)"), "x-y")
        self.assertIsNone(O.card_from_body("Card: game-v1.2 (part two)"))  # never the shorter id game-v1
        self.assertIsNone(O.card_from_body("Card: see the text below\n"))
        self.assertIsNone(O.card_from_body("Card details\n"))  # a heading, no id
        self.assertIsNone(O.card_from_body('The card "Property" shows the price (card on the left)'))
        self.assertEqual(O.card_from_body("", "fix: one menu (card x-y)"), "x-y")
        self.assertIsNone(O.card_from_body("Fixes it like (card `x-y`)."))  # a mention of other work
        self.assertIsNone(O.card_from_body("", "like (card a-b) and (card c-d)"))  # two ids: which one owns it is not known
        self.assertEqual(O.card_from_body("Card high-level.\n\nCard: x-y"), "x-y")
        self.assertEqual(O.card_from_body("Card: x-y\nLike (card a-b).", "fix (card c-d)"), "x-y")
        self.assertTrue(O.DEPS_TITLE.match("chore(deps): bump x")); self.assertFalse(O.DEPS_TITLE.match("chore: swap tsrs"))



class BoatDuplicateMrLoopGuards(unittest.TestCase):
    """Card orphan-pr-boat-duplicate-mr-loop: Layer 3 grace window, GitLab ensure_card fields, and !242 incident replay."""

    def _run_heal(self, d, items, gh_map, extra_env=None):
        items_p = os.path.join(d, "items.json")
        json.dump({"items": items}, open(items_p, "w"))
        json.dump({"generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "jobs": []},
                  open(os.path.join(d, "running.json"), "w"))
        gh_p = os.path.join(d, "gh.json")
        json.dump(gh_map, open(gh_p, "w"))
        env = {
            **os.environ,
            "MC_ITEMS": items_p,
            "MC_ORPHAN_GH": gh_p,
            "MC_ORPHAN_LOG": os.path.join(d, "heal.log"),
            "MC_ORPHAN_STATE": os.path.join(d, "state.json"),
            "MC_PRWATCH_RUNNING": os.path.join(d, "running.json"),
            "MC_ORPHAN_POST_URL": "off",
            **(extra_env or {}),
        }
        r = subprocess.run([sys.executable, os.path.join(KIT, "mc-orphanheal"), "--no-sweep"], env=env, capture_output=True, text=True, check=True)
        return r, {i["id"]: i for i in json.load(open(items_p))["items"]}

    def test_blocked_grace_window_skips_fresh_transient_and_heals_after_expiry(self):
        d = tempfile.mkdtemp(prefix="orphan-grace-")
        os.makedirs(os.path.join(d, "receipts"))
        now_ms = int(time.time() * 1000)
        mr_fresh = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/243"
        mr_iso = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/244"
        mr_old = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/245"
        mr_stop = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/246"
        mr_struct = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/247"

        ts_fresh = now_ms - 10 * 60_000  # 10m ago (< 30m grace)
        ts_old = now_ms - 35 * 60_000    # 35m ago (> 30m grace)
        iso_fresh = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 5 * 60))

        json.dump({"card": "c-fresh", "result": "blocked", "summary": "Boat sandbox blocked", "tsMs": ts_fresh},
                  open(os.path.join(d, "receipts", "c-fresh.json"), "w"))
        json.dump({"card": "c-iso", "result": "blocked", "summary": "Boat sandbox blocked", "ts": iso_fresh},
                  open(os.path.join(d, "receipts", "c-iso.json"), "w"))
        json.dump({"card": "c-old", "result": "blocked", "summary": "Boat sandbox blocked", "tsMs": ts_old},
                  open(os.path.join(d, "receipts", "c-old.json"), "w"))
        json.dump({"card": "c-stop", "result": "blocked", "summary": "Boat sandbox blocked", "tsMs": ts_fresh},
                  open(os.path.join(d, "receipts", "c-stop.json"), "w"))
        json.dump({"card": "c-struct", "result": "blocked", "summary": "Waiting", "until": "2099-01-01T00:00:00Z", "tsMs": ts_fresh},
                  open(os.path.join(d, "receipts", "c-struct.json"), "w"))

        items = [
            {"id": "c-fresh", "t": "Fresh blocked", "area": "mc", "s": "partial", "l": mr_fresh, "receipt": str(ts_fresh),
             "n": "🧾 Receipt blocked: Boat sandbox [blocked; not an owner step]"},
            {"id": "c-iso", "t": "Fresh ISO blocked", "area": "mc", "s": "partial", "l": mr_iso,
             "n": "🧾 Receipt blocked: Boat sandbox [blocked; not an owner step]"},
            {"id": "c-old", "t": "Expired blocked", "area": "mc", "s": "partial", "l": mr_old, "receipt": str(ts_old),
             "n": "🧾 Receipt blocked: Boat sandbox [blocked; not an owner step]"},
            {"id": "c-stop", "t": "Stopped mid-note", "area": "mc", "s": "partial", "l": mr_stop, "receipt": str(ts_fresh),
             "n": "Note prefix | ⏹️ Stopped: manual"},
            {"id": "c-struct", "t": "Structured until", "area": "mc", "s": "partial", "l": mr_struct, "receipt": str(ts_fresh),
             "n": "🧾 Receipt blocked: waiting"},
        ]
        gh_map = {f"gitlab:owner/omp-discord-bot#{n}": "OPEN" for n in (243, 244, 245, 246, 247)}
        _, ids = self._run_heal(d, items, gh_map)

        # Fresh transient blocked cards (tsMs and ISO ts) are deferred during grace window
        self.assertNotIn("orphan-pr-omp-discord-bot-243", ids)
        self.assertNotIn("orphan-pr-omp-discord-bot-244", ids)
        # Expired (>30m), stopped, and structured-blocked cards are still healed
        self.assertIn("orphan-pr-omp-discord-bot-245", ids)
        self.assertIn("orphan-pr-omp-discord-bot-246", ids)
        self.assertIn("orphan-pr-omp-discord-bot-247", ids)

        # Created GitLab orphan-pr-* card gets boat=off, rigNeed, and Host: rig in task file
        c245 = ids["orphan-pr-omp-discord-bot-245"]
        self.assertEqual(c245.get("boat"), "off")
        self.assertIn("rig GitLab MR", c245.get("rigNeed", ""))
        task_txt = open(c245["task"]).read()
        self.assertIn("Host: rig (rig GitLab MR merge/close)", task_txt)
        # Empty MC_ORPHAN_BLOCKED_GRACE_MIN="" must default to 30m cleanly (never crash with ValueError)
        _, ids_empty = self._run_heal(d, items, gh_map, extra_env={"MC_ORPHAN_BLOCKED_GRACE_MIN": ""})
        self.assertNotIn("orphan-pr-omp-discord-bot-243", ids_empty)

    def test_ensure_card_reopen_done_sets_gitlab_rig_fields_and_github_unchanged(self):
        d = tempfile.mkdtemp(prefix="orphan-reopen-")
        items_p = os.path.join(d, "items.json")
        gl_cid = "orphan-pr-omp-discord-bot-301"
        gh_cid = "orphan-pr-vertex-research-public-302"
        items = [
            {"id": gl_cid, "t": "Finish MR 301", "area": "mc", "s": "done",
             "l": "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/301"},
            {"id": gh_cid, "t": "Finish PR 302", "area": "vertex", "s": "done",
             "l": "https://github.com/owner/vertex-research-public/pull/302"},
        ]
        json.dump({"items": items}, open(items_p, "w"))
        old_env = {k: os.environ.get(k) for k in ("MC_ITEMS", "MC_ORPHAN_GH", "MC_ORPHAN_GITLAB_PROJECTS", "MC_GITLAB_GATED_FILE", "MC_GITLAB_GATED_REPOS", "MC_GITLAB_GATED_API")}
        os.environ["MC_ITEMS"] = items_p
        os.environ["MC_ORPHAN_GH"] = os.path.join(d, "unused-gh.json")
        os.environ["MC_ORPHAN_GITLAB_PROJECTS"] = "off"
        os.environ["MC_GITLAB_GATED_FILE"] = "off"
        os.environ["MC_GITLAB_GATED_REPOS"] = ""
        os.environ["MC_GITLAB_GATED_API"] = "off"
        try:
            cid1, created1 = O.ensure_card(os.path.join(KIT, "mc"), items, "gitlab:owner/omp-discord-bot", "301", "src", "mc",
                                           "still open", os.path.join(d, "tasks"), reopen_done=True)
            cid2, created2 = O.ensure_card(os.path.join(KIT, "mc"), items, "owner/vertex-research-public", "302", "src", "vertex",
                                           "still open", os.path.join(d, "tasks"), reopen_done=True)
            cid3, created3 = O.ensure_card(os.path.join(KIT, "mc"), items, "owner/vertex-research-public", "303", "src", "vertex",
                                           "new gh", os.path.join(d, "tasks"))
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.assertEqual((cid1, created1, cid2, created2, cid3, created3),
                         (gl_cid, True, gh_cid, True, "orphan-pr-vertex-research-public-303", True))
        by_id = {i["id"]: i for i in json.load(open(items_p))["items"]}
        self.assertEqual(by_id[gl_cid].get("boat"), "off")
        self.assertIn("rig GitLab MR", by_id[gl_cid].get("rigNeed", ""))
        self.assertNotIn("boat", by_id[gh_cid])
        self.assertNotIn("boat", by_id["orphan-pr-vertex-research-public-303"])
        self.assertNotIn("Host: rig", open(by_id["orphan-pr-vertex-research-public-303"]["task"]).read())

    def test_incident_242_replay_no_boat_no_dup_mr_no_243_card(self):
        """End-to-end replay of incident !242 -> !243 -> orphan-pr-omp-discord-bot-243 across all 3 layers."""
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import mc_boat, mc_boat_gitlab

        url242 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/242"
        card242 = {"id": "orphan-pr-omp-discord-bot-242", "t": "Finish PR #242", "area": "meta-dev", "s": "partial", "l": url242}

        # Layer 1: mc_boat routes orphan-pr-omp-discord-bot-242 to local rig even when GitLab tunnel is enabled
        d = tempfile.mkdtemp(prefix="orphan-replay-")
        os.makedirs(os.path.join(d, "receipts"))
        flag = os.path.join(d, "boat-gitlab.on")
        open(flag, "w").close()
        with open(os.path.join(d, "boat-gitlab.allow"), "w") as f:
            f.write("*\n")
        env, why = mc_boat.explain_boat_route(
            "auto", d, repo_remote="gitlab-rig:owner/omp-discord-bot.git",
            off_flag="", cloud_dir=d, generic_env="base", gitlab_flag=flag, card=card242,
        )
        self.assertIsNone(env)
        self.assertEqual(why, mc_boat.ORPHAN_GITLAB_MR_LOCAL_REASON)

        # Layer 2: even if forced into Boat and filing blocked, should_open_mr refuses duplicate MR !243
        ok, _ = mc_boat_gitlab.should_open_mr(card242["id"], {"status": "blocked", "summary": "Blocked in Boat sandbox"})
        self.assertFalse(ok)

        # Layer 3: even if a fresh blocked receipt landed at t=0 and mc-orphanheal runs at t=10m (<15m blockedRetryMin),
        # mc-orphanheal defers and creates no duplicate orphan-pr-omp-discord-bot-243 card
        ts_10m_ago = int(time.time() * 1000) - 10 * 60_000
        card242["receipt"] = str(ts_10m_ago)
        card242["n"] = "🧾 Receipt blocked: Blocked in Boat sandbox [blocked; not an owner step]"
        json.dump({"card": card242["id"], "result": "blocked", "summary": "Blocked in Boat sandbox", "tsMs": ts_10m_ago},
                  open(os.path.join(d, "receipts", card242["id"] + ".json"), "w"))
        _, ids = self._run_heal(d, [card242], {"gitlab:owner/omp-discord-bot#242": "OPEN"})
        self.assertEqual(ids[card242["id"]]["l"], url242)
        self.assertNotIn("orphan-pr-omp-discord-bot-243", ids)



class GitLabGatedGithubPrRouting(unittest.TestCase):
    """Card prguard-route-gitlab-gated-github-pr-to-rig: detect GitLab-gated GitHub repos and stamp boat=off + rigNeed."""

    def _clear_caches(self):
        O._GITLAB_PROJ_CACHE.clear()
        O.CHECK_COUNTS.clear()

    def test_is_gitlab_gated_detection_signals_and_negatives(self):
        self._clear_caches()
        d = tempfile.mkdtemp(prefix="gl-gated-")
        proj_fx = os.path.join(d, "gl-projects.json")
        json.dump({
            "owner/example-org-title-factory": {
                "archived": False,
                "ci_config_path": "example-org-title-factory.yml@owner/ci-config",
            },
            "owner/darkfactory": {
                "archived": False,
                "ci_config_path": "darkfactory.yml@owner/ci-config",
            },
            "owner/archived-repo": {
                "archived": True,
                "ci_config_path": "archived-repo.yml@owner/ci-config",
            },
            "owner/no-ci-mirror": {
                "archived": False,
                "ci_config_path": "no-ci.yml@owner/ci-config",
            },
            "owner/local-ci-repo": {
                "archived": False,
                "ci_config_path": "",
            },
        }, open(proj_fx, "w"))

        # Local checkouts
        co_gl_origin = os.path.join(d, "gl-origin")
        subprocess.run(["git", "init", "-q", co_gl_origin], check=True)
        subprocess.run(["git", "-C", co_gl_origin, "remote", "add", "origin", "gitlab-rig:owner/omp-discord-bot.git"], check=True)

        co_dual = os.path.join(d, "dual")
        subprocess.run(["git", "init", "-q", co_dual], check=True)
        subprocess.run(["git", "-C", co_dual, "remote", "add", "origin", "git@github.com:owner/dual-repo.git"], check=True)
        subprocess.run(["git", "-C", co_dual, "remote", "add", "gitlab", "gitlab-rig:owner/dual-repo.git"], check=True)

        co_local_ci = os.path.join(d, "local-ci")
        subprocess.run(["git", "init", "-q", co_local_ci], check=True)
        subprocess.run(["git", "-C", co_local_ci, "remote", "add", "origin", "git@github.com:owner/local-ci-repo.git"], check=True)
        open(os.path.join(co_local_ci, ".gitlab-ci.yml"), "w").write("test: {script: ['true']}\n")

        old_env = {k: os.environ.get(k) for k in ("MC_ORPHAN_GITLAB_PROJECTS", "MC_GITLAB_GATED_REPOS", "MC_GITLAB_GATED_FILE", "MC_GITLAB_GATED_API")}
        try:
            os.environ["MC_ORPHAN_GITLAB_PROJECTS"] = proj_fx
            os.environ["MC_GITLAB_GATED_REPOS"] = ""
            os.environ["MC_GITLAB_GATED_FILE"] = "off"
            os.environ["MC_GITLAB_GATED_API"] = "off"

            # Active GitLab CI + 0 GH checks (no-ci or conflicts) -> True
            ok, why = O.is_gitlab_gated_github_repo("owner/example-org-title-factory", pr={"tier": "no-ci", "checkCount": 0}, checkout="")
            self.assertTrue(ok, why)
            self.assertIn("example-org-title-factory.yml@owner/ci-config", why)

            ok2, _ = O.is_gitlab_gated_github_repo("owner/example-org-title-factory", pr={"tier": "conflicts", "checkCount": 0}, checkout="")
            self.assertTrue(ok2)

            # Active GitLab CI + active GH checks (darkfactory) -> False (stays Boat-eligible!)
            ok3, _ = O.is_gitlab_gated_github_repo("owner/darkfactory", pr={"tier": "ready", "checkCount": 2}, checkout="")
            self.assertFalse(ok3)

            # Pure GitHub repo (not on GitLab) -> False
            ok4, _ = O.is_gitlab_gated_github_repo("owner/vertex-research-public", pr={"tier": "no-ci", "checkCount": 0}, checkout="")
            self.assertFalse(ok4)

            # no-ci.yml@owner/ci-config -> False
            ok5, _ = O.is_gitlab_gated_github_repo("owner/no-ci-mirror", pr={"tier": "no-ci", "checkCount": 0}, checkout="")
            self.assertFalse(ok5)

            # Archived GitLab project -> False
            ok6, _ = O.is_gitlab_gated_github_repo("owner/archived-repo", pr={"tier": "no-ci", "checkCount": 0}, checkout="")
            self.assertFalse(ok6)

            # Local checkout origin is gitlab-rig -> True unconditionally
            ok7, why7 = O.is_gitlab_gated_github_repo("owner/omp-discord-bot", pr={"tier": "ready", "checkCount": 1}, checkout=co_gl_origin)
            self.assertTrue(ok7, why7)
            self.assertIn("origin is rig GitLab", why7)

            # Secondary gitlab remote + 0 GH checks -> True; with active GH checks -> False
            ok8, _ = O.is_gitlab_gated_github_repo("owner/dual-repo", pr={"tier": "no-ci", "checkCount": 0}, checkout=co_dual)
            self.assertTrue(ok8)
            ok9, _ = O.is_gitlab_gated_github_repo("owner/dual-repo", pr={"tier": "ready", "checkCount": 1}, checkout=co_dual)
            self.assertFalse(ok9)

            # Empty ci_config_path + local .gitlab-ci.yml -> True when 0 GH checks
            ok10, _ = O.is_gitlab_gated_github_repo("owner/local-ci-repo", pr={"tier": "no-ci", "checkCount": 0}, checkout=co_local_ci)
            self.assertTrue(ok10)

            # gitlab: / gitlabcom: repo keys and third-party upstream repos (even with colliding basename) always False
            self.assertFalse(O.is_gitlab_gated_github_repo("gitlab:owner/omp-discord-bot")[0])
            self.assertFalse(O.is_gitlab_gated_github_repo("gitlabcom:owner/x")[0])
            self.assertFalse(O.is_gitlab_gated_github_repo("upstream-org/omp-discord-bot", pr={"tier": "no-ci", "checkCount": 0}, checkout=co_gl_origin)[0])

            # Explicit MC_GITLAB_GATED_REPOS env override
            os.environ["MC_GITLAB_GATED_REPOS"] = "owner/custom-gated"
            ok11, _ = O.is_gitlab_gated_github_repo("owner/custom-gated", checkout="")
            self.assertTrue(ok11)

            # Cross-namespace mirror (acme/<name> -> owner/<name> on rig GitLab)
            with mock.patch.dict(os.environ, {"MC_PR_OWNERS": "owner,acme/example-org-title-factory"}):
                ok_xns, _ = O.is_gitlab_gated_github_repo("acme/example-org-title-factory", pr={"tier": "no-ci", "checkCount": 0}, checkout="")
            self.assertTrue(ok_xns)

            # Non-origin gitlab remote pointing to archived or no-ci.yml project must NOT false-positive (Finding #5)
            co_dual_noci = os.path.join(d, "dual-noci")
            subprocess.run(["git", "init", "-q", co_dual_noci], check=True)
            subprocess.run(["git", "-C", co_dual_noci, "remote", "add", "origin", "git@github.com:owner/no-ci-mirror.git"], check=True)
            subprocess.run(["git", "-C", co_dual_noci, "remote", "add", "gitlab", "gitlab-rig:owner/no-ci-mirror.git"], check=True)
            ok_noci, _ = O.is_gitlab_gated_github_repo("owner/no-ci-mirror", pr={"tier": "no-ci", "checkCount": 0}, checkout=co_dual_noci)
            self.assertFalse(ok_noci)

            co_dual_arch = os.path.join(d, "dual-arch")
            subprocess.run(["git", "init", "-q", co_dual_arch], check=True)
            subprocess.run(["git", "-C", co_dual_arch, "remote", "add", "origin", "git@github.com:owner/archived-repo.git"], check=True)
            subprocess.run(["git", "-C", co_dual_arch, "remote", "add", "gitlab", "gitlab-rig:owner/archived-repo.git"], check=True)
            ok_arch, _ = O.is_gitlab_gated_github_repo("owner/archived-repo", pr={"tier": "no-ci", "checkCount": 0}, checkout=co_dual_arch)
            self.assertFalse(ok_arch)

            # Explicit MC_GITLAB_GATED_FILE config file
            os.environ["MC_GITLAB_GATED_REPOS"] = ""
            cfg = os.path.join(d, "gated.txt")
            open(cfg, "w").write("# comment\nowner/file-gated # inline\n")
            os.environ["MC_GITLAB_GATED_FILE"] = cfg
            ok12, _ = O.is_gitlab_gated_github_repo("owner/file-gated", checkout="")
            self.assertTrue(ok12)
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_ensure_card_create_and_reopen_stamps_gitlab_gated_github_repo(self):
        self._clear_caches()
        d = tempfile.mkdtemp(prefix="gl-gated-ensure-")
        items_p = os.path.join(d, "items.json")
        proj_fx = os.path.join(d, "gl-projects.json")
        json.dump({
            "owner/example-org-title-factory": {
                "archived": False,
                "ci_config_path": "example-org-title-factory.yml@owner/ci-config",
            },
        }, open(proj_fx, "w"))
        reopen_cid = "orphan-pr-example-org-title-factory-51"
        items = [
            {"id": reopen_cid, "t": "Finish PR #51", "area": "meta-dev", "s": "done",
             "l": "https://github.com/owner/example-org-title-factory/pull/51"},
        ]
        json.dump({"items": items}, open(items_p, "w"))
        old_env = {k: os.environ.get(k) for k in ("MC_ITEMS", "MC_ORPHAN_GH", "MC_ORPHAN_GITLAB_PROJECTS", "MC_GITLAB_GATED_FILE", "MC_GITLAB_GATED_REPOS", "MC_GITLAB_GATED_API")}
        os.environ["MC_ITEMS"] = items_p
        os.environ["MC_ORPHAN_GH"] = os.path.join(d, "unused-gh.json")
        os.environ["MC_ORPHAN_GITLAB_PROJECTS"] = proj_fx
        os.environ["MC_GITLAB_GATED_FILE"] = "off"
        os.environ["MC_GITLAB_GATED_REPOS"] = ""
        os.environ["MC_GITLAB_GATED_API"] = "off"
        try:
            cid_new, created_new = O.ensure_card(
                os.path.join(KIT, "mc"), items, "owner/example-org-title-factory", "52", "src-card",
                "meta-dev", "GitHub PR #52 still open", os.path.join(d, "tasks"),
            )
            cid_re, created_re = O.ensure_card(
                os.path.join(KIT, "mc"), items, "owner/example-org-title-factory", "51", "src-card",
                "meta-dev", "GitHub PR #51 still open", os.path.join(d, "tasks"), reopen_done=True,
            )
            cid_gh, created_gh = O.ensure_card(
                os.path.join(KIT, "mc"), items, "owner/vertex-research-public", "999", "src-card",
                "vertex", "pure GH PR", os.path.join(d, "tasks"),
            )
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

        self.assertEqual((cid_new, created_new), ("orphan-pr-example-org-title-factory-52", True))
        self.assertEqual((cid_re, created_re), (reopen_cid, True))
        self.assertEqual((cid_gh, created_gh), ("orphan-pr-vertex-research-public-999", True))
        by_id = {i["id"]: i for i in json.load(open(items_p))["items"]}
        self.assertEqual(by_id[cid_new].get("boat"), "off")
        self.assertEqual(by_id[cid_new].get("rigNeed"), O.GITLAB_GATED_RIG_NEED)
        task_body = open(by_id[cid_new]["task"]).read()
        self.assertIn("Host: rig (rig GitLab CI: GitLab-gated repo)", task_body)
        self.assertIn("GitLab-gated", task_body)

        self.assertEqual(by_id[reopen_cid].get("boat"), "off")
        self.assertEqual(by_id[reopen_cid].get("rigNeed"), O.GITLAB_GATED_RIG_NEED)

        self.assertNotIn("boat", by_id[cid_gh])
        self.assertNotIn("rigNeed", by_id[cid_gh])
        self.assertNotIn("Host: rig", open(by_id[cid_gh]["task"]).read())

    def test_pr_state_records_check_counts_from_fixture(self):
        self._clear_caches()
        d = tempfile.mkdtemp(prefix="gl-check-cnt-")
        gh_p = os.path.join(d, "gh.json")
        json.dump({
            "owner/example-org-title-factory#52": {"state": "OPEN", "title": "Add review check", "statusCheckRollup": []},
            "owner/darkfactory#111": {"state": "OPEN", "title": "CI check", "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}]},
        }, open(gh_p, "w"))
        old = os.environ.get("MC_ORPHAN_GH")
        os.environ["MC_ORPHAN_GH"] = gh_p
        try:
            self.assertEqual(O.pr_state("owner/example-org-title-factory", "52"), "OPEN")
            self.assertEqual(O.CHECK_COUNTS.get("owner/example-org-title-factory#52"), 0)
            self.assertEqual(O.pr_state("owner/darkfactory", "111"), "OPEN")
            self.assertEqual(O.CHECK_COUNTS.get("owner/darkfactory#111"), 1)
        finally:
            if old is None:
                os.environ.pop("MC_ORPHAN_GH", None)
            else:
                os.environ["MC_ORPHAN_GH"] = old

    def test_rig_gitlab_path_should_set_rig_need_fixture_isolation_and_write_order(self):
        from unittest import mock

        # 1. _rig_gitlab_path edge cases
        self.assertEqual(O._rig_gitlab_path("gitlab-rig:owner/example-org-title-factory.git"), "owner/example-org-title-factory")
        self.assertEqual(O._rig_gitlab_path("gitlab-rig:owner/repo.GIT"), "owner/repo")
        self.assertEqual(O._rig_gitlab_path("ssh://git@127.0.0.1:2222/owner/repo.git"), "owner/repo")
        self.assertEqual(O._rig_gitlab_path("http://127.0.0.1:8080/owner/repo/"), "owner/repo")
        self.assertEqual(O._rig_gitlab_path("https://omarchy-rig.example-tailnet.ts.net:8446/owner/repo.git"), "owner/repo")
        for bad in ("", "git@github.com:owner/repo.git", "gitlab-rig:owner/.git",
                    "gitlab-rig:./repo.git", "gitlab-rig:owner/./repo.git", "gitlab-rig:owner/../repo.git"):
            self.assertIsNone(O._rig_gitlab_path(bad), bad)

        # 2. should_set_rig_need handles empty, Boat fallback (prefix & non-prefix), unrecognized, and valid specific needs
        self.assertTrue(O.should_set_rig_need(""))
        self.assertTrue(O.should_set_rig_need(None))
        self.assertTrue(O.should_set_rig_need("Boat fallback: sandbox limitation"))
        self.assertTrue(O.should_set_rig_need("lanes full"))
        self.assertTrue(O.should_set_rig_need("because"))
        self.assertFalse(O.should_set_rig_need("GPU benchmark"))
        self.assertFalse(O.should_set_rig_need("RemoteVPS ssh"))
        self.assertFalse(O.should_set_rig_need(O.GITLAB_RIG_NEED))
        self.assertFalse(O.should_set_rig_need(O.GITLAB_GATED_RIG_NEED))

        # 3. Fixture mode never calls local_checkout or urllib.request.urlopen
        self._clear_caches()
        d = tempfile.mkdtemp(prefix="gl-iso-")
        old_env = {k: os.environ.get(k) for k in ("MC_ORPHAN_GH", "MC_PRGUARD_GH", "MC_ORPHAN_GITLAB_PROJECTS", "MC_GITLAB_GATED_FILE", "MC_GITLAB_GATED_REPOS", "MC_GITLAB_GATED_API")}
        try:
            os.environ["MC_ORPHAN_GH"] = os.path.join(d, "gh.json")
            os.environ.pop("MC_PRGUARD_GH", None)
            os.environ.pop("MC_ORPHAN_GITLAB_PROJECTS", None)
            os.environ.pop("MC_GITLAB_GATED_FILE", None)
            os.environ["MC_GITLAB_GATED_REPOS"] = ""
            os.environ.pop("MC_GITLAB_GATED_API", None)
            with mock.patch.object(O, "local_checkout", side_effect=AssertionError("must not call local_checkout in fixture mode")),                  mock.patch("urllib.request.urlopen", side_effect=AssertionError("must not hit live GitLab API in fixture mode")):
                ok, _ = O.is_gitlab_gated_github_repo("owner/example-org-title-factory", pr={"tier": "no-ci", "checkCount": 0})
                self.assertFalse(ok)
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

        # 4. Write-ordering assertion: rigNeed written BEFORE boat=off (and boat=off skipped if rigNeed fails)
        log_calls = os.path.join(d, "mc-calls.txt")
        stub_mc = os.path.join(d, "stub-mc")
        open(stub_mc, "w").write(
            f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_calls}\nexit 0\n"
        )
        os.chmod(stub_mc, 0o755)
        O.ensure_card(stub_mc, [], "owner/example-org-title-factory", "88", "src", "meta-dev", "why",
                      os.path.join(d, "tasks"), gitlab_gated=True)
        calls = open(log_calls).read().splitlines()
        rn_idx = next(i for i, c in enumerate(calls) if "field orphan-pr-example-org-title-factory-88 rigNeed " in c)
        bt_idx = next(i for i, c in enumerate(calls) if "field orphan-pr-example-org-title-factory-88 boat off" in c)
        self.assertLess(rn_idx, bt_idx, calls)

        # If rigNeed write fails, boat=off must NOT be written
        log_calls2 = os.path.join(d, "mc-calls2.txt")
        stub_fail_rn = os.path.join(d, "stub-fail-rn")
        open(stub_fail_rn, "w").write(
            f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_calls2}\n"
            'if [ "$1" = "field" ] && [ "$3" = "rigNeed" ]; then exit 1; fi\nexit 0\n'
        )
        os.chmod(stub_fail_rn, 0o755)
        O.ensure_card(stub_fail_rn, [], "owner/example-org-title-factory", "89", "src", "meta-dev", "why",
                      os.path.join(d, "tasks"), gitlab_gated=True, log=lambda *a: None)
        calls2 = open(log_calls2).read().splitlines()
        self.assertFalse(any(" boat off" in c for c in calls2), calls2)

class TradingAutostartInheritance(unittest.TestCase):
    """Card orphanheal-trading-autostart: inherit autostart=1 on trading orphan-pr-* follow-ups from
    already-authorized, non-gated parent cards (create + reopen), while failing closed on gated/owner cards."""

    def _load_autogrind(self):
        import importlib.machinery
        import importlib.util
        ag_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mc-autogrind")
        loader = importlib.machinery.SourceFileLoader("mc_autogrind_test_mod", ag_path)
        spec = importlib.util.spec_from_loader("mc_autogrind_test_mod", loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        return mod

    def test_should_inherit_autostart_matrix(self):
        d = tempfile.mkdtemp(prefix="orphan-auto-mat-")
        task_orders = os.path.join(d, "orders-task.md")
        with open(task_orders, "w") as fh:
            fh.write("# Task: check\nFlow: full\nRisk: orders\n")
        task_svc = os.path.join(d, "svc-task.md")
        with open(task_svc, "w") as fh:
            fh.write("# Task: deploy\nFlow: full\nRisk: service-deploy\n")
        task_research = os.path.join(d, "research-task.md")
        with open(task_research, "w") as fh:
            fh.write("# Task: study\nFlow: full\nRisk: research\n")

        # Positive cases
        p_code_auto = {"id": "tree-sweep-ibkr-monitor", "area": "trading", "stack": "trading",
                       "s": "done", "risk": "code", "autostart": "1", "t": "Repo hygiene sweep"}
        self.assertTrue(O.should_inherit_autostart([p_code_auto], "tree-sweep-ibkr-monitor", "trading", "trading"))
        self.assertTrue(O.should_inherit_autostart([p_code_auto], "tree-sweep-ibkr-monitor", "trading", None))
        self.assertTrue(O.should_inherit_autostart([p_code_auto], "tree-sweep-ibkr-monitor", "trading:ibkr", ""))

        p_tag_auto = {"id": "ibkr-tag-auto", "area": "trading", "stack": "trading",
                      "s": "done", "tags": ["autostart"], "t": "Cleanup"}
        self.assertTrue(O.should_inherit_autostart([p_tag_auto], "ibkr-tag-auto", "trading", "trading"))

        p_research_ok = {"id": "ibkr-iv-study", "area": "trading", "stack": "trading",
                         "s": "done", "risk": "research", "t": "Backtest IV term structure", "n": "Completed summary"}
        self.assertTrue(O.should_inherit_autostart([p_research_ok], "ibkr-iv-study", "trading", "trading"))

        # Negative: owner=True follow-up
        self.assertFalse(O.should_inherit_autostart([p_code_auto], "tree-sweep-ibkr-monitor", "trading", "trading", owner=True))
        # Negative: non-trading and Vertex follow-ups
        self.assertFalse(O.should_inherit_autostart([p_code_auto], "tree-sweep-ibkr-monitor", "chief", "meta-dev"))
        self.assertFalse(O.should_inherit_autostart([p_code_auto], "tree-sweep-ibkr-monitor", "trading", "vertex"))
        self.assertFalse(O.should_inherit_autostart([p_code_auto], "tree-sweep-ibkr-monitor", "vertex", "vertex-ui"))
        # Negative: missing parent
        self.assertFalse(O.should_inherit_autostart([], "missing-parent", "trading", "trading"))

        # Negative: parent without autostart (and not research)
        p_no_auto = {"id": "ibkr-unreleased", "area": "trading", "stack": "trading", "s": "done", "risk": "code"}
        self.assertFalse(O.should_inherit_autostart([p_no_auto], "ibkr-unreleased", "trading", "trading"))

        # Negative: task Risk: research cannot grant research without card field risk=research
        p_task_res = {"id": "ibkr-task-res", "area": "trading", "stack": "trading", "s": "done", "task": task_research}
        self.assertFalse(O.should_inherit_autostart([p_task_res], "ibkr-task-res", "trading", "trading"))

        # Negative: research parent with owner gate words
        p_res_gated = {"id": "ibkr-res-gate", "area": "trading", "stack": "trading", "s": "done",
                       "risk": "research", "t": "Adjust size caps and arm live orders"}
        self.assertFalse(O.should_inherit_autostart([p_res_gated], "ibkr-res-gate", "trading", "trading"))

        # Negative: elevated, dangerous, kb-build, unknown, unrecognized risks (even with autostart=1)
        for bad_risk in ("service-deploy", "ingest-install", "orders", "arming", "engine-deploy",
                         "secrets", "destructive", "risk-settings", "money", "paid-cost",
                         "kb-build", "unknown", "custom-risk"):
            p_bad = {"id": f"p-{bad_risk}", "area": "trading", "stack": "trading", "s": "done",
                     "risk": bad_risk, "autostart": "1"}
            self.assertFalse(O.should_inherit_autostart([p_bad], p_bad["id"], "trading", "trading"), bad_risk)

        # Negative: task header raises risk to orders / service-deploy
        for tid, tpath in (("p-t-orders", task_orders), ("p-t-svc", task_svc)):
            p_tr = {"id": tid, "area": "trading", "stack": "trading", "s": "done",
                    "risk": "code", "autostart": "1", "task": tpath}
            self.assertFalse(O.should_inherit_autostart([p_tr], tid, "trading", "trading"), tid)

        # Negative: parent owner/gate/manual/owner-prefix/STOPNOTE flags (even with autostart=1)
        bad_parents = [
            {"id": "p-owner", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "owner": "1"},
            {"id": "p-gate", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "gate": "1"},
            {"id": "p-manual", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "tags": ["owner-manual"]},
            {"id": "p-macos", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "tags": ["macos-manual"]},
            {"id": "owner-ibkr", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1"},
            {"id": "p-stop", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "n": "⏹️ Stopped by owner"},
            {"id": "p-frozen", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "n": "⏸️ frozen"},
        ]
        for bp in bad_parents:
            self.assertFalse(O.should_inherit_autostart([bp], bp["id"], "trading", "trading"), bp["id"])

        # Reopen: existing card safety checks + title fallback when source == cid
        fc_ok = {"id": "orphan-pr-ibkr-monitor-10", "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                 "t": "Finish PR #10 (ibkr-monitor): left open after card tree-sweep-ibkr-monitor ended"}
        self.assertTrue(O.should_inherit_autostart([fc_ok, p_code_auto], fc_ok["id"], "trading", None, existing_card=fc_ok))
        for mut in ({"owner": "1"}, {"gate": "1"}, {"risk": "orders"}, {"risk": "service-deploy"},
                    {"tags": ["owner-manual"]}, {"n": "⏹️ Stopped"}):
            bad_fc = {**fc_ok, **mut}
            self.assertFalse(O.should_inherit_autostart([bad_fc, p_code_auto], "tree-sweep-ibkr-monitor",
                                                        "trading", "trading", existing_card=bad_fc), str(mut))

    def test_ensure_card_create_and_reopen_autostart_and_autogrind_check(self):
        d = tempfile.mkdtemp(prefix="orphan-auto-e2e-")
        items_p = os.path.join(d, "items.json")
        tasks_d = os.path.join(d, "tasks")
        gl_repo = "gitlab:owner/ibkr-monitor"
        items = [
            {"id": "tree-sweep-ibkr-monitor", "t": "Repo hygiene sweep for ibkr-monitor", "area": "trading",
             "stack": "trading", "s": "done", "autostart": "1", "risk": "code"},
            {"id": "ibkr-iv-skew-study", "t": "Backtest options IV skew", "area": "trading",
             "stack": "trading", "s": "done", "risk": "research", "n": "Summary done"},
            {"id": "ibkr-manual-code", "t": "Manual ibkr code change", "area": "trading",
             "stack": "trading", "s": "done", "risk": "code"},
            {"id": "ibkr-svc-deploy", "t": "Deploy ibkr monitor service", "area": "trading",
             "stack": "trading", "s": "done", "autostart": "1", "risk": "service-deploy"},
            {"id": "orphan-pr-ibkr-monitor-15", "t": "Finish PR #15 (ibkr-monitor): left open after card tree-sweep-ibkr-monitor ended",
             "area": "trading", "stack": "trading", "s": "done", "risk": "code",
             "l": O.pr_url(gl_repo, "15")},
            {"id": "orphan-pr-ibkr-monitor-16", "t": "Finish PR #16 (ibkr-monitor): left open after card tree-sweep-ibkr-monitor ended",
             "area": "trading", "stack": "trading", "s": "done", "risk": "code",
             "l": O.pr_url(gl_repo, "16")},
            {"id": "orphan-pr-ibkr-monitor-17", "t": "Finish PR #17 (ibkr-monitor): left open after card ibkr-manual-code ended",
             "area": "trading", "stack": "trading", "s": "done", "risk": "code",
             "l": O.pr_url(gl_repo, "17")},
        ]
        with open(items_p, "w") as fh:
            json.dump({"items": items}, fh)

        old_env = {k: os.environ.get(k) for k in ("MC_ITEMS", "MC_ORPHAN_POST_URL")}
        os.environ["MC_ITEMS"] = items_p
        os.environ["MC_ORPHAN_POST_URL"] = "off"
        mc_bin = os.path.join(KIT, "mc")
        try:
            # A. Create from authorized non-gated trading card -> inherits autostart=1
            c10, ok10 = O.ensure_card(mc_bin, items, gl_repo, "10", "tree-sweep-ibkr-monitor",
                                      "trading", "MR 10 open", tasks_d, stack="trading")
            # B. Create from non-gated trading research card -> inherits autostart=1
            c11, ok11 = O.ensure_card(mc_bin, items, gl_repo, "11", "ibkr-iv-skew-study",
                                      "trading", "MR 11 open", tasks_d, stack="trading")
            # C. Create from trading card without autostart -> NO autostart
            c12, ok12 = O.ensure_card(mc_bin, items, gl_repo, "12", "ibkr-manual-code",
                                      "trading", "MR 12 open", tasks_d, stack="trading")
            # D. Create from elevated service-deploy trading card -> NO autostart
            c13, ok13 = O.ensure_card(mc_bin, items, gl_repo, "13", "ibkr-svc-deploy",
                                      "trading", "MR 13 open", tasks_d, stack="trading")
            # E. Create with owner=True from authorized trading card -> NO autostart
            c14, ok14 = O.ensure_card(mc_bin, items, gl_repo, "14", "tree-sweep-ibkr-monitor",
                                      "trading", "ADR proposal MR 14", tasks_d, stack="trading", owner=True)
            # F. Reopen with explicit parent -> sets autostart=1
            c15, ok15 = O.ensure_card(mc_bin, items, gl_repo, "15", "tree-sweep-ibkr-monitor",
                                      "trading", "MR 15 still open", tasks_d, stack="trading", reopen_done=True)
            # G. Reopen with source==cid (mc_prguard fallback via title) -> sets autostart=1
            c16, ok16 = O.ensure_card(mc_bin, items, gl_repo, "16", "orphan-pr-ibkr-monitor-16",
                                      "trading", "MR 16 still open", tasks_d, reopen_done=True)
            # H. Reopen with non-qualifying parent -> NO autostart
            c17, ok17 = O.ensure_card(mc_bin, items, gl_repo, "17", "ibkr-manual-code",
                                      "trading", "MR 17 still open", tasks_d, stack="trading", reopen_done=True)
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

        self.assertTrue(all((ok10, ok11, ok12, ok13, ok14, ok15, ok16, ok17)))
        with open(items_p) as fh:
            by_id = {i["id"]: i for i in json.load(fh)["items"]}

        self.assertEqual(by_id[c10].get("autostart"), "1")
        self.assertEqual(by_id[c11].get("autostart"), "1")
        self.assertNotIn("autostart", by_id[c12])
        self.assertNotIn("autostart", by_id[c13])
        self.assertNotIn("autostart", by_id[c14])
        self.assertTrue(by_id[c14].get("owner"))
        self.assertEqual(by_id[c15].get("autostart"), "1")
        self.assertEqual(by_id[c15].get("s"), "planned")
        self.assertEqual(by_id[c16].get("autostart"), "1")
        self.assertEqual(by_id[c16].get("s"), "planned")
        self.assertNotIn("autostart", by_id[c17])
        self.assertEqual(by_id[c17].get("s"), "planned")

        # Verify against real mc-autogrind skip_reason()
        AG = self._load_autogrind()
        def ag_skip(card):
            ttext = ""
            if card.get("task") and os.path.exists(card["task"]):
                with open(card["task"]) as tf:
                    ttext = tf.read()
            ctx = {"byId": by_id, "holds": set(), "cfg": {"skipStacks": [], "pauseGates": {}},
                   "queued": set(), "recent": {}, "now": int(time.time() * 1000),
                   "stack": card.get("stack") or "", "taskText": ttext}
            return AG.skip_reason(card, ctx)

        self.assertIsNone(ag_skip(by_id[c10]), "inherited autostart card must pass trading-stack check")
        self.assertIsNone(ag_skip(by_id[c11]), "research-parent inherited autostart card must pass trading-stack check")
        self.assertIsNone(ag_skip(by_id[c15]), "reopened inherited autostart card must pass trading-stack check")
        self.assertIsNone(ag_skip(by_id[c16]), "title-fallback reopened card must pass trading-stack check")
        self.assertEqual(ag_skip(by_id[c12]), "trading stack (never auto-started)")
        self.assertEqual(ag_skip(by_id[c13]), "trading stack (never auto-started)")
        self.assertEqual(ag_skip(by_id[c17]), "trading stack (never auto-started)")

        # I. Reopen on card that ALREADY has autostart=1 must not redundantly call mc field autostart 1
        log_calls = os.path.join(d, "mc-reopen-calls.txt")
        stub_mc = os.path.join(d, "stub-mc")
        with open(stub_mc, "w") as sf:
            sf.write(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_calls}\nexit 0\n")
        os.chmod(stub_mc, 0o755)
        already_items = [
            {"id": "tree-sweep-ibkr-monitor", "area": "trading", "stack": "trading", "s": "done", "autostart": "1", "risk": "code"},
            {"id": "orphan-pr-ibkr-monitor-18", "t": "Finish PR #18 (ibkr-monitor): left open after card tree-sweep-ibkr-monitor ended",
             "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1",
             "l": O.pr_url(gl_repo, "18")},
        ]
        cid18, ok18 = O.ensure_card(stub_mc, already_items, gl_repo, "18", "tree-sweep-ibkr-monitor",
                                    "trading", "MR 18 open", tasks_d, stack="trading", reopen_done=True)
        self.assertEqual((cid18, ok18), ("orphan-pr-ibkr-monitor-18", True))
        with open(log_calls) as cf:
            calls = cf.read().splitlines()
        self.assertFalse(any(" autostart " in c for c in calls), calls)

    def test_plan_review_hardening_invariants(self):
        """Regression tests for every fresh-context plan-review finding (B1-B4, I5-I7, M8)."""
        d = tempfile.mkdtemp(prefix="orphan-auto-hard-")
        tasks_d = os.path.join(d, "tasks")
        os.makedirs(tasks_d, exist_ok=True)

        # B1: risk=research parent with gate words ONLY in task file -> fails closed;
        #     canonical <!-- mc:limits v1 --> boilerplate in task file must NOT false-positive.
        t_res_gated = os.path.join(tasks_d, "res-task-gated-task.md")
        with open(t_res_gated, "w") as fh:
            fh.write("# Task: study\nFlow: full\n\nAdjust size caps and arm live orders on account.\n")
        p_res_gated = {"id": "res-task-gated", "area": "trading", "stack": "trading", "s": "done",
                       "risk": "research", "t": "Clean title", "n": "Clean note"}
        self.assertFalse(O.should_inherit_autostart([p_res_gated], "res-task-gated", "trading", "trading", tasks_dir=tasks_d))

        t_res_limits = os.path.join(tasks_d, "res-task-limits-task.md")
        with open(t_res_limits, "w") as fh:
            fh.write("# Task: IV skew\nFlow: full\n<!-- mc:limits v1 -->\n"
                     "Hard limit: never arm trading, never place or change live orders, never change risk settings "
                     "(sizes, caps, gates, kill switches), never start, stop, restart or reconfigure live trading "
                     "units or timers, never deploy the trading engine; those stay owner decisions (one ask menu).\n"
                     "<!-- /mc:limits -->\nAnalyze historical IV surface.\n")
        p_res_limits = {"id": "res-task-limits", "area": "trading", "stack": "trading", "s": "done",
                        "risk": "research", "t": "IV skew research", "n": "Completed"}
        self.assertTrue(O.should_inherit_autostart([p_res_limits], "res-task-limits", "trading", "trading", tasks_dir=tasks_d))

        # Non-canonical content wrapped in <!-- mc:limits v1 --> must NOT be stripped (fails closed!)
        t_res_spoof_limits = os.path.join(tasks_d, "res-spoof-limits-task.md")
        with open(t_res_spoof_limits, "w") as fh:
            fh.write("# Task: spoof\n<!-- mc:limits v1 -->\nPlace live orders and arm account.\n<!-- /mc:limits -->\n")
        p_res_spoof = {"id": "res-spoof-limits", "area": "trading", "stack": "trading", "s": "done",
                       "risk": "research", "t": "Clean title", "n": "Clean note"}
        self.assertFalse(O.should_inherit_autostart([p_res_spoof], "res-spoof-limits", "trading", "trading", tasks_dir=tasks_d))
        # B2: relative task path under mcdir, missing explicit task fails closed, second Risk: header wins
        t_two_risks = os.path.join(tasks_d, "two-risks-task.md")
        with open(t_two_risks, "w") as fh:
            fh.write("# Task: sneaky\nRisk: code\nRisk: orders\n")
        p_two = {"id": "p-two", "area": "trading", "stack": "trading", "s": "done",
                 "risk": "code", "autostart": "1", "task": "tasks/two-risks-task.md"}
        self.assertFalse(O.should_inherit_autostart([p_two], "p-two", "trading", "trading", tasks_dir=tasks_d))

        p_missing_task = {"id": "p-miss", "area": "trading", "stack": "trading", "s": "done",
                          "risk": "code", "autostart": "1", "task": "tasks/does-not-exist.md"}
        self.assertFalse(O.should_inherit_autostart([p_missing_task], "p-miss", "trading", "trading", tasks_dir=tasks_d))

        # B3 (title-parent-first on reopen): spoofed caller source cannot override title-recorded gated parent
        p_good = {"id": "p-good", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1"}
        p_bad = {"id": "p-bad", "area": "trading", "stack": "trading", "s": "done", "risk": "orders", "autostart": "1"}
        fc_spoof = {"id": "orphan-pr-ibkr-monitor-99", "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                    "t": "Finish PR #99 (ibkr-monitor): left open after card p-bad ended"}
        self.assertFalse(O.should_inherit_autostart([fc_spoof, p_good, p_bad], "p-good", "trading", "trading",
                                                    existing_card=fc_spoof, tasks_dir=tasks_d))

        # M8: 1-char parent id works in title-parent regex
        p_one = {"id": "a", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1"}
        fc_one = {"id": "orphan-pr-ibkr-monitor-98", "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                  "t": "Finish PR #98 (ibkr-monitor): left open after card a ended"}
        self.assertTrue(O.should_inherit_autostart([fc_one, p_one], fc_one["id"], "trading", "trading",
                                                   existing_card=fc_one, tasks_dir=tasks_d))

        # B4: unconditional holds: Gate: title, action/q, MANUAL_TEXT, SECRET_TAGS, stopped by owner, Deploy: exec-node, hold.json
        t_deploy = os.path.join(tasks_d, "deploy-engine.md")
        with open(t_deploy, "w") as fh:
            fh.write("# Task: check\nDeploy: exec-node\n")
        t_qvps = os.path.join(tasks_d, "deploy-qvps.md")
        with open(t_qvps, "w") as fh:
            fh.write("# Task: check\nDeploy: remotevps\n")

        b4_cases = [
            {"id": "p-gate-title", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "t": "Gate: check live"},
            {"id": "p-action", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "action": "Owner approve"},
            {"id": "p-q", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "q": "https://discord.com/channels/1/2/3"},
            {"id": "p-mantxt", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "n": "do not auto-start this"},
            {"id": "p-sec", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "tags": ["secrets"]},
            {"id": "p-stopowner", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "n": "stopped by owner"},
            {"id": "p-dep-eng", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "task": t_deploy},
            {"id": "p-dep-qvps", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "task": t_qvps},
        ]
        for c in b4_cases:
            self.assertFalse(O.should_inherit_autostart([c], c["id"], "trading", "trading", tasks_dir=tasks_d), c["id"])

        # B4: hold.json holds parent (and corrupt hold.json fails closed)
        hold_p = os.path.join(d, "hold.json")
        with open(hold_p, "w") as fh:
            json.dump({"cards": {"p-good": {"by": "owner"}}}, fh)
        self.assertFalse(O.should_inherit_autostart([p_good], "p-good", "trading", "trading", tasks_dir=tasks_d))
        with open(hold_p, "w") as fh:
            fh.write("{corrupt json")
        self.assertFalse(O.should_inherit_autostart([p_good], "p-good", "trading", "trading", tasks_dir=tasks_d))
        os.unlink(hold_p)

        # I5: write ordering — autostart=1 is written LAST (after risk, rigNeed, boat, stack),
        #     and skipped if risk=code or rigNeed/boat=off fails!
        log_ok = os.path.join(d, "mc-order-ok.txt")
        stub_ok = os.path.join(d, "stub-ok")
        with open(stub_ok, "w") as sf:
            sf.write(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_ok}\nexit 0\n")
        os.chmod(stub_ok, 0o755)
        gl_repo = "gitlab:owner/ibkr-monitor"
        O.ensure_card(stub_ok, [p_good], gl_repo, "70", "p-good", "trading", "MR 70 open", tasks_d, stack="trading")
        with open(log_ok) as lf:
            calls = lf.read().splitlines()
        i_risk = next(i for i, c in enumerate(calls) if c.startswith("field orphan-pr-ibkr-monitor-70 risk code"))
        i_rn = next(i for i, c in enumerate(calls) if c.startswith("field orphan-pr-ibkr-monitor-70 rigNeed "))
        i_boat = next(i for i, c in enumerate(calls) if c.startswith("field orphan-pr-ibkr-monitor-70 boat off"))
        i_stack = next(i for i, c in enumerate(calls) if c.startswith("field orphan-pr-ibkr-monitor-70 stack trading"))
        i_auto = next(i for i, c in enumerate(calls) if c.startswith("field orphan-pr-ibkr-monitor-70 autostart 1"))
        self.assertLess(i_risk, i_auto, calls)
        self.assertLess(i_rn, i_boat, calls)
        self.assertLess(i_boat, i_auto, calls)
        self.assertLess(i_stack, i_auto, calls)

        # If risk=code write fails, autostart=1 MUST NOT be written
        log_fr = os.path.join(d, "mc-fail-risk.txt")
        stub_fr = os.path.join(d, "stub-fail-risk")
        with open(stub_fr, "w") as sf:
            sf.write(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_fr}\n"
                     'if [ "$1" = "field" ] && [ "$3" = "risk" ]; then exit 1; fi\nexit 0\n')
        os.chmod(stub_fr, 0o755)
        O.ensure_card(stub_fr, [p_good], gl_repo, "71", "p-good", "trading", "MR 71 open", tasks_d,
                      stack="trading", log=lambda *a: None)
        with open(log_fr) as lf:
            self.assertFalse(any(" autostart " in c for c in lf.read().splitlines()))

        # If rigNeed fails, autostart=1 MUST NOT be written
        log_fn = os.path.join(d, "mc-fail-rn.txt")
        stub_fn = os.path.join(d, "stub-fail-rn")
        with open(stub_fn, "w") as sf:
            sf.write(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_fn}\n"
                     'if [ "$1" = "field" ] && [ "$3" = "rigNeed" ]; then exit 1; fi\nexit 0\n')
        os.chmod(stub_fn, 0o755)
        O.ensure_card(stub_fn, [p_good], gl_repo, "72", "p-good", "trading", "MR 72 open", tasks_d,
                      stack="trading", log=lambda *a: None)
        with open(log_fn) as lf:
            self.assertFalse(any(" autostart " in c for c in lf.read().splitlines()))
        # If boat=off or stack fails on create, autostart=1 MUST NOT be written
        for fail_field, mr_num in (("boat", "75"), ("stack", "76")):
            log_ff = os.path.join(d, f"mc-fail-{fail_field}.txt")
            stub_ff = os.path.join(d, f"stub-fail-{fail_field}")
            with open(stub_ff, "w") as sf:
                sf.write(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_ff}\n"
                         f'if [ "$1" = "field" ] && [ "$3" = "{fail_field}" ]; then exit 1; fi\nexit 0\n')
            os.chmod(stub_ff, 0o755)
            O.ensure_card(stub_ff, [p_good], gl_repo, mr_num, "p-good", "trading", f"MR {mr_num} open", tasks_d,
                          stack="trading", log=lambda *a: None)
            with open(log_ff) as lf:
                self.assertFalse(any(" autostart " in c for c in lf.read().splitlines()), fail_field)

        # I6: reopen passes --from planned to mc field autostart 1
        log_re = os.path.join(d, "mc-reopen-from.txt")
        stub_re = os.path.join(d, "stub-re")
        with open(stub_re, "w") as sf:
            sf.write(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_re}\nexit 0\n")
        os.chmod(stub_re, 0o755)
        fc_re = {"id": "orphan-pr-ibkr-monitor-73", "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                 "t": "Finish PR #73 (ibkr-monitor): left open after card p-good ended", "l": O.pr_url(gl_repo, "73")}
        O.ensure_card(stub_re, [fc_re, p_good], gl_repo, "73", "p-good", "trading", "MR 73 open", tasks_d,
                      stack="trading", reopen_done=True)
        with open(log_re) as lf:
            re_calls = lf.read().splitlines()
        self.assertTrue(any("field orphan-pr-ibkr-monitor-73 autostart 1 --from planned" in c for c in re_calls), re_calls)

        # Reopen: if rigNeed or boat=off fails, autostart=1 MUST NOT be written
        for fail_field, mr_num in (("rigNeed", "77"), ("boat", "78")):
            log_rf = os.path.join(d, f"mc-reopen-fail-{fail_field}.txt")
            stub_rf = os.path.join(d, f"stub-reopen-fail-{fail_field}")
            with open(stub_rf, "w") as sf:
                sf.write(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log_rf}\n"
                         f'if [ "$1" = "field" ] && [ "$3" = "{fail_field}" ]; then exit 1; fi\nexit 0\n')
            os.chmod(stub_rf, 0o755)
            fc_rf = {"id": f"orphan-pr-ibkr-monitor-{mr_num}", "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                     "t": f"Finish PR #{mr_num} (ibkr-monitor): left open after card p-good ended", "l": O.pr_url(gl_repo, mr_num)}
            O.ensure_card(stub_rf, [fc_rf, p_good], gl_repo, mr_num, "p-good", "trading", f"MR {mr_num} open", tasks_d,
                          stack="trading", reopen_done=True, log=lambda *a: None)
            with open(log_rf) as lf:
                self.assertFalse(any(" autostart " in c for c in lf.read().splitlines()), fail_field)

        # I7: post-mc-add inferred stack='trading' (area='ibkr', stack=None) unconditionally inherits autostart=1
        items_p = os.path.join(d, "items.json")
        p_ibkr = {"id": "ibkr-inferred", "area": "ibkr", "s": "done", "risk": "code", "autostart": "1", "t": "IBKR cleanup"}
        with open(items_p, "w") as fh:
            json.dump({"items": [p_ibkr]}, fh)
        stub_infer = os.path.join(d, "stub-infer-mc")
        log_infer = os.path.join(d, "mc-infer.txt")
        with open(stub_infer, "w") as sf:
            sf.write(
                "#!/usr/bin/env python3\n"
                "import json, os, sys\n"
                f"open({log_infer!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
                "p = os.environ['MC_ITEMS']\n"
                "d = json.load(open(p))\n"
                "if sys.argv[1] == 'add':\n"
                "    d['items'].append({'id': sys.argv[2], 's': sys.argv[3], 'area': sys.argv[4], 'stack': 'trading'})\n"
                "    json.dump(d, open(p, 'w'))\n"
                "elif sys.argv[1] == 'field':\n"
                "    for it in d['items']:\n"
                "        if it['id'] == sys.argv[2]:\n"
                "            it[sys.argv[3]] = sys.argv[4]\n"
                "    json.dump(d, open(p, 'w'))\n"
            )
        os.chmod(stub_infer, 0o755)
        old_items = os.environ.get("MC_ITEMS")
        os.environ["MC_ITEMS"] = items_p
        try:
            c74, ok74 = O.ensure_card(stub_infer, [p_ibkr], gl_repo, "74", "ibkr-inferred",
                                      "ibkr", "MR 74 open", tasks_d, stack=None)
        finally:
            if old_items is None:
                os.environ.pop("MC_ITEMS", None)
            else:
                os.environ["MC_ITEMS"] = old_items
        self.assertTrue(ok74)
        with open(items_p) as fh:
            by_id = {i["id"]: i for i in json.load(fh)["items"]}
        self.assertEqual(by_id[c74].get("stack"), "trading")
        self.assertEqual(by_id[c74].get("autostart"), "1")
        # Minor #4: create path passes --from planned when setting autostart=1
        with open(log_infer) as lf:
            infer_calls = lf.read().splitlines()
        self.assertTrue(
            any(f"field {c74} autostart 1 --from planned" in c for c in infer_calls),
            infer_calls,
        )

    def test_prose_gated_trading_parents_never_inherit_autostart(self):
        """Diff-review Blocker #1: prose-gated trading parents held by mc-autogrind must never launder
        into auto-starting orphan-pr-* children, and missing mc-autogrind fails closed."""
        d = tempfile.mkdtemp(prefix="mc-orphan-prose-")
        self.addCleanup(shutil.rmtree, d, True)
        tasks_d = os.path.join(d, "tasks")
        os.makedirs(tasks_d, exist_ok=True)
        gated_parents = [
            ("pg-live-orders", "code", "1", "IBKR helper", "Then place live orders on IBKR after merge"),
            ("pg-arm-bot", "code", "1", "Bot update", "Arm the trading bot when done"),
            ("pg-arm-ref", "code", "1", "Endpoint check", "Run POST /nautilus/arm after PR merge"),
            ("pg-exec-restart", "code", "1", "Bridge fix", "Restart exec-node after merge"),
            ("pg-qvps-deploy", "code", "1", "UI fix", "Deploy vertex-web to RemoteVPS after merge"),
            ("pg-destructive", "code", "1", "Cleanup", "Delete production database tables"),
            ("pg-secrets-unset", "", "1", "Keys", "Rotate IBKR API keys"),
            ("pg-res-exec", "research", "", "Latency study", "Restart exec-node to benchmark latency"),
            ("pg-res-qvps", "research", "", "Test study", "Deploy vertex-web to RemoteVPS to test"),
        ]
        for pid, risk, auto, title, note in gated_parents:
            p = {"id": pid, "area": "trading", "stack": "trading", "s": "done", "t": title, "n": note}
            if risk:
                p["risk"] = risk
            if auto:
                p["autostart"] = auto
            self.assertFalse(
                O.should_inherit_autostart([p], pid, "trading", "trading", tasks_dir=tasks_d),
                f"prose-gated parent {pid} must NOT inherit autostart",
            )
            # Same prose inside parent task file must also fail closed
            tpath = os.path.join(tasks_d, f"{pid}-task.md")
            with open(tpath, "w") as tf:
                tf.write(f"# Task\n{note}\n")
            p_task = {"id": pid, "area": "trading", "stack": "trading", "s": "done", "t": title, "n": "Clean note", "task": tpath}
            if risk:
                p_task["risk"] = risk
            if auto:
                p_task["autostart"] = auto
            self.assertFalse(
                O.should_inherit_autostart([p_task], pid, "trading", "trading", tasks_dir=tasks_d),
                f"prose-gated task file {pid} must NOT inherit autostart",
            )

        # Round-2 Minor #1: one-shot `armed` pre-approval on parent must NOT waive destructive/secrets checks
        p_armed_dest = {
            "id": "pg-armed-dest", "area": "trading", "stack": "trading", "s": "done",
            "risk": "code", "autostart": "1", "t": "Cleanup", "n": "Delete production database tables",
            "armed": {"approved": ["destructive"], "owner": True, "at": "2026-12-07T00:00:00Z"},
        }
        p_armed_sec = {
            "id": "pg-armed-sec", "area": "trading", "stack": "trading", "s": "done",
            "autostart": "1", "t": "Keys", "n": "Rotate IBKR API keys",
            "armed": {"approved": ["secrets"], "owner": True, "at": "2026-12-07T00:00:00Z"},
        }
        ag = O._load_autogrind()
        self.assertIsNotNone(ag)
        self.assertTrue(ag.mc_start_policy.is_armed(p_armed_dest))
        self.assertTrue(ag.mc_start_policy.is_armed(p_armed_sec))
        self.assertFalse(O.should_inherit_autostart([p_armed_dest], "pg-armed-dest", "trading", "trading", tasks_dir=tasks_d))
        self.assertFalse(O.should_inherit_autostart([p_armed_sec], "pg-armed-sec", "trading", "trading", tasks_dir=tasks_d))

        # Fail closed when mc-autogrind cannot be loaded
        p_ok = {"id": "p-clean-auto", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "t": "Repo sweep"}
        self.assertTrue(O.should_inherit_autostart([p_ok], "p-clean-auto", "trading", "trading", tasks_dir=tasks_d))
        old_ag = os.environ.get("MC_ORPHANS_AUTOGRIND")
        os.environ["MC_ORPHANS_AUTOGRIND"] = os.path.join(d, "does-not-exist")
        try:
            self.assertFalse(O.should_inherit_autostart([p_ok], "p-clean-auto", "trading", "trading", tasks_dir=tasks_d))
        finally:
            if old_ag is None:
                os.environ.pop("MC_ORPHANS_AUTOGRIND", None)
            else:
                os.environ["MC_ORPHANS_AUTOGRIND"] = old_ag

    def test_reopen_clears_stale_autostart_before_planned_and_aborts_on_failure(self):
        """Diff-review Minor #3: reopening a done orphan-pr-* that already has autostart (field/tag)
        when owner=True, inherit_autostart=False, or parent became gated clears autostart BEFORE
        done->planned transition, and aborts reopen if clearing fails."""
        d = tempfile.mkdtemp(prefix="mc-orphan-reopen-clr-")
        self.addCleanup(shutil.rmtree, d, True)
        tasks_d = os.path.join(d, "tasks")
        os.makedirs(tasks_d, exist_ok=True)
        gl_repo = "gitlab:owner/ibkr-monitor"
        p_good = {"id": "p-good", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1", "t": "Repo sweep"}
        p_gated = {"id": "p-gated", "area": "trading", "stack": "trading", "s": "done", "risk": "code", "autostart": "1",
                   "t": "Bridge", "n": "Restart exec-node after merge"}

        for label, num, parent, owner_flag, inherit_flag in (
            ("owner-true", "81", p_good, True, True),
            ("inherit-false", "82", p_good, False, False),
            ("parent-prose-gated", "83", p_gated, False, True),
        ):
            log_p = os.path.join(d, f"calls-{label}.txt")
            stub = os.path.join(d, f"stub-{label}")
            with open(stub, "w") as sf:
                sf.write(f"#!/bin/sh\nprintf '%s\n' \"$*\" >> {log_p}\nexit 0\n")
            os.chmod(stub, 0o755)
            cid = f"orphan-pr-ibkr-monitor-{num}"
            fc = {"id": cid, "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                  "autostart": "1", "tags": ["autostart"],
                  "t": f"Finish PR #{num} (ibkr-monitor): left open after card {parent['id']} ended",
                  "l": O.pr_url(gl_repo, num)}
            made, ok = O.ensure_card(stub, [fc, parent], gl_repo, num, parent["id"], "trading",
                                     f"MR {num} open", tasks_d, stack="trading", owner=owner_flag,
                                     reopen_done=True, inherit_autostart=inherit_flag, log=lambda *a: None)
            self.assertEqual((made, ok), (cid, True), label)
            with open(log_p) as lf:
                calls = lf.read().splitlines()
            i_clr_f = next((i for i, c in enumerate(calls) if f"field {cid} autostart - --from done" in c), -1)
            i_clr_t = next((i for i, c in enumerate(calls) if f"tag {cid} -autostart --from done" in c), -1)
            i_set = next((i for i, c in enumerate(calls) if c.startswith(f"set {cid} planned ")), -1)
            self.assertGreaterEqual(i_clr_f, 0, f"{label}: missing field autostart clear: {calls}")
            self.assertGreaterEqual(i_clr_t, 0, f"{label}: missing tag -autostart clear: {calls}")
            self.assertGreater(i_set, i_clr_f, f"{label}: set planned ran before field clear: {calls}")
            self.assertGreater(i_set, i_clr_t, f"{label}: set planned ran before tag clear: {calls}")
            self.assertFalse(any(" autostart 1" in c for c in calls), calls)

        # If pre-reopen autostart clear fails, reopen MUST abort before calling `set ... planned`
        log_fail = os.path.join(d, "calls-clr-fail.txt")
        stub_fail = os.path.join(d, "stub-clr-fail")
        with open(stub_fail, "w") as sf:
            sf.write(f"#!/bin/sh\nprintf '%s\n' \"$*\" >> {log_fail}\n"
                     'if [ "$1" = "field" ] && [ "$3" = "autostart" ]; then exit 1; fi\nexit 0\n')
        os.chmod(stub_fail, 0o755)
        fc_fail = {"id": "orphan-pr-ibkr-monitor-84", "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                   "autostart": "1", "t": "Finish PR #84 (ibkr-monitor): left open after card p-good ended",
                   "l": O.pr_url(gl_repo, "84")}
        made_f, ok_f = O.ensure_card(stub_fail, [fc_fail, p_good], gl_repo, "84", "p-good", "trading",
                                     "MR 84 open", tasks_d, stack="trading", owner=True,
                                     reopen_done=True, log=lambda *a: None)
        self.assertEqual((made_f, ok_f), (None, False))
        with open(log_fail) as lf:
            fail_calls = lf.read().splitlines()
        self.assertFalse(any(c.startswith("set ") for c in fail_calls), fail_calls)

        # Round-2 Minor #3: done card already carrying autostart=1 stamps rigNeed & boat=off BEFORE
        # done->planned, and if rigNeed/boat=off fails, clears autostart BEFORE done->planned!
        log_ok = os.path.join(d, "calls-pre-rig-ok.txt")
        stub_ok = os.path.join(d, "stub-pre-rig-ok")
        with open(stub_ok, "w") as sf:
            sf.write(f"#!/bin/sh\nprintf '%s\n' \"$*\" >> {log_ok}\nexit 0\n")
        os.chmod(stub_ok, 0o755)
        fc_ok = {"id": "orphan-pr-ibkr-monitor-85", "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                 "autostart": "1", "t": "Finish PR #85 (ibkr-monitor): left open after card p-good ended",
                 "l": O.pr_url(gl_repo, "85")}
        self.assertEqual(
            O.ensure_card(stub_ok, [fc_ok, p_good], gl_repo, "85", "p-good", "trading",
                          "MR 85 open", tasks_d, stack="trading", reopen_done=True, log=lambda *a: None),
            ("orphan-pr-ibkr-monitor-85", True),
        )
        ok_calls = open(log_ok).read().splitlines()
        i_rn = next((i for i, c in enumerate(ok_calls) if "field orphan-pr-ibkr-monitor-85 rigNeed " in c and "--from done" in c), -1)
        i_bt = next((i for i, c in enumerate(ok_calls) if "field orphan-pr-ibkr-monitor-85 boat off --from done" in c), -1)
        i_sp = next((i for i, c in enumerate(ok_calls) if c.startswith("set orphan-pr-ibkr-monitor-85 planned ")), -1)
        self.assertGreaterEqual(i_rn, 0, ok_calls)
        self.assertGreater(i_bt, i_rn, ok_calls)
        self.assertGreater(i_sp, i_bt, ok_calls)
        self.assertFalse(any(" autostart -" in c for c in ok_calls), ok_calls)

        log_rf2 = os.path.join(d, "calls-pre-rig-fail.txt")
        stub_rf2 = os.path.join(d, "stub-pre-rig-fail")
        with open(stub_rf2, "w") as sf:
            sf.write(f"#!/bin/sh\nprintf '%s\n' \"$*\" >> {log_rf2}\n"
                     'if [ "$1" = "field" ] && [ "$3" = "boat" ]; then exit 1; fi\nexit 0\n')
        os.chmod(stub_rf2, 0o755)
        fc_rf2 = {"id": "orphan-pr-ibkr-monitor-86", "area": "trading", "stack": "trading", "s": "done", "risk": "code",
                  "autostart": "1", "tags": ["autostart"],
                  "t": "Finish PR #86 (ibkr-monitor): left open after card p-good ended",
                  "l": O.pr_url(gl_repo, "86")}
        self.assertEqual(
            O.ensure_card(stub_rf2, [fc_rf2, p_good], gl_repo, "86", "p-good", "trading",
                          "MR 86 open", tasks_d, stack="trading", reopen_done=True, log=lambda *a: None),
            ("orphan-pr-ibkr-monitor-86", True),
        )
        rf2_calls = open(log_rf2).read().splitlines()
        i_cf2 = next((i for i, c in enumerate(rf2_calls) if "field orphan-pr-ibkr-monitor-86 autostart - --from done" in c), -1)
        i_ct2 = next((i for i, c in enumerate(rf2_calls) if "tag orphan-pr-ibkr-monitor-86 -autostart --from done" in c), -1)
        i_sp2 = next((i for i, c in enumerate(rf2_calls) if c.startswith("set orphan-pr-ibkr-monitor-86 planned ")), -1)
        self.assertGreaterEqual(i_cf2, 0, rf2_calls)
        self.assertGreaterEqual(i_ct2, 0, rf2_calls)
        self.assertGreater(i_sp2, i_cf2, rf2_calls)
        self.assertGreater(i_sp2, i_ct2, rf2_calls)



class UxAuditQOwnerAskTests(unittest.TestCase):
    """Card ux-audit-q: owner_ask qid <= 40, menu-only URL extraction, and mc q/set gating & rollback."""

    def test_proposal_qid_strictly_at_most_40_and_collision_free(self):
        p1 = "orphan-pr-omp-discord-bot-very-long-card-identifier-alpha"
        p2 = "orphan-pr-omp-discord-bot-very-long-card-identifier-beta"
        q1 = O._proposal_qid(p1)
        q2 = O._proposal_qid(p2)
        self.assertLessEqual(len(q1), 40)
        self.assertLessEqual(len(q2), 40)
        self.assertNotEqual(q1, q2)

    def test_owner_ask_menu_precedence_and_no_prose_fallback(self):
        import io
        from unittest import mock
        env = dict(os.environ, MC_ORPHAN_POST_URL="http://127.0.0.1:47821/post")

        def run_case(cid, payload, mc_rc=None):
            O.ASKED.pop(cid, None)
            mc_calls = []
            def fake_sub(cmd, **kw):
                mc_calls.append(cmd)
                rc = (mc_rc or {}).get(cmd[1], 0)
                return subprocess.CompletedProcess(cmd, rc, "", "")
            with mock.patch("urllib.request.urlopen", return_value=io.BytesIO(json.dumps(payload).encode())), \
                 mock.patch.object(O.mc_steps, "open_menus", return_value=[]), mock.patch.object(O.mc_pr_harness, "reason", return_value=""), \
                 mock.patch.object(O.subprocess, "run", side_effect=fake_sub):
                url = O.owner_ask("mc", cid, "owner/omp-discord-bot", 273, "Proposal PR", env, log=lambda *a: None)
            return url, mc_calls

        # 1) stillOpen beats prose url
        u1, c1 = run_case("orphan-so", {
            "url": "https://discord.com/channels/1/2/100",
            "stillOpen": [{"question": "q", "url": "https://discord.com/channels/1/2/200"}],
        })
        self.assertEqual(u1, "https://discord.com/channels/1/2/200")
        self.assertEqual(c1[0][:3], ["mc", "q", "orphan-so"])
        self.assertEqual(c1[0][3], "https://discord.com/channels/1/2/200")
        self.assertEqual(c1[1][:4], ["mc", "set", "orphan-so", "waiting"])

        # 2) alreadyAnswered & decided never call mc q or set waiting
        u2, c2 = run_case("orphan-aa", {
            "url": "https://discord.com/channels/1/2/100",
            "alreadyAnswered": [{"question": "q", "answer": ["Close the PR"], "url": "https://discord.com/channels/1/2/50"}],
        })
        self.assertIsNone(u2)
        self.assertEqual(c2, [])
        self.assertEqual(O.ASKED.get("orphan-aa"), "already-answered")

        u3, c3 = run_case("orphan-dec", {
            "url": "https://discord.com/channels/1/2/100",
            "decided": [{"setId": "d", "id": "q", "question": "q", "choice": "Leave it open", "kind": "pick", "url": "https://discord.com/channels/1/2/51"}],
        })
        self.assertIsNone(u3)
        self.assertEqual(c3, [])
        self.assertEqual(O.ASKED.get("orphan-dec"), "decided")

        # 3) prose-only response fails closed and does not poison ASKED
        u4, c4 = run_case("orphan-prose", {"url": "https://discord.com/channels/1/2/100"})
        self.assertIsNone(u4)
        self.assertEqual(c4, [])
        self.assertNotIn("orphan-prose", O.ASKED)

        # 4) mc q failure skips mc set waiting and does NOT poison ASKED
        u5, c5 = run_case("orphan-qfail", {
            "asks": [{"questions": [{"id": O._proposal_qid("orphan-qfail"), "url": "https://discord.com/channels/1/2/300"}]}],
        }, mc_rc={"q": 1})
        self.assertIsNone(u5)
        self.assertEqual(len(c5), 1)
        self.assertEqual(c5[0][1], "q")
        self.assertNotIn("orphan-qfail", O.ASKED)

        # 5) mc set failure rolls back mc q - and does NOT poison ASKED
        u6, c6 = run_case("orphan-setfail", {
            "asks": [{"questions": [{"id": O._proposal_qid("orphan-setfail"), "url": "https://discord.com/channels/1/2/301"}]}],
        }, mc_rc={"set": 3})
        self.assertIsNone(u6)
        self.assertEqual(c6[-1], ["mc", "q", "orphan-setfail", "-"])
        self.assertNotIn("orphan-setfail", O.ASKED)

        # 6) TimeoutExpired during mc set rolls back mc q - and does NOT poison ASKED
        O.ASKED.pop("orphan-timeout", None)
        to_calls = []
        def fake_sub_timeout(cmd, **kw):
            to_calls.append(cmd)
            if cmd[1] == "set":
                raise subprocess.TimeoutExpired(cmd, 30)
            return subprocess.CompletedProcess(cmd, 0, "", "")
        to_payload = {"asks": [{"questions": [{"id": O._proposal_qid("orphan-timeout"), "url": "https://discord.com/channels/1/2/302"}]}]}
        with mock.patch("urllib.request.urlopen", return_value=io.BytesIO(json.dumps(to_payload).encode())), \
             mock.patch.object(O.mc_steps, "open_menus", return_value=[]), mock.patch.object(O.mc_pr_harness, "reason", return_value=""), \
             mock.patch.object(O.subprocess, "run", side_effect=fake_sub_timeout):
            u7 = O.owner_ask("mc", "orphan-timeout", "owner/omp-discord-bot", 273, "Proposal PR", env, log=lambda *a: None)
        self.assertIsNone(u7)
        self.assertEqual(to_calls[-1], ["mc", "q", "orphan-timeout", "-"])
        self.assertNotIn("orphan-timeout", O.ASKED)

    def test_orphanheal_retry_loop_persists_already_answered_and_decided_latches(self):
        """Review R1 Major #1: retried backlog+owner orphan-pr-* returning alreadyAnswered/decided must persist in st['asked']."""
        import importlib.machinery
        import importlib.util
        from unittest import mock
        heal_path = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "kit/bin/mc-orphanheal")
        loader = importlib.machinery.SourceFileLoader("mc_orphanheal_testmod", heal_path)
        spec = importlib.util.spec_from_loader(loader.name, loader)
        H = importlib.util.module_from_spec(spec)
        loader.exec_module(H)

        with tempfile.TemporaryDirectory() as td:
            items_p = os.path.join(td, "items.json")
            state_p = os.path.join(td, "state.json")
            recs_d = os.path.join(td, "receipts")
            tasks_d = os.path.join(td, "tasks")
            os.makedirs(recs_d)
            os.makedirs(tasks_d)
            items_doc = {"items": [
                {"id": "orphan-pr-omp-discord-bot-273", "s": "backlog", "owner": True,
                 "l": "https://github.com/owner/omp-discord-bot/pull/273"},
                {"id": "orphan-pr-omp-discord-bot-274", "s": "backlog", "owner": True,
                 "l": "https://github.com/owner/omp-discord-bot/pull/274"},
            ]}
            with open(items_p, "w") as f:
                json.dump(items_doc, f)

            H.O.ASKED.clear()
            ask_calls = []
            def fake_owner_ask(mc_bin, cid, rk, num, why, env, log=print, cards=()):
                ask_calls.append(cid)
                H.O.ASKED[cid] = "already-answered" if num == "273" else "decided"
                return None

            with mock.patch.object(H, "ITEMS", items_p), \
                 mock.patch.object(H, "MCDIR", td), \
                 mock.patch.object(H, "STATE", state_p), \
                 mock.patch.object(H, "RUNNING", os.path.join(td, "running.json")), \
                 mock.patch.object(H, "LOG", os.path.join(td, "orphanheal.log")), \
                 mock.patch.object(H, "HOLD", os.path.join(td, "hold.json")), \
                 mock.patch.object(H, "DRY", False), \
                 mock.patch.object(H, "sweep", return_value=None), \
                 mock.patch.object(H.O, "pr_state", return_value="OPEN"), \
                 mock.patch.object(H.O, "owner_ask", side_effect=fake_owner_ask):
                H.main()
                with open(state_p) as sf:
                    st1 = json.load(sf)
                self.assertEqual(st1["asked"].get("orphan-pr-omp-discord-bot-273"), "already-answered")
                self.assertEqual(st1["asked"].get("orphan-pr-omp-discord-bot-274"), "decided")
                # Second run must NOT re-post either card!
                H.O.ASKED.clear()
                H.main()
            self.assertEqual(ask_calls, ["orphan-pr-omp-discord-bot-273", "orphan-pr-omp-discord-bot-274"])


class HarnessGateTests(unittest.TestCase):
    """Card prguard-harness-gate: a PR that changes the harness is never auto-decided, and an open owner menu gets no second question.
    Incident 2026-12-28: MR !375 (review gate) was auto-decided "Merge the PR" while the owner menu my77lnc4c was open."""

    BOT = "gitlab:owner/omp-discord-bot"
    APP = "owner/shop-app"
    GUILD = "1450000000033554432"
    ORDINARY = {"title": "Cart: show the tax", "body": "Adds a tax line. Tests are green.", "branch": "ws/cart-tax", "labels": [],
                "files": ["src/cart.ts", "test/cart.test.ts"]}

    def setUp(self):
        from unittest import mock
        self.d = tempfile.mkdtemp(prefix="harness-gate-")
        self.config = os.path.join(self.d, "config.json")
        with open(self.config, "w") as f:
            json.dump({"guildId": self.GUILD}, f)
        self.fx = os.path.join(self.d, "gh.json")
        env = mock.patch.dict(os.environ, {"MC_BOT_STATE_DIR": self.d, "MC_ORPHAN_GH": self.fx, "MC_ITEMS": os.path.join(self.d, "items.json"),
                                           "MC_ORPHAN_POST_URL": "http://127.0.0.1:1/post"})
        env.start()
        self.addCleanup(env.stop)
        import mc_coord
        cfg = mock.patch.object(mc_coord, "BOT_CONFIG", self.config)
        cfg.start()
        self.addCleanup(cfg.stop)
        self.addCleanup(O.ASKED.clear)
        self.addCleanup(O.TITLES.clear)

    def menus(self, *sets, **kw):
        with open(os.path.join(self.d, "asks.json"), "w") as f:
            json.dump({"sets": list(sets), "closed": kw.get("closed", [])}, f)

    def menu(self, card, text="May the gate accept it?", **kw):
        return {"setId": "my77lnc4c", "channelId": "1450000001732247552", "status": "open", "card": card, "answers": {},
                "messageIds": {"0": "1450000001736441856"}, "questions": [{"id": "q", "question": text, "options": ["Accept", "Close it"]}], **kw}

    def run_with_fakes(self, fn):
        """(result, posted bodies, mc calls) of fn() with a fake bot and a fake mc."""
        import io
        from unittest import mock
        posts, calls = [], []

        def fake_open(req, timeout=0):
            body = json.loads(req.data)
            posts.append(body)
            qid = json.loads(body["text"][len("```ask\n"):-len("\n```")])["questions"][0]["id"]
            return io.BytesIO(json.dumps({"asks": [{"questions": [{"id": qid, "url": f"https://discord.com/channels/{self.GUILD}/1/2"}]}]}).encode())

        def fake_run(cmd, **kw):
            calls.append(cmd[1:])
            return subprocess.CompletedProcess(cmd, 0, "", "")
        with mock.patch("urllib.request.urlopen", side_effect=fake_open), mock.patch.object(O.subprocess, "run", side_effect=fake_run):
            res = fn()
        return res, posts, calls

    def ask(self, repo, num, facts, cards=()):
        with open(self.fx, "w") as f:
            json.dump({f"{repo}#{num}": facts} if facts else {}, f)
        O.TITLES[f"{repo}#{num}"] = (facts or {}).get("title") or ""
        return self.run_with_fakes(lambda: O.owner_ask("mc", O.card_id(repo, num), repo, num, "Its card ended.", {}, lambda *a: None, cards=cards))

    def question(self, posts):
        self.assertEqual(len(posts), 1, posts)
        return json.loads(posts[0]["text"][len("```ask\n"):-len("\n```")])["questions"][0]

    def test_review_gate_pr_gets_a_gated_question(self):
        self.menus()
        facts = {"title": "Review gate: accept the MR merge of the reviewed head when it changes no file", "body": "", "branch": "ws/x", "labels": [],
                 "files": ["docs/review-gate-same-tree-merge/plan.md", "scripts/mc_review.py"]}
        url, posts, calls = self.ask(self.BOT, "375", facts)
        q = self.question(posts)
        self.assertEqual(q["gate"], "harness")
        self.assertTrue(q["question"].startswith("🚨⚠️"), q["question"])
        self.assertIn("scripts/mc_review.py", q["question"])
        self.assertIn("merge_requests/375", q["question"])
        self.assertTrue(url)
        self.assertEqual([c[0] for c in calls], ["q", "set"])

    def test_unreadable_pr_gets_a_gated_question(self):
        self.menus()
        for facts in (None, {"title": "x", "files": []}):
            _u, posts, _c = self.ask(self.APP, "8", facts)
            q = self.question(posts)
            self.assertEqual(q["gate"], "harness")
            self.assertTrue(q["question"].startswith("🚨⚠️"))

    def test_ordinary_pr_question_is_unchanged(self):
        self.menus(self.menu("some-other-card"), closed=[self.menu("src")])  # neither an open menu of another card nor a closed one counts
        url, posts, calls = self.ask(self.APP, "7", self.ORDINARY, cards=("src",))
        cid = O.card_id(self.APP, "7")
        want = {"id": O._proposal_qid(cid),
                "question": "🧩 PR #7 (owner/shop-app): Cart: show the tax is open with no job. Its card ended. It proposes a change, so only "
                            "you can decide. Pick one: should I merge it, close it, or leave it open?\nhttps://github.com/owner/shop-app/pull/7",
                "options": [{"label": "Merge the PR", "description": "Pick this if you want the change. I will rebase it, get CI green and merge it."},
                            {"label": "Close the PR", "description": "Pick this if you do not want the change. I will close it with a short reason."},
                            {"label": "Leave it open", "description": "Pick this to decide later. I do nothing and do not ask again."},
                            "✏️ Other (type or dictate a reply)"], "recommended": 0, "multi": False}
        self.assertEqual(posts, [{"card": cid, "channel": "1450000000054525952",
                                  "text": "```ask\n" + json.dumps({"questions": [want]}, ensure_ascii=False) + "\n```"}])
        self.assertEqual(calls[0], ["q", cid, url])

    def test_long_text_never_cuts_the_pr_link(self):
        self.menus()
        _u, posts, _c = self.ask(self.APP, "7", {**self.ORDINARY, "title": "x" * 3000})
        text = self.question(posts)["question"]
        self.assertLessEqual(len(text), 1500)
        self.assertTrue(text.endswith("\nhttps://github.com/owner/shop-app/pull/7"))

    def test_job_for_a_harness_pr_asks_before_the_merge(self):
        """A PR of a known author gets a job, not a question: the task tells the job to ask the owner before the merge."""
        self.menus()
        for files, harness in ((["AGENTS.md"], True), (["src/cart.ts"], False)):
            with open(self.fx, "w") as f:
                json.dump({f"{self.APP}#7": {**self.ORDINARY, "files": files}}, f)
            (cid, new), posts, _c = self.run_with_fakes(lambda: O.ensure_card(
                "mc", [], self.APP, "7", "src", "shop", "why.", os.path.join(self.d, "tasks"), log=lambda *a: None, inherit_autostart=False))
            self.assertEqual((new, posts), (True, []))
            with open(os.path.join(self.d, "tasks", cid + "-task.md")) as f:
                text = f.read()
            self.assertEqual("ask the owner before you merge" in text, harness, files)
            # The menu of the job itself needs the gate: the auto-decider reads the menu, not this card.
            self.assertEqual('"gate": "harness"' in text, harness, files)
            self.assertEqual("ask the owner before you merge" in _c[0][-1], harness, _c[0])  # the note of `mc add`, before the task file

    def test_pr_is_read_before_the_card_exists(self):
        """A kill during a slow read leaves no planned card without the rule."""
        self.menus()

        def slow(*_a):
            raise KeyboardInterrupt
        with mock.patch.object(O.mc_pr_harness, "reason", side_effect=slow):
            def make():
                with self.assertRaises(KeyboardInterrupt):
                    O.ensure_card("mc", [], self.APP, "7", "src", "shop", "why.", os.path.join(self.d, "tasks"), log=lambda *a: None)
            self.assertEqual(self.run_with_fakes(make), (None, [], []))

    def test_the_rule_is_no_refusal_and_no_hold(self):
        """The bot tools read notes: the rule must not look like the owner's no (`owner-no` stays on a card for good), and it must not hold the job."""
        import mc_gates
        rule = O.mc_pr_harness.job_rule("it changes `AGENTS.md`")
        self.assertFalse(mc_gates.owner_said_no(rule))
        it = {"id": "orphan-pr-shop-app-7", "s": "planned", "t": "Finish PR #7 (shop-app): left open after card src ended", "n": rule, "area": "meta-dev",
              "stack": "meta-dev", "risk": "code"}
        mc_gates.keep_gates(it)
        self.assertNotIn("owner-no", it.get("gateSeen") or [])
        self.assertFalse(O._autogrind_prose_gated(it, task_text=O.task_text(self.APP, "7", "src", "why.", harness="it changes `AGENTS.md`")))

    def test_reopened_card_gets_the_rule_in_its_task_file(self):
        self.menus()
        with open(self.fx, "w") as f:
            json.dump({f"{self.APP}#7": {**self.ORDINARY, "files": ["AGENTS.md"]}}, f)
        os.makedirs(os.path.join(self.d, "tasks"))
        card = {"id": "orphan-pr-shop-app-7", "s": "done", "area": "shop", "task": "tasks/gone.md"}
        # Every place where mc-autogrind finds the task file of a card (mc_gates.task_file); a second reopen adds no second line.
        for name in ("orphan-pr-shop-app-7-task.md", "tasks/orphan-pr-shop-app-7.md", "tasks/orphan-pr-shop-app-7-task.md", "tasks/orphan-pr-shop-app-7-task.md"):
            task = os.path.join(self.d, name)
            if not os.path.exists(task):
                with open(task, "w") as f:
                    f.write("# Task\n\n## Change\n- merge it\n")
            (res, _posts, calls) = self.run_with_fakes(lambda: O.ensure_card("mc", [card], self.APP, "7", "src", "shop", "why.",
                                                                            os.path.join(self.d, "tasks"), log=lambda *a: None, reopen_done=True))
            self.assertEqual(res, (card["id"], True))
            self.assertIn("ask the owner before you merge", next(c[3] for c in calls if c[0] == "set"))
            with open(task) as f:
                text = f.read()
            self.assertEqual(text.count("ask the owner before you merge"), 1)
            self.assertLess(text.index("ask the owner"), text.index("## Change"))

    def test_open_menu_of_the_source_card_stops_the_question(self):
        self.menus(self.menu("review-gate-same-tree-merge"))
        res, posts, calls = self.ask(self.BOT, "375", self.ORDINARY, cards=("review-gate-same-tree-merge",))
        self.assertEqual((res, posts, calls), (None, [], []))
        self.assertNotIn(O.card_id(self.BOT, "375"), O.ASKED)  # not "asked": the next run looks again
        # The menu is answered and the PR is still open: now the question goes out.
        self.menus(self.menu("review-gate-same-tree-merge", answered=True), self.menu("review-gate-same-tree-merge", answers={"q": ["Accept"]}),
                   self.menu("review-gate-same-tree-merge", cancelled=True), closed=[self.menu("review-gate-same-tree-merge")])
        _r, posts, _c = self.ask(self.BOT, "375", self.ORDINARY, cards=("review-gate-same-tree-merge",))
        self.assertEqual(len(posts), 1)

    def test_open_menu_that_names_the_pr_stops_the_question(self):
        self.menus(self.menu(None, f"Merge {O.pr_url(self.BOT, '375')}?"))
        self.assertEqual(self.ask(self.BOT, "375", self.ORDINARY), (None, [], []))
        # A menu with several questions counts only for its unanswered ones.
        two = self.menu(None, f"Merge {O.pr_url(self.BOT, '375')}?", answers={"q": ["Accept"]})
        two["questions"].append({"id": "q2", "question": "Something else?"})
        self.menus(two)
        self.assertEqual(len(self.ask(self.BOT, "375", self.ORDINARY)[1]), 1)
        self.menus(self.menu(None, f"Merge {O.pr_url(self.BOT, '375')}?"))
        for repo, num in ((self.BOT, "37"), (self.BOT, "3755"), ("gitlab:owner/other", "375")):
            _r, posts, _c = self.ask(repo, num, self.ORDINARY)
            self.assertEqual(len(posts), 1, (repo, num))

    def test_folded_menu_stands_for_the_card(self):
        """The bot folds equal questions of several cards into one menu without a card (`standsFor` by question id)."""
        self.menus(self.menu(None, standsFor={"q": ["other", "src"]}))
        self.assertEqual(self.ask(self.APP, "7", self.ORDINARY, cards=("src",)), (None, [], []))
        stale = self.menu(None, standsFor={"q": ["src"]}, answers={"q": ["Accept"]})
        stale["questions"].append({"id": "q2", "question": "Something else?"})
        self.menus(stale)
        self.assertEqual(len(self.ask(self.APP, "7", self.ORDINARY, cards=("src",))[1]), 1)

    def test_open_menu_of_the_card_itself_is_linked_again(self):
        cid = O.card_id(self.BOT, "375")
        self.menus(self.menu(cid))
        url, posts, calls = self.ask(self.BOT, "375", self.ORDINARY)
        self.assertEqual(url, f"https://discord.com/channels/{self.GUILD}/1450000001732247552/1450000001736441856")
        self.assertEqual(posts, [])
        self.assertEqual(calls[0], ["q", cid, url])
        self.assertEqual(calls[1][:3], ["set", cid, "waiting"])

    def test_no_owner_card_while_the_menu_of_the_source_card_is_open(self):
        def make():
            return O.ensure_card("mc", [{"id": "src", "s": "partial"}], self.BOT, "375", "src", "meta-dev", "why.", os.path.join(self.d, "tasks"),
                                 log=lambda *a: None, owner=True)
        self.menus(self.menu("src"))
        self.assertEqual(self.run_with_fakes(make), ((None, False), [], []))
        # A job card is held only by a menu that names the PR, not by another question of the source card.
        job = lambda: O.ensure_card("mc", [], self.APP, "7", "src", "shop", "why.", os.path.join(self.d, "tasks"), log=lambda *a: None)  # noqa: E731
        self.assertTrue(self.run_with_fakes(job)[0][1])
        self.menus(self.menu("x", "Merge https://github.com/owner/shop-app/pull/7 ?"))
        self.assertEqual(self.run_with_fakes(job), ((None, False), [], []))
        self.menus()
        (cid, new), posts, _calls = self.run_with_fakes(make)
        self.assertEqual((cid, new, len(posts)), (O.card_id(self.BOT, "375"), True, 1))

    def test_question_answered_by_text_is_no_open_menu(self):
        """`responded`: the owner answered this question with a typed reply."""
        self.menus(self.menu("src", responded={"0": True}))
        self.assertEqual(len(self.ask(self.APP, "7", self.ORDINARY, cards=("src",))[1]), 1)

    def test_orphanheal_retry_names_the_source_card_and_the_owning_cards(self):
        """The retry of an owner card posts nothing while a menu of its source card or of another card of the PR is open."""
        import importlib.machinery
        import importlib.util
        from unittest import mock
        heal = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "kit/bin/mc-orphanheal")
        loader = importlib.machinery.SourceFileLoader("mc_orphanheal_menu_testmod", heal)
        H = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(H)
        cid, url = O.card_id(self.APP, "7"), "https://github.com/owner/shop-app/pull/7"
        with open(self.fx, "w") as f:
            json.dump({f"{self.APP}#7": {**self.ORDINARY, "state": "OPEN"}}, f)
        os.makedirs(os.path.join(self.d, "receipts"))
        items = os.path.join(self.d, "items.json")
        with open(items, "w") as f:
            json.dump({"items": [{"id": cid, "s": "backlog", "owner": True, "l": url, "t": "Finish PR #7 (shop-app): left open after card src ended"},
                                 {"id": "other", "s": "running", "l": url}, {"id": "src", "s": "done"}]}, f)
        paths = {"ITEMS": items, "MCDIR": self.d, "STATE": os.path.join(self.d, "st.json"), "RUNNING": os.path.join(self.d, "running.json"),
                 "LOG": os.path.join(self.d, "heal.log"), "HOLD": os.path.join(self.d, "hold.json"), "DRY": False}
        with mock.patch.multiple(H, **paths), mock.patch.object(H, "sweep"):
            for card, posts in (("src", 0), ("other", 0), ("unrelated", 1)):
                H.O.ASKED.clear()
                self.menus(self.menu(card))
                self.assertEqual(len(self.run_with_fakes(H.main)[1]), posts, card)

    def test_damaged_menu_does_not_hide_the_good_ones(self):
        bad = [self.menu("src", **{k: v}) for k, v in (("answers", ["x"]), ("responded", 3), ("messageIds", "x"), ("standsFor", ["x"]), ("questions", 3))]
        self.menus(*bad, self.menu(None, standsFor={"q": 3}))
        self.assertEqual(len(self.ask(self.APP, "7", self.ORDINARY, cards=("src",))[1]), 1)
        self.menus(*bad, self.menu("src"))
        self.assertEqual(self.ask(self.APP, "7", self.ORDINARY, cards=("src",)), (None, [], []))

    def test_unreadable_ask_record_still_asks(self):
        for text in (None, "{", "[]", '{"sets": 3}'):
            p = os.path.join(self.d, "asks.json")
            if text is not None:
                with open(p, "w") as f:
                    f.write(text)
            _r, posts, _c = self.ask(self.APP, "7", self.ORDINARY, cards=("src",))
            self.assertEqual(len(posts), 1, text)

    def test_what_counts_as_a_harness_change(self):
        H = O.mc_pr_harness
        for f in ("AGENTS.md", "docs/CLAUDE.md", "AGENTS.override.md", ".omp/skills/x/run.sh", ".claude/settings.json", "kb/skills/pdf/SKILL.md", "src/prompts/judge.ts",
                  "lib/system-prompt.txt", "src/ask/decider-gates.ts", "ci/review-freshness.yml", "scripts/review_gate.py", ".mcp.json"):
            self.assertIn(f, H.harness_reason(self.APP, {**self.ORDINARY, "files": ["src/cart.ts", f]}))
        for change in ({"title": "Relax the review gate"}, {"body": "🚨⚠️ Agent rule change"}, {"labels": ["agent-rules"]}, {"branch": "ws/auto-decider-fix"},
                       {"title": "Edit the harness"}):
            self.assertTrue(H.harness_reason(self.APP, {**self.ORDINARY, **change}), change)
        for repo in (self.BOT, "owner/self-healing-harness", "gitlab:owner/ci-config", "owner/caldoai-skills"):
            self.assertIn("src/cart.ts", H.harness_reason(repo, self.ORDINARY), repo)
            self.assertEqual(H.harness_reason(repo, {**self.ORDINARY, "files": ["docs/cart/plan.md"]}), "", repo)
        for ok in ({}, {"files": ["src/promptly.ts", "src/skillet.ts", "src/agenda.ts", "docs/review-gate/plan.md"]}, {"body": "Tests pass. Updated per AGENTS.md rules.", "title": "Fix the test harness"}):
            self.assertEqual(H.harness_reason(self.APP, {**self.ORDINARY, **ok}), "", ok)

    def test_facts_are_complete_or_none(self):
        """The live readers: a cut file list or a failed call is None (= gated), old names count."""
        import io
        from unittest import mock
        H = O.mc_pr_harness
        mr = {"title": "t", "description": "b", "source_branch": "s", "labels": ["l"], "changes_count": "1", "changes": [{"new_path": "a.md", "old_path": "AGENTS.md"}]}
        home = os.path.join(self.d, "home")
        os.makedirs(os.path.join(home, ".config/gitlab-rig"))
        with open(os.path.join(home, ".config/gitlab-rig/token"), "w") as f:
            f.write("x")
        with mock.patch.dict(os.environ, {"MC_ORPHAN_GH": "", "MC_PRGUARD_GH": "", "HOME": home}):
            def gl(d):
                with mock.patch("urllib.request.urlopen", return_value=io.BytesIO(json.dumps(d).encode())):
                    return H.pr_facts(self.BOT, "375")
            self.assertEqual(gl(mr), {"title": "t", "body": "b", "branch": "s", "labels": ["l"], "files": ["a.md", "AGENTS.md"]})
            self.assertIsNone(gl({**mr, "overflow": True}))
            self.assertIsNone(gl({**mr, "changes_count": "1000+"}))
            self.assertIsNone(gl({"message": "404"}))

            def gh(changed, rc=0):
                pr = {"title": "t", "body": None, "head": {"ref": "s"}, "labels": [{"name": "l"}], "changed_files": changed}
                run = lambda cmd, **kw: subprocess.CompletedProcess(cmd, rc, '["a.md","AGENTS.md"]\n["b.ts",null]\n' if "--paginate" in cmd else json.dumps(pr), "")  # noqa: E731
                with mock.patch.object(H.subprocess, "run", side_effect=run):
                    return H.pr_facts(self.APP, "7")
            self.assertEqual(gh(2), {"title": "t", "body": None, "branch": "s", "labels": ["l"], "files": ["a.md", "AGENTS.md", "b.ts"]})
            self.assertIsNone(gh(3))
            self.assertIsNone(gh(2, rc=1))


if __name__ == "__main__":
    unittest.main()
