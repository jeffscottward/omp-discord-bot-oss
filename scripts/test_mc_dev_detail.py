#!/usr/bin/env python3
"""Card ask-no-developer-detail (owner 2026-12-29): a rig step that only cleans up test leftovers or runs tests gets a decided
line with Reverse and no menu; every hard gate and every unknown case still gets the menu. The data is card
gr-e2e-messages-cleanup as it was when the second menu went out. test/decider/dev-detail.test.ts reads the same fixture."""
import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import types
import unittest
import urllib.error
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mc_dev_detail as dev  # noqa: E402
import mc_releasable as rel  # noqa: E402


def _load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, os.path.join(HERE, path))
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(mod)
    return mod


AUDIT = _load("mc_audit_dev_detail", "mc-audit")
with open(os.path.join(HERE, "..", "test", "fixtures", "dev-detail.json"), encoding="utf-8") as _f:
    CASES = json.load(_f)
CID, NOW = "gr-e2e-messages-cleanup", 1798522585000
SRC = "https://discord.com/channels/1/2/1450000001690304512"
TITLE = "Example Org: remove the test files and container of the text-chat test"
NOTE = CASES["developerDetail"][1]
RECEIPT = CASES["developerDetail"][4].split("\n")[1]
HOLD = {"rule": "isolate-off", "kind": "fix", "clears": "agent", "reason": "needs unsandboxed host run (Chief: mc-spawn --isolate off)",
        "matched": "Owner approved one run «outside the sandbox» for ~/.config/example-org/e2e"}
CARD = {"id": CID, "t": TITLE, "s": "partial", "stack": "example-org", "area": "example-org", "tags": ["example-org", "e2e"], "src": SRC, "cts": NOW - 3600_000,
        "n": f"🧾 Receipt blocked (12-29 00:36, pane wB:p5AM): {RECEIPT} [waits for host run outside sandbox]"}
GATES = {
    "money": "Pay the invoice of the vendor.", "orders": "Place an order for 2 contracts.", "arming": "Arm the engine.",
    "risk settings": "Raise the daily loss limit.", "keys": "Rotate the API key.", "access": "Grant access to the vault.",
    "real data": "Delete the customer database.", "repos": "Delete the repo example-org-os.", "cost": "Buy a paid plan for $20.",
    "harness": "Edit ~/.omp/agent/AGENTS.md.", "root": "It needs root access.", "unknown": "Install the new bridge.",
}


