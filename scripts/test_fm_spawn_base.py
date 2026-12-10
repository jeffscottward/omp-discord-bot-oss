#!/usr/bin/env python3
"""Tests for fm-spawn's base ref check (card fm-stuck-states-forensic (e), 2026-11-19).

An explicit `--base origin/main` on a repo whose default branch has another name failed in `git worktree add` with
"fatal: invalid reference". checked_base() now uses the default branch for a missing default-branch alias and refuses
any other missing ref with a hint that names the default branch.

Run: python3 scripts/test_fm_spawn_base.py"""
import atexit, os, shutil, subprocess, tempfile, unittest
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.realpath(tempfile.mkdtemp(prefix="fm-spawn-base-test-"))
atexit.register(shutil.rmtree, TMP, True)
os.environ["GIT_CONFIG_GLOBAL"] = os.devnull  # hermetic: no user/system git config
os.environ["GIT_CONFIG_NOSYSTEM"] = "1"
os.environ["FM_SPAWN_STATE"] = os.path.join(TMP, "state")
os.environ["OMP_BOT_STACKS"] = os.path.join(TMP, "no-stacks.json")
os.environ["FM_PROVIDERS_JSON"] = os.path.join(TMP, "no-providers.json")
os.environ["FM_NEON_LANE_JSON"] = os.path.join(TMP, "no-neon-lane.json")

loader = SourceFileLoader("fm_spawn", os.path.join(HERE, "fm-spawn"))
m = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(m)


def sh(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True,
                   env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
                        "GIT_COMMITTER_EMAIL": "t@t"})


def make_repo(default):
    """A bare origin whose only branch is `default`, and a clone of it."""
    root = tempfile.mkdtemp(dir=TMP)
    seed, origin, clone = (os.path.join(root, n) for n in ("seed", "origin.git", "clone"))
    os.makedirs(seed)
    sh(seed, "init", "-q", "-b", default)
    open(os.path.join(seed, "f"), "w").write("x\n")
    sh(seed, "add", "f")
    sh(seed, "commit", "-q", "-m", "c1")
    sh(root, "clone", "-q", "--bare", seed, origin)
    sh(root, "clone", "-q", origin, clone)
    return clone


class CheckedBase(unittest.TestCase):
    def test_existing_ref_is_kept(self):
        repo = make_repo("main")
        self.assertEqual(m.checked_base(repo, "origin/main"), ("origin/main", ""))

    def test_missing_default_alias_uses_origin_head(self):
        repo = make_repo("vertex/rebuild")
        base, note = m.checked_base(repo, "origin/main")
        self.assertEqual(base, "origin/vertex/rebuild")
        self.assertIn("default branch origin/vertex/rebuild is used", note)

    def test_missing_other_ref_refuses_with_default_hint(self):
        repo = make_repo("trunk")
        with self.assertRaises(RuntimeError) as cm:
            m.checked_base(repo, "origin/feature-x")
        self.assertIn("default branch is origin/trunk", str(cm.exception))


