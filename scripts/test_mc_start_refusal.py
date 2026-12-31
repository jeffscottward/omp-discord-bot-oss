#!/usr/bin/env python3
"""Card start-now-unreleased-ingest-profile: holds the owner's ▶️ Start press never waives (scripts/mc_start_policy.py).
The Start endpoint (mc-autogrind start_now: gates_of riskOnly) and the trace page (mc-unblock own_gates) must give the
same refusal for the same card. Run: python3 scripts/test_mc_start_refusal.py"""
import datetime
import importlib.machinery
import importlib.util
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mc_start_policy as P  # noqa: E402

# Card bwrap-elevated-profile-release-store: these tests cover the card-field rules; every card counts as having its
# host-only release record (test_mc_release_store.py covers the record itself).
import mc_release_store as _frs  # noqa: E402
_frs.is_released = lambda card, profile, home=None: True



def _load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, os.path.join(HERE, file))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


AG = _load("mc_autogrind_start_refusal", "mc-autogrind")
UB = _load("mc_unblock_start_refusal", "mc-unblock")
AG.ASKS_FILE = "/nonexistent/test-mc-start-refusal-asks.json"  # the live asks.json must not change results

SAT = datetime.datetime(2026, 11, 28, 17, 0, tzinfo=datetime.timezone.utc)  # Sat 12:00 ET: no session
TUE = datetime.datetime(2026, 11, 24, 16, 0, tzinfo=datetime.timezone.utc)  # Tue 11:00 ET: market hours
ETA = "2026-11-24T16:00:00-05:00"
Q = "https://discord.com/channels/1/2/3"

# (card, hold list, time, expected refusal class)
POLICY = [
    ({"id": "a", "risk": "ingest-install"}, [], SAT, "release"),
    ({"id": "b", "risk": "ingest-install", "autostart": "1"}, [], SAT, None),
    ({"id": "c", "risk": "ingest-install", "tags": ["autostart"]}, [], SAT, "release"),
    ({"id": "d", "risk": "service-deploy"}, [], SAT, "release"),
    ({"id": "e", "risk": "service-deploy", "autostart": "yes"}, [], SAT, None),
    ({"id": "e2", "risk": "service-deploy", "autostart": "yes"}, [], TUE, "window"),
    ({"id": "f", "risk": "service-deploy", "tags": ["autostart"]}, [], SAT, "release"),  # a tag is no release (card bwrap-elevated-profile-release-store)
    ({"id": "f2", "risk": "service-deploy", "tags": "kb, Autostart"}, [], SAT, "release"),  # a tag is no release (card bwrap-elevated-profile-release-store)
    ({"id": "f3", "risk": "service-deploy", "tags": "autostart:no"}, [], SAT, "release"),
    ({"id": "f4", "risk": "service-deploy", "tags": '["autostart"]'}, [], SAT, "release"),  # a tag is no release (card bwrap-elevated-profile-release-store)
    ({"id": "g", "risk": "code"}, [], TUE, None),
    ({"id": "h", "risk": "service-deploy", "autostart": "1"},
     [{"rule": "svc-window", "reason": "service deploy starts only after the close", "eta": ETA}], SAT, "window"),
    ({"id": "i", "window": "remotevps-deploy"}, [{"rule": "window", "reason": "waits for the remotevps-deploy window"}], SAT, "window"),
    ({"id": "i2", "window": "remotevps-deploy"}, [], TUE, "window"),
    ({"id": "j", "window": "market-closed"}, [{"rule": "window", "reason": "waits for the market-closed window"}], TUE, None),
    ({"id": "k"}, [{"rule": "owner-question", "reason": "open question (q)"}], TUE, None),
    ({"id": "l", "risk": "ingest-install"}, [{"rule": "ingest-release", "reason": "ingest install waits for a release (autostart)"}], SAT, "release"),
    ({"id": "m"}, [{"rule": "hold", "reason": "owner hold", "cut": True}], SAT, "cut"),
    ({"id": "n1", "n": "Needs an unsandboxed host run outside the job sandbox (Chief: mc-spawn --isolate off)"}, [], SAT, "isolate-off"),
    ({"id": "n2", "rigNeed": "root system unit phoneuse-hid.service and /etc/tmpfiles.d on the rig"}, [], SAT, "isolate-off"),
    ({"id": "n3", "t": "Host tick-install: install on the rig"}, [], SAT, "isolate-off"),
    ({"id": "n4"}, [{"rule": "isolate-off", "reason": "needs unsandboxed host run (Chief: mc-spawn --isolate off)"}], SAT, "isolate-off"),
]

