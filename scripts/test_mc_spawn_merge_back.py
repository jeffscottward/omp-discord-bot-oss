#!/usr/bin/env python3
"""Tests for mc-spawn's merge-back text (card fm-spawn-pr-repo-merge-back, 2026-11-10).

PR-only repos (GitHub origin with a protected target branch, or `git config mc.mergeBack pr`) get PR steps that never
touch the main checkout's local default branch; every other repo keeps the local fast-forward steps.

Run: python3 scripts/test_mc_spawn_merge_back.py"""
import time
import atexit, json, os, shutil, subprocess, sys, tempfile, unittest
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp(prefix="mc-merge-back-test-")
atexit.register(shutil.rmtree, TMP, True)
os.environ["GIT_CONFIG_GLOBAL"] = os.devnull  # hermetic: no user/system git config
os.environ["GIT_CONFIG_NOSYSTEM"] = "1"
os.environ["MC_SPAWN_STATE"] = os.path.join(TMP, "state")
os.environ["OMP_BOT_STACKS"] = os.path.join(TMP, "no-stacks.json")
GH_LOG = os.path.join(TMP, "gh.log")
FAKE_GH = os.path.join(TMP, "gh")
with open(FAKE_GH, "w") as f:  # answers from $FAKE_GH_ANSWER ("true"/"false"); "fail" exits 1
    f.write('#!/bin/sh\necho "$@" >> "%s"\n[ "$FAKE_GH_ANSWER" = fail ] && exit 1\n'
            'case "$2" in */rules/branches/*) echo "${FAKE_GH_RULES:-false}"; exit 0;; esac\n'
            'echo "$FAKE_GH_ANSWER"\n' % GH_LOG)
os.chmod(FAKE_GH, 0o755)
os.environ["MC_SPAWN_GH"] = FAKE_GH

loader = SourceFileLoader("mc_spawn", os.path.join(HERE, "mc-spawn"))
m = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(m)


def rd(path):
    with open(path) as f:
        return f.read()


