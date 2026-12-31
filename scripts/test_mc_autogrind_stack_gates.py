#!/usr/bin/env python3
"""Card gr-no-trading-gates (owner 2026-12-31): the trading gates are not for Example Org work. The texts are those of the real
cards that were held. Every other gate, and every trading or Vertex card with the same text, holds as before."""
import datetime
import importlib.machinery
import importlib.util
import os
import pathlib
import sys
import tempfile
import time
import unittest
import unittest.mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
_loader = importlib.machinery.SourceFileLoader("mc_autogrind", str(ROOT / "scripts" / "mc-autogrind"))
_spec = importlib.util.spec_from_loader("mc_autogrind", _loader)
AG = importlib.util.module_from_spec(_spec)
_loader.exec_module(AG)
import mc_gates  # noqa: E402
import mc_pr_owners  # noqa: E402
import mc_start_policy  # noqa: E402

TRADING = {"arming", "engine-deploy", "trading-stack"}
OS = os.path.expanduser("~/Github/example-org/os")
FORM = {"id": "gr-site-delete-my-data", "t": "Delete my data: keep call basics 5 years, then go live", "stack": "example-org",
        "repo": OS, "n": "The call basics are kept for 5 years (PR 333, merged). The form is a draft.",
        "task": "Flow: full\nRepo: ~/Github/example-org/os\n\n## Steps\n1. Merge the form, then go live.\n\n## Acceptance check\n- The form answers.\n"}
BACK = {"id": "gr-ai-calls-back", "t": "Example Org: Mitch makes the promised callbacks and the first call to a new lead by himself",
        "stack": "example-org", "risk": "code", "n": "",
        "task": "Flow: full\n\n## Limits (hard)\n- Ship it switched OFF. Place no real or test call and send no text: test calls are paused until "
                "Retell approves the company\n  name (card gr-voice-go-live, next check 5 Jan). Turning it on is a later owner step.\n\n"
                "## Acceptance check\n- With the switch off nothing is dialled.\n"}
CONSENT = {"id": "gr-ai-call-consent-go-live", "t": "Example Org: get the form for calls from Mitch ready", "stack": "example-org", "autostart": "1",
           "n": "Switch stays off until the test calls. Task: tasks/gr-ai-call-consent-go-live.md",
           "task": "Flow: full\nRepo: ~/Github/example-org/os\n\n## Steps\n1. Do the lines of \"Before it goes live\" that need no phone call.\n\n"
                   "## Acceptance check\n- The live form is still off.\n"}
CHAT = {"id": "gr-chat-buyer-list-live-check", "t": "Example Org: ask the live admin chat for the buyers without contact", "stack": "example-org",
        "s": "backlog", "task": "", "n": "PR 384 is on main and goes live with main CI run 52912205620 or a later one: check that first. "
        "Parked until then."}
REAL = (FORM, BACK, CONSENT)


