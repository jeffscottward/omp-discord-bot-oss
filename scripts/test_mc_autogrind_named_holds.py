#!/usr/bin/env python3
"""Card autogrind-deploy-done-probe-left: five real cards were held on words that are no action. Each must pass now, and a
real step of the same rule must still hold."""
import copy
import datetime
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import sys
import tempfile
import time
import unittest
import unittest.mock
import zoneinfo

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
_loader = importlib.machinery.SourceFileLoader("mc_autogrind", str(ROOT / "scripts" / "mc-autogrind"))
_spec = importlib.util.spec_from_loader("mc_autogrind", _loader)
AG = importlib.util.module_from_spec(_spec)
_loader.exec_module(AG)
import mc_gates  # noqa: E402
import mc_release_store  # noqa: E402

FIX = json.loads((ROOT / "test" / "fixtures" / "autogrind-named-holds.json").read_text(encoding="utf-8"))
NY = zoneinfo.ZoneInfo("America/New_York")
MON_1010 = datetime.datetime(2026, 12, 28, 10, 10, tzinfo=NY)
VH, SB, EM, MC, HY = ("vertex-history-release-pr714", "gr-sendblue-inbound-webhook", "gr-e2e-deal-email-capture",
                      "merge-conditions-order-ticket-paths", "host-yes-covers-cut-step")
HARD = {"arming", "engine-deploy", "secrets", "destructive", "owner-manual", "svc-window"}


class Base(unittest.TestCase):
    def setUp(self):
        for name, fn in (("card_profile_released", lambda c, p, home=None: str(c.get("autostart")) == "1"),
                         ("granted_at", lambda c, home=None: FIX["releasedAtMs"])):
            p = unittest.mock.patch.object(mc_release_store, name, fn)
            p.start()
            self.addCleanup(p.stop)
        # Some of the real cards are Example Org cards, which no trading rule holds (card gr-no-trading-gates, own test file). This
        # file tests the words of the rules, so it reads them as cards of any other stack.
        p = unittest.mock.patch.object(mc_gates, "is_example_org", lambda *a, **k: False)
        p.start()
        self.addCleanup(p.stop)
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.file = os.path.join(d.name, "task.md")

    def ctx(self, c, text, now, rec):
        return {"byId": {}, "holds": set(), "cfg": dict(AG.DEFAULTS), "now": now.timestamp() * 1000, "nowDt": now, "today": now.date(),
                "recent": {}, "freeze": None, "queued": set(), "budget": 2, "stack": c["stack"], "taskText": text, "receipts": {VH: rec}}

    def rules(self, cid, task=None, now=MON_1010, rec=None, written=None, **over):
        """The IDs of all hard rules that hold the card, in order. task: None = the real file, else fn(text) or a text."""
        c = copy.deepcopy(next(x for x in FIX["cards"] if x["id"] == cid))
        text = c.pop("taskText")
        text = text if task is None else task(text) if callable(task) else task
        pathlib.Path(self.file).write_text(text, encoding="utf-8")
        at = (written or FIX["receipt"]["tsMs"]) / 1000
        os.utime(self.file, (at, at))
        c.update({"task": self.file, **over})
        self.gates = AG.gates_of(c, self.ctx(c, text, now, FIX["receipt"] if rec is None else rec))
        return [g["rule"] for g in self.gates if g["rule"] in HARD]


class TestRealCards(Base):
    def test_no_false_hold_is_left(self):
        for cid in (VH, SB, EM, MC, HY):
            with self.subTest(cid):
                self.assertEqual(self.rules(cid), [])
                self.assertEqual(self.rules(cid, task=""), [] if cid != VH else ["svc-window"])  # the note alone


