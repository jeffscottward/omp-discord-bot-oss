"""Default repo per stack (cards fm-autogrind-stack-default-repo, autogrind-stack-default-redesign): mc-autogrind uses it
only when its normal routing would ask the owner."""
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mc_autogrind_repo  # noqa: E402
import mc_missing_repo as MR  # noqa: E402
import mc_stack_repos as S  # noqa: E402

_loader = importlib.machinery.SourceFileLoader("mc_autogrind_stack_repos_test", os.path.join(HERE, "mc-autogrind"))
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
AG = importlib.util.module_from_spec(_spec)
_loader.exec_module(AG)

DEFAULTS = {"stacks": {"example-org": {"code": "~/Github/example-org/os", "docs": "~/Github/example-org/docs",
                                     "copies": ["ExampleOrgAI/example-org-os", "ExampleOrgAI/docs"]}}}
REPOS = {
    "example-org/os": "https://github.com/ExampleOrgAltAI/example-org-os.git",
    "example-org/example-org-os": "gitlab-rig:ExampleOrgAI/example-org-os.git",
    "example-org/docs": "https://github.com/ExampleOrgAltAI/docs.git",
    "example-org/title-factory": "https://github.com/ExampleOrgAltAI/title-factory.git",
    "example-org/surplus-recovery": "https://github.com/ExampleOrgAltAI/surplus-recovery.git",
    "trading/vertex-one": "https://github.com/acme/vertex-one.git",
}


