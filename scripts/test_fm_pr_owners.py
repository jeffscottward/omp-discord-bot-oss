#!/usr/bin/env python3
"""Card gr-org-rename-pr-tools: which repos and PR authors belong to the owner."""
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
sys.path.append(os.path.join(HERE, "..", "kit", "bin"))
import fm_boat  # noqa: E402
import fm_missing_repo as MR  # noqa: E402
import fm_orphans as O  # noqa: E402
import fm_pr_owners as P  # noqa: E402


class PrOwners(unittest.TestCase):
    def setUp(self):
        env = {k: v for k, v in os.environ.items() if k not in ("FM_PR_OWNERS", "FM_ORPHAN_SWEEP")}
        patch = mock.patch.dict(os.environ, env, clear=True)
        patch.start()
        self.addCleanup(patch.stop)

    def test_own_repo(self):
        own = ("owner/omp-discord-bot", "ExampleOrgAltAI/example-org-os", "exampleorgaltai/DOCS", "gitlab:ExampleOrgAI/docs",
               "gitlab:owner/oil", "gitlabcom:owner/x")
        foreign = ("ExampleOrgAI/example-org-os",  # GitHub released the old name: anyone can register it
                   "ExampleOrgAltAI/OFM", "ExampleOrgAltAI/docs-old", "biomejs/biome", "gitlabcom:ExampleOrgAI/docs", "gitlab:other/docs",
                   "gitlab:ExampleOrgAltAI/other", "other/owner", "")
        for r in own:
            self.assertTrue(P.own_repo(r), r)
            self.assertTrue(O.own_repo(r), r)
        for r in foreign:
            self.assertFalse(P.own_repo(r), r)
            self.assertFalse(O.own_repo(r), r)

    def test_boat_uses_the_same_rule(self):
        self.assertTrue(fm_boat._is_own_github_slug("ExampleOrgAltAI/example-org-os"))
        self.assertFalse(fm_boat._is_own_github_slug("ExampleOrgAI/example-org-os"))
        self.assertFalse(fm_boat._is_own_github_slug("ExampleOrgAltAI/OFM"))

    def test_env_replaces_the_default(self):
        with mock.patch.dict(os.environ, {"FM_PR_OWNERS": " acme , Beta/one ,"}):
            self.assertEqual(P.authors(), ["acme"])
            self.assertTrue(P.own_repo("ACME/x"))
            self.assertTrue(P.own_repo("beta/ONE"))
            self.assertFalse(P.own_repo("beta/two"))
            self.assertFalse(P.own_repo("owner/x"))

    def test_sweep_searches_only_real_accounts(self):
        """`gh search prs --author <missing account>` fails, and one failure stops the whole sweep."""
        calls = []

        def run(cmd, **kw):
            calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, json.dumps([{
                "number": 7, "url": "https://github.com/ExampleOrgAltAI/example-org-os/pull/7",
                "repository": {"nameWithOwner": "ExampleOrgAltAI/example-org-os"}}]), "")

        with mock.patch.object(O.subprocess, "run", run), mock.patch.object(O, "_gitlab_open_mrs", lambda t: []):
            rows = O.open_prs()
        self.assertEqual([c[c.index("--author") + 1] for c in calls], ["owner"])
        self.assertEqual([(r["repo"], r["num"]) for r in rows], [("ExampleOrgAltAI/example-org-os", "7")])

    def test_archived_example_org_follows_the_owner_list(self):
        with mock.patch.dict(os.environ, {"FM_PR_OWNERS": P.DEFAULT_OWNERS + ",ExampleOrgAltAI/new-tool"}):
            self.assertFalse(P.archived_example_org("ExampleOrgAltAI/new-tool"))
            self.assertFalse(P.archived_example_org("ExampleOrgAI/new-tool"))
        self.assertTrue(P.archived_example_org("ExampleOrgAltAI/new-tool"))

    def test_sweep_needs_an_author(self):
        with mock.patch.dict(os.environ, {"FM_PR_OWNERS": "ExampleOrgAltAI/docs"}), self.assertRaisesRegex(RuntimeError, "names no account"):
            O.open_prs()

    def test_github_slug(self):
        for given, want in (("ExampleOrgAI/docs", "ExampleOrgAltAI/docs"), ("ExampleOrgAltAI/x", "ExampleOrgAltAI/x"), ("a/b", "a/b"), ("lead-scorer", "lead-scorer"), ("", "")):
            self.assertEqual(P.github_slug(given), want)

    def test_repo_search_names(self):
        self.assertEqual(MR.DEFAULT_GITHUB_ORGS, ("", "ExampleOrgAltAI"))
        self.assertEqual(MR.propose_repo_slug({"id": "lead-scorer", "t": "Lead scorer"}, "example-org")[0], "ExampleOrgAltAI")
        for text in ("for ExampleOrgAltAI", "for ExampleOrgAI", "for Example Org"):
            self.assertEqual(MR.propose_repo_slug({"id": "x-tool", "t": text}, "")[0], "ExampleOrgAltAI", text)
        for slug, archived in (("ExampleOrgAltAI/docs", False), ("ExampleOrgAI/example-org-os", False), ("ExampleOrgAI/OFM", True),
                               ("owner/OFM", False)):
            self.assertEqual(P.archived_example_org(slug), archived, slug)


if __name__ == "__main__":
    unittest.main()
