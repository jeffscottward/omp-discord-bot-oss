#!/usr/bin/env python3
"""Card autogrind-boat-pause-false-hold: a machine retry note is no owner pause; every real owner pause still holds."""
import os
import re
import unittest

import test_mc_autogrind_fp_unblock as base

AG, HERE = base.AG, base.HERE
OLD = "⏳ Boat Claude token refresh waiting on active sandbox(es); paused 15 min, will retry"
PAUSED = "paused/stopped by owner"
TRADING = "trading orders/arming"


def worker_note():
    """The note mc-boat-worker writes, read from its source, so the two files cannot drift apart."""
    with open(os.path.join(HERE, "mc-boat-worker"), encoding="utf-8") as f:
        notes = re.findall(r'"(⏳ Boat Claude token refresh [^"]*)"', f.read())
    assert len(notes) == 1, notes
    return notes[0]


def skip(n="", known=("gr-voice-go-live",), task=base.CLEAN_TASK, **kw):
    kw.setdefault("stack", "infra")  # no trading gate holds a Example Org card (card gr-no-trading-gates)
    c = {"id": "c1", "t": kw.pop("t", "Fix the call list label"), "s": kw.pop("s", "planned"), "n": n,
         "src": "https://discord.com/channels/1/2/3", **kw}
    ctx = {"byId": {"c1": c, **{k: {"id": k, "s": "partial"} for k in known}}, "holds": set(), "cfg": dict(AG.DEFAULTS),
           "now": 0, "recent": {}, "freeze": None, "queued": set(), "budget": 6, "nowDt": base.MON_1700,
           "stack": c["stack"], "taskText": task, "explain": {}}
    return AG.skip_reason(c, ctx)


class BoatRetryNote(unittest.TestCase):
    def test_retry_note_is_retried(self):
        for note in (OLD, OLD.replace("15", "5"), OLD.replace("15", "120"), worker_note()):
            for s in ("planned", "backlog"):
                self.assertIsNone(skip(note, s=s), (s, note))

    def test_new_note_never_says_paused(self):
        self.assertNotIn("paused", worker_note().lower())

    def test_owner_pause_still_holds(self):
        for note in ("paused by owner", "Paused until I say so", OLD + "; paused by owner", OLD + ". Owner paused it",
                     "Owner paused this. " + OLD, worker_note() + ". Paused by the owner",
                     OLD.replace("will retry", "ask the owner"), OLD.replace("Boat Claude", "Owner"),
                     OLD + " after the owner approves", OLD + " only when Jeff says so", OLD + "; do not start",
                     OLD + "; wait for me", OLD + ". Hold this",
                     "⏹️ Stopped: " + OLD, "⏹️ Paused: wait", "⏸️ " + OLD):
            self.assertEqual(skip(note), PAUSED, note)


class CardReference(unittest.TestCase):
    def test_go_live_card_id_still_holds(self):
        """Known false hold, kept on purpose: the ID can be the only word that names what "it" starts (two reviews)."""
        for note in ("Found by card gr-voice-go-live. Implement it for calls", "Found by card gr-voice-go-live. Kick it off for calls",
                     "Owner: turn it on. Found by card gr-voice-go-live calls"):
            self.assertEqual(skip(note), TRADING, note)


if __name__ == "__main__":
    unittest.main()