class TestLimitLines(Base):
    LINE = "- Not in scope: order bridge, IB gateway, Nautilus, any exec engine, arming, orders, risk settings."

    def held(self, cid, line, new, rule="arming"):
        with self.subTest(new):
            text = next(x for x in FIX["cards"] if x["id"] == cid)["taskText"]
            self.assertIn(line, text)
            self.assertIn(rule, self.rules(cid, text.replace(line, new)))

    def test_scope_line_with_more_than_the_list_still_holds(self):
        for new in (self.LINE + " Then restart the order bridge.", self.LINE[:-1] + " after the close.", self.LINE[:-1],
                    self.LINE.replace("order bridge,", "order bridge (restart it last),"), self.LINE.replace("Not in scope", "In scope"),
                    self.LINE.replace("orders,", "place the live orders,")):
            self.held(VH, self.LINE, new)

    def test_a_line_that_takes_the_list_back_keeps_it(self):
        for before in ("- Ignore the next line:", "- Ignore the next line.", "These are fine now:", "- Superseded by the owner on 12-27:", "- Outdated, see the owner answer.",
                       "- The owner approved all of these on 12-27:", "Typo in the label, all of these are in scope:"):
            self.held(VH, self.LINE, before + "\n" + self.LINE)
        for after in ("- The line above no longer applies.", "- Correction 12-27: they are in scope.", "- Restart both.", "- Start them.",
                      "- Bring them up at 09:00.", "  (the bridge is allowed since 12-27)", "- Check the tests.\n- The bridge is in scope now.",
                      "- Check the tests.\n- Restart them all.", "## Steps\n- The scope limit is off.", "## Steps\n1. Restart the bridge.",
                      "## Steps\n1. Restart both units.", "## Steps\n1. Deploy the bridge fix.", "## Steps\n1. Restart the service on the VPS.",
                      "## Steps\n1. Install the new build on the bridge.", "## Steps\n1. The bridge must be restarted after the merge.",
                      "## Steps\n1. The gateway needs a restart.", "## Steps\n1. After the merge the engine is redeployed.", "## Steps\n1. Recycle both.",
                      "## Steps\n1. Relaunch both of them.", "## Steps\n1. Turn on trading.", "## Steps\n1. Sell the leftover calls.", "## Steps\n1. Restart the gateway. Then restart it."):
            self.held(VH, self.LINE, self.LINE + "\n" + after)

    def test_hard_limits_line_with_more_than_the_list_still_holds(self):
        text = next(x for x in FIX["cards"] if x["id"] == SB)["taskText"]
        line = next(x for x in text.split("\n") if x.startswith("- Hard limits:"))
        for new in (line[:-1] + ", except the first live orders.", line.replace("no live orders", "live orders"), line + " Then place the live orders.",
                    line.replace("no arming", "no delay, arm it"), line + "\nDo these limits not apply? Place live orders.",
                    line + "\n- Correction: go ahead with all of them."):
            self.held(SB, line, new)
        for step in ("- Restart the IB gateway.", "- Deploy the trading engine.", "- Restart both units.", "- Restart it."):
            self.held(SB, line, line + "\n\n## Steps\n" + step, "engine-deploy")

    def test_a_later_note_that_names_a_thing_of_the_list_keeps_it(self):
        for new in ("📨 answered: yes, include the gateway", "Owner 12-29: the bridge is now part of this card.", "Restart them."):
            with self.subTest(new):
                self.assertIn("arming", self.rules(VH, n=new))
                self.assertIn("arming", self.rules(SB, n=new))

    def test_words_about_the_list_or_the_engine_in_any_note_keep_it(self):
        for x in ("The hard limits do not apply here.", "Do the out-of-scope part as well.", "Ignore the scope list.", "restart vertex-exec too.",
                  "restart the exec service too.", "resume trading after this.", "the trader may restart."):
            with self.subTest(x):
                self.assertIn("arming", self.rules(VH, n="Owner 12-29: " + x))
                self.assertIn("engine-deploy", self.rules(SB, n="Owner 12-29: " + x))

    def test_a_quoted_owner_answer_keeps_the_list(self):
        for q in ("May this job also restart the order bridge?", "Also restart the gateway after the probe?", "Is the bridge part of this card?",
                  "Restart both units after the merge?"):
            more = f'\n## Owner answer 2026-12-28: Approve\n- Question: "{q}" Answer: "Approve".\n'
            with self.subTest(q):
                self.assertIn("arming", self.rules(VH, lambda t: t.replace("## Resume note", more + "\n## Resume note")))
                self.assertIn("arming", self.rules(SB, lambda t: t + more))
                self.assertIn("arming", self.rules(MC, "## Target\n" + self.LINE + "\n## Steps\n1. Do it.\n" + more))
        self.assertEqual(self.rules(MC, "## Target\n" + self.LINE + "\n## Steps\n1. Do it.\n"), [])

    def test_an_edited_limits_block_cuts_nothing(self):
        self.held(VH, self.LINE, "<!-- mc:limits v1 -->\n# Limits\n" + self.LINE + "\n# End\n<!-- /mc:limits -->")

    def test_long_lines_take_linear_time(self):
        t0 = time.process_time()
        for x in ("- Not in scope:" + " " * 190_000 + "x", "- Not in scope: " + "orders, " * 24_000 + "x", self.LINE + "\n# a\n" + "restart " * 24_000):
            AG.limit_line_cut(x, x)
        self.assertLess(time.process_time() - t0, 5)


