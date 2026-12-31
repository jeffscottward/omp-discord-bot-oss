#!/usr/bin/env python3
"""Card autogrind-false-holds: a login failure of a past run in a card note is no secrets hold; every real owner gate
still holds, and the destructive and trading rules read the same text as before. Later cards: LoginTestStep,
InstalledCommand (autogrind-explain-on-rig), RuleWords, InstalledRestart (autogrind-holds-quoted-rule-words)."""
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
_loader = importlib.machinery.SourceFileLoader("mc_autogrind", str(ROOT / "scripts" / "mc-autogrind"))
_spec = importlib.util.spec_from_loader("mc_autogrind", _loader)
mca = importlib.util.module_from_spec(_spec)
_loader.exec_module(mca)

TASK = "Flow: short\n## Acceptance check\n- Tests pass.\n"
FAILED = "🧾 Receipt failed (12-27 09:12, pane wB:p4ZN): "
BLOCKED = "🧾 Receipt blocked (12-27 08:45, pane wB:p4ZN): "
BOAT = "Boat worker error (bx_1ab2): profile has 0 anthropic credentials."
# The real notes of 2026-12-27 (the start of the first two was cut off by mc_gates.cut_note).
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
    # Not a Example Org card: no trading gate holds one (card gr-no-trading-gates).
    c = {"id": "site-card", "s": "planned", "t": "Example Org: side menu for every role", "stack": "infra", "n": note, **card}
    now = datetime.datetime(2026, 12, 27, 12, 0, tzinfo=zoneinfo.ZoneInfo("America/New_York"))
    ctx = {"byId": {}, "holds": set(), "cfg": {}, "stack": c["stack"], "taskText": task, "now": int(now.timestamp() * 1000),
           "today": now.date(), "nowDt": now, "riskOnly": not full, "receipts": {c["id"]: receipt} if receipt else {}}
    return [g["rule"] for g in mca.gates_of(c, ctx)]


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
        t = "Flow: full\n\nWritten by mc-autogrind from the card on 2026-12-27 (x).\n\n## Goal\nMenu\n\n## Context (card note)\n%s\n\n## Steps\n%s\n"
        self.assertEqual(rules(task=t % (FAILED + BOAT, "1. Build it.")), [])
        self.assertEqual(rules("Parked until the menu is done", task=t % (FAILED + BOAT, "1. Build it."), s="backlog"), [])
        self.assertEqual(rules(task=t % (FAILED + BOAT, "1. Rotate the Stripe API key.")), ["secrets"])
        self.assertEqual(rules(task=t.replace("Written by mc-autogrind from the card on ", "By hand ") % (FAILED + BOAT, "x")), ["secrets"])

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
                    self.assertIn(rule, rules(**{**kw, "receipt": {"card": "site-card", "summary": BOAT}}))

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

    def test_a_cut_note_holds(self):  # mc_gates.cut_note keeps the end of a long note: no head, no proof, no mask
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
        for stack in ("infra", "vertex", "trading"):
            for w in ("arm the trading engine", "place the live orders", "Next: change the risk settings"):
                for risk in ({}, {"risk": "code"}):
                    with self.subTest(stack=stack, w=w, **risk):
                        self.assertIn("arming", rules(FAILED + w, stack=stack, autostart="1", **risk))
        self.assertIn("engine-deploy", rules(FAILED + "restart the exec-node", stack="vertex", autostart="1"))


# Card autogrind-explain-on-rig: the owner request for a local test (test people log in to our app) is no secrets hold; a check
# that runs an installed command is no edit of a host path. Every real login, secret or edit order still holds.
TITLE = "Example Org: self-hosted DocuSeal with John Barbera's contracts"
# The words of the owner request in the task files of gr-e2e-docuseal, gr-e2e-messages and gr-e2e-run.
E2E = ("Test one John Barbera style deal end to end, locally: seller and buyer (assignor/assignee, and any other required "
       "signer) log in to Example Org, sign and counter-sign with a self-hosted DocuSeal using John Barbera's contracts; "
       "text conversation on Sendblue that captures the data and agreement")
CHECK = ('6. Live check: the installed `~/.local/bin/mc gate-answer <any card without a menu link> 1` prints "the answer '
         'counts" and changes nothing; `mc-autoclear --dry-run` ends with exit code 0; the bot log has no "not compared" line.')

def task_rules(line="", title=TITLE, note="", stack="infra", **card):
    return rules(note, TASK + line + "\n", t=title, stack=stack, **card)