class StackRepoBase(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.home = os.path.realpath(td.name)
        self.root = os.path.join(self.home, "Github")
        for rel, url in REPOS.items():
            subprocess.run(["git", "init", "-q", self.path(rel)], check=True)
            subprocess.run(["git", "-C", self.path(rel), "remote", "add", "origin", url], check=True)
        self.conf = os.path.join(self.home, "stack-default-repos.json")
        self.configure(DEFAULTS)
        cat = os.path.join(self.home, "stacks.json")
        with open(cat, "w", encoding="utf-8") as f:
            json.dump({"stacks": [{"name": "example-org", "cwd": "~/Github/example-org"}]}, f)
        g = vars(AG)
        saved = {k: g[k] for k in ("HOME", "REPO_ROOT", "STACK_REPOS_FILE", "BIN_DIR", "STATE", "_REPOS", "_REMOTES", "_NESTED",
                                   "_COMMANDS")}
        stacks_file = AG.SP.STACKS_FILE
        env_home = os.environ.get("HOME")

        def restore():
            g.update(saved)
            AG.SP.STACKS_FILE = stacks_file
            os.environ["HOME"] = env_home or ""
        self.addCleanup(restore)
        g.update(HOME=self.home, REPO_ROOT=self.root, STACK_REPOS_FILE=self.conf, BIN_DIR=os.path.join(self.home, "bin"), STATE=self.home,
                 _REPOS=None, _REMOTES=None, _NESTED=None, _COMMANDS=None)
        AG.SP.STACKS_FILE = cat
        os.environ["HOME"] = self.home

    def path(self, rel):
        return os.path.join(self.root, rel)

    def configure(self, conf):
        with open(self.conf, "w", encoding="utf-8") as f:
            json.dump(conf, f)

    def pick(self, title, note="", text="", stack="example-org", **fields):
        repo, how = AG.resolve_run_cwd({"id": "c1", "t": title, "n": note, "stack": stack, **fields}, text, stack)
        return (os.path.relpath(os.path.realpath(repo), self.root) if repo else None), how


class StackRepoTest(StackRepoBase):
    def test_code_card_without_a_repo_uses_the_code_repo(self):
        self.assertEqual(self.pick("Switch the county foreclosure pull to Arizona"), ("example-org/os", "stack-default"))

    def test_docs_only_card_uses_the_docs_repo(self):
        for title, fields in (("Write the runbook for the county pull", {}),
                              ("Docs: how a lead reaches the closing team", {}),
                              ("Document how the wire check works", {}),
                              ("County pull overview", {"note": "This is documentation-only work."}),
                              ("County pull overview", {"note": "Docs-only.\nSee the wiki."}),
                              ("County pull overview (docs-only)", {}),
                              ("Create the runbook for the county pull", {}),
                              ("County pull overview", {"tags": "docs-only,gr"}),
                              ("County pull overview", {"tags": ["docs-only"]})):
            with self.subTest(title=title, fields=fields):
                self.assertEqual(self.pick(title, **fields), ("example-org/docs", "stack-default"))

    def test_mixed_or_unclear_docs_card_uses_the_code_repo(self):
        for title, note in (("Write the runbook and deploy the county pull", ""),
                            ("Document upload portal loses files", ""),
                            ("Add a docs page to the lead portal", ""),
                            ("Update docs to match, then change the SMS sender", ""),
                            ("Document the fix and change the API timeout", ""),
                            ("Docs: fix the broken build script", ""),
                            ("Fix runbook in the portal returning 500", ""),
                            ("Skip CI for docs-only PRs", ""),
                            ("Fix the docs-only check in CI", ""),
                            ("Add SOP to the lead portal", ""),
                            ("Update docs in the app", ""),
                            ("Document the API errors in code comments", ""),
                            ("Write docs. Fix the parser", ""),
                            ("Add lead export to Google Docs", ""),
                            ("Improve OCR of closing docs", ""),
                            ("Add docs and tests for the parser", ""),
                            ("Update the README and parser", ""),
                            ("Write a README for the lead scraper", ""),
                            ("Docs: search returns 500", ""), ("Docs: search box is slow", ""), ("Docs: 404 on the lead page", ""),
                            ("Create closing docs for the Maricopa deal", ""), ("Fix the docs-only job in CI", ""),
                            ("Update role playbooks for the dispo agent", ""),
                            ("Document every inbound call in the CRM", ""),
                            ("Update docs for the lead API and harden the parser", ""),
                            ("Write a runbook for the county pull; schedule the pull nightly", ""),
                            ("Skip the e2e gate", "Skip the e2e gate when the card is docs-only."),
                            ("County pull", "docs-only PRs still run the gate; skip it"),
                            ("County pull", "This is not docs-only work."),
                            ("County pull", "This isn't docs-only."),
                            ("County pull", "No docs-only change: fix code"),
                            ("County pull", "The last PR was docs only; now change the parser.")):
            with self.subTest(title=title):
                self.assertEqual(self.pick(title, note), ("example-org/os", "stack-default"))

    def test_meta_dev_card_without_a_repo_uses_the_bot_repo(self):
        """Card chief-rename-phases-1-2: the shipped config gives meta-dev its repo, so autogrind does not ask the owner."""
        with open(S.DEFAULTS_FILE, encoding="utf-8") as f:
            self.configure(json.load(f))
        for rel, url in (("tools/omp-discord-bot", "gitlab-rig:owner/omp-discord-bot.git"),
                         ("tools/self-healing-harness", "gitlab-rig:owner/self-healing-harness.git")):
            subprocess.run(["git", "init", "-q", self.path(rel)], check=True)
            subprocess.run(["git", "-C", self.path(rel), "remote", "add", "origin", url], check=True)
        bot = ("tools/omp-discord-bot", "stack-default")
        self.assertEqual(self.pick("Show the new name on the board", stack="meta-dev"), bot)
        self.assertEqual(self.pick("Write the runbook for the job flow", stack="meta-dev"), bot)
        self.assertEqual(self.pick("Fix the tick", "Work in ~/Github/tools/self-healing-harness.", stack="meta-dev")[0],
                         "tools/self-healing-harness")

    def test_stack_without_a_default_still_asks(self):
        repo, how = self.pick("Improve the chart", stack="vertex")
        self.assertEqual((repo, how), (None, "the card and task name no git repo"))
        self.configure({"stacks": {}})
        self.assertIsNone(self.pick("Switch the county foreclosure pull to Arizona")[0])
        self.assertIsNone(self.pick("Fix lint in example-org-os")[0])

    def test_explicit_repo_wins(self):
        tf = "example-org/title-factory"
        self.assertEqual(self.pick("County pull", repo="~/Github/" + tf), (tf, "card"))
        self.assertEqual(self.pick("County pull", text=f"Repo: ~/Github/{tf}\n"), (tf, "task"))
        self.assertEqual(self.pick("County pull", "Repo: ExampleOrgAI/example-org-os. Fix the runner.")[0],
                         "example-org/example-org-os")
        self.assertEqual(self.pick("Fix the title-factory import"), (tf, "named"))

    def test_broken_explicit_repo_still_asks(self):
        self.assertIsNone(self.pick("County pull", text="Repo: ~/Github/example-org/gone-repo-x\n", repo="nope")[0])
        self.assertIsNone(self.pick("County pull", "Repo: UnknownOrg/other-repo")[0])

    def test_repo_none_stays_repoless(self):
        self.assertEqual(self.pick("County pull", text="Repo: none\n")[1], "repoless")

    def test_tie_with_another_repo_still_asks(self):
        g = "~/Github/example-org/"
        for title, note in (("Compare locks: title-factory, example-org-os", ""),
                            ("Sync title-factory with surplus-recovery", ""),
                            ("County pull", f"cwd: {g}title-factory\nDo not use {g}os."),
                            ("County pull", f"Fix in {g}title-factory. Do not touch {g}example-org-os."),
                            ("Fix sync", "Work in title-factory. Work in surplus-recovery. example-org-os reads both.")):
            with self.subTest(title=title, note=note):
                repo, how = self.pick(title, note)
                self.assertEqual((repo, how.startswith("ambiguous:")), (None, True))

    def test_docs_repo_of_another_org_still_asks(self):
        for title in ("Update the README of VendorX/docs", "Write the runbook for https://github.com/VendorX/docs"):
            with self.subTest(title=title):
                self.assertEqual(self.pick(title), (None, "unresolved remote repo: " + title.split()[-1]))

    def test_excluded_default_asks(self):
        self.assertIsNone(self.pick("County pull", "outside ExampleOrgAltAI/example-org-os")[0])

    def test_default_path_must_be_a_repo_in_the_repo_root(self):
        os.makedirs(os.path.join(self.home, "elsewhere"))
        for bad in ("~/Github/example-org/gone", "~/Github/example-org", "~/elsewhere"):
            with self.subTest(bad=bad):
                self.configure({"stacks": {"example-org": {"code": bad}}})
                self.assertIsNone(self.pick("Switch the county pull")[0])

    def test_unresolved_repo_reference_still_asks(self):
        """A card that names a repo which is not here must not start in the default (review of MR !314)."""
        g = "~/Github/example-org/"
        for title, note, text in (("Fix the dialer in ExampleOrgAI/dnc-dialer", "", ""),
                                  ("Fix the dialer in GitHub AcmeCorp/dialer", "", ""),
                                  ("Fix the dialer in VendorX/dnc-dialer", "", ""),
                                  ("Fix the dialer in example-org/dnc-dialer", "", ""),
                                  ("Fix the dialer in acme/dnc-dialer", "", ""),
                                  ("County pull", "See $HOME/Github/example-org/dnc-dialer", ""),
                                  ("County pull", "See /Users/someone/Github/example-org/dnc-dialer", ""),
                                  ("County pull", "See https://github.com/ExampleOrgAltAI/county-portal", ""),
                                  ("County pull", "Repo: county-portal", ""),
                                  ("County pull", "Moved here. Repo: county-portal.", ""),
                                  ("County pull", "", "Repo: county-portal\n"),
                                  ("County pull", "", "Repo: new private repo (to be created)\n"),
                                  ("County pull", "", f"Repo: {g}title-factory-wt-foo\n"),
                                  ("County pull", f"cwd: {g}county-portal", ""),
                                  ("County pull", f"cwd: {g}title-factory-wt-foo", ""),
                                  ("County pull", "cwd: ~/elsewhere", ""),
                                  ("County pull", f"The page is in {g}county-portal.", ""),
                                  ("County pull", f"Compare {g}os and {g}docs. Repo: county-portal", ""),
                                  ("Fix lint in example-org-os", "Repo: county-portal", "")):
            with self.subTest(title=title, note=note, text=text):
                self.assertIsNone(self.pick(title, note, text)[0])

    def test_default_ruled_out_in_the_title_or_by_do_not_touch_asks(self):
        for title, note in (("Fix login, not in ExampleOrgAltAI/example-org-os", ""),
                            ("Fix login, not in example-org-os", ""),
                            ("Fix login outside ~/Github/example-org/os", ""),
                            ("Fix login", "Do not touch example-org-os; this is in the portal."),
                            ("Do not touch example-org-os: fix login", ""),
                            ("Fix login without touching example-org-os", ""),
                            ("Fix login", "No changes to example-org-os."),
                            ("Fix login", "Leave example-org-os alone."),
                            ("Fix login", "Do not commit to example-org-os."),
                            ("Fix login", "Don't make changes in example-org-os."),
                            ("Fix login", "This does not belong in example-org-os."),
                            ("Fix login", "example-org-os is off limits.")):
            with self.subTest(title=title, note=note):
                self.assertIsNone(self.pick(title, note)[0])

    def test_fold_never_breaks_a_tie_with_another_repo(self):
        for title in ("Port the example-org-os login gate to vertex-one", "Copy the retry helper from example-org-os into title-factory"):
            with self.subTest(title=title):
                repo, how = self.pick(title)
                self.assertEqual((repo, how.startswith("ambiguous:")), (None, True))

    def test_same_repo_name_in_another_org_still_asks(self):
        self.assertIsNone(self.pick("County pull", "Fix it in VendorX/example-org-os")[0])
        self.assertFalse(S.same_project("VendorX/example-org-os", "ExampleOrgAltAI/example-org-os", ["ExampleOrgAI/example-org-os"]))
        self.assertTrue(S.same_project("exampleorgai/example-org-os.git", "ExampleOrgAltAI/example-org-os", ["ExampleOrgAI/example-org-os"]))

    def test_docs_check_is_fast_on_blank_lines(self):
        t0 = time.process_time()
        S.docs_only({"t": "County pull", "n": "\n" * 20000})
        self.assertLess(time.process_time() - t0, 8.0)  # a quadratic scan takes minutes; CPU time: CI hosts are loaded

    def test_catalog_keeps_an_unrelated_repo_with_a_common_name(self):
        catalog = MR.discover_local_repos(self.root, self.home) + [{"source": "machine", "slug": "docs", "remote_slug": ""}]
        self.assertIn("docs", [e["slug"] for e in S.drop_duplicates(catalog, S.load(self.conf), home=self.home)])

    def test_no_owner_ask_for_a_defaulted_card(self):
        card = {"id": "c1", "t": "Switch the county pull", "s": "planned", "stack": "example-org"}
        led = {"c1": {"askedMs": 1, "menuId": "9"}}
        due = MR.missing_repo_due([card], [], {}, led, 10**12, resolve_fn=AG.resolve_run_cwd)
        self.assertEqual((due, led), ([], {}))

    def test_ask_never_offers_a_duplicate_of_the_default(self):
        remote = {"source": "gitlab", "sources": ["gitlab"], "name": "example-org-os", "owner": "ExampleOrgAI",
                  "category": "", "slug": "ExampleOrgAI/example-org-os", "remote_slug": "", "description": ""}
        catalog = MR.discover_local_repos(self.root, self.home) + [remote]
        kept = [e["slug"] for e in S.drop_duplicates(catalog, S.load(self.conf), home=self.home)]
        self.assertEqual(sorted(kept), sorted(r for r in REPOS if r != "example-org/example-org-os"))
        old = S.DEFAULTS_FILE
        S.DEFAULTS_FILE = self.conf
        self.addCleanup(setattr, S, "DEFAULTS_FILE", old)
        card = {"id": "c1", "t": "Check example-org-os locks", "stack": "example-org"}
        text = MR.ask_missing_repo([(card, "example-org", "no repo", 1)], {}, dry_run=True, catalog=catalog,
                                   repo_root=self.root)[0]["text"]
        self.assertIn("example-org/os", text)
        self.assertNotIn("📁 ~/Github/example-org/example-org-os", text)
        self.assertNotIn("🦊 GitLab: ", text)

    def answer(self, text, stack="example-org", extra=()):
        """The repo that a free-text answer to the menu gives, or None when autogrind asks again."""
        old = S.DEFAULTS_FILE
        S.DEFAULTS_FILE = self.conf
        try:
            catalog = MR.discover_local_repos(self.root, self.home) + list(extra)
            got = MR.resolve_owner_answer([text], {"stack": stack}, catalog=catalog, repo_root=self.root)
        finally:
            S.DEFAULTS_FILE = old
        return os.path.relpath(got["path"], self.root) if got["kind"] == "local" else got.get("slug")

    OWNER_TEXT = "ExampleOrg OS, everything is ExampleOrg OS unless I say otherwise, like you know, put this in docs repo"

    def test_owner_answer_with_docs_as_an_example_is_the_os_repo(self):
        """Card autogrind-repo-answer-docs-misread (2026-12-24): this exact answer started a job in example-org/docs."""
        for text in (self.OWNER_TEXT, "✏️ Other: " + self.OWNER_TEXT, "Example Org OS ... like put this in docs repo",
                     "Glenn Ross OS, for example not docs", "ExampleOrgOS", "example-org-os", "example org / os", "OS", "Put it in OS.",
                     "Example Org OS except docs work", "Unless I say docs repo, use Example Org OS", "not docs, Example Org OS",
                     "Example Org OS, not docs", "Example Org OS, not the docs or title-factory", "Don't put it in docs, use the OS repo", "Glenn Ross OS",
                     "Don't ask me again it is Example Org OS", "~/Github/example-org/os, not ~/Github/example-org/docs",
                     "not ~/Github/example-org/docs, use ~/Github/example-org/os", "not example-org/docs, use example-org/os",
                     "Everything is Example Org OS unless I say otherwise like you know put this in docs repo",
                     "Everything is Example Org OS unless I say otherwise. Like, you know, put this in docs repo.",
                     "Example Org OS not docs", "not docs use Example Org OS", "No Problem, Example Org OS", "Example Org OS, ok?",
                     "Example Org OS, I told you this already", "Example Org OS and stop asking me", "Example Org OS. Why do you ask?",
                     "It's Example Org OS, okay?", "Put everything in Example Org OS please", "not a new repo, Example Org OS", "the OS repo", "I said Example Org OS"):
            with self.subTest(text=text):
                self.assertEqual(self.answer(text), "example-org/os")

    def test_owner_answer_that_names_docs_is_the_docs_repo(self):
        other = {"source": "github", "name": "docs", "slug": "VendorX/docs", "owner": "VendorX", "category": ""}
        for text in ("docs", "put this in docs repo", "Docs.", "Example Org docs", "like, the docs repo", "Uh, like, docs repo",
                     "Something like docs", "the docs repo, like I said", "...docs", "ExampleOrgAltAI/docs", "docs, not OS",
                     "No put it in docs", "No this goes in docs", "docs, ok?", "This looks like docs", "Should be docs", "Should go in docs",
                     "docs no rush", "Do not create a new repo, use docs", "docs because it is a runbook", "let's go with docs",
                     "let’s use docs", "that's docs", "needs to go in docs", "move it to docs", "docs is fine", "docs works",
                     "the existing docs repo", "Put the runbook in docs", "The runbook goes in docs"):
            with self.subTest(text=text):
                self.assertEqual(self.answer(text), "example-org/docs")
        self.assertEqual(self.answer("Example Org docs", extra=[other]), "example-org/docs")
        self.assertIsNone(self.answer("docs", extra=[other]))

    def test_unclear_owner_answer_asks_again(self):
        for text in ("not docs", "anywhere except docs", "unless I say docs", "Example Org OS and docs", "Example Org", "whatever you think",
                     "Not ~/Github/example-org/docs", "not ExampleOrgAltAI/docs"):
            with self.subTest(text=text):
                self.assertIsNone(self.answer(text))

    def test_owner_answer_that_is_not_plain_asks_again(self):
        """Replies that the first diff review found: each of them must not start a job in a guessed repo."""
        path = "~/Github/example-org/"
        for text in (  # the exception is used
                     "Everything is Example Org OS unless I say otherwise, this one is docs",
                     "Everything is ExampleOrg OS unless I say otherwise, put this one in docs",
                     "Everything is ExampleOrg OS unless I say otherwise this one is docs",
                     "Everything is Example Org OS unless I say otherwise. This one is docs.",
                     "Usually Example Org OS except docs, and this is docs", "Usually Example Org OS except docs and this is docs",
                     "It's always Example Org OS unless I tell you otherwise, so for this one use title-factory",
                     "Unless I say otherwise like ExampleOrgAltAI/docs, use ExampleOrgAltAI/example-org-os",
                     # negative words
                     "It needs its own repo, not part of Example Org OS", "This has nothing to do with Example Org OS",
                     "anything but Example Org OS", "This is not really Example Org OS", "This doesn't look like Example Org OS",
                     "It cannot go in Example Org OS", "It can't live in Example Org OS", "Example Org OS is the wrong repo",
                     "Example Org OS is not the right repo for this", "Example Org OS isn’t right",
                     # questions and delays
                     "Should this go in Example Org OS?", "What is Example Org OS?", "What is Example Org OS", "docs?", "maybe docs?",
                     "Hold off, Example Org OS is being rebuilt", "Not now, I am still changing Example Org OS",
                     # two repos
                     "title-factory? No put it in docs", "title-factory no use docs",
                     "We talked about title-factory, like, just put this in docs", "example-org/os and example-org/docs",
                     # a new repo
                     "Make a new repo, like Example Org OS", "It should be a new private repo, like Example Org OS has",
                     # paths and slugs
                     f"{path}new-portal, copy the setup from {path}docs", "not example-org/docs or example-org/title-factory",
                     f"not {path}docs or {path}title-factory", "This is for the Mac OS app", "Mac OS",
                     # second review: the exception is used without a comma, or for a repo that the catalog does not have
                     "Everything is Example Org OS except this one is docs", "It's all Example Org OS except this one goes in title-factory",
                     "Everything is ExampleOrg OS unless I say docs and I'm saying docs", "Everything is Example Org OS except this one",
                     "Everything is ExampleOrg OS unless I say otherwise, put this in the surplus repo",
                     "Everything is ExampleOrg OS unless I say otherwise, this one is the discord bot",
                     "Everything is ExampleOrg OS unless I say otherwise, the discord bot",
                     "Everything is ExampleOrg OS unless I say otherwise, and I'm saying otherwise",
                     "Everything is ExampleOrg OS but not this one", "Usually it's Example Org OS but this one is for the marketing site",
                     "Usually it's Example Org OS but it belongs to marketing",
                     # second review: words that no list of negative words has
                     "Keep it out of Example Org OS", "Leave Example Org OS alone", "anywhere but Example Org OS", "anywhere but docs",
                     "Keep this out of docs", "Quit putting stuff in docs", "Docs? No.", "Maybe docs? idk",
                     "Not sure, maybe Example Org OS", "Hold on, I'm still changing Example Org OS",
                     "Cancel this, Example Org OS already has it", "Make a repo for this, same setup as Example Org OS",
                     "The title-factory thing, like just put it in docs", "Example Org OS is being rebuilt",
                     "Example Org OS, the old code is in example-org/title-factory",
                     # third review: a correction, a comparison or a delay
                     "Example Org OS, I mean the dialer", "Example Org OS, sorry, I meant the county portal", "Example Org OS, no the dialer",
                     "Example Org OS, or maybe the county portal", "The lead portal, like Example Org OS", "Example Org OS, the dialer",
                     "The county portal repo, it's for Example Org OS", "The county portal repo, like the docs repo",
                     "Example Org OS, don't start yet", "Example Org OS, on hold", "docs, don't start yet"):
            with self.subTest(text=text):
                self.assertIsNone(self.answer(text))

    def test_loose_words_in_an_owner_answer_ask_again(self):
        """Card autogrind-repo-answer-loose-words: the head review of 3568e9f7 found these replies."""
        for text in (  # a word that can name another place
                     "ExampleOrg OS unless I say otherwise, put it in the runbook repo", "This needs title factory", "Example Org OS, the runbook repo",
                     "docs, the runbook repo", "It works with title factory", "Example Org OS already works", "Title factory is all set",
                     "Everything is Example Org OS unless I say otherwise, this needs the runbooks", "Example Org OS needs it",
                     # a refusal of more than one word
                     "Docs? No way.", "docs? No thanks", "Docs? Absolutely not.", "docs, not really", "docs, no, no", "Docs? Of course not",
                     "docs. I don't think so", "Docs? Hell no!", "docs, never", "docs no", "Example Org OS? Nope, not that", "Docs? Forget it.",
                     # a repo as the model for another one
                     "I want a repo like Example Org OS", "I'd like a repo like docs", "I want one like Example Org OS", "Give me a repo like docs",
                     "I want a repository just like Example Org OS", "I want something like Example Org OS", "It should be like Example Org OS",
                     "Create a repo like Example Org OS", "new repo just like Example Org OS", "Create a repo similar to docs",
                     "Put it in a repo like docs", "I want one, like Example Org OS", "I'd like something like Example Org OS",
                     "It should be like ExampleOrgAltAI/docs", "It needs its own repository, Example Org OS", "separate repository, docs",
                     "Make a new repository based on ExampleOrgAltAI/docs",
                     # the runbook has another place
                     "Example Org OS, the runbook goes in the wiki", "Example Org OS, the runbook in the county portal",
                     "Example Org OS. This runbook goes in the wiki.", "docs, this runbook goes in Notion",
                     # more refusals, also after an exact slug or path
                     "Docs? Hard no.", "Docs? That's a no.", "Docs? Yeah, no.", "Docs? Heck no", "Docs? I said no", "Docs? I think not",
                     "Docs? I'd rather not", "Docs? It doesn't belong there", "Docs? By no means", 'Docs? "No way."', "Docs? **No way**",
                     "Docs? It doesn’t belong there", "ExampleOrgAltAI/docs? No way.", "ExampleOrgAltAI/docs, absolutely not",
                     "~/Github/example-org/docs? No way", "tif/png", "PNGs/JPGs", "frontend/backend",
                     "Docs? Not even close.", "Docs? No sir.", "Docs? Not in a million years.", "Docs? Not what I want.", "Docs? Bad idea.",
                     "Docs? It isn't docs.", "ExampleOrgAltAI/docs? Not even close.", "ExampleOrgAltAI/docs? That's wrong.",
                     "ExampleOrgAltAI/docs, wrong repo", "ExampleOrgAltAI/docs. That's the wrong repo.", "ExampleOrgAltAI/docs, no that's the wrong repo",
                     "~/Github/example-org/docs, wrong repo", "ExampleOrgAltAI/docs, never mind", "ExampleOrgAltAI/docs, not yet", "docs, not even close",
                     "Example Org OS, add it to the runbooks", "Word/PDF",
                     # an exact slug does not hide a second repo or a new one
                     "ExampleOrgAltAI/docs, no let's use title factory", "ExampleOrgAltAI/docs. This needs title factory.", "docs or voice/agent",
                     "ExampleOrgAltAI/docs or title factory works", "~/Github/example-org/docs, no let's use title factory",
                     "Example Org OS. I don't want one like last time, create a new repo.", "Example Org OS, put it in the runbook",
                     # two words for a choice
                     "PNG/JPG", "Send the PNG/JPG logo", "png/jpg please", "inbound/outbound", "SMS/email", "docs/os", "docs/title-factory"):
            with self.subTest(text=text):
                self.assertIsNone(self.answer(text))

    def test_clear_owner_answers_near_the_loose_words(self):
        for text, repo in (("Example Org OS, send the PNG/JPG logo", "os"), ("I'd like docs", "docs"), ("I would like Example Org OS", "os"),
                           ("docs, no new repo", "docs"), ("Put the runbook in docs", "docs"), ("docs works.", "docs"),
                           ("It needs to go in Example Org OS", "os"), ("put it in like docs", "docs"), ("docs, no rush", "docs"),
                           ("No, docs", "docs"), ("Example Org OS, no problem", "os"), ("docs, not a new repository", "docs"),
                           ("docs, no hurry", "docs"), ("docs, not urgent", "docs"), ("docs, don't worry about it", "docs"),
                           ("docs. Never ask me again.", "docs"), ("Example Org OS, don't break anything", "os"),
                           ("Example Org OS. Do not deploy.", "os"), ("Example Org OS, not the dialer", "os"), ("this needs to go to docs", "docs"),
                           ("it needs to be docs", "docs"), ("Put the runbooks in docs", "docs"), ("Add the runbook to docs", "docs"),
                           ("The runbook is in docs", "docs"), ("docs works, thanks", "docs"), ("docs works for this", "docs"),
                           ("set it to docs", "docs"), ("yeah like docs", "docs"), ("I think like docs", "docs"), ("Docs? Yes.", "docs"), ("ExampleOrgAltAI/docs, fix the wrong link", "docs"), ("set repo to docs", "docs"), ("Docs? Yeah that works", "docs"), ("no just docs", "docs"),
                           ("~/Github/example-org/title-factory, update the docs too", "title-factory"), ("so like docs", "docs"),
                           ("~/Github/example-org/os, it's a Example Org OS bug", "os"), ("ExampleOrgAltAI/docs, it's a docs change", "docs"), ("docs? yeah sure, it's a runbook", "docs"),
                           ("ExampleOrgAltAI/docs, don't forget", "docs"), ("ExampleOrgAltAI/docs. Do not work on main", "docs"),
                           ("I think docs works", "docs"), ("set the repo to docs", "docs"), ("no let's use docs", "docs"),
                           ("seems like ExampleOrgAltAI/docs", "docs"), ("docs, not that hard", "docs")):
            with self.subTest(text=text):
                self.assertEqual(self.answer(text), "example-org/" + repo)

        self.assertEqual(self.answer("clone voice/agent"), "voice/agent")
        for text in ("create a repo named for-sale", "create a repo for-sale", "create repo: for-sale"):
            self.assertTrue(self.answer(text).endswith("/for-sale"), text)

    def test_the_reason_does_not_change_the_order_of_the_menu(self):
        os.rename(self.path("example-org/title-factory"), self.path("example-org/example-org-title-factory"))
        card = {"id": "c1", "t": "Fix login in the county portal repo", "stack": "example-org"}
        why = f"no repo ({self.pick(card['t'])[1]})"
        self.assertIn(S.DEFAULT_KEPT, why)
        text = MR.ask_missing_repo([(card, "example-org", why, 1)], {}, dry_run=True, repo_root=self.root,
                                   catalog=MR.discover_local_repos(self.root, self.home))[0]["text"]
        options = json.loads(text.split("```ask\n")[1].split("\n```")[0])["questions"][0]["options"]
        self.assertTrue(options[0]["label"].endswith("example-org/os"), options[0])

    def test_other_owner_answers_stay_the_same(self):
        self.assertEqual(self.answer("title-factory"), "example-org/title-factory")
        self.assertEqual(self.answer("title factory"), "example-org/title-factory")
        self.assertEqual(self.answer("use acme/unless-tool please"), "acme/unless-tool")
        self.assertEqual(self.answer("vertex-one", stack="vertex"), "trading/vertex-one")
        self.assertIsNone(self.answer("my OS is broken", stack="vertex"))  # a short name counts for its own stack only

    def test_owner_answer_sets_the_os_repo_on_the_card(self):
        asks = os.path.join(self.home, "asks.json")
        led = {"c1": {"menuId": "900", "qid": "q1", "stack": "example-org", "options": []}}
        card = {"id": "c1", "t": "Get the logo on calls", "s": "waiting", "stack": "example-org"}
        ran = []

        def run(cmd, **_kw):
            ran.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, "c1 -> planned", "")
        old, find = S.DEFAULTS_FILE, MR.find_menu_answer
        S.DEFAULTS_FILE, MR.find_menu_answer = self.conf, lambda *_a, **_k: {"menuId": "900", "texts": [self.OWNER_TEXT]}
        try:
            got = MR.apply_missing_repo_answers([card], led, asks_path=asks, repo_root=self.root, run_fn=run,
                                                catalog=MR.discover_local_repos(self.root, self.home))
        finally:
            S.DEFAULTS_FILE, MR.find_menu_answer = old, find
        self.assertEqual([r["repo"] for r in got], [self.path("example-org/os")])
        self.assertIn(["mc", "field", "c1", "repo", self.path("example-org/os")], ran)

    def test_answer_reading_is_fast(self):
        for text in ("not the " * 20000, "like " * 30000, ", like" * 20000, "unless " * 20000, "example org " * 10000, "or , " * 20000,
                     " " * 100000 + "x", "docs or " * 5000, "/" * 4000, "./" * 2000, "e.g. " * 20000, ". " * 50000):
            with self.subTest(text=text[:8]):
                t0 = time.process_time()
                self.answer(text)
                self.assertLess(time.process_time() - t0, 8.0)

    def test_load_ignores_bad_files(self):
        self.assertEqual(S.load(os.path.join(self.home, "none.json")), {})
        for bad in ([], {"stacks": []}, {"stacks": {"a": {"docs": "x"}, "b": 1}}):
            self.configure(bad)
            self.assertEqual(S.load(self.conf), {})

    def rename_to_live_names(self):
        for old, name in (("title-factory", "example-org-title-factory"), ("surplus-recovery", "surplus-funds-recovery")):
            os.rename(self.path("example-org/" + old), self.path("example-org/" + name))
            subprocess.run(["git", "-C", self.path("example-org/" + name), "remote", "set-url", "origin",
                            f"https://github.com/owner/{name}.git"], check=True)

    def test_stack_name_is_no_repo_name(self):
        self.rename_to_live_names()
        self.assertEqual(self.pick("Docs: example-org lead flow"), ("example-org/docs", "stack-default"))
        self.assertEqual(self.pick("Fix the example-org lead flow"), ("example-org/os", "stack-default"))

    def assertAsks(self, cases, **kw):
        for case in cases:
            with self.subTest(case=case):
                self.assertIsNone(self.pick(*case, **kw)[0])

    def test_tie_of_the_default_and_its_clone_uses_the_default(self):
        for title, note in (("Fix lint in example-org-os", ""), ("Write the runbook for example-org-os", ""),
                            ("Fix lint in example-org-os", "The lead page is slow. No error is shown."),
                            ("example-org-os lead page: add a filter", ""), ("Fix the lead page", "The page is in example-org-os."),
                            ("Fix the lead page", "- Work in `example-org-os`\n- Add a test")):
            with self.subTest(title=title, note=note):
                self.assertEqual(self.pick(title, note), ("example-org/os", "stack-default"))
        self.assertEqual(self.pick("example-org-os: the lead page does not load"),  # a negative word next to the name
                         (None, "ambiguous: ~/Github/example-org/example-org-os, ~/Github/example-org/os"
                                + S.DEFAULT_KEPT + "the card text can rule it out"))

    def test_partial_word_outside_the_stack_folder_uses_the_default(self):
        subprocess.run(["git", "init", "-q", self.path("fun/browser-decomp-games")], check=True)
        self.assertEqual(self.pick("Fix the browser login"), ("example-org/os", "stack-default"))
        self.assertAsks([("Fix the browser-decomp login",)])

    def test_cards_of_the_three_reviews_that_ask(self):
        g = "~/Github/example-org/"
        cases = [("Fix the import in ExampleOrgAltAI/title-factory", f"Work in a worktree, not in {g}title-factory."),
                 ("County pull", f"The code is in {g}tools/podscan-scraper."),
                 ("Fix login, not in example-org/os",),
                 ("Write the runbook for the county pull", "Not in example-org/docs, put it in the wiki"),
                 ("Fix webhook retries in ExampleOrgAltAI/webhooks",), ("Fix the login in github.com/ExampleOrgAltAI/dialer",),
                 ("Fix the dialer in ExampleOrgAI/dnc-dialer",), ("Fix it in VendorX/example-org-os",),
                 ("Fix the release job in ExampleOrgAltAI/runner",), ("Fix acme/dialer retries",), ("Fix the dialer in acme/dialer",), ("Fix the acme/dialer retries",),
                 ("The vendorx/dialer login fails",), ("ACME/dialer: fix retries",), ("jeff/dialer: fix retries",),
                 ("County pull", "Start a new codebase."), ("Fix retries", "The code is in the dialer monorepo"),
                 ("Fix retries", "code-base: county-portal"), ("Fix retries", "Code: acme/webhooks"), ("Fix retries", "- acme/webhooks"),
                 ("Finish PR grtf#9",), ("Add the Barbera calls to the knowledge base",), ("Ingest the Barbera calls into the KB",),
                 ("Fix login", "Do not change code in other apps, e.g. in example-org-os."), ("Fix retries", "**Project:** acme/dialer"), ("Fix retries", "acme/webhooks#12 has the bug"),
                 ("County pull", "Repo: county-portal"), ("County pull", "GitHub repo: dnc-dialer"),
                 ("County pull", "> Repo: dnc-dialer"), ("County pull", "[repo: dnc-dialer]"),
                 ("County pull", "This is in the county-portal repo."), ("County pull", f"cwd: {g}county-portal"),
                 ("County pull", "", f"Repo: {g}title-factory-wt-foo\n"), ("County pull", "The code is in ~/code/county-portal")]
        cases += [("Fix login", note) for note in (
            "Do not touch: example-org-os", "Off limits: example-org-os", "No changes to example-org-os.", "Leave example-org-os alone.",
            "Out of scope: example-org-os", "Do not touch:\n- the lead table\n- example-org-os", "## Out of scope\n\nexample-org-os",
            "Do not touch\nexample-org-os", "Do not touch these\n* example-org-os", "Do not touch the `example-org-os` code.",
            "The pattern is in example-org-os. Do not change it.", "example-org-os is read-only.",
            "Do not touch:\nexample-org-os", "Do not touch:\n\nexample-org-os", "**Off limits:**\nexample-org-os", "Do not:\nwork in example-org-os",
            "Do not touch:\n– example-org-os", "Do not touch:\n- the lead table\n\nexample-org-os", "example-org-os must be left alone.",
            "Avoiding example-org-os", "Skipping example-org-os for now", "example-org-os is legacy, the portal has its own code",
            "example-org-os is on hold", "⛔ example-org-os", "Use example-org-os as a reference.", "Do not touch this. It is example-org-os.",
            "example-org-os must wait", "Out of scope\n\n- example-org-os", "**Out of scope**\n\n- the lead table\n- example-org-os", "- Do not touch:\n  - example-org-os",
            "# Out of scope\n- example-org-os", "## Out of scope\n### Code\n- example-org-os", "Keep example-org-os unchanged.",
            "example-org-os stays as it is.", "Split the dialer out of example-org-os", "This doesnt belong in example-org-os",
            "example-org-os is the wrong place for this.", "Everything but example-org-os.", "example-org-os already has the fix.",
            "Port the lead form from example-org-os to the marketing app", "Same retry pattern as example-org-os.", "Don’t change example_org_os or example-org-os.")]
        self.assertAsks(cases)

    def test_two_words_for_a_choice_are_no_repo(self):
        """Card autogrind-repo-answer-docs-misread: the logo card got a repo menu although the stack has a default."""
        title = "Retell: get the Example Org logo on outbound calls (waiting for Retell support reply)"
        for note in ("", "Hold until the Retell human teammate replies about the logo. Do not cancel or resubmit the application. "
                         "Ask Twilio only if Retell says no.",
                     "Show it on inbound/outbound calls.", "Send the PNG/JPG logo.", "Files: png/jpg", "Ask by SMS/email.",
                     "For buyers/sellers."):
            with self.subTest(note=note):
                self.assertEqual(self.pick(title, note), ("example-org/os", "stack-default"))
        self.assertAsks([("Fix the login in calls/dialer",), ("Fix the login in acme/calls",), ("Fix the login in voice/agent",),
                          ("Port the parser from email/import",), ("Fix login", "Code: voice/agent"),
                          ("Fix login", "Clone voice/agent and fix it"), ("Fix login", "Push to voice/agent"),
                          ("Fix login", "Open a PR on voice/agent")])
        self.assertEqual(S.names_a_repo("Fix acme/dialer#12"), "acme/dialer#12")
        self.assertTrue(S.names_a_repo("Fix the login in web/app", {"web"}))

    def test_a_kept_ask_says_why_the_default_was_not_used(self):
        for title, note, why in (("Fix the acme/dialer retries", "", 'the card text "acme/dialer" can mean another repo'),
                                 ("Fix the lead page in the title factory style", "", "the card text has the name of repo title-factory"),
                                 ("Fix lint in example-org-os", "Leave example-org-os alone.", "the card text can rule it out")):
            with self.subTest(title=title):
                repo, how = self.pick(title, note)
                self.assertIsNone(repo)
                self.assertTrue(how.endswith(S.DEFAULT_KEPT + why), how)
        text = MR.build_missing_repo_ask({"id": "c1", "t": "x"}, [], stack="example-org", reason=f"no repo ({how}; add a line)",
                                         repo_root=self.root)[0]
        self.assertIn(why, text)
        self.configure({"stacks": {"example-org": {"code": "~/Github/example-org/gone"}}})
        self.assertIn("it is not a git repo on this machine", self.pick("Switch the county pull")[1])

    def test_named_clone_stays_the_answer(self):
        self.assertEqual(self.pick("County pull", "Work in ExampleOrgAI/example-org-os, not in ExampleOrgAltAI/example-org-os. "
                                   "Same retry pattern as title-factory.")[0], "example-org/example-org-os")

    def test_other_repo_named_with_fewer_mentions_asks(self):
        for name in ("omp-discord-bot", "darkfactory"):
            subprocess.run(["git", "init", "-q", self.path("tools/" + name)], check=True)
        self.assertAsks([("Rotate the darkfactory-production DB password",), ("Upgrade @darkfactory/title",), ("Fix darkfactory.yml",)])
        self.assertAsks([("Port the example-org-os login gate to omp-discord-bot",),
                         ("Port the example-org-os login gate", "example-org-os has the gate. title-factory gets it."),
                         ("County pull", "Same as title-factory, but outside title-factory.")])
        for rel in ("tools/podscan-scraper", "capital/fundly"):
            subprocess.run(["git", "init", "-q", self.path("example-org/" + rel)], check=True)
        self.assertAsks([("Fix the podscan scraper",), ("Fix fundly login",)])
        self.rename_to_live_names()  # "title-factory" is now only a part of a folder name
        AG._REPOS = AG._REMOTES = AG._NESTED = None
        subprocess.run(["git", "init", "-q", self.path("example-org/liftgpt-cli")], check=True)
        self.assertAsks([("Port the example-org-os login gate to title-factory",), ("Move surplus leads into title-factory",),
                         ("Share the liftgpt login with surplus",), ("Title factory: add the county lookup",),
                         ("Fix title_factory login",), ("Fix the example-org-title-factory.yml job",), ("TitleFactory login fails",),
                         ("County pull", "The page is https://title-factory.vercel.app/login"),
                         ("Send lead alerts to the omp discord bot",), ("Add the example-org-os login gate to surplus",),
                         ("LiftGPT: send deals to example-org-os",),
                         ("Surplus: fix login", "Use the 2FA helper in example-org-os. Add a test.")])

    def test_repo_that_is_only_in_the_cached_catalog_asks(self):
        title = "Fix the health check in telecom-trust-gateway"
        self.assertEqual(self.pick(title), ("example-org/os", "stack-default"))
        for conf, want in (({"github": [], "gitlab": [{"name": "telecom-trust-gateway"}]}, None), ({"github": 5}, "example-org/os"),
                           ([], "example-org/os")):
            with open(os.path.join(self.home, MR.CATALOG_CACHE_NAME), "w", encoding="utf-8") as f:
                json.dump(conf, f)
            self.assertEqual(self.pick(title)[0], want)

    def test_ambiguous_answer_has_every_repo(self):
        for n in range(4):
            subprocess.run(["git", "init", "-q", self.path(f"tools/tool-{n}x")], check=True)
        why = AG.repo_choice({"id": "c1", "t": "Compare " + " ".join(f"tool-{n}x" for n in range(4))}, "", "example-org")[1]
        self.assertEqual((len(why.repos), why.count("tool-")), (4, 3))

    def test_answer_is_the_same_after_the_task_file_is_written(self):
        old = AG.MCDIR
        AG.MCDIR = self.home
        self.addCleanup(setattr, AG, "MCDIR", old)
        for card, want in (({"t": "Switch the county pull", "n": "The old one does not load."}, "example-org/os"),
                           ({"t": "Fix lint in example-org-os", "n": "The page is slow."}, "example-org/os"),
                           ({"t": "Fix the lead page", "n": "The page is in example-org-os."}, "example-org/os"),
                           ({"t": "Write the runbook for the county pull"}, "example-org/docs"),
                           ({"t": "Fix login", "n": "📨 answered: yes, go ⏪ before: The page is slow in example-org-os."}, "example-org/os"),
                           ({"t": "Finish the county pull", "l": "https://github.com/ExampleOrgAltAI/webhooks/pull/5"}, None)):
            card = {"id": "gr-github-lookup-not-green", "stack": "example-org", **card}
            with open(AG.write_task_from_card(card), encoding="utf-8") as f:
                for text in ("", f.read()):
                    with self.subTest(card=card, text=bool(text)):
                        repo = AG.resolve_run_cwd(card, text, "example-org")[0]
                        self.assertEqual(repo and os.path.relpath(repo, self.root), want)

    PR206 = "https://github.com/ExampleOrgAltAI/example-org-os/pull/206"
    MR9 = "https://omarchy-rig.example.ts.net:8446/ExampleOrgAI/example-org-os/-/merge_requests/9"
    DOCS = "https://github.com/ExampleOrgAltAI/docs/"
    # The live card of the owner's complaint: the ask said that the word "github", which is only in the PR link, can mean
    # another repo.
    OWNER_FLOW = {"id": "gr-owner-flow-notes", "area": "example-org", "stack": "example-org", "l": PR206,
                  "t": "Example Org: half-way price rule, $100k planned fee, calls and texts, always a double close",
                  "tags": ["example-org", "auction", "pricing", "docs"],
                  "src": "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001690304512"}

    def both(self, card):
        """The repo of the card before and after its task file exists."""
        old = AG.MCDIR
        AG.MCDIR = self.home
        try:
            path = AG.write_task_from_card(card)
            with open(path, encoding="utf-8") as f:
                texts = ("", f.read())
            os.remove(path)
            got = [AG.resolve_run_cwd(card, text, card["stack"])[0] for text in texts]
        finally:
            AG.MCDIR = old
        return [repo and os.path.relpath(repo, self.root) for repo in got]

    def test_owner_card_with_a_pr_in_the_default_repo_starts_there(self):
        """Card autogrind-repo-default-offer (owner 2026-12-27: "we should default to Example Org OS")."""
        for link in (self.PR206, self.MR9, f"{self.PR206},{self.MR9}"):  # MR9 is in a listed copy of the repo
            with self.subTest(link=link):
                card = {**self.OWNER_FLOW, "l": link}
                self.assertEqual(self.both(card), ["example-org/os"] * 2)
                led = {card["id"]: {"askedMs": 1, "menuId": "9"}}
                self.assertEqual(MR.missing_repo_due([card], [], {}, led, 10**12, resolve_fn=AG.resolve_run_cwd), [])

    def test_a_link_into_a_default_repo_picks_it(self):
        tree = self.path("example-org/os-wt-turn-a-lead")
        for title, note, link, want in (
                ("County pull", "", self.PR206.replace("pull/206", "blob/main/README.md"), "os"), ("County pull", "", self.DOCS + "pull/3", "docs"),
                ("Fix the typo in the lead flow page", "", self.DOCS + "issues/12", "docs"), ("Write the county runbook", "", self.PR206, "os"),
                ("County pull", f"See {self.PR206}.", self.PR206, "os"), ("Finish example-org-os#206", "", self.PR206, "os"),
                ("Fix the retry", "The code is on GitHub.", self.PR206, "os"), ("The GitHub check for the price rule is red", "", self.PR206, "os"),
                ("County pull", "", "https://omarchy-rig.example.ts.net:8446/ExampleOrgAI/docs/-/merge_requests/9", "docs"),
                ("County pull", "", "ExampleOrgAltAI/docs#3", "docs"), ("County pull", "", f"[PR]({self.DOCS}pull/3)", "docs"),
                ("County pull", "", f"{self.DOCS}pull/3 (merged)", "docs"), ("County pull", f"See {self.MR9}.", self.MR9, "os"),
                ("Fix the runner in ExampleOrgAI/example-org-os", "", self.MR9, "os"),
                ("County pull", "The example-org-os PR needs a rebase.", self.PR206, "os"), ("County pull", "example-org-os#206 is open.", self.PR206, "os"),
                ("Finish PR #226 (example-org-os): left open after card gr-no-licence-states ended", "", self.PR206, "os"),
                ("Signed-in live check", f"mc-spawn: tab lead check (wB:p52R) in worktree {tree} (ws/turn-a-lead)", self.PR206, "os")):
            with self.subTest(title=title, note=note, link=link):
                card = {"id": "c1", "t": title, "n": note, "stack": "example-org", "l": link}
                self.assertEqual(self.both(card), ["example-org/" + want] * 2)
        self.assertEqual(self.pick("County pull", src=self.PR206), ("example-org/os", "stack-default"))

    def test_a_link_into_a_default_repo_does_not_beat_the_text(self):
        self.assertEqual(self.pick("County pull", "Work in title-factory.", l=self.PR206)[0], "example-org/title-factory")
        self.assertEqual(self.pick("County pull", "Work in surplus.", l=self.PR206)[0], "example-org/surplus-recovery")
        self.assertEqual(self.pick("County pull", text="Repo: none\n", l=self.PR206)[1], "repoless")
        self.assertAsks([("County pull", note) for note in (
            "example-org-os is not open for changes. Build it in the portal.", "Work in nextauthjs/next-auth.js", "Do not touch example-org-os.",
            f"Not in {self.PR206}.", "Not in example-org-os#206.", "Make a new private repo for this.", "Repo: county-portal", "GitHub: dnc-dialer",
            "Fix it in GitLab dnc-dialer.", "Retry GitHub acme/dialer calls", "GitHub `acme/dialer` fails", "GitHub: dialer", "GitHub dnc_dialer fails",
            "The work is in https://github.com/ExampleOrgAltAI/county-portal.", "Port VendorX/example-org-os#4",
            "mc-spawn: tab x (wB:p1) in worktree ~/Github/example-org/title-factory-wt-x (ws/x)")], l=self.PR206)
        tf = "https://github.com/ExampleOrgAltAI/title-factory/pull/4"
        for link in (tf, f"{self.PR206},{tf}", f"{self.PR206}|{tf}", f"{self.PR206}&{tf}", f"{self.PR206},{self.DOCS}pull/3",
                     f"{self.PR206}|{self.DOCS}pull/3", "https://github.com/VendorX/example-org-os/pull/1"):
            self.assertAsks([("County pull",)], l=link)
        self.assertAsks([("County pull", "Fix it in example-org-os.")], l=self.DOCS + "pull/3")
        self.assertAsks([("County pull",)], l=self.PR206, src=tf)
        docs3, docs_mr = self.DOCS + "pull/3", "https://omarchy-rig.example.ts.net:8446/ExampleOrgAI/docs/-/merge_requests/9"
        parser, os_, tf_ = "Fix the title-factory parser", "example-org/os", "example-org/title-factory"
        two = f"{self.PR206},{self.MR9}"
        for title, note, links, bare, filed in (  # without and with the task file; a link is never a second vote for its repo
                ("County pull", "Work in title-factory.", {"l": self.MR9}, tf_, tf_), ("County pull", "Work in title-factory.", {"l": two}, tf_, tf_),
                (parser, "The parser lives in title-factory.", {"src": self.MR9}, tf_, tf_), (parser, "", {"l": two}, tf_, None),
                (parser, "", {"l": self.PR206, "src": self.MR9}, tf_, None), (parser, f"Follow-up of {self.PR206}.", {"l": self.MR9}, None, None),
                (parser, "", {"l": docs_mr}, tf_, tf_), ("Fix the vertex-one chart", "", {"l": docs_mr}, "trading/vertex-one", "trading/vertex-one"),
                ("Example Org OS lead page", "", {"l": docs_mr}, os_, os_), ("County pull", "Do not touch example-org-os.", {"l": two}, None, None),
                ("County pull", "", {"l": f"{two},{tf}"}, None, None), ("County pull", "", {"l": f"{two},{docs3}"}, None, None),
                ("County pull", "", {"l": f"{docs3},{docs_mr},{tf}"}, None, None), ("County pull", "", {"l": f"{self.MR9},{tf}"}, None, None),
                ("County pull", "", {"l": self.PR206, "src": docs3}, None, None), ("County pull", "", {"l": f"{self.PR206} {docs3}"}, None, None),
                ("Update the Example Org docs page", f"Follow-up of {self.PR206}.", {}, None, None),
                ("Fix the typo in the Example Org docs", "See example-org-os#206.", {}, None, None)):
            with self.subTest(title=title, note=note, links=links):
                self.assertEqual(self.both({"id": "c1", "t": title, "n": note, "stack": "example-org", **links}), [bare, filed])
        clone = "example-org/example-org-os"  # the note bans the default itself: no redirect from the named clone
        for note in ("Work in ExampleOrgAI/example-org-os. Do not touch ExampleOrgAltAI/example-org-os.", "Work in ExampleOrgAI/example-org-os. Never change example-org/os.",
                     "Not in ExampleOrgAltAI/example-org-os. The work is in ExampleOrgAI/example-org-os.", f"Work in ExampleOrgAI/example-org-os. Not in {self.PR206}.",
                     "Do not touch example-org/os. Fix the runner. Repo: ExampleOrgAI/example-org-os."):
            for link in (self.PR206, self.MR9):
                with self.subTest(note=note, link=link):
                    card = {"id": "c1", "t": "Fix the GitLab runner", "n": note, "stack": "example-org", "l": link}
                    self.assertEqual(self.both(card), [clone] * 2)
        for title, repo in (("Finish the runbook", "docs"), ("Write the runbook for x", "os")):
            self.assertAsks([(title, f"mc-spawn: tab x (wB:p1) in worktree {self.path('example-org/' + repo)}-wt-x (ws/x)")])

    def test_a_feature_of_a_git_host_does_not_rule_the_default_out(self):
        for title in ("Fix the GitHub login", "Fix the GitHub Actions job", "Show the gitlab status on the board", "Rotate the GitHub token"):
            with self.subTest(title=title):
                self.assertEqual(self.pick(title), ("example-org/os", "stack-default"))
        self.assertAsks([("Fix the retry in the dialer", "GitHub: dialer"), ("Clone the dialer from GitHub and fix the retry",),
                         ("Fix the retry", "Clone dnc-dialer. It is on GitHub."), ("Fix the dialer", "GitHub: dnc_dialer"),
                         ("Fix the GitHub api-gateway",), ("Fix GitHub actions/checkout",), ("Fix github.com/acme/api",), ("Fix the GitHub login in acme/dialer",)])

    def options(self, card, catalog):
        old = S.DEFAULTS_FILE
        S.DEFAULTS_FILE = self.conf
        self.addCleanup(setattr, S, "DEFAULTS_FILE", old)
        text = MR.ask_missing_repo([(card, "example-org", "no repo", 1)], {}, dry_run=True, catalog=catalog, repo_root=self.root)[0]["text"]
        return json.loads(text.split("```ask\n")[1].split("\n```")[0])["questions"][0]

    def test_ask_lists_the_default_repo_first_as_recommended(self):
        catalog = MR.discover_local_repos(self.root, self.home)
        gone = [e for e in catalog if not e["path"].endswith("example-org/os")]  # a cached catalog without the default
        for title, first in (("Sync title-factory with surplus-recovery", "os"), ("Fix the acme/dialer retries", "os"),
                             ("Write the runbook for title-factory", "docs")):
            for cat in (catalog, gone, []):
                with self.subTest(title=title, catalog=len(cat)):
                    q = self.options({"id": "c1", "t": title, "stack": "example-org"}, cat)
                    self.assertEqual((q["options"][0]["label"], q["recommended"]), (f"📁 ~/Github/example-org/{first}", 0))
                    self.assertIn(f"Recommended: ~/Github/example-org/{first}", q["question"])
                    labels = [o["label"] for o in q["options"] if isinstance(o, dict)]
                    self.assertEqual(len(labels), len(set(labels)))
                    self.assertNotIn("example-org/example-org-os", " ".join(labels))
                    self.assertLessEqual(len(labels), MR.MAX_CANDIDATES + 1)
        for link, first in ((self.DOCS + "pull/3", "docs"), (self.PR206, "os"), (f"{self.PR206},{self.DOCS}pull/3", "os")):
            q = self.options({"id": "c1", "t": "Fix the typo", "n": "The repo README is wrong.", "l": link, "stack": "example-org"}, catalog)
            self.assertEqual((q["options"][0]["label"], q["recommended"]), (f"📁 ~/Github/example-org/{first}", 0))
        self.assertIn("title-factory", json.dumps(self.options({"id": "c1", "t": "Sync title-factory", "stack": "example-org"}, catalog)))
        moved = [{**e, "path": self.path("example-org/gone")} if e["path"].endswith("example-org/docs") else e for e in catalog]
        self.configure({"stacks": {"example-org": {"code": "~/Github/example-org/os", "docs": "~/Github/example-org/gone"}}})
        self.assertTrue(self.options({"id": "c1", "t": "Write the runbook for x", "stack": "example-org"}, moved)["options"][0]["label"].endswith("/os"))
        self.assertEqual(self.options({"id": "c1", "t": "Write the runbook for x", "stack": "example-org"}, catalog)["recommended"], 0)
        self.configure({"stacks": {}})
        self.assertNotIn("recommended", self.options({"id": "c1", "t": "Sync title-factory", "stack": "example-org"}, catalog))

    def test_defaulted_card_can_take_a_boat_lane(self):
        seen = []
        self.addCleanup(setattr, AG.mc_boat, "resolve_boat_env", AG.mc_boat.resolve_boat_env)
        AG.mc_boat.resolve_boat_env = lambda mode, repo, **kw: seen.append(repo) or "base"
        card = {"id": "c1", "t": "Switch the county pull", "stack": "example-org"}
        self.assertTrue(AG._boat_routable(card, "example-org", "", "auto"))
        self.assertEqual(seen, [self.path("example-org/os")])
        self.assertFalse(AG._boat_routable({"id": "c2", "t": "Improve the chart", "stack": "home"}, "home", "", "auto"))

    def test_odd_card_fields_do_not_raise(self):
        for fields in ({"tags": 5}, {"tags": None}, {"tags": "docs-only"}, {"l": 5}, {"l": "https://docs.google.com/document/d/x", "n": "Do not touch:\n- the lead table"}):
            with self.subTest(fields=fields):
                self.assertTrue(self.pick("County pull", **fields)[0])

    def test_text_checks_are_fast(self):
        for blob in ("/a" * 50000, "a/" * 50000, "x\n" * 50000, "\n" * 100000, " " * 100000, "-" * 100000, "repo" * 25000, "a.b-" * 25000,
                     "example-org-" * 10000, "- example org\n" * 8000, "a:\n" * 30000, "x://" * 25000, "$HOME/" * 16000, "no " * 33000,
                     "github" + " " * 100000 + "x", "github " * 14000, "a-b" * 30000, "a-" * 50000 + "#1", "https://github.com/a/b " * 4000, "mc-spawn: tab " * 14000,
                     "example-org-os " + "lead 12345 ok " * 3500 + "\n- row 1" * 6000, "x: " * 30000, "a/b " * 25000, "a/b\n" * 25000):
            with self.subTest(blob=blob[:6]):
                t0 = time.process_time()
                S.names_a_repo(blob, {"exampleorgaltai"})
                S.rules_out(blob, {"example-org-os", "os", "docs"})
                for linked in (True, False):
                    S.drop_host_words(blob, linked)
                mc_autogrind_repo.SPAWN_NOTE.sub(" ", blob)
                S.plain_links(blob, {"/x": "exampleorgaltai/example-org-os"}, ("exampleorgai/example-org-os",))
                self.assertLess(time.process_time() - t0, 8.0)  # a quadratic scan takes minutes; CPU time: CI hosts are loaded

    @unittest.skipUnless(os.path.exists(S.DEFAULTS_FILE), "the public export has no stack-default-repos.json")
    def test_shipped_config(self):
        self.assertEqual(S.load()["example-org"], {**DEFAULTS["stacks"]["example-org"], "always": True})
        self.assertEqual([s for s, row in S.load().items() if row["always"]], ["example-org"])