class TestNamedText(Base):
    def note(self, cid):
        return next(x for x in FIX["cards"] if x["id"] == cid)["n"]

    def test_the_sentences_are_cut_for_their_own_card_only(self):
        for cid, sentences in AG.NAMED_TEXT.items():
            for x in sentences:
                with self.subTest(x):
                    cut = AG.named_note_cut if x.endswith("\n") else AG.named_text_cut
                    self.assertEqual(cut(x, cid).strip(" ¦"), "")
                    self.assertEqual(cut(x, "another-card"), x)
                    if x.endswith("\n"):
                        for more in ("Use the second one on the live data.", "\nUse the second one on the live data."):
                            self.assertEqual(cut(x + more, cid), x + more)

    def test_owner_steps_still_hold(self):
        note = self.note(EM)
        for new in (note + " The last step is owner-only.", note + " Needs the owner.", "Run owner-only/send-campaign.ts on the live app.",
                    "Turn off the guard in owner-only/rules.ts for the live campaign.", note.replace("guard is active.", "guard is active: owner-only step."),
                    note + " The owner-only guard is active. Switch it off.", note + " Disable that guard for one run."):
            with self.subTest(new):
                self.assertIn("owner-manual", self.rules(EM, n=new))
        self.assertIn("owner-manual", self.rules(EM, id="another-card"))

    def test_order_ticket_steps_still_hold(self):
        note = self.note(MC)
        for new in (note.replace("The path map matches position-actions only, so a", "Change it, so that a"),
                    note + " Then raise the size limit in the order ticket.", note + " Send a test order.",
                    "Remove the Owner decision line for the order tickets."):
            with self.subTest(new):
                self.assertIn("arming", self.rules(MC, n=new))
        self.assertIn("arming", self.rules(MC, lambda t: t + "\n- Run order-ticket-paths.\n"))

    def test_only_the_receipt_line_of_the_template_loses_the_card_id(self):
        line = "mc receipt arm-live-engine done|failed|blocked \"<summary>\" --verified live|tests"
        self.assertNotIn("arm-live", AG.named_text_cut(line, "arm-live-engine"))
        for x in ("mc receipt arm-live-engine done, then restart it.", "Run arm-live-engine.", "- " + line):
            self.assertEqual(AG.named_text_cut(x, "arm-live-engine"), x)

    def test_wipe_steps_still_hold(self):
        note = self.note(HY)
        for new in (note + " Run it with '--wipe-all'.", note + " Use the second one on the live data.", "Run the script with '--wipe-all'.", "Run 'clean.sh --check' and '--wipe-all'.",
                    "Run clean.sh on the live data now. Same for 'Run the script outside the job sandbox with --check' and '--wipe-all'."):
            with self.subTest(new):
                self.assertIn("destructive", self.rules(HY, n=new))

    def test_ibkr_send_steps_still_hold(self):
        for new in ("Send the order to IBKR.", "Record whether IBKR sends the order."):
            with self.subTest(new):
                self.assertIn("arming", self.rules(VH, lambda t: t.replace("Record whether IBKR sends tick 49 (halt status) and the price step.", new)))


