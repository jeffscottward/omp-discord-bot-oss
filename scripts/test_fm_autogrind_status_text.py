#!/usr/bin/env python3
"""Card autogrind-false-holds: a login failure of a past run in a card note is no secrets hold; every real owner gate
still holds, and the destructive and trading rules read the same text as before."""
import datetime
import importlib.machinery
import importlib.util
import pathlib
import sys
import time
import unittest
import zoneinfo

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
_loader = importlib.machinery.SourceFileLoader("fm_autogrind", str(ROOT / "scripts" / "fm-autogrind"))
_spec = importlib.util.spec_from_loader("fm_autogrind", _loader)
fma = importlib.util.module_from_spec(_spec)
_loader.exec_module(fma)

TASK = "Flow: short\n## Acceptance check\n- Tests pass.\n"
FAILED = "🧾 Receipt failed (12-27 09:12, pane wB:p4ZN): "
BLOCKED = "🧾 Receipt blocked (12-27 08:45, pane wB:p4ZN): "
BOAT = "Boat worker error (bx_1ab2): profile has 0 anthropic credentials."
# The real notes of 2026-12-27 (the start of the first two was cut off by fm_gates.cut_note).
NAV = ("26 20:09, pane wB:p4XJ): PR #202 is merged (6a920a24) and reviewed; Realtor Outreach tables are in production. "
       "Waits for main CI run 52032651825 (one runner, queued) and its automatic deploy. Then: live check of the admin "
       "pages with one login link (owner said yes 2026-12-26; never print the link, sign out after), done receipt. … "
       "[waits until 2026-12-26T20:55-05:00] [reconcile: wait over -> planned]")
IMPORT = ("rs now ⏪ before: ❔ Blocker unclear: waits on gr-calendar-reminders (planned card); nothing is working on it. "
          "Question in the job channel. " + BLOCKED + "PR #217 is built and reviewed, not merged and not live. It waits "
          "for #214, #215 and #216 to merge and for CI. Next: merge main, CI, production migration, merge, live check. "
          "Steps are in .omp-status.md of the worktree. Evidence: https://github.com/x/y/pull/217; Agent review: 4bd929a9. "
          "… … [unblocked: gr-buyer-first-look, gr-field-inspector-login done]")
CLOSE = ("Task: tasks/gr-agents-double-close-task.md. The web app and the plan already follow the rule. Not fixed on the "
         "spot (too-large): calculators, prompts, specs and strict-audit tests of the agent service")


def rules(note="", task=TASK, receipt=None, full=False, **card):
    c = {"id": "gr-card", "s": "planned", "t": "Example Org: side menu for every role", "stack": "example-org", "n": note, **card}
    now = datetime.datetime(2026, 12, 27, 12, 0, tzinfo=zoneinfo.ZoneInfo("America/New_York"))
    ctx = {"byId": {}, "holds": set(), "cfg": {}, "stack": c["stack"], "taskText": task, "now": int(now.timestamp() * 1000),
           "today": now.date(), "nowDt": now, "riskOnly": not full, "receipts": {c["id"]: receipt} if receipt else {}}
    return [g["rule"] for g in fma.gates_of(c, ctx)]


