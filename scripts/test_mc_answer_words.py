#!/usr/bin/env python3
"""Card owner-answer-condition-dropped: the owner's words behind a picked option, and the end of a long answer, reach the card
note, so the gate code never sees a plain go-ahead in "the first, but not today"."""
import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
KIT = os.path.join(HERE, "..", "kit", "bin")
sys.path[:0] = [HERE, KIT]
import mc_gates  # noqa: E402
import mc_missing_repo  # noqa: E402
import mc_prguard  # noqa: E402
import mc_steps  # noqa: E402

_loader = importlib.machinery.SourceFileLoader("mc_autoclear_words", os.path.join(KIT, "mc-autoclear"))
AUTOCLEAR = importlib.util.module_from_spec(importlib.util.spec_from_loader("mc_autoclear_words", _loader))
_loader.exec_module(AUTOCLEAR)

Q = "https://discord.com/channels/1/2/9"
MENU = "❓ Start it?\n1️⃣ Approve: go ahead **⭐ (Recommended)**\n2️⃣ Keep it parked\n\n"
LONG = "yes " + "and check the next log line " * 30 + "but not now"


def note_of(content):
    """The card note that mc-autoclear R2 writes for an answered menu message."""
    ctx = {"answer": lambda _url: AUTOCLEAR.parse_answer(content), "jobs": [], "jobs_ok": False, "file": lambda _p: None}
    acts = AUTOCLEAR._decide({"id": "c", "t": "T", "s": "waiting", "q": Q, "n": "x"}, ctx)
    return next(a[1][2] for a in acts if a[0] == "set")


def seen(note):
    card = {"id": "c", "t": "T", "n": note}
    mc_gates.keep_gates(card)
    return card.get("gateSeen", [])