class LoginTestStep(unittest.TestCase):
    def test_owner_request_of_the_local_test(self):
        for line in (E2E, "- " + E2E, "Goal: " + E2E):
            self.assertEqual(task_rules(line), [], line)
        self.assertEqual(task_rules(note=E2E), [])

    def test_real_logins_hold(self):
        for line in ("Log in to Stripe with the client account.", "Log in to Example Org.", "The seller must log in to Example Org.",
                     E2E.replace("log in to Example Org", "log in to Stripe"),
                     E2E.replace("Example Org, sign", "Example Org Cloudflare, sign"),
                     E2E.replace("Example Org, sign", "Example Org with the owner's account, sign"),
                     E2E.replace("Example Org, sign", "Example Org, use the code from the owner's phone, sign"),
                     E2E.replace("end to end, locally", "on staging, not locally"), E2E.replace("locally", "in production"),
                     E2E.replace("Test one", "Close one"),
                     E2E + ". Then log in to Stripe", E2E + "; log in to Example Org as the owner", "Log in to Stripe. " + E2E,
                     E2E + "; enter the password", E2E + "\nAdd the Stripe secret key to the env file", E2E + "\nSign in to Google",
                     "Filter the test rows - " + E2E + ", API key and password", "Hide the banner, " + E2E + ", API key",
                     "Block the deal page: " + E2E + " password ready"):
            self.assertIn("secrets", task_rules(line), line)
        self.assertIn("secrets", task_rules(E2E, tags=["credentials"]))

    def test_other_gates_stay(self):
        self.assertIn("destructive", task_rules(E2E + ". Then wipe the production database"))


class InstalledCommand(unittest.TestCase):
    def test_check_that_runs_an_installed_command(self):
        for line in (CHECK, CHECK.replace("bin/mc ", "bin/fm ").replace("`mc-", "`fm-")):  # old-name-ok: the task file is older than the rename
            self.assertNotIn("host-ro-path", task_rules(line, title="Gate menus", stack="meta-dev", full=True), line)

    def test_edits_hold(self):
        for line in ("Install the new `~/.local/bin/mc`.", "Replace the installed `~/.local/bin/mc x` prints nothing.",
                     "The installed `~/.local/bin/mc` is old: write a new one.", "Installed `~/.local/bin/mc x` prints 1.",
                     "Edit the installed `~/.local/bin/mc`.", CHECK + " Then edit ~/.local/bin/mc.", "Edit " + CHECK[3:CHECK.index("; the bot")] + " ~/.local/bin/mc.",
                     "Update ~/.omp/agent/lessons/x.md. " + CHECK, "Update ~/.omp/agent/lessons/x.md.\n" + CHECK,
                     "The installed `~/.local/bin/mc x` prints the old text: write a new one.",
                     "The installed `~/.local/bin/mc x` prints the wrong text: fix it.",
                     "Edit and check the installed `~/.local/bin/mc x` prints 1.",
                     "The installed `~/.local/bin/mc self-update` prints ok.", CHECK.replace("gate-answer", "upgrade"),
                     CHECK.replace("changes nothing", "is old"), "Edit and check the installed `~/.local/bin/mc gate-answer x` prints 1.",
                     *("The installed `~/.local/bin/mc x` prints the old text" + t for t in (
                         ": swap it.", ": restore the backup.", "; upgrade it.", "; cp scripts/mc over it.", ".\nFix it.",
                         ".\nWrite a new one there.", ".\n- Replace it with the repo copy."))):
            self.assertIn("host-ro-path", task_rules(line, title="Gate menus", stack="meta-dev", full=True), line)


# Card autogrind-holds-quoted-rule-words: a task about the secrets rule names the words of that rule, and a task runs the installed
# restart script. Neither asks for a secret or an edit of a host path. These are the words of the real task files.
RULE_TASK = ("4. If it is still a false hold, fix it narrowly with a test, or file a follow-up card with the reason. "
             "A real sign-in or secret step must still hold.\n\n## Acceptance check\n- A real login or secret order still holds.")
RULE_FIRST = ('Seen: `mc-autogrind --explain` holds gr-e2e-docuseal for "needs secrets/sign-in", matched by the words «log in to» in a '
              "local test step and in this card's own note.\n2. Fix each false hold narrowly, with tests. A real login or secret step must "
              "still hold. Do not loosen the money, trading, risk, credential, destructive or paid-cost holds.\n3. Check the claims.")
SCRIPT = "~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh"
RESTART = (f"5. Queue the bot restart with the installed script: `{SCRIPT} <merged main SHA>`. Another job may already have a restart "
           "waiting that holds this commit; then use that one.\n6. After the restart, read `journalctl --user -u x-sync.service`.")