class FalseHolds(unittest.TestCase):
    def test_failure_report_names_credentials(self):
        long = "Boat worker error (bx_9hwshx3x): no Claude bundle from profile boat-anthropic: "
        for note in (FAILED + BOAT, FAILED + BOAT + " (job was wB:t1) [needs check]", BLOCKED + "0 anthropic credentials exist here",
                     "🧾 Receipt failed: " + BOAT, "Build the menu | " + FAILED + BOAT, FAILED + BOAT + " | Build the menu",
                     FAILED + long + "profile has 0 anthropic credentials. (job was wB:p4ZR) [needs check] 🧹 tab closed",
                     FAILED + "Boat worker error (pre-boot): anthropic credential is not an OAuth login",
                     FAILED + long + "profile has 0 anthropic credentials; anthropic credential has invalid expires",
                     "Build the menu [failed 3x: boat worker error (bx_#): profile has # anthropic credentials]",
                     "Build the menu [unblocked: gr-credentials-page, gr-sign-in done]",
                     "❔ Blocker unclear: waits on gr-credentials-page (planned card); nothing is working on it. Question in the job channel."):
            with self.subTest(note=note):
                self.assertEqual(rules(note), [])
                self.assertEqual(rules(note, risk="code"), [])

    def test_blocked_receipt_is_no_secrets_request(self):  # owner 2026-11-26, kept
        self.assertEqual(rules("🧾 Receipt blocked (12-27 09:12): Boat worker refused repo x/y: credentials missing; needs the rig"), [])

    def test_real_notes(self):
        self.assertEqual(rules(NAV), [])
        self.assertEqual(rules(CLOSE), [])
        # Its receipt names a production migration as open work: the owner gate for prod migrations stays.
        self.assertEqual(rules(IMPORT, risk="code"), ["destructive"])

    def test_note_copy_in_an_autogrind_task_file(self):
        t = "Flow: full\n\nWritten by fm-autogrind from the card on 2026-12-27 (x).\n\n## Goal\nMenu\n\n## Context (card note)\n%s\n\n## Steps\n%s\n"
        self.assertEqual(rules(task=t % (FAILED + BOAT, "1. Build it.")), [])
        self.assertEqual(rules("Parked until the menu is done", task=t % (FAILED + BOAT, "1. Build it."), s="backlog"), [])
        self.assertEqual(rules(task=t % (FAILED + BOAT, "1. Rotate the Stripe API key.")), ["secrets"])
        self.assertEqual(rules(task=t.replace("Written by fm-autogrind from the card on ", "By hand ") % (FAILED + BOAT, "x")), ["secrets"])

    def test_failure_report_in_a_parked_card(self):
        self.assertEqual(rules("Parked until the menu is done | " + FAILED + BOAT, s="backlog"), [])