class AlwaysDefaultTest(StackRepoBase):
    """Card gr-repo-always-os: a stack with "always": true never asks which repo."""
    OS, DOCS, TF = "example-org/os", "example-org/docs", "example-org/title-factory"

    def setUp(self):
        super().setUp()
        self.configure({"stacks": {"example-org": {**DEFAULTS["stacks"]["example-org"], "always": True}}})

    def check(self, want, cases):
        for title, note, text in cases:
            with self.subTest(title=title, note=note, text=text):
                self.assertEqual(self.pick(title, note, text), (want, "stack-default"))

    def test_text_that_can_name_a_repo_goes_to_os(self):
        self.check(self.OS, (
            ("The phone tool trigger_call in apps/agent-os/tools has no caller", "", ""),
            ("POST /tools/trigger-call always fails", "The route is in apps/agent-os.", ""),
            ("Fix the title-factory import", "", ""),
            ("Sync title-factory with surplus-recovery", "", ""),
            ("County pull", "The repo is unknown. See https://github.com/VendorX/dialer", ""),
            ("County pull", "cwd: ~/Github/trading/vertex-one", ""),
            ("County pull", "Clone the dialer from GitHub.", "")))

    def test_declaration_that_does_not_resolve_goes_to_os(self):
        self.check(self.OS, (
            ("County pull", "", "Repo: ~/Github/example-org/gone-repo-x\n"),
            ("County pull", "Repo: UnknownOrg/other-repo", ""),
            ("Fix the title-factory import", "", "Repo: new private repo (to be created)\n"),
            ("County pull", "", "Repo: ~/Github/example-org/title-factory-wt-foo\n")))
        self.assertEqual(self.pick("County pull", repo="~/Github/example-org/gone"), (self.OS, "stack-default"))

    def test_documentation_goes_to_docs(self):
        self.check(self.DOCS, (
            ("Write the runbook for apps/agent-os", "", ""),
            ("County pull overview (docs-only)", "The title-factory repo has the code.", ""),
            ("Example Org: the setup documentation is out of date", "", ""),
            ("Documentation: add a page for intake", "", ""),
            ("Docs: update the intake page", "", ""),
            ("Update documentation and runbooks", "", ""),
            ("Fix typos in the docs", "", ""),
            ("Docs cleanup", "", ""),
            ("Audit the documentation", "", ""),
            ("County pull", "This is documentation work.", ""),
            ("New intake page", "", "This is documentation work.\n"),
            ("New intake page", "", "Work in the docs repo.\n"),
            ("Example Org documentation: update the intake page", "", ""),
            ("Documentation for the county pull", "", ""),
            ("Create a documentation page for intake", "", ""),
            ("Update the documentation to match the new intake flow", "", ""),
            ("Docs: how to add and remove a county", "", ""),
            ("Phone flow", "Write documentation for the phone flow. No code.", ""),
            ("Fix the links in the docs repo", "", ""),
            ("Example Org docs: new page for the county pull", "It shows how example-org-os works.", ""),
            ("New page for the county pull", "Put it in ExampleOrgAltAI/docs.", ""),
            ("New page for the county pull", "Put it into the docs repo.", "")))
        self.check(self.DOCS, [(t, "", "") for t in (
            "Write the closing runbook", "Update the title runbook", "Write the bank wire runbook", "Write the missing documentation",
            "Check the docs", "Lead portal documentation", "Fix the CRM docs", "Merge the two runbooks", "Docs have broken links",
            "The docs have errors")])

    def test_docs_in_passing_goes_to_os(self):
        self.check(self.OS, (
            ("Add a docs page to the lead portal", "", ""),
            ("Lead portal", "Fix the form in example-org-os. The spec is in the docs repo.", ""),
            ("Fix the example-org-os footer link to the docs repo", "", ""),
            ("Lead portal: no documentation change", "", ""),
            ("Documentation upload fails in the lead portal", "", ""),
            ("Loan documentation parser drops pages", "", ""),
            ("Request missing documentation from sellers by SMS", "", ""),
            ("Remove documentation field from lead form", "", ""),
            ("Fix the loan documentation", "", ""),
            ("Draft seller docs for Maricopa", "", ""),
            ("Write offer docs", "", ""),
            ("Update probate documentation", "", ""),
            ("Example Org OS: fix the lead form", "Add tests. Write the docs.", ""),
            ("Fix the lead form in example-org-os", "Acceptance: write docs for the change.", ""),
            ("Fix the lead form", "1. Fix the validation\n2. Add a test\n3. Write documentation", ""),
            ("Fix the lead form", "Write documentation for it too.", ""),
            ("Docs: search returns 500", "", ""),
            ("Update documentation and harden the parser", "", ""),
            ("Fix the lead form", "Spec: see the page in the docs repo.", ""),
            ("Fix the parser and update the documentation", "", ""),
            ("Lead portal", "Do not work in the docs repo.", ""),
            ("Lead portal", "See https://docs.google.com/document/d/1", "")))
        self.check(self.OS, [(t, "", "") for t in (
            "Send docs to the title company", "Email docs to seller", "Docs tab is empty", "Add docs tab to lead page",
            "Request documentation from the county", "Fix the docs viewer")])

    def test_valid_declaration_wins(self):
        self.assertEqual(self.pick("Write the runbook", repo="~/Github/" + self.TF), (self.TF, "card"))
        self.assertEqual(self.pick("County pull", "Work in vertex-one.", f"Repo: ~/Github/{self.TF}\n"), (self.TF, "task"))
        self.assertEqual(self.pick("County pull", "Moved. Repo: ExampleOrgAltAI/title-factory.")[0], self.TF)
        self.assertEqual(self.pick("County pull", "", f"Repo: ~/Github/example-org/gone\nRepo: ~/Github/{self.TF}\n")[0], self.TF)
        self.assertEqual(self.pick("County pull", "", f"Repo: ~/Github/{self.TF}\n", repo="gone")[0], self.TF)
        self.assertEqual(self.pick("Finish PR #54 (title-factory): left open after card x ended")[0], self.TF)
        self.assertEqual(self.pick("Finish PR #54 (gone-repo): left open after card x ended")[0], self.OS)
        written = f"Repo: ~/Github/{self.OS} (chosen by mc-autogrind; the job works in a worktree of it)\n"
        self.assertEqual(self.pick("County pull", "", written, repo="~/Github/" + self.TF)[0], self.TF)

    def test_declaration_in_any_wording_wins(self):
        tf = "~/Github/" + self.TF
        for text in (f"**Repo:** {tf}", f"- **Repo:** {tf}", f"**Target repo:** {tf}", f"Moved. Repo: {tf}.", f"(Repo: {tf})",
                     f"Host: rig; Repo: {tf}", f"1. Repo: {tf}", f"> Repo: {tf}", f"Repo: `{tf}`", f"Repo:\n{tf}", f"Repo:\n- {tf}",
                     "Repo:\nExampleOrgAltAI/title-factory", "- **Repo:** ExampleOrgAltAI/title-factory", "**Repo:** title-factory",
                     "Repo: https://github.com/ExampleOrgAltAI/title-factory", "Repo: github.com/ExampleOrgAltAI/title-factory",
                     "Repo: <https://github.com/ExampleOrgAltAI/title-factory>", f"Repo: ({tf})", f"Repository: {tf}",
                     "Repo: [title-factory](https://github.com/ExampleOrgAltAI/title-factory)", "Repo: example-org/title-factory",
                     f"Repo:\n\n{tf}", f"Repo:\n\n- {tf}", f"| Repo: | {tf} |", f"Repo path: {tf}", f"Repo (target): {tf}",
                     "Repo URL: https://github.com/ExampleOrgAltAI/title-factory", "Repo: $HOME/Github/example-org/title-factory",
                     "Repo: title-factory (GitHub)", f"Repo: none\nRepo: {tf}",
                     f"# Task: Import does not work\nRepo: {tf}", f"- Do not deploy\n- Repo: {tf}", f"Status: unknown\nRepo: {tf}",
                     "Not fixed (other-repo): Repo: ExampleOrgAltAI/title-factory: the import fails"):
            for note, task in ((text, ""), ("", text + "\n")):
                with self.subTest(note=note, task=task):
                    self.assertEqual(self.pick("Write the runbook", note, task)[0], self.TF)
        self.assertEqual(self.pick("County pull", repo="title-factory")[0], self.TF)
        for title, value, want in (("Write the runbook", "~/Github/example-org/os", self.OS), ("Write the runbook", "os", self.OS),
                                   ("Write the runbook", "~/Github/example-org/gone-repo", self.DOCS),
                                   ("County pull", "docs", self.DOCS), ("County pull", "example-org/docs", self.DOCS),
                                   ("County pull", "the docs repo", self.DOCS), ("County pull", "VendorX/docs", self.OS)):
            with self.subTest(title=title, value=value):
                self.assertEqual(self.pick(title, "", f"**Repo:** {value}\n")[0], want)
                self.assertEqual(self.pick(title, repo=value)[0], want)

    def test_repo_name_is_never_a_folder_of_the_working_directory(self):
        with tempfile.TemporaryDirectory() as here:
            subprocess.run(["git", "init", "-q", here], check=True)
            for name in ("docs", "os"):
                os.mkdir(os.path.join(here, name))
            self.addCleanup(os.chdir, os.getcwd())
            os.chdir(here)
            self.assertEqual(self.pick("County pull", repo="docs")[0], self.DOCS)
            self.assertEqual(self.pick("Write the runbook", repo="os")[0], self.OS)
            os.chdir(self.home)  # another stack keeps its relative path
            self.assertEqual(self.pick("County pull", repo="Github/" + self.TF, stack="other"), (self.TF, "card"))
            os.chdir("/")

    def test_repo_none_starts_without_a_repo(self):
        for note, text in (("Repo: none", ""), ("", "Repo: none (rig files only)\n"), ("", "Repo: n/a\n")):
            with self.subTest(note=note, text=text):
                self.assertEqual(self.pick("County pull", note, text), (os.path.relpath(AG.DEFAULT_REPOLESS_CWD, self.root), "repoless"))

    def ask(self, stack="example-org", asks=None, card=None, fail="", live=None, **entry):
        """(card, ledger, mc commands) of a card that waits on its which-repo menu, after the release step and the due step.
        `fail`: the `mc` command that fails. `live`: what changed on the card after the run read it."""
        mid, asks_path = "333333333333333333", os.path.join(self.home, "asks.json")
        with open(asks_path, "w", encoding="utf-8") as f:
            f.write(json.dumps(asks or {"sets": [], "closed": []}) if asks != "broken" else "{")
        card = {"id": "c1", "t": "The phone tool trigger_call in apps/agent-os/tools has no caller", "stack": stack, "s": "waiting",
                "n": f"{MR.MISSING_REPO_NOTE_PREFIX} old note", "q": f"https://discord.com/channels/1/2/{entry.pop('q', mid)}", "action": "x", **(card or {})}
        led, calls = {"c1": {"askedMs": 1, "menuId": mid, "qid": "repo-c1", "prevNote": "old note", **entry}}, []
        always = S.always_stacks(self.conf)

        snapshot = json.dumps({**card, **(live or {})})

        def run(cmd, **_kw):
            if cmd[1] == "get":
                return SimpleNamespace(returncode=int(fail == "get"), stdout="" if fail == "get" else snapshot, stderr="")
            calls.append(cmd)
            return SimpleNamespace(returncode=int(cmd[1] == fail), stdout="", stderr="")
        MR.release_defaulted_asks([card], led, AG.resolve_run_cwd, always, asks_path=asks_path, mc_bin="mc",
                                  run_fn=run, stack_of=AG.SP.card_stack)
        asked = MR.missing_repo_due([card], [], {}, led, 10**12, asks_path=asks_path, resolve_fn=AG.resolve_run_cwd, keep_stacks=always)
        self.assertEqual(asked, [])
        return card, led, calls

    def test_open_question_is_withdrawn(self):
        card, led, calls = self.ask()
        self.assertEqual((card["s"], card["n"], "q" in card, "action" in card, led), ("planned", "old note", False, False, {}))
        self.assertEqual([c[1] for c in calls], ["set", "q", "action"])

    def test_open_question_stays_when_it_must(self):
        answered = {"sets": [], "closed": [{"card": "c1", "questions": [{"id": "repo-c1"}], "messageIds": {"0": "333333333333333333"},
                                            "answers": {"repo-c1": ["title-factory"]}, "answered": True}]}
        for name, kw, kept in (("an answer that is not applied yet", {"asks": answered}, True), ("asks.json unreadable", {"asks": "broken"}, True),
                               ("another question", {"q": "444444444444444444"}, False), ("another stack, as before", {"stack": "other"}, False)):
            with self.subTest(name):
                card, led, calls = self.ask(**kw)
                self.assertEqual((card["s"], calls, bool(led)), ("waiting", [], kept))
        # The bot sets an answered card partial and clears its question link: the answer waits for the next run.
        partial = {"s": "partial", "q": ""}
        self.assertEqual(list(self.ask(asks=answered, card=partial)[1]), ["c1"])
        with mock.patch.object(AG, "REPO_ANSWERED", {"c1"}):  # not asked again: a new question would hide the answer
            self.assertEqual(list(self.ask(asks=answered, card=partial)[1]), ["c1"])
        # A choice that failed (clone error), also after the question was posted again: the owner's answer is never replaced by os.
        for entry in ({"handledMenuId": "333333333333333333", "lastError": "clone failed"}, {"ownerAnswered": True}):
            for card in ({}, partial):
                with self.subTest(entry=entry, card=card):
                    got, led, calls = self.ask(card=card, **entry)
                    self.assertEqual((got["s"], list(led), calls), (card.get("s", "waiting"), ["c1"], []))
        with mock.patch.object(AG, "REPO_ANSWERED", {"c1"}):
            self.assertIsNone(self.pick("The phone tool trigger_call in apps/agent-os/tools has no caller")[0])
            self.assertEqual(self.pick("County pull", repo="~/Github/" + self.TF)[0], self.TF)

    def test_a_clone_that_raises_counts_as_a_failed_choice(self):
        asks_path = os.path.join(self.home, "asks.json")
        with open(asks_path, "w", encoding="utf-8") as f:
            json.dump({"sets": [], "closed": [{"card": "c1", "questions": [{"id": "repo-c1"}], "messageIds": {"0": "3"},
                                               "answers": {"repo-c1": ["ExampleOrgAltAI/other-repo"]}, "answered": True}]}, f)
        for error in (subprocess.TimeoutExpired("gh", 45), FileNotFoundError("gh")):
            with self.subTest(error=error), mock.patch.object(MR, "materialize_repo_choice", side_effect=error):
                led = {"c1": {"menuId": "3", "qid": "repo-c1", "stack": "example-org"}}
                MR.apply_missing_repo_answers([{"id": "c1", "s": "partial"}], led, asks_path=asks_path, repo_root=self.root, catalog=[])
                self.assertEqual(led["c1"]["handledMenuId"], "3")
                self.assertIn(type(error).__name__, led["c1"]["lastError"])

    def test_answers_are_read_from_the_ledger(self):
        MR.save_ledger(self.home, {"c1": {"menuId": "3", "handledMenuId": "3"}, "c2": {"menuId": "4"}})
        asks_path = os.path.join(self.home, "asks.json")
        with open(asks_path, "w", encoding="utf-8") as f:
            f.write('{"sets": [], "closed": []}')
        with mock.patch.multiple(AG, ASKS_FILE=asks_path, REPO_ANSWERED=frozenset()):
            AG.read_repo_answers()
            self.assertEqual(AG.REPO_ANSWERED, {"c1"})

    def test_release_reads_the_area_and_a_newer_note_and_ends_a_half_release(self):
        self.assertEqual(self.ask(card={"stack": None, "area": "example org"})[0]["s"], "planned")
        note = f"{MR.MISSING_REPO_NOTE_PREFIX} old note. Repo: ~/Github/{self.TF}"
        self.assertEqual(self.ask(card={"n": note})[0]["n"], f"old note. Repo: ~/Github/{self.TF}")
        card, led, _calls = self.ask(fail="q")
        self.assertEqual((bool(led), "q" in card), (True, True))
        self.assertEqual(self.ask(card={"s": "planned", "n": "old note"})[1], {})

    def test_release_keeps_the_whole_note(self):
        long, limit = "Pull the county list. " * 40 + "END", "\nOwner: only the Arizona county, never Texas"
        for old in (long, "x" * 380, "short"):
            asked = f"{MR.MISSING_REPO_NOTE_PREFIX} {old}".strip()[:400]
            for added in ("", limit):
                with self.subTest(old=old[:8], added=added):
                    card, _led, calls = self.ask(card={"n": (asked + added).strip()}, prevNote=old)
                    self.assertEqual((card["s"], card["n"], calls[0][4]), ("planned", old + added, old + added))

    def test_release_never_overwrites_a_card_that_changed_meanwhile(self):
        for live in ({"s": "backlog", "parkedBy": "https://discord.com/channels/1/2/9"}, {"s": "partial", "queued": "x"}, {"queued": "x"},
                     {"n": "Owner: Arizona only"}, {"s": "blocked"}, {"q": "https://discord.com/channels/1/2/444444444444444444"}):
            with self.subTest(live=live):
                card, led, calls = self.ask(live=live)
                self.assertEqual((card["s"], calls), ("waiting", []))
        self.assertEqual(self.ask(fail="get")[2], [])
        _card, _led, calls = self.ask()  # a change after that check: the lock side of mc refuses the write
        self.assertEqual(calls[0][5:7], ["--from", "waiting,planned"])
        self.assertIn("--unless-parked", calls[0])
        self.assertIn("--not-reopened-after", calls[0])
        self.assertEqual(calls[1][3:], ["-", "--expect", "https://discord.com/channels/1/2/333333333333333333"])

    def test_app_feature_about_documentation_goes_to_os(self):
        self.check(self.OS, [(t, "", "") for t in (
            "Show documentation status on the deal page", "Deal page hides the documentation section",
            "Automate documentation collection from heirs", "Track missing documentation per lead",
            "Add a documentation checklist to each lead record", "Filter leads by documentation status")])
        self.check(self.DOCS, [(t, "", "") for t in (
            "Update the lead page docs", "Docs for the deal page", "Deal page needs documentation", "Write docs on how leads work",
            "Runbook steps for county pull are out of date", "Fix typos in the documentation page for county pull",
            "Clean up documentation in county folders", "Deal page runbooks are stale", "Intake page steps are missing from the runbook",
            "The closing page instructions in the documentation are wrong", "Collect all runbooks in one place",
            "Track which docs are stale", "Show the intake flow in the documentation", "Add the missing documentation for county pull",
            "Docs page for the county pull is out of date", "Write the runbook section for deal closing")])

    def test_repo_value_with_a_git_suffix(self):
        subprocess.run(["git", "-C", self.path(self.TF), "remote", "remove", "origin"], capture_output=True)
        subprocess.run(["git", "-C", self.path(self.TF), "remote", "add", "origin", "https://github.com/ExampleOrgAltAI/title-factory.git"], check=True)
        AG._REMOTES = None
        for value in ("ExampleOrgAltAI/title-factory.git", "title-factory.git", "ExampleOrgAltAI/title-factory.git (the web app)",
                      "github ExampleOrgAltAI/title-factory.git", "`ExampleOrgAltAI/title-factory.git`", "github.com/ExampleOrgAltAI/title-factory.git",
                      "https://github.com/ExampleOrgAltAI/title-factory.git", "ExampleOrgAltAI/title-factory"):
            with self.subTest(value=value):
                self.assertEqual(self.pick("County pull", f"Repo: {value}")[0], self.TF)
                self.assertEqual(self.pick("County pull", repo=value)[0], self.TF)

    @unittest.skipUnless(os.path.exists(S.DEFAULTS_FILE), "the public export has no stack-default-repos.json")
    def test_unblock_never_asks_again(self):
        for stack, field, asks in (("example-org", "stack", 0), ("example org", "area", 0), ("other", "stack", 1)):
            with self.subTest(stack=stack):
                card = {"id": "c1", "t": "County pull", field: stack, "s": "waiting", "q": "https://discord.com/channels/1/2/333333333333333333"}
                led = {"c1": {"askedMs": 1, "menuId": "333333333333333333", "qid": "repo-c1", "prevNote": ""}}
                asks_path = os.path.join(self.home, "asks.json")
                with open(asks_path, "w", encoding="utf-8") as f:
                    f.write('{"sets": [], "closed": []}')
                self.assertEqual(MR.heal_missing_repos({}, {"cards": [card]}, led, dry=True, asks_path=asks_path, catalog=[],
                                                       repo_root=self.root, state_dir=self.home), (0, asks))
                self.assertEqual(list(led), ["c1"])

    def test_blank_or_odd_repo_values(self):
        self.assertEqual(self.pick("County pull", "Repo: \r\n- ~/Github/example-org/docs\r\nFix it")[0], self.DOCS)
        for note in ("Repo:\u00a0\nFix the page", "Repo:", "Repo: \r\n", "Repo: **", "Repo: ."):
            with self.subTest(note=note):
                self.assertEqual(self.pick("County pull", note)[0], self.OS)
        for value in (["x"], 7, {"a": 1}, "\u00a0", " "):
            with self.subTest(value=value):
                self.assertEqual(self.pick("County pull", repo=value)[0], self.OS)

    def test_repo_line_that_only_mentions_a_repo_goes_to_os(self):
        self.check(self.OS, [("County pull", "", x + "\n") for x in (
            "Repo: new repo like title-factory", "Repo: same as vertex-one uses", "Wrong repo: title-factory",
            "Repo:\n- Fix the page", "Log: error repo: title-factory not found",
            "Reference repo: ~/Github/example-org/title-factory", 'Error "unknown repo: title-factory"', "Do not use the repo: title-factory",
            "```\nRepo: ~/Github/example-org/title-factory\n```")])

    def test_repo_none_stays_repoless(self):
        for text in ("Repo: none", "**Repo:** none", "Target repo: none", "Moved. Repo: none"):
            for fields in ({}, {"repo": "gone"}):
                with self.subTest(text=text, fields=fields):
                    self.assertEqual(self.pick("County pull", text=text + "\n", **fields)[1], "repoless")

    def test_gitlab_repo_without_a_checkout(self):
        """It is a valid target: the card starts without a repo, as in the other stacks. A listed copy of os is os."""
        real, not_here = mc_autogrind_repo._uncloned_in_text, mc_autogrind_repo.UNCLONED_GITLAB
        self.addCleanup(setattr, mc_autogrind_repo, "_uncloned_in_text", real)
        for slug, want in (("ExampleOrgAI/not-here", "repoless"), ("ExampleOrgAI/example-org-os", "stack-default")):
            mc_autogrind_repo._uncloned_in_text = lambda *a, deps=None, s=slug: f"{not_here}{s} is not cloned under ~/Github"
            subprocess.run(["rm", "-rf", self.path("example-org/example-org-os")], check=True)
            with self.subTest(slug=slug):
                self.assertEqual(self.pick("County pull", "", f"Repo: gitlab-rig:{slug}\n")[1], want)

    def test_other_stacks_and_other_values_do_not_change(self):
        self.assertEqual(self.pick("Improve the chart in apps/web", stack="vertex")[0], None)
        for value in (False, "true", 1, None):
            self.configure({"stacks": {"example-org": {**DEFAULTS["stacks"]["example-org"], "always": value}}})
            self.assertIsNone(self.pick("Fix the route in apps/agent-os")[0])

    def test_missing_checkouts(self):
        g = DEFAULTS["stacks"]["example-org"]
        self.configure({"stacks": {"example-org": {**g, "always": True, "docs": "~/Github/example-org/gone"}}})
        self.assertEqual(self.pick("Write the runbook")[0], self.OS)
        self.configure({"stacks": {"example-org": {**g, "always": True, "code": "~/Github/example-org/gone"}}})
        self.assertIsNone(self.pick("Fix the route in apps/agent-os")[0])

    def test_no_owner_ask(self):
        card = {"id": "c1", "t": "Fix the route in apps/agent-os", "stack": "example-org", "s": "planned"}
        due = MR.missing_repo_due([card], [], {"waits": {"c1": 1}}, {"c1": {"reason": "no repo"}}, 0, resolve_fn=AG.resolve_run_cwd)
        self.assertEqual(due, [])


