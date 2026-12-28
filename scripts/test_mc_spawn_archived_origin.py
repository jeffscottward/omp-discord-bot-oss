#!/usr/bin/env python3
"""Tests for mc-spawn's live-checkout move and archived-origin refusal (card fm-spawn-archived-remote-worktree,
2026-11-15).

A main checkout with `git config mc.liveCheckout <path>` sends new jobs to that live checkout; without it, a main
checkout whose origin GitHub reports as archived is refused (exit 9, one refused.jsonl row, nothing created).

Run: python3 scripts/test_mc_spawn_archived_origin.py"""
import argparse, atexit, contextlib, io, json, os, shutil, subprocess, tempfile, unittest
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.realpath(tempfile.mkdtemp(prefix="mc-archived-origin-test-"))
atexit.register(shutil.rmtree, TMP, True)
os.environ["GIT_CONFIG_GLOBAL"] = os.devnull  # hermetic: no user/system git config
os.environ["GIT_CONFIG_NOSYSTEM"] = "1"
os.environ["MC_SPAWN_STATE"] = os.path.join(TMP, "state")
os.environ["OMP_BOT_STACKS"] = os.path.join(TMP, "no-stacks.json")
GH_LOG = os.path.join(TMP, "gh.log")
FAKE_GH = os.path.join(TMP, "gh")
with open(FAKE_GH, "w") as f:  # `gh api repos/<o>/<r> --jq .archived`: true for slugs in $FAKE_ARCHIVED; fail on $FAKE_GH_FAIL
    f.write('#!/bin/sh\necho "$@" >> "%s"\n[ -n "$FAKE_GH_FAIL" ] && exit 1\n'
            'slug="${2#repos/}"\ncase ",$FAKE_ARCHIVED," in *",$slug,"*) echo true;; *) echo false;; esac\n' % GH_LOG)
os.chmod(FAKE_GH, 0o755)
os.environ["MC_SPAWN_GH"] = FAKE_GH

loader = SourceFileLoader("mc_spawn", os.path.join(HERE, "mc-spawn"))
m = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(m)
m.default_base = lambda repo: "origin/main"  # no network fetch in tests