# Cards that are no autogrind candidate (waiting/partial): the page builds their holds itself (own_gates).
CROSS = [
    ({"id": "x1", "s": "waiting", "q": Q, "risk": "service-deploy", "autostart": "1"}, TUE, "window"),
    ({"id": "x2", "s": "waiting", "q": Q, "risk": "service-deploy", "autostart": "1"}, SAT, None),
    ({"id": "x3", "s": "partial", "risk": "service-deploy", "autostart": " 1"}, SAT, None),
    ({"id": "x4", "s": "partial", "risk": "ingest-install"}, SAT, "release"),
    ({"id": "x5", "s": "waiting", "q": Q, "risk": "service-deploy"}, SAT, "release"),
    ({"id": "x6", "s": "partial", "window": "remotevps-deploy", "until": "2026-11-30T09:00:00-05:00"}, TUE, "window"),
    ({"id": "x7", "s": "partial", "window": "market-closed"}, TUE, None),
    ({"id": "x8", "s": "open", "q": Q, "risk": "code"}, TUE, None),
    ({"id": "x9", "s": "partial", "n": "Needs an unsandboxed host run outside the job sandbox (Chief: mc-spawn --isolate off)"}, SAT, "isolate-off"),
    ({"id": "x10", "s": "waiting", "q": Q, "rigNeed": "systemd system units on the rig"}, SAT, "isolate-off"),
    ({"id": "x11", "s": "waiting", "q": Q, "risk": "service-deploy", "autostart": "1", "n": "🧾 Receipt blocked: Needs host run [waits for host run outside sandbox]"}, SAT, None),
    ({"id": "x12", "s": "waiting", "q": Q, "n": "🧾 Receipt blocked: Needs host run [waits for host run outside sandbox]"}, SAT, "isolate-off"),
]


def klass(r):
    return r["class"] if r else None


def press_gates(c, when):
    ctx = {"byId": {c["id"]: c}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": when.timestamp() * 1000,
           "today": when.date(), "riskOnly": True, "stack": "meta-dev", "taskText": "", "nowDt": when}
    return AG.gates_of(c, ctx)


def page_gates(c, when):
    inp = {"kinds": AG.mc_gates.load_gate_kinds(), "gates": {"cards": {}}, "now": when.timestamp() * 1000,
           "receipts": {}, "byId": {c["id"]: c}, "cards": [c], "units": []}
    return UB.own_gates(c, inp, {})


