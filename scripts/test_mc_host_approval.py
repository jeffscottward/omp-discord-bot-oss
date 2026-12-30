#!/usr/bin/env python3
"""Card gate-menu-rig-wording (owner 2026-12-27): an answered approval ends a rig access question, and the menu names the
step instead of a file change. The data is card gr-lead-to-deal as it was when the second menu went out."""
import copy
import importlib.machinery
import importlib.util
import json
import os
import re
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mc_gates  # noqa: E402
import mc_releasable as rel  # noqa: E402


def _load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, os.path.join(HERE, path))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(mod)
    return mod


AUDIT = _load("mc_audit_host_approval", "mc-audit")
CID, NOW = "gr-lead-to-deal", 1798379443289
YES = "https://discord.com/channels/1/2/1450000001715470336"
PICK = "A session outside the sandbox does the check"
RECEIPT = ("PR #204 is merged and live (deployed head bb6a2544, CI green). Left: the signed-in live check of the COVERAGE TEST lead. "
           "It needs an unsandboxed host run: Chief: mc-spawn --isolate off with tasks/gr-lead-to-deal-livecheck.md")
HOLD = {"rule": "isolate-off", "kind": "fix", "clears": "agent", "reason": "needs unsandboxed host run (Chief: mc-spawn --isolate off)",
        "matched": "…igned-in live check of the COVERAGE TEST lead. It «needs an unsandboxed» host run: Chief: mc-spawn --isolate off with …"}
CARD = {"id": CID, "t": "Example Org: turn a lead into a deal", "s": "partial", "stack": "example-org", "risk": "code", "src": YES,
        "n": f"🧾 Receipt blocked (wB:p404): {RECEIPT} [waits for host run outside sandbox]", "cts": NOW - 3600_000,
        "asked": ["1450000001715470336"]}
MENU = {"setId": "a", "createdAt": NOW - 9_500_000, "channelId": "2", "card": CID, "answered": True, "answeredAt": NOW - 9_000_000, "ownerAt": NOW - 9_000_000,
        "answerVia": "pick", "messageIds": {"0": "1450000001715470336"}, "answers": {"gr-l2d-mailbox": [PICK]},
        "questions": [{"id": "gr-l2d-mailbox", "gate": "security",
                       "question": "How should the last live check of 'lead to deal' get the sign-in email for user@example.com? You allowed me to "
                                   "read it, but this job runs in a sandbox where the folder of the Example Org mailbox tool "
                                   "(~/.config/gws-exampleorg) is read-only, so the tool cannot start.",
                       "options": [PICK, "Open that one folder for this job", "I paste the link myself", "✏️ Other (type or dictate a reply)"],
                       "descriptions": ["Chief starts one normal rig session with the Example Org mailbox tool.", "", "", ""]}]}
TASK = "# Task\n\nFlow: short\nHost: rig (rig files: the mailbox tool needs ~/.config/gws-exampleorg)\nRisk: code\n"


NO = {"card": CID, "messageIds": {"0": "9"}, "answered": True, "answeredAt": NOW, "ownerAt": NOW, "answerVia": "other",
      "questions": [{"id": "q", "question": "Which color?"}], "answers": {"q": ["Stop this card"]}}


