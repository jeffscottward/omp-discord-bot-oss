#!/usr/bin/env python3
"""e2e fixtures for the PR lifecycle guard (card pr-lifecycle-guard, owner hard rule 2026-11-25).
Run: python3 -W ignore scripts/test_mc_prguard.py
Every case uses a scratch tracker (MC_ITEMS), fixture PR lists (MC_PRGUARD_GH, MC_ORPHAN_GH), a fake `gh` that always
fails (no network), a scratch running.json, mc-spawn.log and guard state. The real tracker is never read or written."""
import json, os, subprocess, sys, tempfile, time, unittest
from datetime import datetime, timezone

KIT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "kit", "bin")
sys.path.insert(0, KIT)
import mc_prguard as G  # noqa: E402
import mc_orphans as O  # noqa: E402

REPO = "owner/vertex-research-public"
U = lambda n: f"https://github.com/{REPO}/pull/{n}"  # noqa: E731
CREATED = "2026-11-20T00:00:00Z"


def gh_pr(n, mergeable="CONFLICTING"):
    return {"number": n, "url": U(n), "title": f"PR {n}", "isDraft": False, "mergeable": mergeable,
            "mergeStateStatus": "DIRTY" if mergeable == "CONFLICTING" else "CLEAN", "statusCheckRollup": [], "createdAt": CREATED}