class DevDetail(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(os.environ, {k: self.tmp.name for k in ("MC_BOT_STATE_DIR", "MC_DIR", "MC_SPAWN_STATE", "MC_RELEASABLE_VISUAL_DIR")})
        env.start()
        self.addCleanup(env.stop)
        for d in ("tasks", "receipts"):
            os.makedirs(os.path.join(self.tmp.name, d))
        self.receipt()
        self.task(NOTE)
        self.asks()

    def write(self, name, text):
        with open(os.path.join(self.tmp.name, name), "w", encoding="utf-8") as f:
            f.write(text)

    def receipt(self, summary=RECEIPT, ms=NOW - 100_000):
        self.write(f"receipts/{CID}.json", json.dumps({"card": CID, "result": "blocked", "summary": summary, "tsMs": ms}))

    def asks(self, *closed):
        self.write("asks.json", json.dumps({"sets": [], "closed": list(closed)}))

    def decided(self, *entries):
        d = rel.dev_decided(CARD)
        self.write("decisions.jsonl", "".join(json.dumps({"id": f"d-{i}", "channelId": "7", "card": CID, "kind": "agent", "question": d["question"], "sources": d["sources"], "messageId": f"9{i}", **e}) + "\n"
                                               for i, e in enumerate(entries)))

    def task(self, note, title=TITLE):
        """The task file as mc-autogrind writes it."""
        import mc_autogrind_repo as repo
        deps = types.SimpleNamespace(MCDIR=self.tmp.name, OWNER_RULE=SRC)
        with mock.patch.object(repo, "_call", side_effect=lambda _d, name, _fn, *a: {
                "card_rig_host": "rig (rig files: ~/.config/example-org/e2e/messages.env, ~/.config)", "card_rig_files_only": False, "card_flow": "full",
                "link_lines": [f"- Owner request (src): {SRC}"]}.get(name)):
            repo.write_task_from_card({**CARD, "t": title, "n": note}, deps=deps)

    def due(self, card=CARD, gates=(HOLD,), now=NOW):
        led = {}
        out = rel.releasable_menu_due([dict(card)], [], [], {CID: {"gates": [dict(g) for g in gates]}}, {}, led, now)
        return out, led

    def post(self, due, reply, led=None):
        """(bodies sent to /post, results) of ask_releasable; `reply` is the bot's answer to a decided line."""
        sent = []

        def opener(req, timeout=0):
            body = json.loads(req.data)
            sent.append(body)
            if "decided" in body and isinstance(reply, Exception):
                raise reply
            r = reply if "decided" in body else {"ok": True, "asks": [{"questions": [{"id": "x", "url": "https://discord.com/channels/1/2/3"}]}]}
            return mock.MagicMock(__enter__=lambda _s: io.BytesIO(json.dumps(r).encode()))
        with mock.patch.object(rel, "_safe_mc", return_value=mock.Mock(returncode=0)), mock.patch.object(rel, "render_releasable_infographic", return_value=None):
            res = rel.ask_releasable(due, {} if led is None else led, opener=opener, now_ms_fn=lambda: NOW)
        return sent, res

    def test_both_word_readers_agree(self):
        for t in CASES["developerDetail"]:
            self.assertTrue(dev.is_dev_detail(t), t)
        for t in CASES["ownerQuestion"]:
            self.assertFalse(dev.is_dev_detail(t), t)

    def test_the_cleanup_gets_a_decided_line_and_no_menu(self):
        for card in (CARD, {**CARD, "s": "planned", "n": NOTE}):
            due, _ = self.due(card)
            self.assertTrue(due[0][0]["devDetail"])
            sent, res = self.post(due, {"ok": True, "url": "https://discord.com/channels/1/7/90"})
            self.assertEqual([sorted(b) for b in sent], [["card", "channel", "decided"]])
            self.assertEqual(res, [])
            self.assertEqual(sent[0]["decided"]["options"], ["Release: start it", "Keep it parked", "Drop the card"])
            self.assertIn(TITLE, sent[0]["decided"]["question"])
            self.assertNotIn("needs your yes", sent[0]["decided"]["question"])

    def test_a_chrome_or_desktop_need_always_goes_to_the_owner(self):
        """Card autogrind-desktop-job-sandbox: an earlier rule can hide this need behind the general hold text."""
        for field, val in (("boat", "off (the owner's signed-in Chrome)"), ("host", "rig (the owner's signed-in Chrome)"), ("rigNeed", "desktop, rig files")):
            card = {**CARD, field: val}
            self.assertFalse(self.due(card)[0][0][0].get("devDetail"), field)
            self.assertIn("it needs the signed-in Chrome or the desktop", rel.releasable_ask_payload(*self.due(card)[0][0])[1]["questions"][0]["question"])

    def test_the_decided_line_sends_the_card_to_chief_once(self):
        self.decided({"at": NOW - 1000})
        out, led = self.due()
        url = "https://discord.com/channels/1/7/90"
        self.assertEqual((out, led[CID]["approvedUrl"]), ([], url))
        ctx = {"now": NOW / 1000 + 60, "jobs": [], "item_jobs": {}, "item_units": {}, "services": [], "holds": {}, "spawnq": {}, "boot_id": "x", "boot_age": 9e9,
               "skipheal": led, "receipts": {}}
        found = [f for f in AUDIT.audit([dict(CARD)], ctx) if f["id"] == CID]
        self.assertEqual([(f["kind"], f["fix"]) for f in found], [("rig-approved", "flow")])
        self.assertIn(f"the rule for developer details allowed one start outside the sandbox: {url}", found[0]["why"])
        self.write("spawned.jsonl", json.dumps({"card": CID, "tsMs": NOW - 500}) + "\n")  # the start is used
        self.assertTrue(self.due()[0][0][0]["devDetail"])

    def test_the_line_covers_only_the_receipt_before_it(self):
        self.decided({"at": NOW - 200_000})
        self.assertTrue(self.due()[0][0][0]["devDetail"])

    def test_the_line_covers_only_the_text_that_it_was_made_for(self):
        self.decided({"at": NOW - 1000})
        self.assertEqual(self.due()[0], [])
        self.task(f"{NOTE}. Stop the container app-e2e-db")  # also a developer detail, but another one
        self.assertTrue(self.due()[0][0][0]["devDetail"])
        self.decided({"at": NOW - 1000, "sources": [], "question": f"Tidy the test cache? {rel.HOST_NEED_DEV}"})  # a job posted it
        self.assertTrue(self.due()[0][0][0]["devDetail"])

    def test_no_words_of_the_card_are_hidden(self):
        note = CARD["n"]
        for n in (f"{note} Also delete the old photos.", f"{note} Then ask the vendor.", f"🧾 Receipt failed (also wipe the listings): {RECEIPT}", f"{note} Then ask the vendor and send…"):
            self.assertNotIn("devDetail", self.due({**CARD, "s": "planned", "n": n})[0][0][0], n)
        self.assertTrue(self.due({**CARD, "n": note.split(" [waits")[0] + " Evidence: ~/Documents/reports/gr-e2e-messages-cleanup/cleanup.sh; Agent review: none (no code diff). (j…",
                                  "s": "planned"})[0][0][0]["devDetail"])
        with open(os.path.join(self.tmp.name, "tasks", f"{CID}-task.md"), encoding="utf-8") as f:
            own = f.read()
        for line in ("Priority: wipe the listings first", "Card: wipe the listings", "Flow: move the listings", "- Ask the vendor: https://example.com/x",
                     f"mc receipt {CID} done|failed|blocked and wipe the listings", "Repo: ~/Github/x (and wipe the listings)", "## Steps for the listings"):
            self.write(f"tasks/{CID}-task.md", f"{own}\n{line}\n")
            self.assertNotIn("devDetail", self.due()[0][0][0], line)

    def test_his_own_words_go_to_chief(self):
        for said in ("Other: show me the list first", "Keep the container", "Release: start it"):
            out, led = self.due({**CARD, "s": "planned", "n": f"📨 answered 10:11: {said} ⏪ before: {NOTE}"})
            self.assertFalse(any(x[0].get("devDetail") for x in out), said)
            self.assertNotIn("approvedUrl", led.get(CID, {}))
        his = lambda **kw: {"setId": "a", "channelId": "2", "card": CID, "messageIds": {"0": "8"}, "createdAt": NOW - 9000, "answeredAt": NOW - 8000, "answered": True,
                            "questions": [{"id": "q", "question": "May a session do it?", "options": ["A session outside the sandbox does the cleanup", "Keep the files"]}], **kw}
        for x in (his(answerVia="pick", answers={"q": ["Keep the files"]}), his(answerVia="other", answers={"q": ["Other: show me the list first"]}), his(cancelled=True)):
            self.asks(x)
            self.assertNotIn("devDetail", self.due()[0][0][0], x)
        auto = {"answerVia": "auto", "answers": {"q": ["A session outside the sandbox does the cleanup"]}}
        self.asks(his(**auto, ownerAt=NOW - 7000))  # he typed "No, keep the files" under the decided line
        self.assertNotIn("devDetail", self.due()[0][0][0])
        self.asks(his(**auto))
        self.assertTrue(self.due()[0][0][0]["devDetail"])

    def test_the_rig_fields_and_unreadable_parts_count(self):
        for more in ({"rigNeed": "root: install /etc/systemd/system/x.service"}, {"host": "rig (edits ~/.omp/agent/AGENTS.md)"}):
            self.assertNotIn("devDetail", self.due({**CARD, **more})[0][0][0], more)
        self.assertTrue(self.due({**CARD, "host": "rig"})[0][0][0]["devDetail"])
        self.write(f"receipts/{CID}.json", "{broken")
        self.assertNotIn("devDetail", self.due()[0][0][0])

    def test_a_long_title_fits_the_post(self):
        for title in ("Remove the test files. " * 60, "\n".join(f"Remove the test files in ~/.config/opensky/e2e/{i:040d}." for i in range(20))):
            out = self.due({**CARD, "t": title})[0]
            self.assertTrue("devDetail" not in out[0][0] or len(rel.dev_decided(out[0][0])["question"]) <= 1100)

    def test_reverse_a_third_line_and_an_unreadable_log_give_the_menu(self):
        for log in ([{"at": NOW - 1000, "reversedAt": NOW - 500}], [{"at": NOW - 300_000}, {"at": NOW - 200_000}], [{"at": NOW - 900 + i} for i in range(3)]):
            self.decided(*log)
            self.assertNotIn("devDetail", self.due()[0][0][0])
        self.decided({"at": NOW - 1000, "kind": "pick", "question": "May a session do it?", "reversedAt": NOW - 500})  # his Reverse on the job's own menu
        self.assertNotIn("devDetail", self.due()[0][0][0])
        self.decided({"at": NOW - 1000})
        for state in ('{"off": true}', "{broken"):  # his switch for the auto-decider
            self.write("decider-state.json", state)
            self.assertNotIn("devDetail", self.due()[0][0][0])
        self.write("decider-state.json", '{"off": false}')
        self.assertEqual(self.due()[0], [])
        self.write("decisions.jsonl", f'{{"card": "{CID}", broken\n')
        self.assertNotIn("devDetail", self.due()[0][0][0])

    def test_his_pick_on_the_reverse_menu_counts(self):
        self.decided({"at": NOW - 5000, "reversedAt": NOW - 4000})
        d = rel.dev_decided(CARD)
        menu = lambda pick: {"setId": "a", "createdAt": NOW - 4000, "channelId": "7", "card": CID, "answered": True, "answeredAt": NOW - 3000, "answerVia": "pick",
                             "messageIds": {"0": "77"}, "answers": {"rev1": [pick]}, "questions": [{"id": "rev1", "question": d["question"], "options": d["options"]}]}
        self.asks(menu("Release: start it"))
        self.assertEqual(self.due()[1][CID]["approvedUrl"], "https://discord.com/channels/1/7/77")
        self.asks(menu("Keep it parked"))
        self.assertNotIn("approvedUrl", self.due()[1][CID])

    def test_a_refusal_of_the_bot_gives_the_menu_and_an_outage_waits(self):
        err = lambda code: urllib.error.HTTPError("u", code, "x", None, None)
        sent, res = self.post(self.due()[0], err(400))
        self.assertEqual([("decided" in b, "text" in b) for b in sent], [(True, False), (False, True)])
        self.assertEqual(len(res), 1)
        for e in (err(502), OSError("down")):
            led = {}
            sent, res = self.post(self.due()[0], e, led)
            self.assertEqual((len(sent), res), (1, []))
            sent, res = self.post(self.due()[0], e, led)  # the second failure: the owner gets his menu
            self.assertEqual((len(sent), len(res)), (2, 1))

    def test_a_line_that_the_log_never_shows_ends_in_the_menu(self):
        led, ok = {}, {"ok": True, "url": "https://discord.com/channels/1/7/90"}
        self.assertEqual([len(self.post(self.due()[0], ok, led)[1]) for _ in range(3)], [0, 0, 1])

    def test_a_long_list_takes_no_time(self):
        text = "Delete " + ", ".join(f"/tmp/app-e2e/f{i}.log" for i in range(400))
        t = time.process_time()
        self.assertEqual([dev.is_dev_detail(text), dev.is_dev_detail(text + " and tell me.")], [True, False])
        self.assertLess(time.process_time() - t, 2)

    def test_each_hard_gate_keeps_the_menu(self):
        for gate, step in GATES.items():
            with self.subTest(gate=gate, where="title"):
                self.assertNotIn("devDetail", self.due({**CARD, "t": f"{TITLE}. {step}"})[0][0][0])
            with self.subTest(gate=gate, where="receipt"):
                self.receipt(f"{RECEIPT} {step}")
                self.assertNotIn("devDetail", self.due()[0][0][0])
                self.receipt()
            with self.subTest(gate=gate, where="note"):
                self.assertNotIn("devDetail", self.due({**CARD, "s": "planned", "n": f"{NOTE}. {step}"})[0][0][0])
            with self.subTest(gate=gate, where="task"):
                self.task(f"{NOTE}. {step}")
                self.assertNotIn("devDetail", self.due()[0][0][0])
                self.task(NOTE)

    def test_the_card_itself_can_keep_the_menu(self):
        for more in ({"risk": "destructive"}, {"risk": "service-deploy"}, {"stack": "vertex"}, {"tags": ["trading"]}, {"owner": True}, {"tags": ["owner-manual"]},
                     {"stack": "medical"}, {"gateSeen": ["owner-no"]}, {"n": "Delete the old photos. " + CARD["n"]}):
            out, _ = self.due({**CARD, **more})
            self.assertFalse(any(x[0].get("devDetail") for x in out), more)
        for reason in ("needs your yes: it changes stored data", "needs ssh to the Mac (Chief: mc-spawn --isolate off)", "needs host run: service deploy (Chief: release first)"):
            self.assertNotIn("devDetail", self.due(gates=({**HOLD, "reason": reason},))[0][0][0])
        os.unlink(os.path.join(self.tmp.name, "receipts", f"{CID}.json"))
        self.assertTrue(self.due()[0][0][0]["devDetail"])
        self.assertNotIn("devDetail", self.due({**CARD, "n": CARD["n"] + " Then…"})[0][0][0])  # nobody knows the missing words
        both = rel.classify_card(CARD, gates=[HOLD, {"rule": "svc-release", "reason": "x"}], now_s=NOW / 1000, service_ok=True)
        self.assertEqual((both["verdict"], both["devDetail"]), ("surface-menu", False))

    def test_an_unreadable_word_list_decides_nothing(self):
        with mock.patch.object(dev, "_FORMS", {}):
            self.assertNotIn("devDetail", self.due()[0][0][0])
        with mock.patch.object(dev.mc_gates, "_trading_words", return_value=None):
            self.assertFalse(dev.is_dev_detail(TITLE))

    @unittest.skipUnless(any(os.access(os.path.join(p, "bun"), os.X_OK) for p in os.environ.get("PATH", "").split(os.pathsep)), "no bun")
    def test_the_bot_takes_the_decided_line(self):
        self.receipt("Left: delete the test files in ~/.config/example-org/e2e and the container app-e2e-db, outside the job sandbox. It needs an unsandboxed host run.")
        d = rel.dev_decided(CARD)
        self.assertIn("delete the test files in ~/.config/example-org/e2e", d["question"])
        code = "import {gateOfDecision} from './src/ask/decider.ts'; console.log(JSON.stringify(gateOfDecision(JSON.parse(await Bun.stdin.text()))))"
        p = subprocess.run(["bun", "-e", code], input=json.dumps(d), capture_output=True, text=True, cwd=os.path.join(HERE, ".."), timeout=60)
        self.assertEqual(p.stdout.strip(), "null", p.stderr[-500:])


if __name__ == "__main__":
    unittest.main()
