#!/usr/bin/env python3
"""Card menu-park-answer-times: mc_gates reads the owner's park answers per card, each with its own time.

Run: python3 scripts/test_mc_menu_parks.py"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mc_gates as G

T = 1_800_000_000_000  # epoch ms
PARK, START = "Keep it parked", "Start it"


def q(qid, text="Question?"):
    return {"id": qid, "question": text, "options": [START, PARK]}


def said(**by_q):
    """ownerSaid: q1=(text, minutes after T) or a list of them. The two buttons are answers, other texts are replies."""
    return {k: [{"text": t, "at": T + m * 60_000, **({"answer": True} if t in (START, PARK) else {})} for t, m in (v if isinstance(v, list) else [v])] for k, v in by_q.items()}


class MenuParks(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dir = d.name

    def bot(self, *closed, sets=()):
        base = {"questions": [q("q1")], "messageIds": {"0": "m0"}, "createdAt": T, "answered": True, "answeredAt": T + 99 * 60_000}
        with open(os.path.join(self.dir, "asks.json"), "w", encoding="utf-8") as f:
            json.dump({"closed": [{**base, "closedAt": T + 99 * 60_000, **x} for x in closed], "sets": [{**base, **x} for x in sets]}, f)

    def parks(self, cid, **card):
        """Minutes after T of each park of the card."""
        return sorted((at - T) / 60_000 if at else 0 for at in G._menu_parks({"id": cid, **card}, self.dir))

    # The menu stands for the card.
    def test_a_menu_that_stands_for_the_card(self):
        x = {"standsFor": {"q1": ["card-b"]}, "answers": {"q1": [PARK]}, "ownerSaid": said(q1=(PARK, 1))}
        self.bot(x)
        self.assertEqual((self.parks("card-b"), self.parks("card-c")), ([1], []))
        two = {**x, "questions": [q("q1"), q("q2")], "answers": {"q1": [START], "q2": [PARK]}, "ownerSaid": said(q1=(START, 1), q2=(PARK, 2))}
        self.bot(two)
        self.assertEqual(self.parks("card-b"), [], "his park answers the other question")
        own = {"card": "card-b", "answers": {"q1": [START]}, "answeredAt": T + 60_000, "ownerSaid": said(q1=(START, 1))}
        self.bot(x, own)
        self.assertEqual(self.parks("card-b"), [], "the card got its own answer to the same question")
        self.bot(x, {**own, "questions": [q("q1", "Another one?")]})
        self.assertEqual(self.parks("card-b"), [1])

    def test_a_menu_that_took_over_the_linked_one(self):
        x = {"folded": ["m7"], "answers": {"q1": [PARK]}, "ownerSaid": said(q1=(PARK, 1))}
        self.bot(x)
        self.assertEqual((self.parks("card-b", asked=["m7"]), self.parks("card-b", asked=["m8"])), ([1], []))

    # The card's own menu with more than one question.
    def test_a_second_question_without_the_card_id(self):
        x = {"card": "card-a", "questions": [q("q1", "Card card-a: how?"), q("q2", "And the old one?"), q("q3", "🧱 `card-b`: start?")]}
        for qid, want in (("q1", [5]), ("q2", [5]), ("q3", [])):
            self.bot({**x, "answers": {qid: [PARK]}, "ownerSaid": said(**{qid: (PARK, 5)})})
            self.assertEqual(self.parks("card-a"), want, qid)
        self.bot({**x, "answers": {"q3": [PARK]}, "ownerSaid": said(q3=(PARK, 5))})
        self.assertEqual((self.parks("card-b"), self.parks("card-b", asked=["m0"])), ([], [5]))

    def test_the_question_starts_with_the_card(self):
        self.bot({"questions": [q("q1", "[card-b] Start?")], "answers": {"q1": [PARK]}})
        self.assertEqual((len(self.parks("card-b")), self.parks("card")), (1, []))

    # Replies.
    def test_a_reply_that_leaves_the_menu_open(self):
        open_menu = {"card": "card-a", "answered": False, "answeredAt": 0, "answers": {}, "ownerAt": T + 60_000, "ownerSaid": said(q1=("Park it", 1))}
        self.bot(sets=[open_menu])
        self.assertEqual(self.parks("card-a"), [1])
        self.bot(sets=[{**open_menu, "ownerSaid": said(q1=("Park it?", 1))}])
        self.assertEqual(self.parks("card-a"), [])

    def test_a_reply_on_a_closed_menu(self):
        x = {"card": "card-a", "answers": {"q1": [START]}, "answer": START}
        self.bot({**x, "ownerSaid": said(q1=[(START, 1), ("Put it on hold", 9)])})
        self.assertEqual(self.parks("card-a"), [9])
        self.bot({**x, "answerVia": "auto", "ownerSaid": said(q1=("Park it", 9))})
        self.assertEqual(self.parks("card-a"), [9], "his word on a menu that the bot answered")
        self.bot({**x, "answerVia": "auto", "answers": {"q1": [PARK]}, "answer": PARK})
        self.assertEqual(self.parks("card-a"), [], "the bot's own answer")

    def test_a_later_answer_to_the_question_replaces_a_reply(self):
        x = {"card": "card-a", "answers": {"q1": [START]}}
        self.bot({**x, "ownerSaid": said(q1=[("Not now", 1), (START, 2)])})
        self.assertEqual(self.parks("card-a"), [])
        self.bot({"card": "card-a", "answers": {}, "answered": False, "ownerSaid": said(q1=("Not now", 1))}, {**x, "ownerSaid": said(q1=(START, 98))})
        self.assertEqual(self.parks("card-a"), [], "the job asked again and he answered")
        self.bot({"card": "card-a", "answers": {"q1": [PARK]}, "ownerSaid": said(q1=[(PARK, 1), ("thanks", 5)])}, {**x, "ownerSaid": said(q1=(START, 98))})
        self.assertEqual(self.parks("card-a"), [1], "a park answer holds until the card is released")
        late, reply = {"questions": [q("q1"), q("q2")]}, ("Not now. Park card-b", 1)
        self.bot({"card": "card-a", **late, "answered": False, "ownerSaid": said(q1=[("Not now", 1), (START, 2)])}, {"card": "card-b"})
        self.assertEqual(self.parks("card-a"), [], "a set closed with one question open holds no answers")
        self.bot({**x, "ownerSaid": said(q1=[reply, (START, 2)])}, {"card": "card-b"})
        self.assertEqual((self.parks("card-a"), self.parks("card-b")), ([], [1]), "an answer for card-a takes back no park of card-b")

    def test_an_answer_that_replaces_no_reply(self):
        x = {"card": "card-a", "answers": {}, "channelId": "1", "ownerSaid": said(q1=("Park it", 5))}
        for y, want in (({"channelId": "2"}, [5]), ({"channelId": "1"}, []), ({"card": "card-c", "channelId": "1"}, [5])):
            self.bot(x, {"answers": {"q1": [START]}, **y})
            self.assertEqual(self.parks("card-a"), want, y)
        self.bot(x, {"answers": {"q1": [PARK]}, "channelId": "1"})
        self.assertEqual(self.parks("card-a"), [5], "he parked it again on a menu without a card")
        self.bot(x, {"card": "card-a", "answers": {"q1": [START]}, "answerVia": "copy", "ownerSaid": said(q1=(START, 1))})
        self.assertEqual(self.parks("card-a"), [5], "a late copy of an older answer")

    def test_an_answer_on_the_menu_that_took_over(self):
        # Card ask-fold-newer-answer-wins: the older menu, with his reply on it, can fold into a newer one with more questions.
        old = {"card": "card-a", "answers": {}, "answered": False, "channelId": "1", "ownerSaid": said(q1=("Park it", 5))}
        new = {"channelId": "2", "messageIds": {"0": "n0", "1": "n1"}, "questions": [q("q1"), q("q2", "Which color?")], "answers": {"q1": [START]}, "ownerSaid": said(q1=(START, 9))}
        half = {**new, "answered": False, "answeredAt": None}
        for took_over in ({"standsFor": {"q1": ["card-a"]}}, {"folded": ["m0"]}):
            self.bot(old, {**new, **took_over})
            self.assertEqual(self.parks("card-a"), [], took_over)
            self.bot(old, sets=[{**half, **took_over}])
            self.assertEqual(self.parks("card-a"), [], "another question on that menu is still open")
        self.bot(old, sets=[{**half, "card": "card-a"}])
        self.assertEqual(self.parks("card-a"), [], "a newer menu of the card with an open question")
        for other in ({}, {"standsFor": {"q2": ["card-a"]}}, {"standsFor": {"q1": ["card-c"]}}, {"card": "card-c", "folded": ["m0"]}):
            self.bot(old, sets=[{**half, **other}])
            self.assertEqual(self.parks("card-a"), [5], other)
        self.bot(old, sets=[{**half, "standsFor": {"q1": ["card-a"]}, "ownerSaid": said(q1=(START, 1))}])
        self.assertEqual(self.parks("card-a"), [5], "he answered before the park")
        self.bot(old, sets=[{**half, "standsFor": {"q1": ["card-a"]}, "answers": {"q1": [PARK]}, "ownerSaid": said(q1=(PARK, 9))}])
        self.assertEqual(self.parks("card-a"), [5, 9], "he parked it again")
        ask = {"text": "What does it cost?", "at": T + 9 * 60_000, "answer": True, "open": True}
        self.bot(old, sets=[{**half, "standsFor": {"q1": ["card-a"]}, "answers": {"q1": ["Other: What does it cost?"]}, "ownerSaid": {"q1": [ask]}}])
        self.assertEqual(self.parks("card-a"), [5], "a question back takes back no park")
        self.bot({**old, "ownerSaid": {"q1": [*said(q1=("Park it", 5))["q1"], ask]}})
        self.assertEqual(self.parks("card-a"), [5], "nor on the same menu")

    def test_the_menu_that_took_over_has_other_words_or_another_card(self):
        old = {"card": "card-a", "answers": {}, "answered": False, "questions": [q("rebuild", "Rebuild it?")], "ownerSaid": said(rebuild=("Park it", 5))}
        new = {"card": "card-a", "messageIds": {"0": "n0"}, "folded": ["m0"], "answers": {"rebuild": [START]}, "questions": [q("rebuild", "Rebuild it now?")], "ownerSaid": said(rebuild=(START, 9))}
        self.bot(old, new)
        self.assertEqual(self.parks("card-a"), [], "one question id within one card")
        self.bot(old, {**new, "folded": []})
        self.assertEqual(self.parks("card-a"), [5], "it took over nothing")
        plain = {k: v for k, v in old.items() if k != "card"}
        self.bot(plain, {**new, "card": "card-c", "questions": old["questions"]})
        self.assertEqual(self.parks("card-a", asked=["m0"]), [], "a linked menu without a card went into a menu of card-c")

    def test_a_reworded_menu_that_took_over(self):
        old = {"card": "card-a", "answers": {}, "answered": False, "questions": [q("q1", "Rebuild it?")], "ownerSaid": said(q1=("Not now", 5))}
        new = {"card": "card-a", "messageIds": {"0": "n0"}, "folded": ["m0"], "answers": {"q1": [START]}, "questions": [q("q1", "Rebuild it before the release?")], "ownerSaid": said(q1=(START, 9))}
        two = {"questions": [*new["questions"], q("q2", "Which color?")]}
        plain = {k: v for k, v in new.items() if k != "card"}
        for y, want in ((new, []), ({**new, "folded": []}, [5]), ({**new, **two}, [5]), ({**plain, **two, "standsFor": {"q1": ["card-a"]}}, []),
                        ({**plain, **two, "standsFor": {"q2": ["card-a"]}}, [5])):
            self.bot(old, y)
            self.assertEqual(self.parks("card-a"), want, y)
        self.bot({**old, "questions": [*old["questions"], q("q3", "Which size?")]}, new)
        self.assertEqual(self.parks("card-a"), [5], "nobody knows which question went into the new menu")

    def test_an_old_answer_keeps_its_own_time(self):
        # An answer from before `ownerSaid`, on a menu where he tapped another question later.
        old = {"card": "card-a", "answers": {}, "answered": False, "channelId": "1", "ownerSaid": said(q1=("Park it", 5))}
        half = {"channelId": "1", "messageIds": {"0": "n0", "1": "n1"}, "questions": [q("q1"), q("q2", "Which color?")], "answered": False, "answeredAt": None, "answers": {"q1": [START], "q2": [START]}, "ownerAt": T + 9 * 60_000, "ownerSaid": said(q2=(START, 9))}
        for key in ("responded", "responseTimes"):
            for minute, want in ((1, [5]), (7, [])):
                self.bot(old, sets=[{**half, key: {"0": {"at": T + minute * 60_000}, "1": {"at": T + 9 * 60_000}}}])
                self.assertEqual(self.parks("card-a"), want, (key, minute))

    def test_a_reply_that_names_the_card_on_another_menu(self):
        for text, a, b in (("Park card-b, start card-a", [], [1]), ("Start card-a and park card-b", [], [1]), ("card-b: park it", [], [1]),
                           ("Park card-b and card-a", [1], [1]), ("Park `card-b` until card-a is done", [], [1]), ("Do not park card-b", [], []),
                           ("Park it until card-b is done", [1], []), ("Keep card-b parked", [], [1]), ("Park this follow-up task", [1], []),
                           ("Park card-b-2", [], []), ("For now park card-b", [], [1]), ("Park Card-b", [], [1]), ("Card-a park it", [1], []),
                           ("Park card-a instead of card-b", [1], []), ("Park card-a & start card-b", [1], []), ("Keep it parked in favour of card-b", [1], []),
                           ("Until card-b is done park it", [1], []), ("Keep parked behind `card-b`", [1], []), ("Park the `card-b` change", [1], []),
                           ("Keep parked (superseded by `card-b`)", [1], []), ("Keep parked (`remotevps-deploy` window)", [1], []),
                           ("card-b - park it\ncard-a - start it", [], [1]), ("Card card-b: park it, card card-a: merge it", [], [1]),
                           ("Park card-b, card-a - merge it", [], [1]), ("Put card-b on hold", [], [1]), ("Re-park it", [1], []), ("[card-b]: not now", [], [1]),
                           ("Park it, then card-b", [1], []), ("On hold: card-b", [1], []), ("Not now, card-b", [1], []), ("Should I park this", [], []),
                           ("Park this and card-b", [1], [1]), ("Park it until card-c and card-b", [1], []),
                           ("Park card-a until card-c and card-b", [1], []), ("Keep it parked behind card-c and card-b", [1], []), ("Park this one, and card-b", [1], [1]), ("Park it and then card-b", [1], []),
                           ("mc-route-ask: park it", [], []), ("Park some-other-card", [], []),
                           ("Put the roll-out on hold", [1], []), ("Park the re-run", [1], []), ("Low-priority park it", [1], []),
                           ("Not a follow-up: park it", [1], []), ("Do not retry mc-autogrind: park it", [1], []), ("Start auto-park-times", [], []), ("Park it", [1], [])):
            self.bot({"card": "card-a", "answers": {}, "ownerSaid": said(q1=(text, 1))}, {"card": "card-b"})
            self.assertEqual((self.parks("card-a"), self.parks("card-b")), (a, b), text)
        self.bot({"card": "menu-park-times", "answers": {}, "ownerSaid": said(q1=("Park menu-park-time", 1))})
        self.assertEqual(self.parks("menu-park-times"), [1], "a shortened id of this card")
        self.bot({"card": "card-a", "answers": {}, "ownerSaid": said(q1=("Park the harness for now", 1))})
        self.assertEqual(self.parks("harness"), [], "a word is no card id")
        self.bot({"card": "card-a", "answers": {}, "ownerSaid": said(q1=("Park `harness`", 1))})
        self.assertEqual((self.parks("harness"), G.says_park("Approve menu-park-answer-times")), ([1], False))

    def test_two_cards_from_one_message_of_the_owner(self):
        x = {"answers": {"q1": [PARK]}, "sourceId": "request", "ownerSaid": said(q1=(PARK, 1))}
        self.bot({**x, "card": "card-a"})
        self.assertEqual((self.parks("card-b", asked=["request"]), self.parks("card-b", asked=["m0"])), ([], [1]))
        self.bot(x)
        self.assertEqual(self.parks("card-b", asked=["request"]), [1], "a menu without a card")

    # Times.
    def test_each_question_has_its_own_time(self):
        c = {"id": "card-a", "parkedBy": G.MENU_PARK}
        x = {"questions": [q("q1", "`card-a`: start?"), q("q2", "`card-b`: start?")], "answers": {"q1": [PARK], "q2": [START]}, "ownerAt": T + 50 * 60_000}
        c["asked"] = ["m0"]
        self.bot({**x, "ownerSaid": said(q1=(PARK, 1), q2=(START, 50))})
        after = lambda minute: G.ran_after_menu_park(c, T / 1000 + minute * 60, self.dir)
        self.assertEqual((after(0), after(10), after(60)), (False, True, True))
        self.bot(x)
        self.assertEqual((after(10), after(120)), (False, True), "a set from before this change has one time")

    def test_an_old_answer_in_a_set_with_new_words(self):
        x = {"card": "card-a", "answers": {"q1": [PARK]}, "answer": PARK, "answeredAt": T + 60_000, "closedAt": T + 120_000, "ownerAt": T + 90 * 60_000}
        self.bot({**x, "ownerSaid": said(q1=("thanks", 90))})
        self.assertEqual(self.parks("card-a"), [2], "his later reply does not make the old answer new")
        self.bot({**x, "answers": {"q1": ["Other: Put it on hold"]}, "answer": "Other: Put it on hold", "ownerSaid": said(q1=("Put it on hold", 1))})
        self.assertEqual(self.parks("card-a"), [1], "one entry for the reply and the stored answer")

    def test_a_long_answer_that_ends_with_the_park(self):
        text = "x " * 800 + ". Keep it parked"
        self.bot({"card": "card-a", "answers": {"q1": ["Other: " + text]}, "ownerSaid": {"q1": [{"text": text, "at": T + 60_000, "answer": True}]}})
        self.assertEqual(self.parks("card-a"), [1])

    def test_broken_records(self):
        ok = {"card": "card-a", "answers": {"q1": [PARK]}, "ownerSaid": said(q1=(PARK, 1))}
        for bad in ({"messageIds": ["m0"]}, {"standsFor": ["x"]}, {"standsFor": {"q1": 5}}, {"folded": 5}, {"partIds": 5}, {"clarify": ["q1"]}, {"questions": [5]}):
            self.bot(ok, bad, {"card": "card-b", **bad})
            self.assertEqual(self.parks("card-a", asked=["m0"]), [1], bad)
        self.bot({"card": "card-a", "ownerSaid": {"q1": [None, {"text": None}, {"at": "x", "text": PARK}], "q2": 5}, "answers": None, "standsFor": None, "folded": None})
        self.assertEqual(self.parks("card-a"), [0])
        self.bot({"card": "card-a", "ownerSaid": [], "questions": None})
        self.assertEqual(self.parks("card-a"), [])


if __name__ == "__main__":
    unittest.main()