class Policy(unittest.TestCase):
    def test_classes(self):
        for c, gates, when, want in POLICY:
            with self.subTest(card=c["id"]):
                self.assertEqual(klass(P.press_refusal(c, gates, when)), want)
                self.assertEqual(klass(P.press_refusal(c, gates, when.timestamp())), want)  # epoch seconds too

    def test_texts(self):
        rel = P.press_refusal({"id": "a", "risk": "ingest-install"}, [], SAT)
        self.assertTrue(AG.start_refusal({"id": "a", "risk": "ingest-install"}, [], SAT).startswith("release first"))
        self.assertIn("`mc field a autostart 1`", P.endpoint_text(rel, "a"))
        self.assertTrue(P.page_text(rel).startswith("🔐 Release first"))
        win = P.press_refusal({"id": "s", "risk": "service-deploy", "autostart": "1"}, [], TUE)
        for text in (P.endpoint_text(win, "s"), P.page_text(win)):
            self.assertIn(f"window opens ({ETA})", text)
        self.assertIsNone(UB.start_refusal({"id": "g", "risk": "code"}, [], SAT))
        iso = P.press_refusal({"id": "iso", "n": "Needs an unsandboxed host run (--isolate off)"}, [], SAT)
        self.assertEqual(P.page_text(iso), "⛔ needs unsandboxed host run: Chief starts it after a check.")
        self.assertEqual(P.endpoint_text(iso, "iso"), "needs unsandboxed host run: start it from Chief after a check")

    def test_page_start_block_refusal(self):
        c = {"id": "iso-card", "s": "planned", "n": "Needs an unsandboxed host run (--isolate off)"}
        inp = {
            "byId": {"iso-card": c}, "cards": [c], "receipts": {}, "gates": {"cards": {}},
            "units": [], "kinds": AG.mc_gates.load_gate_kinds(), "now": SAT.timestamp() * 1000, "gatesStale": False,
        }
        traces = UB.build_traces(inp)
        t = traces["iso-card"]
        self.assertEqual(t.get("startRefused"), "⛔ needs unsandboxed host run: Chief starts it after a check.")
        self.assertFalse(UB.startable(t))
        self.assertIn("⛔ needs unsandboxed host run: Chief starts it after a check.", UB.start_block(t))
        self.assertNotIn("▶️ Start it", UB.start_block(t))

    def test_desktop_need(self):
        """Card autogrind-desktop-job-sandbox: endpoint and page refuse a sandboxed start, also when only the task header names it."""
        chrome = "rig desktop: the owner's signed-in Chrome on omarchy-rig"
        need = f"{chrome}, drive-screen"
        head = f"# Task\nFlow: short\nHost: rig ({need})\n"
        for risk in (None, "service-deploy", "ingest-install"):
            c = {"id": "d", "s": "planned", "rigNeed": need, **({"risk": risk, "autostart": "1"} if risk else {})}
            self.assertEqual(klass(P.press_refusal(c, [], SAT)), "isolate-off", risk)
        c = {"id": "d", "s": "planned"}
        self.assertEqual(klass(P.press_refusal(c, [], SAT, task_text=head)), "isolate-off")
        self.assertIsNone(P.press_refusal(c, [], SAT, task_text="Host: rig (headless Chrome)\n"))
        # Card sandbox-relay-hold-release: the sandbox reaches the signed-in Chrome through the browser relay.
        self.assertIsNone(P.press_refusal({**c, "rigNeed": chrome}, [], SAT, task_text=f"Host: rig ({chrome})\n"))
        window = [{"rule": "svc-window", "reason": "service deploy starts only after close", "eta": ETA}]
        svc = {"id": "s", "risk": "service-deploy", "autostart": "1"}
        self.assertEqual(P.armable(window, svc, now=TUE), [])
        self.assertIsNone(P.armable(window, svc, task_text=head, now=TUE))
        self.assertEqual(P.armable(window, svc, task_text=f"Host: rig ({chrome})\n", now=TUE), [])
        with mock.patch.object(UB, "_task_head", lambda card, lines=20: head):
            self.assertIn("isolate-off", {g["rule"] for g in page_gates({"id": "p", "s": "partial"}, SAT)})
        for text in ("", f"Host: rig ({chrome})\n"):
            with mock.patch.object(UB, "_task_head", lambda card, lines=20: text):
                self.assertNotIn("isolate-off", {g["rule"] for g in page_gates({"id": "p", "s": "partial"}, SAT)})

    def test_same_tag_reading_as_autogrind(self):
        for tg in (["autostart"], [" Autostart "], "kb autostart", "autostart:no", "no_autostart", '["kb","autostart"]', None, ""):
            with self.subTest(tags=tg):
                self.assertEqual([t.lower() for t in AG.tags({"tags": tg})], [t.lower() for t in P.card_tags({"tags": tg})])

    def test_rules_have_kinds(self):
        rules = AG.mc_gates.load_gate_kinds()["rules"]
        for rid in [*P.START_REFUSE_RULES, "window"]:
            self.assertIn(rid, rules)


