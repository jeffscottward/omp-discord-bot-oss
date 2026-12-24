"""Default repo per stack (cards fm-autogrind-stack-default-repo, autogrind-stack-default-redesign): fm-autogrind uses it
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

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_missing_repo as MR  # noqa: E402
import fm_stack_repos as S  # noqa: E402

_loader = importlib.machinery.SourceFileLoader("fm_autogrind_stack_repos_test", os.path.join(HERE, "fm-autogrind"))
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
AG = importlib.util.module_from_spec(_spec)
_loader.exec_module(AG)

DEFAULTS = {"stacks": {"example-org": {"code": "~/Github/example-org/os", "docs": "~/Github/example-org/docs",
                                     "copies": ["ExampleOrgAI/example-org-os"]}}}
REPOS = {
    "example-org/os": "https://github.com/ExampleOrgAltAI/example-org-os.git",
    "example-org/example-org-os": "gitlab-rig:ExampleOrgAI/example-org-os.git",
    "example-org/docs": "https://github.com/ExampleOrgAltAI/docs.git",
    "example-org/title-factory": "https://github.com/ExampleOrgAltAI/title-factory.git",
    "example-org/surplus-recovery": "https://github.com/ExampleOrgAltAI/surplus-recovery.git",
    "trading/vertex-one": "https://github.com/acme/vertex-one.git",
}


class StackRepoTest(unittest.TestCase):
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
        t0 = time.monotonic()
        S.docs_only({"t": "County pull", "n": "\n" * 20000})
        self.assertLess(time.monotonic() - t0, 8.0)  # a quadratic scan takes minutes; CI hosts are loaded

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
                         (None, "ambiguous: ~/Github/example-org/example-org-os, ~/Github/example-org/os"))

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
        old = AG.FMDIR
        AG.FMDIR = self.home
        self.addCleanup(setattr, AG, "FMDIR", old)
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

    def test_defaulted_card_can_take_a_boat_lane(self):
        seen = []
        self.addCleanup(setattr, AG.fm_boat, "resolve_boat_env", AG.fm_boat.resolve_boat_env)
        AG.fm_boat.resolve_boat_env = lambda mode, repo, **kw: seen.append(repo) or "base"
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
                     "example-org-os " + "lead 12345 ok " * 3500 + "\n- row 1" * 6000, "x: " * 30000, "a/b " * 25000, "a/b\n" * 25000):
            with self.subTest(blob=blob[:6]):
                t0 = time.monotonic()
                S.names_a_repo(blob, {"exampleorgaltai"})
                S.rules_out(blob, {"example-org-os", "os", "docs"})
                self.assertLess(time.monotonic() - t0, 8.0)  # a quadratic scan takes minutes; CI hosts are loaded

    @unittest.skipUnless(os.path.exists(S.DEFAULTS_FILE), "the public export has no stack-default-repos.json")
    def test_shipped_config(self):
        self.assertEqual(S.load()["example-org"], DEFAULTS["stacks"]["example-org"])


if __name__ == "__main__":
    unittest.main()