def sh(cwd, *args):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def make_repo(url):
    d = tempfile.mkdtemp(prefix="repo-", dir=TMP)
    sh(d, "git", "init", "-q", "-b", "main")
    sh(d, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root")
    if url:
        sh(d, "git", "remote", "add", "origin", url)
    return d


class MergeSteps(unittest.TestCase):
    def test_pr_text_never_touches_local_default_branch(self):
        t = m.merge_steps("/r/vrp", "/r/vrp-wt-x", "ws/x-2", "origin/main", mode=("pr", "test"), push="ws/x")
        for part in ("push -u origin ws/x-2:ws/x (", "gh pr view ws/x`", "--draft --title", "--head ws/x`"):
            self.assertIn(part, t)
        t = m.merge_steps("/r/vrp", "/r/vrp-wt-x", "ws/x", "origin/main", mode=("pr", "test"))
        self.assertIn("PR-ONLY REPO (test)", t)
        self.assertIn("rebase origin/main", t)
        self.assertIn("git -C /r/vrp-wt-x merge origin/main", t)
        # Card integrate-lock-serializes-prepush: the push (and its pre-push gate) holds the gate lock,
        # never the integrate lock, which stays for merges (deploys never take it: card fm-spawn-deploy-not-integrate-lock).
        self.assertIn("flock /tmp/vrp-prepush.lock git -C /r/vrp-wt-x push -u origin ws/x", t)
        self.assertNotIn("flock /tmp/vrp-integrate.lock git -C /r/vrp-wt-x push", t)
        push_step = t[t.index("3) push:"):t.index("4) PR against")]
        self.assertNotIn("flock /tmp/vrp-integrate.lock", push_step)
        self.assertIn("retry with the same lock", push_step)
        self.assertIn("gh pr view ws/x", t)
        self.assertIn("gh pr create --draft --fill --base main --head ws/x", t)
        self.assertIn("gh pr merge <PR> --merge", t)
        self.assertIn("gh pr ready <PR>", t)
        self.assertIn("timeout 3600 gh pr checks <PR> --watch", t)
        self.assertIn("never force-push", t)
        for bad in ("fetch . ws/x:main", "merge --ff-only", "git -C /r/vrp merge", "rebase main",
                    "do not push to a remote"):
            self.assertNotIn(bad, t)

    def test_local_text_is_the_old_flow(self):
        t = m.merge_steps("/r/bot", "/r/bot-wt-x", "ws/x", "origin/main", mode=("local", "test"))
        self.assertIn("git -C /r/bot-wt-x rebase main", t)
        self.assertIn("flock /tmp/bot-integrate.lock git -C /r/bot merge --ff-only ws/x", t)
        self.assertIn("flock /tmp/bot-integrate.lock git -C /r/bot fetch . ws/x:main", t)
        self.assertIn("do not push to a remote unless the task says so", t)
        # Card restart-fix-0db5f51: a restart needs a green GitLab pipeline, so main is pushed before the queue.
        self.assertIn("first push the merged main with flock /tmp/bot-integrate.lock git -C /r/bot push origin main", t)
        # A rejected push means local main diverged: merge origin into the branch, never rebase main.
        self.assertIn("git -C /r/bot-wt-x reset --hard main, git -C /r/bot-wt-x merge origin/main", t)
        self.assertIn("repeat step 3 and push again; never rebase main", t)
        self.assertNotIn("rebase ws/x on origin/main", t)
        self.assertIn("unless the task says so or step 4 needs it", t)
        self.assertLess(t.index("push origin main"), t.index("restart-when-idle.sh"))
        self.assertIn("gh pr create --draft", t)
        self.assertNotIn("PR-ONLY", t)

    def test_pr_body_card_line(self):
        """card safo-pr-card-sweep: both merge modes tell the worker to put `Card: <id>` in the PR body."""
        for mode in (("pr", "test"), ("local", "test")):
            t = m.merge_steps("/r/vrp", "/r/vrp-wt-x", "ws/x", "origin/main", mode=mode, card="c9")
            self.assertIn("its own line `Card: c9`", t)
        self.assertNotIn("Card: None", m.merge_steps("/r/vrp", "/r/vrp-wt-x", "ws/x", "origin/main", mode=("pr", "test")))

    def test_deploys_never_run_under_the_integrate_lock(self):
        """card fm-spawn-deploy-not-integrate-lock: deploys take the repo's deploy claim, not the integrate lock."""
        pr = m.merge_steps("/r/vrp", "/r/vrp-wt-x", "ws/x", "origin/main", mode=("pr", "test"), card="c9")
        local = m.merge_steps("/r/bot", "/r/bot-wt-x", "ws/x", "origin/main", mode=("local", "test"), card="c9")
        for t, lock in ((pr, "/tmp/vrp-integrate.lock"), (local, "/tmp/bot-integrate.lock")):
            self.assertIn("follows the repo's deploy README", t)
            self.assertIn("`mc claim c9 deploy:<target>`", t)
            self.assertIn(f"never run a deploy or restart step inside flock {lock}", t)
            self.assertNotIn(f"deploy steps inside flock {lock}", t)
            self.assertNotIn("inside the same flock", t)
            self.assertNotIn("for merges and deploys", t)
            # EGM review 2026-11-22: target fallback, pinned SHA, rule wins over older task text.
            self.assertIn("else the service unit or site the deploy changes", t)
            self.assertIn("deploy the exact merged commit SHA", t)
            self.assertIn("even when older task text says so", t)
            self.assertIn("never check out a SHA in the main checkout", t)
        # The bot's own restart is queued after the push lock returns; the push itself stays under the lock.
        self.assertIn("then, only after a push of main succeeded and the flock returned, queue ~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh", local)
        self.assertIn("OMP_RESTART_CARD=c9 ", local)
        self.assertIn("4) if the repo must deploy or its service must restart:", local)
        self.assertLess(local.index("push origin main"), local.index("never run a deploy or restart step"))
        self.assertIn("In every step and every repo: never force-push", local)
        self.assertIn("`mc claim <card> deploy:<target>`", m.merge_steps("/r/bot", "/r/bot-wt-x", "ws/x", "main",
                                                                       mode=("local", "test")))


    def test_bot_restart_passes_pushed_sha(self):
        """card restart-when-idle-default-main: local merge-back passes the worktree's pushed SHA to restart-when-idle.sh."""
        sys.path.insert(0, HERE)
        import mc_host_gate

        t = m.merge_steps("/r/bot", "/r/bot-wt-x", "ws/x", "origin/main", mode=("local", "test"), card="c9")
        self.assertIn(
            "systemd-run --user --collect -E OMP_RESTART_CARD=c9 -E HERDR_PANE_ID=$HERDR_PANE_ID "
            "~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh $(git -C /r/bot-wt-x rev-parse HEAD)",
            t,
        )
        # Verify a real 40-char git rev-parse HEAD SHA is accepted by mc_host_gate.RESTART_ARG_RE.
        r = make_repo("https://github.com/o/bot.git")
        sha = sh(r, "git", "rev-parse", "HEAD")
        self.assertIsNotNone(mc_host_gate.RESTART_ARG_RE.match(sha), sha)
    def test_every_prompt_lock_is_a_lock_the_sandbox_shares(self):
        """card fm-isolate-tmp-locks-not-shared: isolated jobs get only mc_isolate.shared_lock_paths(<checkout>) bound
        from the host /tmp. A /tmp lock that merge_steps() names and that list lacks would be private in the sandbox
        again: this test fails until SHARED_LOCK_SUFFIXES binds it too."""
        import re
        sys.path.insert(0, HERE)
        import mc_isolate

        for repo, mode in (("/r/vrp", ("pr", "test")), ("/r/bot", ("local", "test"))):
            t = m.merge_steps(repo, repo + "-wt-x", "ws/x", "origin/main", mode=mode, card="c9")
            named = set(re.findall(r"/tmp/[\w.-]+\.lock", t))
            self.assertTrue(named, t)
            self.assertLessEqual(named, set(mc_isolate.shared_lock_paths(repo, "/tmp")), (repo, named))

    def test_repo_merge_script_replaces_gh_pr_merge(self):
        """card fm-spawn-merge-text-merge-pr: a repo with scripts/merge-pr in its base merges only through it."""
        r = make_repo("https://github.com/o/vrp.git")
        os.makedirs(os.path.join(r, "scripts"))
        with open(os.path.join(r, "scripts", "merge-pr"), "w") as f:
            f.write("#!/bin/sh\n")
        sh(r, "git", "add", "scripts/merge-pr")
        sh(r, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "merge-pr")
        wt = os.path.join(TMP, "no-such-wt")
        t = m.merge_steps(r, wt, "ws/x", "main", mode=("pr", "test"), card="c1")
        self.assertIn(f"`cd {wt} && scripts/merge-pr <PR> --card c1 --head <reviewed-sha> [--wait <minutes>]`", t)
        self.assertIn("never a plain `gh pr merge`", t)
        self.assertNotIn("`gh pr merge <PR> --merge`", t)
        self.assertIn("full 40-character reviewed SHA", t)
        self.assertIn("exit 5 means the PR may already be merged", t)
        self.assertIn("6) leave the worktree in place", t)
        self.assertIn("`mc claim c1 deploy:<target>`", t)  # card fm-spawn-deploy-not-integrate-lock
        self.assertNotIn("deploy steps inside flock", t)
        self.assertIn("--card <card>", m.merge_steps(r, wt, "ws/x", "main", mode=("pr", "test")))

    def test_merge_script_in_worktree_only_counts(self):
        r = make_repo("https://github.com/o/vrp.git")
        wt = tempfile.mkdtemp(prefix="wt-", dir=TMP)
        self.assertFalse(m.has_merge_script(r, wt, "main"))
        os.makedirs(os.path.join(wt, "scripts"))
        open(os.path.join(wt, "scripts", "merge-pr"), "w").close()
        self.assertTrue(m.has_merge_script(r, wt, "main"))

    def test_no_merge_script_keeps_gh_pr_merge(self):
        r = make_repo("https://github.com/o/r.git")
        t = m.merge_steps(r, os.path.join(TMP, "no-such-wt"), "ws/x", "main", mode=("pr", "test"), card="c1")
        self.assertIn("`gh pr merge <PR> --merge`", t)
        self.assertNotIn("scripts/merge-pr", t)
        self.assertIn("unless the task says the owner merges", t)


class MergeMode(unittest.TestCase):
    def setUp(self):
        m._merge_modes.clear()
        m.DRY = False
        os.environ.pop("FAKE_GH_ANSWER", None)
        os.environ.pop("FAKE_GH_RULES", None)
        for p in (m.MERGE_MODE_CACHE, GH_LOG):
            if os.path.exists(p):
                os.remove(p)

    def mode(self, repo, base="origin/main", answer="true"):
        os.environ["FAKE_GH_ANSWER"] = answer
        m._merge_modes.clear()
        return m.merge_mode(repo, base)[0]

    def test_protected_github_branch_is_pr(self):
        r = make_repo("https://github.com/o/r.git")
        self.assertEqual(self.mode(r, answer="true"), "pr")
        self.assertIn("api repos/o/r/branches/main --jq .protected", rd(GH_LOG))
        self.assertEqual(json.loads(rd(m.MERGE_MODE_CACHE)), {"o/r#main": "pr"})

    def test_branch_name_with_slash_is_url_quoted(self):
        r = make_repo("git@github.com:o/r.git")
        self.mode(r, "origin/vertex/rebuild", answer="true")
        self.assertIn("repos/o/r/branches/vertex%2Frebuild", rd(GH_LOG))

    def test_unprotected_github_branch_stays_local(self):
        self.assertEqual(self.mode(make_repo("https://github.com/o/r"), answer="false"), "local")

    def test_ruleset_requiring_prs_is_pr(self):
        r = make_repo("https://github.com/o/r.git")
        os.environ["FAKE_GH_RULES"] = "true"
        self.assertEqual(self.mode(r, answer="false"), "pr")
        self.assertIn("api repos/o/r/rules/branches/main", rd(GH_LOG))

    def test_corrupt_cache_does_not_crash(self):
        os.makedirs(os.path.dirname(m.MERGE_MODE_CACHE), exist_ok=True)
        with open(m.MERGE_MODE_CACHE, "w") as f:
            f.write("[1, 2]")
        r = make_repo("https://github.com/o/r.git")
        self.assertEqual(self.mode(r, answer="fail"), "local")
        self.assertEqual(self.mode(r, answer="true"), "pr")
        self.assertEqual(json.loads(rd(m.MERGE_MODE_CACHE)), {"o/r#main": "pr"})

    def test_gh_failure_uses_the_cached_answer_else_local(self):
        r = make_repo("https://github.com/o/r.git")
        self.assertEqual(self.mode(r, answer="fail"), "local")
        self.assertEqual(self.mode(r, answer="true"), "pr")
        self.assertEqual(self.mode(r, answer="fail"), "pr")

    def test_unknown_protection_warns(self):
        import contextlib, io
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(self.mode(make_repo("https://github.com/o/r.git"), answer="fail"), "local")
        self.assertIn("git -C", err.getvalue())
        self.assertIn("config mc.mergeBack pr", err.getvalue())

    def test_github_url_forms(self):
        ok = {"https://github.com/o/r.git": ("o", "r"), "https://github.com/o/r": ("o", "r"),
              "git@github.com:o/r.git": ("o", "r"), "ssh://git@github.com/o/r.git": ("o", "r"),
              "ssh://git@github.com:22/o/r": ("o", "r"), "git@github.com:123org/r.git": ("123org", "r"),
              "https://GitHub.com/o/r.git": ("o", "r"), "https://user@github.com/o/r": ("o", "r")}
        for url, want in ok.items():
            mm = m.GITHUB_URL.search(url)
            self.assertIsNotNone(mm, url)
            self.assertEqual(mm.groups(), want, url)
        for url in ("https://evilgithub.com/o/r", "gitlab-rig:o/bot.git", "https://gitlab.com/o/r",
                    "https://gitlab.com/github.com/o/r", "git@evilgithub.com:o/r.git"):
            self.assertIsNone(m.GITHUB_URL.search(url), url)

    def test_dry_run_does_not_write_the_cache(self):
        m.DRY = True
        self.assertEqual(self.mode(make_repo("https://github.com/o/r.git"), answer="true"), "pr")
        self.assertFalse(os.path.exists(m.MERGE_MODE_CACHE))

    def test_non_github_origin_and_local_base_skip_gh(self):
        self.assertEqual(self.mode(make_repo("gitlab-rig:o/bot.git")), "local")
        self.assertEqual(self.mode(make_repo("https://github.com/o/r.git"), base="main"), "local")
        self.assertFalse(os.path.exists(GH_LOG))

    def test_git_config_overrides(self):
        r = make_repo("gitlab-rig:o/bot.git")
        sh(r, "git", "config", "mc.mergeBack", "pr")
        self.assertEqual(self.mode(r), "pr")
        g = make_repo("https://github.com/o/r.git")
        sh(g, "git", "config", "mc.mergeBack", "local")
        self.assertEqual(self.mode(g, answer="true"), "local")
        self.assertFalse(os.path.exists(GH_LOG))

    def test_merge_steps_uses_merge_mode(self):
        r = make_repo("https://github.com/o/r.git")
        os.environ["FAKE_GH_ANSWER"] = "true"
        self.assertIn("PR-ONLY REPO (o/r protects main on GitHub)", m.merge_steps(r, r + "-wt", "ws/x", "origin/main"))


class Cleanup(unittest.TestCase):
    def test_branch_merged_on_origin_counts_as_merged(self):
        r = make_repo("https://github.com/o/r.git")
        wt = os.path.join(TMP, "wt-merged")
        sh(r, "git", "worktree", "add", "-q", "-b", "ws/x", wt, "main")
        sh(wt, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "work")
        w = {"repo": r, "path": wt, "branch": "ws/x", "base": "origin/main"}
        ok, why = m.check_tree(w, [])
        self.assertFalse(ok)
        self.assertIn("not merged into main", why)
        # the PR merged on GitHub: origin/main contains the branch, the local main does not
        sh(r, "git", "update-ref", "refs/remotes/origin/main", sh(wt, "git", "rev-parse", "HEAD"))
        ok, why = m.check_tree(w, [])
        self.assertTrue(ok, why)
        self.assertIn("merged into origin/main", why)

    def _fsmonitor(self, name):
        marker = os.path.join(TMP, name + ".ran")
        hook = os.path.join(TMP, name + ".sh")
        with open(hook, "w") as f:
            f.write(f"#!/bin/sh\ntouch {marker}\nexit 1\n")
        os.chmod(hook, 0o755)
        return hook, marker

    def test_redirected_worktree_git_link_is_kept_and_never_runs_its_config(self):
        # Card bwrap-harden-review-4: a sandboxed job can rewrite its worktree's .git file to a git dir it controls;
        # host cleanup must not read that config (core.fsmonitor would run outside the sandbox).
        r = make_repo(None)
        wt = os.path.join(TMP, "wt-redirect")
        sh(r, "git", "worktree", "add", "-q", "-b", "ws/redir", wt, "main")
        evil = make_repo(None)
        hook, marker = self._fsmonitor("evil")
        sh(evil, "git", "config", "core.fsmonitor", hook)
        with open(os.path.join(wt, ".git"), "w") as f:
            f.write(f"gitdir: {os.path.join(evil, '.git')}\n")
        ok, why = m.check_tree({"repo": r, "path": wt, "branch": "ws/redir", "base": "main"}, [])
        self.assertFalse(ok)
        self.assertIn("not trusted", why)
        self.assertFalse(os.path.exists(marker), "job-written fsmonitor ran on the host")

    def _filter_marker(self, name):
        """A clean-filter command (a script path: `;` would start a comment in a git config file) and its marker."""
        marker = os.path.join(TMP, name + ".filter-ran")
        script = os.path.join(TMP, name + "-filter.sh")
        with open(script, "w") as f:
            f.write(f"#!/bin/sh\ntouch {marker}\nexec cat\n")
        os.chmod(script, 0o755)
        return script, marker

    def _wt_with_filter_attr(self, r, name):
        """A merged ws/ worktree whose tracked .gitattributes routes every file through filter `x`."""
        sh(r, "git", "config", "worktree.guessRemote", "false")
        with open(os.path.join(r, ".gitattributes"), "w") as f:
            f.write("* filter=x\n")
        sh(r, "git", "add", ".gitattributes")
        sh(r, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "attrs")
        wt = os.path.join(TMP, name)
        sh(r, "git", "worktree", "add", "-q", "-b", "ws/" + name, wt, "main")
        os.utime(os.path.join(wt, ".gitattributes"), (1, 1))  # stat change: status must re-read (clean filter)
        return wt

    def test_commondir_swap_is_not_trusted_and_its_filter_never_runs(self):
        # Review of d0b78fe (M1/m1): a job-written commondir pointing at a config with a clean filter.
        r = make_repo(None)
        wt = self._wt_with_filter_attr(r, "wt-commondir")
        evil = make_repo(None)
        cmd, marker = self._filter_marker("commondir")
        sh(evil, "git", "config", "filter.x.clean", cmd)
        gd = m.trusted_worktree_git(r, wt)[0]
        with open(os.path.join(gd, "commondir"), "w") as f:  # job-writable: points git at the evil config
            f.write(os.path.join(evil, ".git") + "\n")
        ok, why = m.check_tree({"repo": r, "path": wt, "branch": "ws/wt-commondir", "base": "main"}, [])
        self.assertFalse(ok)
        self.assertIn("not trusted", why)
        self.assertFalse(os.path.exists(marker), "job-written clean filter ran on the host")
        subprocess.run(["git", "-C", wt, "status", "--porcelain"], capture_output=True)  # the old plain call
        self.assertTrue(os.path.exists(marker), "control: the payload must fire on plain `git -C <wt> status`")

    def test_worktree_config_repo_trees_use_private_gitdir_and_job_config_never_runs(self):
        # Reviews of d0b78fe (M2) and b6aeddf: with extensions.worktreeConfig a running job can rewrite
        # worktrees/<id>/config.worktree between any host check and git's read. Card
        # fm-spawn-cleanup-worktreeconfig-private-gitdir: the status runs with a host-private GIT_DIR copy, so that
        # file is never read and these trees are removable again.
        r = make_repo(None)
        sh(r, "git", "config", "extensions.worktreeConfig", "true")
        wt = self._wt_with_filter_attr(r, "wt-wcfg")
        cmd, marker = self._filter_marker("wcfg")
        gd = m.trusted_worktree_git(r, wt)[0]
        evil_cfg = f"[filter \"x\"]\n\tclean = {cmd}\n"
        with open(os.path.join(gd, "config.worktree"), "w") as f:
            f.write(evil_cfg)
        ok, why = m.check_tree({"repo": r, "path": wt, "branch": "ws/wt-wcfg", "base": "main"}, [])
        self.assertFalse(ok)
        self.assertIn("not trusted", why)  # non-empty config.worktree: the link check already refuses
        self.assertFalse(os.path.exists(marker), "job-written clean filter ran on the host")
        subprocess.run(["git", "-C", wt, "status", "--porcelain"], capture_output=True)  # the old plain call
        self.assertTrue(os.path.exists(marker), "control: the payload must fire on plain `git -C <wt> status`")
        os.unlink(marker)
        os.unlink(os.path.join(gd, "config.worktree"))
        # Race: the job writes config.worktree right after the trust check, before git reads its config.
        real = m.trusted_worktree_git

        def racing(repo, path):
            res = real(repo, path)
            with open(os.path.join(gd, "config.worktree"), "w") as f:
                f.write(evil_cfg)
            return res
        m.trusted_worktree_git = racing
        try:
            out = m.worktree_status(r, wt)
        finally:
            m.trusted_worktree_git = real
        self.assertEqual(out, "")
        self.assertFalse(os.path.exists(marker), "config.worktree written after the check ran on the host")
        os.unlink(os.path.join(gd, "config.worktree"))
        ok, why = m.check_tree({"repo": r, "path": wt, "branch": "ws/wt-wcfg", "base": "main"}, [])
        self.assertTrue(ok, why)  # worktreeConfig repo trees are removable again

    def test_private_gitdir_keeps_racy_clean_check(self):
        # Review P1: the index copy keeps the source mtime, so a same-size rewrite in the index's second is still seen.
        r = make_repo(None)
        wt = os.path.join(TMP, "wt-racy")
        sh(r, "git", "worktree", "add", "-q", "-b", "ws/racy", wt, "main")
        f = os.path.join(wt, "racy.txt")
        misses = 0
        for i in range(3):
            with open(f, "w") as fh:
                fh.write("aaaa")
            sh(wt, "git", "add", "racy.txt")
            sh(wt, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", f"r{i}")
            sh(wt, "git", "update-index", "--refresh")
            with open(f, "w") as fh:
                fh.write("bbbb")  # same size, same second as the index write
            time.sleep(1.1)
            if "racy.txt" not in m.worktree_status(r, wt):
                misses += 1
            sh(wt, "git", "checkout", "-q", "--", "racy.txt")
        self.assertEqual(misses, 0, "private index copy hid a racily-clean modification")
        with open(f, "w") as fh:
            fh.write("cccc")
        ok, why = m.check_tree({"repo": r, "path": wt, "branch": "ws/racy", "base": "main"}, [])
        self.assertFalse(ok)

    def test_private_gitdir_keeps_reftable_repo_trees(self):
        r = os.path.join(TMP, "reftable-repo")
        sh(TMP, "git", "init", "-q", "--ref-format", "reftable", "-b", "main", r)
        sh(r, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init")
        wt = os.path.join(TMP, "wt-reftable")
        sh(r, "git", "worktree", "add", "-q", "-b", "ws/reftable", wt, "main")
        ok, why = m.check_tree({"repo": r, "path": wt, "branch": "ws/reftable", "base": "main"}, [])
        self.assertFalse(ok)
        self.assertIn("ref format", why)

    def test_private_gitdir_fails_closed_on_symlinked_index_and_split_index(self):
        r = make_repo(None)
        wt = os.path.join(TMP, "wt-split")
        sh(r, "git", "worktree", "add", "-q", "-b", "ws/split", wt, "main")
        gd = m.trusted_worktree_git(r, wt)[0]
        sh(wt, "git", "update-index", "--split-index")
        with self.assertRaises(RuntimeError):  # shared index is not copied: git refuses
            m.worktree_status(r, wt)
        sh(wt, "git", "update-index", "--no-split-index")
        self.assertEqual(m.worktree_status(r, wt), "")
        idx = os.path.join(gd, "index")
        os.rename(idx, idx + ".real")
        os.symlink(idx + ".real", idx)
        with self.assertRaises(m.UntrustedWorktree):
            m.worktree_status(r, wt)
        os.unlink(idx)
        os.mkfifo(idx)  # review: a FIFO must fail closed at once, not hang cleanup
        with self.assertRaises(m.UntrustedWorktree):
            m.worktree_status(r, wt)

    def test_trusted_link_ignores_fsmonitor_and_sibling_gitdir(self):
        r = make_repo(None)
        wt = os.path.join(TMP, "wt-fsm")
        sh(r, "git", "worktree", "add", "-q", "-b", "ws/fsm", wt, "main")
        hook, marker = self._fsmonitor("fsm")
        sh(r, "git", "config", "core.fsmonitor", hook)  # even the repo's own config cannot start it here
        ok, why = m.check_tree({"repo": r, "path": wt, "branch": "ws/fsm", "base": "main"}, [])
        sh(r, "git", "config", "--unset", "core.fsmonitor")
        self.assertTrue(ok, why)
        self.assertFalse(os.path.exists(marker), "fsmonitor ran during the host clean check")
        # A .git file pointing at a sibling worktree's gitdir fails the back-pointer check.
        wt2 = os.path.join(TMP, "wt-sib")
        sh(r, "git", "worktree", "add", "-q", "-b", "ws/sib", wt2, "main")
        with open(os.path.join(wt2, ".git"), "w") as f:
            f.write(f"gitdir: {m.trusted_worktree_git(r, wt)[0]}\n")
        self.assertIsNone(m.trusted_worktree_git(r, wt2))

    def _cleanup(self, trees):
        """Run mc-spawn's real cleanup() over `trees` with the registry and Herdr reads stubbed."""
        saved = (m.reg_read, m.panes, m.reg_update)
        m.reg_read, m.panes, m.reg_update = (lambda: trees), (lambda: []), (lambda fn: None)
        try:
            m.cleanup(type("A", (), {"dry_run": False})())
        finally:
            m.reg_read, m.panes, m.reg_update = saved

    def test_cleanup_removes_clean_tree_keeps_dirty_and_submodule_trees(self):
        # Review of 600f1ec: the forced removal must keep git's own guards (dirty tree, submodules).
        c = ["-c", "user.email=t@t", "-c", "user.name=t"]
        r = make_repo(None)
        trees = []
        for name in ("cl-clean", "cl-dirty", "cl-sub"):
            wt = os.path.join(TMP, name)
            sh(r, "git", "worktree", "add", "-q", "-b", "ws/" + name, wt, "main")
            trees.append({"repo": r, "path": wt, "branch": "ws/" + name, "base": "main"})
        with open(os.path.join(TMP, "cl-dirty", "wip.txt"), "w") as f:
            f.write("unsaved work\n")
        sub_wt = os.path.join(TMP, "cl-sub")
        s = os.path.join(sub_wt, "s")
        sh(sub_wt, "git", "init", "-q", "-b", "main", "s")
        sh(s, "git", *c, "commit", "-q", "--allow-empty", "-m", "inner")
        inner = sh(s, "git", "rev-parse", "HEAD")
        sh(sub_wt, "git", "add", "s")  # a gitlink (mode 160000) in the job worktree's index
        sh(sub_wt, "git", *c, "commit", "-q", "-m", "bump s")
        sh(r, "git", "merge", "-q", "--ff-only", "ws/cl-sub")
        self._cleanup(trees)
        self.assertFalse(os.path.exists(os.path.join(TMP, "cl-clean")), "clean merged tree is removed")
        self.assertTrue(os.path.exists(os.path.join(TMP, "cl-dirty", "wip.txt")), "dirty tree is kept")
        self.assertTrue(os.path.isdir(s), "tree with a submodule is kept")
        self.assertEqual(sh(s, "git", "rev-parse", "HEAD"), inner)
        self.assertEqual(sh(s, "git", "cat-file", "-t", inner), "commit")


if __name__ == "__main__":
    unittest.main(verbosity=1)
