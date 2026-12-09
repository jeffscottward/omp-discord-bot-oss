#!/usr/bin/env python3
"""Tests for fm-armed-jobs-preapproval: armable, is_armed, start_now arm/disarm, negative instructions guard."""
import datetime
import importlib.machinery
import importlib.util
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_start_policy as P  # noqa: E402
import fm_release_store as _frs  # noqa: E402
_frs.is_released = lambda card, profile, home=None: True


def _load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, os.path.join(HERE, file))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


AG = _load("fm_autogrind_armed_test", "fm-autogrind")
UB = _load("fm_unblock_armed_test", "fm-unblock")

SAT = datetime.datetime(2026, 11, 28, 17, 0, tzinfo=datetime.timezone.utc)
TUE = datetime.datetime(2026, 11, 24, 16, 0, tzinfo=datetime.timezone.utc)  # Market hours


class ArmedPolicyTest(unittest.TestCase):
    def test_is_armed_detection(self):
        self.assertFalse(P.is_armed({}))
        self.assertFalse(P.is_armed({"armed": "-"}))
        self.assertFalse(P.is_armed({"armed": "0"}))
        self.assertFalse(P.is_armed({"armed": "false"}))
        self.assertFalse(P.is_armed({"armed": ""}))
        self.assertTrue(P.is_armed({"armed": "1"}))
        self.assertTrue(P.is_armed({"armed": '{"owner": true, "clock": "16:00"}'}))
        self.assertTrue(P.is_armed({"armed": {"owner": True, "at": "now"}}))

    def test_armable_logic(self):
        # Card with time hold and approvable hold -> armable
        card_svc = {"id": "c1", "risk": "service-deploy", "autostart": "1"}
        gates_svc = [{"rule": "svc-window", "reason": "service deploy starts only after close", "eta": "16:00 ET"}]
        self.assertEqual(P.armable(gates_svc, card_svc, now=TUE), [])

        # Card with time hold and approvable hard hold (secrets) -> armable with ['secrets']
        card_sec = {"id": "c2", "window": "remote-vps-deploy"}
        gates_sec = [
            {"rule": "window", "reason": "waits for the remote-vps-deploy window", "eta": "16:00 ET"},
            {"rule": "secrets", "reason": "needs secrets/sign-in not on the rig", "kind": "unsafe"},
        ]
        self.assertEqual(P.armable(gates_sec, card_sec, now=TUE), ["secrets"])

        # Card with unapprovable hard hold (orders/arming) -> not armable (None)
        card_ord = {"id": "c3", "window": "remote-vps-deploy", "risk": "orders"}
        gates_ord = [
            {"rule": "window", "reason": "waits for window"},
            {"rule": "arming", "reason": "trading orders/arming", "kind": "unsafe"},
        ]
        self.assertIsNone(P.armable(gates_ord, card_ord, now=TUE))

        # Card with no time hold -> not armable
        card_notime = {"id": "c4", "risk": "code"}
        self.assertIsNone(P.armable([], card_notime, now=TUE))

        # Already armed card -> not armable
        card_already = {"id": "c5", "risk": "service-deploy", "autostart": "1", "armed": "1"}
        self.assertIsNone(P.armable(gates_svc, card_already, now=TUE))

        # Card with time hold but requiring isolate-off -> not armable (None)
        card_iso_win = {"id": "c6", "window": "remote-vps-deploy", "n": "Needs an unsandboxed host run (--isolate off)"}
        gates_win = [{"rule": "window", "reason": "waits for the remote-vps-deploy window", "eta": "16:00 ET"}]
        self.assertIsNone(P.armable(gates_win, card_iso_win, now=TUE))

        card_iso_gate = {"id": "c7", "until": "2026-11-30T09:00:00-05:00"}
        gates_until = [
            {"rule": "until", "reason": "waits until 2026-11-30T09:00:00-05:00", "eta": "2026-11-30T09:00:00-05:00"},
            {"rule": "isolate-off", "reason": "needs unsandboxed host run"},
        ]
        self.assertIsNone(P.armable(gates_until, card_iso_gate, now=TUE))

    def test_negative_sentences_do_not_trigger_arming_hold(self):
        phrases = [
            "Never arm the engine, never place or change orders.",
            "Never arm the engine, place or change orders",
            "Hard limit: never arm trading, never place or change live orders.",
        ]
        for p in phrases:
            stripped = AG.strip_limits_and_rails(p)
            self.assertFalse(AG.ARM_ANY.search(stripped), f"ARM_ANY should not match: {p}")

    def test_autogrind_candidate_and_skip_reason_when_armed(self):
        # When armed, card in planned/backlog/waiting/partial is candidate
        card = {"id": "arm-test", "s": "waiting", "window": "remote-vps-deploy", "armed": '{"owner": true}', "risk": "code"}
        self.assertTrue(AG.is_candidate(card))

        # Skip reason holds for time gate while armed
        ctx = {"byId": {"arm-test": card}, "holds": set(), "cfg": {}, "now": TUE.timestamp() * 1000, "stack": "meta-dev", "taskText": "Repo: ~/Github/repo"}
        skip = AG.skip_reason(card, ctx)
        self.assertIn("remote-vps-deploy window", skip)

    def test_unblock_start_block_rendering(self):
        # Armed card trace renders Armed status and Disarm button
        trace_armed = {
            "id": "t-arm",
            "s": "waiting",
            "gates": [{"rule": "svc-window", "reason": "deploy window"}],
            "armed": True,
            "armedInfo": {"clock": "16:00 ET"},
            "eta": "16:00 ET",
        }
        sb = UB.start_block(trace_armed)
        self.assertIn("🛡️ Armed: Pre-approved by owner. Waiting for clock: 16:00 ET", sb)
        self.assertIn("🛑 Disarm / Cancel pre-approval", sb)
        self.assertIn("onclick=\"armCard(this, false)\"", sb)

        # Armable card trace renders Arm job button
        trace_armable = {
            "id": "t-armable",
            "s": "waiting",
            "gates": [{"rule": "svc-window", "reason": "deploy window"}],
            "armed": False,
            "armable": [],
            "startRefused": "⏳ service deploy starts only after the close.",
        }
        sb2 = UB.start_block(trace_armable)
        self.assertIn("🛡️ Arm job (Pre-approve for window/clock)", sb2)
        self.assertIn("onclick=\"armCard(this, true)\"", sb2)


if __name__ == "__main__":
    unittest.main()