class FreshAttempt(unittest.TestCase):
    def _args(self, cwd, card="c-fresh", **kw):
        import types
        base = dict(label="Fresh test", cwd=cwd, task="/tmp/t.md", card=card, slug=None, base=None,
                    no_worktree=False, fresh_attempt=card, keep_tests=[], prior_branch=None, failure_note=None)
        base.update(kw)
        return types.SimpleNamespace(**base)

    def test_keep_tests_validation_rejects_traversal_and_abs(self):
        self.assertEqual(m.validate_keep_test_paths(["tests/a.py, tests/b.py", "tests/a.py"]),
                         ["tests/a.py", "tests/b.py"])
        for bad in ("/etc/passwd", "../secret.py", "a/../b.py", "./a.py", "a//b.py", "a\x00b"):
            with self.assertRaises(ValueError, msg=f"should reject {bad!r}"):
                m.validate_keep_test_paths([bad])

    def test_clean_branch_from_default_leaves_prior_branch_intact_and_copies_tests(self):
        repo = make_repo("main")
        # Create a prior failed branch with an implementation file and a repro test file
        sh(repo, "checkout", "-q", "-b", "ws/prior-fail")
        os.makedirs(os.path.join(repo, "tests"), exist_ok=True)
        open(os.path.join(repo, "tests", "repro.py"), "w").write("assert True  # repro\n")
        open(os.path.join(repo, "broken.py"), "w").write("broken = 1\n")
        sh(repo, "add", "tests/repro.py", "broken.py")
        sh(repo, "commit", "-q", "-m", "prior attempt with repro test")
        prior_sha = subprocess.run(["git", "-C", repo, "rev-parse", "ws/prior-fail"],
                                   check=True, capture_output=True, text=True).stdout.strip()
        sh(repo, "checkout", "-q", "main")

        args = self._args(repo, card="card-copy-1", prior_branch="ws/prior-fail",
                          keep_tests=["tests/repro.py"], failure_note="assumed mutable cache")
        info = m.prepare_fresh_attempt(args, repo, env={})
        self.assertEqual(info["attempt"], 1)
        self.assertEqual(info["prior_branch"], "ws/prior-fail")
        self.assertEqual(info["keep_tests"], ["tests/repro.py"])

        # plan() forces a clean worktree from origin/main even with 0 busy panes
        p = m.plan(args, all_panes=[], resolved=(repo, repo, repo, None))
        self.assertTrue(p["worktree"])
        self.assertEqual(p["base"], "origin/main")
        self.assertTrue(p["branch"].startswith("ws/"))
        sh(repo, "worktree", "add", "-q", "-b", p["branch"], p["worktree"], p["base"])
        try:
            copied = m.copy_keep_tests(repo, info["prior_branch"], p["worktree"], info["keep_tests"])
            self.assertEqual(copied, ["tests/repro.py"])
            self.assertEqual(open(os.path.join(p["worktree"], "tests", "repro.py")).read(), "assert True  # repro\n")
            # Broken code from prior branch was NOT carried over
            self.assertFalse(os.path.exists(os.path.join(p["worktree"], "broken.py")))
            # Prior branch stays intact at original SHA
            after_sha = subprocess.run(["git", "-C", repo, "rev-parse", "ws/prior-fail"],
                                       check=True, capture_output=True, text=True).stdout.strip()
            self.assertEqual(after_sha, prior_sha)
        finally:
            sh(repo, "worktree", "remove", "--force", p["worktree"])

    def test_keep_tests_rejects_symlink_in_prior_branch(self):
        repo = make_repo("main")
        sh(repo, "checkout", "-q", "-b", "ws/prior-sym")
        os.symlink("/etc/hosts", os.path.join(repo, "evil.py"))
        sh(repo, "add", "evil.py")
        sh(repo, "commit", "-q", "-m", "add symlink")
        sh(repo, "checkout", "-q", "main")
        wt = tempfile.mkdtemp(dir=TMP)
        with self.assertRaises(m.FreshAttemptError) as cm:
            m.copy_keep_tests(repo, "ws/prior-sym", wt, ["evil.py"])
        self.assertIn("120000", str(cm.exception))

    def test_counterfactual_brief_has_three_lines(self):
        brief = m.build_counterfactual_brief("c99", 2, "ws/old-1", "CI failed on lock", ["tests/repro.py"])
        lines = brief.splitlines()
        self.assertEqual(len(lines), 3)
        self.assertIn("2/2", lines[0])
        self.assertIn("ws/old-1", lines[1])
        self.assertIn("tests/repro.py", lines[1])
        self.assertIn("orthogonal hypothesis Z", lines[2])

    def test_cap_of_two_refuses_third_attempt(self):
        repo = make_repo("main")
        card = "card-cap-test"
        args = self._args(repo, card=card)
        self.assertEqual(m.prepare_fresh_attempt(args, repo, env={})["attempt"], 1)
        m.fresh_attempts_record(card, {"attempt": 1, "branch": "ws/a1"})
        self.assertEqual(m.prepare_fresh_attempt(args, repo, env={})["attempt"], 2)
        m.fresh_attempts_record(card, {"attempt": 2, "branch": "ws/a2"})
        with self.assertRaises(m.FreshAttemptError) as cm:
            m.prepare_fresh_attempt(args, repo, env={})
        self.assertEqual(cm.exception.rc, m.EXIT_FRESH_CAP)
        self.assertIn("2/2", str(cm.exception))
        self.assertIn("ws/a1", str(cm.exception))

    def test_kill_switch_and_no_worktree_refused(self):
        repo = make_repo("main")
        args = self._args(repo, card="card-kill")
        with self.assertRaises(m.FreshAttemptError) as cm:
            m.prepare_fresh_attempt(args, repo, env={"FM_FRESH_ATTEMPT": "0"})
        self.assertEqual(cm.exception.rc, 5)
        self.assertIn("FM_FRESH_ATTEMPT=0", str(cm.exception))

        args_nw = self._args(repo, card="card-nw", no_worktree=True)
        with self.assertRaises(m.FreshAttemptError) as cm2:
            m.prepare_fresh_attempt(args_nw, repo, env={})
        self.assertIn("--no-worktree", str(cm2.exception))


    def test_keep_tests_rejects_symlinked_parent_dir_without_escape(self):
        repo = make_repo("main")
        sh(repo, "checkout", "-q", "-b", "ws/prior-nested")
        os.makedirs(os.path.join(repo, "sub", "deep"), exist_ok=True)
        open(os.path.join(repo, "sub", "deep", "repro.py"), "w").write("assert True\n")
        sh(repo, "add", "sub/deep/repro.py")
        sh(repo, "commit", "-q", "-m", "nested repro")
        sh(repo, "checkout", "-q", "main")

        wt = tempfile.mkdtemp(dir=TMP)
        outside = tempfile.mkdtemp(dir=TMP)
        os.symlink(outside, os.path.join(wt, "sub"))
        with self.assertRaises(m.FreshAttemptError) as cm:
            m.copy_keep_tests(repo, "ws/prior-nested", wt, ["sub/deep/repro.py"])
        self.assertIn("symlink", str(cm.exception))
        # Must NOT have created `deep` inside `outside` before rejecting
        self.assertFalse(os.path.exists(os.path.join(outside, "deep")))

    def test_keep_tests_rejects_directory_tree_on_prior_branch(self):
        repo = make_repo("main")
        sh(repo, "checkout", "-q", "-b", "ws/prior-dir")
        os.makedirs(os.path.join(repo, "tests"), exist_ok=True)
        open(os.path.join(repo, "tests", "a.py"), "w").write("x = 1\n")
        sh(repo, "add", "tests/a.py")
        sh(repo, "commit", "-q", "-m", "dir tree")
        sh(repo, "checkout", "-q", "main")
        wt = tempfile.mkdtemp(dir=TMP)
        with self.assertRaises(m.FreshAttemptError) as cm:
            m.copy_keep_tests(repo, "ws/prior-dir", wt, ["tests"])
        self.assertIn("regular file blob", str(cm.exception))

    def test_keep_tests_rejects_destination_symlink_and_leading_dash_branch(self):
        repo = make_repo("main")
        sh(repo, "checkout", "-q", "-b", "ws/prior-file")
        open(os.path.join(repo, "repro.py"), "w").write("x = 1\n")
        sh(repo, "add", "repro.py")
        sh(repo, "commit", "-q", "-m", "file")
        sh(repo, "checkout", "-q", "main")
        wt = tempfile.mkdtemp(dir=TMP)
        os.symlink("/tmp/does-not-matter", os.path.join(wt, "repro.py"))
        with self.assertRaises(m.FreshAttemptError) as cm:
            m.copy_keep_tests(repo, "ws/prior-file", wt, ["repro.py"])
        self.assertIn("symlink", str(cm.exception))
        with self.assertRaises(m.FreshAttemptError) as cm2:
            m.resolve_prior_branch("c-dash", repo, "--upload-pack=evil")
        self.assertIn("must not start with '-'", str(cm2.exception))

    def test_atomic_reserve_release_and_finalize(self):
        card = "card-atomic-slot"
        n1, t1 = m.fresh_attempts_reserve(card, {"branch": "ws/b1"})
        n2, t2 = m.fresh_attempts_reserve(card, {"branch": "ws/b2"})
        self.assertEqual((n1, n2), (1, 2))
        with self.assertRaises(m.FreshAttemptError) as cm:
            m.fresh_attempts_reserve(card, {"branch": "ws/b3"})
        self.assertEqual(cm.exception.rc, m.EXIT_FRESH_CAP)
        # Releasing slot 2 frees it cleanly
        m.fresh_attempts_release(card, t2)
        n2b, t2b = m.fresh_attempts_reserve(card, {"branch": "ws/b2-boat"})
        self.assertEqual(n2b, 2)
        m.fresh_attempts_finalize(card, t2b, {"branch": "ws/b2-boat-final"})
        rows = m.fresh_attempts_read(card)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1]["branch"], "ws/b2-boat-final")
        self.assertNotIn("pending", rows[1])


    def test_atexit_guard_releases_unfinalized_slot(self):
        card = "card-atexit-guard"
        n1, tok = m.fresh_attempts_reserve(card, {"branch": "ws/pending"})
        self.assertEqual(n1, 1)
        m._ACTIVE_FRESH = (card, tok)
        m._release_active_fresh()
        self.assertEqual(m.fresh_attempts_read(card), [])

    def test_copy_keep_tests_updates_exec_mode_on_overwrite(self):
        repo = make_repo("main")
        sh(repo, "checkout", "-q", "-b", "ws/prior-exec")
        p_exec = os.path.join(repo, "run_repro.sh")
        open(p_exec, "w").write("#!/bin/sh\nexit 0\n")
        os.chmod(p_exec, 0o755)
        sh(repo, "add", "run_repro.sh")
        sh(repo, "commit", "-q", "-m", "exec repro")
        sh(repo, "checkout", "-q", "main")
        wt = tempfile.mkdtemp(dir=TMP)
        dst = os.path.join(wt, "run_repro.sh")
        open(dst, "w").write("old\n")
        os.chmod(dst, 0o644)
        copied = m.copy_keep_tests(repo, "ws/prior-exec", wt, ["run_repro.sh"])
        self.assertEqual(copied, ["run_repro.sh"])
        self.assertEqual(os.stat(dst).st_mode & 0o777, 0o755)

    def test_free_boat_fresh_branch_avoids_collision(self):
        repo = make_repo("main")
        sh(repo, "branch", "ws/myjob-fresh-1")
        self.assertEqual(m.free_boat_fresh_branch(repo, "myjob", 1), "ws/myjob-fresh-1-2")

    def test_queue_entry_and_cmd_preserve_fresh_attempt_flags(self):
        import types
        args = types.SimpleNamespace(
            queue_id=None, queue_ts=0, queue=None, queue_handoff=None, queue_alerted=0, queue_spilled_from=None,
            label="Fresh Q", cwd=TMP, task=os.path.join(TMP, "t.md"), card="c-q", slug=None, base=None,
            model=None, boat="off", rig_need="Herdr", no_worktree=False, isolate="auto", boat_only=False,
            fresh_attempt="c-q", keep_tests=["tests/repro.py"], prior_branch="ws/old", failure_note="failed lock",
        )
        row = m.queue_entry(args, "meta-dev", "wB")
        cmd = m.queued_cmd(row)
        self.assertIn("--fresh-attempt", cmd)
        self.assertIn("c-q", cmd)
        self.assertIn("--keep-tests", cmd)
        self.assertIn("tests/repro.py", cmd)
        self.assertIn("--prior-branch", cmd)
        self.assertIn("ws/old", cmd)
        self.assertIn("--failure-note", cmd)
        self.assertIn("failed lock", cmd)