class RealGates(unittest.TestCase):
    SECRET = ("Rotate the Stripe API key", "Add the Stripe secret key to the env file", "Enter the password in the form")
    DESTROY = ("Run the production migration", "Delete the old repo", "Force-push the branch", "Drop the tables", "Wipe the host")

    def each(self, words, rule):
        for w in words:
            for where, kw in (("title", {"t": w}), ("task", {"task": TASK + w + ".\n"}), ("note", {"note": w}),
                              ("note before", {"note": w + " | " + FAILED + BOAT}), ("note behind |", {"note": FAILED + BOAT + " | " + w}),
                              ("next line", {"note": FAILED + BOAT + "\n" + w}), ("next sentence", {"note": FAILED + BOAT + " " + w + "."}),
                              ("behind ❔", {"note": "❔ Blocker unclear: waits on gr-x (planned card); nothing is working on it. Question in "
                                                    "the job channel. " + w})):
                with self.subTest(where=where, w=w):
                    self.assertIn(rule, rules(**kw))
                    self.assertIn(rule, rules(**{**kw, "receipt": {"card": "gr-card", "summary": BOAT}}))

    def test_owner_or_task_words(self):
        self.each(self.SECRET, "secrets")
        self.each(self.DESTROY, "destructive")

    def test_blocked_receipt_never_hides_the_task(self):
        # The old cut ran over the line break into the task text.
        self.assertEqual(rules(BLOCKED + "tests red", task="Rotate the Stripe API key\n"), ["secrets"])

    def test_answer_and_stop_marks_end_the_status_text(self):
        for mark in ("📨 answered 10:11: ", "🤖 decided: ", "👤 ", "⏪ before: "):
            self.assertEqual(rules(FAILED + BOAT + " " + mark + "rotate the Stripe API key"), ["secrets"], mark)
        self.assertEqual(rules(FAILED + BOAT + " ⏹️ Stopped 10:11", full=True)[0], "paused")

    def test_open_secrets_work_in_a_failed_receipt(self):
        for w in ("The client chat server has 0 anthropic credentials. Next: add them.",
                  "The menu is built. Production has 0 Claude credentials. Next: put them on the server.",
                  "The client profile has 0 anthropic credentials. Next: add them.", "tests did not run: 0 anthropic credentials",
                  "Boat worker error (bx_1): profile has 0 anthropic credentials on the client server. Next: add them there.",
                  "Boat worker error (bx_1): Stripe credentials are missing. Next: add them to production",
                  "Boat worker error (bx_1): requires Stripe credentials", "Boat worker error (bx_1): 401 invalid credentials",
                  "Next: rotate the Stripe API key", "the job needs the Stripe API key", "Blocked on the Stripe API key.", "Missing: Stripe API key.",
                  "expired Stripe API key", "invalid Stripe credentials", "The Zillow import cannot run: invalid credentials for the client account.",
                  "The portal says expired credentials. New ones come from the client.", "The Claude page needs credentials for Stripe",
                  "Boat worker error (bx_1): the build is fine; sign in to Stripe with the client account",
                  "Boat worker error (bx_1): sign in to Stripe with the client account",
                  "Boat worker error (bx_1): timeout, the job needs the Stripe credentials of the client account.",
                  "Boat worker error (bx_1): the live checkout needs a Stripe sign-in on the rig.",
                  "The chat widget is built. Next: replace the expired Anthropic credentials on the client server.",
                  "The chat widget is built. Next: add the missing Claude credentials to the production server.",
                  "Boat worker error on the first run, second run is fine, Stripe credentials are missing", "missing Stripe credentials", "Merged. Still open: key rotation at Stripe.",
                  "Boat worker error (bx_1): boom, rotate the Stripe API key", "waits until he sends the password", "sign in to Stripe"):
            self.assertIn("secrets", rules(FAILED + w), w)
        self.assertIn("secrets", rules("Build the import page [failed 3x: county portal: invalid credentials]"))
        self.assertIn("secrets", rules("⚠️ crashed (exit 1): missing credentials for Stripe; needs check"))

    def test_an_order_behind_the_login_error_holds(self):  # "them" = the credentials; the order names no secret itself
        for w in (" Next: add them to the client server", " Please put them on the server.", "\nadd them there", " | Next: install one on the rig"):
            self.assertIn("secrets", rules(FAILED + BOAT + w), w)
        self.assertIn("secrets", rules(FAILED + BOAT[:-1] + "; add them to production"))
        self.assertIn("secrets", rules(FAILED + BOAT[:-1] + "; profile has 0 anthropic credentials. Next: add them"))
        self.assertEqual(rules(FAILED + BOAT + " Next: add the side menu"), [])

    def test_only_the_worker_error_is_masked(self):
        self.assertIn("secrets", rules(FAILED + "profile has 0 anthropic credentials. Next: check the client server"))

    def test_the_mask_is_a_sentence_end(self):  # "Block" before the mask must not reach the words behind it
        self.assertIn("secrets", rules("Block the old menu [failed 3x: boat worker error (bx_#): profile has # anthropic "
                                       "credentials] Stripe password"))

    def test_a_dropped_blocker_name_holds(self):  # no card has this name: it is what the agent waits for
        for name in ("stripe-api-key (not a card)", "stripe-api-key", "gr-x (rotate the Stripe API key)"):
            self.assertIn("secrets", rules(f"Waits for the client. [dropped receipt blockedBy: {name}]"), name)

    def test_a_cut_note_holds(self):  # fm_gates.cut_note keeps the end of a long note: no head, no proof, no mask
        for k in (1, 12, 40, 60):
            self.assertIn("secrets", rules((FAILED + BOAT)[k:]), k)

    def test_open_destructive_work_in_a_receipt(self):
        for w in ("Next: delete the old repo", "tests red, rerun and delete the old database", "Next: production migration, then wipe the host",
                  "Next: merge main, CI, production migration, delete the old repo", "Owner approval missing for the production migration",
                  "Remaining: force-push", "Run git push --force origin main.", "Run git reset --hard origin/main.", "Run rm -rf on the data dir, rerun.",
                  "Stopped before the force-push of main.", "It only merges with a force-push of main.", "Do the production migration by hand.",
                  "force-push refused until you approve it", "force-push refused. Retry it with admin rights.", "could not delete the old repo: 403",
                  "PR #217 is merged. The production migration waits for a yes from you.", "Production migration deletes 4,000 leads.",
                  "PR #9 not merged. Production migration must run first.", "when the production migration is done, merge",
                  "Next: merge main, CI, production migration, merge. Needs a yes from the owner.", "production migration not applied",
                  "PR #217 is merged and deployed. Remaining: production migration, live check.", "Next: merge main, CI, production migration, live check",
                  "Production migration ran, but failed at step 3 of 5. Rerun it.", "force-push rejected. Please turn off the branch protection."):
            for head in (FAILED, BLOCKED):
                for risk in ({}, {"risk": "code"}):
                    if risk and w in ("production migration not applied", "could not delete the old repo: 403"):
                        continue  # a declared card reads no negated clause (affirmative(), unchanged)
                    with self.subTest(w=w, head=head, **risk):
                        self.assertIn("destructive", rules(head + w, **risk))

    def test_a_name_before_a_pane_is_no_receipt_head(self):
        for w in ("Jeff (w1:p2): invalid credentials", "Owner says (pane w1:p2): 0 credentials work", "Rework (w2:p3): invalid credentials"):
            for pad in ("", " x" * 300):
                self.assertIn("secrets", rules(w + pad), w)

    def test_parked_card_gates(self):
        note = "Parked until the menu is done | " + FAILED
        for w in ("the paid plan costs $20 a month", "the invoice payment", "the live orders page", "Finish by revoking the old GitHub token",
                  "tests red, the script overwrites the leads table"):
            self.assertIn("park-gate", rules(note + w, s="backlog"), w)

    def test_park_note_keeps_gate_words_in_card_ids(self):
        note = "Parked until the menu is done | " + FAILED + BOAT + " [unblocked: gr-delete-old-leads done]"
        self.assertIn("park-gate", rules(note, s="backlog", risk="code"))

    def test_parked_card_reads_the_task_file(self):
        t = TASK + "Rotate the Stripe API key.\n"
        self.assertIn("park-gate", rules("Parked until the menu is done | " + FAILED + BOAT, task=t, s="backlog"))

    def test_declared_and_tagged_gates(self):
        for risk in ("secrets", "destructive", "orders", "arming", "risk-settings", "money", "paid-cost", "engine-deploy"):
            self.assertIn("risk-declared", rules(FAILED + BOAT, risk=risk))
        self.assertIn("secrets", rules(FAILED + BOAT, tags=["credentials"]))

    def test_trading_rules_read_status_text_as_before(self):
        for stack in ("example-org", "vertex", "trading"):
            for w in ("arm the trading engine", "place the live orders", "Next: change the risk settings"):
                for risk in ({}, {"risk": "code"}):
                    with self.subTest(stack=stack, w=w, **risk):
                        self.assertIn("arming", rules(FAILED + w, stack=stack, autostart="1", **risk))
        self.assertIn("engine-deploy", rules(FAILED + "restart the exec-node", stack="vertex", autostart="1"))


class Speed(unittest.TestCase):
    def test_linear(self):
        err = "🧾 Receipt failed: Boat worker error (x): "
        login = "profile has 0 anthropic credentials; "
        for x in ("🧾 Receipt failed (", "[failed 3x: ", "[blocked by a, ", "[unblocked: a, ", err, err + login, login):
            self.fast(x * 2000)
        self.fast(err + login * 2000)
        self.fast(err + "no Claude bundle from profile " + "a" * 40000)

    def fast(self, text):
        t0 = time.monotonic()
        fma.status_cut(text)
        self.assertLess(time.monotonic() - t0, 2.0, text[:40])


if __name__ == "__main__":
    unittest.main()
