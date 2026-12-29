#!/usr/bin/env python3
"""Cross-surface parity & regression tests for card fm-gate-prefix-id-collision.

Verifies that bare `gate-` card IDs without explicit `gate` flag, `Gate:` title, or active `until`/`window`
flow normally across every Python tracker/dashboard surface, while explicit gate cards and active time gates
stay protected and expired dated gate cards unblock cleanly.
"""
import datetime
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import mc_gates  # noqa: E402


def _load(name, rel_path):
    path = os.path.join(ROOT, rel_path)
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


MC_BIN = os.path.join(ROOT, "kit", "bin", "mc")
AC = _load("mc_autoclear_mod", "kit/bin/mc-autoclear")
TW = _load("mc_tabwatch_mod", "kit/bin/mc-tabwatch")
BR = _load("build_running_mod", "kit/dashboard/build-running.py")
AU = _load("mc_audit_mod", "scripts/mc-audit")
AG = _load("mc_autogrind_mod", "scripts/mc-autogrind")
UB = _load("mc_unblock_mod", "scripts/mc-unblock")


class CanonicalGatePredicates(unittest.TestCase):
    def test_gate_flag_values(self):
        for truthy in (True, 1, "1", "true", "TRUE", " yes ", "Yes"):
            self.assertTrue(mc_gates.is_gate_flag({"id": "a", "gate": truthy}), f"expected True for {truthy!r}")
            self.assertTrue(mc_gates.is_gate({"id": "a", "gate": truthy}), f"expected is_gate True for {truthy!r}")
        for falsy in (None, False, 0, 1.0, 2, "0", "false", "no", "", "   ", [], {}):
            self.assertFalse(mc_gates.is_gate_flag({"id": "gate-fp-fix", "gate": falsy}), f"expected False for {falsy!r}")
            self.assertFalse(mc_gates.is_gate({"id": "gate-fp-fix", "gate": falsy}), f"expected is_gate False for {falsy!r}")
        self.assertFalse(mc_gates.is_gate_flag(None))
        self.assertFalse(mc_gates.is_gate("not-a-dict"))

    def test_gate_title_and_bare_id_collision(self):
        self.assertTrue(mc_gates.is_gate_title({"id": "vertex-ui-pause", "t": "Gate: Vertex UI paused"}))
        self.assertTrue(mc_gates.is_gate_title({"id": "x", "t": "  gate : wait"}))
        self.assertFalse(mc_gates.is_gate_title({"id": "gate-fp-service-deploy-redesign", "t": "Redesign autogrind FP fix"}))
        self.assertFalse(mc_gates.is_gate_title({"id": "j", "t": "JEV gate on re-entry"}))
        self.assertFalse(mc_gates.is_gate_title({"id": "x", "t": 123}))
        # Real-world colliding card IDs
        for cid in ("gate-fp-service-deploy-redesign", "gate-fp-fresh-review", "gate-fp-out-of-scope-service-deploy"):
            c = {"id": cid, "t": "Normal work card", "s": "planned"}
            self.assertFalse(mc_gates.is_gate(c), f"{cid} must not be treated as a gate")
            self.assertFalse(mc_gates.is_undated_gate(c), f"{cid} must not be an undated gate")

    def test_undated_gate_vs_dated_gate(self):
        self.assertTrue(mc_gates.is_undated_gate({"id": "x", "gate": True}))
        self.assertTrue(mc_gates.is_undated_gate({"id": "vertex-ui-pause", "t": "Gate: pause"}))
        self.assertFalse(mc_gates.is_undated_gate({"id": "gate-mon-10-19-10-00-et", "t": "Gate: Mon 10-19 10:00 ET", "until": "2026-10-19T10:00:00-04:00"}))
        self.assertFalse(mc_gates.is_undated_gate({"id": "w", "gate": True, "window": "market-closed"}))