class PageMatchesPress(unittest.TestCase):
    def test_same_refusal(self):
        for c, when, want in CROSS:
            with self.subTest(card=c["id"]):
                press = P.press_refusal(c, press_gates(c, when), when)
                page = P.press_refusal(c, page_gates(c, when), when)
                self.assertEqual(klass(press), want)
                self.assertEqual(page, press)  # same class, reason and eta: the page says what the press answers

    def test_cut_only_when_holds_remain(self):
        c = {"id": "y", "s": "waiting", "q": Q, "action": "pick", "risk": "ingest-install"}
        full = press_gates(c, SAT)
        self.assertFalse(any(g.get("cut") for g in full))
        ctx = {"byId": {"y": c}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": SAT.timestamp() * 1000, "today": SAT.date(),
               "riskOnly": True, "stack": "meta-dev", "taskText": "", "nowDt": SAT}
        self.assertFalse(any(g.get("cut") for g in AG.gates_of(c, ctx, max_iter=len(full))))  # exactly as many holds
        self.assertGreaterEqual(len(full), 3)
        self.assertTrue(AG.gates_of(c, ctx, max_iter=len(full) - 1)[-1].get("cut"))



class OwnerSafeAndParity(unittest.TestCase):
    """Card start-it-button-gate-parity: risk=code + riskBy=owner skips prose-regex FPs while keeping structural
    rails, and card_gates() covers all START_NOW_STATES so mc-unblock and start_now() always agree."""

    FP_TASK = (
        "Flow: full\n# Fix autogrind false positives\n"
        'Handle "Vertex exec node: signed arm" and "deploy-status-v2-alert.sh exec-node" in docs.\n'
    )

    def test_owner_code_risk_skips_prose_regex_fps(self):
        c = {"id": "gate-fp-synthetic-redesign", "t": "Redesign autogrind FP fix for service deploys",
             "s": "partial", "risk": "code", "riskBy": "owner", "stack": "meta-dev"}
        for ro in (True, False):
            ctx = {"byId": {c["id"]: c}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": SAT.timestamp() * 1000,
                   "today": SAT.date(), "riskOnly": ro, "stack": "meta-dev", "taskText": self.FP_TASK, "nowDt": SAT}
            gs = AG.gates_of(c, ctx)
            self.assertEqual(P.hard_gates(gs), [], f"riskOnly={ro}: unexpected hard gates {gs}")
            self.assertIsNone(P.press_refusal(c, gs, SAT))

    def test_agent_code_risk_still_fails_closed(self):
        c = {"id": "gate-fp-synthetic-redesign", "t": "Redesign autogrind FP fix for service deploys",
             "s": "partial", "risk": "code", "riskBy": "agent", "stack": "meta-dev"}
        ctx = {"byId": {c["id"]: c}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": SAT.timestamp() * 1000,
               "today": SAT.date(), "riskOnly": True, "stack": "meta-dev", "taskText": self.FP_TASK, "nowDt": SAT}
        gs = AG.gates_of(c, ctx)
        rules = {g["rule"] for g in gs}
        self.assertIn("arming", rules)
        self.assertIn("engine-deploy", rules)

    def test_owner_code_risk_keeps_explicit_deploy_header_rail(self):
        c = {"id": "gate-fp-synthetic-redesign", "t": "Redesign autogrind FP fix",
             "s": "partial", "risk": "code", "riskBy": "owner", "stack": "meta-dev"}
        task = "Flow: full\nDeploy: exec-node\n# Task\n"
        ctx = {"byId": {c["id"]: c}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": SAT.timestamp() * 1000,
               "today": SAT.date(), "riskOnly": True, "stack": "meta-dev", "taskText": task, "nowDt": SAT}
        gs = AG.gates_of(c, ctx)
        self.assertIn("engine-deploy", {g["rule"] for g in P.hard_gates(gs)})

    def test_card_gates_includes_non_candidate_start_now_states(self):
        c = {"id": "partial-with-hard-gate", "t": "Deploy exec-node now", "s": "partial", "stack": "meta-dev"}
        ctx = {"byId": {c["id"]: c}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": SAT.timestamp() * 1000,
               "today": SAT.date(), "stackOf": lambda x: x.get("stack", "meta-dev"), "receipts": {}, "waits": {},
               "nowDt": SAT}
        cg = AG.card_gates([c], ctx, [], [])
        self.assertIn("partial-with-hard-gate", cg)
        self.assertIn("engine-deploy", {g["rule"] for g in P.hard_gates(cg["partial-with-hard-gate"]["gates"])})

    def test_owner_code_risk_keeps_explicit_gate_field(self):
        c = {"id": "gate-fp-synthetic-redesign", "t": "Explicit gate card", "s": "partial",
             "risk": "code", "riskBy": "owner", "gate": True, "stack": "meta-dev"}
        ctx = {"byId": {c["id"]: c}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": SAT.timestamp() * 1000,
               "today": SAT.date(), "riskOnly": True, "stack": "meta-dev", "taskText": self.FP_TASK, "nowDt": SAT}
        gs = AG.gates_of(c, ctx)
        self.assertIn("gate-card", {g["rule"] for g in gs})

    def test_owner_code_risk_not_active_when_task_is_service_deploy(self):
        c = {"id": "gate-fp-synthetic-redesign", "t": "Service deploy card", "s": "partial",
             "risk": "code", "riskBy": "owner", "autostart": "1", "stack": "meta-dev"}
        task = "Flow: full\nRisk: service-deploy\n" + self.FP_TASK
        ctx = {"byId": {c["id"]: c}, "holds": {}, "cfg": dict(AG.DEFAULTS), "now": SAT.timestamp() * 1000,
               "today": SAT.date(), "riskOnly": True, "stack": "meta-dev", "taskText": task, "nowDt": SAT}
        gs = AG.gates_of(c, ctx)
        rules = {g["rule"] for g in gs}
        self.assertIn("arming", rules)
        self.assertIn("engine-deploy", rules)

    def test_unblock_keeps_receipt_isolate_off_for_non_candidate_partial(self):
        c = {"id": "partial-iso-off", "t": "Fix host unit", "s": "partial", "stack": "meta-dev"}
        rec = {"card": "partial-iso-off", "result": "blocked", "summary": "needs mc-spawn --isolate off"}
        inp = {"kinds": AG.mc_gates.load_gate_kinds(),
               "gates": {"cards": {"partial-iso-off": {"stack": "meta-dev", "s": "partial", "candidate": False, "start": False, "gates": [], "wait": None}}},
               "now": SAT.timestamp() * 1000, "receipts": {"partial-iso-off": rec}, "byId": {c["id"]: c}, "cards": [c], "units": []}
        gs = UB.own_gates(c, inp, {})
        self.assertIn("isolate-off", {g["rule"] for g in gs})

    def test_trading_risk_of_a_example_org_card(self):  # card gr-no-trading-gates: the page and the endpoint agree
        for risk, stack, held in (("arming", "example-org", False), ("arming", "vertex", True), ("money", "example-org", True), ("destructive", "example-org", True)):
            with self.subTest(risk=risk, stack=stack):
                c = {"id": "card-x", "t": "Fix the form", "s": "waiting", "stack": stack, "risk": risk}
                self.assertEqual("risk-declared" in {g["rule"] for g in page_gates(c, SAT)}, held)

if __name__ == "__main__":
    unittest.main()