class Base(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="prguard-e2e-")
        os.makedirs(os.path.join(self.d, "receipts"))
        os.makedirs(os.path.join(self.d, "bin"))
        gh = os.path.join(self.d, "bin", "gh")
        open(gh, "w").write("#!/bin/sh\necho 'fake gh: no network in tests' >&2\nexit 1\n")
        os.chmod(gh, 0o755)
        self.items = os.path.join(self.d, "items.json")
        self.ghfx = os.path.join(self.d, "prlists.json")
        self.orphfx = os.path.join(self.d, "prstates.json")
        self.running = os.path.join(self.d, "running.json")
        self.spawnlog = os.path.join(self.d, "mc-spawn.log")
        open(self.spawnlog, "w").close()
        self.set_running([])
        self.env = {**os.environ, "PATH": os.path.join(self.d, "bin") + ":" + os.environ.get("PATH", ""),
                    "MC_ITEMS": self.items, "MC_PRGUARD_GH": self.ghfx, "MC_ORPHAN_GH": self.orphfx,
                    "MC_PRWATCH_RUNNING": self.running, "MC_PRGUARD_SPAWNLOG": self.spawnlog,
                    "MC_PRGUARD_STATE": os.path.join(self.d, "state.json"), "MC_PRGUARD_CI_LEDGER": os.path.join(self.d, "ci.json"),
                    "MC_PRGUARD_POST_URL": "off", "MC_ORPHAN_POST_URL": "off", "MC_PRWATCH_STATE": os.path.join(self.d, "pw.json"),
                    "MC_PRWATCH_LOG": os.path.join(self.d, "prwatch.log"), "MC_PRWATCH_PRSTATE": os.path.join(self.d, "prstate.json"),
                    "MC_PRGUARD_LOG": os.path.join(self.d, "prguard.log"), "MC_BIN": os.path.join(KIT, "mc"),
                    "MC_PRGUARD_OUTCOMES": os.path.join(self.d, "outcomes.jsonl"),
                    "OMP_KIT_ENV": os.path.join(self.d, "kit.env"), "HERDR_PANE_ID": "", "OMP_GATE_RUN": "", "MC_AUTO": "",
                    "MC_PRGUARD": "", "MC_ORPHAN_GITLAB_PROJECTS": "off", "MC_GITLAB_GATED_FILE": "off",
                    "MC_GITLAB_GATED_REPOS": "", "MC_GITLAB_GATED_API": "off",
                    "MC_BOT_STATE_DIR": os.path.join(self.d, "bot"), "MC_COORD_BOT_CONFIG": os.path.join(self.d, "bot-config.json")}
        open(self.env["OMP_KIT_ENV"], "w").close()

    def set_running(self, jobs):
        json.dump({"generated": datetime.now(timezone.utc).isoformat(), "jobs": jobs}, open(self.running, "w"))

    def write(self, items, lists, states=None):
        json.dump({"items": items}, open(self.items, "w"))
        json.dump(lists, open(self.ghfx, "w"))
        json.dump(states or {}, open(self.orphfx, "w"))

    def receipt(self, card, result, summary, evidence=(), **kw):
        json.dump({"card": card, "result": result, "summary": summary, "evidence": list(evidence),
                   "tsMs": int(time.time() * 1000) - 3_600_000, "ts": "2026-11-25", **kw},
                  open(os.path.join(self.d, "receipts", f"{card}.json"), "w"))

    def tick(self, dry=False):
        r = subprocess.run([sys.executable, os.path.join(KIT, "mc-prwatch"), "--guard", *(["--dry-run"] if dry else [])],
                           env=self.env, capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def mc(self, *args):
        return subprocess.run([os.path.join(KIT, "mc"), *args], env=self.env, capture_output=True, text=True, timeout=60)

    def ids(self):
        return {i["id"]: i for i in json.load(open(self.items))["items"]}

    def tick_log(self):
        return open(os.path.join(self.d, "prguard-tick.log")).read()


class Guard(Base):
    def test_incident_411_blocked_card_resumed_once(self):
        """PR only in a blocked receipt, card blocked, blocker done, no live job -> one resume (planned p0), then queued."""
        self.write([{"id": "openbb-iv", "s": "blocked", "t": "OpenBB IV", "area": "vertex", "blockedBy": ["kb-model"], "n": "waits"},
                    {"id": "kb-model", "s": "done", "t": "kb"}],
                   {REPO: [gh_pr(411)]})
        self.receipt("openbb-iv", "blocked", "PR #411 merged with origin/main, pushed; blocked on kb-chat", [U(411)], blockedBy=["kb-model"])
        out = self.tick()
        c = self.ids()["openbb-iv"]
        self.assertEqual(c["s"], "planned", out)
        self.assertEqual(c.get("priority"), "p0")
        self.assertIn("🛡️ PR guard", c["n"])
        log = self.tick_log()
        self.assertIn(f"{U(411)} tier=conflicts class=none", log)
        self.assertIn("action=resume openbb-iv", log)
        # Second forced tick: the card is queued now; no second action, one row per PR.
        self.tick()
        log2 = self.tick_log()
        self.assertIn("class=queued:openbb-iv", log2)
        self.assertIn("0 action(s)", log2)
        snap = json.load(open(os.path.join(self.d, "prguard.json")))
        self.assertEqual(snap["cards"]["openbb-iv"]["pr"], U(411))

    def test_live_job_no_action(self):
        self.write([{"id": "w1", "s": "running", "job": "wB:p1", "l": U(5)}], {REPO: [gh_pr(5)]})
        self.set_running([{"id": "wB:p1", "status": "working"}])
        self.tick()
        self.assertEqual(self.ids()["w1"]["s"], "running")
        self.assertIn("class=live:w1", self.tick_log())
        self.assertIn("0 action(s)", self.tick_log())

    def test_done_card_open_pr_creates_canonical_card(self):
        self.write([{"id": "d1", "s": "done", "area": "vertex", "stack": "vertex", "t": "done work", "l": U(7)}], {REPO: [gh_pr(7)]})
        self.tick()
        c = self.ids().get("orphan-pr-vertex-research-public-7")
        self.assertIsNotNone(c, self.tick_log())
        self.assertEqual((c["s"], c.get("priority"), c.get("l")), ("planned", "p0", U(7)))

    def test_done_canonical_card_reopened(self):
        """Incident orphan-pr-...-407: the follow-up card was set done while its PR stayed open."""
        cid = "orphan-pr-vertex-research-public-407"
        self.write([{"id": cid, "s": "done", "area": "vertex", "t": "Finish PR #407", "l": U(407), "n": "done: superseded"},
                    {"id": "src", "s": "done", "t": "x", "l": U(407)}], {REPO: [gh_pr(407)]})
        self.tick()
        c = self.ids()[cid]
        self.assertEqual((c["s"], c.get("priority")), ("planned", "p0"), self.tick_log())
        self.assertIn("Reopened", c["n"])

    def test_run_cap_escalates_and_holds(self):
        """Owner interjection: many 'Finish PR' runs without a merge -> hold (until) + one alert, no new start."""
        cid = "orphan-pr-vertex-research-public-410"
        self.write([{"id": cid, "s": "planned", "area": "vertex", "t": "Finish PR #410", "l": U(410)}], {REPO: [gh_pr(410)]})
        with open(self.spawnlog, "w") as f:
            for h in (1, 2, 3):
                f.write(f"2026-11-2{h} 10:00:00 spawned 🤖 Finish PR #410: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack vertex\n")
        out = self.tick()
        c = self.ids()[cid]
        self.assertTrue(c.get("until"), out)
        self.assertIn("run cap", c["n"])
        self.assertIn("escalate", self.tick_log())
        st = json.load(open(self.env["MC_PRGUARD_STATE"]))
        self.assertTrue(st["prs"][f"{REPO}#410"]["escalated"])
        self.assertIn(f"{REPO}#410", json.load(open(os.path.join(self.d, "prguard.json")))["escalated"])
        self.tick()
        self.assertIn("0 action(s)", self.tick_log())  # held: no second escalation, no resume

    def test_run_cap_holds_receipt_linked_card_and_hold_end_allows_one_run(self):
        """Review finding 1: the card that has the PR only in its receipt is the one that is started; it is held."""
        self.write([{"id": "openbb-iv", "s": "planned", "t": "x", "area": "vertex"}], {REPO: [gh_pr(411)]})
        self.receipt("openbb-iv", "blocked", "PR #411 rebased; blocked on kb-chat", [U(411)])
        st = {"prs": {f"{REPO}#411": {"since": 1, "firstHeal": 1795000000000, "url": U(411), "alerted": True}}}
        json.dump(st, open(self.env["MC_PRGUARD_STATE"], "w"))
        with open(self.spawnlog, "w") as f:
            for h in (1, 2, 3):
                f.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card openbb-iv stack vertex\n")
        self.tick()
        c = self.ids()["openbb-iv"]
        self.assertTrue(c.get("until"), self.tick_log())
        # Hold over (escalatedAt 25 h ago): one more run allowed (cap 1), then the next hold.
        st = json.load(open(self.env["MC_PRGUARD_STATE"]))
        st["prs"][f"{REPO}#411"]["escalatedAt"] = int(time.time() * 1000) - 25 * 3600_000
        json.dump(st, open(self.env["MC_PRGUARD_STATE"], "w"))
        d = json.load(open(self.items)); d["items"][0].pop("until", None); d["items"][0]["s"] = "partial"
        json.dump(d, open(self.items, "w"))
        self.tick()
        self.assertEqual(self.ids()["openbb-iv"]["s"], "planned", self.tick_log())  # resumed once
        st = json.load(open(self.env["MC_PRGUARD_STATE"]))
        self.assertEqual((st["prs"][f"{REPO}#411"].get("cap"), st["prs"][f"{REPO}#411"].get("escalated")), (1, False))

    def test_ci_wait_and_cooldown(self):
        self.write([{"id": "c1", "s": "partial", "t": "x", "l": U(40)}], {REPO: [gh_pr(40)]})
        ts = int(time.time() * 1000) - 3_600_000
        self.receipt("c1", "blocked", "waiting on CI: PR #40, run x", [U(40)], tsMs=ts)
        json.dump({f"c1:{ts}": {"card": "c1", "first": ts}}, open(self.env["MC_PRGUARD_CI_LEDGER"], "w"))
        self.tick()
        self.assertIn("class=ci-wait:c1", self.tick_log())
        json.dump({f"c1:{ts}": {"card": "c1", "first": ts, "cannot": ts}}, open(self.env["MC_PRGUARD_CI_LEDGER"], "w"))
        self.tick()
        self.assertIn("action=resume c1", self.tick_log())  # ci_watch cannot watch it: nobody owns it
        d = json.load(open(self.items)); d["items"][0]["s"] = "partial"; json.dump(d, open(self.items, "w"))
        self.tick()
        self.assertIn("action=wait", self.tick_log())  # cooldown: one action per PR per 30 min

    def test_card_held_by_ci_watch_is_ci_wait(self):
        """Card ci-watch-respect-blockedby: held for a blocker nobody works on, or released with its new CI still running."""
        old = int(time.time() * 1000) - 8 * 86_400_000
        self.write([{"id": "c1", "s": "partial", "t": "x", "l": U(40), "blockedBy": "b1"}, {"id": "b1", "s": "partial", "t": "b"}],
                   {REPO: [gh_pr(40)]})
        self.receipt("c1", "blocked", "waiting on CI: PR #40, run x", [U(40)], tsMs=old)
        for led in ({"heldAt": old, "ciDone": old, "held": ["b1"]}, {"heldAt": old}, {"heldAt": old, "alertedStuck": old}):
            json.dump({f"c1:{old}": {"card": "c1", "first": old, **led}}, open(self.env["MC_PRGUARD_CI_LEDGER"], "w"))
            self.tick()
            self.assertIn("class=ci-wait:c1", self.tick_log())
            self.assertEqual(self.ids()["c1"]["s"], "partial")
        # the resume was queued and nothing came of it, or ci_watch cannot read the CI: the guard takes over as before
        for led in ({"ciDone": old}, {"cannot": old}, {"stuck": old, "alertedStuck": old}):
            json.dump({f"c1:{old}": {"card": "c1", "first": old, "heldAt": old, **led}}, open(self.env["MC_PRGUARD_CI_LEDGER"], "w"))
            json.dump({}, open(self.env["MC_PRGUARD_STATE"], "w"))
            d = json.load(open(self.items)); d["items"][0]["s"] = "partial"; json.dump(d, open(self.items, "w"))
            self.tick()
            self.assertIn("action=resume c1", self.tick_log(), led)

    def test_card_with_owner_action_is_question(self):
        self.write([{"id": "pa", "s": "partial", "t": "x", "l": U(41), "action": "Pick one"}], {REPO: [gh_pr(41)]})
        self.tick()
        self.assertIn("class=question:pa", self.tick_log())
        self.assertEqual(self.ids()["pa"]["s"], "partial")

    def test_orphanheal_skips_escalated(self):
        self.write([{"id": "d1", "s": "done", "t": "x", "area": "mc", "l": U(50)}], {REPO: [gh_pr(50)]}, {f"{REPO}#50": "OPEN"})
        json.dump({"generated": int(time.time() * 1000), "escalated": [f"{REPO}#50"], "cards": {}, "prs": []},
                  open(os.path.join(self.d, "prguard.json"), "w"))
        env = dict(self.env, MC_ORPHAN_LOG=os.path.join(self.d, "orph.log"), MC_ORPHAN_STATE=os.path.join(self.d, "orph.json"))
        r = subprocess.run([os.path.join(KIT, "mc-orphanheal")], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("orphan-pr-vertex-research-public-50", self.ids())
        self.assertIn("the PR guard owns", r.stdout)

    def test_run_cap_keeps_umbrella_card_free(self):
        """Round-2 review: a planned card that only names the PR in its note is not held."""
        cid = "orphan-pr-vertex-research-public-70"
        self.write([{"id": "u1", "s": "planned", "t": "sweep", "n": f"also covers {U(70)}"},
                    {"id": cid, "s": "planned", "t": "Finish PR #70", "l": U(70)}], {REPO: [gh_pr(70)]})
        with open(self.spawnlog, "w") as f:
            for h in (1, 2, 3):
                f.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack vertex\n")
        self.tick()
        ids = self.ids()
        self.assertTrue(ids[cid].get("until"), self.tick_log())
        self.assertFalse(ids["u1"].get("until"), self.tick_log())

    def test_stale_r16_action_incident_resumed(self):
        """Incident card: R16 wrote 'Answer the open question menu (link)' while it waited on a card that is done now."""
        self.write([{"id": "openbb-iv", "s": "blocked", "t": "x", "blockedBy": ["kb"], "action": "Answer the open question menu (link)",
                     "l": U(411)}, {"id": "kb", "s": "done", "t": "kb"}], {REPO: [gh_pr(411)]})
        self.tick()
        c = self.ids()["openbb-iv"]
        self.assertEqual(c["s"], "planned", self.tick_log())
        self.assertFalse(c.get("action"))

    def test_src_question_action_kept(self):
        """Round-3 review: R11 --src writes ACT_SRC for a real owner question; it is never treated as stale."""
        self.write([{"id": "bq", "s": "blocked", "t": "x", "blockedBy": ["kb"], "src": "https://discord.com/channels/1/2/3",
                     "action": "Read the linked message and reply in Discord", "l": U(412)}, {"id": "kb", "s": "done", "t": "kb"}],
                   {REPO: [gh_pr(412)]})
        self.tick()
        self.assertIn("class=question:bq", self.tick_log())
        self.assertEqual(self.ids()["bq"]["s"], "blocked")

    def test_running_card_counts_as_live(self):
        """Boat jobs are not in running.json: a running card is never resumed under its job."""
        self.write([{"id": "boat", "s": "running", "job": "wB:p2YM", "t": "x", "l": U(60)}], {REPO: [gh_pr(60)]})
        self.tick()
        self.assertIn("class=live:boat", self.tick_log())
        self.assertEqual(self.ids()["boat"]["s"], "running")

    def test_hold_lifted_on_merge(self):
        cid = "orphan-pr-vertex-research-public-71"
        self.write([{"id": cid, "s": "planned", "t": "Finish", "l": U(71)},
                    {"id": "src", "s": "partial", "t": "src", "n": f"see {U(71)}"}], {REPO: [gh_pr(71)]})
        with open(self.spawnlog, "w") as f:
            for h in (1, 2, 3):
                f.write(f"2026-11-2{h} 10:00:00 spawned x: tab t pane p cwd /x card {cid} stack v\n")
        self.tick()
        ids = self.ids()
        self.assertFalse(ids["src"].get("until"), "a card that only names the PR is not held")
        self.assertTrue(ids[cid].get("until"))
        json.dump({REPO: []}, open(self.ghfx, "w"))  # merged
        self.tick()
        ids = self.ids()
        self.assertFalse(ids[cid].get("until"), "the guard's own hold is lifted on merge")

    def test_merged_pr_recovers_episode(self):
        self.write([{"id": "p1", "s": "partial", "t": "x", "l": U(9)}], {REPO: [gh_pr(9)]})
        self.tick()
        self.assertEqual(self.ids()["p1"]["s"], "planned")
        json.dump({REPO: []}, open(self.ghfx, "w"))  # merged: not in the open list
        self.tick()
        self.assertNotIn(f"{REPO}#9", json.load(open(self.env["MC_PRGUARD_STATE"])).get("prs", {}))
        self.assertIn("recovered", open(self.env["MC_PRGUARD_LOG"]).read())

    def test_unknown_repo_no_action(self):
        self.write([{"id": "p1", "s": "partial", "t": "x", "l": U(9)}], {REPO: "error"})
        self.tick()
        self.assertEqual(self.ids()["p1"]["s"], "partial")
        self.assertIn(f"unknown: {REPO}", self.tick_log())

    def test_owner_question_and_open_blocker_are_owners(self):
        self.write([{"id": "q1", "s": "waiting", "t": "x", "l": U(11), "q": "https://discord.com/channels/1/2/3", "action": "Pick"},
                    {"id": "b1", "s": "blocked", "t": "y", "l": U(12), "blockedBy": ["dep"]},
                    {"id": "dep", "s": "running", "job": "wB:p7"}],
                   {REPO: [gh_pr(11), gh_pr(12)]})
        self.set_running([{"id": "wB:p7", "status": "working"}])
        self.tick()
        log = self.tick_log()
        self.assertIn("class=question:q1", log)
        self.assertIn("class=blocker:b1 waits on dep", log)
        self.assertIn("0 action(s)", log)

    def test_dry_run_writes_nothing(self):
        self.write([{"id": "p1", "s": "partial", "t": "x", "l": U(9)}], {REPO: [gh_pr(9)]})
        out = self.tick(dry=True)
        self.assertIn("DRY resume p1", out)
        self.assertEqual(self.ids()["p1"]["s"], "partial")
        self.assertFalse(os.path.exists(os.path.join(self.d, "prguard-tick.log")))

    def test_third_party_pr_goes_to_owner(self):
        pr = dict(gh_pr(30), author={"login": "app/dependabot"})
        self.write([{"id": "d1", "s": "done", "t": "x", "area": "mc", "l": U(30)}], {REPO: [pr]})
        self.tick()
        c = self.ids()["orphan-pr-vertex-research-public-30"]
        self.assertEqual(c["s"], "backlog")
        self.assertIn(c.get("owner"), (True, "1", 1, "true"))
        self.assertNotEqual(c.get("priority"), "p0")
        self.tick()
        self.assertIn("class=question:orphan-pr-vertex-research-public-30", self.tick_log())

    def test_action_cap(self):
        self.write([{"id": f"p{n}", "s": "partial", "t": "x", "l": U(n)} for n in range(1, 8)], {REPO: [gh_pr(n) for n in range(1, 8)]})
        self.tick()
        self.assertEqual(sum(1 for i in self.ids().values() if i["s"] == "planned"), G.MAX_ACTS)
        self.assertIn("deferred", self.tick_log())


class CloseGuard(Base):
    def setUp(self):
        super().setUp()
        self.write([{"id": "c1", "s": "partial", "t": "x", "area": "mc", "l": U(20)},
                    {"id": "succ", "s": "planned", "t": "y", "l": U(20)},
                    {"id": "m1", "s": "partial", "t": "z", "l": U(21)}],
                   {REPO: [gh_pr(20)]}, {f"{REPO}#20": "OPEN", f"{REPO}#21": "MERGED"})

    def test_set_done_refused_while_pr_open(self):
        r = self.mc("set", "c1", "done", "superseded by succ")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("still OPEN", r.stderr)
        self.assertEqual(self.ids()["c1"]["s"], "partial")

    def test_set_done_allowed_with_live_successor(self):
        d = json.load(open(self.items))
        next(i for i in d["items"] if i["id"] == "succ").update({"s": "running", "job": "wB:p3"})
        json.dump(d, open(self.items, "w"))
        self.set_running([{"id": "wB:p3", "status": "working"}])
        r = self.mc("set", "c1", "done", "superseded by succ")
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_set_done_allowed_when_merged_and_for_prwatch(self):
        self.assertEqual(self.mc("set", "m1", "done", "merged").returncode, 0)
        env = dict(self.env, MC_AUTO="mc-prwatch")
        r = subprocess.run([os.path.join(KIT, "mc"), "set", "c1", "done", "x"], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_receipt_done_refused_then_followup_ok(self):
        base = ["receipt", "c1", "done", "Work done; superseded by succ", "--verified", "tests", "--evidence", "tests ok",
                "--flow", "short", "--decisions-none"]
        r = self.mc(*base)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--followup", r.stderr)
        r = self.mc(*base, "--followup", "succ")
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_ci_wait_receipt_without_url_warns(self):
        r = self.mc("receipt", "c1", "blocked", "waiting on CI: PR #20, run x, 4 jobs queued ahead since 10:00Z")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("should name the PR URL", r.stderr)
        r = self.mc("receipt", "c1", "blocked", "waiting on CI: PR #20, run x", "--evidence", U(20))
        self.assertNotIn("should name the PR URL", r.stderr)


class Units(unittest.TestCase):
    def test_tier_and_classes(self):
        self.assertEqual(G.pr_tier(gh_pr(1))[0], "conflicts")
        self.assertEqual(G.gitlab_tier({"detailed_merge_status": "ci_still_running"})[0], "ci-pending")
        ctx = {"byId": {"dep": {"id": "dep", "s": "partial"}}, "held": set(), "rj": {"jobs": []}, "mcdir": "/nonexistent",
               "ci": {}, "now": time.time()}
        # A blocker that is itself ownerless (partial, no job) owns nothing: the PR is ownerless.
        self.assertEqual(G.classify([{"id": "a", "s": "blocked", "blockedBy": ["dep"]}], ctx)[0], "none")
        self.assertEqual(G.classify([{"id": "a", "s": "partial", "n": "⏹️ Stopped: by owner"}], ctx)[0], "stopped")
        self.assertEqual(G.classify([{"id": "a", "s": "backlog", "owner": "1"}], ctx)[0], "question")

    def test_live_claim_owns_pr(self):
        """MR !306 (2026-12-23): a Discord run took over an ended pane job; `job` was empty, its branch claim was live."""
        from unittest import mock
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ):
            os.environ.pop("MC_COORD", None)
            os.makedirs(os.path.join(d, "receipts"))
            now = time.time()
            ctx = {"byId": {}, "held": set(), "rj": {"jobs": []}, "mcdir": d, "ci": {}, "now": now}
            card = {"id": "a", "s": "partial"}

            def claim(owner, age_min):
                ts = int(now * 1000) - age_min * 60_000
                json.dump({"claims": [{"resource": "branch:r:ws/a", "card": owner, "pane": "wB:p1", "ts": ts, "renewed": ts}]},
                          open(os.path.join(d, "coord.json"), "w"))

            self.assertEqual(G.classify([card], ctx)[0], "none")  # no coord.json
            claim("a", 5)
            self.assertEqual(G.classify([card], ctx), ("live", "a"))
            dep = {"id": "z", "s": "blocked", "blockedBy": ["a"]}
            zctx = {**ctx, "byId": {"a": card}}
            self.assertEqual(G.classify([dep], zctx)[0], "blocker")  # the blocking card has a live run
            # Owner states keep their own class while the claim is fresh.
            self.assertEqual(G.classify([{**card, "n": "⏹️ Stopped: by owner"}], ctx)[0], "stopped")
            self.assertEqual(G.classify([{**card, "q": "https://discord.com/x"}], ctx)[0], "question")
            for state in ("planned", "backlog"):  # a crashed job's status must not skip the run cap of a queued card
                self.assertEqual(G.classify([{**card, "s": state}], ctx)[0], "queued")
            for bad in ("[]", "null", '"x"', '{"tsMs": Infinity}'):  # a bad receipt never stops the tick
                open(os.path.join(d, "receipts", "bad.json"), "w").write(bad)
                self.assertTrue(G.card_active({"id": "bad", "s": "partial", "beat": int(now * 1000)}, ctx), bad)
            claim("a", 31)
            self.assertEqual(G.classify([card], ctx)[0], "none")  # expired
            self.assertEqual(G.classify([dep], zctx)[0], "none")
            self.assertEqual(G.classify([{**card, "beat": int(now * 1000)}], ctx)[0], "live")  # a beat renews it
            claim("b", 5)
            self.assertEqual(G.classify([card], ctx)[0], "none")  # another card's claim
            for bad in ({"claims": 5}, {"status": ["x"]}, {"status": {"a": "x"}}, {"status": {"a": {"ts": "abc"}}},
                        {"claims": [None, {"card": "a", "ts": {"x": 1}, "renewed": "abc"}]}):
                json.dump(bad, open(os.path.join(d, "coord.json"), "w"))
                self.assertEqual(G.classify([card], ctx)[0], "none", bad)  # a bad row never stops the tick
            claim("a", 5)
            json.dump({"card": "a", "result": "blocked", "tsMs": int(now * 1000)}, open(os.path.join(d, "receipts", "a.json"), "w"))
            self.assertEqual(G.classify([card], ctx)[0], "none")  # the receipt ended the claim

    def test_review_freshness_newest_run_wins(self):
        # Card safo-review-sha-ci-mr: a PR body edit starts a new review-freshness run on the same head.
        def run(wf, rid, concl):
            return {"__typename": "CheckRun", "workflowName": wf, "name": wf, "status": "COMPLETED", "conclusion": concl,
                    "detailsUrl": f"https://github.com/o/r/actions/runs/{rid}/job/1"}
        pr = dict(gh_pr(1, mergeable="MERGEABLE"), isDraft=False, reviewDecision="")
        pr["statusCheckRollup"] = [run("review-freshness", 5, "FAILURE"), run("review-freshness", 6, "SUCCESS"),
                                   run("CI", 4, "SUCCESS")]
        self.assertEqual(G.pr_tier(pr), ("ready", "2 checks green"))
        pr["statusCheckRollup"] = [run("review-freshness", 6, "FAILURE"), run("review-freshness", 5, "SUCCESS")]
        self.assertEqual(G.pr_tier(pr)[0], "ci-failing")
        # Other workflows keep counting an older failed run.
        pr["statusCheckRollup"] = [run("CI", 1, "FAILURE"), run("CI", 2, "SUCCESS")]
        self.assertEqual(G.pr_tier(pr)[0], "ci-failing")

    def test_done_receipt_links_only_promised_prs(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "receipts"))
            json.dump({"card": "x", "result": "done", "tsMs": int(time.time() * 1000), "summary": f"merged {U(1)}; see {U(2)} for context",
                       "evidence": [f"{U(3)} still open"]}, open(os.path.join(d, "receipts", "x.json"), "w"))
            inv = G.inventory([{"id": "x", "s": "done"}], d, time.time() * 1000)
            self.assertEqual(sorted(k[1] for k in inv), ["3"])

    def test_named_mr_ignores_prepositions(self):
        self.assertEqual(O.promised_prs("follow-up via MR !5 still open", []), [])

    def test_ensure_card_reopen_done_only_when_asked(self):
        items = [{"id": "orphan-pr-foo-12", "s": "done", "l": "https://github.com/owner/foo/pull/12"}]
        self.assertEqual(O.ensure_card("/nonexistent-mc", items, "owner/foo", "12", "src", "mc", "why", "/tmp"), (None, False))
        self.assertEqual(O.ensure_card("/nonexistent-mc", items, "owner/foo", "12", "src", "mc", "why", "/tmp", dry=True,
                                       log=lambda m: None, reopen_done=True), ("orphan-pr-foo-12", True))

class AlertFormat(Base):
    def test_prguard_alert_bullet_links_unowned_escalate_and_recovery(self):
        agents = os.path.join(self.d, "agents.json")
        json.dump([{"machine": "rig", "paneId": "wB:p42", "channelId": "1450000001266679808", "archived": False}], open(agents, "w"))
        self.env["MC_DASHBOARD_URL"] = "https://dash.test/reports/chief/"
        self.env["MC_SPAWN_AGENTS"] = agents

        # 1. Unowned alert with by_id job channel resolution
        items = [{"id": "c-unowned", "s": "partial", "job": "wB:p42", "l": U(9991)}]
        self.write(items, {REPO: [gh_pr(9991)]})
        out_unowned = self.tick(dry=True)
        self.assertIn("🛡️ **PR guard — unowned PR**", out_unowned)
        self.assertIn("- 💬 **Job:** <#1450000001266679808>", out_unowned)
        self.assertIn("- **Card:** ⚓ [Card ↗](<https://dash.test/reports/chief/?item=c-unowned>)", out_unowned)
        self.assertIn(f"- 🔀 **PR:** [PR #9991 ↗](<{U(9991)}>) (conflicts)", out_unowned)
        self.assertNotIn("⚓ item:", out_unowned)

        # 2. Escalate alert when run cap reached
        with open(self.spawnlog, "w") as sf:
            for h in range(1, G.MAX_RUNS + 1):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /tmp card c-unowned stack vertex\n")
        json.dump({"prs": {f"{REPO}#9991": {"since": 1, "firstHeal": 1795000000000, "url": U(9991), "card": "c-unowned", "alerted": True}}},
                  open(self.env["MC_PRGUARD_STATE"], "w"))
        out_esc = self.tick(dry=True)
        self.assertIn("🛡️⚠️ **PR guard — linked cards held**", out_esc)
        self.assertIn("- 💬 **Job:** <#1450000001266679808>", out_esc)
        self.assertIn("- **Card:** ⚓ [Card ↗](<https://dash.test/reports/chief/?item=c-unowned>)", out_esc)
        self.assertIn(f"- 🔀 **PR:** [PR #9991 ↗](<{U(9991)}>) (conflicts)", out_esc)

        # 3. Recovery alert when previously alerted PR merges/closes
        self.write(items, {REPO: []})
        out_rec = self.tick(dry=True)
        self.assertIn("✅ **PR guard — recovered**", out_rec)
        self.assertIn("- 💬 **Job:** <#1450000001266679808>", out_rec)
        self.assertIn("- **Card:** ⚓ [Card ↗](<https://dash.test/reports/chief/?item=c-unowned>)", out_rec)
        self.assertIn(f"- 🔀 **PR:** [PR #9991 ↗](<{U(9991)}>)", out_rec)
        self.assertNotIn("card c-unowned", out_rec)




class ConflictAndNoSilentStopper(Base):
    """Tests for card pr-conflict-no-silent-stopper (owner directive 2026-12-01 & 2026-11-30)."""

    def _start_mock_post(self, handler_fn):
        import http.server
        import threading

        calls = []

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(n).decode("utf-8"))
                calls.append(body)
                status, resp = handler_fn(body, len(calls))
                raw = json.dumps(resp).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, fmt, *args):
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)
        port = srv.server_address[1]
        return f"http://127.0.0.1:{port}/post", calls

    def test_conflict_resume_injects_preserve_work_instructions_idempotently(self):
        tasks_dir = os.path.join(self.d, "tasks")
        os.makedirs(tasks_dir, exist_ok=True)
        tpath = os.path.join(tasks_dir, "c-conf-task.md")
        with open(tpath, "w") as f:
            f.write("# Task: fix feature\nFlow: full\n\n## Change\n- Do thing.\n")
        self.write([{"id": "c-conf", "s": "partial", "t": "Fix feature", "l": U(91), "task": tpath}],
                   {REPO: [gh_pr(91, mergeable="CONFLICTING")]})
        self.tick()
        c = self.ids()["c-conf"]
        self.assertEqual(c["s"], "planned")
        self.assertIn("without losing work", c["n"].lower())
        self.assertIn("supersedes another", c["n"].lower())
        task_body = open(tpath).read()
        self.assertIn(O.CONFLICT_MARK_A, task_body)
        self.assertIn("without losing work", task_body.lower())
        self.assertIn("supersedes another", task_body.lower())
        # Idempotent re-injection does not duplicate markers.
        G.inject_conflict_guidance(tpath, U(91), "91", REPO, self.d, log=lambda *_: None)
        self.assertEqual(open(tpath).read().count(O.CONFLICT_MARK_A), 1)
        # Task file outside <mcdir>/tasks is refused safely.
        outside = os.path.join(self.d, "outside.md")
        open(outside, "w").write("# outside\n")
        self.assertFalse(G.inject_conflict_guidance(outside, U(91), "91", REPO, self.d, log=lambda *_: None))
        self.assertEqual(open(outside).read(), "# outside\n")

    def test_conflict_create_and_reopen_include_preserve_work_instructions(self):
        # Create path on conflicting PR
        self.write([{"id": "src-done", "s": "done", "area": "meta-dev", "stack": "meta-dev", "t": "Done card", "l": U(92)}],
                   {REPO: [gh_pr(92, mergeable="CONFLICTING")]})
        self.tick()
        cid = "orphan-pr-vertex-research-public-92"
        c = self.ids()[cid]
        self.assertEqual(c["s"], "planned")
        tbody = open(c["task"]).read()
        self.assertIn("## Merge Conflict Resolution", tbody)
        self.assertIn("without losing work", tbody.lower())
        self.assertIn("supersedes another", tbody.lower())

        # Reopen path on done canonical card with conflicting PR
        d = json.load(open(self.items))
        for it in d["items"]:
            if it["id"] == cid:
                it["s"] = "done"
        json.dump(d, open(self.items, "w"))
        json.dump({}, open(self.env["MC_PRGUARD_STATE"], "w"))
        open(c["task"], "w").write("# Task: finish PR #92\nFlow: full\n\n## Change\n- Old text.\n")
        self.tick()
        c2 = self.ids()[cid]
        self.assertEqual(c2["s"], "planned")
        self.assertIn("without losing work", c2["n"].lower())
        self.assertIn(O.CONFLICT_MARK_A, open(c["task"]).read())

    def test_boat_setup_failures_excluded_from_heal_run_cap(self):
        """Reproduce triggering incidents (PR #26 / PR #1): 3 Boat repo setup rc=1 / ssh 128 crashes must NOT park the card for 24h."""
        cid = "orphan-pr-vertex-research-public-26"
        self.write([{"id": cid, "s": "partial", "area": "example org", "t": "Close or merge PR #26", "l": U(26)}],
                   {REPO: [gh_pr(26, mergeable="CONFLICTING")]})
        # Write 3 spawns + 3 zero-session Boat outcomes + failed Boat setup receipt
        base_dt = datetime.now().replace(microsecond=0)
        ts_list = []
        with open(self.spawnlog, "w") as sf, open(self.env["MC_PRGUARD_OUTCOMES"], "w") as of:
            for idx, mins_ago in enumerate((130, 70, 10), start=1):
                t_s = int(base_dt.timestamp()) - mins_ago * 60
                ts_str = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t_s))
                pane = f"wK:p1{idx}"
                sf.write(f"{ts_str} spawned 🤖 Finish PR #26: tab wK:t1{idx} pane {pane} cwd /x card {cid} stack example-org\n")
                ts_list.append((t_s * 1000, pane))
                of.write(json.dumps({
                    "v": 1, "tsMs": t_s * 1000 + 12_000, "card": cid, "result": "failed", "host": "boat",
                    "pane": pane, "sessions": 0, "session": None, "model": None, "usageSource": "none",
                }) + "\n")
        self.receipt(
            cid, "failed",
            'Boat worker error (bx_ynqs79g7): repo setup failed in bx_ynqs79g7 (rc=1): {"error":"ssh command exited with status exit status: 128","event":"error"}',
            [], pane="wK:p13", tsMs=ts_list[-1][0] + 12_000,
        )
        self.tick()
        c = self.ids()[cid]
        self.assertEqual(c["s"], "planned", self.tick_log())
        self.assertFalse(c.get("until"), f"Boat setup failure must not set 24h until hold: {c}")
        self.assertIn("infraExcluded=3", self.tick_log())
        snap = json.load(open(os.path.join(self.d, "prguard.json")))
        row = snap["prs"][0]
        self.assertEqual((row["healRuns"], row["infraRuns"]), (0, 3))
        st = json.load(open(self.env["MC_PRGUARD_STATE"]))
        self.assertFalse(st["prs"][f"{REPO}#26"].get("escalated"))
        self.assertEqual(len(st["prs"][f"{REPO}#26"].get("infraStarts") or []), 3)

    def test_infra_overflow_cap_surfaces_infographic_ask_not_silent_hold(self):
        """When Boat setup crashes hit MAX_INFRA_RUNS (5), escalate with infographic + owner ask menu, never silent until."""
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001296039936"
        post_url, calls = self._start_mock_post(
            lambda body, n: (200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url
        cid = "orphan-pr-vertex-research-public-126"
        self.write([{"id": cid, "s": "partial", "area": "infra", "t": "Finish PR #126", "n": "Original infra note", "l": U(126)}],
                   {REPO: [gh_pr(126, mergeable="CONFLICTING")]})
        base_s = int(time.time())
        with open(self.spawnlog, "w") as sf, open(self.env["MC_PRGUARD_OUTCOMES"], "w") as of:
            for idx in range(1, 6):
                t_s = base_s - (6 - idx) * 900
                ts_str = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t_s))
                pane = f"wK:p2{idx}"
                sf.write(f"{ts_str} spawned 🤖 Finish PR #126: tab wK:t2{idx} pane {pane} cwd /x card {cid} stack infra\n")
                of.write(json.dumps({
                    "v": 1, "tsMs": t_s * 1000 + 10_000, "card": cid, "result": "failed", "host": "boat",
                    "pane": pane, "sessions": 0, "session": None, "model": None,
                }) + "\n")
        self.tick()
        c = self.ids()[cid]
        self.assertEqual(c["s"], "waiting", self.tick_log())
        self.assertEqual(c.get("q"), ask_url)
        self.assertTrue(c.get("action"))
        self.assertFalse(c.get("until"))
        ask_posts = [b for b in calls if b.get("channel") != "omp-alerts"]
        self.assertEqual(len(ask_posts), 1)
        self.assertIn("infra setup cap", ask_posts[0]["text"].lower())
        self.assertTrue(ask_posts[0].get("files"))
        self.assertTrue(os.path.isfile(ask_posts[0]["files"][0]))

    def test_run_cap_menu_of_a_harness_pr_is_a_harness_gate(self):
        """Card prguard-harness-gate: the same menu for a PR that changes agent rules names the harness gate."""
        self.test_real_run_cap_posts_dark_infographic_full_note_and_owner_ask(["AGENTS.md"], "harness")

    def test_unlinked_run_cap_menu_is_linked_by_the_next_tick(self):
        """Card prguard-harness-gate, review round 2: the menu is posted and open, but `mc set waiting` failed. The guard's own open menu
        must not stop the retry that links it, and the retry posts nothing."""
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001358954496"
        cid = "orphan-pr-vertex-research-public-412"
        os.makedirs(self.env["MC_BOT_STATE_DIR"])

        def bot(body, n):
            if "```ask" not in body["text"]:
                return 200, {"ok": True}
            json.dump({"sets": [{"setId": "s", "card": cid, "messageIds": {"0": ask_url.rsplit("/", 1)[-1]}, "questions": [{"id": "q1", "question": U(412)}]}]},
                      open(os.path.join(self.env["MC_BOT_STATE_DIR"], "asks.json"), "w"))
            return 200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]}
        self.env["MC_PRGUARD_POST_URL"], calls = self._start_mock_post(bot)
        flag, wrap = os.path.join(self.d, "failed-once"), os.path.join(self.d, "mc-wrap")
        with open(wrap, "w") as f:
            f.write(f'#!/bin/sh\nif [ "$1 $3" = "set waiting" ] && [ ! -e {flag} ]; then touch {flag}; exit 1; fi\nexec "{self.env["MC_BIN"]}" "$@"\n')
        os.chmod(wrap, 0o755)
        self.env["MC_BIN"] = wrap
        self.write([{"id": cid, "s": "partial", "area": "vertex", "t": "Finish PR #412", "l": U(412)}], {REPO: [gh_pr(412)]})
        with open(self.spawnlog, "w") as f:
            for h in (1, 2, 3):
                f.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack vertex\n")
        self.tick()
        self.assertTrue(os.path.exists(flag))
        self.assertFalse(self.ids()[cid].get("q"))
        self.tick()
        c = self.ids()[cid]
        self.assertEqual((c["s"], c.get("q")), ("waiting", ask_url), self.tick_log())
        self.assertEqual(len([b for b in calls if "```ask" in b["text"]]), 1)

    def test_no_run_cap_menu_when_an_owner_menu_opened_during_the_tick(self):
        from unittest import mock
        key, card = (REPO, "413"), {"id": "c", "s": "partial", "t": "x"}
        ctx = {"byId": {"c": card}, "mcdir": self.d, "now": time.time(), "mc": "false"}
        with mock.patch.object(G, "render_runcap_infographic", return_value=("a.svg", "a.png")), mock.patch.object(G, "_post_url", return_value="http://x"), \
                mock.patch.object(G, "_post_runcap_ask") as post, mock.patch.object(O, "open_menu", return_value={"setId": "s", "card": "c"}):
            self.assertFalse(G._apply_escalate("c", "3 heal runs", key, {"tier": "conflicts"}, {"url": U(413), "cards": {"c": ["l"]}}, ctx, [card], {}, lambda *_: None))
        post.assert_not_called()

    def test_owner_card_is_not_reopened_when_a_menu_opened_during_the_tick(self):
        """Review of 4c91c36a: the card would stay in backlog without a question."""
        from unittest import mock
        cid = "orphan-pr-vertex-research-public-414"
        ctx, pr = {"byId": {cid: {"id": cid, "s": "done"}}, "mcdir": self.d, "now": time.time(), "mc": "false"}, {"tier": "green", "title": "ADR"}

        def run(menu):
            with mock.patch.object(O, "open_menu", return_value=menu) as seen, mock.patch.object(G, "_mc", return_value=(0, "")) as mc, \
                    mock.patch.object(O, "owner_ask") as ask:
                ok = G.apply("reopen-owner", cid, "why", (REPO, "414"), pr, {"url": U(414), "cards": {"src": ["l"]}}, ctx, [], lambda *_: None)
            self.assertEqual(seen.call_args.args, (REPO, "414", (cid, "src")))
            return ok, mc.call_count, [c.kwargs["cards"] for c in ask.call_args_list]
        self.assertEqual(run({"setId": "s", "card": "src"}), (False, 0, []))
        self.assertEqual(run(None), (True, 1, [("src",)]))

    def test_resume_of_a_conflicting_harness_pr_keeps_the_rule(self):
        self.write([{"id": "c", "s": "partial", "area": "meta-dev", "t": "x", "l": U(415)}], {REPO: [gh_pr(415)]},
                   {f"{REPO}#415": {"state": "OPEN", "title": "x", "files": ["AGENTS.md"]}})
        self.tick()
        self.assertIn("merge conflicts", self.ids()["c"]["n"])
        self.assertIn('"gate": "harness"', self.ids()["c"]["n"])

    def test_open_menu_counts_after_a_lifted_hold(self):
        """The class is computed again after an answered run-cap menu and after an old hold: a menu that is open keeps the PR."""
        self.env["MC_PRGUARD_POST_URL"], calls = self._start_mock_post(lambda body, n: (200, {"ok": True}))
        os.makedirs(self.env["MC_BOT_STATE_DIR"])
        json.dump({"sets": [{"setId": "s1", "card": "c", "questions": [{"id": "q", "question": "Which way?"}]}]},
                  open(os.path.join(self.env["MC_BOT_STATE_DIR"], "asks.json"), "w"))
        now = int(time.time() * 1000)
        old_ask = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001354760192"
        for answered in (True, False):
            card = {"id": "c", "s": "partial", "area": "vertex", "t": "x", "l": U(417)}
            ep = {"since": now - 7200_000, "url": U(417), "card": "c", "escalated": True, "escalatedAt": now - 60_000, "runs": "3", "heldCards": {}}
            if answered:
                card.update(queued=now - 1000, n="📨 answered 19:40: Retry heal now")
                ep.update(askUrl=old_ask, askCard="c")
            self.write([card], {REPO: [gh_pr(417)]})
            json.dump({"prs": {f"{REPO}#417": ep}}, open(self.env["MC_PRGUARD_STATE"], "w"))
            out = self.tick()
            self.assertIn("lifted run-cap escalation" if answered else "legacy silent run-cap hold", out)
            self.assertIn("class=question:menu s1 of c ", self.tick_log())
            self.assertEqual(self.ids()["c"]["s"], "partial")
        self.assertFalse([b for b in calls if "```ask" in b["text"]])

    def test_open_menu_keeps_cards_that_wait_for_the_done_card_on_hold(self):
        """Review of 4c91c36a: without a follow-up card, `dep` must not start before the PR of `src` is merged. The hold ends with the menu."""
        import mc_retarget as R
        os.makedirs(self.env["MC_BOT_STATE_DIR"])
        menu = {"setId": "s1", "card": "x", "questions": [{"id": "q", "question": f"Merge {U(418)}?"}]}

        def held(link, menus, prs, late=0):
            src = {"id": "src", "s": "done", "area": "meta-dev", "t": "x", "doneAt": 1764000000000, "cts": 1764000000000, **({"l": U(418)} if link else {})}
            self.write([src, {"id": "dep", "s": "blocked", "area": "meta-dev", "t": "y", "blockedBy": ["src"]}], {REPO: prs})
            self.receipt("src", "done", "Done." if link else f"Done. {U(418)} is still open.", host="rig")
            json.dump({"sets": menus}, open(os.path.join(self.env["MC_BOT_STATE_DIR"], "asks.json"), "w"))
            self.tick()
            self.assertEqual(self.ids()["src"]["s"], "done")
            return list(R.boat_mr_pending_blockers(list(self.ids().values()), receipt_fn=lambda c: G.receipt_of(self.d, c),
                                                   now_ms=int((time.time() + late) * 1000)))
        for link in (True, False):
            self.assertEqual(held(link, [menu], [gh_pr(418)]), ["src"])
            self.assertEqual(held(link, [menu], [gh_pr(418)], late=700), ["src"])  # the next tick (600 s) renews it in time
            self.assertEqual(held(link, [menu], [gh_pr(418)], late=1000), [])  # not renewed: the menu ended, or the PR is merged
            self.assertEqual(held(link, [menu], []), [])  # merged or closed: an open menu alone holds nothing
        self.assertEqual(held(True, [{**menu, "questions": [{"id": "q", "question": "Other?"}]}], [gh_pr(418)]), [])
        self.assertNotIn("boatMrPending", self.ids()["src"])
        self.write([{"id": "src", "s": "done", "t": "x", "l": U(418)}, {"id": "live", "s": "partial", "t": "x", "l": U(418)}], {REPO: [gh_pr(418)]})
        json.dump({"sets": [menu]}, open(os.path.join(self.env["MC_BOT_STATE_DIR"], "asks.json"), "w"))
        self.tick(dry=True)
        self.assertNotIn("boatMrPending", self.ids()["src"])
        self.tick()
        self.assertIn("boatMrPending", self.ids()["src"])
        self.assertNotIn("boatMrPending", self.ids()["live"])

    def test_hold_survives_a_failed_lookup_and_covers_a_done_followup_card(self):
        """Review of cfc851ab: one failed PR list must not end the hold; a done follow-up card that is not reopened holds too."""
        import mc_retarget as R
        os.makedirs(self.env["MC_BOT_STATE_DIR"])
        asks = os.path.join(self.env["MC_BOT_STATE_DIR"], "asks.json")
        menu = {"sets": [{"setId": "s1", "card": "x", "questions": [{"id": "q", "question": f"Merge {U(419)}?"}]}]}

        def tick(cid, prs, age_s=None, asked=True, dry=False):
            """The mark of the done card after a tick; age_s: the age of its mark before the tick."""
            now = int(time.time() * 1000)
            card = {"id": cid, "s": "done", "area": "meta-dev", "t": "x", "l": U(419), "doneAt": 1764000000000}
            if age_s is not None:
                card["boatMrPending"] = str(now - age_s * 1000)
            self.write([card, {"id": "dep", "s": "blocked", "area": "meta-dev", "t": "y", "blockedBy": [cid]}], {REPO: prs})
            json.dump(menu if asked else {"sets": []}, open(asks, "w"))
            self.tick(dry=dry)
            return int(self.ids()[cid].get("boatMrPending") or 0) >= now, list(R.boat_mr_pending_blockers(list(self.ids().values())))
        fu = O.card_id(REPO, "419")
        for cid in ("src", fu):
            self.assertEqual(tick(cid, [gh_pr(419)]), (True, [cid]))
            self.assertEqual(tick(cid, "error", 600), (True, [cid]))
            self.assertEqual(tick(cid, "error", 1000), (False, []))  # no hold was on: an unknown PR starts none
            self.assertEqual(tick(cid, "error"), (False, []))
            self.assertFalse(tick(cid, "error", 600, asked=False)[0])
            self.assertFalse(tick(cid, "error", 600, dry=True)[0])
        logs = []
        G._hold_dependents([{"id": "src", "s": "done"}, {"id": "live", "s": "partial"}], {"mc": "false"}, logs.append)
        self.assertEqual(len(logs), 1)
        self.assertIn("FAILED", logs[0])

    def test_open_menu_owns_the_pr_without_a_question_link(self):
        """Card prguard-harness-gate, incident MR !375: a tool cleared `q` while the owner menu was open. The card stays the owner's:
        no restart of the job, no follow-up card, no second question. Without the menu the guard acts as before."""
        post_url, calls = self._start_mock_post(lambda body, n: (200, {"ok": True}))
        self.env["MC_ORPHAN_POST_URL"] = post_url
        third_party = {**gh_pr(375, mergeable="MERGEABLE"), "author": {"login": "someone-else"}}
        os.makedirs(self.env["MC_BOT_STATE_DIR"])
        asks = os.path.join(self.env["MC_BOT_STATE_DIR"], "asks.json")
        for pr in (gh_pr(375, mergeable="MERGEABLE"), third_party):
            q = {"id": "q", "question": "May the gate accept it?"}
            by_url = {"setId": "my77lnc4c", "card": None, "questions": [{**q, "question": f"Merge {U(375)}?"}]}
            for sets, cls in (([{"setId": "my77lnc4c", "card": "gate-card", "questions": [q]}], "question:menu my77lnc4c of gate-card"),
                              ([by_url], "question:menu my77lnc4c"), ([], "none")):
                self.write([{"id": "gate-card", "s": "partial", "area": "meta-dev", "t": "Review gate", "l": U(375)}], {REPO: [pr]})
                os.makedirs(os.path.join(self.d, "tasks"), exist_ok=True)
                task = os.path.join(self.d, "tasks", "gate-card-task.md")
                open(task, "w").write("# Task\n\n## Change\n- merge it\n")
                json.dump({"sets": sets, "closed": []}, open(asks, "w"))
                json.dump({}, open(self.env["MC_PRGUARD_STATE"], "w"))
                calls.clear()
                self.tick()
                self.assertIn(f"class={cls} ", self.tick_log())
                asked = [b for b in calls if "```ask" in b["text"]]
                if sets:
                    self.assertEqual((asked, list(self.ids()), self.ids()["gate-card"]["s"]), ([], ["gate-card"], "partial"))
                elif pr is third_party:
                    self.assertEqual(len(asked), 1)
                    self.assertIn('"gate": "harness"', asked[0]["text"])  # this fixture has no file list: unsure = gated
                else:
                    self.assertEqual(self.ids()["gate-card"]["s"], "planned")
                    self.assertIn("ask the owner before you merge", self.ids()["gate-card"]["n"])
                    self.assertIn("ask the owner before you merge", open(task).read())  # a job reads the task file, not the note

    def test_real_run_cap_posts_dark_infographic_full_note_and_owner_ask(self, files_of_pr=("src/auth.ts",), gate="owner-fact"):
        """Hitting real heal run cap posts dark infographic (hashed filename, PNG magic bytes, full >450 char note) + ask menu."""
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001300234240"
        post_url, calls = self._start_mock_post(
            lambda body, n: (200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url
        cid = "secret-drop-pr-410"  # contains "secret" to verify filename hashing avoids attach.ts SECRET_NAME rejection
        long_note = ("Detailed context for PR #410: " + ("preserving both conflict hunks across modules " * 12)
                     + "END_MARKER_MUST_NOT_BE_TRUNCATED_410.")
        self.assertGreater(len(long_note), 450)
        self.write([
            {"id": cid, "s": "planned", "area": "meta-dev", "t": "Sync secret drop validation", "n": long_note,
             "l": U(410), "job": "stale-tab-label"},
            {"id": "secondary-card", "s": "partial", "area": "meta-dev", "t": "Secondary link", "l": U(410)},
        ], {REPO: [gh_pr(410, mergeable="CONFLICTING")]}, {f"{REPO}#410": {"state": "OPEN", "title": "PR 410", "files": list(files_of_pr)}})
        self.receipt(cid, "failed", "Merge conflict in src/auth.ts requires decision", [U(410)])
        json.dump({"prs": {f"{REPO}#410": {"since": 1, "firstHeal": 1700000000000, "url": U(410)}}},
                  open(self.env["MC_PRGUARD_STATE"], "w"))
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack meta-dev\n")
        self.tick()

        ask_posts = [b for b in calls if b.get("channel") != "omp-alerts"]
        alert_posts = [b for b in calls if b.get("channel") == "omp-alerts"]
        self.assertEqual(len(ask_posts), 1, calls)
        self.assertEqual(len(alert_posts), 1, alert_posts)
        self.assertIn("PR guard — linked cards held", alert_posts[0]["text"])
        self.assertNotIn("unowned PR", alert_posts[0]["text"])
        p = ask_posts[0]
        # Non-pane job must NOT be sent as "pane" (src/http.ts PANE_RE returns HTTP 400).
        self.assertNotIn("pane", p)
        # Full untruncated card note must appear in ask prose (no 300-char cut).
        self.assertIn("END_MARKER_MUST_NOT_BE_TRUNCATED_410.", p["text"])
        self.assertIn(f'"gate": "{gate}"', p["text"])
        self.assertEqual("🚨⚠️" in p["text"], gate == "harness")
        self.assertIn("Resolve & merge (keep both)", p["text"])
        self.assertIn("Close PR as superseded", p["text"])
        self.assertIn("Retry heal now", p["text"])
        self.assertNotIn("park", p["text"].lower())  # card autogrind-never-park: software offers no park
        # Dark infographic PNG attached with hashed non-secret filename and valid PNG magic bytes.
        files = p.get("files") or []
        self.assertEqual(len(files), 1)
        png_path = files[0]
        self.assertNotIn("secret", os.path.basename(png_path).lower())
        self.assertTrue(os.path.isfile(png_path))
        self.assertTrue(open(png_path, "rb").read(8).startswith(b"\x89PNG\r\n\x1a\n"))
        svg_path = png_path[:-4] + ".svg"
        svg_txt = open(svg_path, encoding="utf-8").read()
        self.assertIn("#0b1020", svg_txt)
        self.assertIn("END_MARKER_MUST_NOT_BE_TRUNCATED_410.", svg_txt)
        self.assertIn("mc-prguard run cap", svg_txt)
        self.assertIn("sync secret drop validation", svg_txt.lower())

        # Card moved to waiting with q + action, NO silent 24h until on the ask card itself!
        ids = self.ids()
        c = ids[cid]
        self.assertEqual(c["s"], "waiting")
        self.assertEqual(c.get("q"), ask_url)
        self.assertTrue(c.get("action"))
        self.assertFalse(c.get("until"))
        # Secondary linked card gets until while waiting on owner.
        self.assertTrue(ids["secondary-card"].get("until"))

        # Next tick: owned as question, no duplicate ask posted!
        self.tick()
        self.assertEqual(len([b for b in calls if b.get("channel") != "omp-alerts"]), 1)

        # Card prguard-harness-gate: a tool clears `q` while the menu is open. That is no answer: the holds and the run cap stay.
        raw = json.load(open(self.items))
        for it in raw["items"]:
            if it["id"] == cid:
                it.pop("q")
        json.dump(raw, open(self.items, "w"))
        os.makedirs(self.env["MC_BOT_STATE_DIR"], exist_ok=True)
        asks = os.path.join(self.env["MC_BOT_STATE_DIR"], "asks.json")
        json.dump({"sets": [{"setId": "s", "card": cid, "messageIds": {"0": ask_url.rsplit("/", 1)[-1]}, "questions": [{"id": "q1"}]}]}, open(asks, "w"))
        self.tick()
        self.assertTrue(self.ids()["secondary-card"].get("until"))
        self.assertTrue(json.load(open(self.env["MC_PRGUARD_STATE"]))["prs"][f"{REPO}#410"]["escalated"])
        json.dump({"sets": []}, open(asks, "w"))  # the menu is gone: now a cleared link counts as before
        self.tick()
        self.assertFalse(self.ids()["secondary-card"].get("until"))

    def test_run_cap_decided_precedence_over_asks(self):
        """When /post returns BOTH asks and decided (src/main.ts auto-decide), decided takes precedence and retry proceeds."""
        d_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001304428544"
        post_url, calls = self._start_mock_post(
            lambda body, n: (200, {
                "ok": True,
                "asks": [{"questions": [{"id": "q1", "url": d_url}]}],
                "decided": [{"id": "q1", "choice": "Resolve & merge (keep both)", "kind": "pick", "url": d_url}],
            })
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url
        cid = "orphan-pr-vertex-research-public-415"
        self.write([{"id": cid, "s": "planned", "area": "vertex", "t": "Finish PR #415", "l": U(415)}],
                   {REPO: [gh_pr(415, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack vertex\n")
        self.tick()
        c = self.ids()[cid]
        self.assertEqual(c["s"], "planned", self.tick_log())
        self.assertFalse(c.get("until"))
        self.assertIn("auto-decided", c["n"])
        st = json.load(open(self.env["MC_PRGUARD_STATE"]))
        self.assertFalse(st["prs"][f"{REPO}#415"].get("escalated"))
        self.assertTrue(st["prs"][f"{REPO}#415"].get("decided"))
        alert_posts = [b for b in calls if b.get("channel") == "omp-alerts"]
        self.assertEqual(len(alert_posts), 1, alert_posts)
        self.assertIn("PR guard — auto-decided", alert_posts[0]["text"])

    def test_typed_park_answers(self):
        """The owner can still type a park (card autogrind-never-park); a "not" elsewhere in the answer does not cancel it."""
        for x in ("Keep parked", "Park it, do not retry", "Not now, park it", "Other: park it. never restart this", "Retry later, park it",
                  "Retry later and park it", "I don't need this right now so park it", "Can't merge without Bob, please park it", "Retry later - park it", "Don't retry this just park it", "No more runs — keep parked",
                  "Don't close PR, leave it on hold"):
            self.assertEqual(G._choice_kind(x), "park", x)
        for x in ("Close PR as superseded", "Close PR, move the rest to the backlog", "Close PR and move the rest to the backlog", "Close PR as superseded. The follow-up is on hold", "it is superseded"):
            self.assertEqual(G._choice_kind(x), "close", x)
        self.assertEqual(G._choice_kind("Retry heal now, the parked card is not needed"), "retry")
        for x in ("Do not park it, retry", "Don't just park it, fix the conflict", "Never just park it, fix it", "Do not just put it in the backlog",
                  "Don't keep it parked", "Retry heal now", "I don't want it parked",
                  "🤖 auto-decided (not an owner answer): Keep parked",
                  "never ever park it", "no need to park, retry"):
            self.assertEqual(G._choice_kind(x), "retry", x)

    def test_run_cap_transient_post_error_retries_without_silent_hold(self):
        """Transient HTTP 502 from /post must NOT silently park the card for 24h; next tick retries and succeeds."""
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001308622848"
        post_url, calls = self._start_mock_post(
            lambda body, n: (502, {"error": "bot restarting"}) if n == 1 else
            (200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url
        cid = "orphan-pr-vertex-research-public-416"
        self.write([{"id": cid, "s": "partial", "area": "vertex", "t": "Finish PR #416", "l": U(416)}],
                   {REPO: [gh_pr(416, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack vertex\n")
        # Tick 1: HTTP 502 -> NO silent until hold, NOT marked escalated!
        self.tick()
        c1 = self.ids()[cid]
        self.assertFalse(c1.get("until"))
        self.assertEqual(c1["s"], "partial")
        st1 = json.load(open(self.env["MC_PRGUARD_STATE"]))
        self.assertFalse((st1.get("prs", {}).get(f"{REPO}#416") or {}).get("escalated"))
        # Tick 2: /post succeeds -> waiting + q + action!
        self.tick()
        c2 = self.ids()[cid]
        self.assertEqual(c2["s"], "waiting")
        self.assertEqual(c2.get("q"), ask_url)
        self.assertTrue(c2.get("action"))

    def test_owner_answer_dispatches_resolve_close_and_park(self):
        """Answering the run-cap ask menu honors the owner's actual pick: Resolve, Close, or Keep parked."""
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001312817152"
        post_url, _calls = self._start_mock_post(
            lambda body, n: (200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url

        for pr_num, choice, expect_state, expect_conflict_inject in (
            (420, "Resolve & merge (keep both)", "planned", True),
            (421, "Close PR as superseded", "planned", False),
            (422, "Keep parked", "backlog", False),
        ):
            cid = f"orphan-pr-vertex-research-public-{pr_num}"
            tasks_dir = os.path.join(self.d, "tasks")
            os.makedirs(tasks_dir, exist_ok=True)
            tpath = os.path.join(tasks_dir, f"{cid}-task.md")
            open(tpath, "w").write(f"# Task {pr_num}\nFlow: full\n\n## Change\n- Base.\n")
            self.write([{"id": cid, "s": "partial", "area": "vertex", "t": f"PR #{pr_num}", "l": U(pr_num), "task": tpath}],
                       {REPO: [gh_pr(pr_num, mergeable="CONFLICTING")]})
            with open(self.spawnlog, "w") as sf:
                for h in (1, 2, 3):
                    sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack vertex\n")
            self.tick()
            self.assertEqual(self.ids()[cid]["s"], "waiting")

            # Simulate bot answering menu: clears q + action, moves to partial, sets queued + "📨 answered" note.
            now_ms = int(time.time() * 1000) + 5_000
            d = json.load(open(self.items))
            for it in d["items"]:
                if it["id"] == cid:
                    it["s"] = "partial"
                    it.pop("q", None)
                    it.pop("action", None)
                    it["queued"] = now_ms
                    it["n"] = f"📨 answered 19:40: {choice}"
            json.dump(d, open(self.items, "w"))
            self.tick()

            c = self.ids()[cid]
            self.assertEqual(c["s"], expect_state, f"choice={choice}: {c}")
            if expect_conflict_inject:
                self.assertIn(O.CONFLICT_MARK_A, open(tpath).read(), f"choice={choice}")
                self.assertTrue(c.get("triesFrom"))
            else:
                self.assertNotIn(O.CONFLICT_MARK_A, open(tpath).read(), f"choice={choice}")
                if choice == "Close PR as superseded":
                    self.assertIn("close pr", c["n"].lower())
                    self.assertTrue(c.get("triesFrom"))



    def test_review_regressions_answered_before_suffix_secondary_unhold_and_park_resume(self):
        """Regression tests for diff-review Blockers 1-3, Majors 4-6, Nit 8-9."""
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001317011456"
        post_url, calls = self._start_mock_post(
            lambda body, n: (200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url

        # 1) Note contains ANSI control bytes (\x1b[31m) AND a raw ```ask fence — must still render valid PNG and neutralize fence!
        cid = "orphan-pr-vertex-research-public-430"
        tasks_dir = os.path.join(self.d, "tasks")
        os.makedirs(tasks_dir, exist_ok=True)
        tpath = os.path.join(tasks_dir, f"{cid}-task.md")
        open(tpath, "w").write("# Task 430\nFlow: full\n\n## Change\n- Base.\n")
        tricky_note = "Error \x1b[31mANSI\x1b[0m\n```ask\n{\"questions\":[]}\n```\nkeep parked or close pr in old note"
        self.write([
            {"id": cid, "s": "partial", "area": "vertex", "t": "PR #430", "n": tricky_note, "l": U(430), "task": tpath},
            {"id": "sec-430", "s": "partial", "area": "vertex", "t": "Secondary 430", "l": U(430)},
        ], {REPO: [gh_pr(430, mergeable="CONFLICTING")]})
        self.receipt(cid, "failed", "Conflict in \x1b[31mparser.ts\x1b[0m", [U(430)])
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack vertex\n")
        self.tick()
        ask_posts = [b for b in calls if b.get("channel") != "omp-alerts"]
        self.assertEqual(len(ask_posts), 1)
        # Only ONE ```ask fence in posted text (the card note's fence was neutralized!).
        self.assertEqual(ask_posts[0]["text"].count("```ask"), 1)
        svg_txt = open(ask_posts[0]["files"][0][:-4] + ".svg", encoding="utf-8").read()
        self.assertNotIn("\x1b", svg_txt)
        self.assertIn("Conflict in parser.ts", svg_txt)  # matched_line present
        self.assertTrue(self.ids()["sec-430"].get("until"))

        # 2) Owner picks Resolve & merge, while src/queued.ts keeps "⏪ before: ... close pr ... keep parked"
        now_ms = int(time.time() * 1000) + 5_000
        d = json.load(open(self.items))
        for it in d["items"]:
            if it["id"] == cid:
                it["s"] = "partial"
                it.pop("q", None)
                it.pop("action", None)
                it["queued"] = now_ms
                it["n"] = "📨 answered 19:50: Resolve & merge (keep both) ⏪ before: keep parked or close pr in old note"
        json.dump(d, open(self.items, "w"))
        self.tick()
        ids = self.ids()
        # Must route as Resolve & merge (planned + conflict guidance), NOT park/close, and secondary until lifted on SAME tick!
        self.assertEqual(ids[cid]["s"], "planned", ids[cid])
        self.assertIn(O.CONFLICT_MARK_A, open(tpath).read())
        self.assertFalse(ids["sec-430"].get("until"))

        # 3) Test Blocker 1: escalated card loses q WITHOUT queued/triesFrom (e.g. cancelled or R2) -> must NOT stay stuck forever!
        cid2 = "orphan-pr-vertex-research-public-431"
        self.write([{"id": cid2, "s": "partial", "area": "vertex", "t": "PR #431", "l": U(431)}],
                   {REPO: [gh_pr(431, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid2} stack vertex\n")
        self.tick()
        self.assertEqual(self.ids()[cid2]["s"], "waiting")
        d = json.load(open(self.items))
        d["items"][0]["s"] = "partial"
        d["items"][0].pop("q", None)
        d["items"][0].pop("action", None)
        d["items"][0]["n"] = "Owner answered 1: Retry heal now."
        json.dump(d, open(self.items, "w"))
        self.tick()
        self.assertEqual(self.ids()[cid2]["s"], "planned", "Cleared q without queued/triesFrom must lift escalation")

        # 4) Test Blocker 2: resuming a card after Keep parked clears parkedByOwner and re-enables PR guard!
        cid3 = "orphan-pr-vertex-research-public-432"
        self.write([{"id": cid3, "s": "partial", "area": "vertex", "t": "PR #432", "l": U(432)}],
                   {REPO: [gh_pr(432, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid3} stack vertex\n")
        self.tick()
        d = json.load(open(self.items))
        d["items"][0]["s"] = "partial"
        d["items"][0].pop("q", None)
        d["items"][0].pop("action", None)
        d["items"][0]["queued"] = int(time.time() * 1000) + 5_000
        d["items"][0]["n"] = "📨 answered 19:55: Keep parked"
        json.dump(d, open(self.items, "w"))
        self.tick()
        self.assertEqual(self.ids()[cid3]["s"], "backlog")
        # Owner moves card out of backlog back to partial -> PR guard resumes it!
        d = json.load(open(self.items))
        d["items"][0]["s"] = "partial"
        d["items"][0]["n"] = "Owner unparked"
        d["items"][0]["cts"] = int(time.time() * 1000) + 10_000
        json.dump(d, open(self.items, "w"))
        self.tick()
        self.assertEqual(self.ids()[cid3]["s"], "planned", "Moving out of backlog must clear parkedByOwner")


    def test_review_round2_extract_url_already_answered_inline_fence_and_timestamp_choice(self):
        """Regression tests for Round 2 review findings 1-5 and live legacy silent-hold migration."""
        prose_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001321205760"
        ans_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001325400064"
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001329594368"

        # 1) Blocker 1: _extract_msg_url must ignore prose res["url"] so alreadyAnswered triggers cleanly,
        # and a prose-only response with no asks/stillOpen/alreadyAnswered returns False instead of linking prose as q.
        self.assertEqual(G._extract_msg_url({"ok": True, "url": prose_url}), "")
        self.assertEqual(G._extract_msg_url({"ok": True, "url": prose_url, "stillOpen": [{"url": ask_url}]}), ask_url)
        post_url, calls = self._start_mock_post(
            lambda body, n: (200, {
                "ok": True,
                "url": prose_url,
                "alreadyAnswered": [{"answer": ["Close PR as superseded"], "url": ans_url}],
            }) if n == 1 else (200, {"ok": True, "url": prose_url})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url
        cid1 = "orphan-pr-vertex-research-public-440"
        self.write([{"id": cid1, "s": "partial", "area": "vertex", "t": "PR #440", "l": U(440)}],
                   {REPO: [gh_pr(440, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid1} stack vertex\n")
        self.tick()
        c1 = self.ids()[cid1]
        self.assertEqual(c1["s"], "planned", c1)
        self.assertNotEqual(c1.get("q"), prose_url)
        self.assertIn("close pr", c1["n"].lower())

        # Prose-only response (no asks, no stillOpen, no alreadyAnswered) -> must NOT set waiting + q=prose_url!
        cid1b = "orphan-pr-vertex-research-public-441"
        self.write([{"id": cid1b, "s": "partial", "area": "vertex", "t": "PR #441", "l": U(441)}],
                   {REPO: [gh_pr(441, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid1b} stack vertex\n")
        self.tick()
        c1b = self.ids()[cid1b]
        self.assertEqual(c1b["s"], "partial", c1b)
        self.assertFalse(c1b.get("q"))

        # 2) Major 2: inline ```ask in both card note AND receipt summary is sanitized across all prose.
        post_url2, calls2 = self._start_mock_post(
            lambda body, n: (200, {"ok": True, "url": prose_url, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url2
        cid2 = "orphan-pr-vertex-research-public-442"
        self.write([{
            "id": cid2, "s": "partial", "area": "vertex", "t": "PR #442",
            "n": "Mentioned inline ```ask block in prose", "l": U(442),
        }], {REPO: [gh_pr(442, mergeable="CONFLICTING")]})
        self.receipt(cid2, "failed", "Receipt failed parsing inline ```ask JSON payload", [U(442)])
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid2} stack vertex\n")
        self.tick()
        ask_posts2 = [b for b in calls2 if b.get("channel") != "omp-alerts"]
        self.assertEqual(len(ask_posts2), 1)
        self.assertEqual(ask_posts2[0]["text"].count("```ask"), 1, ask_posts2[0]["text"])
        self.assertEqual(self.ids()[cid2].get("q"), ask_url)

        # 3) Major 3: ANSWERED_RE must skip HH:MM timestamp colon so "📨 answered 19:50: park" extracts "park" cleanly.
        m_ts = G.ANSWERED_RE.search("📨 answered 19:50: park ⏪ before: old")
        self.assertIsNotNone(m_ts)
        self.assertEqual(m_ts.group(1).strip(), "park")
        self.assertEqual(G._choice_kind(m_ts.group(1).strip()), "park")
        d = json.load(open(self.items))
        d["items"][0]["s"] = "partial"
        d["items"][0].pop("q", None)
        d["items"][0].pop("action", None)
        d["items"][0]["queued"] = int(time.time() * 1000) + 5_000
        d["items"][0]["n"] = "📨 answered 19:50: park"
        json.dump(d, open(self.items, "w"))
        self.tick()
        c2 = self.ids()[cid2]
        self.assertEqual(c2["s"], "backlog", c2)
        self.assertNotIn("(50:", c2["n"])
        self.assertIn("(park)", c2["n"])

        # 4) Minor 5: partition_starts must NOT match pane A infra outcome/receipt to pane B real heal run.
        t0 = 1796160000000
        cid_pane = O.card_id(REPO, "443")
        starts_pane = [(cid_pane, t0, "wK:pB")]
        outcomes_pane = [{"card": cid_pane, "tsMs": t0 + 10_000, "pane": "wK:pA", "host": "boat", "result": "failed", "sessions": 0}]
        heal, infra, _obs = G.partition_starts((REPO, "443"), [cid_pane], 0, starts_pane, {}, mcdir="", outcomes=outcomes_pane)
        self.assertEqual(len(heal), 1)
        self.assertEqual(len(infra), 0)

        # 5) Minor 4: if mc set backlog fails transiently during owner park dispatch, ep["escalated"] stays intact to retry.
        cid_fail = "orphan-pr-vertex-research-public-444"
        self.write([{"id": cid_fail, "s": "partial", "area": "vertex", "t": "PR #444", "l": U(444)}],
                   {REPO: [gh_pr(444, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid_fail} stack vertex\n")
        self.tick()
        self.assertEqual(self.ids()[cid_fail]["s"], "waiting")
        d = json.load(open(self.items))
        d["items"][0]["s"] = "partial"
        d["items"][0].pop("q", None)
        d["items"][0].pop("action", None)
        d["items"][0]["queued"] = int(time.time() * 1000) + 5_000
        d["items"][0]["n"] = "📨 answered 19:55: park"
        json.dump(d, open(self.items, "w"))
        bad_mc = os.path.join(self.d, "fail-mc")
        open(bad_mc, "w").write("#!/bin/sh\nexit 1\n")
        os.chmod(bad_mc, 0o755)
        r_fail = subprocess.run(
            [sys.executable, "-c",
             "import json, sys, time; sys.path.insert(0, sys.argv[1]); import mc_prguard as G; "
             "items = json.load(open(sys.argv[2]))['items']; "
             "G.tick(items, sys.argv[3], sys.argv[4], sys.argv[5], now=time.time()+10, log=lambda *a: None)",
             KIT, self.items, self.d, bad_mc, self.running],
            env=self.env, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(r_fail.returncode, 0, r_fail.stderr)
        st_after_fail = json.load(open(self.env["MC_PRGUARD_STATE"]))
        ep_fail = st_after_fail.get("prs", {}).get(f"{REPO}#444") or {}
        self.assertTrue(ep_fail.get("escalated"), "Transient mc failure must preserve escalated=True so park is not dropped")
        self.assertFalse(ep_fail.get("parkedByOwner"))

    def test_legacy_silent_hold_without_ask_url_migrates_immediately_when_post_enabled(self):
        """Pre-existing state.json escalated holds without askUrl lift immediately when /post is enabled."""
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001333788672"
        post_url, calls = self._start_mock_post(
            lambda body, n: (200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_url

        # Case A: legacy silent hold whose 3 runs were actually Boat/infra failures -> lifts hold & resumes cleanly!
        cid_inf = "orphan-pr-vertex-research-public-450"
        cid_real = "orphan-pr-vertex-research-public-451"
        future_until = "2099-12-02T22:42:04Z"
        now_ms = int(time.time() * 1000)
        self.write([
            {"id": cid_inf, "s": "partial", "area": "vertex", "t": "PR #450", "l": U(450), "until": future_until},
            {"id": cid_real, "s": "partial", "area": "vertex", "t": "PR #451", "l": U(451), "until": future_until},
        ], {REPO: [gh_pr(450, mergeable="CONFLICTING"), gh_pr(451, mergeable="CONFLICTING")]})
        # Pre-seed legacy silent-hold episodes in state.json (escalated=True, NO askUrl)
        os.makedirs(os.path.dirname(self.env["MC_PRGUARD_STATE"]), exist_ok=True)
        with open(self.env["MC_PRGUARD_STATE"], "w") as sf:
            json.dump({"prs": {
                f"{REPO}#450": {"since": now_ms - 7200_000, "url": U(450), "card": cid_inf, "escalated": True,
                                "escalatedAt": now_ms - 60_000, "runs": "3", "until": future_until,
                                "heldCards": {cid_inf: {"until": future_until, "prev": ""}}},
                f"{REPO}#451": {"since": now_ms - 7200_000, "url": U(451), "card": cid_real, "escalated": True,
                                "escalatedAt": now_ms - 60_000, "runs": "3", "until": future_until,
                                "heldCards": {cid_real: {"until": future_until, "prev": ""}}},
            }}, sf)
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid_inf} stack vertex\n")
                sf.write(f"2026-11-2{h} 11:00:00 spawned x: tab wB:t{h+3} pane wB:p{h+3} cwd /x card {cid_real} stack vertex\n")
        # Mark all 3 runs of cid_inf as Boat zero-session infra failures
        with open(self.env["MC_PRGUARD_OUTCOMES"], "w") as of:
            for h in (1, 2, 3):
                ts_ms = int(time.mktime(time.strptime(f"2026-11-2{h} 10:00:15", "%Y-%m-%d %H:%M:%S")) * 1000)
                of.write(json.dumps({"card": cid_inf, "tsMs": ts_ms, "pane": f"wB:p{h}",
                                     "host": "boat", "result": "failed", "sessions": 0}) + "\n")
        self.tick()
        ids = self.ids()
        # Case A (Boat infra failures): hold cleared, card resumed to planned (NOT waiting/escalated)!
        self.assertEqual(ids[cid_inf]["s"], "planned", ids[cid_inf])
        self.assertFalse(ids[cid_inf].get("until"))
        # Case B (3 real heal runs): legacy hold replaced by waiting + q (ask menu) + action + dark infographic!
        self.assertEqual(ids[cid_real]["s"], "waiting", ids[cid_real])
        self.assertEqual(ids[cid_real].get("q"), ask_url)
        self.assertTrue(ids[cid_real].get("action"))
        self.assertFalse(ids[cid_real].get("until"))



class GitLabGatedGithubPrGuard(Base):
    """Card prguard-route-gitlab-gated-github-pr-to-rig: mc_prguard stamps boat=off + rigNeed on create, reopen, and resume."""

    def _set_gl_fixture(self, data):
        p = os.path.join(self.d, "gl-projects.json")
        with open(p, "w") as f:
            json.dump(data, f)
        self.env["MC_ORPHAN_GITLAB_PROJECTS"] = p
        self.env["MC_GITLAB_GATED_FILE"] = "off"
        self.env["MC_GITLAB_GATED_REPOS"] = ""
        self.env["MC_GITLAB_GATED_API"] = "off"

    def test_create_reopen_resume_gitlab_gated_github_prs_and_skip_active_gh_ci(self):
        tf = "owner/example-org-title-factory"
        df = "owner/darkfactory"
        u_tf = lambda n: f"https://github.com/{tf}/pull/{n}"
        u_df = lambda n: f"https://github.com/{df}/pull/{n}"
        self._set_gl_fixture({
            tf: {"archived": False, "ci_config_path": "example-org-title-factory.yml@owner/ci-config"},
            df: {"archived": False, "ci_config_path": "darkfactory.yml@owner/ci-config"},
        })
        self.write([
            # 1. Done source card -> create orphan-pr-example-org-title-factory-52 (no-ci)
            {"id": "src-tf-52", "s": "done", "area": "meta-dev", "stack": "meta-dev", "t": "Add check", "l": u_tf(52)},
            # 2. Done source card -> create orphan-pr-example-org-title-factory-53 (CONFLICTING with 0 checks!)
            {"id": "src-tf-53", "s": "done", "area": "meta-dev", "stack": "meta-dev", "t": "Conflict", "l": u_tf(53)},
            # 3. Done canonical card -> reopen orphan-pr-example-org-title-factory-54
            {"id": "orphan-pr-example-org-title-factory-54", "s": "done", "area": "meta-dev", "t": "PR #54", "l": u_tf(54)},
            # 4. Partial unstamped canonical card -> resume orphan-pr-example-org-title-factory-55
            {"id": "orphan-pr-example-org-title-factory-55", "s": "partial", "area": "meta-dev", "t": "PR #55", "l": u_tf(55)},
            # 5. Partial canonical card with existing specific rigNeed -> resume must preserve rigNeed
            {"id": "orphan-pr-example-org-title-factory-56", "s": "partial", "area": "meta-dev", "t": "PR #56", "l": u_tf(56),
             "boat": "off", "rigNeed": "GPU benchmark"},
            # 6. Partial canonical card with Boat fallback rigNeed -> resume must replace with canonical rig GitLab CI need
            {"id": "orphan-pr-example-org-title-factory-57", "s": "partial", "area": "meta-dev", "t": "PR #57", "l": u_tf(57),
             "boat": "off", "rigNeed": "Boat fallback: sandbox limitation"},
            # 7. Done canonical card with existing specific rigNeed -> reopen must preserve specific rigNeed
            {"id": "orphan-pr-example-org-title-factory-58", "s": "done", "area": "meta-dev", "t": "PR #58", "l": u_tf(58),
             "boat": "off", "rigNeed": "RemoteVPS ssh"},
            # 8. Done darkfactory card with ACTIVE GitHub CI check -> create must NOT set boat=off
            {"id": "src-df-111", "s": "done", "area": "meta-dev", "t": "DF check", "l": u_df(111)},
        ], {
            tf: [
                {**gh_pr(52, mergeable="MERGEABLE"), "url": u_tf(52), "statusCheckRollup": []},
                {**gh_pr(53, mergeable="CONFLICTING"), "url": u_tf(53), "statusCheckRollup": []},
                {**gh_pr(54, mergeable="MERGEABLE"), "url": u_tf(54), "statusCheckRollup": []},
                {**gh_pr(55, mergeable="MERGEABLE"), "url": u_tf(55), "statusCheckRollup": []},
                {**gh_pr(56, mergeable="MERGEABLE"), "url": u_tf(56), "statusCheckRollup": []},
                {**gh_pr(57, mergeable="MERGEABLE"), "url": u_tf(57), "statusCheckRollup": []},
                {**gh_pr(58, mergeable="MERGEABLE"), "url": u_tf(58), "statusCheckRollup": []},
            ],
            df: [
                {**gh_pr(111, mergeable="MERGEABLE"), "url": u_df(111),
                 "statusCheckRollup": [{"workflowName": "CI", "status": "COMPLETED", "conclusion": "SUCCESS"}]},
            ],
        })
        self.env["MC_PRGUARD_MAX_ACTS"] = "10"
        self.tick()
        ids = self.ids()

        # 1. Created no-ci PR #52 -> boat=off + rigNeed + Host: rig task
        c52 = ids["orphan-pr-example-org-title-factory-52"]
        self.assertEqual(c52["s"], "planned")
        self.assertEqual(c52.get("boat"), "off")
        self.assertIn("rig GitLab CI", c52.get("rigNeed", ""))
        self.assertIn("Host: rig (rig GitLab CI: GitLab-gated repo)", open(c52["task"]).read())

        # 2. Created CONFLICTING PR #53 with 0 checks -> boat=off + rigNeed + conflict guidance
        c53 = ids["orphan-pr-example-org-title-factory-53"]
        self.assertEqual(c53["s"], "planned")
        self.assertEqual(c53.get("boat"), "off")
        self.assertIn("rig GitLab CI", c53.get("rigNeed", ""))
        self.assertIn("prguard-conflict-guidance", open(c53["task"]).read())

        # 3. Reopened PR #54 -> boat=off + rigNeed
        c54 = ids["orphan-pr-example-org-title-factory-54"]
        self.assertEqual(c54["s"], "planned")
        self.assertEqual(c54.get("boat"), "off")
        self.assertIn("rig GitLab CI", c54.get("rigNeed", ""))

        # 4. Resumed unstamped PR #55 -> boat=off + rigNeed
        c55 = ids["orphan-pr-example-org-title-factory-55"]
        self.assertEqual(c55["s"], "planned")
        self.assertEqual(c55.get("boat"), "off")
        self.assertIn("rig GitLab CI", c55.get("rigNeed", ""))

        # 5. Resumed PR #56 with pre-existing specific rigNeed -> preserved
        c56 = ids["orphan-pr-example-org-title-factory-56"]
        self.assertEqual(c56["s"], "planned")
        self.assertEqual(c56.get("boat"), "off")
        self.assertEqual(c56.get("rigNeed"), "GPU benchmark")

        # 6. Resumed PR #57 with Boat fallback rigNeed -> upgraded to rig GitLab CI need
        c57 = ids["orphan-pr-example-org-title-factory-57"]
        self.assertEqual(c57["s"], "planned")
        self.assertEqual(c57.get("boat"), "off")
        self.assertIn("rig GitLab CI", c57.get("rigNeed", ""))

        # 7. Reopened PR #58 with pre-existing specific rigNeed -> preserved
        c58 = ids["orphan-pr-example-org-title-factory-58"]
        self.assertEqual(c58["s"], "planned")
        self.assertEqual(c58.get("boat"), "off")
        self.assertEqual(c58.get("rigNeed"), "RemoteVPS ssh")

        # 8. darkfactory PR #111 with active GH CI -> Boat-eligible (no boat=off)
        c111 = ids["orphan-pr-darkfactory-111"]
        self.assertEqual(c111["s"], "planned")
        self.assertNotIn("boat", c111)
        self.assertNotIn("rigNeed", c111)

    def test_non_orphan_resume_untouched_gitlab_mr_resume_stamps_and_norm_gh_superseded(self):
        tf = "owner/example-org-title-factory"
        u_tf = lambda n: f"https://github.com/{tf}/pull/{n}"
        gl_url = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/310"
        self._set_gl_fixture({
            tf: {"archived": False, "ci_config_path": "example-org-title-factory.yml@owner/ci-config"},
        })
        self.write([
            # Non-orphan partial card on GitLab-gated repo -> resume must NOT stamp boat=off
            {"id": "feature-tf-60", "s": "partial", "area": "meta-dev", "t": "Feature PR #60", "l": u_tf(60)},
            # Unstamped orphan-pr-* card for rig GitLab MR -> resume stamps boat=off + GITLAB_RIG_NEED
            {"id": "orphan-pr-omp-discord-bot-310", "s": "partial", "area": "meta-dev", "t": "MR !310", "l": gl_url},
        ], {
            tf: [{**gh_pr(60, mergeable="MERGEABLE"), "url": u_tf(60), "statusCheckRollup": []}],
            "gitlab:owner/omp-discord-bot": [
                {"iid": 310, "title": "MR 310", "created_at": CREATED, "detailed_merge_status": "mergeable",
                 "author": {"username": "owner"}},
            ],
        })
        self.tick()
        ids = self.ids()
        self.assertEqual(ids["feature-tf-60"]["s"], "planned")
        self.assertNotIn("boat", ids["feature-tf-60"])
        self.assertEqual(ids["orphan-pr-omp-discord-bot-310"]["s"], "planned")
        self.assertEqual(ids["orphan-pr-omp-discord-bot-310"].get("boat"), "off")
        self.assertEqual(ids["orphan-pr-omp-discord-bot-310"].get("rigNeed"), O.GITLAB_RIG_NEED)

        # _norm_gh checkCount respects _superseded for NEWEST_RUN_WINS workflows
        normed = G._norm_gh({
            "number": 77, "title": "Superseded", "createdAt": CREATED, "mergeable": "MERGEABLE",
            "statusCheckRollup": [
                {"workflowName": "review-freshness", "status": "COMPLETED", "conclusion": "FAILURE",
                 "detailsUrl": "https://github.com/a/b/actions/runs/100/job/1"},
                {"workflowName": "review-freshness", "status": "COMPLETED", "conclusion": "SUCCESS",
                 "detailsUrl": "https://github.com/a/b/actions/runs/200/job/2"},
            ],
        })
        self.assertEqual(normed["checkCount"], 1)
        self.assertEqual(normed["tier"], "ready")

    def test_escalate_reopening_done_gitlab_gated_card_stamps_boat_off_and_rigneed(self):
        tf = "owner/example-org-title-factory"
        u_tf = f"https://github.com/{tf}/pull/61"
        cid = "orphan-pr-example-org-title-factory-61"
        self._set_gl_fixture({
            tf: {"archived": False, "ci_config_path": "example-org-title-factory.yml@owner/ci-config"},
        })
        self.write([
            {"id": cid, "s": "done", "area": "meta-dev", "t": "PR #61", "l": u_tf},
        ], {
            tf: [{**gh_pr(61, mergeable="MERGEABLE"), "url": u_tf, "statusCheckRollup": []}],
        })
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid} stack meta-dev\n")
        self.tick()
        c61 = self.ids()[cid]
        self.assertEqual(c61.get("boat"), "off")
        self.assertIn("rig GitLab CI", c61.get("rigNeed", ""))

class TradingAutostartPrGuard(Base):
    """Card orphanheal-trading-autostart: mc_prguard create and reopen inherit autostart=1 from
    already-authorized, non-gated trading parents and refuse for gated/unauthorized trading parents."""

    def test_create_and_reopen_trading_autostart_inheritance(self):
        gl_repo = "gitlab:owner/ibkr-monitor"
        gl_url = lambda n: f"https://omarchy-rig.example-tailnet.ts.net:8446/owner/ibkr-monitor/-/merge_requests/{n}"
        self.write([
            # 1. Authorized non-gated trading parent -> create inherits autostart=1
            {"id": "tree-sweep-ibkr-monitor", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "autostart": "1", "t": "Repo hygiene sweep", "l": gl_url(10)},
            # 2. Unauthorized trading parent (no autostart) -> create does NOT set autostart
            {"id": "ibkr-manual-pr", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "t": "Manual ibkr fix", "l": gl_url(11)},
            # 3. Reopen where cid appears BEFORE authorized parent in items.json -> inherits autostart=1
            {"id": "orphan-pr-ibkr-monitor-12", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "t": "Finish PR #12 (ibkr-monitor)", "l": gl_url(12)},
            {"id": "ibkr-clean-parent-12", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "autostart": "1", "t": "Clean parent 12", "l": gl_url(12)},
            # 4. Reopen where ONLY cid links PR and authorized parent is referenced via title -> inherits autostart=1
            {"id": "orphan-pr-ibkr-monitor-13", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "t": "Finish PR #13 (ibkr-monitor): left open after card ibkr-title-parent-13 ended",
             "l": gl_url(13)},
            {"id": "ibkr-title-parent-13", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "autostart": "1", "t": "Title-referenced parent 13"},
            # 5. Reopen where parent is gated (risk=orders, autostart=1) -> does NOT set autostart
            {"id": "orphan-pr-ibkr-monitor-14", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "t": "Finish PR #14 (ibkr-monitor): left open after card ibkr-orders-parent-14 ended",
             "l": gl_url(14)},
            {"id": "ibkr-orders-parent-14", "s": "done", "area": "trading", "stack": "trading",
             "risk": "orders", "autostart": "1", "t": "Live order change", "l": gl_url(14)},
        ], {
            gl_repo: [
                {"iid": n, "title": f"MR {n}", "created_at": CREATED, "detailed_merge_status": "mergeable",
                 "author": {"username": "owner"}}
                for n in (10, 11, 12, 13, 14)
            ],
        })
        self.tick()
        ids = self.ids()

        self.assertEqual(ids["orphan-pr-ibkr-monitor-10"]["s"], "planned")
        self.assertEqual(ids["orphan-pr-ibkr-monitor-10"].get("autostart"), "1")

        self.assertEqual(ids["orphan-pr-ibkr-monitor-11"]["s"], "planned")
        self.assertNotIn("autostart", ids["orphan-pr-ibkr-monitor-11"])

        self.assertEqual(ids["orphan-pr-ibkr-monitor-12"]["s"], "planned")
        self.assertEqual(ids["orphan-pr-ibkr-monitor-12"].get("autostart"), "1")

        self.assertEqual(ids["orphan-pr-ibkr-monitor-13"]["s"], "planned")
        self.assertEqual(ids["orphan-pr-ibkr-monitor-13"].get("autostart"), "1")

        self.assertEqual(ids["orphan-pr-ibkr-monitor-14"]["s"], "planned")
        self.assertNotIn("autostart", ids["orphan-pr-ibkr-monitor-14"])

    def test_prguard_spoof_escalation_and_adr_reopen_guards(self):
        """Plan-review & diff-review guards: primary-owner spoof resistance (unit + tick), escalation no-autostart,
        and ADR/proposal PR title on reopen blocking autostart inheritance."""
        gl_repo = "gitlab:owner/ibkr-monitor"
        gl_url = lambda n: f"https://omarchy-rig.example-tailnet.ts.net:8446/owner/ibkr-monitor/-/merge_requests/{n}"
        esc_cid = "orphan-pr-ibkr-monitor-22"

        # Direct unit checks for _pick_pr_source and _pr_has_gated_owner (incidental mention vs primary, missing by_id)
        clean_card = {"id": "clean-a", "s": "done", "area": "trading", "stack": "trading", "risk": "code", "autostart": "1"}
        gated_card = {"id": "gated-b", "s": "done", "area": "trading", "stack": "trading", "risk": "orders", "autostart": "1"}
        ent_incidental = {"cards": {"clean-a": ["n"], "gated-b": ["l"]}}
        by_id_unit = {"clean-a": clean_card, "gated-b": gated_card}
        self.assertEqual(G._pick_pr_source(ent_incidental, by_id_unit), "gated-b")
        self.assertTrue(G._pr_has_gated_owner(ent_incidental, by_id_unit, self.d))
        # Missing by_id primary owner -> fail closed
        self.assertTrue(G._pr_has_gated_owner({"cards": {"missing-id": ["l"]}}, by_id_unit, self.d))
        # Incidental-only mention (no primary owner) -> fail closed when require_primary=True
        self.assertTrue(G._pr_has_gated_owner({"cards": {"clean-a": ["n"]}}, by_id_unit, self.d, require_primary=True))

        self.write([
            # B3a (tick E2E): TWO `l`-linked done cards — clean autostart=1 appears BEFORE gated risk=orders -> must NOT grant autostart
            {"id": "ibkr-clean-first-20", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "autostart": "1", "t": "Clean first", "l": gl_url(20)},
            {"id": "ibkr-gated-second-20", "s": "done", "area": "trading", "stack": "trading",
             "risk": "orders", "autostart": "1", "t": "Live order PR", "l": gl_url(20)},
            # I6: Reopen on PR whose title changed to [ADR] proposal -> must NOT inherit autostart
            {"id": "orphan-pr-ibkr-monitor-21", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "t": "Finish PR #21 (ibkr-monitor): left open after card ibkr-clean-21 ended",
             "l": gl_url(21)},
            {"id": "ibkr-clean-21", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "autostart": "1", "t": "Clean parent 21", "l": gl_url(21)},
            # B3b: Escalation reopening done card after hitting MAX_RUNS -> must NOT inherit autostart
            {"id": esc_cid, "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "t": "Finish PR #22 (ibkr-monitor): left open after card ibkr-clean-22 ended",
             "l": gl_url(22)},
            {"id": "ibkr-clean-22", "s": "done", "area": "trading", "stack": "trading",
             "risk": "code", "autostart": "1", "t": "Clean parent 22", "l": gl_url(22)},
        ], {
            gl_repo: [
                {"iid": 20, "title": "MR 20", "created_at": CREATED, "detailed_merge_status": "mergeable",
                 "author": {"username": "owner"}},
                {"iid": 21, "title": "[ADR] Proposal: route orders", "created_at": CREATED, "detailed_merge_status": "mergeable",
                 "author": {"username": "owner"}},
                {"iid": 22, "title": "MR 22", "created_at": CREATED, "detailed_merge_status": "mergeable",
                 "author": {"username": "owner"}},
            ],
        })
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {esc_cid} stack trading\n")
        self.tick()
        ids = self.ids()
        self.assertNotIn("autostart", ids["orphan-pr-ibkr-monitor-20"])
        self.assertNotIn("autostart", ids["orphan-pr-ibkr-monitor-21"])
        self.assertNotIn("autostart", ids[esc_cid])

    def test_escalation_park_clears_autostart_and_close_stays_separate(self):
        """Diff-review B1 & B2: an owner's Keep parked stays backlog + clears autostart (never falls into close);
        an auto-decided one parks nothing (card autogrind-never-park); auto-decided Close PR enters close branch (never falls into retry); owner-answered Keep parked clears autostart."""
        d_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001337982976"
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001342177280"

        # 1. The owner chose "Keep parked" before, on trading card with autostart=1 -> backlog, autostart cleared, NOT close/planned
        post_park, _ = ConflictAndNoSilentStopper._start_mock_post(
            self, lambda body, n: (200, {"ok": True, "alreadyAnswered": [{"id": "q1", "answer": ["Keep parked"], "url": d_url}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_park
        cid_park = "orphan-pr-vertex-research-public-501"
        self.write([{"id": cid_park, "s": "partial", "area": "trading", "stack": "trading",
                     "risk": "code", "autostart": "1", "t": "PR #501", "l": U(501)}],
                   {REPO: [gh_pr(501, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid_park} stack trading\n")
        self.tick()
        c_park = self.ids()[cid_park]
        self.assertEqual(c_park["s"], "backlog")
        self.assertNotIn("autostart", c_park)
        self.assertIn("parked", c_park["n"].lower())
        self.assertNotIn("close pr", c_park["n"].lower())
        self.assertEqual(c_park["parkedBy"], d_url)

        # 1b. The bot picked "Keep parked": the card stays in the queue
        post_auto, _ = ConflictAndNoSilentStopper._start_mock_post(
            self, lambda body, n: (200, {"ok": True, "decided": [{"id": "q1", "choice": "Keep parked", "kind": "pick", "url": d_url}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_auto
        cid_auto = "orphan-pr-vertex-research-public-504"
        self.write([{"id": cid_auto, "s": "partial", "area": "vertex", "t": "PR #504", "l": U(504)}],
                   {REPO: [gh_pr(504, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid_auto} stack vertex\n")
        self.tick()
        self.assertEqual(self.ids()[cid_auto]["s"], "planned")

        # 2. Auto-decided "Close PR as superseded" -> planned with close PR note (NOT retrying PR)
        post_close, _ = ConflictAndNoSilentStopper._start_mock_post(
            self, lambda body, n: (200, {"ok": True, "decided": [{"id": "q1", "choice": "Close PR as superseded", "kind": "pick", "url": d_url}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_close
        cid_close = "orphan-pr-vertex-research-public-502"
        self.write([{"id": cid_close, "s": "partial", "area": "trading", "stack": "trading",
                     "risk": "code", "autostart": "1", "t": "PR #502", "l": U(502)}],
                   {REPO: [gh_pr(502, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid_close} stack trading\n")
        self.tick()
        c_close = self.ids()[cid_close]
        self.assertEqual(c_close["s"], "planned")
        self.assertIn("close pr", c_close["n"].lower())
        self.assertNotIn("retrying pr", c_close["n"].lower())
        self.assertTrue(c_close.get("triesFrom"))

        # 3. Owner-answered "Keep parked" in tick() -> moves to backlog AND clears autostart
        post_ask, _ = ConflictAndNoSilentStopper._start_mock_post(
            self, lambda body, n: (200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_ask
        cid_ans = "orphan-pr-vertex-research-public-503"
        self.write([{"id": cid_ans, "s": "partial", "area": "trading", "stack": "trading",
                     "risk": "code", "autostart": "1", "t": "PR #503", "l": U(503)}],
                   {REPO: [gh_pr(503, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid_ans} stack trading\n")
        self.tick()
        self.assertEqual(self.ids()[cid_ans]["s"], "waiting")
        with open(self.items) as fh:
            raw = json.load(fh)
        for it in raw["items"]:
            if it["id"] == cid_ans:
                it["s"] = "partial"
                it.pop("q", None)
                it.pop("action", None)
                it["queued"] = int(time.time() * 1000) + 5_000
                it["n"] = "📨 answered 19:45: Keep parked"
        with open(self.items, "w") as fh:
            json.dump(raw, fh)
        self.tick()
        c_ans = self.ids()[cid_ans]
        self.assertEqual(c_ans["s"], "backlog")
        self.assertNotIn("autostart", c_ans)

    def test_park_clears_autostart_before_backlog_and_aborts_on_clear_failure(self):
        """Diff-review Important #2 & Blocker #1: both an earlier and a new owner park clear autostart
        (field + tag) BEFORE calling `set ... backlog`, abort before backlog if clear fails, and
        _pr_has_gated_owner catches prose-gated primary owners."""
        # Blocker #1 parity in _pr_has_gated_owner
        clean = {"id": "c-clean", "s": "done", "area": "trading", "stack": "trading", "risk": "code", "autostart": "1", "t": "Sweep"}
        prose_arm = {"id": "c-arm", "s": "done", "area": "trading", "stack": "trading", "risk": "code", "autostart": "1",
                     "t": "Helper", "n": "Arm the trading bot when done"}
        prose_dep = {"id": "c-dep", "s": "done", "area": "trading", "stack": "trading", "risk": "code", "autostart": "1",
                     "t": "Bridge", "n": "Restart exec-node after merge"}
        ent_arm = {"cards": {"c-clean": ["l"], "c-arm": ["l"]}}
        ent_dep = {"cards": {"c-dep": ["l"]}}
        self.assertTrue(G._pr_has_gated_owner(ent_arm, {"c-clean": clean, "c-arm": prose_arm}, self.d))
        self.assertTrue(G._pr_has_gated_owner(ent_dep, {"c-dep": prose_dep}, self.d))

        d_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001346371584"
        ask_url = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001350565888"
        real_mc = os.path.join(KIT, "mc")

        def make_logging_mc(log_path, fail_clear=False):
            p = os.path.join(self.d, f"wrap-mc-{'fail' if fail_clear else 'ok'}-{os.path.basename(log_path)}")
            with open(p, "w") as sf:
                sf.write(
                    "#!/bin/sh\n"
                    f"printf '%s\n' \"$*\" >> {log_path}\n"
                    + ('if [ "$1" = "field" ] && [ "$3" = "autostart" ] && [ "$4" = "-" ]; then exit 1; fi\n' if fail_clear else "")
                    + f'exec "{real_mc}" "$@"\n'
                )
            os.chmod(p, 0o755)
            return p

        # 1. Earlier owner park: autostart field + tag cleared BEFORE set ... backlog
        log1 = os.path.join(self.d, "park-order-1.log")
        post_park, _ = ConflictAndNoSilentStopper._start_mock_post(
            self, lambda body, n: (200, {"ok": True, "alreadyAnswered": [{"id": "q1", "answer": ["Keep parked"], "url": d_url}]})
        )
        self.env["MC_PRGUARD_POST_URL"] = post_park
        cid1 = "orphan-pr-vertex-research-public-511"
        self.write([{"id": cid1, "s": "partial", "area": "trading", "stack": "trading",
                     "risk": "code", "autostart": "1", "tags": ["autostart"], "t": "PR #511", "l": U(511)}],
                   {REPO: [gh_pr(511, mergeable="CONFLICTING")]})
        with open(self.spawnlog, "w") as sf:
            for h in (1, 2, 3):
                sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid1} stack trading\n")
        orig_mc = self.env["MC_BIN"]
        try:
            self.env["MC_BIN"] = make_logging_mc(log1, fail_clear=False)
            self.tick()
            calls1 = open(log1).read().splitlines()
            i_f1 = next((i for i, c in enumerate(calls1) if f"field {cid1} autostart -" in c), -1)
            i_t1 = next((i for i, c in enumerate(calls1) if f"tag {cid1} -autostart" in c), -1)
            i_s1 = next((i for i, c in enumerate(calls1) if c.startswith(f"set {cid1} backlog ")), -1)
            self.assertGreaterEqual(i_f1, 0, calls1)
            self.assertGreaterEqual(i_t1, 0, calls1)
            self.assertGreater(i_s1, i_f1, calls1)
            self.assertGreater(i_s1, i_t1, calls1)
            c1 = self.ids()[cid1]
            self.assertEqual(c1["s"], "backlog")
            self.assertNotIn("autostart", c1)
            self.assertNotIn("autostart", c1.get("tags") or [])

            # 2. Earlier owner park when autostart clear fails -> NEVER moves card to backlog
            log2 = os.path.join(self.d, "park-order-2.log")
            cid2 = "orphan-pr-vertex-research-public-512"
            self.write([{"id": cid2, "s": "partial", "area": "trading", "stack": "trading",
                         "risk": "code", "autostart": "1", "t": "PR #512", "l": U(512)}],
                       {REPO: [gh_pr(512, mergeable="CONFLICTING")]})
            with open(self.spawnlog, "w") as sf:
                for h in (1, 2, 3):
                    sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid2} stack trading\n")
            self.env["MC_BIN"] = make_logging_mc(log2, fail_clear=True)
            self.tick()
            calls2 = open(log2).read().splitlines()
            self.assertFalse(any(c.startswith(f"set {cid2} backlog ") for c in calls2), calls2)
            self.assertEqual(self.ids()[cid2]["s"], "partial")

            # 3. Owner-answered park in tick(): autostart field + tag cleared BEFORE set ... backlog,
            #    and failure aborts before backlog
            post_ask, _ = ConflictAndNoSilentStopper._start_mock_post(
                self, lambda body, n: (200, {"ok": True, "asks": [{"questions": [{"id": "q1", "url": ask_url}]}]})
            )
            self.env["MC_PRGUARD_POST_URL"] = post_ask
            self.env["MC_BIN"] = orig_mc
            cid3 = "orphan-pr-vertex-research-public-513"
            self.write([{"id": cid3, "s": "partial", "area": "trading", "stack": "trading",
                         "risk": "code", "autostart": "1", "tags": ["autostart"], "t": "PR #513", "l": U(513)}],
                       {REPO: [gh_pr(513, mergeable="CONFLICTING")]})
            with open(self.spawnlog, "w") as sf:
                for h in (1, 2, 3):
                    sf.write(f"2026-11-2{h} 10:00:00 spawned x: tab wB:t{h} pane wB:p{h} cwd /x card {cid3} stack trading\n")
            self.tick()
            raw = json.load(open(self.items))
            for it in raw["items"]:
                if it["id"] == cid3:
                    it["s"] = "partial"
                    it.pop("q", None)
                    it.pop("action", None)
                    it["queued"] = int(time.time() * 1000) + 5_000
                    it["n"] = "📨 answered 19:45: Keep parked"
            json.dump(raw, open(self.items, "w"))

            log3_fail = os.path.join(self.d, "park-order-3-fail.log")
            self.env["MC_BIN"] = make_logging_mc(log3_fail, fail_clear=True)
            self.tick()
            calls3_fail = open(log3_fail).read().splitlines()
            self.assertFalse(any(c.startswith(f"set {cid3} backlog ") for c in calls3_fail), calls3_fail)
            self.assertEqual(self.ids()[cid3]["s"], "partial")

            log3_ok = os.path.join(self.d, "park-order-3-ok.log")
            self.env["MC_BIN"] = make_logging_mc(log3_ok, fail_clear=False)
            self.tick()
            calls3 = open(log3_ok).read().splitlines()
            i_f3 = next((i for i, c in enumerate(calls3) if f"field {cid3} autostart -" in c), -1)
            i_t3 = next((i for i, c in enumerate(calls3) if f"tag {cid3} -autostart" in c), -1)
            i_s3 = next((i for i, c in enumerate(calls3) if c.startswith(f"set {cid3} backlog ")), -1)
            self.assertGreaterEqual(i_f3, 0, calls3)
            self.assertGreaterEqual(i_t3, 0, calls3)
            self.assertGreater(i_s3, i_f3, calls3)
            self.assertGreater(i_s3, i_t3, calls3)
            c3 = self.ids()[cid3]
            self.assertEqual(c3["s"], "backlog")
            self.assertNotIn("autostart", c3)
            self.assertNotIn("autostart", c3.get("tags") or [])
        finally:
            self.env["MC_BIN"] = orig_mc

if __name__ == "__main__":
    unittest.main(verbosity=1)
