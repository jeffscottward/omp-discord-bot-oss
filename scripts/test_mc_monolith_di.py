"""Pure-DI unit tests, AST import-cycle gate, lazy-import check, and selftest contract tests (card arch-f8x9-py-monolith-split, P0-3).

Run: python3 -B scripts/test_mc_monolith_di.py
"""
import ast
import datetime
import glob
import importlib.util
import json
import os
import pathlib
import stat
import subprocess
import sys
import types
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
REPO = os.path.dirname(HERE)
KIT_BIN = os.path.join(REPO, "kit", "bin")
if HERE not in sys.path:
    sys.path.insert(0, HERE)
if KIT_BIN not in sys.path:
    sys.path.append(KIT_BIN)

import mc_autogrind_lanes
import mc_autogrind_pickup
import mc_autogrind_repo
import mc_autogrind_rules
import mc_autogrind_stale
import mc_autogrind_text
import mc_spawn_deps
import mc_spawn_fresh
import mc_spawn_git
import mc_spawn_lanes
import mc_spawn_models
import mc_spawn_queue
import mc_spawn_workspace


class TestAutogrindPureDI(unittest.TestCase):
    def test_text_module_is_pure(self):
        self.assertIn("¦", mc_autogrind_text.cut_links("see https://discord.com/channels/1/2/3 now"))
        self.assertIn("<!-- mc:limits v1 -->", mc_autogrind_text.limits_block())
        cleaned = mc_autogrind_text.strip_limits_block(
            "prefix\n" + mc_autogrind_text.limits_block() + "\nsuffix"
        )
        self.assertNotIn("never arm trading", cleaned)
        self.assertIn("prefix", cleaned)
        self.assertIn("suffix", cleaned)

    def test_rules_gate_and_skip_reason_with_fake_deps(self):
        ctx = {"holds": set(), "cfg": {"skipStacks": ["personal"]}, "byId": {}, "now": 0,
               "recent": {}, "queued": set(), "tries": {}, "progress": {}, "receipts": {},
               "today": datetime.date(2026, 12, 21), "stack": "meta-dev", "taskText": ""}
        self.assertTrue(mc_autogrind_rules._gate(ctx, "owner-action"))
        self.assertEqual(ctx["fired"], "owner-action")

        fake_deps = types.SimpleNamespace(
            tags=lambda c: [],
            links=lambda s: [],
            VERTEX_STACKS=frozenset(("vertex", "vertex-ui")),
            card_elevated_profile=lambda c: None,
            approved_sandbox_profile_for=lambda c, ctx: None,
            _pending_done_blockers=lambda c, ctx: [],
            is_transient_blocked=lambda c, r: False,
            is_ci_wait_blocked=lambda c, r: False,
            is_structured_blocked=lambda c, r: False,
            _effective_time_card=lambda c, r: c,
            pickup_reason=lambda *a, **kw: None,
            SP=types.SimpleNamespace(OPEN_STATES="backlog,planned,partial,blocked,open,waiting,running"),
        )
        why = mc_autogrind_rules.skip_reason({"id": "c1", "s": "planned", "action": "confirm key"}, ctx, deps=fake_deps)
        self.assertIn("owner action", why)

    def test_pickup_priority_and_tags_with_fake_deps(self):
        fake_deps = types.SimpleNamespace(
            PRIORITY={"p0": 0, "p1": 1, "p2": 2, "low": 3},
            SP=types.SimpleNamespace(_tags=lambda raw: [str(x).lower() for x in (raw or [])]),
        )
        self.assertEqual(mc_autogrind_pickup.priority({"priority": "p0"}, deps=fake_deps), 0)
        self.assertEqual(mc_autogrind_pickup.priority({"priority": "low"}, deps=fake_deps), 3)
        self.assertEqual(mc_autogrind_pickup.priority({}, deps=fake_deps), 2)
        self.assertEqual(mc_autogrind_pickup.tags({"tags": ["Meta-Dev", "p0"]}, deps=fake_deps), ["meta-dev", "p0"])

    def test_stale_local_names_and_in_ranges_with_fake_deps(self):
        fake_deps = types.SimpleNamespace()
        self.assertTrue(mc_autogrind_stale.in_ranges(5, [(1, 10)], [1], deps=fake_deps))
        self.assertFalse(mc_autogrind_stale.in_ranges(15, [(1, 10)], [1], deps=fake_deps))
        self.assertIn("omarchy-rig", mc_autogrind_stale.local_names(deps=fake_deps))

    def test_lanes_neon_cap_and_starve_groups_with_fake_deps(self):
        fake_deps = types.SimpleNamespace(
            SP=types.SimpleNamespace(boat_stack_cap=lambda st, conf: (conf.get("neonCaps") or {}).get(st, conf.get("neonDefaultCap", 0)))
        )
        conf = {"neonCaps": {"meta-dev": 3}, "neonDefaultCap": 1}
        self.assertEqual(mc_autogrind_lanes.neon_cap(conf, "meta-dev", deps=fake_deps), 3)
        self.assertEqual(mc_autogrind_lanes.neon_cap(conf, "other", deps=fake_deps), 1)
        groups = mc_autogrind_lanes.starve_groups([("c1", "no repo"), ("c2", "no repo")], {}, deps=fake_deps)
        self.assertEqual(groups[0][0], "no repo")
        self.assertEqual(groups[0][1], 2)

    def test_repo_card_flow_and_label_for_with_fake_deps(self):
        fake_deps = types.SimpleNamespace(
            tags=lambda c: [],
        )
        self.assertEqual(mc_autogrind_repo.card_flow({"id": "c1", "t": "Refactor module", "n": "code change"}, None, deps=fake_deps), "full")
        self.assertIn("Fix bug", mc_autogrind_repo.label_for({"id": "c1", "t": "Fix bug"}, deps=fake_deps))