class CrossModelReviewWiring(unittest.TestCase):
    def test_effective_worker_model_normalizes_and_resolves_default(self):
        import fm_outcomes as O
        self.assertEqual(m.effective_worker_model(["--model", "antigravity-cli/gemini-4-neon:high"]),
                         "antigravity-cli/gemini-4-neon")
        cfg = os.path.join(TMP, "omp-cfg.yml")
        old_cfg = m.OMP_CONFIG
        try:
            m.OMP_CONFIG = cfg
            open(cfg, "w").write("modelRoles:\n  default: antigravity-cli/gemini-4-neon:medium\n")
            self.assertEqual(m.effective_worker_model([]), "antigravity-cli/gemini-4-neon")
            # Bare alias fails MODEL_RE -> falls back to JOB_SAFE_MODEL
            open(cfg, "w").write("modelRoles:\n  default: opus\n")
            self.assertEqual(m.effective_worker_model([]), m.JOB_SAFE_MODEL)
            # OpenAI default rejected -> falls back to JOB_SAFE_MODEL
            open(cfg, "w").write("modelRoles:\n  default: openai-codex/gpt-6-luna\n")
            self.assertEqual(m.effective_worker_model([]), m.JOB_SAFE_MODEL)
            # Explicit valid model overrides default
            self.assertEqual(m.effective_worker_model(["--model", "anthropic/claude-opus-5-5:auto"]),
                             "anthropic/claude-opus-5-5")
            self.assertIsNotNone(O.normalize_model_id(m.effective_worker_model([])))
        finally:
            m.OMP_CONFIG = old_cfg

    def test_plan_and_prompt_wiring_and_guards(self):
        import json, time
        import fm_outcomes as O
        now_ms = int(time.time() * 1000)
        p_both = os.path.join(TMP, "cmr-both.json")
        p_only_gem = os.path.join(TMP, "cmr-gem.json")
        l_empty = os.path.join(TMP, "cmr-lane.json")
        open(p_both, "w").write(json.dumps({"generatedAt": now_ms - 30_000, "providers": [
            {"id": "anthropic", "state": "ok", "rows": [{"account": "a", "name": "Claude", "window": "7d", "pct": 5, "status": "ok"}]},
            {"id": "antigravity-cli", "state": "ok", "rows": [{"account": "b", "name": "Gemini Models", "window": "7d", "pct": 10, "status": "ok"}]},
        ]}))
        open(p_only_gem, "w").write(json.dumps({"generatedAt": now_ms - 30_000, "providers": [
            {"id": "anthropic", "state": "full", "rows": [{"account": "a", "name": "Claude", "window": "7d", "pct": 100, "status": "exhausted"}]},
            {"id": "antigravity-cli", "state": "ok", "rows": [
                {"account": "b", "name": "Gemini Models", "window": "7d", "pct": 10, "status": "ok"},
                {"account": "b", "name": "Claude and GPT models", "window": "7d", "pct": 100, "status": "exhausted"},
            ]},
        ]}))
        open(l_empty, "w").write(json.dumps({"groups": {}}))
        base_env = {"FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_empty, "FM_SPAWN_STATE": os.path.join(TMP, "cmr-st")}

        t_card = next(f"cmr-{i}" for i in range(30) if O.assign_cross_model_review(f"cmr-{i}", "antigravity-cli/gemini-4-neon", env=base_env)["bucket"] == 1)
        c_card = next(f"cmr-{i}" for i in range(30) if O.assign_cross_model_review(f"cmr-{i}", "antigravity-cli/gemini-4-neon", env=base_env)["bucket"] == 0)

        # Treatment on rig Flow: full -> cross-model prompt with CLI + fallback
        pl_t = m.cross_model_review_plan(t_card, "full", ["--model", "antigravity-cli/gemini-4-neon"], env=base_env, now_ms=now_ms)
        self.assertTrue(pl_t["enabled"] and pl_t["arm"] == "treatment" and pl_t["effectiveReviewerModel"] == "anthropic/claude-opus-5-5")
        pr_t = m.cross_model_review_prompt(pl_t, base_ref="origin/main")
        self.assertIn("arm=treatment, cross-model", pr_t)
        self.assertIn("omp -p --no-session --no-tools --tools=read,grep --max-time=5m --model anthropic/claude-opus-5-5", pr_t)
        self.assertIn(f"git diff origin/main...HEAD > /tmp/{t_card}-review.diff", pr_t)
        self.assertIn("--reviewer-model anthropic/claude-opus-5-5", pr_t)

        # Control on rig Flow: full -> same-model prompt with standardized CLI
        pl_c = m.cross_model_review_plan(c_card, "full", ["--model", "antigravity-cli/gemini-4-neon"], env=base_env, now_ms=now_ms)
        self.assertTrue(pl_c["enabled"] and pl_c["arm"] == "control" and pl_c["effectiveReviewerModel"] == "antigravity-cli/gemini-4-neon")
        pr_c = m.cross_model_review_prompt(pl_c, base_ref=None)
        self.assertIn("arm=control, same-model", pr_c)
        self.assertIn("omp -p --no-session --no-tools --tools=read,grep --max-time=5m --model antigravity-cli/gemini-4-neon", pr_c)
        self.assertNotIn("None...HEAD", pr_c)

        # Treatment when alternate lab exhausted -> quota fallback to worker model
        pl_fb = m.cross_model_review_plan(t_card, "full", ["--model", "antigravity-cli/gemini-4-neon"],
                                          env={**base_env, "FM_PROVIDERS_JSON": p_only_gem}, now_ms=now_ms)
        self.assertTrue(pl_fb["quotaFallback"])
        self.assertEqual(pl_fb["effectiveReviewerModel"], "antigravity-cli/gemini-4-neon")
        self.assertIn("quota-fallback", m.cross_model_review_prompt(pl_fb))

        # Scope guards: short flow, Boat, Mac overflow, cardless -> None
        self.assertIsNone(m.cross_model_review_plan(t_card, "short", ["--model", "antigravity-cli/gemini-4-neon"], env=base_env, now_ms=now_ms))
        self.assertIsNone(m.cross_model_review_plan(t_card, "full", ["--model", "antigravity-cli/gemini-4-neon"], boat_env="base", env=base_env, now_ms=now_ms))
        self.assertIsNone(m.cross_model_review_plan(t_card, "full", ["--model", "antigravity-cli/gemini-4-neon"], mac_overflow=True, env=base_env, now_ms=now_ms))
        self.assertIsNone(m.cross_model_review_plan(None, "full", ["--model", "antigravity-cli/gemini-4-neon"], env=base_env, now_ms=now_ms))

        # Kill switch FM_CROSS_MODEL_REVIEW=0 -> disabled, empty prompt
        pl_off = m.cross_model_review_plan(t_card, "full", ["--model", "antigravity-cli/gemini-4-neon"],
                                           env={**base_env, "FM_CROSS_MODEL_REVIEW": "0"}, now_ms=now_ms)
        self.assertFalse(pl_off["enabled"])
        self.assertEqual(m.cross_model_review_prompt(pl_off), "")

    def test_dry_run_includes_cross_model_review_for_rig_full_only(self):
        import json, time
        repo = make_repo("main")
        now_ms = int(time.time() * 1000)
        p_both = os.path.join(TMP, "dry-both.json")
        l_empty = os.path.join(TMP, "dry-lane.json")
        open(p_both, "w").write(json.dumps({"generatedAt": now_ms - 10_000, "providers": [
            {"id": "anthropic", "state": "ok", "rows": [{"account": "a", "name": "Claude", "window": "7d", "pct": 0, "status": "ok"}]},
            {"id": "antigravity-cli", "state": "ok", "rows": [{"account": "b", "name": "Gemini Models", "window": "7d", "pct": 0, "status": "ok"}]},
        ]}))
        open(l_empty, "w").write(json.dumps({"groups": {}}))
        t_full = os.path.join(TMP, "task-full.md")
        t_short = os.path.join(TMP, "task-short.md")
        open(t_full, "w").write("# T\nFlow: full\n## Acceptance check\n- ok\n")
        open(t_short, "w").write("# T\nFlow: short\n## Acceptance check\n- ok\n")
        fake_herdr = os.path.join(TMP, "fake-herdr")
        open(fake_herdr, "w").write('#!/usr/bin/env python3\nimport sys\nprint(\'{"result":{"panes":[],"workspaces":[{"id":"wB","name":"Github"}]}}\')\n')
        os.chmod(fake_herdr, 0o755)
        fake_fm = os.path.join(TMP, "fake-fm")
        open(fake_fm, "w").write('#!/usr/bin/env python3\nimport sys\nprint("{}")\n')
        os.chmod(fake_fm, 0o755)
        fake_omp_cfg = os.path.join(TMP, "dry-omp.yml")
        open(fake_omp_cfg, "w").write("modelRoles:\n  default: antigravity-cli/gemini-4-neon\n")
        env = {**os.environ, "FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_empty,
               "FM_SPAWN_STATE": os.path.join(TMP, "dry-st"), "FM_NO_HERDR": "1",
               "FM_SPAWN_HERDR": fake_herdr, "FM_SPAWN_FM": fake_fm,
               "FM_SPAWN_OMP_CONFIG": fake_omp_cfg}
        env.pop("FM_CROSS_MODEL_REVIEW", None)
        r_full = subprocess.run(
            [os.sys.executable, os.path.join(HERE, "fm-spawn"), "--dry-run", "--boat", "off",
             "--rig-need", "Herdr", "--label", "DryFull", "--cwd", repo, "--task", t_full,
             "--card", "card-dry-full", "--model", "antigravity-cli/gemini-4-neon"],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(r_full.returncode, 0, r_full.stderr)
        out_full = json.loads(r_full.stdout)
        self.assertIn("cross_model_review", out_full)
        self.assertTrue(out_full["cross_model_review"]["enabled"])
        self.assertIn("Step 6 review assignment", out_full.get("cross_model_review_prompt", ""))

        r_off = subprocess.run(
            [os.sys.executable, os.path.join(HERE, "fm-spawn"), "--dry-run", "--boat", "off",
             "--rig-need", "Herdr", "--label", "DryOff", "--cwd", repo, "--task", t_full,
             "--card", "card-dry-full", "--model", "antigravity-cli/gemini-4-neon"],
            capture_output=True, text=True, env={**env, "FM_CROSS_MODEL_REVIEW": "0"}, timeout=30,
        )
        self.assertEqual(r_off.returncode, 0, r_off.stderr)
        out_off = json.loads(r_off.stdout)
        self.assertFalse(out_off["cross_model_review"]["enabled"])
        self.assertNotIn("cross_model_review_prompt", out_off)

        r_short = subprocess.run(
            [os.sys.executable, os.path.join(HERE, "fm-spawn"), "--dry-run", "--boat", "off",
             "--rig-need", "Herdr", "--label", "DryShort", "--cwd", repo, "--task", t_short,
             "--card", "card-dry-short", "--model", "antigravity-cli/gemini-4-neon"],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(r_short.returncode, 0, r_short.stderr)
        self.assertNotIn("cross_model_review", json.loads(r_short.stdout))

    def test_launch_queued_and_live_spawn_forward_cross_model_env_and_prompt(self):
        import json, time
        from unittest import mock
        # 1) launch_queued forwards FM_CROSS_MODEL_REVIEW, FM_PROVIDERS_JSON, FM_NEON_LANE_JSON into systemd-run --setenv
        captured = []
        class _Res:
            returncode = 0
            stdout = ""
            stderr = ""
        def _fake_run(cmd, **kw):
            captured.append(cmd)
            return _Res()
        old_launcher = m.LAUNCHER
        try:
            m.LAUNCHER = ""
            with mock.patch.dict(os.environ, {
                "FM_CROSS_MODEL_REVIEW": "0",
                "FM_PROVIDERS_JSON": "/tmp/p.json",
                "FM_NEON_LANE_JSON": "/tmp/l.json",
            }):
                with mock.patch.object(m.subprocess, "run", side_effect=_fake_run):
                    ok_q, _ = m.launch_queued({"id": "q-cmr-1", "label": "Q", "cwd": TMP, "task": "/tmp/t.md",
                                               "stack": "meta-dev", "workspace": "wB"})
            self.assertTrue(ok_q)
            self.assertIn("--setenv=FM_CROSS_MODEL_REVIEW=0", captured[0])
            self.assertIn("--setenv=FM_PROVIDERS_JSON=/tmp/p.json", captured[0])
            self.assertIn("--setenv=FM_NEON_LANE_JSON=/tmp/l.json", captured[0])
            self.assertTrue(any(x.startswith("--setenv=FM_SPAWN_STATE=") for x in captured[0]), captured[0])
        finally:
            m.LAUNCHER = old_launcher

        # 2) Live rig spawn (with fake herdr recording argv) injects Step 6 prompt & forwards --env flags
        repo = make_repo("main")
        now_ms = int(time.time() * 1000)
        p_both = os.path.join(TMP, "live-both.json")
        l_empty = os.path.join(TMP, "live-lane.json")
        open(p_both, "w").write(json.dumps({"generatedAt": now_ms - 10_000, "providers": [
            {"id": "anthropic", "state": "ok", "rows": [{"account": "a", "name": "Claude", "window": "7d", "pct": 0, "status": "ok"}]},
            {"id": "antigravity-cli", "state": "ok", "rows": [{"account": "b", "name": "Gemini Models", "window": "7d", "pct": 0, "status": "ok"}]},
        ]}))
        open(l_empty, "w").write(json.dumps({"groups": {}}))
        t_full = os.path.join(TMP, "live-full.md")
        open(t_full, "w").write("# T\nFlow: full\n## Acceptance check\n- ok\n")
        herdr_log = os.path.join(TMP, "herdr-calls.jsonl")
        fake_herdr = os.path.join(TMP, "fake-live-herdr")
        open(fake_herdr, "w").write(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            f"with open({herdr_log!r}, 'a') as fh: fh.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            "a = sys.argv[1:]\n"
            "if a[:2] == ['pane', 'list']: print(json.dumps({'result': {'panes': [{'pane_id': 'wB:p0', 'workspace_id': 'wB', 'cwd': '/tmp'}]}}))\n"
            "elif a[:2] == ['workspace', 'list']: print(json.dumps({'result': {'workspaces': [{'id': 'wB', 'workspace_id': 'wB', 'name': 'Github', 'title': 'Github'}]}}))\n"
            "elif a[:2] == ['tab', 'list']: print(json.dumps({'result': {'tabs': []}}))\n"
            "elif a[:2] == ['tab', 'create']: print(json.dumps({'result': {'tab_id': 't1', 'pane_id': 'wB:p1'}}))\n"
            "elif a[:2] == ['pane', 'process-info']: print(json.dumps({'result': {'process': {'name': 'omp'}}}))\n"
            f"elif a[:2] == ['pane', 'get']: print(json.dumps({{'result': {{'pane': {{'agent_session': {{'value': {t_full!r}}}}}}}}}))\n"
            "else: print(json.dumps({'result': {'ok': True}}))\n"
        )
        os.chmod(fake_herdr, 0o755)
        fake_fm = os.path.join(TMP, "fake-live-fm")
        open(fake_fm, "w").write("#!/usr/bin/env python3\nprint('{}')\n")
        os.chmod(fake_fm, 0o755)
        fake_omp_cfg = os.path.join(TMP, "live-omp.yml")
        open(fake_omp_cfg, "w").write("modelRoles:\n  default: antigravity-cli/gemini-4-neon\n")
        env = {**os.environ, "FM_PROVIDERS_JSON": p_both, "FM_NEON_LANE_JSON": l_empty,
               "FM_SPAWN_STATE": os.path.join(TMP, "live-st"), "FM_SPAWN_HERDR": fake_herdr,
               "FM_SPAWN_FM": fake_fm, "FM_SPAWN_OMP_CONFIG": fake_omp_cfg,
               "FM_SPAWN_FAST": "1", "FM_SPAWN_CHANNEL_WAIT_S": "0", "FM_SPAWN_OMP_WAIT_S": "5"}
        env.pop("FM_CROSS_MODEL_REVIEW", None)
        r = subprocess.run(
            [os.sys.executable, os.path.join(HERE, "fm-spawn"), "--boat", "off", "--isolate", "off",
             "--workspace", "wB", "--rig-need", "Herdr", "--label", "LiveRig", "--cwd", repo, "--task", t_full,
             "--card", "card-live-rig", "--model", "antigravity-cli/gemini-4-neon"],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = [json.loads(line) for line in open(herdr_log)]
        tab_call = next(c for c in calls if c[:2] == ["tab", "create"])
        self.assertIn(f"FM_PROVIDERS_JSON={p_both}", tab_call)
        self.assertIn(f"FM_NEON_LANE_JSON={l_empty}", tab_call)
        self.assertIn(f"FM_SPAWN_STATE={os.path.join(TMP, 'live-st')}", tab_call)
        prompt_call = next(c for c in calls if c[:2] == ["agent", "prompt"])
        self.assertIn("Step 6 review assignment (card card-live-rig", prompt_call[-1])
        self.assertIn("--reviewer-model", prompt_call[-1])
if __name__ == "__main__":
    unittest.main(verbosity=1)