def sh(cwd, *args):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def make_repo(name, url, parent=None, extra_remotes=()):
    d = os.path.join(parent or tempfile.mkdtemp(dir=TMP), name)
    os.makedirs(d)
    sh(d, "git", "init", "-q", "-b", "main")
    sh(d, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root")
    sh(d, "git", "update-ref", "refs/remotes/origin/main", "HEAD")
    if url:
        sh(d, "git", "remote", "add", "origin", url)
    for n, u in extra_remotes:
        sh(d, "git", "remote", "add", n, u)
    return d


def args(cwd, **kw):
    a = dict(cwd=cwd, no_worktree=False, base="origin/main", slug=None, label="job x", card=None, dry_run=False,
             queue_id=None)
    a.update(kw)
    return argparse.Namespace(**a)


class Base(unittest.TestCase):
    def setUp(self):
        m._live_checkouts.clear()
        m.DRY = False
        os.environ.pop("FAKE_GH_FAIL", None)
        os.environ["FAKE_ARCHIVED"] = "o/old"
        shutil.rmtree(m.STATE, ignore_errors=True)

    def plan(self, a):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            p = m.plan(a, [])
        return p, err.getvalue()


class LiveCheckoutMove(Base):
    def setUp(self):
        super().setUp()
        parent = tempfile.mkdtemp(dir=TMP)
        self.live = make_repo("new", "https://github.com/o/new.git", parent)
        self.old = make_repo("old-platform", "https://github.com/o/old.git", parent, [("public", "https://github.com/o/new")])
        sh(self.old, "git", "config", "mc.liveCheckout", self.live)

    def test_new_job_moves_to_live_checkout_with_live_default_base(self):
        p, _ = self.plan(args(self.old, base="origin/archived-only"))
        self.assertEqual(p["repo"], self.live)
        self.assertEqual(p["from"], self.live)
        self.assertEqual(p["worktree"], f"{self.live}-wt-job-x")
        self.assertEqual(p["cwd"], f"{self.live}-wt-job-x")
        self.assertEqual(p["base"], "origin/main")  # origin/archived-only is not on the live origin
        self.assertIn("mc.liveCheckout", p["reason"])
        self.assertIn(self.live, p["moved"])

    def test_base_branch_kept_when_live_origin_has_it(self):
        sh(self.live, "git", "update-ref", "refs/remotes/origin/feat", "HEAD")
        p, _ = self.plan(args(self.old, base="origin/feat"))
        self.assertEqual(p["base"], "origin/feat")

    def test_non_origin_base_stays(self):
        p, _ = self.plan(args(self.old, base="main"))
        self.assertEqual(p["base"], "main")

    def test_subfolder_kept_when_it_exists_else_root(self):
        os.makedirs(os.path.join(self.old, "pkg", "a"))
        os.makedirs(os.path.join(self.old, "only-old"))
        os.makedirs(os.path.join(self.live, "pkg", "a"))
        p, _ = self.plan(args(os.path.join(self.old, "pkg", "a")))
        self.assertEqual(p["cwd"], f"{self.live}-wt-job-x/pkg/a")
        m._live_checkouts.clear()
        p, _ = self.plan(args(os.path.join(self.old, "only-old")))
        self.assertEqual(p["cwd"], f"{self.live}-wt-job-x")

    def test_setting_skips_the_check_of_the_archived_origin(self):
        open(GH_LOG, "w").close()
        self.plan(args(self.old))
        with open(GH_LOG) as f:
            self.assertEqual(f.read().split(), ["api", "repos/o/new", "--jq", ".archived"])  # only the target

    def test_bad_setting_is_refused(self):
        sh(self.old, "git", "config", "mc.liveCheckout", os.path.join(TMP, "missing"))
        with self.assertRaises(m.ArchivedOrigin) as e:
            self.plan(args(self.old))
        self.assertIn("not the main checkout", str(e.exception))
        wt = self.live + "-wt-other"
        sh(self.live, "git", "worktree", "add", "-q", "-b", "ws/other", wt)
        sh(self.old, "git", "config", "mc.liveCheckout", wt)  # a worktree is not a main checkout
        m._live_checkouts.clear()
        with self.assertRaises(m.ArchivedOrigin):
            self.plan(args(self.old))

    def test_relative_setting_is_relative_to_the_repo(self):
        sh(self.old, "git", "config", "mc.liveCheckout", "../new")
        p, _ = self.plan(args(self.old))
        self.assertEqual(p["repo"], self.live)

    def test_setting_naming_another_archived_repo_is_refused(self):
        os.environ["FAKE_ARCHIVED"] = "o/old,o/new"
        with self.assertRaises(m.ArchivedOrigin) as e:
            self.plan(args(self.old))
        self.assertIn("archived GitHub origin too (o/new)", str(e.exception))

    def test_prompt_states_the_move(self):
        p, _ = self.plan(args(self.old))
        self.assertTrue(p["moved"].startswith(f"{self.old} has git config mc.liveCheckout"))


class ArchivedRefusal(Base):
    def setUp(self):
        super().setUp()
        self.old = make_repo("old", "git@github.com:o/old.git", extra_remotes=[("public", "https://github.com/o/new")])

    def test_archived_origin_without_setting_is_refused(self):
        with self.assertRaises(m.ArchivedOrigin) as e:
            self.plan(args(self.old))
        msg = str(e.exception)
        self.assertIn("archived GitHub repo o/old", msg)
        self.assertIn("public (o/new)", msg)
        self.assertIn(f"git -C {self.old} config mc.liveCheckout", msg)
        self.assertFalse(isinstance(e.exception, RuntimeError))  # never mixed up with default_base's RuntimeError

    def test_spawn_returns_9_and_records_one_refusal_before_any_claim(self):
        task = os.path.join(TMP, "task.md")
        with open(task, "w") as f:
            f.write("# Task: t\nFlow: short\n\n## Goal\ng\n\n## Acceptance check\n- a\n")
        m.panes = lambda: self.fail("panes() must not run: the refusal comes before tabs, claims and slots")
        a = args(self.old, task=task, card="card-x", workspace=None, stack=None)
        with contextlib.redirect_stderr(io.StringIO()):
            rc = m.spawn(a)
        self.assertEqual(rc, m.EXIT_ARCHIVED)
        self.assertEqual(rc, 9)
        rows = m.read_jsonl(m.REFUSED)
        self.assertEqual([(r["card"], r["rc"]) for r in rows], [("card-x", 9)])
        self.assertIn("archived GitHub repo o/old", rows[0]["why"])
        self.assertLessEqual(set(os.listdir(m.STATE)), {"refused.jsonl", "refused.jsonl.lock", "mc-spawn.log", "archived-origin.json", "archived-origin.json.lock"})
        a = args(self.old, task=task, card="card-x", workspace=None, stack=None, dry_run=True)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(m.spawn(a), 9)
        self.assertEqual(len(m.read_jsonl(m.REFUSED)), 1)  # a dry run records nothing

    def test_no_worktree_and_existing_worktree_stay_with_warning(self):
        p, err = self.plan(args(self.old, no_worktree=True))
        self.assertEqual(p["cwd"], self.old)
        self.assertIn("the job stays in", err)
        wt = self.old + "-wt-mine"
        sh(self.old, "git", "worktree", "add", "-q", "-b", "ws/mine", wt)
        m._live_checkouts.clear()
        p, err = self.plan(args(wt, base=None))
        self.assertEqual(p["cwd"], wt)
        self.assertIsNone(p["worktree"])
        self.assertIn("archived GitHub repo o/old", err)

    def test_cached_true_used_when_gh_fails(self):
        self.assertTrue(m.gh_archived("o/old"))
        os.environ["FAKE_GH_FAIL"] = "1"
        m._live_checkouts.clear()
        with self.assertRaises(m.ArchivedOrigin):
            self.plan(args(self.old))

    def test_dry_run_never_writes_cache(self):
        m.DRY = True
        self.assertTrue(m.gh_archived("o/old"))
        self.assertFalse(os.path.exists(m.ARCHIVED_CACHE))

    def test_corrupt_cache_does_not_crash(self):
        os.makedirs(m.STATE, exist_ok=True)
        with open(m.ARCHIVED_CACHE, "w") as f:
            f.write("{not json")
        os.environ["FAKE_GH_FAIL"] = "1"
        self.assertIsNone(m.gh_archived("o/old"))


class GitLabCopyRefusal(Base):
    """Card boat-exampleorg-stale-gitlab: a GitLab copy of a GitHub repo is no start point, on Boat or on the rig."""

    def test_new_job_is_refused_and_names_the_github_repo(self):
        for url in ("gitlab-rig:ExampleOrgAI/example-org-os.git", "http://127.0.0.1:8080/ExampleOrgAI/docs.git"):
            with self.assertRaises(m.ArchivedOrigin, msg=url) as e:
                self.plan(args(make_repo("r", url)))
            self.assertRegex(str(e.exception), r"copy of GitHub ExampleOrgAltAI/(example-org-os|docs)")

    def test_setting_moves_the_job(self):
        live = make_repo("os", "https://github.com/ExampleOrgAltAI/example-org-os.git")
        old = make_repo("old", "gitlab-rig:ExampleOrgAI/example-org-os.git")
        sh(old, "git", "config", "mc.liveCheckout", live)
        self.assertEqual(self.plan(args(old))[0]["repo"], live)

    def test_setting_that_names_a_copy_is_refused(self):
        old = make_repo("old", "gitlab-rig:ExampleOrgAI/docs.git")
        sh(old, "git", "config", "mc.liveCheckout", make_repo("copy", "gitlab-rig:ExampleOrgAI/example-org-os.git"))
        with self.assertRaises(m.ArchivedOrigin) as e:
            self.plan(args(old))
        self.assertIn("copy of GitHub ExampleOrgAltAI/example-org-os", str(e.exception))

    def test_job_in_its_own_folder_stays_with_a_warning(self):
        d = make_repo("r", "gitlab-rig:ExampleOrgAI/docs.git")
        p, err = self.plan(args(d, no_worktree=True))
        self.assertEqual(p["cwd"], d)
        self.assertIn("copy of GitHub ExampleOrgAltAI/docs", err)

    def test_other_gitlab_repo_starts(self):
        d = make_repo("r", "gitlab-rig:ExampleOrgAI/private-app.git")
        self.assertEqual(self.plan(args(d))[0]["repo"], d)


class UnchangedPlans(Base):
    def check_old_behavior(self, url, warn=False):
        d = make_repo("r", url)
        p, err = self.plan(args(d))
        self.assertEqual(p["repo"], d)
        self.assertEqual(p["worktree"], f"{d}-wt-job-x")
        self.assertIsNone(p["moved"])
        self.assertEqual(p["reason"], f"--base origin/main given (no live pane works in {d})")
        self.assertEqual("GitHub state of" in err, warn)

    def test_live_github_origin(self):
        self.check_old_behavior("https://github.com/o/live.git")

    def test_non_github_origin(self):
        self.check_old_behavior("gitlab-rig:o/r.git")

    def test_no_origin(self):
        self.check_old_behavior(None)

    def test_gh_failure_without_cache_keeps_old_behavior_with_warning(self):
        os.environ["FAKE_GH_FAIL"] = "1"
        self.check_old_behavior("https://github.com/o/old.git", warn=True)


if __name__ == "__main__":
    unittest.main(verbosity=1)