class TestSpawnPureDI(unittest.TestCase):
    def test_models_is_openai_and_stack_of_area_with_fake_deps(self):
        fake_deps = types.SimpleNamespace(
            JOB_STACK="meta-dev",
            STACK_AREAS={"vertex": ["vertex"], "infra": ["ops", "discord"]},
            STACK_KEYWORDS={"vertex": ["charts", "backtest"]},
        )
        self.assertTrue(mc_spawn_models.is_openai_model("openai-codex/gpt-5", deps=fake_deps))
        self.assertFalse(mc_spawn_models.is_openai_model("anthropic/claude-opus-5-5", deps=fake_deps))
        self.assertEqual(mc_spawn_models.stack_of_area("ops", deps=fake_deps), "infra")
        self.assertEqual(mc_spawn_models.stack_of_area("unknown-area", deps=fake_deps), "meta-dev")
        self.assertIsNone(mc_spawn_models.stack_of_area("unknown-area", None, deps=fake_deps))
        self.assertEqual(mc_spawn_models.stack_of_text("fix vertex charts", deps=fake_deps), "vertex")

    def test_git_slugify_and_github_slug_with_fake_deps(self):
        fake_deps = types.SimpleNamespace()
        self.assertEqual(mc_spawn_git.slugify("Hello World! 123", deps=fake_deps), "hello-world-123")
        self.assertEqual(mc_spawn_git.github_slug("git@github.com:org/repo.git", deps=fake_deps), "org/repo")
        self.assertIsNone(mc_spawn_git.github_slug("gitlab-rig:org/repo.git", deps=fake_deps))

    def test_fresh_validate_keep_tests_and_brief_with_fake_deps(self):
        fake_deps = types.SimpleNamespace(FRESH_ATTEMPT_CAP=3)
        self.assertEqual(
            mc_spawn_fresh.validate_keep_test_paths(["tests/a.py", "tests/b.py"], deps=fake_deps),
            ["tests/a.py", "tests/b.py"],
        )
        with self.assertRaises(ValueError):
            mc_spawn_fresh.validate_keep_test_paths(["../escape.py"], deps=fake_deps)
        brief = mc_spawn_fresh.build_counterfactual_brief(
            "c1", 2, "ws/prior", failure_note="stuck on lock", kept_tests=["tests/a.py"], deps=fake_deps
        )
        self.assertIn("2", brief)
        self.assertIn("tests/a.py", brief)

    def test_deps_install_cmd_with_fake_deps(self):
        fake_deps = types.SimpleNamespace()
        self.assertEqual(mc_spawn_deps.install_cmd("bun.lock", deps=fake_deps)[:2], ["bun", "install"])
        self.assertEqual(mc_spawn_deps.install_cmd("uv.lock", deps=fake_deps)[:2], ["uv", "sync"])

    def test_workspace_family_and_brief_gaps_with_fake_deps(self):
        fake_deps = types.SimpleNamespace()
        wl = [
            {"workspace_id": "w1", "label": "Github"},
            {"workspace_id": "w2", "label": "Github-2"},
            {"workspace_id": "w3", "label": "Other"},
        ]
        base, ids = mc_spawn_workspace.family("w1", wl, deps=fake_deps)
        self.assertEqual(base, "Github")
        self.assertEqual(ids, ["w1", "w2"])
        self.assertTrue(mc_spawn_workspace.brief_gaps("", deps=fake_deps))

    def test_workspace_seccomp_mode_and_systemd_waiter_cmd_with_fake_deps(self):
        import tempfile
        fake_deps = types.SimpleNamespace(CHANNEL_WAIT_S=120, FALLBACK_DELAYS=[30, 60], SYSTEMD_RUN="/usr/bin/systemd-run")
        with tempfile.TemporaryDirectory() as td:
            st = os.path.join(td, "status")
            pathlib.Path(st).write_text("Name:\tpython3\nSeccomp:\t2\nSeccomp_filters:\t1\n", encoding="utf-8")
            self.assertEqual(mc_spawn_workspace._seccomp_mode(st, deps=fake_deps), 2)
            self.assertEqual(mc_spawn_workspace._seccomp_mode(os.path.join(td, "missing"), deps=fake_deps), 0)
            log_file = os.path.join(td, "a%h.log")
            sd = mc_spawn_workspace._systemd_waiter_cmd(
                ["python3", "/s", "--await-channel", "w1:p2", "--label=fix $HOME"],
                log_file,
                "w1:p2",
                env={"HOME": "/h", "SECRET_TOKEN": "nope", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/x", "BAD": "a\x00b"},
                deps=fake_deps,
            )
            self.assertIsNotNone(sd)
            self.assertEqual(sd[0], "/usr/bin/systemd-run")
            self.assertIn("--expand-environment=no", sd)
            self.assertIn(f"StandardOutput=append:{log_file}", sd)
            self.assertIn("--setenv=PYTHONUTF8=1", sd)
            self.assertIn("--setenv=HOME=/h", sd)
            self.assertFalse(any("SECRET_TOKEN" in a or "DBUS_SESSION_BUS_ADDRESS" in a for a in sd))
            self.assertEqual(sd[sd.index("--") + 1:], ["python3", "/s", "--await-channel", "w1:p2", "--label=fix $HOME"])

    def test_lanes_task_tags_and_lane_of_with_fake_deps(self):
        fake_deps = types.SimpleNamespace(
            is_neon=lambda m, conf=None: "neon" in str(m),
            is_boat_claude=lambda m, conf=None: False,
            neon_conf=lambda: {"neonModel": "antigravity-cli/gemini-4-neon"},
        )
        self.assertEqual(mc_spawn_lanes.task_tags("Tags: foo, Bar baz\n", deps=fake_deps), ["foo", "bar", "baz"])
        self.assertEqual(mc_spawn_lanes.lane_of("antigravity-cli/gemini-4-neon", deps=fake_deps), "neon")
        self.assertEqual(mc_spawn_lanes.lane_of("anthropic/claude-opus-5-5", deps=fake_deps), "claude")

    def test_queue_card_rank_and_ci_target_with_fake_deps(self):
        fake_deps = types.SimpleNamespace()
        by_id = {"c1": {"priority": "p0"}, "c2": {}}
        self.assertEqual(mc_spawn_queue.card_rank("c1", by_id, deps=fake_deps), 0)
        self.assertEqual(mc_spawn_queue.card_rank("c2", by_id, deps=fake_deps), 2)
        num, repo = mc_spawn_queue.ci_target(
            {"summary": "waiting on CI: PR #42", "evidence": ["https://github.com/org/repo/pull/42"]},
            deps=fake_deps,
        )
        self.assertEqual((num, repo), (42, "org/repo"))
        web = "https://omarchy-rig.example-tailnet.ts.net:8446/me/app/-"
        for summary, evidence, want in (
            # card ciwait-gitlab-mr: rig GitLab links; the link with the number names the repo
            (f"waiting on CI: PR #342, run {web}/pipelines/7", [f"{web}/merge_requests/342"], (342, "gitlab:me/app")),
            ("Waiting on CI: MR !339 at b87e77d", [f"{web}/merge_requests/339"], (339, "gitlab:me/app")),
            ("waiting on CI", [f"{web}/merge_requests/5"], (5, "gitlab:me/app")),
            ("waiting on CI: PR #23", [f"{web}/merge_requests/23", "https://github.com/o/r/pull/9"], (23, "gitlab:me/app")),
            ("waiting on CI: PR #9", ["https://github.com/o/r/pull/9", f"{web}/merge_requests/23"], (9, "o/r")),
            (f"waiting on CI: PR #842, run {web}/pipelines/7", ["https://github.com/o/r/pull/842"], (842, "o/r")),
            ("waiting on CI: PR #342", ["https://github.com/o/r/commit/abc", f"{web}/merge_requests/342"], (342, "gitlab:me/app")),
            ("waiting on CI: PR #12, follows MR !11", [f"{web}/merge_requests/12"], (12, "gitlab:me/app")),
            ("waiting on CI: MR !12 (replaces PR #11)", [], (12, "gitlab:")),
            ("waiting on CI: MR !12", ["https://github.com/o/r/commit/abc", f"{web}/pipelines/7"], (12, "gitlab:me/app")),
            ("waiting on CI: PR #42 (was MR 7)", ["https://github.com/o/r/pull/42"], (42, "o/r")),
            ("waiting on CI: MR !342", ["https://github.com/o/r/pull/9"], (342, "gitlab:")),
            ("waiting on CI: MR !12 (replaces PR #11)", ["https://github.com/o/r/commit/abc"], (12, "gitlab:")),
            (f"waiting on CI: PR #5, run {web}/pipelines/7", ["https://github.com/o/r/actions/runs/5"], (5, "o/r")),
            (f"waiting on CI: PR #5, run {web}/pipelines/7", [], (5, "gitlab:me/app")),
            # a project that is only a CI copy (mc_boat.GITLAB_COPIES): the PR is on GitHub
            (f"waiting on CI: PR #225, run {web.replace('me/app', 'exampleorgai/example-org-os')}/pipelines/7", [],
             (225, "ExampleOrgAltAI/example-org-os")),
            ("oil MR !14 merged; waiting on CI: PR #33",
             [f"{web}/merge_requests/14", "https://github.com/o/r/pull/33"], (33, "o/r")),
            ("PR #42 waiting on CI", ["https://github.com/o/r/pull/42"], (42, "o/r")),
            ("waiting on CI: MR !12", ["https://github.com/o/r/pull/12", f"{web}/merge_requests/12"], (12, "gitlab:me/app")),
            ("waiting on CI: MR !12", [f"{web}/merge_requests/3"], (12, "gitlab:")),
            ("waiting on CI: MR !339", [], (339, "gitlab:")),
            ("waiting on CI: PR #9", [], (9, None)),
            ("waiting on CI: the pipeline", [f"{web}/pipelines/7"], (None, "gitlab:me/app")),
            ("waiting on CI: the pipeline", [], (None, None)),
        ):
            with self.subTest(summary=summary, evidence=evidence):
                self.assertEqual(mc_spawn_queue.ci_target({"summary": summary, "evidence": evidence}, deps=fake_deps), want)

    def test_pipelines_state_of_one_commit(self):
        """Card mc-ci-canceled-branch-pipeline: a stopped branch pipeline does not count next to a passed MR pipeline."""
        for pipes, want in (  # newest first
            ("mr:success push:canceled", ("green", "MR pipeline 2 passed (branch pipeline 1 canceled, not counted)")),
            ("mr:success push:skipped", ("green", "MR pipeline 2 passed (branch pipeline 1 skipped, not counted)")),
            ("push:canceled mr:success", ("green", "MR pipeline 1 passed (branch pipeline 2 canceled, not counted)")),
            ("mr:success push:canceled push:success", ("green", "MR pipeline 3, branch pipeline 1 passed")),
            ("mr:success push:failed push:success", ("green", "MR pipeline 3, branch pipeline 1 passed")),
            ("mr:success push:success", ("green", "MR pipeline 2, branch pipeline 1 passed")),
            ("mr:success", ("green", "MR pipeline 1 passed")),
            # every other result of the branch pipeline still counts, also under a newer stopped one
            ("mr:success push:failed", ("failed", "branch pipeline 1 failed")),
            ("mr:success push:canceled push:failed", ("failed", "branch pipeline 1 failed")),
            ("mr:success push:manual", ("failed", "branch pipeline 1 manual")),
            ("mr:success push:running", ("pending", "branch pipeline 1 running")),
            ("mr:success push:canceled push:running", ("pending", "branch pipeline 1 running")),
            # only a passed newest MR pipeline replaces the stopped one
            ("push:canceled", ("failed", "branch pipeline 1 canceled")),
            ("push:skipped", ("failed", "branch pipeline 1 skipped")),
            ("mr:running push:canceled", ("pending", "MR pipeline 2 running")),
            ("mr:canceled mr:success push:canceled", ("failed", "MR pipeline 3 canceled, branch pipeline 1 canceled")),
            ("mr:failed push:canceled", ("failed", "MR pipeline 2 failed, branch pipeline 1 canceled")),
            # the MR pipeline holds MR-only checks: a passed branch pipeline does not replace it
            ("mr:canceled push:success", ("failed", "MR pipeline 2 canceled")),
            ("mr:skipped push:success", ("failed", "MR pipeline 2 skipped")),
            ("mr:manual push:success", ("failed", "MR pipeline 2 manual")),
            ("", ("pending", "no checks yet")),
        ):
            names = [p.split(":") for p in pipes.split()]
            rows = [{"id": len(names) - i, "source": "merge_request_event" if src == "mr" else src, "status": st}
                    for i, (src, st) in enumerate(names)]
            with self.subTest(pipes=pipes):
                self.assertEqual(mc_spawn_queue.pipelines_state(rows, deps=types.SimpleNamespace()), want)


class TestMonolithArchitectureContracts(unittest.TestCase):
    def test_zero_top_level_python_import_cycles(self):
        """Self-contained Tarjan SCC check over scripts/mc* and kit/bin/mc* (top-level imports only)."""
        files = {}
        for root in (HERE, KIT_BIN):
            for entry in sorted(os.listdir(root)):
                full = os.path.join(root, entry)
                if os.path.islink(full) or not os.path.isfile(full):
                    continue
                if entry.startswith("test_") or entry.endswith("_test.py"):
                    continue
                if not entry.startswith("mc"):
                    continue
                if not (entry.endswith(".py") or open(full, "rb").read(80).startswith(b"#!") and b"python" in open(full, "rb").read(80)):
                    continue
                mod_name = entry[:-3] if entry.endswith(".py") else entry
                files[mod_name] = full

        graph = {m: set() for m in files}
        for m, full in files.items():
            tree = ast.parse(pathlib.Path(full).read_text(encoding="utf-8"), filename=full)
            for stmt in tree.body:
                # Walk top-level statements without descending into FunctionDef/AsyncFunctionDef
                stack = [stmt]
                while stack:
                    cur = stack.pop()
                    if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        continue
                    if isinstance(cur, ast.Import):
                        for alias in cur.names:
                            top = alias.name.split(".")[0]
                            if top in graph and top != m:
                                graph[m].add(top)
                    elif isinstance(cur, ast.ImportFrom) and cur.module:
                        top = cur.module.split(".")[0]
                        if top in graph and top != m:
                            graph[m].add(top)
                    else:
                        stack.extend(ast.iter_child_nodes(cur))

        # Tarjan's SCC algorithm
        index = [0]
        indices = {}
        lowlink = {}
        stack = []
        on_stack = set()
        cycles = []

        def strongconnect(v):
            indices[v] = lowlink[v] = index[0]
            index[0] += 1
            stack.append(v)
            on_stack.add(v)
            for w in sorted(graph[v]):
                if w not in indices:
                    strongconnect(w)
                    lowlink[v] = min(lowlink[v], lowlink[w])
                elif w in on_stack:
                    lowlink[v] = min(lowlink[v], indices[w])
            if lowlink[v] == indices[v]:
                scc = []
                while True:
                    w = stack.pop()
                    on_stack.remove(w)
                    scc.append(w)
                    if w == v:
                        break
                if len(scc) > 1:
                    cycles.append(sorted(scc))

        for v in sorted(graph):
            if v not in indices:
                strongconnect(v)
        self.assertEqual(cycles, [], f"Top-level Python import cycles detected: {cycles}")

    def test_mc_spawn_keeps_heavy_modules_lazy(self):
        """Loading scripts/mc-spawn must not eagerly import mc_boat or mc_isolate (startup latency guard)."""
        code = (
            "import importlib.machinery, importlib.util, json, sys\n"
            f"loader = importlib.machinery.SourceFileLoader('mc_spawn_lazy_chk', {os.path.join(HERE, 'mc-spawn')!r})\n"
            "spec = importlib.util.spec_from_loader(loader.name, loader)\n"
            "m = importlib.util.module_from_spec(spec)\n"
            "loader.exec_module(m)\n"
            "print(json.dumps({k: (k in sys.modules) for k in ('mc_boat', 'mc_isolate', 'mc_outcomes', 'mc_agquota')}))\n"
        )
        r = subprocess.run([sys.executable, "-B", "-c", code], capture_output=True, text=True, check=True, timeout=30)
        loaded = json.loads(r.stdout.strip())
        self.assertFalse(loaded["mc_boat"], "mc_boat must stay lazy in mc-spawn")
        self.assertFalse(loaded["mc_isolate"], "mc_isolate must stay lazy in mc-spawn")
        self.assertFalse(loaded["mc_outcomes"], "mc_outcomes must stay lazy in mc-spawn")
        self.assertFalse(loaded["mc_agquota"], "mc_agquota must stay lazy in mc-spawn")

    def test_selftest_files_non_executable_and_entry_scripts_slim(self):
        selftests = [
            os.path.join(HERE, "test_mc_autogrind_selftest.py"),
            os.path.join(HERE, "test_mc_audit_selftest.py"),
            os.path.join(HERE, "test_mc_unblock_selftest.py"),
            os.path.join(KIT_BIN, "test_mc_stallheal_selftest.py"),
            os.path.join(KIT_BIN, "test_mc_autoclear_selftest.py"),
            os.path.join(KIT_BIN, "test_mc_tabwatch_selftest.py"),
        ]
        for path in selftests:
            self.assertTrue(os.path.isfile(path), f"Missing {path}")
            mode = stat.S_IMODE(os.stat(path).st_mode)
            self.assertEqual(mode & 0o111, 0, f"{path} should be non-executable (0644), got {oct(mode)}")
            spec = importlib.util.spec_from_file_location("_chk_st", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            self.assertTrue(callable(getattr(mod, "run_selftest", None)), f"{path} missing run_selftest")
            self.assertTrue(callable(getattr(mod, "_load_target", None)), f"{path} missing _load_target")

        ag_lines = len(pathlib.Path(os.path.join(HERE, "mc-autogrind")).read_text(encoding="utf-8").splitlines())
        sp_lines = len(pathlib.Path(os.path.join(HERE, "mc-spawn")).read_text(encoding="utf-8").splitlines())
        self.assertLess(ag_lines, 1600, f"mc-autogrind should stay < 1600L (got {ag_lines}L)")
        self.assertLess(sp_lines, 1550, f"mc-spawn should stay < 1550L (got {sp_lines}L)")


if __name__ == "__main__":
    unittest.main()