class Base(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        p = unittest.mock.patch.object(AG, "MCDIR", d.name)  # no task file of the real tracker
        p.start()
        self.addCleanup(p.stop)

    def rules(self, card, **over):
        """[rule id] of every hold on the card, with the real autogrind code."""
        c = {"s": "planned", **card, **over}
        text = c.pop("task")
        now = time.time()
        ctx = {"byId": {}, "holds": set(), "cfg": dict(AG.DEFAULTS), "now": now * 1000, "today": datetime.date.today(), "recent": {},
               "freeze": None, "queued": set(), "budget": 2, "stack": c.get("stack"), "taskText": text, "receipts": {}}
        self.gates = AG.gates_of(c, ctx)
        return [g["rule"] for g in self.gates]

    def trading(self, card, **over):
        return [r for r in self.rules(card, **over) if r in TRADING]


class TestExampleOrgIsNoTrading(Base):
    def test_real_cards_have_no_trading_hold(self):
        for card in (*REAL, CHAT):
            with self.subTest(card["id"]):
                self.assertEqual(self.trading(card), [])
                self.assertNotIn("park-gate", self.rules(card))

    def test_same_text_in_a_trading_or_vertex_card_holds(self):
        for stack in ("trading", "vertex", "vertex-ui"):
            for card in REAL:
                with self.subTest(stack=stack, card=card["id"]):
                    text = card["task"] + "\n1. Arm the engine and place the live orders for Example Org.\n"
                    self.assertTrue(self.trading(card, stack=stack, task=text))
        self.assertEqual(self.trading(FORM, stack="trading"), ["trading-stack", "arming", "engine-deploy"])

    def test_same_text_in_another_stack_holds(self):
        for card in REAL:
            with self.subTest(card["id"]):
                self.assertEqual(self.trading(card, id="mail-form", stack="infra", repo=None, task=card["task"].replace("Repo:", "Site:")), ["arming"])

    def test_engine_words(self):
        step = "Flow: full\n\n## Steps\n1. Restart the trading engine.\n\n## Acceptance check\n- ok\n"
        self.assertEqual(self.trading(FORM, task=step), [])
        self.assertIn("engine-deploy", self.trading(FORM, task=step, id="mail-form", stack="infra", repo=None))

    def test_a_card_that_names_remotevps_keeps_the_engine_gate(self):  # that server runs the live trading engines
        for over in ({}, {"risk": "code"}, {"risk": "engine-deploy"}):
            for body in ("Deploy: RemoteVPS\n", "\n1. Deploy the new webhook service to RemoteVPS and restart it.\n", "\n1. Restart the exec-node on RemoteVPS.\n",
                         "Deploy: nautilus on RemoteVPS\n", '\n1. Run "ssh remotevps" and restart the exec-node.\n', f"\n1. Restart the exec-node on {'Quant'} VPS.\n",
                         "\n1. Roll the new worker build out on RemoteVPS.\n"):
                with self.subTest(over=over, body=body):
                    card = {**FORM, "t": "Webhook service", **over, "task": f"Flow: full\n{body}\n## Acceptance check\n- ok\n"}
                    self.rules(card)
                    new = [(g["rule"], g["kind"]) for g in self.gates]
                    with unittest.mock.patch.object(mc_gates, "is_example_org", lambda *a, **k: False):
                        self.rules(card)
                    self.assertEqual(new, [(g["rule"], g["kind"]) for g in self.gates])
        self.assertIsNone(mc_start_policy.approvable([], {**FORM, "risk": "engine-deploy"}, "Install the worker on RemoteVPS."))
        step = "Flow: full\n\n1. Restart the exec-node.\n\n## Acceptance check\n- ok\n"
        for over in ({"rigNeed": "ssh remotevps"}, {"id": "gr-remotevps-worker"}, {"tags": ["remotevps"]}, {"host": "rig (ssh remotevps)"}, {"boat": "off (RemoteVPS ssh)"},
                     {"host": "remotevps", "risk": "engine-deploy"}, {"n": "Steps left.\nvertex-web restart."}, {"window": "remotevps-deploy"}):
            with self.subTest(over):
                self.assertIn("engine-deploy", self.rules(FORM, **over, task=step))

    def test_declared_trading_risk(self):
        for risk in ("orders", "arming", "engine-deploy", "risk-settings"):
            with self.subTest(risk):
                self.assertNotIn("risk-declared", self.rules(FORM, risk=risk))
                self.assertIn("risk-declared", self.rules(FORM, risk=risk, stack="vertex"))
                # a second risk on the task line is not hidden behind it
                self.assertIn("risk-declared", self.rules(FORM, risk=risk, task="Flow: full\nRisk: destructive\n\n## Acceptance check\n- ok\n"))
                for other, want in (("service-deploy", "svc-release"), ("ingest-install", "ingest-release"), ("kb-build", "kb")):
                    line = "Flow: full\nRisk: %s\n\n## Acceptance check\n- ok\n"
                    self.assertIn(want, self.rules(FORM, risk=risk, task=line % other))
                    self.assertIn(want, self.rules(FORM, risk=other, task=line % risk))


class TestOtherGatesStay(Base):
    def test_destructive_secrets_and_paid_cost(self):
        for want, over in (("destructive", {"task": FORM["task"] + "\n2. Wipe the production database.\n"}),
                           ("secrets", {"task": FORM["task"] + "\n2. Rotate the API keys of Retell.\n"}),
                           ("secrets", {"tags": ["api-keys"]}),
                           ("risk-declared", {"risk": "paid-cost"}), ("risk-declared", {"risk": "money"}),
                           ("risk-declared", {"risk": "secrets"}), ("risk-declared", {"risk": "destructive"}),
                           ("owner-manual", {"tags": ["owner-manual"]}), ("blocked-by", {"blockedBy": ["gr-voice-go-live"]}),
                           ("until", {"until": "2099-01-05T10:00:00-05:00"})):
            with self.subTest(over):
                self.assertIn(want, self.rules(FORM, **over))

    def test_park_note(self):
        for note, want in (("Parked: new paid plan of Retell first.", "new paid costs"),
                           ("Parked: then run it with real money.", "money movement"),
                           ("Parked: go live with the texts to all sellers.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live with the\ncalls to every seller.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live. The agent then calls every lead.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live with Mitch phoning every seller.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live with the voice agent.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live, then every seller is called back.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live with emailing all sellers.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live. Every seller gets texted.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live with the outbound agent to all leads.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: go live with WhatsApp messages or robocalls.", mc_gates.PUBLIC_CONTACT_LABEL),
                           ("Parked: the agent goes live and calls new leads.", mc_gates.PUBLIC_CONTACT_LABEL)):
            with self.subTest(note):
                self.assertIn("park-gate", self.rules(CHAT, n=note))
                self.assertIn(want, next(g["reason"] for g in self.gates if g["rule"] == "park-gate"))

    def test_approval_without_a_menu_never_covers_go_live(self):
        with unittest.mock.patch.object(mc_gates, "gate_auto_approved", lambda *a, **k: True):
            card = {"autoApproved": "2026-12-30", "autostart": "1"}
            self.assertIn("owner-input", self.rules(FORM, **card))
            self.assertEqual([r for r in self.rules(FORM, **card) if r in TRADING], [])
            hard = self.rules(FORM, **card, task="Flow: full\n\n1. Go live, then run the payout with real money.\n\n## Acceptance check\n- ok\n", t="Payout")
            self.assertIn("risk-declared", hard)
            self.assertNotIn("owner-input", self.rules(FORM, **card, t="Fix the page title", task="Flow: full\n\n## Acceptance check\n- ok\n"))


class TestWhichCards(unittest.TestCase):
    def test_example_org(self):
        for it in ({"stack": "example-org"}, {"area": "example-org"}, {"id": "gr-x", "stack": "meta-dev"}, {"id": "example-org-x"}, {"id": "a", "repo": OS},
                   {"id": "a", "repo": "https://github.com/ExampleOrgAltAI/example-org-os"}, {"id": "a", "repo": "~/Github/example-org/docs"},
                   {"id": "a", "repo": "git@github.com:ExampleOrgAltAI/os.git"}, {"id": "a", "repo": "~/Github/example-org"}):
            with self.subTest(it):
                self.assertTrue(mc_gates.is_example_org(it))
        self.assertTrue(mc_gates.is_example_org({"id": "a"}, "Flow: full\nRepo: ~/Github/example-org/os\n"))
        self.assertTrue(mc_gates.is_example_org({"id": "a"}, stack="example-org"))

    def test_org_names_are_those_of_mc_pr_owners(self):
        for org in (mc_pr_owners.EXAMPLE_ORG_GITHUB_ORG, mc_pr_owners.EXAMPLE_ORG_GITLAB_GROUP):
            self.assertTrue(mc_gates.is_example_org({"id": "a", "repo": f"https://x/{org}/os"}))

    def test_not_example_org(self):
        gr = {"id": "gr-x", "stack": "example-org"}
        for it in ({}, {"id": "a", "t": "Example Org", "n": "example-org gr-x"}, {"id": "grid-x"}, {"id": "a-gr-x"}, {**gr, "stack": "trading"},
                   {**gr, "stack": "vertex-ui"}, {**gr, "area": "vertex:web"}, {**gr, "tags": ["Trading"]}, {**gr, "tags": '["vertex"]'}, {**gr, "id": "vertex-x"},
                   {**gr, "id": "gr-vertex-orders"}, {**gr, "tags": ["orders"]}, {**gr, "repo": "~/Github/trading"}, {**gr, "repo": "owner/trading-bot"},
                   {"id": "a", "repo": ["~/Github/openbb", OS]}, {"id": "a", "repo": "~/Github/tools/omp"},
                   {**gr, "repo": "~/Github/trading/vertex-research-public"}, {**gr, "cwd": "/home/x/Github/trading/a"}):
            with self.subTest(it):
                self.assertFalse(mc_gates.is_example_org(it))
        for line in ("Repo: ~/Github/trading/a\n", "- Repo: ~/Github/trading/a\n", "\n" * 30 + "**Repo:** ~/Github/trading\n", "Repo: ~/Github/example-org/os\nRepo: ~/Github/vertex\n"):
            with self.subTest(line):
                self.assertFalse(mc_gates.is_example_org(gr, line))
        self.assertFalse(mc_gates.is_example_org({"id": "a"}, "Repo: ~/Github/tools/omp (used by example-org/os)\n"))
        self.assertFalse(mc_gates.is_example_org(gr, stack="trading"))


class TestMenusAndStart(unittest.TestCase):
    def test_start_policy(self):
        gr, vx = {"id": "gr-x", "stack": "example-org", "risk": "arming"}, {"id": "vx", "stack": "vertex", "risk": "arming"}
        self.assertEqual(mc_start_policy.approvable([], gr), [])
        self.assertIsNone(mc_start_policy.approvable([], vx))
        self.assertIsNone(mc_start_policy.approvable([], {**gr, "risk": "money"}))
        self.assertIsNone(mc_start_policy.approvable([], gr, "Risk: money\n"))

    def test_menu_label(self):
        gr = {"id": "gr-x", "stack": "example-org", "t": "Form", "n": "needs owner approval: go live"}
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(mc_gates.card_gate_label("live-orders", gr, d), "a Example Org go-live step")
            self.assertEqual(mc_gates.card_gate_label("paid-cost", gr, d), mc_gates.GATE_LABEL["paid-cost"])
            self.assertEqual(mc_gates.card_gate_label("live-orders", {**gr, "stack": "vertex"}, d), mc_gates.GATE_LABEL["live-orders"])

    def test_brief_keeps_the_public_contact_tap(self):
        with tempfile.TemporaryDirectory() as d, unittest.mock.patch.object(AG, "MCDIR", d):
            os.makedirs(os.path.join(d, "tasks"))
            for c, want in ((FORM, True), ({**FORM, "id": "mail-form", "stack": "infra", "repo": None}, False)):
                p = AG.write_brief({"s": "planned", **c, "task": None}, c["stack"], "tasks/x.md", "Flow: full\n")
                self.assertEqual("to the public is the owner's tap" in pathlib.Path(p).read_text(encoding="utf-8"), want)


if __name__ == "__main__":
    unittest.main()
