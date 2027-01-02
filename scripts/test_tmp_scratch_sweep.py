#!/usr/bin/env python3
"""Tests for scripts/tmp-scratch-sweep (card rig-tmp-inode-exhaustion). Run: python3 scripts/test_tmp_scratch_sweep.py

Every test builds a scratch ROOT (not /tmp itself) and runs the real script with --root/--state-dir and --now
moved forward (ctime cannot be set back).
"""
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest import mock

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tmp-scratch-sweep")
H = 3600
# MC_PUSH_BROKER_*: in an isolated job pane the git wrapper would send fixture pushes to the push broker,
# which refuses temp repos (card test-fm-boat-sandbox-push-shim).
GIT_ENV = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "MC_PUSH_BROKER_"))}
GIT_ENV.update(GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t",
               GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")


def git(*args, cwd=None):
    subprocess.run(["git", "-c", "init.defaultBranch=main", *args], cwd=cwd, env=GIT_ENV, check=True,
                   capture_output=True)


def git_out(*args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd, env=GIT_ENV, check=True, capture_output=True, text=True).stdout


class Base(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="tss-test-")
        self.root = os.path.join(self.base, "root")
        self.state = os.path.join(self.base, "state")
        self.outside = os.path.join(self.base, "outside")
        for d in (self.root, self.state, self.outside):
            os.mkdir(d)
        self.procs = []

    def tearDown(self):
        for p in self.procs:
            p.kill()
            p.wait()
        shutil.rmtree(self.base, ignore_errors=True)

    def run_sweep(self, hours, *extra):
        env = dict(os.environ, XDG_RUNTIME_DIR=self.base)
        p = subprocess.run([sys.executable, SCRIPT, "--root", self.root, "--state-dir", self.state, "--json",
                            "--now", str(time.time() + hours * H), *extra], env=env, capture_output=True,
                           text=True, check=True)
        return {r["name"]: r for r in json.loads(p.stdout)["entries"]}

    def mk(self, name, files=("a.txt",)):
        d = os.path.join(self.root, name)
        os.makedirs(d)
        for f in files:
            with open(os.path.join(d, f), "w") as fh:
                fh.write("x")
        return d

    def gone(self, name):
        return not os.path.lexists(os.path.join(self.root, name))


class SweepTest(Base):
    def test_idle_removed_fresh_kept(self):
        self.mk("scratch")
        recs = self.run_sweep(1)
        self.assertEqual(recs["scratch"]["reason"], "fresh")
        self.assertFalse(self.gone("scratch"))
        recs = self.run_sweep(49)
        self.assertEqual((recs["scratch"]["action"], recs["scratch"]["reason"]), ("remove", "idle"))
        self.assertTrue(self.gone("scratch"))

    def test_test_prefix_goes_after_24h(self):
        self.mk("stack-abc")
        self.mk("other")
        recs = self.run_sweep(25)
        self.assertEqual(recs["stack-abc"]["reason"], "test-prefix")
        self.assertTrue(self.gone("stack-abc"))
        self.assertEqual(recs["other"]["reason"], "fresh")
        self.assertFalse(self.gone("other"))

    def test_top_level_file_removed(self):
        with open(os.path.join(self.root, "log.txt"), "w") as fh:
            fh.write("x")
        self.run_sweep(49)
        self.assertTrue(self.gone("log.txt"))

    def test_dry_run_removes_nothing(self):
        self.mk("scratch")
        recs = self.run_sweep(49, "--dry-run")
        self.assertEqual(recs["scratch"]["action"], "remove")
        self.assertFalse(self.gone("scratch"))

    def test_cwd_in_use_kept(self):
        d = self.mk("busy")
        os.makedirs(os.path.join(d, "sub"))
        self.procs.append(subprocess.Popen(["sleep", "60"], cwd=os.path.join(d, "sub")))
        time.sleep(0.2)
        recs = self.run_sweep(49)
        self.assertEqual(recs["busy"]["reason"], "in-use")
        self.assertFalse(self.gone("busy"))

    def test_open_file_in_use_kept(self):
        d = self.mk("open", files=("f.log",))
        with open(os.path.join(d, "f.log")):
            recs = self.run_sweep(49)
        self.assertEqual(recs["open"]["reason"], "in-use")
        self.assertFalse(self.gone("open"))

    def test_socket_kept(self):
        d = self.mk("sock", files=())
        s = socket.socket(socket.AF_UNIX)
        s.bind(os.path.join(d, "s"))
        s.close()  # the socket file stays, no process holds it
        recs = self.run_sweep(49)
        self.assertEqual(recs["sock"]["reason"], "socket-or-mount")
        self.assertFalse(self.gone("sock"))

    def test_system_names_kept(self):
        self.mk(".X11-unix")
        self.mk("systemd-private-abc")
        recs = self.run_sweep(500)
        self.assertEqual(recs[".X11-unix"]["reason"], "system")
        self.assertFalse(self.gone(".X11-unix"))
        self.assertFalse(self.gone("systemd-private-abc"))

    def test_symlink_not_followed(self):
        target = os.path.join(self.outside, "keepme")
        os.makedirs(target)
        with open(os.path.join(target, "data"), "w") as fh:
            fh.write("x")
        os.symlink(target, os.path.join(self.root, "link"))
        d = self.mk("dirlink", files=())
        os.symlink(target, os.path.join(d, "inner"))
        self.run_sweep(49)
        self.assertTrue(self.gone("link"))
        self.assertTrue(self.gone("dirlink"))
        self.assertTrue(os.path.exists(os.path.join(target, "data")))

    # --- git safety ---

    def origin_and_clone(self, name):
        origin = os.path.join(self.outside, f"{name}-origin.git")
        git("init", "--bare", origin)
        seed = os.path.join(self.outside, f"{name}-seed")
        git("clone", origin, seed)
        with open(os.path.join(seed, "f"), "w") as fh:
            fh.write("1")
        git("add", "f", cwd=seed)
        git("commit", "-m", "c1", cwd=seed)
        git("push", "origin", "main", cwd=seed)
        clone = os.path.join(self.root, name)
        git("clone", origin, clone)
        return clone

    def test_clean_pushed_clone_removed_without_backup(self):
        self.origin_and_clone("pushed")
        recs = self.run_sweep(49)
        self.assertEqual(recs["pushed"]["reason"], "idle")
        self.assertTrue(self.gone("pushed"))
        self.assertEqual(os.listdir(self.state), [])

    def test_unpushed_clone_kept_then_backed_up(self):
        clone = self.origin_and_clone("unpushed")
        with open(os.path.join(clone, "f"), "w") as fh:
            fh.write("2")
        git("commit", "-am", "local only", cwd=clone)
        head = git_out("rev-parse", "HEAD", cwd=clone).strip()
        recs = self.run_sweep(49)
        self.assertEqual(recs["unpushed"]["reason"], "git-unsafe")
        self.assertFalse(self.gone("unpushed"))
        recs = self.run_sweep(169)
        self.assertEqual(recs["unpushed"]["reason"], "idle+backup")
        self.assertTrue(self.gone("unpushed"))
        bundle = os.path.join(recs["unpushed"]["backup"], "unpushed", "repo.bundle")
        restored = os.path.join(self.outside, "restored")
        git("clone", bundle, restored)
        self.assertEqual(git_out("rev-parse", "HEAD", cwd=restored).strip(), head)

    def test_dirty_repo_without_remote_backed_up_with_changed_files(self):
        d = self.mk("local", files=())
        repo = os.path.join(d, "r")
        git("init", repo)
        with open(os.path.join(repo, "tracked"), "w") as fh:
            fh.write("v1")
        git("add", "tracked", cwd=repo)
        git("commit", "-m", "c1", cwd=repo)
        with open(os.path.join(repo, "tracked"), "w") as fh:
            fh.write("v2-uncommitted")
        os.makedirs(os.path.join(repo, "new"))
        with open(os.path.join(repo, "new", "untracked"), "w") as fh:
            fh.write("u")
        recs = self.run_sweep(49)
        self.assertEqual((recs["local"]["reason"], recs["local"]["repos"]), ("git-unsafe", ["local/r"]))
        recs = self.run_sweep(169)
        self.assertTrue(self.gone("local"))
        dest = os.path.join(recs["local"]["backup"], "local__r")
        with tarfile.open(os.path.join(dest, "changed-files.tar.gz")) as tf:
            self.assertEqual(sorted(tf.getnames()), ["new/untracked", "tracked"])
            self.assertEqual(tf.extractfile("tracked").read(), b"v2-uncommitted")
        self.assertTrue(os.path.exists(os.path.join(dest, "repo.bundle")))
        with open(os.path.join(dest, "info.txt")) as fh:
            self.assertIn("tracked", fh.read())

    def test_backup_failure_keeps_entry(self):
        d = self.mk("local2", files=())
        repo = os.path.join(d, "r")
        git("init", repo)
        with open(os.path.join(repo, "f"), "w") as fh:
            fh.write("x")
        git("add", "f", cwd=repo)
        git("commit", "-m", "c1", cwd=repo)
        blocker = os.path.join(self.base, "state-is-a-file")
        with open(blocker, "w") as fh:
            fh.write("x")
        env = dict(os.environ, XDG_RUNTIME_DIR=self.base)
        p = subprocess.run([sys.executable, SCRIPT, "--root", self.root, "--state-dir", blocker, "--json", "--now",
                            str(time.time() + 169 * H)], env=env, capture_output=True, text=True, check=True)
        rec = {r["name"]: r for r in json.loads(p.stdout)["entries"]}["local2"]
        self.assertEqual((rec["action"], rec["reason"]), ("keep", "backup-failed"))
        self.assertFalse(self.gone("local2"))

    # Card rig-tmp-sweep-backup-retry-leak: a .git without git data failed its backup every hour, and each failed
    # backup left one more folder in STATE_DIR.
    def summary_line(self, hours, *extra):
        env = dict(os.environ, XDG_RUNTIME_DIR=self.base)
        return subprocess.run([sys.executable, SCRIPT, "--root", self.root, "--state-dir", self.state, "--now",
                               str(time.time() + hours * H), *extra], env=env, capture_output=True, text=True,
                              check=True).stdout

    def test_empty_dot_git_needs_no_backup_and_keeps_the_git_age_limit(self):
        d = self.mk("empty-git")
        os.makedirs(os.path.join(d, "r", ".git"))
        os.makedirs(os.path.join(self.mk("mc-broken"), ".git"))  # a test prefix: 24h, as for a git-unsafe fixture
        self.assertIn("broken .git (no backup needed): empty-git (git-broken), mc-broken (test-prefix)",
                      self.summary_line(49, "--dry-run"))
        recs = self.run_sweep(49)
        self.assertEqual((recs["empty-git"]["action"], recs["empty-git"]["reason"], recs["empty-git"]["broken_git"]),
                         ("keep", "git-broken", ["empty-git/r"]))
        self.assertNotIn("repos", recs["empty-git"])
        self.assertEqual((recs["mc-broken"]["action"], recs["mc-broken"]["reason"]), ("remove", "test-prefix"))
        self.assertTrue(self.gone("mc-broken"))
        rec = self.run_sweep(169)["empty-git"]
        self.assertEqual((rec["action"], rec["reason"], rec["broken_git"]), ("remove", "idle", ["empty-git/r"]))
        self.assertNotIn("backup", rec)
        self.assertTrue(self.gone("empty-git"))
        self.assertEqual(os.listdir(self.state), [])

    def test_dot_git_without_objects_needs_no_backup(self):
        d = self.mk("no-objects", files=())
        repo = os.path.join(d, "r")
        git("init", repo)
        with open(os.path.join(repo, "f"), "w") as fh:
            fh.write("x")
        shutil.rmtree(os.path.join(repo, ".git", "objects"))  # HEAD, config and refs stay
        rec = self.run_sweep(169)["no-objects"]
        self.assertEqual((rec["action"], rec["reason"], rec["broken_git"]), ("remove", "idle", ["no-objects/r"]))
        self.assertTrue(self.gone("no-objects"))
        self.assertEqual(os.listdir(self.state), [])

    def test_dot_git_file_without_gitdir_line_needs_no_backup(self):
        d = self.mk("bad-gitfile")
        with open(os.path.join(d, ".git"), "w") as fh:
            fh.write("not a gitdir line\n")
        rec = self.run_sweep(169)["bad-gitfile"]
        self.assertEqual((rec["action"], rec["reason"], rec["broken_git"]), ("remove", "idle", ["bad-gitfile"]))
        self.assertEqual(os.listdir(self.state), [])

    def test_empty_dot_git_inside_a_repo_is_not_judged_as_that_repo(self):
        d = self.mk("holder", files=())
        parent = os.path.join(d, "p")
        git("init", parent)
        with open(os.path.join(parent, "f"), "w") as fh:
            fh.write("x")
        git("add", "f", cwd=parent)
        git("commit", "-m", "local only", cwd=parent)  # no remote: the parent repository is unsafe
        os.makedirs(os.path.join(parent, "sub", ".git"))
        rec = self.run_sweep(49)["holder"]
        # Without GIT_CEILING_DIRECTORIES, git would open the parent from sub/, and sub would count as a repository.
        self.assertEqual((rec["reason"], rec["repos"], rec["broken_git"]),
                         ("git-unsafe", ["holder/p"], ["holder/p/sub"]))
        self.assertFalse(self.gone("holder"))

    def test_failed_backup_leaves_no_folder_and_waits_24h(self):
        d = self.mk("corrupt", files=())
        repo = os.path.join(d, "r")
        git("init", repo)
        with open(os.path.join(repo, "f"), "w") as fh:
            fh.write("x")
        git("add", "f", cwd=repo)
        git("commit", "-m", "c1", cwd=repo)
        os.unlink(os.path.join(repo, ".git", "HEAD"))  # git no longer opens it, but objects/ holds a commit
        marker = os.path.join(self.state, ".failed", "corrupt")
        rec = self.run_sweep(169)["corrupt"]
        self.assertEqual((rec["action"], rec["reason"], rec["repos"]), ("keep", "backup-failed", ["corrupt/r"]))
        self.assertNotIn("backup", rec)
        self.assertNotIn("broken_git", rec)
        self.assertEqual(os.listdir(self.state), [".failed"])  # the folder of the failed backup is removed again
        self.assertEqual(os.listdir(os.path.dirname(marker)), ["corrupt"])
        with open(marker) as fh:
            first, text = fh.readline(), fh.read()
        self.assertTrue(first.startswith("first failure "))
        self.assertIn("backup failed: corrupt/r", text)
        self.assertIn("not a git repository", text)  # git's own output from info.txt says why
        for extra in ((), ("--dry-run",)):
            rec = self.run_sweep(170, *extra)["corrupt"]
            self.assertEqual((rec["action"], rec["reason"]), ("keep", "backup-retry-wait"))
        self.assertIn("waiting for the next git backup try (24h, see STATE_DIR/.failed): corrupt",
                      self.summary_line(170))
        self.assertEqual(os.listdir(self.state), [".failed"])
        self.assertEqual(self.run_sweep(192.9)["corrupt"]["reason"], "backup-retry-wait")  # 23.9h after the try
        rec = self.run_sweep(194)["corrupt"]  # 25h after the first try
        self.assertEqual(rec["reason"], "backup-failed")
        self.assertEqual(os.listdir(self.state), [".failed"])
        with open(marker) as fh:
            self.assertEqual(fh.readline(), first)  # the first failure is kept
        rec = self.run_sweep(171)["corrupt"]  # the marker (written at 194h) is in the future: it counts as expired
        self.assertEqual(rec["reason"], "backup-failed")
        self.assertFalse(self.gone("corrupt"))
        shutil.rmtree(d)
        self.run_sweep(195, "--dry-run")
        self.assertTrue(os.path.exists(marker))  # a dry run changes nothing
        self.run_sweep(195)
        self.assertEqual(os.listdir(os.path.dirname(marker)), [])  # the entry is gone, so its marker goes too

    @unittest.skipIf(os.geteuid() == 0, "root can delete in a read-only folder")
    def test_failed_removal_after_backup_waits_24h_for_the_next_backup(self):
        d = self.mk("ro", files=())
        repo = os.path.join(d, "r")
        git("init", repo)
        with open(os.path.join(repo, "f"), "w") as fh:
            fh.write("x")
        git("add", "f", cwd=repo)
        git("commit", "-m", "local only", cwd=repo)
        objects = os.path.join(repo, ".git", "objects")
        os.chmod(objects, 0o555)  # the removal fails there after the backup; HEAD goes, so git still fails on it
        self.addCleanup(shutil.rmtree, self.base, True)
        self.addCleanup(os.chmod, objects, 0o755)
        rec = self.run_sweep(169)["ro"]
        self.assertEqual((rec["action"], rec["reason"]), ("keep", "remove-failed"))
        self.assertTrue(os.path.isdir(rec["backup"]))
        with open(os.path.join(self.state, ".failed", "ro")) as fh:
            self.assertIn("removal failed after the backup", fh.read())
        again = self.run_sweep(170)["ro"]
        self.assertEqual((again["action"], again["reason"], again["repos"]), ("keep", "backup-retry-wait", ["ro/r"]))
        self.assertEqual(sorted(os.listdir(self.state)), sorted([".failed", os.path.basename(rec["backup"])]))

    @unittest.skipIf(os.geteuid() == 0, "root can read any folder")
    def test_unreadable_gitdir_path_is_not_missing(self):
        d = self.mk("wt-hidden")
        locked = os.path.join(self.outside, "locked")
        os.makedirs(locked)
        with open(os.path.join(d, ".git"), "w") as fh:
            fh.write(f"gitdir: {locked}/main/.git/worktrees/wt-hidden\n")
        os.chmod(locked, 0)  # lstat of the gitdir path fails with EACCES: the sweep cannot know it is gone
        self.addCleanup(shutil.rmtree, self.base, True)
        self.addCleanup(os.chmod, locked, 0o755)
        rec = self.run_sweep(169)["wt-hidden"]
        self.assertNotIn("broken_git", rec)
        self.assertEqual((rec["action"], rec["reason"], rec["repos"]), ("keep", "backup-failed", ["wt-hidden"]))

    def test_corrupt_nested_repo_is_not_judged_by_its_clean_parent(self):
        # git -C <dir> searches upward: without GIT_CEILING_DIRECTORIES, the status check of a .git that git rejects
        # (objects/ still holds commits) ran in the clean, pushed parent and called the nested repository safe.
        # A ":" in the path cannot be a ceiling (":" separates its list), so "nest:colon" needs the top-level check.
        for name in ("nest", "nest:colon"):
            clone = self.origin_and_clone(name)
            child = os.path.join(clone, "child")
            git("init", child)
            with open(os.path.join(child, "g"), "w") as fh:
                fh.write("only here")
            git("add", "g", cwd=child)
            git("commit", "-m", "child only", cwd=child)
            os.unlink(os.path.join(child, "g"))  # only .git is left, so the parent's status stays clean
            os.unlink(os.path.join(child, ".git", "HEAD"))
        recs = self.run_sweep(49)
        for name in ("nest", "nest:colon"):
            rec = recs[name]
            self.assertEqual((rec["action"], rec["reason"], rec["repos"]), ("keep", "git-unsafe", [f"{name}/child"]))
            self.assertNotIn("broken_git", rec)
        recs = self.run_sweep(169)
        for name in ("nest", "nest:colon"):
            self.assertEqual((recs[name]["action"], recs[name]["reason"]), ("keep", "backup-failed"))
            self.assertFalse(self.gone(name))

    def test_test_prefix_fixture_repo_backed_up_after_24h(self):
        d = self.mk("stack-fixture", files=())
        repo = os.path.join(d, "project")
        git("init", repo)
        with open(os.path.join(repo, "f"), "w") as fh:
            fh.write("x")
        git("add", "f", cwd=repo)
        git("commit", "-m", "c1", cwd=repo)
        recs = self.run_sweep(25)
        self.assertEqual(recs["stack-fixture"]["reason"], "test-prefix+backup")
        self.assertTrue(self.gone("stack-fixture"))

    def test_status_check_does_not_reset_idle(self):
        clone = self.origin_and_clone("dirty")
        with open(os.path.join(clone, "f"), "w") as fh:
            fh.write("dirty")
        index = os.path.join(clone, ".git", "index")
        old = os.stat(index).st_ctime
        self.run_sweep(49)
        self.assertEqual(os.stat(index).st_ctime, old)
        # Control: a plain `git status` does rewrite the index here, so the check above can fail.
        time.sleep(0.05)
        subprocess.run(["git", "status", "--porcelain"], cwd=clone, env=GIT_ENV, check=True, capture_output=True)
        self.assertNotEqual(os.stat(index).st_ctime, old)

    def worktree(self, name, branch):
        main = os.path.join(self.outside, f"{name}-main")
        git("init", main)
        with open(os.path.join(main, "f"), "w") as fh:
            fh.write("1")
        git("add", "f", cwd=main)
        git("commit", "-m", "c1", cwd=main)
        wt = os.path.join(self.root, name)
        if branch:
            git("worktree", "add", "-b", branch, wt, cwd=main)
        else:
            git("worktree", "add", "--detach", wt, cwd=main)
        return main, wt

    def test_clean_worktree_removed_and_pruned(self):
        main, wt = self.worktree("wt-clean", "feat")
        with open(os.path.join(wt, "g"), "w") as fh:
            fh.write("2")
        git("add", "g", cwd=wt)
        git("commit", "-m", "on branch", cwd=wt)
        # Another worktree whose folder is only missing for now (moved away): its record must stay.
        other = os.path.join(self.outside, "other-wt")
        git("worktree", "add", "-b", "other", other, cwd=main)
        os.rename(other, other + ".away")
        recs = self.run_sweep(49)
        self.assertEqual(recs["wt-clean"]["reason"], "idle")
        self.assertTrue(self.gone("wt-clean"))
        listing = git_out("worktree", "list", cwd=main)
        self.assertNotIn(wt, listing)
        self.assertIn(other, listing)
        self.assertIn("feat", git_out("branch", cwd=main))  # the branch and its commit stay in the main repository
        git("worktree", "add", os.path.join(self.outside, "again"), "feat", cwd=main)  # not "already checked out"

    def test_detached_worktree_with_unique_commit_is_unsafe(self):
        main, wt = self.worktree("wt-detached", None)
        with open(os.path.join(wt, "g"), "w") as fh:
            fh.write("2")
        git("add", "g", cwd=wt)
        git("commit", "-m", "detached only", cwd=wt)
        recs = self.run_sweep(49)
        self.assertEqual(recs["wt-detached"]["reason"], "git-unsafe")
        recs = self.run_sweep(169)
        self.assertTrue(self.gone("wt-detached"))
        bundle = os.path.join(recs["wt-detached"]["backup"], "wt-detached", "repo.bundle")
        self.assertIn("HEAD", git_out("bundle", "list-heads", bundle, cwd=main))

    def test_dirty_worktree_kept(self):
        _, wt = self.worktree("wt-dirty", "feat2")
        with open(os.path.join(wt, "f"), "w") as fh:
            fh.write("changed")
        recs = self.run_sweep(49)
        self.assertEqual(recs["wt-dirty"]["reason"], "git-unsafe")
        self.assertFalse(self.gone("wt-dirty"))

    def test_worktree_without_main_repo_kept_7d_then_removed_without_backup(self):
        # The .git file names a gitdir that is gone with the main repository: git has nothing left to back up.
        main, _ = self.worktree("wt-orphan", "feat3")
        shutil.rmtree(os.path.join(main, ".git"))
        rec = self.run_sweep(49)["wt-orphan"]
        self.assertEqual((rec["action"], rec["reason"], rec["broken_git"]), ("keep", "git-broken", ["wt-orphan"]))
        self.assertFalse(self.gone("wt-orphan"))
        rec = self.run_sweep(169)["wt-orphan"]
        self.assertEqual((rec["action"], rec["reason"], rec["broken_git"]), ("remove", "idle", ["wt-orphan"]))
        self.assertTrue(self.gone("wt-orphan"))
        self.assertEqual(os.listdir(self.state), [])

    def test_bare_repo_with_local_commits_unsafe(self):
        d = self.mk("bare-holder", files=())
        work = os.path.join(self.outside, "work")
        git("init", work)
        with open(os.path.join(work, "f"), "w") as fh:
            fh.write("1")
        git("add", "f", cwd=work)
        git("commit", "-m", "c1", cwd=work)
        git("clone", "--bare", work, os.path.join(d, "repo.git"))
        git("--git-dir", os.path.join(d, "repo.git"), "remote", "remove", "origin")
        recs = self.run_sweep(49)
        self.assertEqual((recs["bare-holder"]["reason"], recs["bare-holder"]["repos"]),
                         ("git-unsafe", ["bare-holder/repo.git"]))

    def test_non_utf8_names(self):
        d = self.mk("bytes-plain", files=())
        with open(os.path.join(os.fsencode(d), b"caf\xe9.txt"), "w") as fh:
            fh.write("x")
        d2 = self.mk("bytes-repo", files=())
        repo = os.path.join(d2, "r")
        git("init", repo)
        with open(os.path.join(os.fsencode(repo), b"na\xefve-\xff"), "w") as fh:
            fh.write("u")
        recs = self.run_sweep(169)
        self.assertTrue(self.gone("bytes-plain"))
        self.assertEqual(recs["bytes-repo"]["reason"], "idle+backup")
        self.assertTrue(self.gone("bytes-repo"))
        with tarfile.open(os.path.join(recs["bytes-repo"]["backup"], "bytes-repo__r", "changed-files.tar.gz")) as tf:
            self.assertEqual(len(tf.getnames()), 1)

    @unittest.skipIf(os.getuid() == 0, "root reads every folder")
    def test_unreadable_folder_kept(self):
        d = self.mk("locked")
        sub = os.path.join(d, "sub")
        os.mkdir(sub)
        os.chmod(sub, 0)
        try:
            recs = self.run_sweep(49)
        finally:
            os.chmod(sub, 0o700)  # before tearDown removes the scratch folder
        self.assertEqual(recs["locked"]["reason"], "unreadable")
        self.assertFalse(self.gone("locked"))

    @unittest.skipUnless(os.getuid() == 0, "chown needs root (CI)")
    def test_other_owner_kept(self):
        d = self.mk("theirs")
        os.chown(d, 65534, 65534)
        recs = self.run_sweep(500)
        self.assertEqual(recs["theirs"]["reason"], "other-owner")
        self.assertFalse(self.gone("theirs"))

    def test_mount_point_kept(self):
        d = self.mk("mnt", files=())
        target = os.path.join(d, "m")
        os.mkdir(target)
        if os.getuid() != 0 or subprocess.run(["mount", "-t", "tmpfs", "tmpfs", target],
                                              capture_output=True).returncode != 0:
            self.skipTest("mount needs root with CAP_SYS_ADMIN")
        try:
            with open(os.path.join(target, "data"), "w") as fh:
                fh.write("x")
            recs = self.run_sweep(49)
            self.assertEqual(recs["mnt"]["reason"], "in-use")
            self.assertTrue(os.path.exists(os.path.join(target, "data")))
        finally:
            subprocess.run(["umount", target], capture_output=True)  # before tearDown removes the scratch folder

    def test_state_dir_inside_root_refused(self):
        p = subprocess.run([sys.executable, SCRIPT, "--root", self.root, "--state-dir", os.path.join(self.root, "s"),
                            "--dry-run"], capture_output=True, text=True)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("state-dir", p.stderr)

    def test_summary_with_non_utf8_name(self):
        d = os.fsdecode(os.path.join(os.fsencode(self.root), b"w\xe9ird"))
        os.mkdir(d)
        git("init", os.path.join(d, "r"))
        with open(os.path.join(d, "r", "u"), "w") as fh:
            fh.write("x")
        env = dict(os.environ, XDG_RUNTIME_DIR=self.base, PYTHONIOENCODING="utf-8")
        p = subprocess.run([sys.executable, SCRIPT, "--root", self.root, "--state-dir", self.state, "--now",
                            str(time.time() + 49 * H)], env=env, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("git-unsafe", p.stdout)

    def test_deep_tree_removed(self):
        d = self.mk("deep", files=())
        cur = d
        for _ in range(1500):  # deeper than the default recursion limit (os.makedirs itself recurses)
            cur = os.path.join(cur, "d")
            os.mkdir(cur)
        recs = self.run_sweep(49)
        self.assertEqual((recs["deep"]["action"], recs["deep"]["reason"]), ("remove", "idle"))
        self.assertTrue(self.gone("deep"))

    def test_hardlinked_changed_files_backed_up(self):
        d = self.mk("hl", files=())
        repo = os.path.join(d, "r")
        git("init", repo)
        with open(os.path.join(repo, "a"), "w") as fh:
            fh.write("same data")
        os.link(os.path.join(repo, "a"), os.path.join(repo, "b"))
        recs = self.run_sweep(169)
        self.assertEqual(recs["hl"]["reason"], "idle+backup")
        self.assertTrue(self.gone("hl"))

    def test_relative_path_worktree_record_removed(self):
        main = os.path.join(self.outside, "rel-main")
        git("init", main)
        with open(os.path.join(main, "f"), "w") as fh:
            fh.write("1")
        git("add", "f", cwd=main)
        git("commit", "-m", "c1", cwd=main)
        wt = os.path.join(self.root, "wt-rel")
        p = subprocess.run(["git", "worktree", "add", "--relative-paths", "-b", "rel", wt], cwd=main, env=GIT_ENV,
                           capture_output=True)
        if p.returncode != 0:
            self.skipTest("git without worktree --relative-paths (< 2.48)")
        self.run_sweep(49)
        self.assertTrue(self.gone("wt-rel"))
        self.assertNotIn(wt, git_out("worktree", "list", cwd=main))
        git("worktree", "add", os.path.join(self.outside, "rel-again"), "rel", cwd=main)

    # Card rig-tmp-stale-checkouts-age-rule: shared hard links and shared caches.

    def write(self, path, mtime=None):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as fh:
            fh.write("x")
        if mtime is not None:
            os.utime(path, (mtime, mtime))

    def test_shared_hard_link_ctime_is_not_activity(self):
        # A pnpm install elsewhere links a shared store file again; that changes the ctime of every link.
        store = self.mk("shared-store", files=("pkg.js",))
        old = self.mk("old-checkout", files=("own.txt",))
        os.link(os.path.join(store, "pkg.js"), os.path.join(old, "pkg.js"))
        single = self.mk("chmod-only", files=("f.txt",))
        time.sleep(5)  # 2.5 s margin on each side of the 2.5 s idle limit (the rig runs at load 60-130)
        new = self.mk("new-checkout", files=())
        os.link(os.path.join(store, "pkg.js"), os.path.join(new, "pkg.js"))
        os.chmod(os.path.join(single, "f.txt"), 0o600)  # only the ctime changes; one link, so it still counts
        recs = self.run_sweep(0, "--idle-hours", str(2.5 / H))  # idle after 2.5 s
        self.assertEqual((recs["old-checkout"]["action"], recs["old-checkout"]["reason"]), ("remove", "idle"))
        self.assertTrue(self.gone("old-checkout"))
        self.assertEqual(recs["new-checkout"]["reason"], "fresh")
        self.assertEqual(recs["chmod-only"]["reason"], "fresh")
        self.assertFalse(self.gone("chmod-only"))

    def test_store_part_relinked_by_new_checkout_stays_fresh(self):
        # Only the ctime of a store file changes when a new install links it: that keeps the store version fresh.
        store = self.mk(".pnpm-store/v11", files=("pkg.js",))
        old = self.mk("old-checkout", files=())
        os.link(os.path.join(store, "pkg.js"), os.path.join(old, "pkg.js"))
        self.mk(".pnpm-store/v10", files=("old.js",))  # no checkout links to it any more
        time.sleep(5)  # 2.5 s margin on each side of the 2.5 s idle limit (the rig runs at load 60-130)
        new = self.mk("new-checkout", files=())
        os.link(os.path.join(store, "pkg.js"), os.path.join(new, "pkg.js"))
        recs = self.run_sweep(0, "--idle-hours", str(2.5 / H))
        self.assertEqual(recs[".pnpm-store/v11"]["reason"], "fresh")
        self.assertFalse(self.gone(".pnpm-store/v11"))
        self.assertEqual(recs[".pnpm-store/v10"]["action"], "remove")
        self.assertEqual(recs["old-checkout"]["action"], "remove")

    def test_node_compile_cache_files_judged_one_by_one(self):
        vdir = os.path.join(self.root, "node-compile-cache", "v26.13.0-x64-abc-1000")
        soon = time.time() + 48 * H  # 1h old at --now +49h (an mtime can be set ahead)
        self.write(os.path.join(vdir, "old"))
        self.write(os.path.join(vdir, "new"), mtime=soon)
        self.write(os.path.join(self.root, "node-compile-cache", "stray.txt"))
        recs = self.run_sweep(49)
        self.assertNotIn("node-compile-cache", recs)
        part = "node-compile-cache/v26.13.0-x64-abc-1000/"
        self.assertEqual((recs[part + "old"]["action"], recs[part + "old"]["reason"]), ("remove", "idle"))
        self.assertEqual(recs[part + "new"]["reason"], "fresh")
        self.assertEqual(recs["node-compile-cache/stray.txt"]["action"], "remove")
        self.assertTrue(self.gone(part + "old"))
        self.assertTrue(self.gone("node-compile-cache/stray.txt"))
        self.assertFalse(self.gone(part + "new"))

    def test_pnpm_store_versions_judged_one_by_one(self):
        self.write(os.path.join(self.root, ".pnpm-store", "v10", "files", "ab", "f"))
        self.write(os.path.join(self.root, ".pnpm-store", "v11", "files", "cd", "f"), mtime=time.time() + 48 * H)
        recs = self.run_sweep(49)
        self.assertEqual((recs[".pnpm-store/v10"]["action"], recs[".pnpm-store/v10"]["reason"]), ("remove", "idle"))
        self.assertEqual(recs[".pnpm-store/v11"]["reason"], "fresh")
        self.assertTrue(self.gone(".pnpm-store/v10"))
        self.assertFalse(self.gone(".pnpm-store/v11/files/cd/f"))

    def test_cache_in_use_untouched(self):
        vdir = os.path.join(self.root, "node-compile-cache", "v1")
        self.write(os.path.join(vdir, "a"))
        self.write(os.path.join(vdir, "b"))
        with open(os.path.join(vdir, "a")):
            recs = self.run_sweep(49)
        self.assertEqual(recs["node-compile-cache"]["reason"], "in-use")
        self.assertNotIn("node-compile-cache/v1/b", recs)
        self.assertFalse(self.gone("node-compile-cache/v1/b"))

    def test_cache_symlink_not_followed(self):
        target = os.path.join(self.outside, "cache")
        self.write(os.path.join(target, "v1", "f"))
        os.symlink(target, os.path.join(self.root, "node-compile-cache"))
        recs = self.run_sweep(49)
        self.assertEqual(recs["node-compile-cache"]["action"], "remove")  # the idle symlink itself
        self.assertTrue(os.path.exists(os.path.join(target, "v1", "f")))

    def test_cache_version_folder_symlink_not_followed(self):
        target = os.path.join(self.outside, "v-elsewhere")
        self.write(os.path.join(target, "f"))
        self.write(os.path.join(self.root, "node-compile-cache", "v1", "a"))
        os.symlink(target, os.path.join(self.root, "node-compile-cache", "vL"))
        recs = self.run_sweep(49)
        self.assertEqual(recs["node-compile-cache/vL"]["action"], "remove")  # only the symlink
        self.assertNotIn("node-compile-cache/vL/f", recs)
        self.assertTrue(os.path.exists(os.path.join(target, "f")))
        self.assertTrue(self.gone("node-compile-cache/v1/a"))

    def test_new_top_level_hard_link_of_old_file_is_fresh(self):
        # `ln /tmp/old /tmp/new` or `tar x` of hard links with old mtimes: the entry's own ctime still counts.
        old = os.path.join(self.root, "report.tar")
        self.write(old, mtime=time.time() - 72 * H)
        os.link(old, os.path.join(self.root, "report-copy.tar"))
        recs = self.run_sweep(0)
        self.assertEqual(recs["report.tar"]["reason"], "fresh")
        self.assertEqual(recs["report-copy.tar"]["reason"], "fresh")

    def test_git_repo_at_cache_split_level_keeps_git_safety(self):
        repo = os.path.join(self.root, "node-compile-cache", "v1")  # a normal repository (.git folder)
        git("init", repo)
        self.write(os.path.join(repo, "work.txt"))  # untracked: nothing else has it
        work = os.path.join(self.outside, "work")  # a bare repository with a commit only it has
        git("init", work)
        self.write(os.path.join(work, "f"))
        git("add", "f", cwd=work)
        git("commit", "-m", "c1", cwd=work)
        bare = os.path.join(self.root, ".pnpm-store")
        git("clone", "--bare", work, bare)
        git("--git-dir", bare, "remote", "remove", "origin")
        recs = self.run_sweep(49)
        for cache in (".pnpm-store", "node-compile-cache"):
            self.assertEqual(recs[cache]["reason"], "git-unsafe")
            self.assertFalse([n for n in recs if n.startswith(cache + "/")])
        self.assertFalse(self.gone("node-compile-cache/v1/work.txt"))
        self.assertFalse(self.gone(".pnpm-store/HEAD"))

    @unittest.skipIf(os.getuid() == 0, "root reads every folder")
    def test_unreadable_cache_folder_kept(self):
        self.write(os.path.join(self.root, "node-compile-cache", "v1", "a"))
        self.write(os.path.join(self.root, "node-compile-cache", "v2", "b"))
        v1 = os.path.join(self.root, "node-compile-cache", "v1")
        os.chmod(v1, 0)
        try:
            recs = self.run_sweep(49)
        finally:
            os.chmod(v1, 0o700)  # before tearDown removes the scratch folder
        self.assertEqual((recs["node-compile-cache/v1"]["action"], recs["node-compile-cache/v1"]["reason"]),
                         ("keep", "unreadable"))
        self.assertFalse(self.gone("node-compile-cache/v1/a"))
        self.assertTrue(self.gone("node-compile-cache/v2/b"))


class UnitTest(unittest.TestCase):
    """In-process checks of single functions."""

    @classmethod
    def setUpClass(cls):
        from importlib.machinery import SourceFileLoader
        from importlib.util import module_from_spec, spec_from_loader
        loader = SourceFileLoader("tmp_scratch_sweep", SCRIPT)
        cls.m = module_from_spec(spec_from_loader(loader.name, loader))
        loader.exec_module(cls.m)

    def test_unescape_mount(self):
        self.assertEqual(self.m.unescape_mount(r"/tmp/a\040b\134c\040"), "/tmp/a b\\c ")

    def test_remove_tree_stays_on_its_file_system(self):
        base = tempfile.mkdtemp(prefix="tss-unit-")
        self.addCleanup(shutil.rmtree, base, True)
        os.makedirs(os.path.join(base, "x", "y"))
        self.assertFalse(self.m.remove_tree(os.path.join(base, "x"), os.lstat(base).st_dev + 1))
        self.assertTrue(os.path.isdir(os.path.join(base, "x", "y")))
        self.assertTrue(self.m.remove_tree(os.path.join(base, "x"), os.lstat(base).st_dev))
        self.assertFalse(os.path.lexists(os.path.join(base, "x")))

    def test_remove_tree_does_not_follow_a_symlinked_parent(self):
        base = tempfile.mkdtemp(prefix="tss-unit-")
        self.addCleanup(shutil.rmtree, base, True)
        outside = os.path.join(base, "outside")
        os.makedirs(os.path.join(outside, "part", "f"))
        os.makedirs(os.path.join(base, "cache", "ver", "part"))
        # The version folder above the part is swapped for a symlink to a folder outside the cache.
        shutil.rmtree(os.path.join(base, "cache", "ver"))
        os.symlink(outside, os.path.join(base, "cache", "ver"))
        dev = os.lstat(base).st_dev
        self.assertFalse(self.m.remove_tree(os.path.join(base, "cache", "ver", "part"), dev))
        self.assertTrue(os.path.isdir(os.path.join(outside, "part", "f")))
        # A plain file part is not unlinked through a symlinked parent either.
        with open(os.path.join(outside, "file"), "w"):
            pass
        self.assertFalse(self.m.remove_tree(os.path.join(base, "cache", "ver", "file"), dev))
        self.assertTrue(os.path.exists(os.path.join(outside, "file")))

    def test_git_timeout_keeps_entry(self):
        base = tempfile.mkdtemp(prefix="tss-unit-")
        self.addCleanup(shutil.rmtree, base, True)
        root, fakebin = os.path.join(base, "root"), os.path.join(base, "bin")
        os.makedirs(os.path.join(root, "slow", ".git"))
        os.mkdir(fakebin)
        with open(os.path.join(fakebin, "git"), "w") as fh:
            fh.write("#!/bin/sh\nexec sleep 5\n")
        os.chmod(os.path.join(fakebin, "git"), 0o755)
        old_env, old_timeout = dict(self.m.GIT_ENV), self.m.GIT_TIMEOUT_S
        self.m.GIT_ENV["PATH"] = fakebin + os.pathsep + os.environ.get("PATH", "")
        self.m.GIT_TIMEOUT_S = 0.3
        try:
            recs = self.m.sweep(root, time.time() + 500 * H, False, (48, 24, 168), os.path.join(base, "state"))
        finally:
            self.m.GIT_ENV.clear()
            self.m.GIT_ENV.update(old_env)
            self.m.GIT_TIMEOUT_S = old_timeout
        self.assertEqual(recs[0]["reason"], "git-timeout")
        self.assertTrue(os.path.isdir(os.path.join(root, "slow")))

    def test_cache_part_behind_symlinked_folder_kept(self):
        # cache_parts listed node-compile-cache/v1/f, then v1 became a symlink to another folder before judge().
        base = os.path.realpath(tempfile.mkdtemp(prefix="tss-unit-"))
        self.addCleanup(shutil.rmtree, base, True)
        root, outside = os.path.join(base, "root"), os.path.join(base, "outside")
        os.makedirs(os.path.join(root, "node-compile-cache"))
        os.makedirs(outside)
        with open(os.path.join(outside, "f"), "w") as fh:
            fh.write("x")
        os.symlink(outside, os.path.join(root, "node-compile-cache", "v1"))
        rec = self.m.judge("node-compile-cache/v1/f", root, time.time() + 500 * H, False, (48, 24, 168),
                           os.path.join(base, "state"), os.getuid(), self.m.Busy(root))
        self.assertEqual((rec["action"], rec["reason"]), ("keep", "path-changed"))
        self.assertTrue(os.path.exists(os.path.join(outside, "f")))

    def test_cache_part_swapped_right_before_delete_kept(self):
        # v1 is a real folder while judge() scans node-compile-cache/v1/f; it turns into a symlink at the last check.
        base = os.path.realpath(tempfile.mkdtemp(prefix="tss-unit-"))
        self.addCleanup(shutil.rmtree, base, True)
        root, outside = os.path.join(base, "root"), os.path.join(base, "outside")
        v1 = os.path.join(root, "node-compile-cache", "v1")
        for d in (v1, outside):
            os.makedirs(d)
            with open(os.path.join(d, "f"), "w") as fh:
                fh.write("x")
        m = self.m

        class SwapAtRecheck:
            def has(self, name, max_age=m.BUSY_MAX_AGE_S):
                if max_age == m.RECHECK_MAX_AGE_S:
                    os.rename(v1, v1 + "-old")
                    os.symlink(outside, v1)
                return False

        rec = m.judge("node-compile-cache/v1/f", root, time.time() + 500 * H, False, (48, 24, 168),
                      os.path.join(base, "state"), os.getuid(), SwapAtRecheck())
        self.assertEqual((rec["action"], rec["reason"]), ("keep", "path-changed"))
        self.assertTrue(os.path.exists(os.path.join(outside, "f")))

    def test_folder_goes_back_when_a_process_uses_it_after_the_rename(self):
        root = os.path.realpath(tempfile.mkdtemp(prefix="tss-unit-"))
        self.addCleanup(shutil.rmtree, root, True)
        path = os.path.join(root, "p", "node_modules")
        os.makedirs(os.path.join(path, "dep"))

        class UsedAfterRename:
            def has(self, name, max_age=0):
                return name.startswith(".tmp-scratch-sweep-trash")

        dev = os.lstat(root).st_dev
        self.assertEqual(self.m.remove_folder(path, "p", root, dev, UsedAfterRename(), 0), "in-use")
        self.assertTrue(os.path.isdir(os.path.join(path, "dep")))
        self.assertEqual(os.listdir(root), ["p"])

    def test_move_does_not_follow_a_symlinked_parent(self):
        root = os.path.realpath(tempfile.mkdtemp(prefix="tss-unit-"))
        self.addCleanup(shutil.rmtree, root, True)
        os.makedirs(os.path.join(root, "outside", "node_modules"))
        os.symlink("outside", os.path.join(root, "p"))
        self.assertFalse(self.m.move(os.path.join(root, "p", "node_modules"), os.path.join(root, "trash")))
        self.assertTrue(os.path.isdir(os.path.join(root, "outside", "node_modules")))

    def space_root(self, *caches):
        """A scratch ROOT with the entry p: a source file and a tagged cache of 11 MiB for each name."""
        root = os.path.realpath(tempfile.mkdtemp(prefix="tss-unit-"))
        self.addCleanup(shutil.rmtree, root, True)
        for c in caches:
            os.makedirs(os.path.join(root, "p", c))
            with open(os.path.join(root, "p", c, "CACHEDIR.TAG"), "wb") as fh:
                fh.write(self.m.CACHEDIR_SIGNATURE)
            with open(os.path.join(root, "p", c, "data"), "wb") as fh:
                fh.write(os.urandom(4096) * (11 * 256))
        time.sleep(0.05)  # older than the check, which uses the real clock
        return root

    def test_entry_changed_between_two_removals_kept(self):
        root, m = self.space_root("one", "two"), self.m
        now, uid = time.time() + 25 * H, os.getuid()
        real = m.remove_folder

        def then_a_job_writes(path, *args):
            result = real(path, *args)
            other = os.path.join(root, "p", "one" if path.endswith("two") else "two")
            time.sleep(0.05)
            with open(os.path.join(other, "main.py"), "w"):
                pass
            return result

        with mock.patch.object(m, "remove_folder", then_a_job_writes):
            recs = m.pressure(root, now, False, uid, m.Space(root, uid, 1))
        self.assertEqual(sorted(r["reason"] for r in recs), ["changed-during-check", "pressure:cache"])
        self.assertEqual(len(os.listdir(os.path.join(root, "p"))), 1)

    def test_write_right_before_the_rename_kept(self):
        for where, left in (("one", ["one"]), ("two", ["one", "two"])):  # two goes first
            root, m = self.space_root("one", "two"), self.m
            now, uid, real = time.time() + 25 * H, os.getuid(), m.remove_folder

            def a_job_writes_first(path, *args):
                target = os.path.join(root, "p", where)
                if path.endswith("two"):
                    with open(os.path.join(target, "main.py"), "w"):
                        pass
                return real(path, *args)

            with mock.patch.object(m, "remove_folder", a_job_writes_first):
                m.pressure(root, now, False, uid, m.Space(root, uid, 1))
            self.assertEqual(sorted(os.listdir(os.path.join(root, "p"))), left)
            self.assertTrue(os.path.exists(os.path.join(root, "p", where, "main.py")))

    def test_entry_changed_after_the_search_kept(self):
        root, m = self.space_root("one"), self.m
        now, uid = time.time() + 25 * H, os.getuid()
        space = m.Space(root, uid, 1)
        walk = space.walk

        def job_links_to_it(*args):
            os.mkdir(os.path.join(root, "q"))
            os.symlink("../p/one", os.path.join(root, "q", "one"))
            walk(*args)

        space.walk = job_links_to_it
        self.assertEqual([r["reason"] for r in m.pressure(root, now, False, uid, space)], ["changed-during-check"])
        self.assertTrue(os.path.isdir(os.path.join(root, "p", "one")))

    def test_entry_of_another_user_kept(self):
        root, m = self.space_root("one"), self.m
        now, uid = time.time() + 25 * H, os.getuid()
        args = (m.Busy(root), m.Space(root, uid, 1))
        self.assertEqual(len(m.pressure_folders("p", root, now, uid, *args)), 1)
        self.assertEqual(m.pressure_folders("p", root, now, uid + 1, *args), [])

    def test_read_only_folder_in_trash_removed(self):
        root = self.space_root("one")
        os.chmod(os.path.join(root, "p", "one"), 0o500)
        self.assertTrue(self.m.drop_trash(os.path.join(root, "p"), os.lstat(root).st_dev))
        self.assertEqual(os.listdir(root), [])

    def test_kernel_quota_fields(self):
        root, m = self.space_root("one"), self.m

        def syscall(number, fd, cmd, uid, buf):
            self.assertEqual((number, cmd, uid), (443, 0x80000700, os.getuid()))
            # struct if_dqblk: hard and soft limit in KiB, bytes held, inode limits and use, two times, valid flags
            struct.pack_into("=8QI", buf, 0, 50 * 1024, 40 * 1024, 30 * MIB, 7, 7, 7, 0, 0, 63)
            return 0

        fake = mock.Mock(wraps=m.ctypes)
        fake.CDLL = lambda *a, **k: mock.Mock(syscall=syscall)
        with mock.patch.object(m, "ctypes", fake), mock.patch("os.path.ismount", lambda path: True):
            self.assertEqual(m.quota(root), (30 * MIB, 50 * MIB))
            space = m.Space(root, os.getuid())
        self.assertEqual((space.used, space.limit, space.by_quota), (30 * MIB, 50 * MIB, True))
        self.assertEqual(space.hidden // MIB, 18)  # 30 - 11 and the small files

    def test_quota_only_for_a_whole_file_system(self):
        self.assertIsNone(self.m.quota(tempfile.gettempdir() + "/."
                                       if not os.path.ismount(tempfile.gettempdir()) else os.path.dirname(SCRIPT)))
        q = self.m.quota("/")  # None, or two byte counts, whatever this machine has
        self.assertTrue(q is None or (len(q) == 2 and min(q) >= 0))


MIB = 1 << 20


class SpaceTest(Base):
    """The space rules (card tmp-sweep-byte-quota). --limit-bytes replaces the kernel quota."""

    def setUp(self):
        super().setUp()
        self.sent = os.path.join(self.base, "sent.txt")
        self.sender = os.path.join(self.base, "sender")
        with open(self.sender, "w") as fh:
            fh.write(f'#!/bin/sh\n[ -e "{self.base}/broken" ] && exit 1\nprintf "%s\\n" "$2 $4" >> "{self.sent}"\n')
        os.chmod(self.sender, 0o755)

    def run_space(self, hours, limit_mib, *extra):
        env = dict(os.environ, XDG_RUNTIME_DIR=self.base, OMP_NOTIFY=self.sender)
        p = subprocess.run([sys.executable, SCRIPT, "--root", self.root, "--state-dir", self.state, "--json", "--now",
                            str(time.time() + hours * H), "--limit-bytes", str(int(limit_mib * MIB)), *extra],
                           env=env, capture_output=True, text=True, check=True)
        out = json.loads(p.stdout)
        return {r["name"]: r for r in out["entries"]}, out["usage"]

    def messages(self):
        if not os.path.exists(self.sent):
            return []
        with open(self.sent) as fh:
            return fh.read().splitlines()

    def blob(self, mib, *parts):
        path = os.path.join(self.root, *parts)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(os.urandom(4096) * (mib * 256))
        return path

    def project(self, name, mib=20):
        """An entry with a source file and an npm install of MIB MiB."""
        self.blob(mib, name, "node_modules", "dep", "index.js")
        for f in ("package.json", "src.js", os.path.join("node_modules", ".package-lock.json")):
            with open(os.path.join(self.root, name, f), "w") as fh:
                fh.write("{}")
        return os.path.join(self.root, name)

    def has_modules(self, name):
        return os.path.isdir(os.path.join(self.root, name, "node_modules"))

    def test_pass_starts_at_75_percent(self):
        self.project("p")
        self.run_space(25, 28)  # 20 of 28 MiB = 71%
        self.assertTrue(self.has_modules("p"))
        recs, _ = self.run_space(25, 26)  # 77%
        self.assertEqual(recs["p/node_modules"]["reason"], "pressure:node_modules")
        self.assertFalse(self.has_modules("p"))
        self.assertEqual(sorted(os.listdir(os.path.join(self.root, "p"))), ["package.json", "src.js"])
        self.assertEqual(os.listdir(self.root), ["p"])  # no trash left

    def test_largest_first_and_stops_below_60_percent(self):
        for name, mib in (("a", 15), ("b", 40), ("c", 25)):
            self.project(name, mib)
        _, usage = self.run_space(25, 100)  # 80% -> b -> 40%
        self.assertEqual([self.has_modules(n) for n in "abc"], [True, False, True])
        self.assertLess(usage["used"], 0.6 * usage["limit"])

    def test_dry_run_changes_and_sends_nothing(self):
        self.project("a", 30)
        self.project("b", 40)
        self.blob(30, "log")
        recs, usage = self.run_space(25, 100, "--dry-run")  # 100% -> b -> 60% -> a
        self.assertEqual([r["action"] for n, r in recs.items() if "/" in n], ["remove", "remove"])
        self.assertTrue(self.has_modules("a") and self.has_modules("b"))
        self.run_space(25, 31, "--dry-run")
        self.assertEqual((self.messages(), os.listdir(self.state)), ([], []))

    def test_dry_run_counts_the_normal_removals_as_gone(self):
        self.project("old", 40)
        recs, usage = self.run_space(49, 41, "--dry-run")
        self.assertEqual(list(recs), ["old"])
        self.assertLess(usage["used"], MIB)

    def test_fresh_entry_kept_and_named(self):
        self.project("p")
        recs, usage = self.run_space(23, 21)
        self.assertNotIn("p/node_modules", recs)
        self.assertTrue(self.has_modules("p"))
        self.assertEqual((usage["largest"][0]["name"], usage["largest"][0]["reason"]), ("p", "fresh"))

    def test_entry_in_use_kept(self):
        names = ("cwd", "env", "arg", "path", "slash", "shell", "relative", "dots", "with space")
        for name in names:
            self.project(name)
        sub = os.path.join(self.root, "{}", "node_modules")
        sleeper = [sys.executable, "-c", "import time; time.sleep(60)"]
        for args, kw in ((["sleep", "60"], {"cwd": sub.format("cwd")}),
                         (["sleep", "60"], {"env": dict(os.environ, VIRTUAL_ENV=sub.format("env"))}),
                         (["sleep", "60"], {"env": dict(os.environ, PATH=os.environ["PATH"] + ":" + sub.format("path"))}),
                         ([*sleeper, "--dir=" + sub.format("arg")], {}),
                         (["sleep", "60"], {"env": dict(os.environ, X=self.root + "//slash/node_modules")}),
                         ([*sleeper, f"cd {self.root}/shell&&npm start"], {}),
                         ([*sleeper, "relative/main.py"], {"cwd": self.root}),
                         ([*sleeper, "../root/dots/main.py"], {"cwd": self.outside}),
                         ([*sleeper, f"run '{self.root}/with space/main.py'"], {})):
            self.procs.append(subprocess.Popen(args, **kw))
        time.sleep(0.3)
        recs, _ = self.run_space(25, 181)
        self.assertEqual([self.has_modules(n) for n in names], [True] * 9)
        self.assertEqual(recs["cwd"]["reason"], "in-use")
        for p in self.procs:
            p.kill()
            p.wait()
        self.run_space(25, 20)
        self.assertEqual([self.has_modules(n) for n in names], [False] * 9)  # only the processes kept them

    def test_linked_and_socket_entries_kept(self):
        for name in ("linked", "sock", "free"):
            self.project(name)
        self.mk("user")
        os.symlink("../linked/node_modules", os.path.join(self.root, "user", "node_modules"))
        s = socket.socket(socket.AF_UNIX)
        s.bind(os.path.join(self.root, "sock", "s"))
        s.close()
        self.run_space(25, 61)
        self.assertEqual([self.has_modules(n) for n in ("linked", "sock", "free")], [True, True, False])

    def test_git_repository_keeps_source_git_data_and_tracked_folders(self):
        for name in ("ignored", "tracked", "inside", "broken", "linked-git"):
            d = self.project(name)
            if name == "broken":
                with open(os.path.join(d, ".git"), "w") as fh:
                    fh.write("gitdir: /nonexistent/x\n")
                continue
            git("init", d)
            if name != "tracked":
                with open(os.path.join(d, ".gitignore"), "w") as fh:
                    fh.write("node_modules\n")
            git("add", ".", cwd=d)
            git("commit", "-m", "c", cwd=d)
        git("init", os.path.join(self.root, "inside", "node_modules", "dep"))
        d = os.path.join(self.root, "linked-git")
        os.rename(os.path.join(d, ".git"), os.path.join(d, "git-data"))
        os.symlink("git-data", os.path.join(d, ".git"))
        recs, _ = self.run_space(49, 81)
        self.assertEqual(recs["ignored"]["reason"], "git-unsafe")
        self.assertEqual([self.has_modules(n) for n in ("ignored", "tracked", "inside", "broken", "linked-git")],
                         [False, True, True, True, True])
        d = os.path.join(self.root, "ignored")
        self.assertTrue(os.path.exists(os.path.join(d, "src.js")))
        self.assertEqual(git_out("status", "--porcelain", cwd=d), "")
        git("fsck", "--strict", cwd=d)

    def test_untracked_work_in_a_tagged_folder_kept(self):
        for name, ignore in (("work", ""), ("build", "out\n")):
            d = self.mk(name)
            git("init", d)
            with open(os.path.join(d, ".gitignore"), "w") as fh:
                fh.write(ignore)
            self.blob(11, name, "out", "main.py")
            with open(os.path.join(d, "out", "CACHEDIR.TAG"), "w") as fh:
                fh.write("Signature: 8a477f597d28d172789f06886806bc55\n")
        d = self.mk("build2")  # the same as build, with somebody's repository in it
        shutil.copytree(os.path.join(self.root, "build"), d, symlinks=True, dirs_exist_ok=True)
        os.makedirs(os.path.join(d, "out", "sub"))
        os.symlink("/nonexistent", os.path.join(d, "out", "sub", ".git"))
        self.run_space(25, 33)
        self.assertEqual([self.gone(n + "/out") for n in ("work", "build", "build2")], [False, True, False])

    def test_only_folders_that_a_tool_made(self):
        tag = "Signature: 8a477f597d28d172789f06886806bc55\n"
        for name, files in (("venv", {"v/pyvenv.cfg": "", "v/CACHEDIR.TAG": tag, "v/bin/python": ""}),
                            ("venv-work", {"v/pyvenv.cfg": "", "v/CACHEDIR.TAG": tag, "v/bin/python": "", "v/main.py": ""}),
                            ("cache", {"v/CACHEDIR.TAG": tag}), ("fake-tag", {"v/CACHEDIR.TAG": "x"}),
                            ("npm", {"v/_cacache/index-v5/a": "", "v/_cacache/content-v2/a": ""}),
                            ("dist", {"v/dist/a": ""}), ("no-lock", {"v/package.json": "", "v/node_modules/a": ""}),
                            ("lock", {"v/package.json": "", "v/bun.lock": "", "v/node_modules/a": ""}),
                            # npm's own install: its packages belong to it, no command in this folder makes them again
                            ("bundled", {"lib/node_modules/v/package.json": "", "lib/node_modules/v/package-lock.json": "",
                                         "lib/node_modules/v/node_modules/a": ""})):
            for f, text in files.items():
                path = os.path.join(self.root, name, f)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "w") as fh:
                    fh.write(text)
            deep = {"npm": "v/_cacache", "dist": "v/dist", "no-lock": "v/node_modules", "lock": "v/node_modules",
                    "bundled": "lib/node_modules/v/node_modules"}.get(name, "v")
            self.blob(11, name, deep, "lib" if name.startswith("venv") else "data", "blob")
        recs, _ = self.run_space(25, 100)
        self.assertEqual({n: r["reason"] for n, r in recs.items() if "/" in n},
                         {"venv/v": "pressure:venv", "cache/v": "pressure:cache", "npm/v/_cacache": "pressure:cache",
                          "lock/v/node_modules": "pressure:node_modules"})

    def test_two_folders_of_one_entry(self):
        self.project("p")
        self.project("p/sub", 15)
        self.run_space(25, 20)
        self.assertFalse(self.has_modules("p") or self.has_modules("p/sub"))

    def test_install_that_only_links_to_a_store_kept(self):
        self.project("p")
        os.mkdir(os.path.join(self.root, "store"))
        os.link(os.path.join(self.root, "p", "node_modules", "dep", "index.js"), os.path.join(self.root, "store", "f"))
        _, usage = self.run_space(25, 21)
        self.assertTrue(self.has_modules("p"))
        self.assertLess(usage["used"], 21 * MIB)  # the linked file counts once

    def test_trash_of_a_stopped_run_removed(self):
        self.mk(".tmp-scratch-sweep-trash-1-1")
        self.run_space(1, 100, "--dry-run")
        self.assertFalse(self.gone(".tmp-scratch-sweep-trash-1-1"))
        self.run_space(1, 100)
        self.assertTrue(self.gone(".tmp-scratch-sweep-trash-1-1"))

    def test_one_alert_per_incident_and_one_recovery(self):
        self.blob(20, "big", "data")
        open(os.path.join(self.base, "broken"), "w").close()
        self.run_space(1, 21)
        os.unlink(os.path.join(self.base, "broken"))
        self.assertEqual(self.messages(), [])
        self.run_space(1, 21)  # the failed alert is sent now
        self.run_space(1, 21)
        self.run_space(1, 25)  # 80%: not full, and not over
        self.run_space(1, 21)
        self.assertEqual(len(self.messages()), 1)
        self.assertRegex(self.messages()[0], r"^error .* 95% \(20 MiB of 21 MiB\).* Largest: big 20 MiB \(fresh\)")
        self.run_space(1, 40)
        self.run_space(1, 40)
        self.assertEqual(len(self.messages()), 2)
        self.assertRegex(self.messages()[1], r"^completion .* 50% ")
        self.run_space(1, 21)
        self.assertEqual(len(self.messages()), 3)

    def test_no_alert_when_the_pass_made_space(self):
        self.project("p")
        self.run_space(25, 21)
        self.assertEqual(self.messages(), [])


if __name__ == "__main__":
    unittest.main(verbosity=1)