class UnitCardTest(StackRepoBase):
    """Card autogrind-unit-card-example-org-repo: the self-healing harness files the card of a down unit in the stack infra. A
    unit-example-org-* card still starts in the Example Org OS repo and never asks which repo."""
    OS = "example-org/os"
    # The task that unitheal wrote for unit-example-org-campaign-worker-update-fix on 2026-12-28.
    TASK = ("# Task: fix example-org-campaign-worker-update.service (rig), down since 19:01\nFlow: short\n"
            "Repo: (unknown: find the repo that owns example-org-campaign-worker-update.service first)\nRisk: code\n"
            "Tags: infra, self-healing\nCard: unit-example-org-campaign-worker-update-fix (stack infra). Started by unitheal.\n"
            "## Context\nfatal: could not read Username for 'https://github.com': No such device or address\n"
            "Could not fetch from GitHub\n")
    CARD = {"id": "unit-example-org-campaign-worker-update-fix", "stack": "infra", "area": "infra", "s": "planned",
            "t": "fix example-org-campaign-worker-update (rig): failed with no known error text: needs a diagnosis",
            "n": "unitheal: code fault; fix session started at once with the triage run (autostart, zero-idle)."}

    def setUp(self):
        super().setUp()
        self.configure({"stacks": {"example-org": {**DEFAULTS["stacks"]["example-org"], "always": True}}})
        patch = mock.patch.object(S, "DEFAULTS_FILE", self.conf)
        patch.start()
        self.addCleanup(patch.stop)
        subprocess.run(["git", "init", "-q", self.path("tools/self-healing-harness")], check=True)

    def unit(self, text="", **fields):
        return self.pick(self.CARD["t"], fields.pop("note", self.CARD["n"]), text, **{**self.CARD, **fields})

    def pick(self, title, note="", text="", stack="infra", **fields):
        c = {**fields, "t": title, "n": note, "stack": stack}
        repo, how = AG.resolve_run_cwd(c, text, stack)
        return (os.path.relpath(os.path.realpath(repo), self.root) if repo else None), how

    def test_unit_card_starts_in_os(self):
        for cid in ("unit-example-org-campaign-worker-update-fix", "unit-example-org-agent-os-update", "UNIT-example-org-sendblue-rotate-fix"):
            for text in ("", self.TASK, self.TASK + "The unit log is read by self-healing-harness.\n"):
                with self.subTest(cid=cid, text=text[-40:]):
                    self.assertEqual(self.unit(text, id=cid), (self.OS, "stack-default"))

    def test_declared_repo_still_wins(self):
        self.assertEqual(self.unit("Repo: ~/Github/tools/self-healing-harness\n")[0], "tools/self-healing-harness")
        self.assertEqual(self.unit(self.TASK, repo=self.path("tools/self-healing-harness"))[0], "tools/self-healing-harness")

    def test_other_cards_keep_their_stack(self):
        for cid in ("unit-gitlab-github-ff-sync-fix", "unit-example-orgum-fix", "unit-", "example-org-worker", "autogrind-unit-example-org-x", "", None):
            self.assertEqual(S.routing_stack({"id": cid}, "infra"), "infra", cid)
        # A harness card that only talks about such a unit does not go to the Example Org OS repo.
        self.assertNotEqual(self.unit(id="autogrind-unit-card-example-org-repo")[0], self.OS)
        self.assertNotEqual(self.unit(self.TASK, id="unit-gitlab-github-ff-sync-fix")[0], self.OS)

    def test_stack_without_always_changes_nothing(self):
        for conf in (DEFAULTS, {}, {"stacks": {"example-org": {"always": True}}}):
            self.configure(conf)
            self.assertEqual(S.routing_stack(self.CARD, "infra"), "infra", conf)

    LINE = "Repo: ~/Github/example-org/os (chosen by mc-autogrind; the job works in a worktree of it)"

    def test_task_names_the_chosen_repo(self):
        want = self.TASK.replace("Repo: (unknown: find the repo that owns example-org-campaign-worker-update.service first)", self.LINE)
        tp = os.path.join(self.home, "task.md")
        with open(tp, "w", encoding="utf-8") as f:
            f.write(self.TASK)
        self.assertEqual(AG.write_repo_line(tp, self.path(self.OS), "stack-default"), (want, True))
        with open(tp, encoding="utf-8") as f:
            self.assertEqual(f.read(), want)
        self.assertEqual(AG.write_repo_line(tp, self.path(self.OS), "stack-default"), (want, False))
        self.assertEqual(self.unit(want)[0], self.OS)

    def test_only_a_stack_default_replaces_the_unknown_repo(self):
        """A repo that is guessed from a word of the log must not look like a declared repo at the next start."""
        tp = os.path.join(self.home, "task.md")
        with open(tp, "w", encoding="utf-8") as f:
            f.write(self.TASK)
        for how in ("named", "stack", ""):
            self.assertEqual(AG.write_repo_line(tp, self.path("tools/self-healing-harness"), how), (self.TASK, False))
        for body in ("# T\nFlow: short\n```\nRepo: (unknown: x)\n```\n", "# T\n## Context\nRepo: (unknown: x)\n", "# T\nRepo: ~/x\n"):
            self.assertEqual(AG.known_repo_text(body, self.path(self.OS), "stack-default"), body)

    def test_unapplied_owner_answer_wins(self):
        for stack, cid in (("infra", "unit-example-org-campaign-worker-update"), ("example-org", "c1")):
            card = {"id": cid, "t": "example-org-campaign-worker-update is down", "stack": stack}
            self.assertEqual(AG.resolve_run_cwd(card, "", stack), (self.path(self.OS), "stack-default"))
            with mock.patch.object(AG, "REPO_ANSWERED", frozenset({cid})):
                self.assertIsNone(AG.resolve_run_cwd(card, "", stack)[0])

    def test_no_owner_ask(self):
        for ctx, skipped in (({"waits": {self.CARD["id"]: 1}}, []), ({}, [])):
            led = {self.CARD["id"]: {"reason": "no repo"}}
            due = MR.missing_repo_due([dict(self.CARD)], skipped, ctx, led, 0, resolve_fn=AG.resolve_run_cwd,
                                      keep_stacks=S.always_stacks())
            self.assertEqual(due, [])

    def test_open_question_is_withdrawn(self):
        mid = "333333333333333333"
        card = {**self.CARD, "s": "waiting", "n": f"{MR.MISSING_REPO_NOTE_PREFIX} old note", "action": "x",
                "q": f"https://discord.com/channels/1/2/{mid}"}
        led = {card["id"]: {"askedMs": 1, "menuId": mid, "qid": "repo-x", "prevNote": "old note"}}
        asks = os.path.join(self.home, "asks.json")
        with open(asks, "w", encoding="utf-8") as f:
            json.dump({"sets": [], "closed": []}, f)
        snapshot = json.dumps(card)

        def run(cmd, **_kw):
            return SimpleNamespace(returncode=0, stdout=snapshot if cmd[1] == "get" else "", stderr="")
        # The next ask round keeps the ledger entry, so the release of the run after it can still withdraw the question.
        self.assertEqual(MR.missing_repo_due([card], [], {}, led, 10**12, asks_path=asks, resolve_fn=AG.resolve_run_cwd,
                                             keep_stacks=S.always_stacks()), [])
        self.assertIn(card["id"], led)
        MR.release_defaulted_asks([card], led, AG.resolve_run_cwd, S.always_stacks(), asks_path=asks, run_fn=run, stack_of=AG.SP.card_stack)
        self.assertEqual((card["s"], card["n"], card["stack"], "q" in card, led), ("planned", "old note", "infra", False, {}))

    def test_ask_offers_os_first_when_it_has_to_ask(self):
        """An owner answer that is not applied yet is the one case left: the ask knows the stack of the repo."""
        due = MR.missing_repo_due([dict(self.CARD)], [(self.CARD["id"], "no repo in its card or task")], {}, {}, 0)
        self.assertEqual([(c["id"], st) for c, st, _why, _n in due], [(self.CARD["id"], "example-org")])
        catalog = [{"source": "local", "path": self.path(self.OS), "remote_slug": "ExampleOrgAltAI/example-org-os"}]
        self.assertEqual(S.offer(self.CARD, due[0][1], catalog)["path"], self.path(self.OS))


if __name__ == "__main__":
    unittest.main()