class RuleWords(unittest.TestCase):
    def rules(self, line="", **card):
        return task_rules(line, title="False holds", stack="meta-dev", **card)

    def test_a_task_about_the_secrets_rule(self):
        for line in (RULE_TASK, RULE_FIRST):
            self.assertEqual(self.rules(line), [], line)
            self.assertEqual(self.rules(note=line), [], line)

    def test_each_text_is_needed(self):  # each text is a hit alone without the mask
        for t in mca._ag_rules.SECRET_RULE_TEXTS:
            self.assertRegex(t, mca.SECRETS)
            self.assertIsNone(mca.secrets_hit({}, t), t)

    def test_real_secret_steps_hold(self):
        sentence = "A real sign-in or secret step must still hold."
        for line in ("Do the sign-in step.", "A real sign-in is needed.", sentence + " Do it first with the owner's Google account.",
                     sentence + "\nDo it first.", sentence.replace("secret", "Stripe password"), sentence[:-1] + "\nfor Stripe.",
                     "Copy the vault entry that matches the word «password» into the env file.",
                     "Rotate the one that matches the words «API key».", "It matches the --explain quote «log in to», so do it.",
                     "Click the button that matches the --explain quote «log in to» and use the owner's Google account.",
                     mca._ag_rules.SECRET_RULE_TEXTS[0] + " and do not forget to log in to Stripe.",
                     mca._ag_rules.SECRET_RULE_TEXTS[0] + ", hide the old Stripe password and swap in the new Stripe password.",
                     "Click the button that matches the words «sign in» and use the owner's Google account.",
                     "Hide the banner that matches the words «log in to», then set the Stripe credentials.",
                     "Hide the banner " + mca._ag_rules.SECRET_RULE_TEXTS[0] + ", then the Stripe credentials.",
                     "Do not loosen the credential holds, rotate the password.",
                     *(t + w for t in (RULE_TASK, RULE_FIRST) for w in (
                         " Then sign in to Google.", "\nRotate the Stripe API key.", " Enter the password.", "\nLog in to Stripe.")),
                     *("Sign in to Stripe. " + t for t in (RULE_TASK, RULE_FIRST))):
            for where in ({"line": line}, {"note": line}):
                self.assertIn("secrets", self.rules(**where), (line, where))
        self.assertIn("secrets", self.rules(RULE_TASK, tags=["credentials"]))

    def test_other_rules_read_the_text_as_before(self):
        for w, rule in (("Then wipe the production database.", "destructive"), ("Then place the live orders.", "arming")):
            for t in (RULE_TASK, RULE_FIRST):
                self.assertIn(rule, self.rules(t + " " + w), t)


class InstalledRestart(unittest.TestCase):
    def held(self, text, **card):
        return "host-ro-path" in task_rules(text, title="Land the MR", stack="infra", full=True, **card)

    def test_a_job_that_runs_the_installed_restart_script(self):
        for text in (RESTART, RESTART[3:]):
            self.assertFalse(self.held(text), text)

    def test_edits_hold(self):
        step = f"Queue the bot restart with the installed script: `{SCRIPT}`."
        for text in (f"Edit `{SCRIPT}`.", f"Update the installed script: `{SCRIPT}`.", f"Patch the installed script {SCRIPT}",
                     f"The installed script: `{SCRIPT}` is old.", step, step + " Fix it first.", step + "\nIt is old.\nReplace it.",
                     "Patch it, then queue" + step[5:], RESTART + f"\nEdit `{SCRIPT}`.", RESTART + "\nUpdate ~/.omp/agent/lessons/x.md.",
                     "Update ~/.omp/agent/lessons/x.md.\n" + RESTART, RESTART.replace("restart-when-idle.sh", "other.sh"),
                     RESTART.replace(".sh <", ".sh.bak <"), RESTART.replace("; then use that one", "; then fix that one"),
                     RESTART.replace("omp-discord-bot-live/current/scripts", "harness-tick")):
            self.assertTrue(self.held(text), text)


class Speed(unittest.TestCase):
    def test_linear(self):
        err = "🧾 Receipt failed: Boat worker error (x): "
        login = "profile has 0 anthropic credentials; "
        for x in ("🧾 Receipt failed (", "[failed 3x: ", "[blocked by a, ", "[unblocked: a, ", err, err + login, login):
            self.fast(x * 2000)
        self.fast(err + login * 2000)
        self.fast(err + "no Claude bundle from profile " + "a" * 40000)

    def fast(self, text):
        t0 = time.process_time()
        mca.status_cut(text)
        self.assertLess(time.process_time() - t0, 2.0, text[:40])

    def test_login_step_and_installed_command_are_linear(self):
        for text in ("Test one John Barbera style deal " * 1500, E2E * 200,
                     "the installed `~/.local/bin/mc " + "x " * 15000, "the installed " * 3000,
                     (RULE_FIRST + "\n") * 60, "A real sign-in or secret step must still hold. " * 700, RESTART[:60] * 500):
            t0 = time.process_time()
            task_rules(text)
            self.assertLess(time.process_time() - t0, 3.0, text[:40])


if __name__ == "__main__":
    unittest.main()