class HostApproval(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(os.environ, {k: self.tmp.name for k in ("MC_BOT_STATE_DIR", "MC_DIR", "MC_SPAWN_STATE")})
        env.start()
        self.addCleanup(env.stop)
        self.task(TASK)
        self.asks(MENU)

    def task(self, text):
        os.makedirs(os.path.join(self.tmp.name, "tasks"), exist_ok=True)
        with open(os.path.join(self.tmp.name, "tasks", f"{CID}-task.md"), "w", encoding="utf-8") as f:
            f.write(text)

    def receipt(self, summary=RECEIPT, ms=NOW - 100_000, version=""):
        os.makedirs(os.path.join(self.tmp.name, "receipts"), exist_ok=True)
        with open(os.path.join(self.tmp.name, "receipts", f"{CID}.json"), "w", encoding="utf-8") as f:
            json.dump({"card": CID, "result": "blocked", "summary": summary, "tsMs": ms, **({"summaryVersion": version} if version else {})}, f)

    def yes_on_our_menu(self, card, gates=(HOLD,), at=NOW - 50_000):
        """The owner presses the first button of the menu that goes out for `card` now."""
        self.asks()
        (due,), _ = self.due(card, gates=gates)
        q = rel.releasable_ask_payload(*due)[1]["questions"][0]
        labels = [o["label"] if isinstance(o, dict) else o for o in q["options"]]
        self.asks(self.menu(messageIds={"0": "88"}, answers={q["id"]: [labels[0]]}, questions=[{**q, "options": labels}], answeredAt=at, ownerAt=at, createdAt=at - 1000))
        return q

    def asks(self, *closed, sets=()):
        with open(os.path.join(self.tmp.name, "asks.json"), "w", encoding="utf-8") as f:
            json.dump({"sets": list(sets), "closed": list(closed)}, f)

    def due(self, card=CARD, gates=(HOLD,), led=None):
        led = {} if led is None else led
        out = rel.releasable_menu_due([dict(card)], [], [], {CID: {"gates": [dict(g) for g in gates]}}, {}, led, NOW)
        return out, led

    def menu(self, **kw):
        m = copy.deepcopy(MENU)
        m.update(kw)
        return m

    def test_recorded_approval_posts_no_menu_and_goes_to_chief(self):
        out, led = self.due()
        self.assertEqual(out, [])
        self.assertEqual(led[CID]["approvedUrl"], YES)
        self.assertEqual(rel.classify_card(CARD, gates=[HOLD], now_s=NOW / 1000)["verdict"], "owner-approved")
        found = self.audit(led)
        self.assertEqual([(f["kind"], f["fix"]) for f in found], [("rig-approved", "flow")])
        self.assertIn(YES, found[0]["why"])
        self.assertIn("mc-spawn --isolate off", found[0]["why"])
        blocker = {"id": "b", "t": "B", "s": "done"}
        for card in ({**CARD, "s": "planned"}, {**CARD, "blockedBy": "b"}, {**CARD, "s": "planned", "blockedBy": "b"}, {**CARD, "s": "backlog", "autostart": "1"}):
            self.assertEqual([f["kind"] for f in self.audit(led, card, blocker)], ["rig-approved"])
        for card in ({**CARD, "blockedBy": "b"}, {**CARD, "q": YES}):
            self.assertNotIn("rig-approved", [f["kind"] for f in self.audit(led, card, {**blocker, "s": "planned"})])
        self.assertNotIn("rig-approved", [f["kind"] for f in self.audit(led, late=AUDIT.APPROVED_FRESH_S)])  # mc-autogrind stopped
        self.asks(MENU, NO)  # a no after the last mc-autogrind run
        self.assertNotIn("rig-approved", [f["kind"] for f in self.audit(led)])

    def audit(self, led, card=CARD, *more, late=0):
        ctx = {"now": NOW / 1000 + 60 + late, "jobs": [], "item_jobs": {}, "item_units": {}, "services": [], "holds": {}, "spawnq": {},
               "boot_id": "x", "boot_age": 9e9, "skipheal": led, "receipts": {}}
        return [f for f in AUDIT.audit([dict(card), *more], ctx) if f["id"] == CID]

    def spawned(self, *rows):
        with open(os.path.join(self.tmp.name, "spawned.jsonl"), "w", encoding="utf-8") as f:
            f.writelines(json.dumps({"card": CID, "tsMs": NOW - 1_000_000, **r}) + "\n" for r in rows)

    def test_one_approval_is_one_start_outside_the_sandbox(self):
        self.spawned({"isolate": "autogrind"}, {"mode": "boat"}, {"mode": "mac"}, {"card": "x"}, {"tsMs": 5})
        self.assertEqual(self.due()[0], [])  # a sandboxed start did not use the approval
        before = rel.releasable_ask_payload(CARD, HOLD["rule"], HOLD["reason"], HOLD["matched"])[1]["questions"][0]["id"]
        self.spawned({"isolate": "autogrind"}, {})
        due, _ = self.due()
        self.assertEqual(len(due), 1)
        self.asks(self.menu(ownerAt=NOW - 5))  # a later word on the used menu does not renew it
        self.assertEqual(len(self.due()[0]), 1)
        after = rel.releasable_ask_payload(*due[0])[1]["questions"][0]["id"]
        self.assertNotEqual(before, after)  # else the bot gives the used answer back (src/ask/reask.ts)

    def test_a_newer_receipt_is_another_question_and_ends_the_old_latch(self):
        qid = lambda c=CARD: rel.releasable_ask_payload(c, HOLD["rule"], HOLD["reason"], HOLD["matched"])[1]["questions"][0]["id"]
        self.asks()
        self.receipt()
        old = qid()
        self.assertEqual(old, qid({**CARD, "n": "📨 answered 10:11: Keep it parked"}))  # his answer does not make a new question
        self.assertLessEqual(len(old), 40)
        latch = {CID: {"alreadyAnsweredMs": NOW, "answeredRule": HOLD["rule"], "rule": HOLD["rule"], "qid": old}}
        self.assertEqual(self.due(led=copy.deepcopy(latch))[0], [])
        self.receipt("Left: the billing page. It needs an unsandboxed host run.", NOW - 10)
        self.assertNotEqual(old, qid())
        self.assertEqual(len(self.due(led=copy.deepcopy(latch))[0]), 1)

    def test_the_receipt_keeps_the_step_when_his_answer_replaced_the_note(self):
        self.receipt()
        self.assertEqual(rel.host_step({**CARD, "n": "📨 answered 10:11: Release: start it"})[0], rel.host_step(CARD)[0])

    def test_only_the_name_chief_hides_a_step(self):
        for who, shown in (("the editor in chief", True), ("Chief", False), ("FIRSTMATE", False)):
            self.receipt(f"Left: copy the digest list for {who}. It needs an unsandboxed host run.")
            self.assertEqual(bool(rel.host_step(CARD)[0]), shown, who)

    def test_mac_access_is_not_called_rig_access(self):
        text, _ = rel.releasable_ask_payload({"id": "c", "t": "T"}, "isolate-off", "needs ssh to the Mac (no job sandbox reaches it; Chief: mc-spawn --isolate off)")
        self.assertIn(rel.HOST_NEED_MAC, text)

    def test_a_yes_on_our_menu_without_a_step_and_for_the_mac(self):
        self.task("Host: rig\n")
        mac = {**HOLD, "reason": "needs ssh to the Mac (no job sandbox reaches it; Chief: mc-spawn --isolate off)", "matched": ""}
        ro = {"rule": "host-ro-path", "reason": "edits a read-only host path in the job sandbox (~/.omp/agent/lessons, AGENTS.md, ...; Chief starts it)"}
        for gates in ((HOLD,), (mac,), (ro, mac)):
            with self.subTest([g["rule"] for g in gates]):
                card = {**CARD, "n": "🧾 Receipt blocked (w): It needs an unsandboxed host run. See ~/.config/gws-x/token", "src": ""}
                q = self.yes_on_our_menu(card, gates)["question"]
                self.assertEqual("Mac" in q, mac in gates)
                self.assertNotIn("lessons", q)  # an example in the fixed reason, no need of this card
                self.assertEqual(self.due({**card, "n": "📨 answered 10:11: Release: start it"}, gates=gates)[0], [])

    def test_a_yes_covers_the_signed_in_chrome_only_when_the_menu_named_it(self):
        """Card autogrind-desktop-job-sandbox."""
        hold = {**HOLD, "reason": "needs the signed-in Chrome or the desktop (no job sandbox reaches it; Chief: mc-spawn --isolate off)",
                "matched": "declared need: signed-in Chrome"}
        self.task("Host: rig\n")
        card = {**CARD, "s": "planned", "n": "Read the plan page", "src": "", "rigNeed": "GPU, desktop"}
        q = self.yes_on_our_menu(card, (hold,))["question"]
        self.assertIn(f"What it uses on the rig: {mc_gates.DESKTOP_NEED}.", q)
        self.assertNotIn("The step:", q)
        self.assertNotIn("sandbox", q)
        self.assertEqual(self.due(card, gates=(hold,))[0], [])  # this yes counts
        plain = {**card, "rigNeed": "GPU"}
        self.yes_on_our_menu(plain)
        self.assertEqual(self.due(plain)[0], [])
        self.assertEqual(len(self.due(card, gates=(hold,))[0]), 1)  # that menu did not name Chrome
        self.receipt("Left: the billing page. It needs an unsandboxed host run.")
        self.yes_on_our_menu(plain)
        self.assertEqual(len(self.due(card, gates=(hold,))[0]), 1)  # nor for the same receipt
        os.remove(os.path.join(self.tmp.name, "receipts", f"{CID}.json"))
        for title, host in (("Fix the OMP browser relay docs", "Host: rig\n"), (CARD["t"], "Host: rig (GPU, no signed-in Chrome)\n")):
            with self.subTest(title=title, host=host):  # words in the title or a denial are no access that he allowed
                self.task(host)
                self.yes_on_our_menu({**plain, "t": title})
                self.assertEqual(len(self.due({**card, "t": title}, gates=(hold,))[0]), 1)
        for host, need in (("Host: rig (rig desktop: the owner's signed-in Chrome)\n", ""), ("Host: rig (signed-in Google account)\n", "desktop session"),
                           ("Host: rig (GPU, no signed-in Chrome)\n", "hyprctl and drive-screen")):
            with self.subTest(host=host):  # one yes is enough: no endless menus
                self.task(host)
                self.receipt("Left: compare the invoice in his browser. It needs an unsandboxed host run.")
                self.assertIn(mc_gates.DESKTOP_NEED, self.yes_on_our_menu({**card, "rigNeed": need}, (hold,))["question"])
                self.assertEqual(self.due({**card, "rigNeed": need}, gates=(hold,))[0], [])
        self.assertEqual(rel._display_reason(hold["reason"]), mc_gates.DESKTOP_NEED)
        own = {**HOLD, "reason": "needs your yes: it touches keys or a sign-in"}
        self.task("Host: rig\n")
        self.assertIn(mc_gates.DESKTOP_NEED, self.yes_on_our_menu(card, (own,))["question"])
        self.assertNotIn(mc_gates.DESKTOP_NEED, self.yes_on_our_menu(plain, (own,))["question"])
        self.assertIsNone(rel._DEV_REASON.match(hold["reason"]))  # code never decides this access for him

    def test_a_yes_that_does_not_count_gets_a_new_menu_not_the_old_answer(self):
        self.receipt()
        qid = lambda due: rel.releasable_ask_payload(*due[0])[1]["questions"][0]["id"]
        old = self.yes_on_our_menu(CARD)["id"]
        with open(os.path.join(self.tmp.name, "asks.json"), encoding="utf-8") as f:
            m = json.load(f)["closed"][0]
        self.asks({**m, "ownerAt": m["ownerAt"] + 5})  # he wrote to the menu after his yes
        self.assertNotEqual(old, qid(self.due()[0]))
        self.asks({**m, "answers": {old: ["Keep it parked"]}})
        self.assertEqual(old, qid(self.due()[0]))
        # A yes never ends these holds. The same question id each time: the bot gives the old answer back, no menu series.
        for gates in ((HOLD, {"rule": "task-lint", "reason": "x"}), ({**HOLD, "reason": "needs your yes: it touches keys"},)):
            self.asks()
            first = qid(self.due(gates=gates)[0])
            self.yes_on_our_menu(CARD, gates)
            self.assertEqual(first, qid(self.due(gates=gates)[0]))
        blue = {"card": CID, "messageIds": {"0": "9"}, "answerVia": "pick", "answeredAt": NOW, "ownerAt": NOW, "answers": {"c": ["Blue"]},
                "questions": [{"id": "c", "question": "The page looks odd on the rig. Which color?", "options": ["Blue", "Red"]}]}
        self.asks(m, blue)
        self.assertEqual(self.due()[0], [])

    def test_the_mac_hold_that_is_left_after_his_yes(self):
        card = {**CARD, "s": "planned", "src": "", "t": "Install the hook, then ssh to the Mac", "n": "It needs an unsandboxed host run."}
        mac = {**HOLD, "reason": "needs ssh to the Mac (no job sandbox reaches it; Chief: mc-spawn --isolate off)", "matched": ""}
        self.yes_on_our_menu(card)
        self.assertEqual(self.due({**card, "n": "📨 answered 10:11: Release: start it"}, gates=(mac,))[0], [])
        self.assertEqual(len(self.due({**card, "n": "requires root access to /etc/fstab"})[0]), 1)  # no receipt: only what the menu names

    def test_each_named_need_can_be_approved(self):
        """What the menu names must be found in the menu again, else each yes makes a new menu."""
        self.task("Host: rig\n")
        for path in ("/opt", "/etc", "/run", "/opt/x", "~/.config/x", "$REPO/../shared/tool", "$XDG_CONFIG_HOME/y", "/usr/lib/a.b", "~/.x/y/",
                     "${OUT}/<id>.json", "$REPO/", "$REPO/{a,b}", "/usr/../a"):
            for end in (".", ",", " on this machine.", ")"):
                with self.subTest(path + end):
                    card = {**CARD, "s": "planned", "src": "", "n": f"It needs an unsandboxed host run: the job reads {path}{end}"}
                    self.yes_on_our_menu(card)
                    self.assertEqual(self.due(card)[0], [])

    def test_a_parent_folder_covers_only_what_stays_in_it(self):
        named = lambda text, p: mc_gates._names_path(text, mc_gates.rig_paths(text), p)
        self.assertTrue(named("It reads $REPO/x.", "$REPO/x/y"))
        self.assertFalse(named("It reads $REPO/x.", "$REPO/x/../../secret"))
        self.assertFalse(named("It reads /optional and x/opt.", "/opt"))

    def test_a_yes_without_a_receipt_reaches_chief_and_an_owner_step_asks_for_itself(self):
        ro = {"rule": "host-ro-path", "reason": "edits a read-only host path in the job sandbox (~/.omp/agent/lessons, AGENTS.md, ...; Chief starts it)"}
        card = {**CARD, "s": "planned", "src": "", "n": ""}
        self.yes_on_our_menu(card, (ro,))
        card.update(s="partial", n="📨 answered 10:11: Release: start it")
        out, led = self.due(card, gates=(ro,))
        self.assertEqual((out, [f["kind"] for f in self.audit(led, card)]), ([], ["rig-approved"]))
        (due,), _ = self.due(gates=({**HOLD, "reason": "needs your yes: it touches keys"}, ro))
        self.assertIn("Why I ask: it touches keys\nCard:", rel.releasable_ask_payload(*due)[1]["questions"][0]["question"])

    def test_a_cut_snippet_names_no_path(self):
        self.task("Host: rig\n")
        text = "Left: the live check of the lead. It needs an unsandboxed host run for the mail tool, which reads ~/.config/gws-exampleorg."
        gate = {**HOLD, "matched": "…check of the lead. It «needs an unsandboxed» host run for the mail tool, which reads ~/.config…"}
        card = {**CARD, "n": f"🧾 Receipt blocked (w): {text}"}
        self.assertEqual(self.due(card, gates=(gate,))[0], [])
        self.asks()
        self.assertEqual(rel.host_words(card, gate["reason"], gate["matched"]), ("the live check of the lead (for the mail tool, which reads ~/.config/gws-exampleorg)", "~/.config/gws-exampleorg"))

    QUEUED = "📥 Queued by mc-spawn: stack example-org is at its cap of 4 live jobs; position 6. mc-tick starts it when a slot frees (queue /home/user/.local/state/mc-spawn/queued.jsonl)."

    def test_the_queue_note_names_no_need_of_the_step(self):
        self.receipt()
        self.assertEqual(self.due({**CARD, "s": "planned", "n": self.QUEUED})[0], [])
        late = ("📥 Queued by mc-spawn: OMP did not start within 120 s; mc-tick starts it when stack example-org has a free slot "
                "(queue /home/user/.local/state/mc-spawn/queued.jsonl).")
        self.assertEqual(self.due({**CARD, "s": "planned", "n": late})[0], [])

    def test_our_menu_names_every_need(self):
        card = {**CARD, "src": "", "n": CARD["n"] + " It reads ~/.config/gws-other/token. It must run as root. Do it over ssh omarchy-mac."}
        gates = (HOLD, {"rule": "host-ro-path", "reason": "edits ~/.config/waybar/config, which the job sandbox cannot write (Chief starts it)"})
        q = self.yes_on_our_menu(card, gates)["question"]
        for word in ("~/.config/gws-other/token", "~/.config/waybar/config", "root access", "the Mac"):
            self.assertIn(word, q)
        self.assertEqual(self.due(card, gates=gates)[0], [])
        self.assertNotIn("root", rel.host_words({**CARD, "n": "The fix needs the root cause first."})[1])

    def test_broken_ledger_entries_do_not_stop_a_run(self):
        self.assertEqual(self.due(led={CID: "x"})[0], [])
        for bad in ({"approvedMs": "x"}, {"holds": ["x"]}, {"holds": {"a": 1}}, {"holds": None}):
            self.assertNotIn("rig-approved", [f["kind"] for f in self.audit({CID: {"approvedUrl": YES, "approvedMs": NOW, "holds": [HOLD], **bad}})])

    def test_an_old_menu_latch_does_not_hide_the_approval(self):
        _, led = self.due(led={CID: {"askedMs": NOW - 1, "rule": "isolate-off"}})
        self.assertEqual(led[CID].get("approvedUrl"), YES)

    def test_no_approval_posts_a_menu_that_names_the_step(self):
        self.asks()
        ro = {"rule": "host-ro-path", "reason": "edits a read-only host path in the job sandbox (~/.omp/agent/lessons, AGENTS.md, ...; Chief starts it)",
              "matched": "«Read ~/.config/gws-exampleorg»"}
        for gate in (HOLD, ro):
            with self.subTest(gate["rule"]):
                out, led = self.due(gates=(gate,))
                self.assertEqual([x[1] for x in out], [gate["rule"]])
                text, ask = rel.releasable_ask_payload(*out[0])
                q = ask["questions"][0]
                said = q["question"] + " ".join(o["description"] for o in q["options"] if isinstance(o, dict))
                self.assertNotRegex(said, r"(?i)\b(?:change|edit|write)\w*|sandbox|isolate|mc-spawn")
                self.assertIn("The step: the signed-in live check of the COVERAGE TEST lead (with tasks/gr-lead-to-deal-livecheck.md; before that: PR #204 is merged and live", q["question"])
                self.assertIn("What it uses on the rig: the mailbox tool needs ~/.config/gws-exampleorg"
                              + ".", q["question"])
                self.assertNotIn("change", rel._display_reason(gate["reason"]))

    def test_what_is_no_approval(self):
        bad = "Use the safe part instead of a session outside the sandbox"
        two = copy.deepcopy(MENU["questions"][0])
        later = lambda **kw: {"card": CID, "messageIds": {"0": "9"}, "answered": True, "answeredAt": NOW - 5, "ownerAt": NOW - 5, "answerVia": "other", **kw}
        for name, sets in {
            "other card": [self.menu(card="x")],
            "the bot answered": [self.menu(answerVia="auto")],
            "typed text": [self.menu(answerVia="other", answers={"gr-l2d-mailbox": [f"Other: {PICK}"]})],
            "cancelled": [self.menu(cancelled=True)],
            "asked back": [self.menu(clarify={"gr-l2d-mailbox": True})],
            "another option": [self.menu(answers={"gr-l2d-mailbox": ["I paste the link myself"]})],
            "a label that the menu did not offer": [self.menu(answers={"gr-l2d-mailbox": ["Any session outside the sandbox"]})],
            "a condition": [self.menu(questions=[{**two, "options": ["Ask me before a session outside the sandbox"]}],
                                      answers={"gr-l2d-mailbox": ["Ask me before a session outside the sandbox"]})],
            "a part of the work": [self.menu(questions=[{**two, "options": ["Only a dry run outside the sandbox"]}],
                                             answers={"gr-l2d-mailbox": ["Only a dry run outside the sandbox"]})],
            "a label that turns it down": [self.menu(questions=[{**two, "options": [bad]}], answers={"gr-l2d-mailbox": [bad]})],
            "not now on the same menu after the pick": [self.menu(ownerAt=NOW - 5)],
            "later: only the safe part": [MENU, later(answerVia="pick", answers={"q": ["Do only the safe part"]}, questions=[
                {"id": "q", "question": rel.HOST_NEED, "options": ["Let it run on the rig", "Do only the safe part"]}])],
            "an option that is no text": [self.menu(questions=[{**two, "options": [1]}], answers={"gr-l2d-mailbox": [1]})],
            "a broken menu": [self.menu(questions=[{**two, "options": 5}])],
            "two questions": [self.menu(questions=[MENU["questions"][0], two])],
            "a menu that the card does not link": [self.menu(messageIds={"0": "77"})],
            "later no": [MENU, later(questions=[{"id": "q", "question": "Which color?"}], answers={"q": ["Stop this card"]})],
            "later question back on a rig menu": [MENU, later(questions=[{"id": "q", "question": "It has to change something on the rig itself"}],
                                                             answers={"q": ["Other: Why would it change files on the rig?"]})],
        }.items():
            with self.subTest(name):
                self.asks(*sets)
                self.assertEqual(len(self.due()[0]), 1)
        self.asks(MENU, later(answerVia="pick", answers={"q": ["Let it run on the rig"]}, questions=[
            {"id": "q", "question": "It needs access on the rig", "options": ["Let it run on the rig", "x"]}]), {"card": CID, "ownerAt": "x", "questions": 5}, "x")
        self.assertEqual(self.due()[0], [])  # a later yes, and records that cannot be read
        self.asks(MENU, later(questions=[{"id": "q", "question": "Which color?"}], answers={"q": ["Blue"]}))
        self.assertEqual(self.due()[0], [])  # an answer about something else is no refusal
        os.unlink(os.path.join(self.tmp.name, "asks.json"))
        self.assertEqual(len(self.due()[0]), 1)

    def test_the_owner_answer_stops_old_processes_is_no_refusal(self):
        """Card gate-answer-stops-misread: "stops the 5 old processes" tells the job's step; every other "stop" stays a no."""
        stops = "A session outside the sandbox stops the 5 old processes"
        low, gates = stops.lower(), rel.mc_gates
        for ans, no in [(a, False) for a in (
            stops, stops.replace("stops", "ends"), stops.replace("stops", "kills"), f"Yes, {low}.", "One normal rig session stops the leftover Hyprland processes on the rig")] + [(a, True) for a in (
            "Stop", "Stop the 5 old processes", "The job stops", "The job stops here", "A session stops the job", "The job stops the old processes", "The script kills the server",
            "The job stops, keep the old processes", f"No, {low}", f"Other: ask me before {low}", f"{stops} after Christmas", f"{stops}. Not now", f"{stops}?", f"{stops}...", f"{stops}…", f"Not yet: {low}",
            f'"{stops}" after Christmas', f"{stops} ❌", f"{stops}, but first ask me", "The owner stops the 5 old processes", "Leave them running",
            *(f"A session outside the sandbox {x}" for x in ("stops", "stops the job", "stops the work on the 5 old processes", "stops only the old processes", "stops Only Test processes",
              "stops to ask about the service", "stops on Monday the 5 old processes", "stops restarting the service", "stops as soon as he restarts the server", "kills the wrong processes",
              "stops at the window", "stops the server", "kills the hyprland service", "kills all services on the rig", "stops the server's deploy", "stops the old January processes")),
            "THE AGENT stops RESTARTING THE SERVICE", "A Session Outside The Sandbox Stops Restarting The Service", "The job auto-stops", "Yes, but only if it auto-stops on human reply")]:
            for mark in (f"📨 answered 10:11: {ans}", f"📨 answered 10:11: {ans} ⏪ before: Stop 5 old test windows?", f"📨 already answered ({ans}): https://discord.com/channels/1/2/9"):
                with self.subTest(mark):
                    card = {"id": "x", "t": "T", "n": mark}
                    gates.keep_gates(card)
                    self.assertEqual((gates.answer_is_no(mark), "owner-no" in card.get("gateSeen", [])), (no, no))
        # A note can hold only a part of his answer: it keeps every stop word.
        for said in ("Owner answered 1: Stop this card. Queued.", f"Owner answered 1: {stops}. Queued.", f'Owner picked "{stops}". Then he said no.', f'Owner picked "{stops}"; only after the release.',
                     f'Owner picked "{stops}" after Christmas.', f"Owner answered: {stops}? Why?", f"Owner declined (button: {stops}).", f'Owner pressed the wrong button ("{stops}").',
                     "Owner told the job to stop.", f"Owner said no: {low} or restarts the host.", "Owner said no: not_now or later_on.", "Owner answered: keep_parked or drop_it."):
            with self.subTest(said):
                self.assertTrue(gates.owner_said_no(said))

    def test_a_pick_that_stops_old_processes_is_a_yes(self):
        """Card gate-answer-stops-misread: the menu of card odv-e2e-orphan-hyprland got a second menu after the owner's yes."""
        q = copy.deepcopy(MENU["questions"][0])
        for label, menus in (("A session outside the sandbox stops the 5 old processes", 0), ("A session outside the sandbox kills the old test processes", 0),
                             ("A session outside the sandbox stops the job", 1), ("A session outside the sandbox stops the old plan", 1),
                             ("Ask me before a session outside the sandbox stops the 5 old processes", 1),
                             ("A session outside the sandbox stops restarting the service", 1), ("A Session Outside The Sandbox Stops Restarting The Service", 1),
                             ("A session outside the sandbox stops the 5 old processes?", 1),
                             ("A session outside the sandbox stops the 5 old processes after Christmas", 1)):
            for note in ("", f"📨 answered 10:11: {label} ⏪ before: "):
                with self.subTest(label, note=note):
                    self.asks(self.menu(questions=[{**q, "options": [label, "Leave them running"]}], answers={q["id"]: [label]}))
                    self.assertEqual(len(self.due({**CARD, "n": note + CARD["n"]})[0]), menus)
        for text in ("Only if it auto-stops on a reply", "THE AGENT STOPS RESTARTING THE SERVICE", "The job stops the old processes?", "Yes\n\nAfter Christmas", f'"{label}"'):
            with self.subTest(later=text):  # a later no on another menu still ends the approval
                self.asks(MENU, {**NO, "answers": {"q": [text]}})
                self.assertEqual(len(self.due()[0]), 1)
        # The same pick on a later menu ends nothing; beside a real no in the same list it still does.
        stops = "A session outside the sandbox stops the 5 old processes"
        for picks, menus in (([stops], 0), ([stops, "Not now"], 1), ([stops, "Stop"], 1), ([f"{stops}\n\nAfter Christmas"], 1)):
            with self.subTest(picks=picks):
                self.asks(MENU, {**NO, "answers": {"q": picks}})
                self.assertEqual(len(self.due()[0]), menus)

    def test_another_path_or_kind_of_access_is_a_new_question(self):
        for extra in ("It also reads ~/.config/gws-other/token.", "It reads ${HOME}/.ssh/id_ed25519.", "It reads /etc/ssl/private/key.", "It needs /dev/uinput.", "It reads $XDG_CONFIG_HOME/gws-other.",
                      "It reads ~/Github/../.ssh/id.", "It must run as root.",
                      "It needs ssh to the Mac over ssh omarchy-mac."):
            with self.subTest(extra):
                self.assertEqual(len(self.due({**CARD, "n": CARD["n"] + " " + extra})[0]), 1)
        self.task(TASK.replace("gws-exampleorg", "gws-other"))
        self.assertEqual(len(self.due()[0]), 1)
        self.task("Host: rig\n")  # nothing names what the step uses: no proof that it is the same step
        self.assertEqual(len(self.due()[0]), 1)
        self.task(TASK)
        for ok in ("See ~/.config/gws-exampleorg/client.json.", "Code: ~/Github/example-org/os. Report: ~/Documents/reports/x.html."):
            with self.subTest(ok):
                self.assertEqual(self.due({**CARD, "n": CARD["n"] + " " + ok})[0], [])

    def test_other_holds_keep_their_own_way(self):
        for rule in ("svc-release", "text-time"):
            out, _ = self.due(gates=(HOLD, {"rule": rule, "reason": "x"}))
            self.assertEqual(len(out), 1 if rule == "text-time" else len(out))
            self.assertNotEqual(rel.classify_card(CARD, gates=[HOLD, {"rule": rule, "reason": "x"}], now_s=NOW / 1000)["verdict"], "owner-approved")
        self.assertEqual(rel.classify_card(CARD, gates=[HOLD, {"rule": "secrets"}], now_s=NOW / 1000)["verdict"], "required-gate")
        own = {**HOLD, "reason": "needs your yes: it touches keys or a sign-in"}
        self.assertEqual(len(self.due(gates=(own,))[0]), 1)

    def test_a_yes_on_our_menu_ends_the_question(self):
        self.receipt()
        q = self.yes_on_our_menu(CARD)
        for state, note in (("planned", CARD["n"]), ("planned", "📨 answered 10:11: Release: start it"), ("planned", self.QUEUED),
                            ("partial", "📨 answered 10:11: Release: start it")):
            card = {**CARD, "s": state, "n": note, "queued": NOW - 3000_000}
            out, led = self.due(card)
            self.assertEqual(out, [])
            self.assertEqual([f["kind"] for f in self.audit(led, card)], ["rig-approved"])
        self.assertEqual(self.due({**CARD, "n": "📨 answered 10:11: Later"}, gates=({**HOLD, "reason": "needs your yes: x"},))[0], [])
        self.receipt(ms=NOW - 10)  # started in the sandbox again: the same step in a newer receipt
        self.assertEqual(self.due()[0], [])
        for other in (RECEIPT.replace("COVERAGE TEST lead", "billing page"), RECEIPT + " It reads ~/.config/gws-other/token.", "It needs an unsandboxed host run."):
            self.receipt(other, NOW - 10)
            self.assertEqual(len(self.due({**CARD, "n": "[waits for host run outside sandbox]"})[0]), 1)
        self.receipt("Left: delete the old image. It needs an unsandboxed host run.", NOW - 60_000)
        self.yes = self.menu(messageIds={"0": "88"}, answers={q["id"]: ["Release: start it"]}, questions=[{**q, "options": ["Release: start it", "x"]}],
                             createdAt=NOW - 90_000, answeredAt=NOW - 50_000, ownerAt=NOW - 50_000)
        self.asks(self.yes)  # pressed after the newer receipt, on the menu of the old one
        self.assertEqual(len(self.due()[0]), 1)
        self.receipt()
        self.asks(self.menu(messageIds={"0": "88"}, answers={q["id"]: ["Keep it parked"]}, questions=[{**q, "options": ["Release: start it", "Keep it parked"]}]))
        self.assertEqual(len(self.due()[0]), 1)

    def test_step_text(self):
        step = lambda n, hit="", task="": rel.host_step({"id": "c", "t": "T", "n": n}, hit, task)
        self.assertEqual(step("🧾 Receipt blocked: Publishing the price list needs an unsandboxed host run."), ("Publishing the price list", ""))
        self.assertEqual(step("🧾 Receipt blocked: PR #204 is merged. It needs an unsandboxed host run."), ("", ""))
        self.assertEqual(step("🧾 Receipt blocked: needs an unsandboxed host run (mc-spawn --isolate off)."), ("", ""))
        self.assertEqual(step("", "«Append the notes to ~/.omp/agent/lessons/x.md»", "Steps\n1. Append the notes to ~/.omp/agent/lessons/x.md\n"),
                         ("Append the notes to ~/.omp/agent/lessons/x.md", ""))
        self.assertEqual(step("", "", "Host: rig (autogrind sandbox)\n"), ("", ""))

    def test_an_answer_that_names_the_sandbox_opens_no_second_menu(self):
        """Card autogrind-outside-the-sandbox-wording: his answer replaced the note. Its own words are no host-run hold."""
        self.asks()
        for said in ("Ask me before a session outside the sandbox", "Another plan: do not run outside the sandbox", PICK):
            with self.subTest(said):
                card = {**CARD, "n": f"📨 answered 10:11: {said}"}
                self.assertEqual(rel.classify_card(card, gates=[HOLD], now_s=NOW / 1000)["verdict"], "not-candidate")
                self.assertEqual(self.due(card)[0], [])

    def test_a_yes_for_a_receipt_with_the_bare_words_covers_only_that_receipt(self):
        """Card autogrind-outside-the-sandbox-wording: the bare words name no step, so his yes never goes over to a newer receipt."""
        card = {**CARD, "n": "[waits for host run outside sandbox]"}
        self.task("# Task\n\nHost: rig\n")
        for text, new in (("The mail folder is outside the sandbox. Left: install the follower service on omarchy-rig outside the job sandbox.", ("install the follower service", "delete the old database")),
                          ("Left: a session on omarchy-rig outside the sandbox runs: node check.mjs, posts pictures", ("node check.mjs, posts pictures", "drop the old database now")),
                          ("Run the follower script outside the sandbox with --check", ("--check", "--wipe-all"))):
            with self.subTest(text):
                self.receipt(text)
                self.yes_on_our_menu(card)
                self.assertEqual(self.due(card)[0], [])
                self.receipt(text.replace(*new), NOW - 10)
                self.assertEqual(len(self.due(card)[0]), 1)

    def test_two_steps_with_the_same_first_words_need_two_approvals(self):
        """Card host-yes-covers-cut-step: the menu text cut the step, so his yes on one step also covered another one."""
        self.task("# Task\n\nHost: rig\n")
        card = {**CARD, "src": "", "n": "[waits for host run outside sandbox]"}
        long = "Restart the follower service on omarchy-rig " + "and check the next log line of each unit " * 18
        for one, two in (
            ("Restart the follower service with mc-spawn --isolate off and keep the data.", ("keep the data", "delete the old database")),
            ("Restart the follower service outside the job sandbox and keep the data.", ("keep the data", "delete the old database")),
            ("Restart the follower service outside the job sandbox; then read the log.", ("read the log", "delete the old database")),
            ("Restart the follower service outside the job sandbox. Then read the log.", ("read the log", "delete the old database")),
            ("Left: read the log; restart the follower service outside the job sandbox.", ("read the log", "delete the old database")),
            ("Read the log; restart the follower service outside the job sandbox.", ("Read the log", "Delete the old database")),
            ("Read the log. Then restart the follower service outside the job sandbox.", ("Read the log", "Delete the old database")),
            ("The script a.sh reads the log. Left: run it outside the job sandbox now.", ("a.sh reads the log", "b.sh deletes the database")),
            ("The script a.sh reads the log. Left: run it now. It needs an unsandboxed host run.", ("a.sh reads the log", "b.sh deletes the database")),
            ("The script a.sh reads the log. Left: restart the follower service outside the job sandbox; then run it.", ("a.sh reads the log", "b.sh deletes the database")),
            ("The script a.sh reads the log. Left: the live check. It needs an unsandboxed host run of that script.", ("a.sh reads the log", "b.sh deletes the database")),
            ("The migration adds a table. Left: apply the new migration outside the job sandbox.", ("adds a table", "drops the users table")),
            *((f"{x} adds a table. Left: {y} outside the job sandbox.", ("adds a table", "drops the users table")) for x, y in (
                ("The migration", "apply the database migration"), ("The script", "run the cleanup script"), ("The file cleanup.sh", "please start cleanup.sh"),
                ("The script `a.sh`", "run the `a.sh` script"), ("PR #12", "deploy the PR on omarchy-rig"), ("Migration 42", "apply migration 42"), ("The scripts", "run both"), ("The tests", "run the tests now"),
                ("I wrote cleanup.sh, it", "start cleanup now"))),
            ("To do: read the log. Left: the live check. It needs an unsandboxed host run.", ("read the log", "delete the old database")),
            ("Left: the live check. It needs an unsandboxed host run that reads the log.", ("reads the log", "deletes the old database")),
            ("Left: the live check. It reads the log and needs an unsandboxed host run.", ("reads the log", "deletes the old database")),
            ("Left: the live check. It needs an unsandboxed host run: the sandbox hides the log.", ("hides the log", "keeps the old database")),
            ("Left: the live check. It needs an unsandboxed host run: mc-spawn --isolate off with tasks/a.md", ("a.md", "b.md")),
            (long + "to read it, which needs an unsandboxed host run.", ("to read it", "to delete it")),
            ("Run the clean-up outside the job sandbox: ./wipe.sh", ("./wipe.sh", "/wipe.sh")),
            ("Run the clean-up outside the job sandbox, then delete data .bak now.", ("data .bak", "data.bak")),
            (long + ". It needs an unsandboxed host run.", ("Restart", "Left: restart")),
        ):
            with self.subTest(one[:90]):
                self.receipt(one)
                self.yes_on_our_menu(card)
                self.assertEqual(self.due(card)[0], [])  # the block that the menu was about
                self.receipt(one, NOW - 10)  # the same step again
                self.assertEqual(len(self.due(card)[0]), 0 if rel.host_step(card)[0] else 1)
                self.receipt(one.replace(*two), NOW - 10)
                self.assertNotEqual(one, one.replace(*two))
                self.assertEqual(len(self.due(card)[0]), 1)

    def test_a_step_that_differs_only_behind_the_cut_of_the_receipt(self):
        """`mc receipt` stores 600 characters and, when it cut, a version of the whole summary."""
        self.task("# Task\n\nHost: rig\n")
        card = {**CARD, "src": "", "n": "[waits for host run outside sandbox]"}
        text = ("Restart the follower service outside the job sandbox. " + "Then check the next log line of each unit. " * 20)[:600]
        for v, menus in (("aaaaaaaa", 0), ("bbbbbbbb", 1)):
            self.receipt(text, version="aaaaaaaa")
            self.assertIn("version", self.yes_on_our_menu(card)["question"])
            self.receipt(text, NOW - 10, version=v)
            self.assertEqual(len(self.due(card)[0]), menus)

    def test_a_typed_yes_with_more_words_gets_a_new_menu(self):
        self.receipt()
        for rule, gate in (("isolate-off", HOLD), ("svc-release", {"rule": "svc-release", "reason": "service deploy waits for the owner's release (autostart)", "matched": ""})):
            with self.subTest(rule), mock.patch.object(mc_gates, "service_start_ok", return_value=True):
                qid = lambda: rel.releasable_ask_payload(*self.due(gates=(gate,))[0][0])[1]["questions"][0]["id"]
                self.asks()
                q = rel.releasable_ask_payload(*self.due(gates=(gate,))[0][0])[1]["questions"][0]
                self.asks(self.menu(messageIds={"0": "88"}, answerVia="other", questions=[{**q, "options": ["Release: start it", "x"]}],
                                    answers={q["id"]: ["Release: start it", "Other: yes, and look at the log"]}, answeredAt=NOW - 50, ownerAt=NOW - 50, createdAt=NOW - 100))
                self.assertNotEqual(q["id"], qid())  # with the old id the bot says "already answered", and the card waits for good

    def test_a_step_from_the_task_text_changes_with_the_receipt(self):
        self.task("Host: rig\n\nAppend the notes to ~/.omp/agent/lessons/x.md\n")
        gate = {"rule": "host-ro-path", "reason": "edits a read-only host path in the job sandbox (~/.omp/agent/lessons, AGENTS.md, ...; Chief starts it)",
                "matched": "«Append the notes to ~/.omp/agent/lessons/x.md»"}
        card = {**CARD, "s": "planned", "src": "", "n": ""}
        self.receipt("The notes are ready, the folder is read-only.")
        self.assertIn("Append the notes to ~/.omp/agent/lessons/x.md (The notes are ready", self.yes_on_our_menu(card, (gate,))["question"])
        self.receipt("The notes are ready, the folder is read-only.", NOW - 10)
        self.assertEqual(self.due(card, gates=(gate,))[0], [])
        self.receipt("The notes are ready. The old lessons must be deleted first.", NOW - 10)
        self.assertEqual(len(self.due(card, gates=(gate,))[0]), 1)

    def test_the_menu_shows_what_the_step_does_behind_the_cut(self):
        step = lambda n: rel.host_step({"id": "c", "t": "T", "n": f"🧾 Receipt blocked: {n}"}, "", "")[0]
        self.assertEqual(step("MR !7 is merged. Left: restart the unit x outside the job sandbox."), "restart the unit x (before that: MR !7 is merged)")
        self.assertEqual(step("Left: restart the unit x outside the job sandbox."), "restart the unit x")
        self.assertEqual(step("Restart the unit x outside the job sandbox and delete the old data."), "Restart the unit x (and delete the old data)")
        self.assertRegex(step("Restart the unit x outside the job sandbox with the broker off and delete the data."),
                         r"^Restart the unit x \(with the … off and delete the data\) \(tool words left out, version [0-9a-f]{8}\)$")
        self.assertRegex(step("Restart the unit x " + "and the next one " * 50 + "outside the job sandbox."), r"\(note shortened, version [0-9a-f]{8}; full card: https://\S+=c\)$")
        self.assertEqual(step("Run the clean-up outside the job sandbox: rm -rf ./old"), "Run the clean-up (rm -rf ./old)")
        for profile in ("off", "service-deploy"):
            self.assertEqual("version" in step(f"Restart the unit x outside the job sandbox: mc-spawn --isolate {profile}"), profile != "off")

    def test_dashboard_menu_has_the_same_sentence(self):
        with open(os.path.join(HERE, "..", "src", "main", "card-ask.ts"), encoding="utf-8") as f:
            self.assertEqual(re.search(r'HOST_NEED = "([^"]+)"', f.read()).group(1), rel.HOST_NEED)


if __name__ == "__main__":
    unittest.main()