class AnswerWords(unittest.TestCase):
    def test_a_condition_behind_a_pick_reaches_the_note(self):
        for line, words in (
            ("✅ **1** + ✏️ *not before Friday*", "not before Friday"),
            ("✅ **1** · ⌨️ answered by text: *the first, but not today*", "the first, but not today"),
            ("✅ **1** · 🎙️ answered by voice: *Yes. Go ahead. The weekend is better, not now.*", "Yes. Go ahead. The weekend is better, not now."),
            ("✅ **1** + ✏️\nGo ahead.\n\nThe owner of the shop says not now", "Go ahead. The owner of the shop says not now"),
            (f"✅ **1** · ⌨️ answered by text: *{LONG}*", LONG),
        ):
            with self.subTest(line[:60]):
                self.assertEqual(AUTOCLEAR.parse_answer(MENU + line), ("1", f"Approve: go ahead, Other: {words}"))
                note = note_of(MENU + line)
                self.assertIn(words, note)
                self.assertIn("owner-no", seen(note))
                self.assertIn(words, mc_prguard.R2_ANSWERED_RE.search(note).group(1) + ".")

    def test_a_plain_yes_is_a_plain_yes(self):
        for line in ("✅ **1**", "✅ **1** · ⌨️ answered by text · *yes*", "✅ **1** · ⌨️ answered by text: *1*",
                     "✅ **1** · 🎙️ answered by voice: *Approve: go ahead.*"):
            with self.subTest(line):
                self.assertEqual(AUTOCLEAR.parse_answer(MENU + line), ("1", "Approve: go ahead"))
                note = note_of(MENU + line)
                self.assertEqual(note, "Owner answered 1: Approve: go ahead. Queued.")
                self.assertNotIn("owner-no", seen(note))
        self.assertEqual(AUTOCLEAR.parse_answer(MENU + "✅ **1** · ⌨️ answered by text: *1...*"), ("1", "Approve: go ahead, Other: 1..."))
        self.assertEqual(AUTOCLEAR.parse_answer(MENU + "✅ **1, 2**"), ("1, 2", "1, 2"))
        self.assertIsNone(AUTOCLEAR.parse_answer(MENU + "✅ ✏️ Answered below"))
        self.assertEqual(mc_prguard.R2_ANSWERED_RE.search("Owner answered 1: Retry heal now. Queued.").group(1), "Retry heal now")

    def test_a_typed_answer_is_whole(self):
        self.assertEqual(AUTOCLEAR.parse_answer(MENU + f"✅ ✏️ *{LONG}*"), ("Other", LONG))
        self.assertIn("owner-no", seen(note_of(MENU + f"✅ ✏️ *{LONG}*")))

    def answered(self, *picks):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "asks.json"), "w", encoding="utf-8") as f:
                json.dump({"closed": [{"answered": True, "messageIds": {"0": "9"}, "questions": [{"id": "q"}], "answers": {"q": list(picks)}}]}, f)
            return mc_steps.answered_ask(Q, d)

    def test_a_long_stored_answer_keeps_its_end(self):
        said = self.answered(f"Other: {LONG}")
        self.assertEqual(said, f"Other: {LONG}")
        self.assertTrue(mc_gates.answer_is_no(f"📨 already answered ({said}): {Q}"))
        self.assertEqual(self.answered("Approve", "Other: yes,\n\nbut not today"), "Approve; Other: yes, but not today")
        go = self.answered("Other: yes " + "and check the next log line " * 30)
        self.assertGreater(len(go), 160)
        self.assertFalse(mc_gates.answer_is_no(f"📨 already answered ({go}): {Q}"))  # a long go-ahead stays one
        self.assertFalse(mc_gates.answer_is_no(f"📨 already answered ({self.answered('Yes')}): {Q}"))

    def test_a_long_answer_in_the_mark_of_the_bot_is_no_plain_yes(self):
        long = "Approve: go ahead, Other: yes " + "and check the next log line " * 6 + "only when I am home"
        self.assertTrue(mc_gates.answer_is_no(f"📨 answered 10:11: {long} ⏪ before: x"))
        self.assertFalse(mc_gates.answer_is_no("📨 answered 10:11: Approve: go ahead ⏪ before: x"))

    def test_a_tool_that_cuts_the_note_keeps_his_whole_answer(self):
        said = "📨 answered 10:11: Approve: go ahead, Other: yes " + "and check the next log line " * 25 + "only when I am home"
        for note in (f"{said} [autogrind: x]", f"{said} ⏪ before: {'old text ' * 200}[autogrind: x]"):
            cut = mc_gates.cut_note(note)
            self.assertTrue(cut.startswith(said) and cut.endswith("[autogrind: x]"))
            self.assertTrue(mc_gates.answer_is_no(cut))
            self.assertLess(len(cut), len(said) + 620)
            self.assertIn("only when I am home", AUTOCLEAR._cut_behind_answer(note, 580))
        self.assertLess(len(mc_gates.cut_note(said + " [mark]" * 2000)), 4700)
        self.assertEqual(len(mc_gates.cut_note("x" * 900)), 560)
        self.assertIn("only when I am home", AUTOCLEAR._unblocked_note(said, ["a"]))
        r2 = f"Owner answered 1: Approve, Other: {LONG}. Queued. "
        self.assertEqual(AUTOCLEAR._cut_behind_answer(r2 + "y" * 900, 580), r2.strip())
        marked = "📨 answered 10:11: Release: start it [autogrind: " + "x" * 150 + "]"
        self.assertFalse(mc_gates.answer_is_no(marked))  # tool text is not his answer

        self.assertTrue(mc_gates.owner_said_no(mc_gates.cut_note(r2 + "y" * 900)))
        self.assertIn(LONG, AUTOCLEAR._unblocked_note(r2 + "y" * 900, ["a"]))

    def test_words_behind_the_option_keep_an_ended_approval_ended(self):
        self.assertTrue(mc_gates.answer_has_words("📨 answered 10:11: Approve: go ahead, Other: yes, at 6pm ⏪ before: x"))
        self.assertFalse(mc_gates.answer_has_words("📨 answered 10:11: Approve: go ahead ⏪ before: a, Other: b"))
        self.assertFalse(mc_gates.answer_has_words("📨 answered 10:11: Other: go ahead"))

    def test_close_pr_with_a_condition_closes_nothing(self):
        kind = mc_prguard._choice_kind
        self.assertEqual(kind("Close PR as superseded"), "close")
        self.assertEqual(kind("Close PR as superseded, Other: the first, thanks a lot"), "close")
        for words in ("close the PR", "yes, close the PR", "close it, we don't need it any more", "close PR, it is no longer needed", "the second one, drop it", "close it today"):
            self.assertEqual(kind(f"Close PR as superseded, Other: {words}"), "close", words)
        for words in ("the first, but not today", "do not close it", "only when CI is red", "yes, on Friday", "after the release"):
            for sep in (",", ";"):  # "; " comes from a folded menu
                self.assertEqual(kind(f"Close PR as superseded{sep} Other: {words}"), "retry", words)

    def test_a_condition_beside_a_repo_option_creates_no_repo(self):
        entry = {"options": [{"label": "Create a private repo: acme/tool", "action": "create_private", "slug": "acme/tool"}]}
        kind = lambda *t: mc_missing_repo.resolve_owner_answer(list(t), entry)["kind"]
        self.assertEqual(kind("Create a private repo: acme/tool"), "create_private")
        self.assertEqual(kind("Create a private repo: acme/tool", "Other: yes, in the evening"), "unresolved")
        self.assertEqual(kind("Create a private repo: acme/tool", "Other: the first, but not before I talked to Sam"), "unresolved")

    def test_words_behind_a_pick_are_no_approval(self):
        ask = lambda *a: {"answered": True, "answeredAt": 5, "ownerAt": 5, "answerVia": "other", "questions": [{"id": "q"}], "answers": {"q": list(a)}}
        self.assertTrue(mc_gates._said_no(ask("Approve: go ahead", "Other: the first, but not today")))
        self.assertTrue(mc_gates._said_no(ask("Approve: go ahead", "Other: yes, after Christmas")))
        self.assertFalse(mc_gates._said_no({**ask("Approve: go ahead"), "answerVia": "pick"}))


if __name__ == "__main__":
    unittest.main()