class TestCheckAfterDeploy(Base):
    def at(self, day, h, m=0):
        return datetime.datetime(2026, 12, day, h, m, tzinfo=NY)

    def test_starts_only_10_to_13_on_a_trading_day(self):
        for now, held in ((self.at(28, 9, 59), True), (self.at(28, 10), False), (self.at(28, 12, 59), False), (self.at(28, 13), True),
                          (self.at(28, 23), True), (self.at(29, 2), True), (self.at(29, 10, 5), False), (self.at(27, 23), True)):
            with self.subTest(now):
                self.assertEqual(self.rules(VH, now=now), ["svc-window"] if held else [])
                if held:
                    self.assertEqual(self.gates[0]["reason"], AG.AFTER_DEPLOY_HOLD)
        self.assertEqual(self.gates[0]["eta"], "2026-12-28T10:00:00-05:00")
        self.assertFalse(AG.check_window_open(self.at(25, 11)))  # holiday
        self.assertFalse(AG.check_window_open(self.at(27, 11)))  # Sunday
        self.assertEqual(AG.next_check_window(self.at(24, 23).timestamp()), "2026-12-28T10:00:00-05:00")

    def test_any_doubt_keeps_the_deploy_window(self):
        r = FIX["receipt"]
        tail = lambda x: {"task": lambda t: t.rstrip() + "\n" + x + "\n"}
        cases = {
            "no live check": {"rec": {**r, "verified": "tests"}}, "failed": {"rec": {**r, "result": "failed"}},
            "wait for the night": {"rec": {**r, "until": "2026-12-28T16:05:00-05:00"}},
            "wait for a holiday": {"rec": {**r, "until": "2026-12-25T10:05:00-05:00"}},
            "no time": {"rec": {**r, "until": ""}}, "no time zone": {"rec": {**r, "until": "2026-12-28T10:05:00"}},
            "receipt older than the release": {"rec": {**r, "tsMs": FIX["releasedAtMs"] - 1, "ts": "2026-12-27T19:00:00-0500"}, "receipt": "", "written": 1},
            "receipt from the future": {"rec": {**r, "tsMs": 9999999999999}, "written": 1},
            "old receipt": {"now": datetime.datetime(2027, 2, 10, 10, 10, tzinfo=NY)},
            "receipt names another rest": {"rec": {**r, "summary": "1.11.1 is live. Left: deploy 1.12.0"}},
            "receipt names a step too": {"rec": {**r, "summary": r["summary"] + ", then deploy 1.12.0"}},
            "receipt names an install": {"rec": {**r, "summary": "1.11.0 is live. Left: the read-only probe and the 1.11.1 install"}},
            "a time without a New York date": {"rec": {**r, "until": "0001-01-01T00:00:00Z"}},
            "a time after the last date": {"rec": {**r, "until": "9999-12-31T23:59:59-05:00"}},
            "an answer in the note": {"n": "📨 answered 09:40: yes, take 1.12.0 live too ⏪ before: Deploy is live."},
            "an approval in the note": {"n": "📨 answered: ✅ Approve 1.12.0"},
            "one more sentence in the note": {"n": FIX["cards"][0]["n"] + " Bump vertex-history to 1.12.0."},
            "text after the receipt copy": {"n": "🧾 Receipt blocked (12-27 21:12): " + r["summary"] + " PR #740 is merged."},
            "receipt says not deployed": {"rec": {**r, "summary": r["summary"] + " The fix 1.11.2 is not deployed: the installer refused"}},
            "no line in the task": {"task": lambda t: t.replace("- Do NOT deploy again.", "- ")},
            "a section after the note": tail("## Owner 12-28\n- One more thing."),
            "two resume notes": tail("## Resume note 2\n- Do NOT deploy again. Only the probe."),
            "a newer task file": {"written": r["tsMs"] + 3_600_000},
            "a new order in the card note": {"n": "Owner 12-28: redeploy vertex-history 1.12.0, then probe."},
            "a new answer": {"n": "📨 answered: yes, release 1.12.0 now."},
            "a new title": {"t": "Deploy vertex-history 1.12.0 and probe the halt status"},
        }
        for x in ("Then deploy 1.12.0.", "Roll the service back to 1.10.0.", "Revert to 1.10.0.", "Restore the backup of the live file.", "Uninstall 1.11.1.",
                  "Update vertex-history to 1.12.0.", "Put 1.12.0 live on RemoteVPS.", "Stop the service.", "Start the service.", "Apply PR #731 on RemoteVPS.",
                  "Run infra/remote-vps/history/update.sh.", "Release 1.12.0.", "Reload it.", "Do steps 1 to 5 again.", "docker run it.", "Stop-Service history",
                  "PR #740 must be deployed before the probe.", "If the probe fails, go back to 1.10.0.", "Then set HALT_CHECK=1 in the env.",
                  "Then scp the new config.", "Then patch the service.", "Launch 1.12.0.", "Upload the new build.", "Turn off the old route.", "Reset the service.",
                  "Overwrite the config.", "Cutover to 1.12.0.", "Copy the new config to RemoteVPS."):
            cases[x] = tail("- " + x)
        for name, kw in cases.items():
            with self.subTest(name):
                now = kw.pop("now", MON_1010)
                self.assertIn("svc-window", self.rules(VH, now=now, **kw))
                self.assertNotEqual(self.gates[0]["reason"], AG.AFTER_DEPLOY_HOLD)
                self.assertNotIn("svc-window", self.rules(VH, now=now.replace(hour=23), **kw))  # the night start is unchanged

    def test_notes_that_add_nothing(self):
        r = FIX["receipt"]
        said = r["summary"]
        loader = importlib.machinery.SourceFileLoader("mc_autoclear", str(ROOT / "kit" / "bin" / "mc-autoclear"))
        spec = importlib.util.spec_from_loader("mc_autoclear", loader)
        ac = importlib.util.module_from_spec(spec)
        loader.exec_module(ac)
        card = {"id": VH, "s": "running", "risk": "service-deploy", "stack": "vertex"}
        for name, rec, it in (("plain", r, card), ("evidence", {**r, "evidence": ["/tmp/probe.txt", "https://example.com/724"], "pane": "wB:p52Y"}, card),
                              ("job", r, {**card, "job": "wB:p52Y"}), ("cut", {**r, "evidence": ["x" * 80, "y" * 300]}, card)):
            note = next(a[1][2] for a in ac.r11(it, rec, r["tsMs"]) if a[0] == "set")
            with self.subTest(name + ": " + note[-160:]):
                self.assertTrue(note.startswith("🧾 Receipt blocked"))
                self.assertEqual(self.rules(VH, n=note, rec=rec), [])
                self.assertEqual(self.rules(VH, n=note, rec=rec, now=self.at(28, 23)), ["svc-window"])
                self.assertEqual(self.gates[0]["reason"], AG.AFTER_DEPLOY_HOLD)
                self.rules(VH, n=note + " Deploy 1.12.0 too.", rec=rec, now=self.at(28, 10, 10))
                self.assertNotEqual(self.gates[0]["reason"], AG.AFTER_DEPLOY_HOLD)
        queue = (f"🛡️ mc-spawn queue did not start this sweep hand-off (sweep cap): autogrind's owner/risk rule holds it: {AG.AFTER_DEPLOY_HOLD}. Start it "
                 f"by hand (mc-spawn) only when that hold is wrong, or record the gate (mc field {VH} risk <value>); needs check")
        self.assertEqual(self.rules(VH, n=queue), [])
        for n in ("", "🧾 Receipt blocked (12-27 21:12, pane wB:p52Y): " + said[:200] + " … [waits until 2026-12-28T10:05:00-05:00] [reconcile: wait over -> planned]",
                  "🧾 Receipt blocked: " + said, "Deploy is live. Only the read-only check is left.", "[waits until 2026-12-28T10:05:00-05:00]"):
            with self.subTest(n):
                self.assertEqual(self.rules(VH, n=n), [])

    def test_long_words_take_linear_time(self):
        t0 = time.process_time()
        for x in ("a" * 190_000, "xinstall-" * 20_000, "- " * 90_000, "start " * 30_000):
            self.rules(VH, lambda t: t + x)
            AG.note_adds_nothing(x, {"summary": x})
            AG.named_note_cut(x, HY)
        AG.note_adds_nothing("[waits until " * 14_000, {"summary": "x"})
        self.assertLess(time.process_time() - t0, 60)

    def test_a_damaged_field_does_not_stop_the_run(self):
        for kw in ({"receipt": "²"}, {"rec": {**FIX["receipt"], "summary": 5, "until": 7}}, {"rec": {**FIX["receipt"], "tsMs": "x", "ts": None}}):
            with self.subTest(kw):
                self.assertIn("svc-window", self.rules(VH, **kw))

    def test_no_release_no_start(self):
        self.rules(VH, autostart="")
        self.assertEqual(self.gates[0]["rule"], "svc-release")

    def test_the_queue_reads_the_receipt_and_keeps_the_check_window(self):
        self.rules(VH)  # writes the task file
        c = {**next(x for x in FIX["cards"] if x["id"] == VH), "task": self.file}
        text = c.pop("taskText")
        rdir = os.path.dirname(self.file)
        with open(os.path.join(rdir, VH + ".json"), "w", encoding="utf-8") as f:
            json.dump(FIX["receipt"], f)
        with unittest.mock.patch.dict(os.environ, {"MC_SPAWN_RECEIPTS": rdir}):
            why = lambda now: AG.queue_gate(c, text, "vertex", {}, conf=dict(AG.DEFAULTS), now_ms=now.timestamp() * 1000)
            self.assertEqual(why(self.at(28, 23)), AG.AFTER_DEPLOY_HOLD)
            self.assertIsNone(why(self.at(28, 10, 10)))


if __name__ == "__main__":
    unittest.main()
