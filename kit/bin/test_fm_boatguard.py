#!/usr/bin/env python3
"""Tests for kit/bin/fm-boatguard (card boat-only-guard-and-watchdog): the every-minute watchdog closes a boat-only
job that runs in a local rig pane and moves its card back to planned; Boat jobs, focused panes and hand-made panes
are never closed."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
TOOL = os.path.join(HERE, "fm-boatguard")
NOW_MS = 1_800_000_000_000


def row(card, pane, mode=None, **kw):
    r = {"tsMs": NOW_MS - 60_000, "card": card, "pane": pane, "tab": pane.replace(":p", ":t"),
         "cwd": f"/home/u/Github/tools/repo-wt-{card}", "worktree": f"/home/u/Github/tools/repo-wt-{card}", **kw}
    if mode:
        r["mode"] = mode
    return r


class BoatGuard(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp(prefix="test-boatguard-")
        self.cmdlog = os.path.join(self.td, "cmds.jsonl")

    def tearDown(self):
        subprocess.run(["rm", "-rf", self.td])

    def run_tool(self, cards, rows, panes, rc=None, dry=False, want_rc=0):
        # A live pane sits in its job folder unless a test says otherwise (the close rule needs a confirmed folder).
        by_pane = {r.get("pane"): r for r in rows}
        panes = [p if "cwd" in p or p["pane_id"] not in by_pane else {**p, "cwd": by_pane[p["pane_id"]]["worktree"]}
                 for p in panes]
        items = os.path.join(self.td, "items.json")
        with open(items, "w") as f:
            json.dump({"items": cards}, f)
        spawned = os.path.join(self.td, "spawned.jsonl")
        with open(spawned, "w") as f:
            f.writelines(json.dumps(r) + "\n" for r in rows)
        env = {**os.environ, "FM_ITEMS": items, "FM_SPAWNED": spawned, "FM_BOATGUARD_CMD": self.cmdlog,
               "FM_BOATGUARD_PANES": json.dumps(panes), "FM_BOATGUARD_LOG": os.path.join(self.td, "log"),
               "FM_BOATGUARD_STATE": os.path.join(self.td, "state.json"), "FM_BOATGUARD_FM": "fm",
               "FM_BOATGUARD_RC": json.dumps(rc or {}), "FM_BOATGUARD_NOW": str(NOW_MS / 1000),
               "FM_DASHBOARD_URL": "https://dash.test/reports/firstmate/"}
        p = subprocess.run([sys.executable, TOOL] + (["--dry-run"] if dry else []), capture_output=True, text=True,
                           env=env, timeout=30)
        self.assertEqual(p.returncode, want_rc, p.stderr)
        return p.stdout, self.cmds()

    def cmds(self):
        if not os.path.exists(self.cmdlog):
            return []
        with open(self.cmdlog) as f:
            return [json.loads(ln) for ln in f]

    def test_rig_fallback_closed_and_card_planned(self):
        cards = [{"id": "c-rig", "s": "running", "job": "wB:p1", "boatOnly": "1"}]
        out, cmds = self.run_tool(cards, [row("c-rig", "wB:p1")], [{"pane_id": "wB:p1"}])
        self.assertEqual(cmds[0], ["herdr", "pane", "close", "wB:p1"])
        self.assertIn(["fm", "field", "c-rig", "job", "-", "--from", "running"], cmds)
        sets = [c for c in cmds if c[:4] == ["fm", "set", "c-rig", "planned"]]
        self.assertEqual(len(sets), 1)
        self.assertEqual(sets[0][-2:], ["--from", "running"])
        self.assertIn("boat-only job ran on the rig", sets[0][4])
        posts = [c for c in cmds if c[0] == "post"]
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0][1], "omp-alerts")
        self.assertIn("- **Card:** ⚓ [Card ↗](<https://dash.test/reports/firstmate/?item=c-rig>)", posts[0][2])
        self.assertNotIn("⚓ item:", posts[0][2])
        self.assertNotIn("boat-only card c-rig", posts[0][2])
        self.assertIn("card -> planned", out)

    def test_card_field_is_the_source_of_truth(self):
        """A row flag without the card field (the owner lifted the rule) is not acted on; with the field, a job tag
        that is the tab id still matches the row's tab."""
        cards = [{"id": "c-flag", "s": "running", "job": "wB:t2"}]
        _, cmds = self.run_tool(cards, [row("c-flag", "wB:p2", boatOnly=True)], [{"pane_id": "wB:p2"}])
        self.assertEqual(cmds, [])
        cards[0]["boatOnly"] = "1"
        _, cmds = self.run_tool(cards, [row("c-flag", "wB:p2")], [{"pane_id": "wB:p2"}])
        self.assertIn(["herdr", "pane", "close", "wB:p2"], cmds)

    def test_job_with_newer_receipt_left_to_autoclear(self):
        """The watchdog runs before fm-autoclear's pass: a job that already wrote its receipt is not touched."""
        rdir = os.path.join(self.td, "receipts")
        os.makedirs(rdir)
        with open(os.path.join(rdir, "c-done.json"), "w") as f:
            json.dump({"card": "c-done", "result": "done", "tsMs": NOW_MS}, f)
        cards = [{"id": "c-done", "s": "running", "job": "wB:p13", "boatOnly": "1"}]
        os.environ["FM_RECEIPTS"] = rdir
        try:
            _, cmds = self.run_tool(cards, [row("c-done", "wB:p13")], [{"pane_id": "wB:p13"}])
        finally:
            os.environ.pop("FM_RECEIPTS")
        self.assertEqual(cmds, [])

    def test_boat_job_left_alone(self):
        cards = [{"id": "c-boat", "s": "running", "job": "wB:p3", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [row("c-boat", "wB:p3", mode="boat")], [{"pane_id": "wB:p3"}])
        self.assertEqual(cmds, [])

    def test_newest_row_wins(self):
        """An old local row of the same pane does not count once a newer Boat row exists, and the other way round."""
        cards = [{"id": "c-x", "s": "running", "job": "wB:p4", "boatOnly": "1"}]
        old_local = row("c-x", "wB:p4", tsMs=NOW_MS - 600_000)
        new_boat = row("c-x", "wB:p4", mode="boat")
        _, cmds = self.run_tool(cards, [old_local, new_boat], [{"pane_id": "wB:p4"}])
        self.assertEqual(cmds, [])
        # The other way round: an old Boat row, then a newer local rig start of the same pane -> closed.
        old_boat = row("c-x", "wB:p4", mode="boat", tsMs=NOW_MS - 600_000)
        new_local = row("c-x", "wB:p4")
        _, cmds = self.run_tool(cards, [old_boat, new_local], [{"pane_id": "wB:p4"}])
        self.assertIn(["herdr", "pane", "close", "wB:p4"], cmds)

    def test_pane_in_other_folder_not_closed(self):
        """A pane id from a stale job field that now runs in another folder is only alerted, never closed."""
        cards = [{"id": "c-reuse", "s": "running", "job": "wB:p12", "boatOnly": "1"}]
        r = row("c-reuse", "wB:p12")
        _, cmds = self.run_tool(cards, [r], [{"pane_id": "wB:p12", "cwd": "/home/u/Github/other"}])
        self.assertFalse(any(c[:3] == ["herdr", "pane", "close"] for c in cmds))
        self.assertIn("not confirmed in the job folder", [c for c in cmds if c[0] == "post"][0][2])
        os.remove(self.cmdlog)
        _, cmds = self.run_tool(cards, [r], [{"pane_id": "wB:p12", "cwd": r["worktree"] + "/sub"}])
        self.assertIn(["herdr", "pane", "close", "wB:p12"], cmds)  # a subfolder of the job folder still counts

    def test_unconfirmed_folder_not_closed(self):
        """No pane cwd (or no row folder): the folder cannot be confirmed, so the pane is only alerted."""
        cards = [{"id": "c-nocwd", "s": "running", "job": "wB:p14", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [row("c-nocwd", "wB:p14")], [{"pane_id": "wB:p14", "cwd": ""}])
        self.assertFalse(any(c[:3] == ["herdr", "pane", "close"] for c in cmds))
        self.assertIn("not confirmed in the job folder", [c for c in cmds if c[0] == "post"][0][2])

    def test_label_job_tag_matches_row(self):
        cards = [{"id": "c-lbl", "s": "running", "job": "🤖 My job label", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [row("c-lbl", "wB:p15", label="🤖 My job label")], [{"pane_id": "wB:p15"}])
        self.assertIn(["herdr", "pane", "close", "wB:p15"], cmds)

    def test_receipt_and_row_without_timestamp(self):
        """A receipt counts as newer when the row has no tsMs (never close a job that already reported)."""
        rdir = os.path.join(self.td, "receipts")
        os.makedirs(rdir)
        with open(os.path.join(rdir, "c-nots.json"), "w") as f:
            json.dump({"card": "c-nots", "result": "blocked", "tsMs": NOW_MS - 1000}, f)
        r = row("c-nots", "wB:p16")
        r.pop("tsMs")
        os.environ["FM_RECEIPTS"] = rdir
        try:
            _, cmds = self.run_tool([{"id": "c-nots", "s": "running", "job": "wB:p16", "boatOnly": "1"}], [r],
                                    [{"pane_id": "wB:p16"}])
        finally:
            os.environ.pop("FM_RECEIPTS")
        self.assertEqual(cmds, [])

    def test_applied_or_old_receipt_does_not_hide_the_job(self):
        """Round-3 review: a receipt that fm-autoclear already applied (card field receipt = its tsMs), or one older
        than 10 min, never hides a rig job (e.g. the owner answered and the rig pane runs again)."""
        rdir = os.path.join(self.td, "receipts")
        os.makedirs(rdir)
        os.environ["FM_RECEIPTS"] = rdir
        try:
            for cid, rts, applied in (("c-app", NOW_MS - 1000, True), ("c-old", NOW_MS - 11 * 60_000, False)):
                with open(os.path.join(rdir, f"{cid}.json"), "w") as f:
                    json.dump({"card": cid, "result": "blocked", "tsMs": rts}, f)
                r = row(cid, "wB:p17", tsMs=rts - 60_000)
                card = {"id": cid, "s": "running", "job": "wB:p17", "boatOnly": "1", **({"receipt": str(rts)} if applied else {})}
                if os.path.exists(self.cmdlog):
                    os.remove(self.cmdlog)
                _, cmds = self.run_tool([card], [r], [{"pane_id": "wB:p17"}])
                self.assertIn(["herdr", "pane", "close", "wB:p17"], cmds, cid)
        finally:
            os.environ.pop("FM_RECEIPTS")

    def test_unreadable_items_and_failed_pane_list_exit_2(self):
        """Both mean nothing was judged: exit 2, so fm-autoclear counts the run as failed (3 in a row alert)."""
        items = os.path.join(self.td, "items.json")
        with open(items, "w") as f:
            f.write("{broken")
        env = {**os.environ, "FM_ITEMS": items, "FM_SPAWNED": os.path.join(self.td, "none.jsonl"),
               "FM_BOATGUARD_LOG": os.path.join(self.td, "log"), "FM_BOATGUARD_STATE": os.path.join(self.td, "s.json")}
        env.pop("FM_BOATGUARD_PANES", None)
        p = subprocess.run([sys.executable, TOOL], capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
        with open(items, "w") as f:
            json.dump({"items": [{"id": "c", "s": "running", "job": "wB:p1", "boatOnly": "1"}]}, f)
        bindir = os.path.join(self.td, "bin")
        os.makedirs(bindir)
        with open(os.path.join(bindir, "herdr"), "w") as f:
            f.write("#!/bin/sh\necho not-json\n")
        os.chmod(os.path.join(bindir, "herdr"), 0o755)
        p = subprocess.run([sys.executable, TOOL], capture_output=True, text=True, timeout=30,
                           env={**env, "PATH": bindir + os.pathsep + env.get("PATH", "")})
        self.assertEqual(p.returncode, 2, p.stdout + p.stderr)

    def test_card_moved_while_closing_is_reported(self):
        """`fm field ... --from running` refuses (the card moved): no `fm set`, and the alert says the card was not moved."""
        cards = [{"id": "c-mv", "s": "running", "job": "wB:p11", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [row("c-mv", "wB:p11")], [{"pane_id": "wB:p11"}],
                                rc={"fm field c-mv": [3]})
        self.assertFalse(any(c[:2] == ["fm", "set"] for c in cmds))
        self.assertIn("could not be moved to planned", [c for c in cmds if c[0] == "post"][0][2])

    def test_failed_alert_is_sent_next_run(self):
        cards = [{"id": "c-rig", "s": "running", "job": "wB:p1", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [row("c-rig", "wB:p1")], [{"pane_id": "wB:p1"}], rc={"post omp-alerts": [1]})
        self.assertEqual(len([c for c in cmds if c[0] == "post"]), 1)
        st = json.load(open(os.path.join(self.td, "state.json")))
        self.assertEqual(len(st["pending"]), 1)
        # Next run: the pane is gone (closed), the card is planned; the pending close alert is still posted.
        os.remove(self.cmdlog)
        _, cmds = self.run_tool([{"id": "c-rig", "s": "planned", "boatOnly": "1"}], [], [])
        posts = [c for c in cmds if c[0] == "post"]
        self.assertEqual(len(posts), 1)
        self.assertIn("Pane closed, card back to planned", posts[0][2])
        st = json.load(open(os.path.join(self.td, "state.json")))
        self.assertEqual(st["pending"], {})

    def test_fm_writes_are_marked_auto(self):
        """Real-run path: every fm write carries FM_AUTO (fake fm binary records it)."""
        fake = os.path.join(self.td, "fm-fake")
        seen = os.path.join(self.td, "fm-env.jsonl")
        with open(fake, "w") as f:
            f.write(f"#!/usr/bin/env python3\nimport json, os, sys\nopen({seen!r}, 'a').write(json.dumps("
                    "[sys.argv[1:], os.environ.get('FM_AUTO')]) + '\\n')\n")
        os.chmod(fake, 0o755)
        herdr_dir = os.path.join(self.td, "bin")
        os.makedirs(herdr_dir)
        with open(os.path.join(herdr_dir, "herdr"), "w") as f:
            f.write("#!/bin/sh\nexit 0\n")
        os.chmod(os.path.join(herdr_dir, "herdr"), 0o755)
        items = os.path.join(self.td, "items.json")
        with open(items, "w") as f:
            json.dump({"items": [{"id": "c-rig", "s": "running", "job": "wB:p1", "boatOnly": "1"}]}, f)
        spawned = os.path.join(self.td, "spawned.jsonl")
        with open(spawned, "w") as f:
            f.write(json.dumps(row("c-rig", "wB:p1")) + "\n")
        env = {**os.environ, "FM_ITEMS": items, "FM_SPAWNED": spawned, "FM_BOATGUARD_FM": fake,
               "FM_BOATGUARD_PANES": json.dumps([{"pane_id": "wB:p1", "cwd": row("c-rig", "wB:p1")["worktree"]}]), "FM_BOATGUARD_LOG": os.path.join(self.td, "log"),
               "FM_BOATGUARD_STATE": os.path.join(self.td, "state.json"), "FM_BOATGUARD_POST_URL": "http://127.0.0.1:1/x",
               "PATH": herdr_dir + os.pathsep + os.environ.get("PATH", "")}
        env.pop("FM_BOATGUARD_CMD", None)
        p = subprocess.run([sys.executable, TOOL], capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        with open(seen) as f:
            calls = [json.loads(ln) for ln in f]
        self.assertEqual([c[0][:2] for c in calls], [["field", "c-rig"], ["set", "c-rig"]])
        self.assertTrue(all(str(c[1] or "").startswith("fm-boatguard") for c in calls), calls)

    def test_not_boat_only_left_alone(self):
        cards = [{"id": "c-plain", "s": "running", "job": "wB:p5"}]
        _, cmds = self.run_tool(cards, [row("c-plain", "wB:p5")], [{"pane_id": "wB:p5"}])
        self.assertEqual(cmds, [])

    def test_only_running_cards(self):
        cards = [{"id": "c-p", "s": "partial", "job": "wB:p6", "boatOnly": "1"},
                 {"id": "c-pl", "s": "planned", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [row("c-p", "wB:p6")], [{"pane_id": "wB:p6"}])
        self.assertEqual(cmds, [])

    def test_gone_pane_left_to_autoclear(self):
        cards = [{"id": "c-gone", "s": "running", "job": "wB:p7", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [row("c-gone", "wB:p7")], [{"pane_id": "wB:p99"}])
        self.assertEqual(cmds, [])

    def test_focused_pane_not_closed_one_alert(self):
        cards = [{"id": "c-foc", "s": "running", "job": "wB:p8", "boatOnly": "1"}]
        panes = [{"pane_id": "wB:p8", "focused": True}]
        _, cmds = self.run_tool(cards, [row("c-foc", "wB:p8")], panes)
        self.assertFalse(any(c[:3] == ["herdr", "pane", "close"] for c in cmds))
        self.assertFalse(any(c[:2] == ["fm", "set"] for c in cmds))
        self.assertEqual(len([c for c in cmds if c[0] == "post"]), 1)
        _, cmds2 = self.run_tool(cards, [row("c-foc", "wB:p8")], panes)  # same incident: no second alert
        self.assertEqual(len([c for c in cmds2 if c[0] == "post"]), 1)

    def test_hand_made_pane_never_closed(self):
        cards = [{"id": "c-hand", "s": "running", "job": "wB:p9", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [], [{"pane_id": "wB:p9"}])
        self.assertFalse(any(c[:3] == ["herdr", "pane", "close"] for c in cmds))
        posts = [c for c in cmds if c[0] == "post"]
        self.assertEqual(len(posts), 1)
        self.assertIn("not made by fm-spawn", posts[0][2])

    def test_close_failure_keeps_card(self):
        cards = [{"id": "c-cf", "s": "running", "job": "wB:p10", "boatOnly": "1"}]
        _, cmds = self.run_tool(cards, [row("c-cf", "wB:p10")], [{"pane_id": "wB:p10"}],
                                rc={"herdr pane close": [1]})
        self.assertIn(["herdr", "pane", "close", "wB:p10"], cmds)
        self.assertFalse(any(c[:2] == ["fm", "set"] or c[:2] == ["fm", "field"] for c in cmds))
        self.assertIn("closing the pane failed", [c for c in cmds if c[0] == "post"][0][2])

    def test_dry_run_changes_nothing(self):
        cards = [{"id": "c-rig", "s": "running", "job": "wB:p1", "boatOnly": "1"}]
        out, cmds = self.run_tool(cards, [row("c-rig", "wB:p1")], [{"pane_id": "wB:p1"}], dry=True)
        self.assertEqual(cmds, [])
        self.assertIn("DRY close", out)
        self.assertFalse(os.path.exists(os.path.join(self.td, "state.json")))

    def test_no_boat_only_cards_no_herdr_call(self):
        """Fast path: without boat-only cards or rows the tool never lists Herdr panes (bad pane JSON is unread)."""
        items = os.path.join(self.td, "items.json")
        with open(items, "w") as f:
            json.dump({"items": [{"id": "c", "s": "running", "job": "wB:p1"}]}, f)
        spawned = os.path.join(self.td, "spawned.jsonl")
        open(spawned, "w").close()
        env = {**os.environ, "FM_ITEMS": items, "FM_SPAWNED": spawned, "FM_BOATGUARD_CMD": self.cmdlog,
               "FM_BOATGUARD_PANES": "not json", "FM_BOATGUARD_LOG": os.path.join(self.td, "log"),
               "FM_BOATGUARD_STATE": os.path.join(self.td, "state.json")}
        p = subprocess.run([sys.executable, TOOL], capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)


if __name__ == "__main__":
    unittest.main()