class CrossSurfaceParity(unittest.TestCase):
    NORMAL_GATE_ID = {"id": "gate-fp-service-deploy-redesign", "t": "Redesign autogrind FP fix", "s": "backlog", "area": "ops"}
    FLAG_GATE = {"id": "flag-gate", "t": "Owner hold", "s": "backlog", "gate": True, "area": "ops"}
    TITLE_GATE = {"id": "vertex-ui-pause", "t": "Gate: Vertex UI work paused", "s": "backlog", "area": "ops"}
    FUTURE_TIME = {"id": "timed-future", "t": "Wait for date", "s": "blocked", "until": "2099-01-01T00:00:00Z", "area": "ops"}
    EXPIRED_DATED_GATE = {"id": "gate-mon-10-19-10-00-et", "t": "Gate: Mon 10-19 10:00 ET", "s": "blocked", "until": "2020-01-01T00:00:00Z", "area": "ops"}

    def test_mc_and_unblock_parked_parity(self):
        self.assertTrue(UB._parked(self.NORMAL_GATE_ID))
        for g in (self.FLAG_GATE, self.TITLE_GATE):
            self.assertFalse(UB._parked(g))

        # End-to-end kit/bin/mc CLI: parking a bare gate-* card strips it from parent blockedBy;
        # parking an explicit gate card (gate=true or title "Gate: ...") keeps its parent link.
        with tempfile.TemporaryDirectory(prefix="mc-gate-prefix-") as td:
            items_path = os.path.join(td, "items.json")
            seed = {
                "updated": "",
                "items": [
                    {"id": "parent", "t": "Parent", "s": "partial",
                     "blockedBy": ["gate-fp-service-deploy-redesign", "flag-gate", "vertex-ui-pause"]},
                    {"id": "gate-fp-service-deploy-redesign", "t": "Redesign autogrind FP fix", "s": "planned"},
                    {"id": "flag-gate", "t": "Owner hold", "s": "planned", "gate": True},
                    {"id": "vertex-ui-pause", "t": "Gate: Vertex UI work paused", "s": "planned"},
                ],
            }
            with open(items_path, "w") as f:
                json.dump(seed, f)
            env = {**os.environ, "MC_ITEMS": items_path, "MC_DIR": td}
            for cid in ("gate-fp-service-deploy-redesign", "flag-gate", "vertex-ui-pause"):
                r = subprocess.run(["python3", MC_BIN, "set", cid, "backlog", "--owner-answer",
                                    "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001715470336"], capture_output=True, text=True, env=env)
                self.assertEqual(r.returncode, 0, f"mc set {cid} backlog failed: {r.stderr}")
            with open(items_path) as f:
                after = {it["id"]: it for it in json.load(f)["items"]}
            self.assertEqual(after["parent"]["blockedBy"], ["flag-gate", "vertex-ui-pause"])

    def test_mc_autoclear_receipt_and_r17(self):
        self.assertFalse(AC.skip_card(self.NORMAL_GATE_ID))
        self.assertTrue(AC.skip_card(self.FLAG_GATE))
        self.assertTrue(AC.skip_card(self.TITLE_GATE))
        self.assertTrue(AC.skip_card(self.FUTURE_TIME))
        self.assertFalse(AC.skip_card(self.EXPIRED_DATED_GATE))

        # R11 receipt closes normal card whose id starts with gate-
        now_ms = int(datetime.datetime(2026, 12, 1, 12, 0, tzinfo=datetime.timezone.utc).timestamp() * 1000)
        rec = {"card": "gate-fp-service-deploy-redesign", "result": "done", "summary": "done", "tsMs": now_ms, "verified": "tests", "evidence": ["ok"]}
        ctx = {"jobs": [], "item_jobs": {}, "services": [], "jobs_ok": True, "holds": {},
               "file": lambda _p: None, "answer": lambda _u: None, "unit": lambda _u: "",
               "receipt": lambda cid: rec if cid == rec["card"] else None}
        acts = AC._decide({"id": "gate-fp-service-deploy-redesign", "s": "running", "t": "Redesign FP fix", "job": "wB:p1"}, ctx)
        self.assertTrue(acts and acts[0][1][1] == "done" and acts[0][2] == "R11 receipt done", f"unexpected acts: {acts}")

        # R17 still flags unlinked manual gate card (mb_ok requires link)
        now_s = now_ms / 1000
        mb = {"generated": now_ms, "blockers": [{"key": "card:unlinked-gate", "kind": "card"}]}
        r17_acts, _ = AC.r17([{"id": "unlinked-gate", "s": "partial", "t": "Gate: no link"}], mb, {}, now_s)
        self.assertTrue(any(a[0] == "unlinked-gate" and a[1] == "set" for a in r17_acts), f"expected R17 flag set, got: {r17_acts}")

    def test_mc_tabwatch_skip(self):
        self.assertFalse(TW.trading(self.NORMAL_GATE_ID))
        self.assertTrue(TW.trading(self.FLAG_GATE))
        self.assertTrue(TW.trading(self.TITLE_GATE))
        self.assertTrue(TW.trading(self.FUTURE_TIME))
        self.assertFalse(TW.trading(self.EXPIRED_DATED_GATE))

    def test_build_running_uses_shared_mc_gates(self):
        self.assertEqual(os.path.realpath(BR.mc_gates.__file__), os.path.realpath(mc_gates.__file__))
        self.assertFalse(BR.mc_gates.is_undated_gate(self.NORMAL_GATE_ID))
        self.assertTrue(BR.mc_gates.is_undated_gate(self.FLAG_GATE))
        self.assertTrue(BR.mc_gates.is_undated_gate(self.TITLE_GATE))
        self.assertFalse(BR.mc_gates.is_undated_gate(self.EXPIRED_DATED_GATE))

        # Verify link_items attaches a live job to a normal gate-* card while skipping explicit gate cards
        jobs = [{"id": "wB:p9", "code": "p9", "tabLabel": "gate-fp-fix", "tasks": [], "items": [], "status": "working"}]
        items = [
            {"id": "gate-fp-service-deploy-redesign", "t": "Redesign fix", "s": "running", "job": "wB:p9"},
            {"id": "explicit-gate", "t": "Gate: pause", "s": "waiting", "job": "wB:p9"},
        ]
        with tempfile.TemporaryDirectory(prefix="br-gate-") as td:
            with open(os.path.join(td, "items.json"), "w") as f:
                json.dump({"items": items}, f)
            old_here = BR.HERE
            try:
                BR.HERE = td
                by_item = BR.link_items(jobs)
            finally:
                BR.HERE = old_here
        self.assertIn("gate-fp-service-deploy-redesign", by_item)
        self.assertNotIn("explicit-gate", by_item)

    def test_mc_audit_protected_and_expired_dated_gate(self):
        now_s = datetime.datetime(2026, 12, 1, 12, 0, tzinfo=datetime.timezone.utc).timestamp()
        self.assertFalse(AU.protected(self.NORMAL_GATE_ID, now=now_s))
        self.assertTrue(AU.protected(self.FLAG_GATE, now=now_s))
        self.assertTrue(AU.protected(self.TITLE_GATE, now=now_s))
        self.assertTrue(AU.protected(self.FUTURE_TIME, now=now_s))
        # Expired dated gate card is NOT protected so F8 gate-passed can clear it
        self.assertFalse(AU.protected(self.EXPIRED_DATED_GATE, now=now_s))

    def test_mc_autogrind_gate_card_rule_and_no_owner_safe_split_brain(self):
        sat = datetime.datetime(2026, 12, 5, 14, 0, tzinfo=datetime.timezone.utc)

        def rules_of(card):
            ctx = {"byId": {card["id"]: card}, "holds": {}, "cfg": dict(AG.DEFAULTS),
                   "now": sat.timestamp() * 1000, "today": sat.date(), "riskOnly": True,
                   "stack": "meta-dev", "taskText": "Flow: full\n# Task\nDo work.\n", "nowDt": sat}
            return {g["rule"] for g in AG.gates_of(card, ctx)}

        # Bare gate-* ID (both unstructured and risk=code) is NOT held by gate-card
        self.assertNotIn("gate-card", rules_of({"id": "gate-fp-service-deploy-redesign", "t": "Redesign fix", "s": "planned"}))
        self.assertNotIn("gate-card", rules_of({"id": "gate-fp-service-deploy-redesign", "t": "Redesign fix", "s": "planned", "risk": "code"}))
        # gate="0" / gate="false" / gate=False is NOT held by gate-card
        for falsy in (False, 0, "0", "false", "no"):
            self.assertNotIn("gate-card", rules_of({"id": "gate-fp-fix", "t": "Normal", "s": "planned", "gate": falsy}))
        # Explicit gate flag and Gate: title ARE held (including under owner_safe: no split-brain)
        self.assertIn("gate-card", rules_of({"id": "normal-id", "t": "Explicit flag", "s": "planned", "gate": True}))
        self.assertIn("gate-card", rules_of({"id": "normal-id", "t": "Gate: Owner hold", "s": "planned"}))
        self.assertIn("gate-card", rules_of({"id": "normal-id", "t": "Gate: Owner hold", "s": "planned", "risk": "code", "riskBy": "owner"}))


if __name__ == "__main__":
    unittest.main()
