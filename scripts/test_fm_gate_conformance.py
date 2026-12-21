"""Conformance of the hold table with the real scheduler rules (card flow-unblock-engine, owner 2026-11-26).

config/gate-kinds.json drives scripts/fm-unblock (trace verdicts) and src/machines/card-start.machine.ts (model-based
tests). This test ties the table to scripts/fm-autogrind:
- every rule id at a `_gate(ctx, "<id>")` site in skip_reason/after_risk is in the table, and every scheduler rule in the
  table has a site (no silent drift either way);
- an independent list of owner-gate rules (AGENTS.md six owner gates, owner questions/holds, trading safety rules) maps
  only to kinds that the owner clears: a table edit cannot turn an owner gate into a self-clearing hold;
- synthetic cards run through the real skip_reason/gates_of fire the expected rule ids and kinds.
"""
import datetime
import importlib.machinery
import importlib.util
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_gates  # noqa: E402


def load_autogrind():
    loader = importlib.machinery.SourceFileLoader("fm_autogrind_conf", os.path.join(HERE, "fm-autogrind"))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


AG = load_autogrind()
TABLE = fm_gates.load_gate_kinds()
SRC = "\n".join(
    open(os.path.join(HERE, f), encoding="utf-8").read()
    for f in ("fm-autogrind", "fm_autogrind_rules.py")
)
# Rule ids that are not skip_reason sites: pick() waits, run stops, fm-unblock (receipts, gate units, bad states).
NOT_SITES = {"slot", "budget", "lane", "repo", "receipt-ci", "missing-blocker",
             "unit-trading-days", "unit-market-closed", "unit-date", "unit-unknown"}
OWNER_ONLY = {"owner-field", "owner-action", "owner-question", "hold", "pause-gate", "paused", "owner-manual",
              "owner-input", "park-gate", "skip-stack", "kb", "svc-release", "ingest-release", "risk-conflict", "gate-card",
              "trading-stack", "risk-declared", "arming", "engine-deploy", "secrets", "destructive"}


class Table(unittest.TestCase):
    def test_sites_and_table_agree(self):
        sites = set(re.findall(r'_gate\(ctx, "([a-z-]+)"\)', SRC))
        sites |= {"window", "until", "qvps-in-code"}  # sites that compute the id in an expression
        self.assertEqual(sites - set(TABLE["rules"]), set(), "rule ids in fm-autogrind missing from config/gate-kinds.json")
        self.assertEqual(set(TABLE["rules"]) - sites - NOT_SITES, set(), "table rules with no fm-autogrind site")

    def test_owner_gates_never_clear_by_themselves(self):
        for rid in OWNER_ONLY:
            kind, clears = fm_gates.gate_kind(rid, TABLE)
            self.assertEqual(clears, "owner", f"{rid} -> {kind} clears {clears}")

    def test_dangerous_risks_need_the_owner(self):
        """Never-auto set from the scheduler itself (fm_gates.DANGEROUS), not from the table (review DS8 C3)."""
        for risk in fm_gates.DANGEROUS:
            c = {"id": "c1", "s": "planned", "t": "Fix the flaky retry test in the job queue", "n": "x" * 50, "risk": risk}
            ctx = {"byId": {}, "holds": set(), "cfg": {}, "now": 0, "recent": {}, "queued": set(), "tries": {},
                   "progress": {}, "receipts": {}, "today": datetime.date(2026, 11, 26), "stack": "infra", "taskText": ""}
            g = AG.gates_of(c, ctx)
            self.assertTrue(g, risk)
            self.assertEqual(g[0]["clears"], "owner", f"risk {risk}: {g[0]}")

    def test_unknown_rule_is_stuck(self):
        self.assertEqual(fm_gates.gate_kind("not-a-rule", TABLE), ("stuck", "heal"))
        self.assertEqual(fm_gates.gate_kind("arming", {"kinds": {}, "rules": {}}), ("stuck", "heal"))


class RealRules(unittest.TestCase):
    def ctx(self, **kw):
        by = {"done-card": {"id": "done-card", "s": "done"}, "open-card": {"id": "open-card", "s": "planned"}}
        return {"byId": by, "holds": set(), "cfg": {"maxTries": 2, "retryHours": 24}, "now": 10 * 86400_000,
                "recent": {}, "freeze": None, "queued": set(), "tries": {}, "progress": {}, "receipts": {},
                "today": datetime.date(2026, 11, 26), "stack": "infra", "taskText": "", **kw}

    def card(self, **kw):
        return {"id": "c1", "s": "planned", "t": "Fix the flaky retry test in the job queue", "n": "x" * 50, **kw}

    def rules(self, c, **kw):
        return [(g["rule"], g["kind"]) for g in AG.gates_of(c, self.ctx(**kw))]

    def test_expected_rules(self):
        self.assertEqual(self.rules(self.card(owner="1"))[:1], [("owner-field", "owner")])
        self.assertEqual(self.rules(self.card(risk="orders"))[:1], [("risk-declared", "unsafe")])
        self.assertEqual(self.rules(self.card(blockedBy="open-card"))[:1], [("blocked-by", "card")])
        self.assertEqual(self.rules(self.card(blockedBy="done-card")), [])
        self.assertEqual(self.rules(self.card(until="2099-01-01"))[:1], [("until", "date")])
        self.assertEqual(self.rules(self.card(window="market-closed"), now=1796052000000)[:1], [("window", "market-closed")])  # Mon 11-30 10:20 ET
        self.assertEqual(self.rules(self.card(q="https://discord.com/channels/1/2/3"))[:1], [("owner-question", "owner")])

    def test_peel_lists_hidden_holds(self):
        got = self.rules(self.card(owner="1", blockedBy="open-card", risk="secrets"))
        self.assertEqual([r for r, _ in got][:3], ["owner-field", "blocked-by", "risk-declared"])

    def test_peel_never_changes_the_start_decision(self):
        for kw in ({}, {"owner": "1"}, {"risk": "arming"}, {"blockedBy": "open-card"}, {"until": "2099-01-01"}):
            c = self.card(**kw)
            self.assertEqual(AG.skip_reason(c, self.ctx()), AG.skip_reason(c, {**self.ctx(), "waive": frozenset()}))
            gl = AG.gates_of(c, self.ctx())
            self.assertEqual(gl[0]["reason"] if gl else None, AG.skip_reason(c, self.ctx()))

    def test_vertex_only_blocks_live_arm_parity(self):
        # Card autogrind-vertex-only-block-live-arm: regular Vertex card (even with #trading tag) has no holds;
        # live armed-switch toggle on vertex/vertex-ui produces ("arming", "unsafe") with owner clears.
        safe = self.card(t="Vertex charts: restyle order-flow charts and armed status badge",
                         n="UI polish for charts and open orders table", stack="vertex", tags=["vertex", "trading"])
        self.assertEqual(self.rules(safe, stack="vertex"), [])
        arm = self.card(t="Toggle the live armed switch on Vertex",
                        n="Flip live armed switch to on after check", stack="vertex-ui")
        gl = AG.gates_of(arm, self.ctx(stack="vertex-ui"))
        self.assertEqual([(g["rule"], g["kind"]) for g in gl][:1], [("arming", "unsafe")])
        self.assertEqual(gl[0]["clears"], "owner")


if __name__ == "__main__":
    unittest.main()
