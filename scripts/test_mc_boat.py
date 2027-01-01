#!/usr/bin/env python3
"""Unit tests for Boat.dev routing (mc_boat.py, mc-boat-worker, mc-spawn, mc-autogrind)."""

from __future__ import annotations

import importlib.machinery
import importlib.util
import argparse
import contextlib
import io
import json
import os
import re
os.environ.setdefault("MC_BOAT_AUTO_OFF", "1")  # unit tests cover the old auto-flag writer; live runs keep it off
import stat
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
# Never touch the live mc-spawn state (boat.off, fast-fail counter) or post to the real bot from tests.
_STATE_TD = tempfile.mkdtemp(prefix="test-mc-boat-state-")
os.environ["MC_SPAWN_STATE"] = _STATE_TD
os.environ["MC_SPAWN_POST_URL"] = "http://127.0.0.1:1/noop"
os.environ["MC_GITLAB_GATED_API"] = "off"
os.environ["MC_GITLAB_GATED_FILE"] = "off"
os.environ["MC_BOAT_CLAUDE_PROFILE"] = "mc-boat-test-none"  # never the live profile: its sign-in can be gone
os.environ["MC_MAC_OVERFLOW"] = "0"  # isolated by default; TestRigOverflowToMac enables explicitly
os.environ["MC_BOAT_BILLING_CHECK"] = "0"  # isolated by default; billing tests inject mock fetchers
os.environ["MC_PRWATCH_PRSTATE"] = os.path.join(_STATE_TD, "prstate.json")
os.environ.pop("MC_GITLAB_GATED_REPOS", None)
os.environ.pop("MC_ORPHAN_GITLAB_PROJECTS", None)
os.environ.pop("MC_BOAT_OMP_BIN", None)
os.environ.pop("MC_BOAT_CLAUDE_OMP", None)
# In an isolated (bwrap) job pane the git wrapper sends every push to the push broker, which refuses the temp
# fixture repos (exit 126). Fixture pushes go to local bare repos, so run the suite without the broker
# (card test-fm-boat-sandbox-push-shim).
for _k in [k for k in os.environ if k.startswith("MC_PUSH_BROKER_")]:
    os.environ.pop(_k, None)
import mc_boat  # noqa: E402
import mc_gates  # noqa: E402


def _write_fake_omp(td: str, version: str = "19.8.6", name: str = "fake-omp") -> str:
    p = os.path.join(td, name)
    with open(p, "w", encoding="utf-8") as f:
        f.write(f"#!/usr/bin/env python3\nimport sys\nif '--version' in sys.argv: print('omp/{version}')\n")
    os.chmod(p, 0o755)
    return p


def _load_script(name: str):
    path = os.path.join(HERE, name)
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestMcBoatRouting(unittest.TestCase):
    def test_resolve_auto_known_repos(self):
        self.assertEqual(
            mc_boat.resolve_boat_env("auto", "/home/u/Github/trading/vertex-research-public", repo_remote="", off_flag=""),
            "omp-public",
        )
        self.assertEqual(
            mc_boat.resolve_boat_env("auto", "/home/u/Github/example-org/os", repo_remote="", off_flag=""),
            "omp-exampleorg",
        )
        self.assertEqual(
            mc_boat.resolve_boat_env(
                "auto", "/home/u/Github/example-org/os-wt-signed-contract-pdf-link", repo_remote="", off_flag=""
            ),
            "omp-exampleorg",
        )
        self.assertEqual(
            mc_boat.resolve_boat_env("auto", "/tmp/any", repo_remote="owner/vertex-research-public", off_flag=""),
            "omp-public",
        )

    def test_resolve_auto_unmapped_falls_back_local(self):
        self.assertIsNone(
            mc_boat.resolve_boat_env("auto", "/home/u/Github/tools/omp-discord-bot", repo_remote="", off_flag="")
        )

    def test_gitlab_rig_remote_parsing(self):
        p = mc_boat.gitlab_rig_path_from_remote
        self.assertEqual(p("gitlab-rig:owner/omp-discord-bot.git"), "owner/omp-discord-bot")
        self.assertEqual(p("ssh://git@127.0.0.1:2222/grp/sub/repo.git"), "grp/sub/repo")
        self.assertEqual(p("http://127.0.0.1:8080/owner/x"), "owner/x")
        self.assertIsNone(p("https://github.com/owner/x.git"))
        self.assertIsNone(p("https://gitlab.com/owner/x.git"))
        self.assertIsNone(p("gitlab-rig:a/../b.git"))
        self.assertIsNone(p(None))

    def test_gitlab_origin_routes_to_boat_only_with_tunnel_flag(self):
        remote = "gitlab-rig:owner/tunnel-e2e-probe.git"
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            env, why = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote=remote, off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag)
            self.assertIsNone(env)
            self.assertIn("rig GitLab tunnel off (boat-gitlab.on missing)", why)
            open(flag, "w").close()
            # Flag on but project not allowlisted: still local.
            env, _ = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote=remote, off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag)
            self.assertIsNone(env)
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("# e2e only\n*e2e*\n")
            env, why = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote=remote, off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag)
            self.assertEqual(env, "base")
            self.assertIn("via rig GitLab tunnel", why)
            # `!pattern` exclusions override `*` in both gitlab_tunnel_enabled and explain_boat_route.
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n!owner/ci-config\n!root/mc-boat-e2e-ci\n")
            self.assertTrue(mc_boat.gitlab_tunnel_enabled(flag, project="owner/omp-discord-bot"))
            self.assertFalse(mc_boat.gitlab_tunnel_enabled(flag, project="owner/ci-config"))
            self.assertFalse(mc_boat.gitlab_tunnel_enabled(flag, project="root/mc-boat-e2e-ci"))
            env, why = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote="gitlab-rig:owner/ci-config.git",
                off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag)
            self.assertIsNone(env)
            self.assertIn("not in boat-gitlab.allow", why)
    def test_exampleorg_gitlab_repo_gets_own_env_never_base(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n")
            for remote, cwd in (("gitlab-rig:owner/example-org-title.git", "/tmp/a/example-org-title"),
                                ("gitlab-rig:owner/oil.git", "/home/u/Github/example-org/oil")):
                env, why = mc_boat.explain_boat_route(
                    "auto", cwd, repo_remote=remote, off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag)
                self.assertEqual(env, mc_boat.EXAMPLEORG_GITLAB_ENV)
                self.assertNotEqual(env, "base")
                self.assertIn("via rig GitLab tunnel", why)
            env, _ = mc_boat.explain_boat_route(
                "auto", "/tmp/a/other", repo_remote="gitlab-rig:owner/other.git", off_flag="",
                cloud_dir=td, generic_env="base", gitlab_flag=flag)
            self.assertEqual(env, "base")
            # Name-map collision (example-org/os -> omp-exampleorg) and explicit --boat base must not win.
            env, _ = mc_boat.explain_boat_route(
                "auto", "/home/u/Github/example-org/os", repo_remote="gitlab-rig:example-org/os.git", off_flag="",
                cloud_dir=td, generic_env="base", gitlab_flag=flag)
            self.assertEqual(env, mc_boat.EXAMPLEORG_GITLAB_ENV)
            env, why = mc_boat.explain_boat_route(
                "base", "/home/u/Github/example-org/oil", repo_remote="gitlab-rig:owner/oil.git", off_flag="",
                cloud_dir=td, generic_env="base", gitlab_flag=flag)
            self.assertIsNone(env)
            self.assertIn("cannot use Boat env base", why)
            os.remove(flag)
            env, _ = mc_boat.explain_boat_route(
                "auto", "/tmp/a/example-org-title", repo_remote="gitlab-rig:owner/example-org-title.git",
                off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag)
            self.assertIsNone(env)
            # Rig-bound tasks still stay local with the flag on.
            env, _ = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote=remote, off_flag="", cloud_dir=td, generic_env="base",
                gitlab_flag=flag, task_text="# T\nHost: rig (Herdr panes)\n")
            self.assertIsNone(env)

    def test_auto_unmapped_github_repo_goes_to_generic_env(self):
        with tempfile.TemporaryDirectory() as td:
            open(os.path.join(td, "gh-hosts-base.yml"), "w").close()
            env, why = mc_boat.explain_boat_route(
                "auto", "/home/u/Github/tools/omp-discord-bot",
                repo_remote="https://github.com/owner/omp-discord-bot.git", off_flag="", cloud_dir=td,
                generic_env="base")
            self.assertEqual(env, "base")
            self.assertIn("default Boat env base", why)
            # Mapped repo keeps its own env.
            env, _ = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote="git@github.com:owner/vertex-research-public.git",
                off_flag="", cloud_dir=td, generic_env="base")
            self.assertEqual(env, "omp-public")
            # Unmapped private-org repo never goes to the generic env.
            env, why = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote="git@github.com:ExampleOrgAI/other.git", off_flag="", cloud_dir=td,
                generic_env="base")
            self.assertIsNone(env)
            self.assertIn("private org", why)
            # Rig-bound task stays local with a reason.
            env, why = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote="https://github.com/owner/omp-discord-bot",
                off_flag="", cloud_dir=td, generic_env="base", task_text="# T\nHost: rig (GPU)\n")
            self.assertIsNone(env)
            self.assertEqual(why, "task Host: rig (rig need: GPU)")
            env, why = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote="https://github.com/owner/omp-discord-bot",
                off_flag="", cloud_dir=td, generic_env="base", task_text="Run systemctl --user restart x")
            self.assertIsNone(env)
            self.assertIn("systemd", why)
            # Card boat=off with a named rig need stays local (card boat-override-guard).
            env, why = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote="https://github.com/owner/omp-discord-bot",
                off_flag="", cloud_dir=td, generic_env="base", card={"boat": "off", "rigNeed": "Herdr panes"})
            self.assertEqual((env, why), (None, "card boat=off (rig need: Herdr)"))
            # Kill switch stays local.
            flag = os.path.join(td, "boat.off")
            open(flag, "w").close()
            env, why = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote="https://github.com/owner/omp-discord-bot",
                off_flag=flag, cloud_dir=td, generic_env="base")
            self.assertIsNone(env)
            self.assertIn("kill switch", why)
        # Generic env needs no rig GitHub hosts file (Boat passes its own GitHub login).
        with tempfile.TemporaryDirectory() as td:
            env, _ = mc_boat.explain_boat_route(
                "auto", "/tmp/x", repo_remote="https://github.com/owner/omp-discord-bot",
                off_flag="", cloud_dir=td, generic_env="base")
            self.assertEqual(env, "base")

    def test_template_boilerplate_is_not_rig_bound(self):
        text = ("Flow: full\n(Required; keep one value. Process: ~/Documents/reports/web/chief/flow.md.)\n"
                "- Need a token: `bun ~/Github/tools/omp-discord-bot/scripts/secret-drop.ts --dest ~/.config/app/key`\n"
                "Contract: `~/Documents/reports/web/chief/receipts/<card-id>.json`\n")
        self.assertIsNone(mc_boat.rig_bound_reason(text))
        tpl = os.path.expanduser("~/Documents/reports/web/chief/task-template.md")
        if os.path.isfile(tpl):
            self.assertIsNone(mc_boat.rig_bound_reason(open(tpl, encoding="utf-8").read()))

    def test_auto_no_remote_stays_local(self):
        env, why = mc_boat.explain_boat_route("auto", "/tmp/x", repo_remote="", off_flag="")
        self.assertEqual((env, why), (None, "no GitHub origin remote"))
        env, why = mc_boat.explain_boat_route(
            "auto", "/tmp/x", repo_remote="gitlab-rig:owner/omp-discord-bot.git", off_flag="")
        self.assertEqual((env, why), (None, "GitLab repo owner/omp-discord-bot: rig GitLab tunnel off (boat-gitlab.on missing)"))

    def test_resolve_off_and_kill_switch(self):
        self.assertIsNone(
            mc_boat.resolve_boat_env("off", "/home/u/Github/example-org/os", repo_remote="", off_flag="")
        )
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat.off")
            open(flag, "w").close()
            self.assertIsNone(
                mc_boat.resolve_boat_env("auto", "/home/u/Github/example-org/os", repo_remote="", off_flag=flag)
            )
            self.assertIsNone(
                mc_boat.resolve_boat_env("omp-public", "/home/u/Github/example-org/os", repo_remote="", off_flag=flag)
            )

    def test_resolve_explicit_env_and_validation(self):
        self.assertEqual(
            mc_boat.resolve_boat_env("base", "/home/u/Github/tools/omp-discord-bot", repo_remote="", off_flag=""),
            "base",
        )
        with self.assertRaises(ValueError):
            mc_boat.resolve_boat_env("bad env;rm", "/tmp", repo_remote="", off_flag="")

    def test_custom_env_map_override(self):
        with tempfile.TemporaryDirectory() as td:
            cfg = os.path.join(td, "boat-envs.json")
            with open(cfg, "w") as f:
                json.dump({"omp-discord-bot": "omp-tools"}, f)
            m = mc_boat.load_env_map(cfg)
            self.assertEqual(
                mc_boat.resolve_boat_env("auto", "/home/u/Github/tools/omp-discord-bot", repo_remote="", env_map=m, off_flag=""),
                "omp-tools",
            )

    def test_build_commands_include_snapshot_type_ttl_and_task(self):
        cmd = mc_boat.build_boat_new_cmd(
            "omp-public", "card-1-test", snapshot="omp-base-v1", machine_type="large", ttl=14400, task_file="/tmp/t.md"
        )
        self.assertIn("--from", cmd)
        self.assertIn("omp-base-v1", cmd)
        self.assertIn("--type", cmd)
        self.assertIn("large", cmd)
        self.assertIn("--ttl", cmd)
        self.assertIn("14400", cmd)
        self.assertIn("--file", cmd)
        self.assertIn("/tmp/mc-task.md=/tmp/t.md", cmd)

        wcmd = mc_boat.build_worker_cmd("omp-exampleorg", label="Fix PDF", task_file="/tmp/t.md", card="c1", stack="exampleorg")
        self.assertTrue(wcmd[0].endswith("mc-boat-worker"))
        self.assertIn("--env", wcmd)
        self.assertIn("omp-exampleorg", wcmd)
        self.assertIn("--card", wcmd)
        self.assertIn("c1", wcmd)

    def test_worker_lifecycle_with_mock_boat(self):
        with tempfile.TemporaryDirectory() as td:
            calls_log = os.path.join(td, "boat-calls.jsonl")
            ledger = os.path.join(td, "ledger.jsonl")
            task = os.path.join(td, "task.md")
            auth_tar = os.path.join(td, "auth.tar.gz")
            gh_hosts = os.path.join(td, "gh-hosts.yml")
            open(task, "w", encoding="utf-8").write("# Task\n")
            open(auth_tar, "wb").write(b"fake-tar-bytes")
            open(gh_hosts, "w", encoding="utf-8").write("github.com:\n  oauth_token: fake\n")
            fake_boat = os.path.join(td, "fake-boat")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write(
                    f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open({calls_log!r}, "a", encoding="utf-8") as lf:
    lf.write(json.dumps(args) + "\\n")
if args and args[0] == "new":
    print(json.dumps({{"id": "bx_test123", "state": "running"}}))
elif args and args[0] == "ssh" and "BOAT_OMP_VERSION=" in args[-1]:
    print("BOAT_OMP_VERSION=omp/19.8.6")
sys.exit(0)
"""
                )
            os.chmod(fake_boat, 0o755)
            fake_omp = _write_fake_omp(td)
            r = subprocess.run(
                [
                    sys.executable,
                    mc_boat.WORKER_BIN,
                    "--env", "omp-public",
                    "--name", "smoke-test",
                    "--task", task,
                    "--auth-tar", auth_tar,
                    "--gh-hosts", gh_hosts,
                    "--boat-bin", fake_boat,
                    "--ledger", ledger,
                ],
                capture_output=True,
                text=True,
                env=dict(os.environ, MC_BOAT_OMP_BIN=fake_omp),
                timeout=30,
            )
            self.assertEqual(r.returncode, 0, msg=r.stderr + r.stdout)
            with open(calls_log, encoding="utf-8") as cf:
                calls = [json.loads(line) for line in cf]
            self.assertEqual(calls[0][0], "new")
            self.assertTrue(any(c[0] == "ssh" and "-t" in c and "bx_test123" in c for c in calls))
            self.assertEqual(calls[-1][:2], ["stop", "bx_test123"])
            with open(ledger, encoding="utf-8") as lf:
                events = [json.loads(line)["event"] for line in lf]
            self.assertEqual(events, ["started", "stopped"])

    def test_task_file_is_written_again_over_ssh(self):
        """`boat new --file` can fail while Boat restores the disk (card mc-boat-image-old-git-bun)."""
        worker = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            task, boat, vm_tmp = os.path.join(td, "t.md"), os.path.join(td, "boat"), os.path.join(td, "vm")
            os.mkdir(vm_tmp)
            with open(task, "w", encoding="utf-8") as f:
                f.write("# Tâsk\n`x` $HOME\n")
            # Runs the remote script here, with /tmp of the VM in a folder. The first `fail` calls stop with an error.
            with open(boat, "w", encoding="utf-8") as f:
                f.write(f"""#!/bin/bash
echo x >>{td}/calls
[ "$(wc -l <{td}/calls)" -le "$(cat {td}/fail)" ] && {{ echo box_restoring >&2; exit 1; }}
exec bash -c "${{6//\\/tmp\\//{vm_tmp}/}}"
""")
            os.chmod(boat, 0o755)
            slept = []
            with unittest.mock.patch.object(worker.time, "sleep", slept.append):
                for fail, ok in ((0, True), (2, True), (3, False)):
                    with self.subTest(fail=fail):
                        for name in ("calls", "vm/mc-task.md"):
                            if os.path.exists(os.path.join(td, name)):
                                os.remove(os.path.join(td, name))
                        with open(os.path.join(td, "fail"), "w", encoding="utf-8") as f:
                            f.write(str(fail))
                        if not ok:
                            with self.assertRaisesRegex(RuntimeError, "box_restoring"):
                                worker._ensure_sandbox_task_file(boat, "bx_1", task)
                            continue
                        worker._ensure_sandbox_task_file(boat, "bx_1", task)
                        with open(task, "rb") as a, open(os.path.join(vm_tmp, "mc-task.md"), "rb") as b:
                            self.assertEqual(a.read(), b.read())

    def test_autogrind_launch_passes_boat_flag(self):
        ag = _load_script("mc-autogrind")
        ok, out = ag.launch(
            {"id": "card-1", "t": "Test card"},
            "vertex",
            "/home/u/Github/trading/vertex-research-public",
            "/tmp/brief.md",
            True,
            ws="wB",
            boat="auto",
        )
        self.assertTrue(ok)
        self.assertIn("--boat auto", out)




    def test_repo_specs_and_gh_hosts(self):
        self.assertEqual(
            mc_boat.repo_spec_for_env("omp-public"),
            ("owner/vertex-research-public", "vertex/rebuild-darkfactory-20260921"),
        )
        self.assertEqual(
            mc_boat.repo_spec_for_env("omp-exampleorg"),
            ("ExampleOrgAltAI/example-org-os", "main"),
        )
        self.assertIsNone(mc_boat.repo_spec_for_env("unknown-env"))
        self.assertTrue(mc_boat.gh_hosts_path("omp-public", "/tmp/bc").endswith("/tmp/bc/gh-hosts-omp-public.yml"))
        self.assertEqual(
            mc_boat.github_slug_from_remote("https://github.com/owner/vertex-research-public.git"),
            "owner/vertex-research-public",
        )
        self.assertEqual(
            mc_boat.github_slug_from_remote("git@github.com:ExampleOrgAI/example-org-os.git"),
            "ExampleOrgAI/example-org-os",
        )
        self.assertIsNone(mc_boat.github_slug_from_remote("gitlab-rig:owner/omp-discord-bot.git"))

    def test_parse_boat_receipt(self):
        self.assertEqual(
            mc_boat.parse_boat_receipt('{"status":"done","summary":"PR opened","verified":"tests","pr":"https://github.com/a/b/pull/1"}'),
            {"status": "done", "summary": "PR opened", "verified": "tests", "pr": "https://github.com/a/b/pull/1"},
        )
        self.assertIsNone(mc_boat.parse_boat_receipt(""))
        self.assertIsNone(mc_boat.parse_boat_receipt('{"status":"invalid","summary":"x"}'))
        self.assertIsNone(mc_boat.parse_boat_receipt('{"status":"done","summary":""}'))



    def test_worker_syncs_receipt_and_pr_to_mc(self):
        with tempfile.TemporaryDirectory() as td:
            mc_log = os.path.join(td, "mc-calls.jsonl")
            ledger = os.path.join(td, "ledger.jsonl")
            task = os.path.join(td, "task.md")
            auth_tar = os.path.join(td, "auth.tar.gz")
            gh_hosts = os.path.join(td, "gh-hosts.yml")
            open(task, "w", encoding="utf-8").write("# Task\n")
            open(auth_tar, "wb").write(b"fake-tar-bytes")
            open(gh_hosts, "w", encoding="utf-8").write("github.com:\n  oauth_token: fake\n")
            fake_boat = os.path.join(td, "fake-boat")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write(
                    """#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args and args[0] == "new":
    print(json.dumps({"id": "bx_rcpt1", "state": "running"}))
elif args and args[0] == "ssh" and "BOAT_OMP_VERSION=" in args[-1]:
    print("BOAT_OMP_VERSION=omp/19.8.6")
elif "mc-boat-receipt.json" in " ".join(args):
    print(json.dumps({"status": "done", "summary": "Shipped fix", "verified": "tests", "pr": "https://github.com/a/b/pull/9"}))
sys.exit(0)
"""
                )
            os.chmod(fake_boat, 0o755)
            fake_mc = os.path.join(td, "fake-mc")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write(
                    f"""#!/usr/bin/env python3
import json, sys
with open({mc_log!r}, "a", encoding="utf-8") as lf:
    lf.write(json.dumps(sys.argv[1:]) + "\\n")
"""
                )
            os.chmod(fake_mc, 0o755)
            fake_omp = _write_fake_omp(td)
            env = dict(os.environ, MC_SPAWN_MC=fake_mc, MC_SPAWN_POST_URL="http://127.0.0.1:1/noop", MC_BOAT_HEARTBEAT_S="0", MC_BOAT_OMP_BIN=fake_omp)
            r = subprocess.run(
                [
                    sys.executable,
                    mc_boat.WORKER_BIN,
                    "--env", "omp-public",
                    "--name", "rcpt-test",
                    "--task", task,
                    "--card", "card-rcpt-1",
                    "--stack", "vertex",
                    "--auth-tar", auth_tar,
                    "--gh-hosts", gh_hosts,
                    "--boat-bin", fake_boat,
                    "--ledger", ledger,
                ],
                capture_output=True,
                text=True,
                env=env,
                timeout=30,
            )
            self.assertEqual(r.returncode, 0, msg=r.stderr + r.stdout)
            with open(mc_log, encoding="utf-8") as lf:
                mc_calls = [json.loads(line) for line in lf]
            self.assertTrue(any(c[:2] == ["beat", "card-rcpt-1"] for c in mc_calls))
            self.assertTrue(any(c == ["field", "card-rcpt-1", "l", "https://github.com/a/b/pull/9"] for c in mc_calls))
            self.assertTrue(any(c[:3] == ["receipt", "card-rcpt-1", "done"] for c in mc_calls))

    def test_classify_and_reset_from_real_banner(self):
        out = ("Working...\r\n\x1b[33m\u26a0 Individual quota reached. Please upgrade your subscription to increase "
               "your limits. Resets in 30m13s.\x1b[0m\r\n\r\nConnection to 1.2.3.4 closed.\r\n")
        kind, cause = mc_boat.classify_no_receipt(30, out)
        self.assertEqual(kind, "quota")
        self.assertIn("Individual quota reached", cause)
        self.assertEqual(mc_boat.quota_reset_ms(out, 0), (32 * 60 + 13) * 1000)
        self.assertEqual(mc_boat.quota_reset_ms("resets in ~52 min", 0), 54 * 60_000)
        self.assertEqual(mc_boat.quota_reset_ms("nothing", 0, 60), 60 * 60_000)
        for words in ("resets in 3 steps", "presets in 5 min", "resets in 5 mo"):  # job output, not a reset time
            self.assertEqual(mc_boat.quota_reset_ms(words, 0, 60), 60 * 60_000, words)
        self.assertEqual(mc_boat.quota_reset_ms("Resets in 1h30m", 0), 92 * 60_000)
        self.assertEqual(mc_boat.quota_reset_ms("resets in 45 seconds", 0), 2 * 60_000 + 45_000)
        self.assertEqual(mc_boat.classify_no_receipt(40, "bye")[0], "fast")
        self.assertEqual(mc_boat.classify_no_receipt(900, "bye")[0], "slow")

    def test_redact_and_tail(self):
        t = mc_boat.tail_lines("a\ntoken: ghp_" + "x" * 30 + "\nBearer abc.def\nhttps://u:p@h/x\n" + "\n".join(map(str, range(30))), 20)
        self.assertNotIn("ghp_", t)
        self.assertNotIn("abc.def", t)
        self.assertNotIn("u:p@", t)
        self.assertEqual(len(t.splitlines()), 20)

    def test_fast_fail_counter_and_boat_off(self):
        with tempfile.TemporaryDirectory() as td:
            st, off = os.path.join(td, "ff.json"), os.path.join(td, "boat.off")
            self.assertEqual([mc_boat.record_fast_fail(True, st) for _ in range(3)], [1, 2, 3])
            self.assertEqual(mc_boat.record_fast_fail(False, st), 0)
            mc_boat.record_fast_fail(True, st, now_ms=1)
            self.assertEqual(mc_boat.record_fast_fail(True, st, now_ms=1 + mc_boat.FAST_FAIL_STALE_MS + 1), 1)  # stale gap
            self.assertEqual(mc_boat.record_fast_fail(True, st, reset=True), 0)
            self.assertEqual(mc_boat.classify_no_receipt(900, "Individual quota reached")[0], "slow")  # slow run: never quota
            self.assertEqual(mc_boat.classify_no_receipt(30, "grep: 'Individual quota reached'")[0], "fast")  # not a banner line
            self.assertEqual(mc_boat.redact("branch mc-boat-task-implement-feature-x basic configuration input_tokens: 1234"),
                             "branch mc-boat-task-implement-feature-x basic configuration input_tokens: 1234")
            self.assertNotIn("hunter2", mc_boat.redact("--password hunter2 --token abcdef"))
            self.assertNotIn("abcdef", mc_boat.redact("--password hunter2 --token abcdef"))
            self.assertEqual(mc_boat.classify_no_receipt(10, "spin\r\x1b[KIndividual quota reached. Resets in 5m")[0], "quota")
            for leak in ("SECRET_KEY=s3cr3tvalue", "API_TOKEN_V2=abc123", "auth=abcd", "password1=hunter2"):
                self.assertNotIn(leak.split("=")[1], mc_boat.redact(leak))
            for prose in ("the token expired, please re-login", "Authorization required for this request"):
                self.assertEqual(mc_boat.redact(prose), prose)
            self.assertEqual(mc_boat.classify_no_receipt(10, "Refreshing auth token\n\u26a0 Individual quota reached. Resets in 30m13s.")[0], "quota")
            self.assertEqual(mc_boat.redact('GITHUB_TOKEN=abc "password": "x" Authorization: Basic dXNlcjpw'),
                             'GITHUB_TOKEN=[REDACTED] "password": [REDACTED] Authorization: [REDACTED]')
            self.assertTrue(mc_boat.write_auto_boat_off("auto-boat-fastfail", 123, "why\nnot", off))
            self.assertEqual(open(off).read(), "auto-boat-fastfail 123 why not\n")
            self.assertFalse(mc_boat.write_auto_boat_off("auto-neon-quota", 9, "x", off))  # an earlier end never shortens it

    def test_auto_boat_off_extend_rules(self):
        """Card boat-autoflag-extend: a later auto pause extends an earlier auto flag; the caller alerts once."""
        m = 60_000
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")

            def w(token, until, why, path=off, now=0):  # now=0: every flag below is still running
                return mc_boat.write_auto_boat_off(token, until, why, path, now_ms=now)

            def flag():
                return open(off).read()

            self.assertTrue(w("auto-boat-fastfail", 60 * m, "ff"))  # new flag: alert
            self.assertFalse(w("auto-neon-quota", 30 * m, "q"))  # kind changes but ends earlier: kept
            self.assertFalse(w("auto-neon-quota", 60 * m, "q"))  # same until time: kept
            self.assertEqual(flag(), f"auto-boat-fastfail {60 * m} ff\n")
            self.assertTrue(w("auto-neon-quota", 61 * m, "q"))  # quota replaces a shorter fast-fail pause: alert
            self.assertEqual(flag(), f"auto-neon-quota {61 * m} q\n")
            # concurrent quota workers with a slightly later reset: the flag takes the latest until time, no alert
            for extra in (1, 30_000, 4 * m + 59_999):
                self.assertFalse(w("auto-neon-quota", 61 * m + extra, "q2"))
                self.assertEqual(flag(), f"auto-neon-quota {61 * m + extra} q2\n")
            q3 = 61 * m + 4 * m + 59_999 + mc_boat.AUTO_EXTEND_MIN_MS
            self.assertTrue(w("auto-neon-quota", q3, "q3"))  # same kind, exactly 5 min later: alert
            self.assertFalse(w("auto-boat-fastfail", 200 * m, "ff2", now=q3 - 1))  # a running quota flag beats fast-fail
            self.assertEqual(flag(), f"auto-neon-quota {q3} q3\n")
            self.assertTrue(w("auto-boat-fastfail", 200 * m, "ff2", now=q3))  # the quota flag ends now: replaced
            self.assertTrue(w("auto-boat-fastfail", 200 * m + 1, "ff3", now=201 * m))  # ended flag, same kind: alert
            self.assertTrue(w("auto-neon-quota", 200 * m + 2, "q4"))  # quota replaces a fast-fail pause, 1 ms later
            self.assertEqual(flag(), f"auto-neon-quota {200 * m + 2} q4\n")
            self.assertTrue(mc_boat.write_auto_boat_off("auto-neon-quota", 10 ** 14, "wall", off))  # now = wall clock
            for manual in ("mc-sweep 1 manual\n", "", "auto-neon-quota soon\n", "auto-neon-quota \u00b2\n"):
                open(off, "w", encoding="utf-8").write(manual)
                self.assertFalse(w("auto-neon-quota", 10 ** 13, "q"))  # manual or unreadable flag: never replaced
                self.assertIsNone(mc_boat.clear_auto_boat_off(10 ** 13, off))  # ... and never cleared
                self.assertEqual(open(off, encoding="utf-8").read(), manual)
            open(off, "wb").write(b"\xff\xfe auto-neon-quota 1\n")  # non-UTF-8 bytes: no crash, kept as manual
            self.assertFalse(w("auto-neon-quota", 10 ** 13, "q"))
            self.assertIsNone(mc_boat.clear_auto_boat_off(10 ** 13, off))
            os.remove(off)
            real_link = os.link

            def link_after_manual(src, dst):  # a manual flag appears between the read and the create
                open(dst, "w").write("mc-sweep 1 manual\n")
                return real_link(src, dst)

            mc_boat.os.link = link_after_manual
            try:
                self.assertFalse(w("auto-neon-quota", 10 ** 13, "q"))
            finally:
                mc_boat.os.link = real_link
            self.assertEqual(open(off).read(), "mc-sweep 1 manual\n")
            os.remove(off)
            self.assertEqual(sorted(os.listdir(td)), ["boat.off.lock"])  # no tmp file left behind
            self.assertTrue(w("auto-neon-quota", 5, "q"))
            self.assertIsNone(mc_boat.clear_auto_boat_off(4, off))
            self.assertEqual(mc_boat.clear_auto_boat_off(5, off), "auto-neon-quota")
            self.assertFalse(os.path.exists(off))
            self.assertIsNone(mc_boat.clear_auto_boat_off(10, off))  # no flag

    def test_autogrind_clears_fastfail_flag_after_until(self):
        ag = _load_script("mc-autogrind")
        logs = []
        ag.log = logs.append
        with tempfile.TemporaryDirectory() as td:
            ag.BOAT_OFF = os.path.join(td, "boat.off")
            open(ag.BOAT_OFF, "w").write("auto-boat-fastfail 100 x\n")
            self.assertFalse(ag.clear_auto_boat_off(50))
            self.assertTrue(ag.clear_auto_boat_off(100))
            self.assertEqual(logs[-1], "boat.off cleared (auto-boat-fastfail): fast-fail pause time passed")
            open(ag.BOAT_OFF, "w").write("auto-neon-quota 100 x\n")
            self.assertTrue(ag.clear_auto_boat_off(100))
            self.assertEqual(logs[-1], "boat.off cleared (auto-neon-quota): Antigravity quota reset time passed")
            open(ag.BOAT_OFF, "w").write("mc-sweep 1 manual\n")
            self.assertFalse(ag.clear_auto_boat_off(10 ** 13))

    def test_autogrind_quota_pause_extends_fastfail_flag(self):
        """pause_neon never writes boat.off (owner 2026-11-25: Boat is never blocked); flags already there stay."""
        ag = _load_script("mc-autogrind")
        ag.log = lambda *_: None
        alerts = []
        ag.SP.wall_alert = lambda text, *a, **k: alerts.append(text)
        m = 60_000
        with tempfile.TemporaryDirectory() as td:
            ag.BOAT_OFF = os.path.join(td, "boat.off")
            ag.NEON_PAUSE = os.path.join(td, "neon-pause.json")
            open(ag.BOAT_OFF, "w").write(f"auto-boat-fastfail {60 * m} ff\n")
            ag.pause_neon({}, "quota", 90 * m, 0)
            self.assertEqual(open(ag.BOAT_OFF).read(), f"auto-boat-fastfail {60 * m} ff\n")
            self.assertEqual(len(alerts), 1)
            open(ag.BOAT_OFF, "w").write("mc-sweep 1 manual\n")
            ag.pause_neon({}, "quota", 200 * m, 0)
            self.assertEqual(open(ag.BOAT_OFF).read(), "mc-sweep 1 manual\n")

    def test_worker_concurrent_quota_exits_alert_once(self):
        """mc-boat-worker _guard_fast_fail: workers that end together on the same quota alert once, and fast failures
        that end under the pause never start a fast-fail pause after it."""
        bw = _load_script("mc-boat-worker")
        alerts = []
        bw._alert = alerts.append
        out = "boot\n\u26a0 Individual quota reached. Resets in 30m13s.\n"
        with tempfile.TemporaryDirectory() as td:
            off, ff = os.path.join(td, "boat.off"), os.path.join(td, "ff.json")
            old = (mc_boat.BOAT_OFF_FLAG, mc_boat.FAST_FAIL_STATE)
            mc_boat.BOAT_OFF_FLAG, mc_boat.FAST_FAIL_STATE = off, ff
            try:
                for i in range(4):
                    bw._guard_fast_fail(20, out, f"sb{i}", "test")
                self.assertEqual(len(alerts), 1, alerts)
                self.assertNotIn("fast failure", alerts[0])  # a quota pause names no fast-failure streak
                self.assertTrue(open(off).read().startswith("auto-neon-quota "))
                for i in range(3):  # fast exits without the banner while the quota flag runs
                    bw._guard_fast_fail(20, "no receipt", f"fx{i}", "test")
                self.assertTrue(open(off).read().startswith("auto-neon-quota "))
                self.assertEqual(json.load(open(ff))["count"], 0)
                os.remove(off)  # the quota pause ends
                bw._guard_fast_fail(20, "no receipt", "fy", "test")
                self.assertFalse(os.path.exists(off))  # one new fast failure: no pause
                self.assertEqual(len(alerts), 1, alerts)
            finally:
                mc_boat.BOAT_OFF_FLAG, mc_boat.FAST_FAIL_STATE = old

    def test_worker_quota_exit_fails_fast_and_pauses_boat(self):
        with tempfile.TemporaryDirectory() as td:
            mc_log = os.path.join(td, "mc-calls.jsonl")
            calls_log = os.path.join(td, "boat-calls.jsonl")
            task = os.path.join(td, "task.md")
            auth_tar = os.path.join(td, "auth.tar.gz")
            gh_hosts = os.path.join(td, "gh-hosts.yml")
            state = os.path.join(td, "state")
            open(task, "w", encoding="utf-8").write("# Task\n")
            open(auth_tar, "wb").write(b"fake")
            open(gh_hosts, "w", encoding="utf-8").write("x\n")
            fake_boat = os.path.join(td, "fake-boat")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write(f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
open({calls_log!r}, "a").write(json.dumps(args) + "\\n")
if args[0] == "new":
    print(json.dumps({{"id": "bx_q1"}}))
elif args[0] == "ssh" and "BOAT_OMP_VERSION=" in args[-1]:
    print("BOAT_OMP_VERSION=omp/19.8.6")
elif "-t" in args:
    print("Working...")
    print("\\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 30m13s.")
sys.exit(0)
""")
            os.chmod(fake_boat, 0o755)
            fake_mc = os.path.join(td, "fake-mc")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write(f"#!/usr/bin/env python3\nimport json, sys\nopen({mc_log!r}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n")
            os.chmod(fake_mc, 0o755)
            fake_omp = _write_fake_omp(td)
            env = dict(os.environ, MC_SPAWN_MC=fake_mc, MC_SPAWN_STATE=state, MC_BOAT_HEARTBEAT_S="0", MC_BOAT_OMP_BIN=fake_omp)
            r = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "q", "--task", task,
                 "--card", "card-q", "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--boat-bin", fake_boat,
                 "--ledger", os.path.join(td, "l.jsonl"), "--model", "antigravity-cli/gemini-4-neon"],
                capture_output=True, text=True, env=env, timeout=30,
            )
            self.assertEqual(r.returncode, 0, msg=r.stderr + r.stdout)
            self.assertIn("Individual quota reached", r.stdout)  # still streamed to the pane
            calls = [json.loads(x) for x in open(calls_log)]
            run = next(c for c in calls if "-t" in c)
            self.assertIn("exec omp --model antigravity-cli/gemini-4-neon -p", run[-1])
            # Card boat-antigravity-accounts-unknown-model: the provider's model list is warmed before `omp -p`.
            self.assertIn("timeout 120 omp models antigravity-cli >/dev/null 2>&1 || true; exec omp", run[-1])
            rc = [json.loads(x) for x in open(mc_log) if json.loads(x)[0] == "receipt"]
            self.assertEqual(rc[0][:3], ["receipt", "card-q", "failed"])
            self.assertIn("Antigravity quota reached", rc[0][3])
            self.assertIn("Resets in 30m13s", rc[0][3])
            self.assertTrue(open(os.path.join(state, "boat.off")).read().startswith("auto-neon-quota "))

    def test_worker_cmd_passes_model(self):
        w = mc_boat.build_worker_cmd("omp-public", label="x", task_file="/t", card="c", model="antigravity-cli/gemini-4-neon")
        self.assertEqual(w[-2:], ["--model", "antigravity-cli/gemini-4-neon"])
        self.assertNotIn("--model", mc_boat.build_worker_cmd("omp-public", label="x", task_file="/t"))


    def test_wait_boat_shell_ready_retries_until_wait_output_matches(self):
        sp = _load_script("mc-spawn")
        orig_herdr, orig_run = sp.herdr, sp.run
        seen_runs: list[tuple] = []
        wait_calls = 0

        def fake_herdr(*args, check=True):
            seen_runs.append(args)
            if args[:2] == ("pane", "process-info"):
                return {"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}
            return {}

        def fake_run(cmd, cwd=None, check=True):
            nonlocal wait_calls
            wait_calls += 1
            if wait_calls == 1:
                return subprocess.CompletedProcess(cmd, 1, "", "timed out")
            return subprocess.CompletedProcess(cmd, 0, '{"id":"cli:pane:wait_output","result":{"matched":true}}', "")

        sp.herdr = fake_herdr
        sp.run = fake_run
        try:
            self.assertTrue(sp.wait_boat_shell_ready("wB:p99", timeout_s=2.0, poll_ms=250))
        finally:
            sp.herdr, sp.run = orig_herdr, orig_run
        self.assertEqual(wait_calls, 2)
        run_cmds = [a[3] for a in seen_runs if a[:2] == ("pane", "run")]
        self.assertEqual(len(run_cmds), 2)
        self.assertTrue(all(c.startswith("printf 'MCBOAT-%s\\n' READY-") for c in run_cmds))

    def test_wait_boat_shell_ready_returns_false_on_timeout(self):
        sp = _load_script("mc-spawn")
        orig_herdr, orig_run = sp.herdr, sp.run

        def fake_herdr(*args, check=True):
            if args[:2] == ("pane", "process-info"):
                return {"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}
            return {}

        def fake_run(cmd, cwd=None, check=True):
            return subprocess.CompletedProcess(cmd, 0, '{"error":"timeout"}', "")

        sp.herdr = fake_herdr
        sp.run = fake_run
        try:
            self.assertFalse(sp.wait_boat_shell_ready("wB:p99", timeout_s=0.05, poll_ms=250))
        finally:
            sp.herdr, sp.run = orig_herdr, orig_run


    def test_repo_setup_script_fetches_remote_branch_refspec(self):
        bw = _load_script("mc-boat-worker")
        script = bw._build_repo_setup_script(
            work_dir="/home/user/work/vertex-research-public",
            repo_slug="owner/vertex-research-public",
            base_branch="vertex/rebuild-darkfactory-20260921",
            branch="ws/put-call-oi-tile-shows-a",
            context_md="# ctx\n",
        )
        self.assertIn(
            "git fetch origin +refs/heads/ws/put-call-oi-tile-shows-a:refs/remotes/origin/ws/put-call-oi-tile-shows-a",
            script,
        )
        self.assertIn("git checkout -B ws/put-call-oi-tile-shows-a --track origin/ws/put-call-oi-tile-shows-a", script)

    def test_gitlab_repo_setup_uses_tunnel_url_and_worker_flag(self):
        bw = _load_script("mc-boat-worker")
        script = bw._build_repo_setup_script(
            work_dir="/home/user/work/box-e2e", repo_slug="grp/box-e2e", base_branch="", branch="mc-boat/c/work",
            context_md="# ctx\n", repo_url="http://127.0.0.1:18080/grp/box-e2e.git")
        self.assertIn("REPO_URL=http://127.0.0.1:18080/grp/box-e2e.git", script)
        self.assertNotIn("github.com", script)
        cmd = mc_boat.build_worker_cmd("base", label="l", task_file="/t.md", card="c", gitlab_project="grp/box-e2e")
        self.assertEqual(mc_boat.worker_arg(cmd, "--gitlab-project"), "grp/box-e2e")
        self.assertNotIn("--gitlab-project", mc_boat.build_worker_cmd("base", label="l", task_file="/t.md"))

    def _run_setup(self, *, req: str, fallback: str, remote_head: str, heads: tuple[str, ...]):
        """Run the real setup script with a stub `git` (audit 2026-11-23): returns (BOAT_BASE, clone args, context)."""
        import subprocess, tempfile
        bw = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            work, ctx, log = f"{td}/work/repo", f"{td}/ctx.md", f"{td}/git.log"
            os.makedirs(f"{td}/bin")
            stub = f"{td}/bin/git"
            with open(stub, "w") as f:
                f.write(
                    "#!/bin/bash\n"
                    f'echo "$*" >> {log}\n'
                    'case "$1" in\n'
                    f'  ls-remote) if [ "$2" = --symref ]; then [ -n "{remote_head}" ] && printf "ref: refs/heads/{remote_head}\\tHEAD\\n"; exit 0; fi\n'
                    f'    for h in {" ".join(heads)}; do [ "$h" = "${{@: -1}}" ] && exit 0; done; exit 2;;\n'
                    '  clone) mkdir -p "${@: -1}/.git"; exit 0;;\n'
                    '  symbolic-ref) exit 1;;\n'
                    '  branch) echo x;;\n'
                    'esac\nexit 0\n')
            os.chmod(stub, 0o755)
            script = bw._build_repo_setup_script(
                work_dir=work, repo_slug="o/r", base_branch=req, fallback_base=fallback, branch="",
                context_md="# ctx\n",
            ).replace("/home/user/work", f"{td}/work").replace("/tmp/mc-boat-context.md", ctx)
            env = {"PATH": f"{td}/bin:/usr/bin:/bin", "HOME": td}
            p = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(p.returncode, 0, p.stderr)
            base = p.stdout.strip().rsplit("BOAT_BASE=", 1)[1]
            clone = [l for l in open(log).read().splitlines() if l.startswith("clone")][0]
            return base, clone, open(ctx).read()

    def test_repo_setup_live_default_beats_pinned_spec_and_stale_main(self):
        base, clone, ctx = self._run_setup(req="", fallback="main", remote_head="vertex/rebuild",
                                           heads=("main", "vertex/rebuild"))
        self.assertEqual(base, "vertex/rebuild")
        self.assertIn("--branch vertex/rebuild", clone)
        self.assertIn("Resolved base branch: vertex/rebuild", ctx)

    def test_repo_setup_explicit_base_wins_and_missing_one_falls_back_live(self):
        self.assertEqual(self._run_setup(req="release", fallback="", remote_head="dev",
                                         heads=("dev", "release"))[0], "release")
        self.assertEqual(self._run_setup(req="main", fallback="", remote_head="dev", heads=("dev",))[0], "dev")

    def test_repo_setup_spec_only_when_remote_head_unreadable(self):
        self.assertEqual(self._run_setup(req="", fallback="trunk", remote_head="", heads=("trunk",))[0], "trunk")

    def test_worker_main_does_not_hardcode_main(self):
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "mc-boat-worker")).read()
        self.assertNotIn('else "main")', src)


class TestBoatClaudeTwoAccounts(unittest.TestCase):
    """Card boat-claude-two-accounts: one login of N per sandbox, spread, skip used-up, refresh per login."""

    NOW = 1_800_000_000_000
    LONG = NOW + 9 * 3600_000
    SHORT = NOW + 60_000

    def _export(self, *expires, emails=None):
        emails = emails or [f"user{i}@example.test" for i in range(len(expires))]
        creds = [{"provider": "anthropic", "credential": {
            "type": "oauth", "access": f"A{i}", "refresh": f"R{i}", "expires": e, "email": emails[i],
            "accountId": f"id-{i}"}} for i, e in enumerate(expires)]
        creds.append({"provider": "antigravity-cli", "credential": {"type": "oauth", "access": "G", "refresh": "GR"}})
        return json.dumps({"version": 1, "credentials": creds})

    @staticmethod
    def _usage(*states):
        """states: per account i, None = usable, int = exhausted until that ms."""
        reps = []
        for i, s in enumerate(states):
            lim = {"label": "Claude 7 Day", "status": "ok" if s is None else "exhausted",
                   "window": {"resetsAt": s or 0}}
            reps.append({"provider": "anthropic", "limits": [lim], "metadata": {"accountId": f"id-{i}"}})
        return json.dumps({"reports": reps})

    def _runner(self, exports, usage=None, lst=None, fail_refresh=()):
        calls = []

        def run(cmd, **kw):
            calls.append(cmd)
            if "export" in cmd:
                out = exports.pop(0) if len(exports) > 1 else exports[0]
                return subprocess.CompletedProcess(cmd, 0, out, "")
            if "usage" in cmd:
                return subprocess.CompletedProcess(cmd, 0 if usage else 1, usage or "", "")
            if "--list" in cmd:
                return subprocess.CompletedProcess(cmd, 0, lst or "", "")
            n = cmd[cmd.index("--account") + 1] if "--account" in cmd else "1"
            return subprocess.CompletedProcess(cmd, 1 if n in fail_refresh else 0, "TOKEN", "")
        return run, calls

    def _bundle_access(self, b):
        creds = json.loads(b)["credentials"]
        self.assertEqual(len(creds), 1)
        self.assertEqual(creds[0]["credential"]["refresh"], "")
        return creds[0]["credential"]["access"]

    def test_one_account_unchanged(self):
        run, calls = self._runner([self._export(self.LONG)])
        b = mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertEqual(self._bundle_access(b), "A0")
        self.assertFalse(any("usage" in c for c in calls))  # one login: no usage read

    def test_two_accounts_spread_across_sandboxes(self):
        with tempfile.TemporaryDirectory() as td:
            led = os.path.join(td, "l.jsonl")
            run, calls = self._runner([self._export(self.LONG, self.LONG)], usage=self._usage(None, None))
            got = [self._bundle_access(mc_boat.build_claude_bundle(
                14400, profile="p", now_ms=self.NOW, run=run, ledger=led, record_sandbox=f"bx{i}")) for i in range(3)]
            self.assertEqual(got, ["A0", "A1", "A0"])
            evs = [json.loads(x) for x in open(led, encoding="utf-8")]
            self.assertEqual(len({e["account"] for e in evs}), 2)
            self.assertTrue(all(e["account"].startswith("acct-") and "@" not in e["account"] for e in evs))
            self.assertEqual(mc_boat.claude_sandbox_account("bx1", led), evs[1]["account"])
            self.assertFalse(any("--force-refresh" in c for c in calls))

    def test_near_expiry_account_in_use_is_skipped_without_refresh(self):
        accts, _ = mc_boat.claude_accounts_from_export(self._export(self.SHORT, self.LONG))
        with tempfile.TemporaryDirectory() as td:
            led = os.path.join(td, "l.jsonl")
            with open(led, "w", encoding="utf-8") as f:
                f.write(json.dumps({"event": "claude-token", "sandbox": "bxA", "tsMs": self.NOW - 1000, "ttl": 14400,
                                    "account": accts[0]["key"]}) + "\n")
            run, calls = self._runner([self._export(self.SHORT, self.LONG)], usage=self._usage(None, None))
            b = mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger=led)
            self.assertEqual(self._bundle_access(b), "A1")
            self.assertFalse(any("--force-refresh" in c for c in calls))
            # #1 is short AND used by bxA: a usage read could refresh (revoke) it, so it is skipped.
            self.assertFalse(any("usage" in c for c in calls))

    def test_unused_near_expiry_account_does_not_block_usage_read(self):
        accts, _ = mc_boat.claude_accounts_from_export(self._export(self.SHORT, self.LONG))
        live_b = {accts[1]["key"]: 3}
        self.assertFalse(mc_boat.claude_usage_read_unsafe(accts, self.NOW, live_b))
        self.assertTrue(mc_boat.claude_usage_read_unsafe(accts, self.NOW, {accts[0]["key"]: 1}))
        self.assertTrue(mc_boat.claude_usage_read_unsafe(accts, self.NOW, {None: 1}))  # legacy row: unknown login

    def test_used_up_account_is_skipped(self):
        run, calls = self._runner([self._export(self.LONG, self.LONG)], usage=self._usage(self.NOW + 86_400_000, None))
        b = mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertEqual(self._bundle_access(b), "A1")
        usage_calls = [c for c in calls if "usage" in c]
        self.assertEqual(len(usage_calls), 1)
        self.assertNotIn("--redact", usage_calls[0])  # exact accountId match, parsed in memory only

    def test_all_accounts_used_up_raises_limited_with_earliest_reset(self):
        r1, r2 = self.NOW + 7_200_000, self.NOW + 3_600_000
        run, _ = self._runner([self._export(self.LONG, self.LONG)], usage=self._usage(r1, r2))
        with self.assertRaises(mc_boat.ClaudeAccountsLimitedError) as cm:
            mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertEqual(cm.exception.until_ms, r2)
        self.assertNotIsInstance(cm.exception, mc_boat.ClaudeRefreshBusyError)

    def test_zero_accounts(self):
        exp = json.dumps({"version": 1, "credentials": [{"provider": "antigravity-cli", "credential": {}}]})
        b, why = mc_boat.claude_bundle_from_export(exp, self.NOW, 1)
        self.assertIsNone(b)
        self.assertIn("0 anthropic", why)
        run, calls = self._runner([exp])
        with self.assertRaises(RuntimeError):
            mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertFalse(any("--force-refresh" in c for c in calls))

    def test_refresh_targets_one_account_by_verified_index(self):
        lst = "1. user0@example.test (Org A)\n2. user1@example.test\n"
        run, calls = self._runner([self._export(self.SHORT, self.SHORT), self._export(self.LONG, self.SHORT)],
                                  usage=self._usage(None, None), lst=lst)
        b = mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertEqual(self._bundle_access(b), "A0")
        refresh = [c for c in calls if "--force-refresh" in c]
        self.assertEqual(refresh, [["omp", "--profile", "p", "token", "anthropic", "--account", "1", "--force-refresh"]])

    def test_refresh_failure_on_one_account_falls_through_to_the_other(self):
        lst = "1. user0@example.test\n2. user1@example.test\n"
        run, calls = self._runner([self._export(self.SHORT, self.SHORT), self._export(self.SHORT, self.SHORT),
                                   self._export(self.SHORT, self.LONG)], usage=self._usage(None, None), lst=lst,
                                  fail_refresh=("1",))
        b = mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertEqual(self._bundle_access(b), "A1")
        self.assertEqual([c[c.index("--account") + 1] for c in calls if "--force-refresh" in c], ["1", "2"])

    def test_list_mismatch_fails_closed_without_refresh(self):
        lst = "1. someone-else@example.test\n2. user0@example.test\n"  # position differs from export order
        run, calls = self._runner([self._export(self.SHORT, self.SHORT)], usage=self._usage(None, None), lst=lst)
        with self.assertRaises(RuntimeError) as cm:
            mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertFalse(any("--force-refresh" in c for c in calls))
        self.assertNotIn("@", str(cm.exception))  # no email in a reason

    def test_legacy_live_row_blocks_every_refresh(self):
        with tempfile.TemporaryDirectory() as td:
            led = os.path.join(td, "l.jsonl")
            with open(led, "w", encoding="utf-8") as f:  # pre-change claude-token row: no account
                f.write(json.dumps({"event": "claude-token", "sandbox": "bxOld", "tsMs": self.NOW - 1000,
                                    "ttl": 14400}) + "\n")
            run, calls = self._runner([self._export(self.SHORT, self.SHORT)])
            with self.assertRaises(mc_boat.ClaudeRefreshBusyError):
                mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger=led)
            self.assertFalse(any("--force-refresh" in c or "usage" in c for c in calls))
            self.assertTrue(mc_boat.claude_refresh_blocked(14400, profile="p", now_ms=self.NOW, run=run, ledger=led))

    def test_used_up_plus_failed_refresh_is_a_login_error_not_limited(self):
        """Review fix: #1 used up, #2 short and its refresh fails -> RuntimeError (honest `login:` pause), never
        ClaudeAccountsLimitedError with #1's multi-day reset."""
        lst = "1. user0@example.test\n2. user1@example.test\n"
        run, _ = self._runner([self._export(self.LONG, self.SHORT)], usage=self._usage(self.NOW + 86_400_000, None),
                              lst=lst, fail_refresh=("2",))
        with self.assertRaises(RuntimeError) as cm:
            mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertNotIsInstance(cm.exception, mc_boat.ClaudeAccountsLimitedError)
        self.assertIn("#2", str(cm.exception))

    def test_still_short_after_refresh_and_timeout_fall_through(self):
        lst = "1. user0@example.test\n2. user1@example.test\n"
        # #1 refresh "succeeds" but stays short; #2 refresh works -> #2 serves the start.
        run, calls = self._runner([self._export(self.SHORT, self.SHORT), self._export(self.SHORT, self.SHORT),
                                   self._export(self.SHORT, self.SHORT), self._export(self.SHORT, self.LONG)],
                                  usage=self._usage(None, None), lst=lst)
        b = mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger="/nonexistent/l")
        self.assertEqual(self._bundle_access(b), "A1")
        # A refresh that hangs (TimeoutExpired) on #1 also falls through to #2.
        base, _ = self._runner([self._export(self.SHORT, self.SHORT), self._export(self.SHORT, self.LONG)],
                               usage=self._usage(None, None), lst=lst)

        def hang(cmd, **kw):
            if "--force-refresh" in cmd and cmd[cmd.index("--account") + 1] == "1":
                raise subprocess.TimeoutExpired(cmd, 60)
            return base(cmd, **kw)
        b = mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=hang, ledger="/nonexistent/l")
        self.assertEqual(self._bundle_access(b), "A1")

    def test_same_account_two_orgs_are_two_logins(self):
        exp = json.loads(self._export(self.LONG, self.LONG))
        for i, c in enumerate(exp["credentials"][:2]):
            c["credential"]["accountId"], c["credential"]["orgId"] = "same", f"org-{i}"
        accts, _ = mc_boat.claude_accounts_from_export(json.dumps(exp))
        self.assertNotEqual(accts[0]["key"], accts[1]["key"])
        usage = json.dumps({"reports": [
            {"provider": "anthropic", "metadata": {"accountId": "same", "orgId": "org-0"},
             "limits": [{"label": "Claude 7 Day", "status": "exhausted", "window": {"resetsAt": self.NOW + 5}}]},
            {"provider": "anthropic", "metadata": {"accountId": "same", "orgId": "org-1"},
             "limits": [{"label": "Claude 7 Day", "status": "ok", "window": {}}]}]})
        self.assertEqual(mc_boat._claude_used_up_from_report(usage, accts, ""), {accts[0]["key"]: self.NOW + 5})
        no_org = usage.replace('"orgId": "org-0"', '"x": 1')  # ambiguous accountId without orgId: no match
        self.assertEqual(mc_boat._claude_used_up_from_report(no_org, accts, ""), {})

    def test_boat_claude_usage_skips_when_tagged_live_login_is_short(self):
        accts, _ = mc_boat.claude_accounts_from_export(self._export(self.SHORT, self.LONG))
        with tempfile.TemporaryDirectory() as td:
            led = os.path.join(td, "l.jsonl")
            with open(led, "w", encoding="utf-8") as f:
                f.write(json.dumps({"event": "claude-token", "sandbox": "bxA", "tsMs": self.NOW - 1000, "ttl": 14400,
                                    "account": accts[0]["key"]}) + "\n")
            run, calls = self._runner([self._export(self.SHORT, self.LONG)], usage=self._usage(None, None))
            got, why = mc_boat.boat_claude_usage("", now_ms=self.NOW, run=run, ledger=led)
            self.assertIsNone(got)
            self.assertIn("near expiry", why)
            self.assertFalse(any("usage" in c for c in calls))
            # The same short login unused (live sandbox on #2): the read runs.
            with open(led, "w", encoding="utf-8") as f:
                f.write(json.dumps({"event": "claude-token", "sandbox": "bxB", "tsMs": self.NOW - 1000, "ttl": 14400,
                                    "account": accts[1]["key"]}) + "\n")
            got, why = mc_boat.boat_claude_usage("", now_ms=self.NOW, run=run, ledger=led)
            self.assertEqual(got, (2, 2, None))

    def test_report_state_matches_pool_state(self):
        doc = json.loads(self._usage(self.NOW + 5, None))
        self.assertEqual(mc_boat.claude_pool_state(doc, ""), (1, 2, self.NOW + 5))

    def test_worker_limit_on_one_login_keeps_lane_open(self):
        """Hermetic: fake omp with 2 logins; the run hits a Claude limit; a fresh usage read shows only the
        sandbox's own login used up, so the lane is NOT paused. Then both used up: the worker pauses the lane."""
        with tempfile.TemporaryDirectory() as td:
            state, led, cnt = os.path.join(td, "state"), os.path.join(td, "l.jsonl"), os.path.join(td, "n")
            task, auth_tar, gh_hosts = (os.path.join(td, n) for n in ("task.md", "a.tgz", "gh.yml"))
            for pth in (task, auth_tar, gh_hosts):
                with open(pth, "w", encoding="utf-8") as f:
                    f.write("x\n")
            far = 9_999_999_999_999
            exp = self._export(far, far)
            mode = os.path.join(td, "mode")
            fake_omp, fake_boat, fake_mc = (os.path.join(td, n) for n in ("omp", "boat", "mc"))
            with open(fake_omp, "w", encoding="utf-8") as f:
                f.write(f"""#!/usr/bin/env python3
import json, os, sys
if '--version' in sys.argv:
    print('omp/19.8.6'); sys.exit(0)
if 'export' in sys.argv:
    print({exp!r}); sys.exit(0)
if 'usage' in sys.argv:
    n = int(open({cnt!r}).read()) if os.path.exists({cnt!r}) else 0
    open({cnt!r}, 'w').write(str(n + 1))
    both = open({mode!r}).read().strip() == 'both'
    first = n == 0 and not both  # the start sees both usable; the limit check sees #1 used up
    def rep(i, bad):
        return {{"provider": "anthropic", "metadata": {{"accountId": "id-%d" % i}}, "limits": [{{"label": "Claude 7 Day",
                "status": "exhausted" if bad else "ok", "window": {{"resetsAt": {far}}}}}]}}
    print(json.dumps({{"reports": [rep(0, not first), rep(1, both)]}})); sys.exit(0)
print('T')
""")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write("""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[0] == "new":
    print(json.dumps({"id": "bx_c1"}))
elif args[0] == "ssh" and "BOAT_OMP_VERSION=" in args[-1]:
    print("BOAT_OMP_VERSION=omp/19.8.6")
elif "-t" in args:
    print("Error: 429 rate_limit_error: usage limit reached")
sys.exit(0)
""")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\n")
            for x in (fake_omp, fake_boat, fake_mc):
                os.chmod(x, 0o755)
            env = dict(os.environ, MC_SPAWN_MC=fake_mc, MC_SPAWN_STATE=state, MC_BOAT_HEARTBEAT_S="0",
                       MC_BOAT_CLAUDE_OMP=fake_omp, MC_BOAT_BRIDGE_OFF="1", MC_BOAT_POST_URL="http://127.0.0.1:1/x")
            cmd = [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "c", "--task", task,
                   "--card", "card-c", "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--boat-bin", fake_boat,
                   "--ledger", led, "--model", "anthropic/claude-opus-5-5"]
            lane = os.path.join(state, "boat-claude-lane.json")
            with open(mode, "w") as f:
                f.write("one")
            r = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(r.returncode, 0, msg=r.stderr + r.stdout)
            self.assertIn("lane stays open", r.stderr)
            self.assertFalse(os.path.exists(lane) and json.load(open(lane)).get("pausedUntilMs"))
            # Both used up at start: no sandbox run, card back to planned, lane paused without `login:`.
            with open(mode, "w") as f:
                f.write("both")
            r = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(r.returncode, 75, msg=r.stderr + r.stdout)
            st = json.load(open(lane))
            self.assertGreater(st["pausedUntilMs"], 0)
            self.assertTrue(st["why"].startswith("every Anthropic account used up"), st)


class TestBoatClaudeLane(unittest.TestCase):
    """Card boat-claude-login-bundle: access-token-only bundle, one refresher, own lane and pause."""

    NOW = 1_800_000_000_000

    def _export(self, expires_ms, n=1, extra=True):
        creds = [{"provider": "anthropic", "credential": {"type": "oauth", "access": f"A{i}", "refresh": f"R{i}",
                                                          "expires": expires_ms, "email": "x"}} for i in range(n)]
        if extra:
            creds.append({"provider": "openai-codex", "credential": {"type": "oauth", "access": "O", "refresh": "OR"}})
        return json.dumps({"version": 1, "credentials": creds})

    def test_bundle_strips_refresh_and_other_providers(self):
        b, why = mc_boat.claude_bundle_from_export(self._export(self.NOW + 6 * 3600_000), self.NOW, 3600_000)
        d = json.loads(b)
        self.assertEqual([c["provider"] for c in d["credentials"]], ["anthropic"])
        self.assertEqual(d["credentials"][0]["credential"]["refresh"], "")
        self.assertEqual(d["credentials"][0]["credential"]["access"], "A0")
        self.assertTrue(why.startswith("ok"))

    def test_bundle_needs_refresh_and_picks_one_of_two(self):
        b, why = mc_boat.claude_bundle_from_export(self._export(self.NOW + 60_000), self.NOW, 3600_000)
        self.assertIsNone(b)
        self.assertTrue(why.startswith("refresh needed"))
        # Card boat-claude-two-accounts: 2 logins -> a bundle with exactly ONE of them (no "want 1" refusal).
        b, why = mc_boat.claude_bundle_from_export(self._export(self.NOW + 9 * 3600_000, n=2), self.NOW, 1)
        creds = json.loads(b)["credentials"]
        self.assertEqual(len(creds), 1)
        self.assertEqual(creds[0]["credential"]["access"], "A0")
        self.assertIn("#1", why)

    def test_build_refreshes_once_via_profile_only(self):
        calls = []
        exports = [self._export(self.NOW + 60_000), self._export(self.NOW + 8 * 3600_000)]

        def run(cmd, **kw):
            calls.append(cmd)
            out = exports.pop(0) if "export" in cmd else "TOKEN"
            return subprocess.CompletedProcess(cmd, 0, out, "")

        b = mc_boat.build_claude_bundle(14400, omp_bin="omp", profile="boat-anthropic", now_ms=self.NOW, run=run)
        self.assertNotIn(b"TOKEN", b)
        self.assertEqual([c[3:] for c in calls],
                         [["auth", "export"], ["token", "anthropic", "--force-refresh"], ["auth", "export"]])
        self.assertTrue(all(c[1:3] == ["--profile", "boat-anthropic"] for c in calls))

    def test_build_raises_when_still_short(self):
        run = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, self._export(self.NOW + 60_000) if "export" in cmd else "", "")  # noqa: E731
        with self.assertRaises(RuntimeError):
            mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run)

    def test_claude_quota_and_lane_pause(self):
        self.assertIsNone(mc_boat.classify_claude_quota(30, "all good\n"))
        line = mc_boat.classify_claude_quota(30, "Working...\nError: 429 rate_limit_error: usage limit reached\n")
        self.assertIn("rate_limit_error", line)
        self.assertIsNone(mc_boat.classify_claude_quota(9999, "429 rate_limit_error\n"))
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "lane.json")
            self.assertEqual(mc_boat.boat_claude_open(self.NOW, p), (True, "open"))
            self.assertTrue(mc_boat.pause_boat_claude(self.NOW + 3600_000, "x", self.NOW, p))
            self.assertFalse(mc_boat.pause_boat_claude(self.NOW + 3000_000, "x", self.NOW, p))  # no second alert
            self.assertFalse(mc_boat.boat_claude_open(self.NOW, p)[0])
            self.assertTrue(mc_boat.boat_claude_open(self.NOW + 3600_001, p)[0])

    def test_spawn_lanes(self):
        sp = _load_script("mc-spawn")
        conf = dict(sp.NEON_DEFAULTS)
        self.assertEqual(sp.lane_of("anthropic/claude-opus-5-5", conf), "neon")
        self.assertEqual(sp.lane_of(conf["neonModel"], conf), "neon")
        self.assertEqual(sp.lane_of(None, conf), "claude")
        self.assertEqual(sp.boat_claude_cap("vertex", conf), 0)
        self.assertEqual(sp.boat_claude_cap("other", conf), 0)
        rows = [{"model": "anthropic/claude-opus-5-5"}, {"model": None}, {"model": conf["neonModel"]}]
        self.assertEqual(len(sp.lane_rows(rows, "anthropic/claude-opus-5-5", conf)), 2)
        self.assertEqual(len(sp.lane_rows(rows, None, conf)), 1)

    def test_boat_job_never_fills_rig_claude_lane(self):
        sp = _load_script("mc-spawn")
        conf = dict(sp.NEON_DEFAULTS)
        mod = {"a": "default", "b": "default", "c": "anthropic/claude-opus-5-5"}
        btabs = {"t2", "t3"}
        self.assertEqual(sp.held_lane("a", "t1", mod, conf, btabs), "claude")
        self.assertEqual(sp.held_lane("b", "t2", mod, conf, btabs), "neon")
        self.assertEqual(sp.held_lane("c", "t3", mod, conf, btabs), "neon")
        held = {"a": "t1", "b": "t2", "c": "t3"}
        cards = [{"id": k, "model": v} for k, v in mod.items()]
        self.assertEqual(sp.lane_split(held, cards, None, conf, btabs), {"a": "t1"})

    def test_queued_entry_spills_to_neon_for_code_cards_only(self):
        sp = _load_script("mc-spawn")
        conf = dict(sp.NEON_DEFAULTS, boatClaudeModel="")
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as f:
            f.write("# Task\n")
        r = {"card": "x", "task": f.name, "cwd": "/nonexistent"}
        self.assertEqual(sp.spill_models(r, {"x": {"id": "x", "t": "Draw a chart"}}, conf), [conf["neonModel"]])
        self.assertEqual(sp.spill_models(r, {"x": {"id": "x", "t": "Review the plan"}}, conf), [conf["neonModel"]])
        self.assertEqual(sp.spill_models({**r, "model": "m"}, {"x": {"id": "x", "t": "chart"}}, conf), [])
        os.unlink(f.name)

    def test_worker_claude_limit_pauses_only_claude_lane(self):
        """Hermetic: fake omp (canned export) and fake boat; never touches the real boat-anthropic profile."""
        with tempfile.TemporaryDirectory() as td:
            calls_log, mc_log = os.path.join(td, "boat.jsonl"), os.path.join(td, "mc.jsonl")
            state = os.path.join(td, "state")
            task, auth_tar, gh_hosts = (os.path.join(td, n) for n in ("task.md", "a.tgz", "gh.yml"))
            for pth in (task, auth_tar, gh_hosts):
                with open(pth, "w", encoding="utf-8") as f:
                    f.write("x\n")
            exp = json.dumps({"version": 1, "credentials": [{"provider": "anthropic", "credential": {
                "type": "oauth", "access": "ACC", "refresh": "REFRESH-SECRET", "expires": 9_999_999_999_999}}]})
            fake_omp, fake_boat, fake_mc = (os.path.join(td, n) for n in ("omp", "boat", "mc"))
            with open(fake_omp, "w", encoding="utf-8") as f:
                f.write(f"#!/usr/bin/env python3\nimport sys\nprint('omp/19.8.6') if '--version' in sys.argv else (print({exp!r}) if 'export' in sys.argv else print('T'))\n")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write(f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
data = sys.stdin.buffer.read().decode("utf-8", "ignore") if "import" in " ".join(args) else ""
open({calls_log!r}, "a").write(json.dumps([args, data]) + "\\n")
if args[0] == "new":
    print(json.dumps({{"id": "bx_c1"}}))
elif args[0] == "ssh" and "BOAT_OMP_VERSION=" in args[-1]:
    print("BOAT_OMP_VERSION=omp/19.8.6")
elif "-t" in args:
    print("Error: 429 rate_limit_error: usage limit reached")
sys.exit(0)
""")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write(f"#!/usr/bin/env python3\nimport json, sys\nopen({mc_log!r}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n")
            for x in (fake_omp, fake_boat, fake_mc):
                os.chmod(x, 0o755)
            env = dict(os.environ, MC_SPAWN_MC=fake_mc, MC_SPAWN_STATE=state, MC_BOAT_HEARTBEAT_S="0",
                       MC_BOAT_CLAUDE_OMP=fake_omp)
            r = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "c", "--task", task,
                 "--card", "card-c", "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--boat-bin", fake_boat,
                 "--ledger", os.path.join(td, "l.jsonl"), "--model", "anthropic/claude-opus-5-5"],
                capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(r.returncode, 0, msg=r.stderr + r.stdout)
            calls = [json.loads(x) for x in open(calls_log, encoding="utf-8")]
            imp = [d for a, d in calls if "omp auth import -" in " ".join(a)]
            self.assertEqual(len(imp), 1)
            self.assertIn("ACC", imp[0])
            self.assertNotIn("REFRESH-SECRET", imp[0])  # the sandbox never gets the refresh token
            self.assertFalse(os.path.exists(os.path.join(state, "boat.off")))  # Neon Boat jobs go on
            with open(os.path.join(state, "boat-claude-lane.json"), encoding="utf-8") as f:
                self.assertGreater(json.load(f)["pausedUntilMs"], 0)

    def test_row_lane_model_uses_saved_lane(self):
        sp = _load_script("mc-spawn")
        conf = dict(sp.NEON_DEFAULTS)
        self.assertEqual(sp.row_lane_model({"laneModel": conf["neonModel"], "model": None}, conf), conf["neonModel"])
        self.assertIsNone(sp.row_lane_model({"laneModel": None, "model": "x"}, conf))
        self.assertEqual(sp.row_lane_model({"model": "m"}, conf), "m")  # no cwd: its own model

    def test_no_refresh_while_claude_sandbox_live(self):
        """A refresh revokes the old access token (verified live), so never refresh while a sandbox uses it."""
        with tempfile.TemporaryDirectory() as td:
            led = os.path.join(td, "l.jsonl")
            with open(led, "w", encoding="utf-8") as f:
                f.write(json.dumps({"event": "started", "sandbox": "bx1", "tsMs": self.NOW - 60_000, "model": "anthropic/x"}) + "\n")
                f.write(json.dumps({"event": "started", "sandbox": "bx2", "tsMs": self.NOW - 60_000, "model": None}) + "\n")
            calls = []

            def run(cmd, **kw):
                calls.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, self._export(self.NOW + 60_000), "")

            with self.assertRaises(RuntimeError):
                mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run, ledger=led)
            self.assertFalse(any("--force-refresh" in c for c in calls))
            self.assertEqual(mc_boat.live_claude_sandboxes(self.NOW, led, exclude="bx1"), [])
            with open(led, "a", encoding="utf-8") as f:
                f.write(json.dumps({"event": "stopped", "sandbox": "bx1"}) + "\n")
            self.assertEqual(mc_boat.live_claude_sandboxes(self.NOW, led), [])

    def test_concurrent_starts_do_not_deadlock_and_respect_custom_ttl(self):
        """Review fix (card boat-claude-login-bundle): two concurrent starts with claudeTokenPending do not
        block each other's refresh; once claude-token is recorded, custom TTL > DEFAULT_TTL blocks refresh."""
        with tempfile.TemporaryDirectory() as td:
            led = os.path.join(td, "l.jsonl")
            with open(led, "w", encoding="utf-8") as f:
                f.write(json.dumps({"event": "started", "sandbox": "bxA", "tsMs": self.NOW - 1000,
                                    "model": "anthropic/x", "ttl": 14400, "claudeTokenPending": True}) + "\n")
                f.write(json.dumps({"event": "started", "sandbox": "bxB", "tsMs": self.NOW - 1000,
                                    "model": "anthropic/x", "ttl": 14400, "claudeTokenPending": True}) + "\n")
                f.write(json.dumps({"event": "started", "sandbox": None, "tsMs": self.NOW - 1000,
                                    "model": "anthropic/x"}) + "\n")  # malformed sid ignored safely
            # Neither sandbox holds a token yet -> Worker A refreshes once and records claude-token.
            exp = [self._export(self.NOW + 60_000), self._export(self.NOW + 8 * 3600_000)]
            calls = []

            def run(cmd, **kw):
                calls.append(cmd)
                out = exp.pop(0) if "export" in cmd else "OK"
                return subprocess.CompletedProcess(cmd, 0, out, "")

            bA = mc_boat.build_claude_bundle(14400, profile="p", now_ms=self.NOW, run=run,
                                             exclude_sandbox="bxA", ledger=led, record_sandbox="bxA")
            self.assertIn(b"A0", bA)
            self.assertTrue(any("--force-refresh" in c for c in calls))
            # Worker B sees the fresh token, needs no refresh, and records its own claude-token with custom TTL.
            exp.append(self._export(self.NOW + 8 * 3600_000))
            bB = mc_boat.build_claude_bundle(21600, profile="p", now_ms=self.NOW, run=run,
                                             exclude_sandbox="bxB", ledger=led, record_sandbox="bxB")
            self.assertIn(b"A0", bB)
            # 5h later: bxA (ttl 4h + 30m margin) aged out, but bxB (ttl 6h + 30m margin) still blocks refresh.
            later = self.NOW + 5 * 3600_000
            self.assertEqual(mc_boat.live_claude_sandboxes(later, led), ["bxB"])
            exp.append(self._export(later + 60_000))
            with self.assertRaises(mc_boat.ClaudeRefreshBusyError):
                mc_boat.build_claude_bundle(14400, profile="p", now_ms=later, run=run,
                                            exclude_sandbox="bxC", ledger=led, record_sandbox="bxC")

    def test_invalid_expires_and_unreadable_ledger_fail_closed(self):
        bad_exp = json.dumps({"version": 1, "credentials": [{"provider": "anthropic",
                              "credential": {"type": "oauth", "access": "A", "refresh": "R", "expires": "nope"}}]})
        b, why = mc_boat.claude_bundle_from_export(bad_exp, self.NOW, 1000)
        self.assertIsNone(b)
        self.assertIn("invalid expires", why)
        with tempfile.TemporaryDirectory() as td:
            # Passing a directory as the ledger path triggers IsADirectoryError (OSError != FileNotFoundError)
            with self.assertRaises(RuntimeError):
                mc_boat.live_claude_sandboxes(self.NOW, ledger=td)

    def test_worker_refresh_busy_sets_refresh_wait_not_login_pause(self):
        """Review fix: when a live Claude sandbox blocks token refresh, mc-boat-worker pre-checks before
        `boat new` (no VM boot, no failed receipt) AND on a post-boot race stops the VM without filing a
        failed receipt, setting refresh-wait: (not sticky login:) and resetting the card to planned."""
        import time
        with tempfile.TemporaryDirectory() as td:
            fake_boat = os.path.join(td, "boat")
            fake_omp = os.path.join(td, "omp")
            fake_mc = os.path.join(td, "mc")
            mc_log = os.path.join(td, "mc.log")
            boat_log = os.path.join(td, "boat.log")
            state = os.path.join(td, "state")
            led = os.path.join(td, "custom-ledger.jsonl")
            os.makedirs(state, exist_ok=True)
            now_ms = int(time.time() * 1000)
            with open(led, "w", encoding="utf-8") as f:
                f.write(json.dumps({"event": "claude-token", "sandbox": "bx_other", "tsMs": now_ms - 60_000, "ttl": 14400}) + "\n")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\nimport json, sys\n"
                        f"open({boat_log!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
                        "if sys.argv[1] == 'new': print(json.dumps({'id': 'bx_new'}))\n"
                        "sys.exit(0)\n")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\nimport sys\n"
                        f"open({mc_log!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
                        "sys.exit(0)\n")
            with open(fake_omp, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\nimport json, sys, time\n"
                        "if '--version' in sys.argv: print('omp/19.8.6'); sys.exit(0)\n"
                        "if 'export' in sys.argv:\n"
                        "  print(json.dumps({'version':1,'credentials':[{'provider':'anthropic','credential':{'type':'oauth','access':'ACC','refresh':'REF','expires':int(time.time()*1000)+60000}}]}))\n"
                        "sys.exit(0)\n")
            for p in (fake_boat, fake_omp, fake_mc):
                os.chmod(p, 0o755)
            task, auth_tar, gh_hosts = [os.path.join(td, x) for x in ("t.md", "a.tar.gz", "gh.yml")]
            for p in (task, auth_tar, gh_hosts):
                open(p, "w").write("x\n")
            env = dict(os.environ, MC_SPAWN_STATE=state, MC_BOAT_BRIDGE_OFF="1", MC_BOAT_POST_URL="http://127.0.0.1:1/x",
                       MC_BOAT_CLAUDE_OMP=fake_omp, MC_SPAWN_MC=fake_mc)
            # Case 1: pre-check catches busy state before `boat new` (zero VM boot, no failed receipt)
            r = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "c", "--task", task,
                 "--card", "card-busy", "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--boat-bin", fake_boat,
                 "--ledger", led, "--model", "anthropic/claude-opus-5-5"],
                capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(r.returncode, 75, msg=r.stderr + r.stdout)
            self.assertFalse(os.path.exists(boat_log))  # boat new was never called
            mc_calls = open(mc_log, encoding="utf-8").read()
            self.assertNotIn("receipt card-busy failed", mc_calls)
            self.assertIn("set card-busy planned", mc_calls)
            self.assertIn("field card-busy job -", mc_calls)
            with open(os.path.join(state, "boat-claude-lane.json"), encoding="utf-8") as f:
                st = json.load(f)
            self.assertTrue(st["why"].startswith("refresh-wait:"), st)
            self.assertFalse(st["why"].startswith("login:"), st)
            # Case 2: race after `boat new` (another sandbox records claude-token during `boat new`)
            os.unlink(os.path.join(state, "boat-claude-lane.json"))
            open(led, "w", encoding="utf-8").write("")
            open(mc_log, "w", encoding="utf-8").write("")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\nimport json, sys, time\n"
                        f"open({boat_log!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
                        "if sys.argv[1] == 'new':\n"
                        f"  open({led!r}, 'a').write(json.dumps({{'event':'claude-token','sandbox':'bx_race','tsMs':int(time.time()*1000),'ttl':14400}}) + '\\n')\n"
                        "  print(json.dumps({'id': 'bx_new'}))\n"
                        "elif sys.argv[1] == 'ssh' and 'BOAT_OMP_VERSION=' in sys.argv[-1]:\n"
                        "  print('BOAT_OMP_VERSION=omp/19.8.6')\n"
                        "sys.exit(0)\n")
            os.chmod(fake_boat, 0o755)
            r2 = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "c", "--task", task,
                 "--card", "card-race", "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--boat-bin", fake_boat,
                 "--ledger", led, "--model", "anthropic/claude-opus-5-5"],
                capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(r2.returncode, 75, msg=r2.stderr + r2.stdout)
            mc_calls2 = open(mc_log, encoding="utf-8").read()
            self.assertNotIn("receipt card-race failed", mc_calls2)
            self.assertIn("set card-race planned", mc_calls2)
            evs = [json.loads(x) for x in open(led, encoding="utf-8") if x.strip()]
            self.assertTrue(any(e.get("event") == "stopped" and e.get("sandbox") == "bx_new" for e in evs), evs)

    def test_mc_field_boat_validation(self):
        """Review fix: kit/bin/mc validates the `boat` card field."""
        mc_bin = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "kit", "bin", "mc")
        with tempfile.TemporaryDirectory() as td:
            items = os.path.join(td, "items.json")
            with open(items, "w", encoding="utf-8") as f:
                json.dump({"items": [{"id": "c1", "t": "t", "s": "planned"}]}, f)
            env = dict(os.environ, MC_ITEMS=items)
            bad = subprocess.run([sys.executable, mc_bin, "field", "c1", "boat", "off (reason)"],
                                 capture_output=True, text=True, env=env)
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("valid Boat env name", bad.stderr)
            for val, expected in [("OFF", "off"), ("omp-public", "omp-public"), ("AUTO", "auto")]:
                ok = subprocess.run([sys.executable, mc_bin, "field", "c1", "boat", val],
                                    capture_output=True, text=True, env=env)
                self.assertEqual(ok.returncode, 0, ok.stderr)
                d = json.load(open(items, encoding="utf-8"))
                self.assertEqual(d["items"][0].get("boat"), expected)
            clr = subprocess.run([sys.executable, mc_bin, "field", "c1", "boat", "-"],
                                 capture_output=True, text=True, env=env)
            self.assertEqual(clr.returncode, 0, clr.stderr)
            self.assertNotIn("boat", json.load(open(items, encoding="utf-8"))["items"][0])


class TestBoatLauncherResumeLocalOnly(unittest.TestCase):
    """Card mc-spawn-boat-launcher-and-resume: spawned.jsonl boat_worker, short launcher, remote branch resume,
    and local-only routing for service-deploy / RemoteVPS cards."""

    def test_worker_arg_and_saved_boat_branches(self):
        argv = ["/bin/mc-boat-worker", "--env", "omp-public", "--branch=ws/from-eq", "--pane", "wB:p1"]
        self.assertEqual(mc_boat.worker_arg(argv, "--env"), "omp-public")
        self.assertEqual(mc_boat.worker_arg(argv, "--branch"), "ws/from-eq")
        self.assertEqual(mc_boat.worker_arg(argv, "--pane"), "wB:p1")
        self.assertIsNone(mc_boat.worker_arg(argv, "--missing"))
        self.assertIsNone(mc_boat.worker_arg(None, "--branch"))
        self.assertIsNone(mc_boat.worker_arg("not-a-list", "--branch"))  # type: ignore[arg-type]

        rows = [
            {"card": "c1", "boat_worker": ["w", "--branch", "ws/older"]},
            {"card": "c2", "boat_worker": ["w", "--branch", "ws/other-card"]},
            {"card": "c1", "branch": "ws/fallback-key"},
            {"card": "c1", "boat_worker": ["w", "--branch", "ws/newest"]},
            {"card": "c1", "boat_worker": ["w", "--branch", "ws/older"]},
            {"card": "c1", "boat_worker": ["w", "--branch", "--bad-ref"]},
        ]
        # Newest-first, deduped, invalid refs skipped
        self.assertEqual(mc_boat.saved_boat_branches(rows, "c1"), ["ws/older", "ws/newest", "ws/fallback-key"])
        self.assertEqual(mc_boat.saved_boat_branches(rows, ""), [])
        self.assertEqual(mc_boat.saved_boat_branches(rows, None), [])

    def test_write_worker_launcher_atomic_mode_and_sanitization(self):
        with tempfile.TemporaryDirectory() as td:
            ldir = os.path.join(td, "boat-launch")
            cmd = ["/path/to/mc-boat-worker", "--env", "omp-public", "--name", "a b", "--pane", "wB:p50"]
            path = mc_boat.write_worker_launcher(ldir, "wB:p50", cmd)
            self.assertEqual(path, os.path.join(ldir, "wB_p50.sh"))
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o700)
            with open(path, encoding="utf-8") as f:
                body = f.read()
            self.assertTrue(body.startswith("#!/usr/bin/env bash\nexec "))
            self.assertIn("'a b'", body)
            self.assertIn("--pane wB:p50", body)

            # Empty or dot-only pane names never create hidden files
            p_empty = mc_boat.write_worker_launcher(ldir, "..", cmd)
            self.assertEqual(os.path.basename(p_empty), "pane.sh")
            with self.assertRaises(ValueError):
                mc_boat.write_worker_launcher(ldir, "wB:p1", [])

    def _init_bare_and_clone(self, td: str, repo_name: str = "vertex-research-public", default_branch: str = "main"):
        bare = os.path.join(td, "remote.git")
        work = os.path.join(td, repo_name)
        env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        subprocess.run(["git", "init", "--bare", "-b", default_branch, bare], check=True, capture_output=True)
        subprocess.run(["git", "clone", bare, work], check=True, capture_output=True)
        subprocess.run(["git", "-C", work, "checkout", "-b", default_branch], check=True, capture_output=True)
        with open(os.path.join(work, "README.md"), "w", encoding="utf-8") as f:
            f.write("base\n")
        subprocess.run(["git", "-C", work, "add", "README.md"], check=True, capture_output=True)
        subprocess.run(["git", "-C", work, "commit", "-m", "base"], check=True, capture_output=True, env=env)
        subprocess.run(["git", "-C", work, "push", "-u", "origin", default_branch], check=True, capture_output=True)
        return bare, work, env

    def test_remote_heads_and_resolve_boat_branch_resume_vs_collision(self):
        with tempfile.TemporaryDirectory() as td:
            bare, work, env = self._init_bare_and_clone(td)
            # Push two remote branches: one from card A's prior spawned.jsonl, one from card B's card-id branch
            for br in ("ws/card-a-custom", "ws/card-b", "ws/shared-label-prefix"):
                subprocess.run(["git", "-C", work, "checkout", "-B", br, "main"], check=True, capture_output=True)
                with open(os.path.join(work, f"{br.replace('/', '_')}.txt"), "w", encoding="utf-8") as f:
                    f.write(br + "\n")
                subprocess.run(["git", "-C", work, "add", "."], check=True, capture_output=True)
                subprocess.run(["git", "-C", work, "commit", "-m", br], check=True, capture_output=True, env=env)
                subprocess.run(["git", "-C", work, "push", "-u", "origin", br], check=True, capture_output=True)
            subprocess.run(["git", "-C", work, "checkout", "main"], check=True, capture_output=True)

            # Empty/invalid branches make no remote match
            self.assertEqual(mc_boat.remote_heads_exist(work, ["", "--bad", "a..b"]), set())
            self.assertEqual(mc_boat.remote_heads_exist(work, ["ws/card-b", "ws/nope"]), {"ws/card-b"})

            # Priority 1: spawned.jsonl prior branch for card-a wins over planned_branch
            spawned = [{"card": "card-a", "boat_worker": ["w", "--branch", "ws/card-a-custom"]}]
            br, reused = mc_boat.resolve_boat_branch(
                work, card="card-a", planned_branch="ws/shared-label-prefix", spawned_rows=spawned
            )
            self.assertEqual((br, reused), ("ws/card-a-custom", True))

            # Priority 2: card-b reuses ws/card-b on origin even without spawned.jsonl
            br2, reused2 = mc_boat.resolve_boat_branch(
                work, card="card-b", planned_branch="ws/shared-label-prefix", spawned_rows=[]
            )
            self.assertEqual((br2, reused2), ("ws/card-b", True))

            # Cross-card 29-char label collision: card-c shares planned_branch with existing remote branch,
            # MUST NOT hijack ws/shared-label-prefix; gets fresh card-scoped ws/card-c
            br3, reused3 = mc_boat.resolve_boat_branch(
                work, card="card-c", planned_branch="ws/shared-label-prefix", spawned_rows=[]
            )
            self.assertEqual((br3, reused3), ("ws/card-c", False))

            # Cardless spawn with colliding planned_branch suffixes away (-2) instead of hijacking
            br4, reused4 = mc_boat.resolve_boat_branch(
                work, card=None, planned_branch="ws/shared-label-prefix", spawned_rows=[]
            )
            self.assertEqual((br4, reused4), ("ws/shared-label-prefix-2", False))

            # allow_network=False skips https:// remotes (zero network calls in --dry-run)
            net_repo = os.path.join(td, "net-repo")
            subprocess.run(["git", "init", net_repo], check=True, capture_output=True)
            subprocess.run(["git", "-C", net_repo, "remote", "add", "origin", "https://github.com/o/r.git"], check=True)
            called = []
            self.assertEqual(
                mc_boat.remote_heads_exist(net_repo, ["ws/x"], run_fn=lambda *a, **k: called.append(a), allow_network=False),
                set(),
            )
            self.assertEqual(called, [])

    def test_boat_worker_setup_reuses_unmerged_and_rejects_merged_branches(self):
        bw = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            bare, seed, env = self._init_bare_and_clone(td, repo_name="seed")
            # 1) Unmerged branch ws/unmerged with 1 commit ahead of main
            subprocess.run(["git", "-C", seed, "checkout", "-b", "ws/unmerged", "main"], check=True, capture_output=True)
            with open(os.path.join(seed, "wip.txt"), "w", encoding="utf-8") as f:
                f.write("in progress\n")
            subprocess.run(["git", "-C", seed, "add", "wip.txt"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "commit", "-m", "wip"], check=True, capture_output=True, env=env)
            subprocess.run(["git", "-C", seed, "push", "origin", "ws/unmerged"], check=True, capture_output=True)

            # 2) Merged branch ws/already-merged merged into main, then main advances
            subprocess.run(["git", "-C", seed, "checkout", "-b", "ws/already-merged", "main"], check=True, capture_output=True)
            with open(os.path.join(seed, "merged.txt"), "w", encoding="utf-8") as f:
                f.write("old\n")
            subprocess.run(["git", "-C", seed, "add", "merged.txt"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "commit", "-m", "old"], check=True, capture_output=True, env=env)
            subprocess.run(["git", "-C", seed, "push", "origin", "ws/already-merged"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "checkout", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "merge", "--no-ff", "ws/already-merged", "-m", "merge old"], check=True, capture_output=True, env=env)
            with open(os.path.join(seed, "newer.txt"), "w", encoding="utf-8") as f:
                f.write("newer on main\n")
            subprocess.run(["git", "-C", seed, "add", "newer.txt"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "commit", "-m", "newer"], check=True, capture_output=True, env=env)
            subprocess.run(["git", "-C", seed, "push", "origin", "main"], check=True, capture_output=True)

            def run_real(name: str, *, branch: str, card: str = ""):
                wdir = os.path.join(td, f"work-{name}", "repo")
                ctx = os.path.join(td, f"ctx-{name}.md")
                script = bw._build_repo_setup_script(
                    work_dir=wdir, repo_slug="o/r", base_branch="main", branch=branch, card=card, context_md="# ctx\n"
                )
                script = (
                    script.replace("https://github.com/o/r.git", bare)
                    .replace("/home/user/work", os.path.join(td, f"work-{name}"))
                    .replace("/tmp/mc-boat-context.md", ctx)
                )
                p = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env=env, timeout=30)
                self.assertEqual(p.returncode, 0, msg=p.stderr + p.stdout)
                ready = [l for l in p.stdout.splitlines() if l.startswith("BOAT_REPO_READY=")][-1]
                return ready, wdir, open(ctx, encoding="utf-8").read()

            # Step 1: unmerged branch is reused
            ready1, w1, ctx1 = run_real("s1-unmerged", branch="ws/unmerged", card="unmerged")
            self.assertIn("BRANCH=ws/unmerged", ready1)
            self.assertIn("BOAT_REUSED=1", ready1)
            self.assertEqual(ready1.rsplit("BOAT_BASE=", 1)[1], "main")
            self.assertTrue(os.path.isfile(os.path.join(w1, "wip.txt")))
            self.assertIn("Active work branch: ws/unmerged (resumed existing remote branch", ctx1)

            # Step 1: already-merged branch starts fresh from HEAD (newer.txt present, REUSED=0)
            ready2, w2, ctx2 = run_real("s1-merged", branch="ws/already-merged", card="already-merged")
            self.assertIn("BRANCH=ws/already-merged", ready2)
            self.assertIn("BOAT_REUSED=0", ready2)
            self.assertTrue(os.path.isfile(os.path.join(w2, "newer.txt")))
            self.assertNotIn("resumed existing remote branch", ctx2)

            # Step 2: missing branch falls back to unmerged ws/<card>
            ready3, w3, ctx3 = run_real("s2-fallback", branch="ws/other-label", card="unmerged")
            self.assertIn("BRANCH=ws/unmerged", ready3)
            self.assertIn("BOAT_REUSED=1", ready3)
            self.assertTrue(os.path.isfile(os.path.join(w3, "wip.txt")))
            self.assertIn("Active work branch: ws/unmerged", ctx3)

            # Step 2: already-merged ws/<card> is NOT reused; uses requested branch from HEAD
            ready4, w4, _ = run_real("s2-merged", branch="ws/fresh-branch", card="already-merged")
            self.assertIn("BRANCH=ws/fresh-branch", ready4)
            self.assertIn("BOAT_REUSED=0", ready4)
            self.assertTrue(os.path.isfile(os.path.join(w4, "newer.txt")))

            # Empty branch succeeds under set -u
            ready5, _, _ = run_real("empty", branch="", card="")
            self.assertIn("BOAT_REUSED=0 BOAT_BASE=main", ready5)

    def test_other_repo_followup_card_routes_to_its_repo_and_host(self):
        # Card parked-card-trace-autostart: mc add --why-not-fixed other-repo writes repo + host; autogrind picks that
        # repo as the worktree source and keeps the job local on the named host (never Boat).
        ag = _load_script("mc-autogrind")
        with tempfile.TemporaryDirectory() as td:
            repo = os.path.join(td, "Github", "trading", "otherrepo")
            os.makedirs(repo)
            subprocess.run(["git", "init", "-q", repo], check=True)
            c = {"id": "f1", "t": "scoring 503 unlogged in omp-discord-bot", "s": "backlog", "stack": "vertex",
                 "repo": repo, "host": "rig", "rigNeed": "rig files"}
            top, how = ag.repo_choice(c, "", "vertex", idx={}, nested={}, cmds={})
            self.assertEqual((os.path.realpath(top), how), (os.path.realpath(repo), "card"))
            self.assertEqual(mc_boat.local_only_reason(card=c), "card host=rig (rig need: rig files)")
            env, why = mc_boat.explain_boat_route("auto", repo, card=c, off_flag="", env_map={}, repo_remote="git@github.com:a/b.git")
            self.assertIsNone(env)
            self.assertEqual(why, "card host=rig (rig need: rig files)")
            # Card boat-override-guard: a bare host=rig routes to Boat with a warning.
            self.assertIsNone(mc_boat.local_only_reason(card={"id": "f3", "host": "rig"}))
            self.assertIsNone(mc_boat.local_only_reason(card={"id": "f2", "host": "boat"}))
            bad = dict(c, repo=os.path.join(td, "nope"))
            self.assertIsNone(ag.repo_choice(bad, "", "vertex", idx={}, nested={}, cmds={})[0])

    def test_local_only_reason_and_resolve_boat_env_rules(self):
        vrepo = "/home/u/Github/trading/vertex-research-public"
        # Positive local-only cases
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c1", "risk": "service-deploy"}))
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c1", "risk": "secrets"}))
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c1", "boat": " off ", "rigNeed": "Herdr"}))
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c1", "window": "remotevps-deploy"}))
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "remotevps-backup-prune"}))
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c1", "t": "Apply 0081 on RemoteVPS database"}))
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c1", "tags": ["vertex", "remotevps"]}))
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c1", "tags": "vertex, remote-vps"}))
        self.assertIsNotNone(mc_boat.local_only_reason(label="RemoteVPS health check"))
        self.assertIsNotNone(mc_boat.local_only_reason(task_text="- **Risk:** service-deploy\n"))
        self.assertIsNotNone(mc_boat.local_only_reason(task_text="Deploy: remotevps:vertex-web\n"))
        self.assertIsNotNone(mc_boat.local_only_reason(task_text="Host: remotevps\n"))
        self.assertIsNotNone(mc_boat.local_only_reason(task_text="Tags: vertex, remotevps\n"))
        self.assertIsNotNone(mc_boat.local_only_reason(task_text="# Fix RemoteVPS timer\n"))
        self.assertIsNotNone(mc_boat.local_only_reason(task_text="Run `ssh remotevps systemctl status vertex-web`\n"))

        # Autogrind write_brief() wrapper pushes original headers past line 25 (after --- divider)
        wrapped = "\n".join([f"line {i}" for i in range(30)] + ["---", "Flow: full", "Risk: service-deploy", "## Goal"])
        self.assertEqual(mc_boat.local_only_reason(task_text=wrapped), "task Risk: service-deploy")
        wrapped_deploy = "\n".join([f"line {i}" for i in range(30)] + ["---", "Deploy: remotevps:vertex-history"])
        self.assertIsNotNone(mc_boat.local_only_reason(task_text=wrapped_deploy))

        # Negative cases: pure code cards mentioning paths/out-of-scope/Deploy: none stay Boat-eligible
        self.assertIsNone(
            mc_boat.local_only_reason(
                card={"id": "vertex-ui-tile", "risk": "code", "t": "Polish OI chart tile"},
                task_text=(
                    "Flow: full\n"
                    "Deploy: none (no RemoteVPS deploy)\n"
                    "- Read infra/remotevps/README.md for context.\n"
                    "- Out of scope: live orders, ssh remotevps deploys, RemoteVPS restarts.\n"
                    "Owner 2026-11-16: no RemoteVPS restart or deploy during market hours.\n"
                ),
            )
        )

        # resolve_boat_env blocks BOTH auto AND explicit --boat <env> for local-only cards
        self.assertEqual(
            mc_boat.resolve_boat_env("auto", vrepo, repo_remote="", off_flag="", card={"id": "c-ok", "risk": "code"}),
            "omp-public",
        )
        self.assertIsNone(
            mc_boat.resolve_boat_env("auto", vrepo, repo_remote="", off_flag="", card={"id": "c-sd", "risk": "service-deploy"})
        )
        self.assertIsNone(
            mc_boat.resolve_boat_env("omp-public", vrepo, repo_remote="", off_flag="", card={"id": "c-sd", "risk": "service-deploy"})
        )
        self.assertIsNone(
            mc_boat.resolve_boat_env("omp-public", vrepo, repo_remote="", off_flag="", card={"id": "remotevps-check"})
        )

    def test_mc_spawn_boat_launcher_spawned_jsonl_resume_and_local_only(self):
        """End-to-end mc-spawn subprocess test covering all 4 requirements."""
        with tempfile.TemporaryDirectory() as td:
            bare, work, git_env = self._init_bare_and_clone(td, repo_name="vertex-research-public")
            state = os.path.join(td, "state")
            os.makedirs(state, exist_ok=True)
            herdr_log = os.path.join(td, "herdr.jsonl")
            fake_herdr = os.path.join(td, "herdr")
            with open(fake_herdr, "w", encoding="utf-8") as f:
                f.write(
                    f"""#!/usr/bin/env python3
import json, re, sys
args = sys.argv[1:]
open({herdr_log!r}, "a").write(json.dumps(args) + "\\n")
if args[:2] == ["workspace", "list"]:
    print(json.dumps({{"result": {{"workspaces": [{{"workspace_id": "wT", "label": "Test"}}]}}}}) )
elif args[:2] == ["pane", "list"]:
    print(json.dumps({{"result": {{"panes": [{{"pane_id": "wT:p0", "tab_id": "wT:t0", "workspace_id": "wT", "cwd": "/tmp"}}]}}}}) )
elif args[:2] == ["tab", "list"]:
    print(json.dumps({{"result": {{"tabs": [{{"tab_id": "wT:t0"}}]}}}}) )
elif args[:2] == ["tab", "create"]:
    print(json.dumps({{"result": {{"tab": {{"tab_id": "wT:t9"}}, "root_pane": {{"pane_id": "wT:p9"}}, "workspace": {{"workspace_id": "wT"}}}}}}) )
elif args[:2] == ["pane", "process-info"]:
    print(json.dumps({{"result": {{"process_info": {{"foreground_processes": [{{"name": "bash"}}]}}}}}}) )
elif args[:2] == ["pane", "wait-output"]:
    print(json.dumps({{"result": {{"matched": True}}}}))
else:
    print(json.dumps({{"ok": True}}))
"""
                )
            fake_mc = os.path.join(td, "mc")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\nprint('{}')\n")
            os.chmod(fake_herdr, 0o755)
            os.chmod(fake_mc, 0o755)

            items_path = os.path.join(td, "items.json")
            with open(items_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "items": [
                            {"id": "c-boat-resume", "t": "Boat code task", "s": "planned", "stack": "vertex", "risk": "code"},
                            {"id": "c-svc-dep", "t": "Deploy vertex-web fix", "s": "planned", "stack": "vertex", "risk": "service-deploy"},
                            {"id": "remotevps-disk-check", "t": "RemoteVPS disk check", "s": "planned", "stack": "vertex"},
                        ]
                    },
                    f,
                )
            task_path = os.path.join(td, "task.md")
            with open(task_path, "w", encoding="utf-8") as f:
                f.write("Flow: full\n\n## Goal\nDo work.\n\n## Acceptance check\n- Tests pass.\n")
            stacks_path = os.path.join(td, "stacks.json")
            with open(stacks_path, "w", encoding="utf-8") as f:
                json.dump({"stacks": [{"name": "vertex", "areas": ["vertex"]}]}, f)
            ag_cfg = os.path.join(td, "autogrind.json")
            with open(ag_cfg, "w", encoding="utf-8") as f:
                json.dump({"neonModel": "", "boatClaudeModel": ""}, f)

            env = {
                **os.environ,
                "MC_SPAWN_HERDR": fake_herdr,
                "MC_SPAWN_MC": fake_mc,
                "MC_SPAWN_STATE": state,
                "MC_SPAWN_ITEMS": items_path,
                "MC_SPAWN_STACKS": stacks_path,
                "MC_AUTOGRIND_CONFIG": ag_cfg,
                "MC_SPAWN_NO_WAITER": "1",
                "MC_SPAWN_POST_URL": "http://127.0.0.1:1/post",
                "MC_BOAT_MODE": "auto",
            }
            spawn_script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mc-spawn")

            # 1) First Boat spawn: saves boat_worker & boat_launcher in spawned.jsonl, launches via short bash <launcher>
            r1 = subprocess.run(
                [sys.executable, spawn_script, "--label", "Boat task", "--cwd", work, "--task", task_path,
                 "--card", "c-boat-resume", "--stack", "vertex", "--workspace", "wT", "--base", "origin/main"],
                capture_output=True, text=True, env=env, timeout=30,
            )
            self.assertEqual(r1.returncode, 0, msg=r1.stderr + r1.stdout)
            out1 = json.loads(r1.stdout.strip().splitlines()[-1])
            self.assertEqual(out1["mode"], "boat")
            self.assertEqual(out1["boat_branch"], "ws/c-boat-resume")
            self.assertFalse(out1["boat_branch_reused"])
            self.assertIn("--pane", out1["boat_worker"])
            launcher = out1["boat_launcher"]
            self.assertTrue(os.path.isfile(launcher))
            self.assertEqual(os.stat(launcher).st_mode & 0o777, 0o700)
            with open(launcher, encoding="utf-8") as f:
                lbody = f.read()
            self.assertIn("exec ", lbody)
            self.assertIn("--branch ws/c-boat-resume", lbody)
            self.assertIn("--pane wT:p9", lbody)

            # Verify spawned.jsonl has boat_worker + boat_launcher
            srows = [json.loads(ln) for ln in open(os.path.join(state, "spawned.jsonl"), encoding="utf-8")]
            self.assertEqual(srows[-1]["boat_worker"], out1["boat_worker"])
            self.assertEqual(srows[-1]["boat_launcher"], launcher)

            # Verify herdr pane run received short `bash <launcher>` (NOT inline mc-boat-worker argv)
            hcalls = [json.loads(ln) for ln in open(herdr_log, encoding="utf-8")]
            run_cmds = [c[3] for c in hcalls if c[:3] == ["pane", "run", "wT:p9"]]
            worker_launches = [c for c in run_cmds if "MCBOAT-" not in c]
            self.assertEqual(len(worker_launches), 1)
            self.assertTrue(worker_launches[0].startswith("bash "))
            self.assertIn(launcher, worker_launches[0])
            self.assertNotIn("mc-boat-worker", worker_launches[0])

            # 2) Push commits onto ws/c-boat-resume and test --no-worktree resume (verifies slug fix + --base + reuse!)
            subprocess.run(["git", "-C", work, "checkout", "-b", "ws/c-boat-resume", "main"], check=True, capture_output=True)
            with open(os.path.join(work, "part1.txt"), "w", encoding="utf-8") as f:
                f.write("done\n")
            subprocess.run(["git", "-C", work, "add", "part1.txt"], check=True, capture_output=True)
            subprocess.run(["git", "-C", work, "commit", "-m", "part1"], check=True, capture_output=True, env=git_env)
            subprocess.run(["git", "-C", work, "push", "origin", "ws/c-boat-resume"], check=True, capture_output=True)
            subprocess.run(["git", "-C", work, "checkout", "main"], check=True, capture_output=True)

            r2 = subprocess.run(
                [sys.executable, spawn_script, "--label", "🔁 Renamed Boat task", "--cwd", work, "--task", task_path,
                 "--card", "c-boat-resume", "--stack", "vertex", "--workspace", "wT", "--no-worktree", "--base", "origin/main", "--dry-run"],
                capture_output=True, text=True, env=env, timeout=30,
            )
            self.assertEqual(r2.returncode, 0, msg=r2.stderr + r2.stdout)
            out2 = json.loads(r2.stdout.strip().splitlines()[-1])
            self.assertEqual(out2["mode"], "boat")
            self.assertEqual(out2["boat_branch"], "ws/c-boat-resume")
            self.assertTrue(out2["boat_branch_reused"])
            self.assertEqual(mc_boat.worker_arg(out2["boat_worker"], "--base-branch"), "main")

            # 3) service-deploy and RemoteVPS cards stay local in vertex-research-public
            for cid in ("c-svc-dep", "remotevps-disk-check"):
                r_loc = subprocess.run(
                    [sys.executable, spawn_script, "--label", f"Run {cid}", "--cwd", work, "--task", task_path,
                     "--card", cid, "--stack", "vertex", "--workspace", "wT", "--dry-run"],
                    capture_output=True, text=True, env=env, timeout=30,
                )
                self.assertEqual(r_loc.returncode, 0, msg=r_loc.stderr + r_loc.stdout)
                ol = json.loads(r_loc.stdout.strip().splitlines()[-1])
                self.assertNotEqual(ol.get("mode"), "boat")
                self.assertTrue(ol.get("boat_local_reason"))

            # Non-Boat repo omits boat_local_reason even for service-deploy card
            other_repo = os.path.join(td, "other-local-repo")
            os.makedirs(other_repo, exist_ok=True)
            r_other = subprocess.run(
                [sys.executable, spawn_script, "--label", "Other", "--cwd", other_repo, "--task", task_path,
                 "--card", "c-svc-dep", "--stack", "vertex", "--workspace", "wT", "--dry-run"],
                capture_output=True, text=True, env=env, timeout=30,
            )
            self.assertEqual(r_other.returncode, 0, msg=r_other.stderr + r_other.stdout)
            oo = json.loads(r_other.stdout.strip().splitlines()[-1])
            self.assertNotIn("boat_local_reason", oo)

    def test_mc_spawn_ci_requeue_boat_preserves_metadata_and_no_worktree_false(self):
        sp = _load_script("mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            repo = os.path.join(td, "vertex-research-public")
            os.makedirs(repo)
            orig_task = os.path.join(td, "orig.md")
            with open(orig_task, "w", encoding="utf-8") as f:
                f.write("Flow: full\n\n## Goal\nOriginal Boat goal.\n\n## Acceptance check\n- Pass.\n")
            sp.STATE = td
            sp.SPAWNED = os.path.join(td, "spawned.jsonl")
            sp.QUEUE = os.path.join(td, "queue.jsonl")
            sp.RESUME_DIR = os.path.join(td, "resume")
            sp.WORKTREES = os.path.join(td, "worktrees.json")
            sp.SLOTS_LOCK = os.path.join(td, "slots.lock")
            sp.LOG_FILE = os.path.join(td, "mc-spawn.log")
            with open(sp.SPAWNED, "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "tsMs": 1000, "card": "c-ci-boat", "pane": "wB:p7", "tab": "wB:t7", "cwd": repo,
                    "stack": "vertex", "label": "🤖 Fix widget", "workspace": "wB", "task": orig_task,
                    "mode": "boat", "boat_env": "omp-public",
                    "boat_worker": [
                        "/bin/mc-boat-worker", "--env", "omp-public", "--branch", "ws/c-ci-boat",
                        "--base-branch", "vertex/rebuild-darkfactory-20260921", "--model", "anthropic/claude-opus-5-5",
                        "--pane", "wB:p7",
                    ],
                }) + "\n")
            r = {"pane": "wB:p7", "tsMs": 2000, "summary": "waiting on CI: PR #99"}
            ctx = sp._job_ctx("c-ci-boat", r, [])
            self.assertEqual(ctx["boat_env"], "omp-public")
            self.assertEqual(ctx["boat_branch"], "ws/c-ci-boat")
            self.assertEqual(ctx["boat_base"], "vertex/rebuild-darkfactory-20260921")
            self.assertEqual(ctx["boat_model"], "anthropic/claude-opus-5-5")

            brief = sp.resume_task("c-ci-boat", r, "green", "all checks passed", 99, "o/r", ctx)
            self.assertIn("ws/c-ci-boat", brief)
            self.assertIn("/tmp/mc-boat-context.md", brief)
            self.assertIn("Original Boat goal.", brief)
            self.assertNotIn("mc get c-ci-boat", brief)

            L = {"pr": 99, "repo": "o/r"}
            sim = sp.ci_requeue({"id": "c-ci-boat", "stack": "vertex"}, r, L, ctx, "green", "ok", dry_run=True, sim=[])
            self.assertEqual(len(sim), 1)
            head = sim[0]
            self.assertEqual(head["boat"], "omp-public")
            self.assertEqual(head["base"], "origin/vertex/rebuild-darkfactory-20260921")
            self.assertEqual(head["model"], "anthropic/claude-opus-5-5")
            self.assertFalse(head["no_worktree"])  # safe if boat.off turns on before drain

    def test_mc_spawn_env_cache_isolation_and_row_lane_model_local_only(self):
        sp = _load_script("mc-spawn")
        conf = dict(sp.NEON_DEFAULTS)
        sp._ENV_CACHE.clear()
        vrepo = "/home/u/Github/trading/vertex-research-public"

        # Mixed local-only and Boat-routable cards in the same repo must not poison _ENV_CACHE
        old_off = mc_boat.BOAT_OFF_FLAG
        mc_boat.BOAT_OFF_FLAG = "/nonexistent/boat.off"
        try:
            self.assertEqual(
                sp.lane_model(None, "auto", vrepo, conf, card={"id": "c-sd", "risk": "service-deploy"}),
                (None, conf["neonModel"]),
            )
            self.assertEqual(
                sp.lane_model(None, "auto", vrepo, conf, card={"id": "c-ok", "risk": "code"}),
                (conf["neonModel"], conf["neonModel"]),  # card lane-auto-group-switch: starts on the lane model
            )
            self.assertEqual(
                sp.lane_model(conf["boatClaudeModel"], "auto", vrepo, conf, card={"id": "remotevps-x"}),
                (None, conf["neonModel"]),
            )
            # Queued local-only Vertex card classifies into rig Claude lane, not Neon
            by_id = {
                "c-sd": {"id": "c-sd", "risk": "service-deploy"},
                "c-ok": {"id": "c-ok", "risk": "code"},
            }
            q_sd = {"card": "c-sd", "cwd": vrepo, "boat": "auto", "model": None}
            q_ok = {"card": "c-ok", "cwd": vrepo, "boat": "auto", "model": None}
            self.assertIsNone(sp.row_lane_model(q_sd, conf, by_id))
            self.assertEqual(sp.row_lane_model(q_ok, conf, by_id), conf["neonModel"])
            self.assertEqual(sp.lane_rows([q_sd, q_ok], None, conf, by_id), [q_sd])
            self.assertEqual(sp.lane_rows([q_sd, q_ok], conf["neonModel"], conf, by_id), [q_ok])
        finally:
            mc_boat.BOAT_OFF_FLAG = old_off

    def test_mc_autogrind_keeps_service_deploy_and_remotevps_local(self):
        ag = _load_script("mc-autogrind")
        old_repo_choice = ag.repo_choice
        old_off = mc_boat.BOAT_OFF_FLAG
        mc_boat.BOAT_OFF_FLAG = "/nonexistent/boat.off"
        ag.repo_choice = lambda c, text, stack: ("/home/u/Github/trading/vertex-research-public", "named")
        try:
            self.assertTrue(ag._boat_routable({"id": "c-code", "t": "Fix chart", "risk": "code"}, "vertex", "Flow: full\n", "auto"))
            self.assertFalse(ag._boat_routable({"id": "c-sd", "t": "Deploy web", "risk": "service-deploy"}, "vertex", "Flow: full\n", "auto"))
            self.assertFalse(ag._boat_routable({"id": "remotevps-prune", "t": "Prune backups"}, "vertex", "Flow: full\n", "auto"))
            self.assertFalse(ag._boat_routable({"id": "c-ssh", "t": "Check logs"}, "vertex", "Run `ssh remotevps journalctl`\n", "auto"))
        finally:
            ag.repo_choice = old_repo_choice
            mc_boat.BOAT_OFF_FLAG = old_off
    def test_extra_edge_cases_and_priority_rules(self):
        """Cover remaining enumerated edge cases from the plan: boat_branch fallback, remote_heads_exist
        no-origin/empty/timeout/non-zero, spawned.jsonl > ws/<card> priority, all DANGEROUS risks + area/stack +
        negated No line, _setup_repo_and_context 3-tuple parsing, _read_task_with_orig, corrupt ITEMS fail-closed,
        spill_models, and mc-autogrind --dry-run + free_slots."""
        # 1) saved_boat_branches boat_branch fallback
        self.assertEqual(
            mc_boat.saved_boat_branches([{"card": "c1", "boat_branch": "ws/from-key"}], "c1"),
            ["ws/from-key"],
        )

        # 2) remote_heads_exist: no origin, empty branches, non-zero exit, timeout
        with tempfile.TemporaryDirectory() as td:
            no_orig = os.path.join(td, "no-orig")
            subprocess.run(["git", "init", no_orig], check=True, capture_output=True)
            called = []
            self.assertEqual(mc_boat.remote_heads_exist(no_orig, ["ws/x"], run_fn=lambda *a, **k: called.append(a)), set())
            self.assertEqual(called, [])

            bare, work, env = self._init_bare_and_clone(td, repo_name="prio-repo")
            self.assertEqual(mc_boat.remote_heads_exist(work, [], run_fn=lambda *a, **k: called.append(a)), set())
            self.assertEqual(called, [])

            self.assertEqual(
                mc_boat.remote_heads_exist(work, ["ws/x"], run_fn=lambda *a, **k: subprocess.CompletedProcess([], 128, "", "err")),
                set(),
            )
            def _raise_timeout(*a, **k):
                raise subprocess.TimeoutExpired(["git"], 15)
            self.assertEqual(mc_boat.remote_heads_exist(work, ["ws/x"], run_fn=_raise_timeout), set())

            # Push BOTH ws/card-prio AND ws/card-prio-prior -> spawned.jsonl prior wins over ws/<card>
            for br in ("ws/card-prio", "ws/card-prio-prior"):
                subprocess.run(["git", "-C", work, "checkout", "-B", br, "main"], check=True, capture_output=True)
                with open(os.path.join(work, f"{br.replace('/', '_')}.txt"), "w", encoding="utf-8") as f:
                    f.write(br + "\n")
                subprocess.run(["git", "-C", work, "add", "."], check=True, capture_output=True)
                subprocess.run(["git", "-C", work, "commit", "-m", br], check=True, capture_output=True, env=env)
                subprocess.run(["git", "-C", work, "push", "origin", br], check=True, capture_output=True)
            subprocess.run(["git", "-C", work, "checkout", "main"], check=True, capture_output=True)
            br, reused = mc_boat.resolve_boat_branch(
                work,
                card="card-prio",
                planned_branch="ws/label",
                spawned_rows=[{"card": "card-prio", "boat_worker": ["w", "--branch", "ws/card-prio-prior"]}],
            )
            self.assertEqual((br, reused), ("ws/card-prio-prior", True))

        # 3) All DANGEROUS risks + area/stack + negated "No ssh remotevps..." guard + public regex exports
        for risk in ("service-deploy", "orders", "arming", "engine-deploy", "secrets", "destructive", "risk-settings", "money", "paid-cost"):
            self.assertEqual(mc_boat.local_only_reason(card={"id": "c", "risk": risk}), f"risk={risk}")
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c", "area": "remotevps"}))
        self.assertIsNotNone(mc_boat.local_only_reason(card={"id": "c", "stack": "remote-vps"}))
        self.assertIsNone(mc_boat.local_only_reason(task_text="No ssh remotevps during market hours\n"))
        self.assertTrue(hasattr(mc_boat, "HEADER_PREFIX"))
        self.assertTrue(hasattr(mc_boat, "NO_DEPLOY_RE"))
        self.assertTrue(hasattr(mc_boat, "SSH_REMOTEVPS_RE"))

        # 4) mc-boat-worker _setup_repo_and_context parses BRANCH= and BOAT_REUSED=1 from BOAT_REPO_READY=
        bw = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            fake_boat = os.path.join(td, "boat")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env bash\necho 'BOAT_REPO_READY=/home/user/work/r BRANCH=ws/card-fallback BOAT_REUSED=1 BOAT_BASE=main'\n")
            os.chmod(fake_boat, 0o755)
            wdir, active_br, reused = bw._setup_repo_and_context(
                fake_boat, "sb-1", env_name="omp-public", repo_slug="o/r",
                base_branch="main", branch="ws/initial", card="card-fallback", stack="vertex",
            )
            self.assertEqual((wdir, active_br, reused), ("/home/user/work/r", "ws/card-fallback", True))

        # 5) mc-spawn _read_task_with_orig, corrupt ITEMS fail-closed (by_id=None and by_id={}), and spill_models
        sp = _load_script("mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            res_dir = os.path.join(td, "resume")
            os.makedirs(res_dir)
            orig = os.path.join(td, "orig.md")
            with open(orig, "w", encoding="utf-8") as f:
                f.write("Flow: full\nRisk: service-deploy\n\n## Acceptance check\n- ok\n")
            res_file = os.path.join(res_dir, "c1-100.md")
            with open(res_file, "w", encoding="utf-8") as f:
                f.write(f"# Resume c1\nFlow: full\nOriginal task file: `{orig}`\n")
            sp.RESUME_DIR = res_dir
            combined = sp._read_task_with_orig(res_file)
            self.assertEqual(mc_boat.local_only_reason(task_text=combined), "task Risk: service-deploy")

            corrupt_items = os.path.join(td, "items.json")
            with open(corrupt_items, "w", encoding="utf-8") as f:
                f.write("{corrupt json")
            sp.ITEMS = corrupt_items
            self.assertEqual(sp._card_for_boat("c1", None), {"id": "c1", "boat": "off", "rigNeed": "Boat fallback: items.json unreadable (fail closed)"})
            self.assertEqual(sp._card_for_boat("c1", {})["boat"], "off")

            # spill_models never spills a local-only Vertex card to Boat Claude
            prof_dir = os.path.join(td, ".omp", "profiles", mc_boat.BOAT_CLAUDE_PROFILE, "agent")
            os.makedirs(prof_dir)
            with open(os.path.join(prof_dir, "agent.db"), "w", encoding="utf-8") as f:
                f.write("")
            old_home, old_off = sp.HOME, mc_boat.BOAT_OFF_FLAG
            sp.HOME, mc_boat.BOAT_OFF_FLAG = td, "/nonexistent/boat.off"
            try:
                conf = {**sp.NEON_DEFAULTS, "neonModel": "", "boatClaudeModel": "anthropic/claude-opus-5-5"}
                vrepo = "/home/u/Github/trading/vertex-research-public"
                self.assertEqual(
                    sp.spill_models({"card": "c-sd", "cwd": vrepo, "boat": "auto"}, {"c-sd": {"id": "c-sd", "risk": "service-deploy"}}, conf),
                    [],
                )
                self.assertEqual(
                    sp.spill_models({"card": "c-ok", "cwd": vrepo, "boat": "auto"}, {"c-ok": {"id": "c-ok", "risk": "code"}}, conf),
                    ["anthropic/claude-opus-5-5"],
                )
            finally:
                sp.HOME, mc_boat.BOAT_OFF_FLAG = old_home, old_off

        # 6) mc-autogrind free_slots uses by_id for queued local-only Vertex cards + --dry-run omits [boat:...]
        ag = _load_script("mc-autogrind")
        old_off = mc_boat.BOAT_OFF_FLAG
        mc_boat.BOAT_OFF_FLAG = "/nonexistent/boat.off"
        try:
            vrepo = "/home/u/Github/trading/vertex-research-public"
            # Verify --dry-run's exact resolve_boat_env call matches local-only routing
            c_sd = {"id": "c-sd", "t": "Deploy web", "risk": "service-deploy"}
            c_ok = {"id": "c-ok", "t": "UI polish", "risk": "code"}
            self.assertIsNone(mc_boat.resolve_boat_env("auto", vrepo, card=c_sd, card_id=c_sd["id"], task_text="", label=ag.label_for(c_sd)))
            self.assertEqual(mc_boat.resolve_boat_env("auto", vrepo, card=c_ok, card_id=c_ok["id"], task_text="", label=ag.label_for(c_ok)), "omp-public")

            # Verify free_slots counts a queued service-deploy Vertex card against rig Claude, NOT Neon
            old_live, old_res, old_q, old_btabs, old_caps = (
                ag.SP.live_slots, ag.SP.reservations, ag.SP.read_jsonl, ag.SP.boat_tabs, ag.SP.stack_caps,
            )
            ag.SP.live_slots = lambda st, panes, cards, why=None: {}
            ag.SP.reservations = lambda: []
            ag.SP.read_jsonl = lambda p: [{"stack": "vertex", "card": "c-sd", "cwd": vrepo, "boat": "auto", "model": None}]
            ag.SP.boat_tabs = lambda: set()
            ag.SP.stack_caps = lambda: {"vertex": 2}
            try:
                conf = {**ag.DEFAULTS, "defaultCap": 2, "neonModel": "antigravity-cli/gemini-4-neon", "neonCaps": {"vertex": 2}, "boatClaudeCaps": {"vertex": 0}}
                cards = [{"id": "c-sd", "s": "planned", "stack": "vertex", "risk": "service-deploy"}]
                lanes = {}
                ag.free_slots(cards, conf, [], lanes=lanes, neon_open=True, boat_claude_open=False)
                self.assertEqual(lanes["vertex"]["claude"], 1)  # 2 - 1 queued service-deploy card
                self.assertEqual(lanes["vertex"]["neon"], 18)   # 0 Boat slots used (95% / reserve 2 of 20)
            finally:
                ag.SP.live_slots, ag.SP.reservations, ag.SP.read_jsonl, ag.SP.boat_tabs, ag.SP.stack_caps = (
                    old_live, old_res, old_q, old_btabs, old_caps,
                )
        finally:
            mc_boat.BOAT_OFF_FLAG = old_off
    def test_diff_review_hardening_redos_headers_resume_prepend_and_merged_fallthrough(self):
        """Regression tests for fresh-context diff-review findings."""
        import time

        # 1) SSH_REMOTEVPS_RE must stay linear on many -flag arguments and must match /usr/bin/ssh
        many_flags = "ssh " + " ".join(f"-o{i}" for i in range(5000)) + " some-other-host\n"
        t0 = time.process_time()
        self.assertIsNone(mc_boat.local_only_reason(task_text=many_flags))
        self.assertLess(time.process_time() - t0, 0.25)  # CPU time: the CI host is loaded
        self.assertEqual(
            mc_boat.local_only_reason(task_text="Run `/usr/bin/ssh -i /key remotevps systemctl status`\n"),
            "task runs ssh to RemoteVPS",
        )

        # 2) Backtick-quoted Risk and **Key**: markdown headers
        self.assertEqual(mc_boat.local_only_reason(task_text="Risk: `service-deploy`\n"), "task Risk: service-deploy")
        self.assertEqual(mc_boat.local_only_reason(task_text="- **Risk**: `service-deploy`\n"), "task Risk: service-deploy")
        self.assertEqual(mc_boat.local_only_reason(task_text="- **Deploy**: RemoteVPS vertex-web\n"), "task Deploy targets RemoteVPS")
        self.assertEqual(mc_boat.local_only_reason(task_text="- **Host**: remotevps\n"), "task Host targets RemoteVPS")

        # 3) _read_task_with_orig prepends orig_txt so >35-line Boat resume briefs and write_brief() wrappers keep headers
        sp = _load_script("mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            res_dir = os.path.join(td, "resume")
            os.makedirs(res_dir)
            # Autogrind write_brief() file with 25 preamble lines, ---, then Risk: service-deploy
            orig_brief = os.path.join(td, "orig-autogrind.md")
            with open(orig_brief, "w", encoding="utf-8") as f:
                f.write("\n".join([f"preamble {i}" for i in range(25)] + ["---", "Flow: full", "Risk: service-deploy"] + [f"body {i}" for i in range(40)]))
            res_file = os.path.join(res_dir, "c-long-100.md")
            with open(res_file, "w", encoding="utf-8") as f:
                f.write("\n".join([f"# Resume c-long", "Flow: full", f"Original task file: `{orig_brief}`"] + [f"inlined {i}" for i in range(45)]))
            sp.RESUME_DIR = res_dir
            combined = sp._read_task_with_orig(res_file)
            self.assertEqual(mc_boat.local_only_reason(task_text=combined), "task Risk: service-deploy")

        # 4) mc-boat-worker falls through from already-merged valid_branch to unmerged ws/<card>
        bw = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            bare, seed, env = self._init_bare_and_clone(td, repo_name="seed")
            # Merged prior branch ws/old-merged
            subprocess.run(["git", "-C", seed, "checkout", "-b", "ws/old-merged", "main"], check=True, capture_output=True)
            with open(os.path.join(seed, "old.txt"), "w", encoding="utf-8") as f:
                f.write("old\n")
            subprocess.run(["git", "-C", seed, "add", "old.txt"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "commit", "-m", "old"], check=True, capture_output=True, env=env)
            subprocess.run(["git", "-C", seed, "push", "origin", "ws/old-merged"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "checkout", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "merge", "--no-ff", "ws/old-merged", "-m", "merge old"], check=True, capture_output=True, env=env)
            subprocess.run(["git", "-C", seed, "push", "origin", "main"], check=True, capture_output=True)
            # Unmerged card branch ws/my-card
            subprocess.run(["git", "-C", seed, "checkout", "-b", "ws/my-card", "main"], check=True, capture_output=True)
            with open(os.path.join(seed, "wip2.txt"), "w", encoding="utf-8") as f:
                f.write("wip2\n")
            subprocess.run(["git", "-C", seed, "add", "wip2.txt"], check=True, capture_output=True)
            subprocess.run(["git", "-C", seed, "commit", "-m", "wip2"], check=True, capture_output=True, env=env)
            subprocess.run(["git", "-C", seed, "push", "origin", "ws/my-card"], check=True, capture_output=True)

            wdir = os.path.join(td, "work-ft", "repo")
            ctx = os.path.join(td, "ctx-ft.md")
            script = bw._build_repo_setup_script(
                work_dir=wdir, repo_slug="o/r", base_branch="main", branch="ws/old-merged", card="my-card", context_md="# ctx\n"
            ).replace("https://github.com/o/r.git", bare).replace("/home/user/work", os.path.join(td, "work-ft")).replace("/tmp/mc-boat-context.md", ctx)
            p = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(p.returncode, 0, msg=p.stderr + p.stdout)
            ready = [l for l in p.stdout.splitlines() if l.startswith("BOAT_REPO_READY=")][-1]
            self.assertIn("BRANCH=ws/my-card", ready)
            self.assertIn("BOAT_REUSED=1", ready)
            self.assertTrue(os.path.isfile(os.path.join(wdir, "wip2.txt")))

    def test_boat_worker_start_notice_shows_boat_machine_line(self):
        bw = _load_script("mc-boat-worker")
        notice = bw._format_start_notice("sbx-123", "omp-public", "large", "my-card", "o/r", "ws/my-card")
        lines = notice.splitlines()
        self.assertTrue(lines[0].startswith("⛵ **Boat worker started** (`sbx-123`"))
        self.assertEqual(lines[1], "⛵ Machine: boat")
        self.assertIn("Card: `my-card`", lines[2])

    def test_boat_fallback_local_reason_and_spawn_wiring(self):
        """Card autogrind-auto-resume-blocked: Boat sandbox/local-network fallback and mc-spawn call sites."""
        # 1) Live wording from orphan-pr-vertex-research-public-422.json
        rec_422 = {
            "card": "orphan-pr-vertex-research-public-422",
            "result": "blocked",
            "summary": "PR #422 CI green. Blocked only on final serialized merge inside Boat sandbox because AGENTS.md forbids plain gh pr merge.",
        }
        self.assertEqual(
            mc_boat.boat_fallback_local_reason(receipt=rec_422),
            mc_boat.BOAT_FALLBACK_REASON,
        )
        # 1b) Live wording from openbb-iv-history-caveat (Boat.dev cloud sandbox + unreachable) and PR #421 (rig-only merge)
        rec_411 = {
            "card": "openbb-iv-history-caveat",
            "result": "blocked",
            "summary": "Blocked in Boat.dev cloud sandbox (bx_4qzpnay3): kb-chat (127.0.0.1:8787), tailscale, SSH to omarchy-rig are unreachable here.",
        }
        self.assertEqual(mc_boat.boat_fallback_local_reason(receipt=rec_411), mc_boat.BOAT_FALLBACK_REASON)
        rec_421 = {
            "card": "orphan-pr-vertex-research-public-421",
            "result": "blocked",
            "summary": "PR #421 25/25 CI checks green. Blocked only on rig-only merge and deploy.",
        }
        self.assertEqual(mc_boat.boat_fallback_local_reason(receipt=rec_421), mc_boat.BOAT_FALLBACK_REASON)
        # 2) Agent-written "sandbox" + local-network phrase
        rec_net = {
            "result": "blocked",
            "summary": "Blocked in sandbox: cannot reach RemoteVPS and no Tailscale available",
        }
        self.assertEqual(
            mc_boat.boat_fallback_local_reason(receipt=rec_net),
            mc_boat.BOAT_FALLBACK_REASON,
        )
        # 3) Empty {} from mc-spawn._receipt() falls back to card.n; non-empty result=done short-circuits None
        card_note = {"id": "c-fb", "n": "🧾 Receipt blocked: Blocked in Boat cloud sandbox (no Tailscale) [blocked; not an owner step]"}
        self.assertEqual(
            mc_boat.boat_fallback_local_reason(card=card_note, receipt={}),
            mc_boat.BOAT_FALLBACK_REASON,
        )
        self.assertIsNone(
            mc_boat.boat_fallback_local_reason(card=card_note, receipt={"result": "done", "summary": "merged"})
        )
        # 3b) Fresh planned card prose (non-R11 note) must NOT trigger fallback when receipt is absent/{}
        card_prose = {"id": "c-prose", "s": "planned", "n": "Fix bug where worker was blocked in Boat sandbox with no ssh access"}
        self.assertIsNone(mc_boat.boat_fallback_local_reason(card=card_prose, receipt={}))
        self.assertIsNone(mc_boat.boat_fallback_local_reason(card=card_prose, receipt=None))
        # 3c) Mismatched receipt.card is ignored
        self.assertIsNone(mc_boat.boat_fallback_local_reason(card={"id": "c-other"}, receipt=rec_422))
        # 3d) Dotted IPv4 unreachable & "cannot reach the local rig" & "http://127.0.0.1:8787"
        self.assertEqual(
            mc_boat.boat_fallback_local_reason(receipt={"result": "blocked", "summary": "Boat bx_4qzpnay3: RemoteVPS (100.64.1.2) is unreachable."}),
            mc_boat.BOAT_FALLBACK_REASON,
        )
        self.assertEqual(
            mc_boat.boat_fallback_local_reason(receipt={"result": "blocked", "summary": "Blocked in sandbox: cannot reach the local rig or http://127.0.0.1:8787"}),
            mc_boat.BOAT_FALLBACK_REASON,
        )
        # 3e) Bare "no ssh" without qualifier and HTTP 429 quota do NOT trigger fallback
        self.assertIsNone(mc_boat.boat_fallback_local_reason(receipt={"result": "blocked", "summary": "Boat bx_123456: test failed expecting no ssh banner"}))
        self.assertIsNone(mc_boat.boat_fallback_local_reason(receipt={"result": "blocked", "summary": "Blocked in Boat sandbox: HTTP 429 Too Many Requests"}))
        # 3f) Card boat-fallback-rigfile-receipt: rig home files and ssh-to-Mac wording (marker still required)
        for summary in (
            "Boat bx_abc1234: cannot write ~/.omp/agent/AGENTS.md (rig file)",
            "Boat bx_abc1234: can't edit ~/.config/hypr/bindings.conf here",
            "sandbox bx_abc1234: unable to update /home/owner/Documents/reports/web/x.html",
            "Boat bx_abc1234: cannot ssh to the Mac to apply the change",
            "Boat bx_abc1234: couldn't ssh into omarchy-mac",
            "sandbox bx_abc1234: no ssh route to the MacBook",
            "Boat bx_abc1234: cannot edit AGENTS.md at ~/.omp/agent/AGENTS.md",
            "Boat bx_abc1234: could not write ~/.config/x.json",
            "Boat bx_abc1234: failed to ssh from the sandbox to the Mac",
        ):
            self.assertEqual(mc_boat.boat_fallback_local_reason(receipt={"result": "blocked", "summary": summary}), mc_boat.BOAT_FALLBACK_REASON, summary)
        for summary in (
            "cannot write ~/.omp/agent/AGENTS.md: disk full",  # no Boat/sandbox marker
            "Boat bx_abc1234: cannot write ~/project/.omp-status.md",  # repo-local file, not a rig home file
            "Boat bx_abc1234: Mac test cannot run on Linux",
            "Boat bx_abc1234: cannot ssh to github.com (key missing)",
        ):
            self.assertIsNone(mc_boat.boat_fallback_local_reason(receipt={"result": "blocked", "summary": summary}), summary)
        # 4) Quota error short-circuits even when sandbox/RemoteVPS text appears
        rec_quota = {
            "result": "blocked",
            "summary": "Boat bx_abc12345: Individual quota reached while checking cannot reach RemoteVPS",
        }
        self.assertIsNone(mc_boat.boat_fallback_local_reason(receipt=rec_quota))
        # 5) Ordinary no-receipt Boat exit stays on Boat (no forced local fallback)
        rec_norec = {
            "result": "blocked",
            "summary": "Boat bx_94vvxc42: omp exited after 6668 s without /tmp/mc-boat-receipt.json (rc=0).",
        }
        self.assertIsNone(mc_boat.boat_fallback_local_reason(receipt=rec_norec))
        # 6) local_only_reason and resolve_boat_env block both auto and explicit env when receipt triggers fallback
        rec_fb = {**rec_422, "card": "c-fb"}
        self.assertEqual(
            mc_boat.local_only_reason(card={"id": "c-fb"}, receipt=rec_fb),
            mc_boat.BOAT_FALLBACK_REASON,
        )
        self.assertIsNone(
            mc_boat.resolve_boat_env(
                "auto", "/tmp/vertex-research-public",
                repo_remote="https://github.com/owner/vertex-research-public.git",
                off_flag="", card={"id": "c-fb"}, receipt=rec_fb,
            )
        )
        self.assertIsNone(
            mc_boat.resolve_boat_env(
                "omp-public", "/tmp/vertex-research-public",
                repo_remote="https://github.com/owner/vertex-research-public.git",
                off_flag="", card={"id": "c-fb"}, receipt=rec_fb,
            )
        )
        # 7) mc-spawn lane_model, row_lane_model, and spill_models respect receipt fallback
        sp = _load_script("mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            rdir = os.path.join(td, "receipts")
            os.makedirs(rdir)
            with open(os.path.join(rdir, "c-fb.json"), "w", encoding="utf-8") as f:
                json.dump(rec_fb, f)
            repo_dir = os.path.join(td, "vertex-research-public")
            os.makedirs(repo_dir)
            old_env = os.environ.get("MC_SPAWN_RECEIPTS")
            os.environ["MC_SPAWN_RECEIPTS"] = rdir
            sp._ENV_CACHE.clear()
            try:
                conf = {"neonModel": "antigravity-cli/gemini-4-neon", "boatClaudeModel": "anthropic/claude-opus-5-5"}
                # Without fallback receipt: Boat-mapped repo maps claude -> neon lane
                l_boat, _ = sp.lane_model(None, "auto", repo_dir, conf, card={"id": "c-other"}, card_id="c-other", receipt={})
                self.assertEqual(l_boat, conf["neonModel"])
                # With fallback receipt: stays local rig Claude (None), and boatClaudeModel spills to None (rig Claude)
                l_local, s_local = sp.lane_model(None, "auto", repo_dir, conf, card={"id": "c-fb"}, card_id="c-fb", receipt=rec_fb)
                self.assertIsNone(l_local)
                self.assertEqual(s_local, conf["neonModel"])
                l_bc, s_bc = sp.lane_model("anthropic/claude-opus-5-5", "auto", repo_dir, conf, card={"id": "c-fb"}, card_id="c-fb", receipt=rec_fb)
                self.assertIsNone(l_bc)
                self.assertEqual(s_bc, "anthropic/claude-opus-5-5")
                # row_lane_model loads _receipt(cid) automatically
                row = {"card": "c-fb", "cwd": repo_dir, "boat": "auto", "model": None}
                self.assertIsNone(sp.row_lane_model(row, conf, by_id={"c-fb": {"id": "c-fb"}}))
                # spill_models excludes boatClaudeModel when receipt triggers local fallback
                orig_isfile = os.path.isfile
                try:
                    os.path.isfile = lambda p: True if "agent.db" in str(p) else orig_isfile(p)
                    spills = sp.spill_models(
                        row, {"c-fb": {"id": "c-fb", "risk": "code"}}, conf, now_ms=10**13
                    )
                    self.assertNotIn(conf["boatClaudeModel"], spills)
                finally:
                    os.path.isfile = orig_isfile
                # cap_check passes receipt to lane_model: boatClaudeModel spills to None (rig Claude) instead of queuing on boatclaude
                orig_cap_deps = (sp.stack_caps, sp.panes, sp.card_list, sp.reservations, sp.read_jsonl, sp.live_slots, sp.lane_paused, sp.slots_lock)
                import contextlib as _cl
                sp.stack_caps = lambda: {"vertex": 2}
                sp.panes = lambda: []
                sp.card_list = lambda: [{"id": "c-fb", "s": "partial", "stack": "vertex", "risk": "code"}]
                sp.reservations = lambda stack=None, skip_qid=None: []
                sp.read_jsonl = lambda p: []
                sp.live_slots = lambda stack, ps, cs, why=None: {}
                sp.lane_paused = lambda lane: lane == "boatclaude"
                sp.slots_lock = lambda: _cl.nullcontext()
                try:
                    cargs = argparse.Namespace(
                        card="c-fb", model=conf["boatClaudeModel"], boat="auto", cwd=repo_dir,
                        label="c-fb", task=None, queue_id=None, dry_run=True,
                    )
                    queued_res = sp.cap_check(cargs, "vertex", "wB", repo_cwd=repo_dir, task_text="Flow: full\n")
                    self.assertIsNone(queued_res)
                    self.assertEqual(cargs.model, "anthropic/claude-opus-5-5")
                    # drain_queue routes a queued Boat-fallback card with boatClaudeModel onto the rig Claude lane (not paused boatclaude)
                    qfile = os.path.join(td, "queued.jsonl")
                    tfile = os.path.join(td, "c-fb-task.md")
                    with open(tfile, "w", encoding="utf-8") as tf:
                        tf.write("Flow: full\n\n## Acceptance check\n- ok\n")
                    qrow = {"id": "q1", "card": "c-fb", "stack": "vertex", "cwd": repo_dir, "task": tfile, "boat": "auto", "model": conf["boatClaudeModel"], "label": "c-fb", "workspace": "wB"}
                    with open(qfile, "w", encoding="utf-8") as qf:
                        qf.write(json.dumps(qrow) + "\n")
                    orig_dq = (sp.QUEUE, sp.read_jsonl, sp.tab_cap, sp.queued_claims_held, sp.maint_pause, sp.boat_tabs, sp.neon_conf)
                    sp.QUEUE = qfile
                    sp.read_jsonl = lambda p: [qrow] if p == qfile else []
                    sp.tab_cap = lambda ws, ps=None: None
                    sp.queued_claims_held = lambda r, c, p: None
                    sp.maint_pause = lambda: None
                    sp.boat_tabs = lambda: set()
                    sp.neon_conf = lambda: conf
                    try:
                        buf_q = io.StringIO()
                        with contextlib.redirect_stdout(buf_q):
                            sp.drain_queue(dry_run=True)
                        self.assertIn("DRY would start queued c-fb", buf_q.getvalue())
                    finally:
                        sp.QUEUE, sp.read_jsonl, sp.tab_cap, sp.queued_claims_held, sp.maint_pause, sp.boat_tabs, sp.neon_conf = orig_dq
                finally:
                    sp.stack_caps, sp.panes, sp.card_list, sp.reservations, sp.read_jsonl, sp.live_slots, sp.lane_paused, sp.slots_lock = orig_cap_deps
            finally:
                sp._ENV_CACHE.clear()
                if old_env is None:
                    os.environ.pop("MC_SPAWN_RECEIPTS", None)
                else:
                    os.environ["MC_SPAWN_RECEIPTS"] = old_env


class TestMcBridge(unittest.TestCase):
    """Card boat-auto-readiness: scoped reverse mc bridge allowlist, HTTP server, shim CLI, and worker lifecycle."""

    def test_validate_bridge_argv_allow_and_deny(self):
        card = "card-a"
        # Read-only allowed
        for argv in [
            ["board", "--stack", "infra"],
            ["claims"],
            ["find", "boat"],
            ["get", card],
            ["needs"],
            ["tags"],
            ["why", card],
            ["--help"],
        ]:
            ok, why = mc_boat.validate_bridge_argv(argv, card)
            self.assertTrue(ok, f"expected allow for {argv}, got deny: {why}")

        # SSRF live blocked
        ok, _ = mc_boat.validate_bridge_argv(["live"], card)
        self.assertFalse(ok)
        ok, _ = mc_boat.validate_bridge_argv(["live", "_", "http://127.0.0.1:47821/health"], card)
        self.assertFalse(ok)

        # Card-scoped writes allowed
        for argv in [
            ["beat", card, "still working"],
            ["status", card, "running tests"],
            ["claim", card, "file:repo:src/a.ts", "branch:repo:ws/x"],
            ["release", card, "file:repo:src/a.ts"],
            ["receipt", card, "done", "all green", "--verified", "tests", "--evidence", "sha1", "--decisions-none"],
            ["field", card, "l", "https://github.com/o/r/pull/1"],
            ["field", card, "coord", "waiting on review"],
        ]:
            ok, why = mc_boat.validate_bridge_argv(argv, card)
            self.assertTrue(ok, f"expected allow for {argv}, got deny: {why}")

        # Wrong card / empty card denied
        self.assertFalse(mc_boat.validate_bridge_argv(["beat", "other-card", "x"], card)[0])
        self.assertFalse(mc_boat.validate_bridge_argv(["beat", card, "x"], "")[0])
        self.assertFalse(mc_boat.validate_bridge_argv(["receipt", "other", "done", "x"], card)[0])

        # Disallowed governance/risk fields
        for fld in ["risk", "riskBy", "riskSrc", "boat", "autostart", "owner", "gate", "until", "window", "priority", "stack"]:
            self.assertFalse(mc_boat.validate_bridge_argv(["field", card, fld, "val"], card)[0], f"field {fld} must fail")

        # Case/whitespace claim prefix blocks
        for res in ["deploy:prod", "DEPLOY:remotevps", "  Service:omp-discord-bot.service", "service:foo"]:
            self.assertFalse(mc_boat.validate_bridge_argv(["claim", card, res], card)[0], f"claim {res} must fail")
            self.assertFalse(mc_boat.validate_bridge_argv(["release", card, res], card)[0], f"release {res} must fail")

        # Global blocked flags: --force and --pane
        self.assertFalse(mc_boat.validate_bridge_argv(["field", card, "l", "https://x", "--force"], card)[0])
        self.assertFalse(mc_boat.validate_bridge_argv(["claim", card, "file:a:b", "--pane", "wB:p1"], card)[0])
        self.assertFalse(mc_boat.validate_bridge_argv(["status", card, "hi", "--pane=wB:p1"], card)[0])

        # mc add: allowed only for backlog + exact two-token --why-not-fixed + no blocked flags
        ok, why = mc_boat.validate_bridge_argv(
            ["add", "new-1", "backlog", "infra", "follow-up item", "--why-not-fixed", "too-large: needs separate migration and tests"],
            card,
        )
        self.assertTrue(ok, why)
        for bad_add in [
            ["add", "new-1", "planned", "infra", "esc", "--why-not-fixed", "too-large: needs separate migration"],
            ["add", "new-1", "waiting", "infra", "esc", "--q", "https://discord.com/channels/1/2/3", "--action", "click", "--why-not-fixed", "owner-gate: needs owner choice"],
            ["add", "new-1", "backlog", "infra", "esc", "--risk", "code", "--why-not-fixed", "too-large: needs separate migration"],
            ["add", "new-1", "backlog", "infra", "esc", "--src", "https://discord.com/channels/1/2/3", "--why-not-fixed", "too-large: needs separate migration"],
            ["add", "new-1", "backlog", "infra", "esc", "--why-not-fixed=too-large: equals form not parsed"],
            ["add", "new-1", "backlog", "infra", "esc", "--why-not-fixed", "badkind: not a valid found kind"],
            ["add", "new-1", "backlog", "infra", "esc", "--why-not-fixed", "too-large: short"],
            ["add", "new-1", "backlog", "infra", "esc"],
        ]:
            self.assertFalse(mc_boat.validate_bridge_argv(bad_add, card)[0], f"expected deny for {bad_add}")

        # Disallowed commands & malformed inputs
        for bad in [
            ["set", card, "done"],
            ["stop", card],
            ["title", card, "hacked"],
            ["tag", card, "+x"],
            ["relink", card, "https://x"],
            ["rehost"],
            ["repair-cts"],
            ["beat", card, "bad\x00nul"],
            [],
        ]:
            self.assertFalse(mc_boat.validate_bridge_argv(bad, card)[0], f"expected deny for {bad}")

    def test_bridge_disabled_and_forward_cmd(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-bridge.off")
            self.assertEqual(mc_boat.bridge_disabled({}, flag_path=flag)[0], False)
            for val in ("0", "false", "no", "off", "OFF"):
                self.assertTrue(mc_boat.bridge_disabled({"MC_BOAT_MC_BRIDGE": val}, flag_path=flag)[0])
            self.assertFalse(mc_boat.bridge_disabled({"MC_BOAT_MC_BRIDGE": "1"}, flag_path=flag)[0])
            with open(flag, "w", encoding="utf-8") as f:
                f.write("paused\n")
            self.assertTrue(mc_boat.bridge_disabled({"MC_BOAT_MC_BRIDGE": "1"}, flag_path=flag)[0])

        cmd = mc_boat.build_boat_forward_cmd("bx_abc", 41234, boat_bin="/bin/boat")
        self.assertEqual(
            cmd,
            ["/bin/boat", "forward", "--no-update", "--reverse", "--local", "41234", "--remote", "41234", "--bind", "127.0.0.1", "bx_abc"],
        )

    def test_mc_bridge_server_and_shim_end_to_end(self):
        import urllib.error
        import urllib.request

        with tempfile.TemporaryDirectory() as td:
            receipts_dir = os.path.join(td, "receipts")
            os.makedirs(receipts_dir, exist_ok=True)
            mc_log = os.path.join(td, "mc.log")
            fake_mc = os.path.join(td, "mc")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write(
                    "#!/usr/bin/env python3\n"
                    "import json, os, sys\n"
                    f"with open({mc_log!r}, 'a', encoding='utf-8') as lf:\n"
                    "    lf.write(json.dumps({'argv': sys.argv[1:], 'pane': os.environ.get('HERDR_PANE_ID', ''), 'no_herdr': os.environ.get('MC_NO_HERDR', '')}) + '\\n')\n"
                    "if sys.argv[1:] and sys.argv[1] == 'receipt':\n"
                    f"    with open(os.path.join({receipts_dir!r}, sys.argv[2] + '.json'), 'w', encoding='utf-8') as rf:\n"
                    "        json.dump({'result': sys.argv[3], 'summary': sys.argv[4], 'verified': 'tests', 'evidence': ['https://github.com/o/r/pull/42']}, rf)\n"
                    "    print('receipt ok')\n"
                    "elif sys.argv[1:] and sys.argv[1] == 'board':\n"
                    "    print('infra | card-1 | running')\n"
                    "else:\n"
                    "    print('ok:' + ' '.join(sys.argv[1:]))\n"
                )
            os.chmod(fake_mc, 0o755)

            srv = mc_boat.McBridgeServer(
                mc_bin=fake_mc,
                card_id="card-1",
                pane_id="wB:p99",
                receipts_dir=receipts_dir,
                max_adds=2,
            )
            port = srv.start()
            try:
                url = f"http://127.0.0.1:{port}"
                # 1. Unauthorized -> 401
                with self.assertRaises(urllib.error.HTTPError) as cm:
                    urllib.request.urlopen(urllib.request.Request(f"{url}/health", method="GET"), timeout=5)
                self.assertEqual(cm.exception.code, 401)

                # 2. Oversize payload -> 413
                big = b"x" * (mc_boat.MC_BRIDGE_MAX_BODY_BYTES + 10)
                req_big = urllib.request.Request(
                    f"{url}/v1/mc",
                    data=big,
                    headers={"Authorization": f"Bearer {srv.token}", "Content-Type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as cm:
                    urllib.request.urlopen(req_big, timeout=5)
                self.assertEqual(cm.exception.code, 413)

                # 3. Write shim + config and execute shim CLI
                shim = os.path.join(td, "mc-shim")
                cfg = os.path.join(td, "cfg.json")
                with open(shim, "w", encoding="utf-8") as f:
                    f.write(mc_boat.render_mc_bridge_shim())
                os.chmod(shim, 0o755)
                with open(cfg, "w", encoding="utf-8") as f:
                    json.dump({"url": url, "token": srv.token, "card": "card-1"}, f)
                shim_env = {**os.environ, "MC_BRIDGE_CONFIG": cfg}

                p_h = subprocess.run([shim, "--bridge-health"], capture_output=True, text=True, env=shim_env, timeout=10)
                self.assertEqual(p_h.returncode, 0, p_h.stderr)

                p_b = subprocess.run([shim, "board", "--stack", "infra"], capture_output=True, text=True, env=shim_env, timeout=10)
                self.assertEqual(p_b.returncode, 0, p_b.stderr)
                self.assertIn("infra | card-1 | running", p_b.stdout)

                # Denied command via shim
                p_deny = subprocess.run([shim, "live", "_", "http://127.0.0.1:47821/health"], capture_output=True, text=True, env=shim_env, timeout=10)
                self.assertNotEqual(p_deny.returncode, 0)
                self.assertIn("not allowed", p_deny.stderr)

                # Allowed field + receipt
                p_f = subprocess.run([shim, "field", "card-1", "l", "https://github.com/o/r/pull/42"], capture_output=True, text=True, env=shim_env, timeout=10)
                self.assertEqual(p_f.returncode, 0, p_f.stderr)
                self.assertEqual(srv.pr_url, "https://github.com/o/r/pull/42")

                p_r = subprocess.run(
                    [shim, "receipt", "card-1", "done", "verified via bridge", "--verified", "tests", "--decisions-none"],
                    capture_output=True, text=True, env=shim_env, timeout=10,
                )
                self.assertEqual(p_r.returncode, 0, p_r.stderr)
                self.assertIsNotNone(srv.receipt_filed)
                self.assertEqual(srv.receipt_filed["status"], "done")
                self.assertEqual(srv.receipt_filed["pr"], "https://github.com/o/r/pull/42")

                # Quota on mc add (max_adds=2 -> 3rd fails with 429 -> shim rc 1)
                for i in range(2):
                    pa = subprocess.run(
                        [shim, "add", f"fu-{i}", "backlog", "infra", f"follow {i}", "--why-not-fixed", "too-large: separate follow up task"],
                        capture_output=True, text=True, env=shim_env, timeout=10,
                    )
                    self.assertEqual(pa.returncode, 0, pa.stderr)
                pa3 = subprocess.run(
                    [shim, "add", "fu-3", "backlog", "infra", "follow 3", "--why-not-fixed", "too-large: separate follow up task"],
                    capture_output=True, text=True, env=shim_env, timeout=10,
                )
                self.assertNotEqual(pa3.returncode, 0)
                self.assertIn("max 2 mc add", pa3.stderr)

                # Verify HERDR_PANE_ID and MC_NO_HERDR=1 passed to host mc
                rows = [json.loads(line) for line in open(mc_log, encoding="utf-8")]
                self.assertTrue(all(r["pane"] == "wB:p99" and r["no_herdr"] == "1" for r in rows))
                self.assertIn("<REDACTED_MC_BRIDGE_TOKEN>", srv.scrub(f"leak {srv.token} here"))
            finally:
                srv.stop()

            # After stop, shim prints fallback guidance
            p_down = subprocess.run([shim, "board"], capture_output=True, text=True, env=shim_env, timeout=10)
            self.assertNotEqual(p_down.returncode, 0)
            self.assertIn("/tmp/mc-boat-receipt.json", p_down.stderr)

    def test_worker_bridge_dedup_and_require_flag(self):
        with tempfile.TemporaryDirectory() as td:
            vm_home = os.path.join(td, "vm-home")
            os.makedirs(vm_home, exist_ok=True)
            mc_log = os.path.join(td, "mc.log")
            boat_log = os.path.join(td, "boat.log")
            fake_mc = os.path.join(td, "mc")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write(
                    "#!/usr/bin/env python3\n"
                    f"import json, sys\nwith open({mc_log!r}, 'a', encoding='utf-8') as lf: lf.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                    "print('ok')\n"
                )
            os.chmod(fake_mc, 0o755)

            fake_boat = os.path.join(td, "boat")
            with open(fake_boat, "w", encoding="utf-8") as f:
                f.write(
                    "#!/usr/bin/env python3\n"
                    "import os, subprocess, sys, time\n"
                    f"vm_home = {vm_home!r}\n"
                    f"with open({boat_log!r}, 'a', encoding='utf-8') as bf: bf.write(' '.join(sys.argv[1:]) + '\\n')\n"
                    "cmd = sys.argv[1] if len(sys.argv) > 1 else ''\n"
                    "if cmd == 'new':\n"
                    "    print('{\"id\":\"bx_bridge1\"}')\n"
                    "elif cmd == 'forward':\n"
                    "    time.sleep(30)\n"
                    "elif cmd == 'stop':\n"
                    "    print('stopped')\n"
                    "elif cmd == 'ssh':\n"
                    "    script = sys.argv[-1]\n"
                    "    env = {**os.environ, 'HOME': vm_home}\n"
                    "    if 'mc-bridge/config.json' in script or '.local/bin/mc' in script or '--bridge-health' in script:\n"
                    "        r = subprocess.run(['bash', '-lc', script], input=sys.stdin.buffer.read(), env=env)\n"
                    "        sys.exit(r.returncode)\n"
                    "    if 'BOAT_OMP_VERSION=' in script:\n"
                    "        print('BOAT_OMP_VERSION=omp/19.8.6')\n"
                    "    elif 'exec omp' in script:\n"
                    "        shim = os.path.join(vm_home, '.local', 'bin', 'mc')\n"
                    "        assert subprocess.run([shim, 'field', 'card-br', 'l', 'https://github.com/o/r/pull/7'], env=env).returncode == 0\n"
                    "        assert subprocess.run([shim, 'receipt', 'card-br', 'done', 'bridge receipt ok', '--verified', 'tests', '--decisions-none'], env=env).returncode == 0\n"
                    "        print('omp done')\n"
                    "    else:\n"
                    "        print('BOAT_REPO_READY=/tmp BRANCH=ws/card-br BOAT_REUSED=0 BOAT_BASE=main')\n"
                )
            os.chmod(fake_boat, 0o755)
            fake_omp = _write_fake_omp(td)

            task = os.path.join(td, "task.md")
            auth_tar = os.path.join(td, "auth.tar.gz")
            gh_hosts = os.path.join(td, "gh.yml")
            ledger = os.path.join(td, "ledger.jsonl")
            with open(task, "w", encoding="utf-8") as f:
                f.write("# Task\n")
            with open(auth_tar, "wb") as f:
                f.write(b"fake")
            with open(gh_hosts, "w", encoding="utf-8") as f:
                f.write("github.com:\n  oauth_token: x\n")

            env = {
                **os.environ,
                "MC_SPAWN_MC": fake_mc,
                "MC_SPAWN_POST_URL": "http://127.0.0.1:1/nope",
                "MC_BOAT_HEARTBEAT_S": "0",
                "MC_SPAWN_STATE": td,
                "MC_BOAT_OMP_BIN": fake_omp,
            }
            # Mutually exclusive flags -> exit 2
            r_bad = subprocess.run(
                [mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "n", "--task", task, "--no-mc-bridge", "--require-mc-bridge"],
                capture_output=True, text=True, env=env, timeout=15,
            )
            self.assertEqual(r_bad.returncode, 2)

            # Full worker run with active bridge: receipt filed once via bridge, NOT duplicated on exit
            r = subprocess.run(
                [
                    mc_boat.WORKER_BIN,
                    "--env", "omp-public", "--name", "n", "--task", task,
                    "--card", "card-br", "--pane", "wB:pBR", "--repo-slug", "",
                    "--auth-tar", auth_tar, "--gh-hosts", gh_hosts,
                    "--boat-bin", fake_boat, "--ledger", ledger, "--require-mc-bridge",
                ],
                capture_output=True, text=True, env=env, timeout=30,
            )
            self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
            mc_calls = [json.loads(line) for line in open(mc_log, encoding="utf-8")]
            receipt_calls = [c for c in mc_calls if c and c[0] == "receipt"]
            self.assertEqual(len(receipt_calls), 1, f"expected single receipt via bridge, got: {receipt_calls}")
            self.assertEqual(receipt_calls[0][:4], ["receipt", "card-br", "done", "bridge receipt ok"])
            self.assertIn("reverse mc bridge ready on loopback port", r.stdout)
            # Verify config.json mode 0600 inside VM
            cfg_mode = os.stat(os.path.join(vm_home, ".config", "mc-bridge", "config.json")).st_mode & 0o777
            self.assertEqual(cfg_mode, 0o600)

            # Kill-switch file with --require-mc-bridge fails immediately
            with open(os.path.join(td, "boat-bridge.off"), "w", encoding="utf-8") as f:
                f.write("off\n")
            r_req = subprocess.run(
                [
                    mc_boat.WORKER_BIN,
                    "--env", "omp-public", "--name", "n2", "--task", task,
                    "--card", "card-br2", "--auth-tar", auth_tar, "--gh-hosts", gh_hosts,
                    "--boat-bin", fake_boat, "--ledger", ledger, "--require-mc-bridge",
                ],
                capture_output=True, text=True, env=env, timeout=30,
            )
            self.assertNotEqual(r_req.returncode, 0)
            self.assertIn("required but disabled", r_req.stderr)

    def test_mc_bridge_http_400_411_504(self):
        import socket
        import urllib.error
        import urllib.request
        from unittest import mock

        with tempfile.TemporaryDirectory() as td:
            slow_mc = os.path.join(td, "mc")
            with open(slow_mc, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\nimport sys, time\nif sys.argv[1:] == ['why', 'sleep']: time.sleep(5)\nprint('ok')\n")
            os.chmod(slow_mc, 0o755)
            srv = mc_boat.McBridgeServer(mc_bin=slow_mc, card_id="c-err", pane_id="wB:pE")
            port = srv.start()
            try:
                auth_hdr = {"Authorization": f"Bearer {srv.token}", "Content-Type": "application/json"}
                # 400: malformed JSON body
                req400 = urllib.request.Request(f"http://127.0.0.1:{port}/v1/mc", data=b"{not-json", headers=auth_hdr, method="POST")
                with self.assertRaises(urllib.error.HTTPError) as ctx400:
                    urllib.request.urlopen(req400, timeout=5)
                self.assertEqual(ctx400.exception.code, 400)

                # 400: non-list argv
                req400b = urllib.request.Request(f"http://127.0.0.1:{port}/v1/mc", data=b'{"argv":"board"}', headers=auth_hdr, method="POST")
                with self.assertRaises(urllib.error.HTTPError) as ctx400b:
                    urllib.request.urlopen(req400b, timeout=5)
                self.assertEqual(ctx400b.exception.code, 400)

                # 411: missing Content-Length / Transfer-Encoding: chunked via raw socket
                with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
                    raw = (
                        f"POST /v1/mc HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{port}\r\n"
                        f"Authorization: Bearer {srv.token}\r\n"
                        f"Transfer-Encoding: chunked\r\n"
                        f"Connection: close\r\n\r\n"
                        "12\r\n{\"argv\":[\"board\"]}\r\n0\r\n\r\n"
                    ).encode("ascii")
                    sock.sendall(raw)
                    resp = sock.recv(4096).decode("utf-8", errors="replace")
                self.assertTrue(resp.startswith("HTTP/1.1 411"), f"expected 411, got: {resp[:120]}")

                # 504: host mc command timeout + shim exits 124
                cfg = os.path.join(td, "cfg.json")
                shim = os.path.join(td, "mc-shim")
                with open(cfg, "w", encoding="utf-8") as f:
                    json.dump({"url": f"http://127.0.0.1:{port}", "token": srv.token, "card": "c-err"}, f)
                with open(shim, "w", encoding="utf-8") as f:
                    f.write(mc_boat.render_mc_bridge_shim())
                os.chmod(shim, 0o755)
                with mock.patch.object(mc_boat, "MC_BRIDGE_TIMEOUT_S", 0.25):
                    r504 = subprocess.run(
                        [shim, "why", "sleep"],
                        capture_output=True, text=True, timeout=10,
                        env={**os.environ, "MC_BRIDGE_CONFIG": cfg},
                    )
                self.assertEqual(r504.returncode, 124, r504.stderr)
                self.assertIn("timed out", r504.stderr.lower())
            finally:
                srv.stop()

    def test_worker_bridge_fallback_signal_teardown_and_no_clobber(self):
        import signal
        import time

        with tempfile.TemporaryDirectory() as td:
            mc_log = os.path.join(td, "mc.jsonl")
            fake_mc = os.path.join(td, "mc")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write(
                    "#!/usr/bin/env python3\n"
                    "import json, sys\n"
                    f"with open({mc_log!r}, 'a', encoding='utf-8') as out: out.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                    "print('ok')\n"
                )
            os.chmod(fake_mc, 0o755)

            task = os.path.join(td, "task.md")
            auth_tar = os.path.join(td, "auth.tar.gz")
            gh_hosts = os.path.join(td, "gh.yml")
            ledger = os.path.join(td, "ledger.jsonl")
            with open(task, "w", encoding="utf-8") as f:
                f.write("# Task\n")
            with open(auth_tar, "wb") as f:
                f.write(b"fake")
            with open(gh_hosts, "w", encoding="utf-8") as f:
                f.write("github.com:\n  oauth_token: x\n")

            fake_omp = _write_fake_omp(td)
            base_env = {
                **os.environ,
                "MC_SPAWN_MC": fake_mc,
                "MC_SPAWN_POST_URL": "http://127.0.0.1:1/nope",
                "MC_BOAT_HEARTBEAT_S": "0",
                "MC_SPAWN_STATE": td,
                "MC_BOAT_OMP_BIN": fake_omp,
            }

            # Case 1: without --require-mc-bridge, forward failure degrades to /tmp/mc-boat-receipt.json fallback
            fb_boat = os.path.join(td, "boat-fb")
            with open(fb_boat, "w", encoding="utf-8") as f:
                f.write(
                    "#!/usr/bin/env python3\n"
                    "import sys\n"
                    "cmd = sys.argv[1] if len(sys.argv) > 1 else ''\n"
                    "if cmd == 'new': print('{\"id\":\"bx_fb1\"}')\n"
                    "elif cmd == 'forward': sys.exit(1)\n"
                    "elif cmd == 'stop': print('stopped')\n"
                    "elif cmd == 'ssh':\n"
                    "    script = sys.argv[-1]\n"
                    "    if 'BOAT_OMP_VERSION=' in script:\n"
                    "        print('BOAT_OMP_VERSION=omp/19.8.6')\n"
                    "    elif 'mc-boat-receipt.json' in script and 'cat ' in script:\n"
                    "        print('{\"status\":\"done\",\"summary\":\"fallback receipt ok\",\"verified\":\"tests\"}')\n"
                    "    elif 'exec omp' in script: print('omp done')\n"
                    "    elif '--bridge-health' in script: sys.exit(1)\n"
                    "    elif 'mc-bridge' in script: sys.exit(0)\n"
                    "    else: print('BOAT_REPO_READY=/tmp BRANCH=ws/fb BOAT_REUSED=0 BOAT_BASE=main')\n"
                )
            os.chmod(fb_boat, 0o755)
            r_fb = subprocess.run(
                [
                    mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "n-fb", "--task", task,
                    "--card", "card-fb", "--repo-slug", "", "--auth-tar", auth_tar,
                    "--gh-hosts", gh_hosts, "--boat-bin", fb_boat, "--ledger", ledger,
                ],
                capture_output=True, text=True, env=base_env, timeout=30,
            )
            self.assertEqual(r_fb.returncode, 0, r_fb.stderr + r_fb.stdout)
            self.assertIn("falling back to /tmp/mc-boat-receipt.json", r_fb.stdout + r_fb.stderr)
            with open(mc_log, encoding="utf-8") as f: calls_fb = [json.loads(line) for line in f]
            rec_fb = [c for c in calls_fb if c and c[0] == "receipt" and c[1] == "card-fb"]
            self.assertEqual(len(rec_fb), 1)
            self.assertEqual(rec_fb[0][:4], ["receipt", "card-fb", "done", "fallback receipt ok"])

            # Case 2: SIGTERM stops sandbox cleanly (teardown order: bridge stopped, sandbox stopped)
            sig_log = os.path.join(td, "sig-boat.log")
            ready_flag = os.path.join(td, "sig-omp.ready")
            vm_home_sig = os.path.join(td, "vm-sig")
            os.makedirs(vm_home_sig, exist_ok=True)
            sig_boat = os.path.join(td, "boat-sig")
            with open(sig_boat, "w", encoding="utf-8") as f:
                f.write(
                    "#!/usr/bin/env python3\n"
                    "import os, subprocess, sys, time\n"
                    f"vm_home = {vm_home_sig!r}\n"
                    f"with open({sig_log!r}, 'a', encoding='utf-8') as bf: bf.write(sys.argv[1] + '\\n')\n"
                    "cmd = sys.argv[1] if len(sys.argv) > 1 else ''\n"
                    "if cmd == 'new': print('{\"id\":\"bx_sig1\"}')\n"
                    "elif cmd == 'forward': time.sleep(30)\n"
                    "elif cmd == 'stop': print('stopped')\n"
                    "elif cmd == 'ssh':\n"
                    "    script = sys.argv[-1]\n"
                    "    env = {**os.environ, 'HOME': vm_home}\n"
                    "    if 'BOAT_OMP_VERSION=' in script:\n"
                    "        print('BOAT_OMP_VERSION=omp/19.8.6')\n"
                    "    elif 'mc-bridge/config.json' in script or '.local/bin/mc' in script or '--bridge-health' in script:\n"
                    "        sys.exit(subprocess.run(['bash', '-lc', script], input=sys.stdin.buffer.read(), env=env).returncode)\n"
                    "    elif 'exec omp' in script:\n"
                    f"        open({ready_flag!r}, 'w').write('1')\n"
                    "        time.sleep(30)\n"
                    "    else: print('BOAT_REPO_READY=/tmp BRANCH=ws/sig BOAT_REUSED=0 BOAT_BASE=main')\n"
                )
            os.chmod(sig_boat, 0o755)
            proc = subprocess.Popen(
                [
                    mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "n-sig", "--task", task,
                    "--card", "card-sig", "--repo-slug", "", "--auth-tar", auth_tar,
                    "--gh-hosts", gh_hosts, "--boat-bin", sig_boat, "--ledger", ledger,
                ],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=base_env,
            )
            deadline = time.monotonic() + 15.0
            while not os.path.exists(ready_flag) and time.monotonic() < deadline:
                time.sleep(0.1)
            self.assertTrue(os.path.exists(ready_flag), "worker did not reach omp step")
            proc.send_signal(signal.SIGTERM)
            out_sig, err_sig = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 128 + signal.SIGTERM, err_sig + out_sig)
            with open(sig_log, encoding="utf-8") as f: sig_events = [line.strip() for line in f]
            self.assertIn("stop", sig_events, f"expected stop on SIGTERM, got: {sig_events}")
            self.assertIn("signal-15", out_sig)

            # Case 3: Exception after bridge already filed receipt must NOT clobber card with a failed receipt
            vm_home_nc = os.path.join(td, "vm-nc")
            os.makedirs(vm_home_nc, exist_ok=True)
            nc_boat = os.path.join(td, "boat-nc")
            with open(nc_boat, "w", encoding="utf-8") as f:
                f.write(
                    "#!/usr/bin/env python3\n"
                    "import os, subprocess, sys, time\n"
                    f"vm_home = {vm_home_nc!r}\n"
                    "cmd = sys.argv[1] if len(sys.argv) > 1 else ''\n"
                    "if cmd == 'new': print('{\"id\":\"bx_nc1\"}')\n"
                    "elif cmd == 'forward': time.sleep(30)\n"
                    "elif cmd == 'stop': print('stopped')\n"
                    "elif cmd == 'ssh':\n"
                    "    script = sys.argv[-1]\n"
                    "    env = {**os.environ, 'HOME': vm_home}\n"
                    "    if 'BOAT_OMP_VERSION=' in script:\n"
                    "        print('BOAT_OMP_VERSION=omp/19.8.6')\n"
                    "    elif 'mc-bridge/config.json' in script or '.local/bin/mc' in script or '--bridge-health' in script:\n"
                    "        sys.exit(subprocess.run(['bash', '-lc', script], input=sys.stdin.buffer.read(), env=env).returncode)\n"
                    "    elif 'exec omp' in script:\n"
                    "        shim = os.path.join(vm_home, '.local', 'bin', 'mc')\n"
                    "        assert subprocess.run([shim, 'receipt', 'card-nc', 'done', 'already done via bridge', '--verified', 'tests', '--decisions-none'], env=env).returncode == 0\n"
                    "        # Simulate post-receipt crash in ssh / fetch\n"
                    "        sys.exit(1)\n"
                    "    elif 'cat /tmp/mc-boat-receipt.json' in script:\n"
                    "        # Force timeout/error if _fetch_receipt were ever called\n"
                    "        sys.exit(1)\n"
                    "    else: print('BOAT_REPO_READY=/tmp BRANCH=ws/nc BOAT_REUSED=0 BOAT_BASE=main')\n"
                )
            os.chmod(nc_boat, 0o755)
            r_nc = subprocess.run(
                [
                    mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "n-nc", "--task", task,
                    "--card", "card-nc", "--repo-slug", "", "--auth-tar", auth_tar,
                    "--gh-hosts", gh_hosts, "--boat-bin", nc_boat, "--ledger", ledger,
                ],
                capture_output=True, text=True, env=base_env, timeout=30,
            )
            with open(mc_log, encoding="utf-8") as f: calls_nc = [json.loads(line) for line in f]
            rec_nc = [c for c in calls_nc if c and c[0] == "receipt" and c[1] == "card-nc"]
            self.assertEqual(len(rec_nc), 1, f"bridge receipt must not be clobbered: {rec_nc}")
            self.assertEqual(rec_nc[0][:4], ["receipt", "card-nc", "done", "already done via bridge"])

    def test_mc_bridge_review_hardening(self):
        import concurrent.futures
        import socket
        import urllib.error
        import urllib.request

        # 1. Blocking #1: receipt --evidence denies host local paths; allows URLs and plain text
        for bad_ev in [
            ["receipt", "c1", "done", "ok", "--evidence", "/etc/passwd"],
            ["receipt", "c1", "done", "ok", "--evidence", "~/Documents/secret.md"],
            ["receipt", "c1", "done", "ok", "--evidence", "file:///etc/hosts"],
            ["receipt", "c1", "done", "ok", "--evidence", "../secret.md"],
            ["receipt", "c1", "done", "ok", "--evidence", "see /home/user/notes.md"],
            ["receipt", "c1", "done", "ok", "--evidence=/etc/passwd"],
            ["receipt", "c1", "done", "ok", "--evidence"],
        ]:
            ok, why = mc_boat.validate_bridge_argv(bad_ev, "c1")
            self.assertFalse(ok, f"expected deny for {bad_ev}, got ok")
        for good_ev in [
            ["receipt", "c1", "done", "ok", "--evidence", "https://github.com/org/repo/pull/42"],
            ["receipt", "c1", "done", "ok", "--evidence", "commit abc1234, 21/21 tests passed"],
        ]:
            ok, why = mc_boat.validate_bridge_argv(good_ev, "c1")
            self.assertTrue(ok, f"expected allow for {good_ev}, got: {why}")

        # 2. Blocking #4: mc add positional bypass, unsafe card id, duplicate flag, empty title
        for bad_add in [
            ["add", "--why-not-fixed", "backlog", "too-large: sneaky bypass", "title"],
            ["add", "../escape", "backlog", "infra", "title", "--why-not-fixed", "too-large: valid explanation"],
            ["add", "c-new", "backlog", "--bad-area", "title", "--why-not-fixed", "too-large: valid explanation"],
            ["add", "c-new", "backlog", "infra", "--why-not-fixed", "too-large: valid explanation"],
            ["add", "c-new", "backlog", "infra", "title", "--why-not-fixed", "too-large: first one here", "--why-not-fixed", "too-large: second one here"],
        ]:
            ok, why = mc_boat.validate_bridge_argv(bad_add, "c1")
            self.assertFalse(ok, f"expected deny for {bad_add}, got ok")

        # 3. Blocking #2, #5, #6 + Host header: concurrent mc add race, fallback receipt parser, non-ASCII auth -> 401, Host -> 403
        with tempfile.TemporaryDirectory() as td:
            slow_add_mc = os.path.join(td, "mc")
            with open(slow_add_mc, "w", encoding="utf-8") as f:
                f.write(
                    "#!/usr/bin/env python3\n"
                    "import sys, time\n"
                    "if sys.argv[1] == 'add': time.sleep(0.15)\n"
                    "print('ok')\n"
                )
            os.chmod(slow_add_mc, 0o755)
            srv = mc_boat.McBridgeServer(mc_bin=slow_add_mc, card_id="c1", pane_id="wB:pR", max_adds=2, max_concurrency=4)
            port = srv.start()
            try:
                # Concurrent 4 `mc add` requests with max_adds=2 -> strictly 2 succeed (200), 2 rejected (429)
                def do_add(n: int) -> int:
                    body = json.dumps({"argv": ["add", f"sub-{n}", "backlog", "infra", f"Title {n}", "--why-not-fixed", "too-large: concurrent quota test"]}).encode()
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/v1/mc",
                        data=body,
                        headers={"Authorization": f"Bearer {srv.token}", "Content-Type": "application/json"},
                        method="POST",
                    )
                    try:
                        with urllib.request.urlopen(req, timeout=5) as r:
                            return r.status
                    except urllib.error.HTTPError as e:
                        return e.code

                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                    codes = list(pool.map(do_add, range(4)))
                self.assertEqual(codes.count(200), 2, f"expected exactly 2 adds allowed, got: {codes}")
                self.assertEqual(codes.count(429), 2, f"expected exactly 2 adds throttled, got: {codes}")

                # Blocking #6: non-ASCII Authorization header -> clean 401 (no server TypeError crash)
                with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
                    raw = (
                        f"GET /health HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{port}\r\n"
                        f"Authorization: Bearer "
                    ).encode("ascii") + b"\xff\xfeabc\r\nConnection: close\r\n\r\n"
                    sock.sendall(raw)
                    resp = sock.recv(4096).decode("utf-8", errors="replace")
                self.assertTrue(resp.startswith("HTTP/1.1 401"), f"expected 401 on non-ASCII auth, got: {resp[:120]}")

                # Defense-in-depth Host header check -> 403
                with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
                    raw = (
                        f"GET /health HTTP/1.1\r\n"
                        f"Host: evil.example.com\r\n"
                        f"Authorization: Bearer {srv.token}\r\n"
                        f"Connection: close\r\n\r\n"
                    ).encode("ascii")
                    sock.sendall(raw)
                    resp = sock.recv(4096).decode("utf-8", errors="replace")
                self.assertTrue(resp.startswith("HTTP/1.1 403"), f"expected 403 on bad Host, got: {resp[:120]}")

                # Blocking #5: fallback summary parser handles flags before summary and clearing field l -
                body_rec = json.dumps({"argv": ["receipt", "c1", "done", "--verified", "tests", "--evidence", "https://github.com/o/r/pull/99", "shipped", "cleanly"]}).encode()
                req_rec = urllib.request.Request(
                    f"http://127.0.0.1:{port}/v1/mc",
                    data=body_rec,
                    headers={"Authorization": f"Bearer {srv.token}", "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_rec, timeout=5) as r:
                    self.assertEqual(r.status, 200)
                rf = srv.receipt_filed
                self.assertIsNotNone(rf)
                self.assertEqual(rf["summary"], "shipped cleanly")
                self.assertEqual(rf["verified"], "tests")
                self.assertEqual(srv.pr_url, "https://github.com/o/r/pull/99")

                # Clearing l with '-' clears srv.pr_url
                body_clr = json.dumps({"argv": ["field", "c1", "l", "-"]}).encode()
                req_clr = urllib.request.Request(
                    f"http://127.0.0.1:{port}/v1/mc",
                    data=body_clr,
                    headers={"Authorization": f"Bearer {srv.token}", "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_clr, timeout=5) as r:
                    self.assertEqual(r.status, 200)
                self.assertEqual(srv.pr_url, "")
            finally:
                srv.stop()


class TestLaneAutoGroupSwitch(unittest.TestCase):
    """Card lane-auto-group-switch (owner 2026-11-26, msg 1450000001140850688): subscription lanes pause only when
    every account is drained. The Antigravity lane switches quota group by itself; the Boat Claude lane re-reads
    usage and lifts a pause that no exhausted account supports."""

    CL, GEM = "antigravity-cli/claude-opus-5-5", "antigravity-cli/gemini-4-neon"
    NOW = 1_800_000_000_000

    def _ag(self, td):
        ag = _load_script("mc-autogrind")
        ag.log = lambda *_: None
        self.alerts = []
        ag.SP.wall_alert = lambda text, *a, **k: self.alerts.append(text)
        ag.NEON_PAUSE = os.path.join(td, "neon-lane.json")
        ag.BOAT_OFF = os.path.join(td, "boat.off")
        return ag

    @staticmethod
    def _pool(threep, reset=0):
        """mc_agquota.fetch_pool() shape: the usage endpoint reports only the Claude and GPT group (2026-11)."""
        return [{"key": "3p", "name": "Claude and GPT models", "buckets": [
            {"id": "3p-weekly", "bucketId": "weekly", "window": "pool", "remaining": threep, "resetMs": reset,
             "disabled": False}]}]

    def test_group_exhausted_switches_both_exhausted_pauses_reset_returns(self):
        with tempfile.TemporaryDirectory() as td:
            ag = self._ag(td)
            conf = dict(ag.DEFAULTS, neonModel=self.GEM, neonModels=[self.CL, self.GEM])
            probes = []

            def probe_ok(m):
                probes.append(m)
                return True, "ok"

            reset = self.NOW + 3 * 86_400_000
            # 1) The 3p group is used up on every pool account: the lane moves to Gemini, stays open, no alert.
            ok, why, _ = ag.neon_lane_pick(conf, False, probe=probe_ok, now_ms=self.NOW,
                                           quota=lambda: self._pool(0.0, reset))
            self.assertTrue(ok, why)
            self.assertEqual(conf["neonModel"], self.GEM)
            self.assertEqual(probes, [self.GEM])
            self.assertEqual(self.alerts, [])
            # A cached (dry) pick in a later run keeps Gemini without any call; mc-spawn reads the same state.
            c2 = dict(conf, neonModel=self.CL)
            ok, _, flags = ag.neon_lane_pick(c2, True, probe=lambda m: 1 / 0, now_ms=self.NOW + 60_000,
                                             quota=lambda: 1 / 0)
            self.assertEqual((ok, c2["neonModel"], flags), (True, self.GEM, set()))
            self.assertEqual(ag.mc_agquota.active_model(conf["neonModels"], ag.SP._json(ag.NEON_PAUSE, {}),
                                                        self.NOW + 60_000), self.GEM)
            # 2) Gemini runs out too: the lane closes until the first group comes back, with ONE alert.
            t2 = self.NOW + 20 * 60_000
            ok, why, _ = ag.neon_lane_pick(conf, False, probe=lambda m: (False, "429 RESOURCE_EXHAUSTED quota"),
                                           now_ms=t2, quota=lambda: self._pool(0.0, reset))
            self.assertFalse(ok, why)
            self.assertEqual(len(self.alerts), 1, self.alerts)
            self.assertIn("every quota group of the lane is used up or unavailable", self.alerts[0])
            # 3) A dry pick while Gemini is back marks the paused Claude group for a recheck (run() then rechecks).
            t3 = t2 + 61 * 60_000
            ok, _, flags = ag.neon_lane_pick(conf, True, now_ms=t3)
            self.assertTrue(ok)
            self.assertEqual(conf["neonModel"], self.GEM)
            self.assertIn(f"recheck:{self.CL}", flags)
            # run()'s recheck: only the due model is checked for real. Still used up -> Gemini is not probed (lazy).
            probes.clear()
            ok, _, flags = ag.neon_lane_pick(conf, True, probe=probe_ok, now_ms=t3,
                                             quota=lambda: self._pool(0.0, reset), real={self.CL})
            self.assertEqual((ok, conf["neonModel"], probes, "stale" in flags), (True, self.GEM, [], True))
            # 4) A later recheck sees quota on a pool account again (reset or refill): the lane goes back to Claude.
            t4 = t3 + 16 * 60_000
            ok, why, _ = ag.neon_lane_pick(conf, True, probe=probe_ok, now_ms=t4,
                                           quota=lambda: self._pool(0.9, reset), real={self.CL})
            self.assertTrue(ok, why)
            self.assertEqual(conf["neonModel"], self.CL)
            self.assertEqual(probes, [self.CL])
            self.assertEqual(len(self.alerts), 1)  # a group switch never alerts

    def test_single_model_lane_unchanged(self):
        """Without neonModels the lane runs one model, and its group pause still closes the lane (one alert)."""
        with tempfile.TemporaryDirectory() as td:
            ag = self._ag(td)
            conf = dict(ag.DEFAULTS, neonModel=self.CL, neonModels=None)
            ok, why, _ = ag.neon_lane_pick(conf, False, probe=lambda m: 1 / 0, now_ms=self.NOW,
                                           quota=lambda: self._pool(0.0, self.NOW + 3600_000))
            self.assertFalse(ok)
            self.assertTrue(why.startswith("paused: "), why)
            self.assertEqual(len(self.alerts), 1)

    def test_mc_spawn_follows_active_group(self):
        sp = _load_script("mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            sp.AUTOGRIND_CONFIG = os.path.join(td, "autogrind.json")
            sp.NEON_LANE = os.path.join(td, "neon-lane.json")
            with open(sp.AUTOGRIND_CONFIG, "w") as f:
                json.dump({"neonModel": self.GEM, "neonModels": [self.CL, self.GEM]}, f)
            self.assertEqual(sp.neon_conf()["neonModel"], self.CL)  # both groups open: Claude
            import mc_agquota
            with open(sp.NEON_LANE, "w") as f:
                json.dump(mc_agquota.with_pause({}, "3p", sp._now_ms() + 3600_000, "3p-weekly used up", 0), f)
            conf = sp.neon_conf()
            self.assertEqual(conf["neonModel"], self.GEM)  # 3p used up: Gemini, no config edit
            self.assertEqual(sp.lane_of(self.CL, conf), "neon")  # a job on the other lane model keeps a lane slot
            self.assertEqual(sp.lane_of("antigravity-cli/gpt-oss-120b-medium", conf), "neon")
            # A queued row saved while Claude had quota starts on Gemini; an explicit Gemini start stays.
            self.assertEqual(sp.lane_model(self.CL, "off", td, conf), (None, self.GEM))
            self.assertEqual(sp.lane_model(self.GEM, "off", td, conf), (None, self.GEM))
            self.assertEqual(sp.lane_model(None, "off", td, conf), (None, self.GEM))  # rig slot, unified priority model
            # Direct starts and queue drains: the lane is open while one group has quota, closed when both are paused.
            self.assertFalse(sp.lane_paused("neon"))
            st = json.load(open(sp.NEON_LANE))
            with open(sp.NEON_LANE, "w") as f:
                json.dump(mc_agquota.with_pause(st, "gemini", sp._now_ms() + 600_000, "gemini used up", 0), f)
            self.assertTrue(sp.lane_paused("neon"))
            self.assertFalse(sp.lane_paused("neon", now_ms=sp._now_ms() + 700_000))  # Gemini reset passed
            self.assertFalse(sp.lane_paused("claude"))

    def test_refresh_wait_holds_claude_boat_starts_until_the_login_is_usable(self):
        """Card fix-boat-refresh-wait-phantom-starts: after a worker recorded a refresh wait, no Claude Boat start
        happens while the login still needs the refresh, also after the pause time, a limit pause or a lift."""
        claude = "anthropic/claude-opus-5-6"
        sp = _load_script("mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            ag = self._ag(td)
            ag.HOME = td
            prof = os.path.join(td, ".omp", "profiles", mc_boat.BOAT_CLAUDE_PROFILE, "agent")
            os.makedirs(prof)
            open(os.path.join(prof, "agent.db"), "w").close()
            with mock.patch.object(mc_boat, "BOAT_CLAUDE_LANE", os.path.join(td, "boat-claude-lane.json")):
                now = sp._now_ms()
                one = dict(ag.DEFAULTS, neonModel=claude, neonModels=None)
                two = dict(ag.DEFAULTS, neonModel=claude, neonModels=[claude, self.GEM])
                with mock.patch.object(mc_boat, "claude_refresh_blocked", side_effect=AssertionError("login read")):
                    self.assertTrue(ag.neon_lane_pick(dict(one), True, now_ms=now)[0])  # no record: login untouched
                    self.assertIsNone(sp.boat_claude_wait(claude))
                # The worker's pause ran out a minute ago, but the login is still blocked.
                mc_boat.pause_boat_claude(now - 60_000, "refresh-wait: busy", now - 16 * 60_000)
                with mock.patch.object(mc_boat, "claude_refresh_blocked", return_value="token still in use"):
                    ok, why, _ = ag.neon_lane_pick(dict(one), True, now_ms=now)
                    self.assertFalse(ok)
                    self.assertIn("refresh-wait: token still in use", why)
                    self.assertIn("token still in use", sp.boat_claude_wait(claude))
                    self.assertIsNone(sp.boat_claude_wait(self.GEM))  # a non-Claude model needs no token
                    self.assertIsNone(sp.boat_claude_wait(None))  # a rig start
                    ok, why, _ = ag.neon_lane_pick(two, True, now_ms=now)  # the other lane model still starts
                    self.assertTrue(ok, why)
                    self.assertEqual(two["neonModel"], self.GEM)
                    # A running limit pause, a lift and a rejected refresh-wait write all keep the record.
                    mc_boat.pause_boat_claude(now + 3600_000, "limit: 429", now)
                    self.assertIsNotNone(sp.boat_claude_wait(claude))
                    mc_boat.boat_claude_unpause(now + 1, "usage recheck")
                    self.assertIsNotNone(sp.boat_claude_wait(claude))
                    os.remove(mc_boat.BOAT_CLAUDE_LANE)
                    mc_boat.pause_boat_claude(now + 3600_000, "limit: 429", now)
                    self.assertFalse(mc_boat.pause_boat_claude(now + 900_000, "refresh-wait: busy", now))
                    self.assertIsNotNone(sp.boat_claude_wait(claude))
                    self.assertTrue(json.load(open(mc_boat.BOAT_CLAUDE_LANE))["why"].startswith("limit:"))
                with mock.patch.object(mc_boat, "claude_refresh_blocked", return_value=None):
                    self.assertTrue(ag.neon_lane_pick(dict(one), True, now_ms=now)[0])
                    self.assertIsNone(sp.boat_claude_wait(claude))
                # One sandbox lifetime later the record no longer reads the login.
                with mock.patch.object(mc_boat, "claude_refresh_blocked", side_effect=AssertionError("login read")):
                    self.assertIsNone(mc_boat.boat_claude_refresh_wait(now + 6 * 3600_000))
                # A quota read with a usable account must not lift a running refresh-wait pause.
                os.remove(mc_boat.BOAT_CLAUDE_LANE)
                mc_boat.pause_boat_claude(now + 600_000, "refresh-wait: busy", now)
                ok, why = ag.boat_claude_lane_open({"boatClaudeModel": claude}, now + 1, dry_run=False,
                                                   usage=lambda _m: ((3, 3, None), "ok"))
                self.assertFalse(ok, why)

    def test_refresh_wait_queues_direct_and_queued_claude_boat_starts(self):
        claude = "anthropic/claude-opus-5-6"
        sp = _load_script("mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            conf = {"neonModel": claude, "neonModels": [claude]}
            tfile = os.path.join(td, "task.md")
            with open(tfile, "w", encoding="utf-8") as f:
                f.write("Flow: full\n\n## Acceptance check\n- ok\n")
            row = {"id": "q1", "card": "c1", "stack": "vertex", "cwd": td, "task": tfile, "boat": "auto",
                   "model": claude, "label": "c1", "workspace": "wB"}
            sp.QUEUE = os.path.join(td, "queued.jsonl")
            with open(sp.QUEUE, "w", encoding="utf-8") as f:
                f.write(json.dumps(row) + "\n")
            sp.neon_conf = lambda *a: conf
            sp.lane_model = lambda *a, **k: (claude, claude)  # a Boat-routable card
            sp.lane_paused = lambda lane: False
            sp.stack_caps = lambda: {"vertex": 2}
            sp.panes = lambda: []
            sp.card_list = lambda: [{"id": "c1", "s": "planned", "stack": "vertex", "risk": "code"}]
            sp.reservations = lambda stack=None, skip_qid=None: []
            sp.live_slots = lambda stack, ps, cs, why=None: {}
            sp.slots_lock = lambda: contextlib.nullcontext()
            sp.tab_cap = lambda ws, ps=None: None
            sp.queued_claims_held = lambda r, c, p: None
            sp.maint_pause = lambda: None
            sp.boat_tabs = lambda: set()

            def run():
                out = io.StringIO()
                args = argparse.Namespace(card="c1", model=claude, boat="auto", cwd=td, label="c1", task=tfile, failure_note=None, fresh_attempt=False,
                                          keep_tests=False, no_worktree=False, prior_branch=None, queue_alerted=False,
                                          queue_spilled_from=None,
                                          queue_id=None, queue_attempts=0, queue_ts=0, dry_run=True, stack="vertex", handoff=False,
                                          slug=None, base=None, allow_low_disk=False, boat_only=False, rig_need=None, mac_overflow=None)
                with contextlib.redirect_stdout(out):
                    sp.read_jsonl = lambda p: []  # the direct start: nothing queued yet
                    rc = sp.cap_check(args, "vertex", "wB", repo_cwd=td, task_text="Flow: full\n")
                    sp.read_jsonl = lambda p: [row] if p == sp.QUEUE else []
                    sp.drain_queue(dry_run=True)
                return rc, out.getvalue()

            with mock.patch.object(mc_boat, "BOAT_CLAUDE_LANE", os.path.join(td, "boat-claude-lane.json")):
                mc_boat.pause_boat_claude(sp._now_ms() + 600_000, "refresh-wait: busy", sp._now_ms())
                with mock.patch.object(mc_boat, "claude_refresh_blocked", return_value="token still in use"):
                    rc, out = run()
                self.assertIsNotNone(rc)  # queued, not started
                self.assertIn("waits: Boat Claude refresh-wait: token still in use", out)
                self.assertNotIn("DRY would start queued c1", out)
                with mock.patch.object(mc_boat, "claude_refresh_blocked", return_value=None):
                    rc, out = run()
                self.assertIsNone(rc, out)
                self.assertIn("DRY would start queued c1", out)
                # A Claude model outside neonModels counts in the rig lane, and still waits (no "no cap" start).
                other = "anthropic/claude-fable-5-2"
                sp.lane_model = lambda *a, **k: (other, other)
                sp.stack_caps = lambda: {}
                sp.own_ci_slot = lambda *a, **k: True
                with mock.patch.object(mc_boat, "claude_refresh_blocked", return_value="token still in use"):
                    rc, out = run()
                self.assertIsNotNone(rc, out)

    def test_queue_message_names_the_refresh_wait_not_a_cap_of_0(self):
        """Card fm-spawn-queue-wait-reason: note "stack vertex is at its cap of 0 live jobs" during a refresh wait."""
        claude = "anthropic/claude-opus-5-6"
        sp = _load_script("mc-spawn")
        mc_calls, logs = [], []
        with tempfile.TemporaryDirectory() as td:
            sp.QUEUE = os.path.join(td, "queued.jsonl")
            sp.neon_conf = lambda *a: {"neonModel": claude, "neonModels": [claude]}
            sp.lane_model = lambda *a, **k: (claude, claude)
            sp.lane_paused = lambda lane: False
            sp.panes = lambda: []
            sp.card_list = lambda: [{"id": "c1", "s": "planned", "stack": "vertex"}]
            sp.reservations = lambda stack=None, skip_qid=None: []
            sp.live_slots = lambda stack, ps, cs, why=None: {}
            sp.slots_lock = lambda: contextlib.nullcontext()
            sp.boat_tabs = lambda: set()
            sp.dev_freeze = lambda: None
            sp.maint_pause = lambda: None
            sp.queued_claims_held = lambda r, c, p: None
            sp.log = logs.append
            sp.run = lambda a, **k: mc_calls.append(a) or subprocess.CompletedProcess(a, 0, "", "")
            args = argparse.Namespace(card="c1", model=claude, boat="auto", cwd=td, label="c1", task=os.path.join(td, "t.md"),
                                      failure_note=None, fresh_attempt=False, keep_tests=False, no_worktree=False, prior_branch=None,
                                      queue_alerted=False, queue_spilled_from=None, queue_id=None, queue_attempts=0, queue_ts=1,
                                      dry_run=False, stack="vertex", handoff=False, slug=None, base=None, allow_low_disk=False,
                                      boat_only=False, rig_need=None, mac_overflow=None)
            out, err, drained = io.StringIO(), io.StringIO(), io.StringIO()
            busy = "refresh needed but 2 Boat Claude sandbox(es) still use the token; waiting for them to end"
            with mock.patch.object(mc_boat, "BOAT_CLAUDE_LANE", os.path.join(td, "boat-claude-lane.json")), \
                    mock.patch.object(mc_boat, "claude_refresh_blocked", return_value=busy):
                mc_boat.pause_boat_claude(sp._now_ms() + 600_000, "refresh-wait: busy", sp._now_ms())
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    self.assertEqual(sp.report_queued(args, sp.cap_check(args, "vertex", "wB", repo_cwd=td, task_text="x")), 6)
                with contextlib.redirect_stdout(drained):
                    sp.drain_queue(dry_run=True)
        note = next(a[4] for a in mc_calls if a[1:4] == ["set", "c1", "planned"])
        self.assertTrue(note.startswith("📥 Queued by mc-spawn: Boat Claude waits for its token refresh (running Boat Claude "
                                        "jobs still use the old token); position 1. mc-tick starts it when that wait ends"), note)
        self.assertIn(f"queued: Boat Claude refresh-wait: {busy}. Position 1", err.getvalue())
        self.assertEqual(json.loads(out.getvalue())["hold"]["why"], f"Boat Claude refresh-wait: {busy}")
        # queue_ts=1: the entry is old, so the drain alerts; the wait ends by itself (no "fix the Boat route" advice)
        self.assertRegex(drained.getvalue(), r"`c1` has waited [\d.]+ h: Boat Claude refresh-wait: .*mc-tick starts it when that wait ends")
        for text in (note, err.getvalue(), drained.getvalue(), *logs):
            self.assertNotRegex(text, r"at its cap|cap of 0|Close finished|Fix the Boat route")

    def test_lane_hold_names_every_paused_group_and_its_note_trips_no_autogrind_rule(self):
        """Card fm-spawn-queue-wait-reason: raw pause reasons hold words that autogrind reads as a hold of the card."""
        import datetime
        import mc_agquota
        sp, ag = _load_script("mc-spawn"), _load_script("mc-autogrind")
        with tempfile.TemporaryDirectory() as td:
            task = os.path.join(td, "t.md")
            with open(task, "w", encoding="utf-8") as f:
                f.write("Flow: full\n\n## Acceptance check\n- the footer shows the version\n")
            now = sp._now_ms()
            sp.NEON_LANE = os.path.join(td, "neon-lane.json")

            def hold(pauses, conf=None):
                conf = conf or {"neonModel": self.GEM, "neonModels": [self.CL, self.GEM]}
                sp.neon_conf = lambda *a: conf
                st = {}
                for group, days, why in pauses:
                    st = mc_agquota.with_pause(st, group, now + days * 86400_000, why, now)
                with open(sp.NEON_LANE, "w", encoding="utf-8") as f:
                    json.dump(st, f)
                return sp.lane_hold("vertex", "neon", None, True)

            def held(text):
                c = {"id": "footer-version", "t": "Show the version in the footer", "s": "planned", "stack": "meta-dev",
                     "task": task, "n": text}
                return ag.skip_reason(c, {"byId": {c["id"]: c}, "holds": {}, "cfg": dict(ag.DEFAULTS), "now": now,
                                          "today": datetime.date.today(), "stack": "meta-dev", "taskText": open(task).read()})

            self.assertIsNone(held("a plain note"))  # the control card starts, so a hold below comes from the note
            self.assertIn("paused", held("📥 Queued by mc-spawn: the Boat lane is paused until 14:05"))
            limit, probe, off = "Antigravity 3p-weekly quota used up", "probe failed: login required, sign in with the API key", \
                "ag-disabled: temporarily disabled for violation of terms of service"
            cases = [
                (hold([("3p", 3, limit), ("gemini", 5, limit)]), "is closed: usage limit reached; planned"),
                (hold([("3p", 3, probe), ("gemini", 5, limit)]), "is closed: the last model check failed and usage limit reached; planned"),
                (hold([("3p", 3, off), ("gemini", 3, off)]), "is closed: the Antigravity account is disabled; planned"),
                (hold([("all", 3, "owner paused it until 2027-01-31")]), "is closed: the reason is in mc-spawn.log; planned"),
                (hold([("anthropic", 3, "every Anthropic account used up (3)")], {"neonModel": "anthropic/claude-opus-5-6"}),
                 "is closed: usage limit reached; planned"),
                (sp.lane_hold("vertex", "neon", "Boat Claude refresh-wait: token still in use"), "waits for its token refresh"),
                (sp.lane_hold("vertex", "neon"), "has no slots for stack vertex in the settings"),
            ]
            for h, want in cases:
                with self.subTest(want):
                    self.assertIn(want, h["note"])
                    self.assertIsNone(held(f"📥 Queued by mc-spawn: {h['note']}; position 1. mc-tick starts it when {h['ends']} (queue /s/q.jsonl)."))
            mixed = cases[1][0]["why"]
            self.assertIn(f"3p: {probe}; gemini: {limit}", mixed)  # the log keeps every recorded reason
            self.assertIn(datetime.datetime.fromtimestamp((now + 3 * 86400_000) / 1000).strftime("%m-%d %H:%M"), mixed)  # opens first
            for far in (400, 10 ** 9, 10 ** 22):  # a typed "forever" value must not raise: it would stop the whole drain
                h = hold([("all", far, limit)])
                self.assertIn("planned opening more than a year away", h["note"])
                self.assertIsNone(held(f"📥 Queued by mc-spawn: {h['note']}; position 1."))
            secret = "sk-ant-" + "a" * 40
            self.assertNotIn(secret, hold([("all", 1, f"api_key={secret}\nline two")])["why"])

    def test_boat_claude_lane_pauses_only_while_every_account_is_used_up(self):
        with tempfile.TemporaryDirectory() as td:
            ag = self._ag(td)
            old = mc_boat.BOAT_CLAUDE_LANE
            mc_boat.BOAT_CLAUDE_LANE = lane = os.path.join(td, "boat-claude-lane.json")
            ag.HOME = td
            prof = os.path.join(td, ".omp", "profiles", mc_boat.BOAT_CLAUDE_PROFILE, "agent")
            os.makedirs(prof)
            open(os.path.join(prof, "agent.db"), "w").close()
            calls = []

            def usage(result):
                def f(model):
                    calls.append(model)
                    return result, "ok"
                return f

            try:
                conf = dict(ag.DEFAULTS, boatClaudeModel="anthropic/claude-opus-5-5")
                mc_boat.pause_boat_claude(self.NOW + 3600_000, "429 rate_limit_error", self.NOW)
                # A dry run never reads usage; the pause stands.
                self.assertFalse(ag.boat_claude_lane_open(conf, self.NOW + 1, usage=usage((1, 1, None)))[0])
                self.assertEqual(calls, [])
                # A real run sees a usable account: the short rate-limit pause is lifted.
                ok, why = ag.boat_claude_lane_open(conf, self.NOW + 2, dry_run=False, usage=usage((1, 1, None)))
                self.assertTrue(ok, why)
                self.assertTrue(mc_boat.boat_claude_open(self.NOW + 3)[0])
                # Every account used up: the pause stays and moves to the real reset; the recheck is throttled.
                mc_boat.pause_boat_claude(self.NOW + 3600_000, "usage limit reached", self.NOW + 10)
                calls.clear()
                t = self.NOW + 20 * 60_000
                reset = self.NOW + 5 * 3600_000
                self.assertFalse(ag.boat_claude_lane_open(conf, t, dry_run=False, usage=usage((0, 1, reset)))[0])
                self.assertEqual(json.load(open(lane))["pausedUntilMs"], reset + 2 * 60_000)
                self.assertFalse(ag.boat_claude_lane_open(conf, t + 60_000, dry_run=False,
                                                          usage=usage((1, 1, None)))[0])
                self.assertEqual(len(calls), 1)
            finally:
                mc_boat.BOAT_CLAUDE_LANE = old

    def test_pause_expiry_returns_to_claude(self):
        """The 3p pause simply runs out: the next real pick probes Claude (its own probe is stale) and uses it."""
        with tempfile.TemporaryDirectory() as td:
            ag = self._ag(td)
            import mc_agquota
            ag._write_json(ag.NEON_PAUSE, mc_agquota.with_ok(
                mc_agquota.with_pause({}, "3p", self.NOW, "3p-weekly used up", 0), self.NOW - 60_000, "gemini"))
            conf = dict(ag.DEFAULTS, neonModel=self.GEM, neonModels=[self.CL, self.GEM])
            ok, _, flags = ag.neon_lane_pick(conf, True, now_ms=self.NOW - 1)
            self.assertEqual((ok, conf["neonModel"]), (True, self.GEM))  # before the reset: Gemini (cached ok)
            ok, _, flags = ag.neon_lane_pick(conf, True, now_ms=self.NOW + 1)
            self.assertEqual((ok, conf["neonModel"], "stale" in flags), (True, self.CL, True))
            probes = []
            ok, why, _ = ag.neon_lane_pick(conf, False, probe=lambda m: (probes.append(m) or (True, "ok")),
                                           now_ms=self.NOW + 1, quota=lambda: self._pool(0.7))
            self.assertEqual((ok, conf["neonModel"], probes), (True, self.CL, [self.CL]), why)

    def test_boat_claude_recheck_guards(self):
        """Login pauses are never lifted by usage; a lift keeps the recheck throttle; a pause written during the
        usage read stays; some accounts usable (1 of 2) is enough to lift."""
        with tempfile.TemporaryDirectory() as td:
            ag = self._ag(td)
            old = mc_boat.BOAT_CLAUDE_LANE
            mc_boat.BOAT_CLAUDE_LANE = lane = os.path.join(td, "boat-claude-lane.json")
            ag.HOME = td
            prof = os.path.join(td, ".omp", "profiles", mc_boat.BOAT_CLAUDE_PROFILE, "agent")
            os.makedirs(prof)
            open(os.path.join(prof, "agent.db"), "w").close()
            calls = []

            def usage(model):
                calls.append(model)
                return (1, 2, None), "ok"

            conf = dict(ag.DEFAULTS, boatClaudeModel="anthropic/claude-opus-5-5")
            try:
                mc_boat.pause_boat_claude(self.NOW + 3600_000, "login: refresh needed", self.NOW)
                self.assertFalse(ag.boat_claude_lane_open(conf, self.NOW + 1, dry_run=False, usage=usage)[0])
                self.assertEqual(calls, [])
                os.remove(lane)
                mc_boat.pause_boat_claude(self.NOW + 3600_000, "429 rate_limit_error", self.NOW)
                self.assertTrue(ag.boat_claude_lane_open(conf, self.NOW + 2, dry_run=False, usage=usage)[0])
                self.assertEqual(len(calls), 1)  # 1 of 2 accounts usable: lifted
                self.assertFalse(mc_boat.pause_boat_claude(self.NOW + 3600_000, "429 again", self.NOW + 3))  # quiet
                self.assertFalse(ag.boat_claude_lane_open(conf, self.NOW + 4, dry_run=False, usage=usage)[0])
                self.assertEqual(len(calls), 1)  # throttled: the lift kept recheckMs
                seen = json.load(open(lane))
                mc_boat.pause_boat_claude(self.NOW + 7200_000, "usage limit reached", self.NOW + 5)  # during the read
                self.assertFalse(mc_boat.boat_claude_unpause(self.NOW + 6, "x", seen=seen))
                self.assertFalse(mc_boat.boat_claude_open(self.NOW + 7)[0])
            finally:
                mc_boat.BOAT_CLAUDE_LANE = old

    def test_auto_boat_off_clears_when_any_lane_group_has_quota(self):
        with tempfile.TemporaryDirectory() as td:
            ag = self._ag(td)
            open(ag.BOAT_OFF, "w").write(f"{mc_boat.AUTO_QUOTA_TOKEN} {self.NOW + 3600_000} quota\n")
            conf = dict(ag.DEFAULTS, neonModel=self.CL, neonModels=[self.CL, self.GEM])
            probes = []
            self.assertTrue(ag.clear_auto_boat_off(self.NOW, conf, quota=lambda: self._pool(0.0, self.NOW + 86_400_000),
                                                   probe=lambda m: (probes.append(m) or (True, "ok"))))
            self.assertFalse(os.path.exists(ag.BOAT_OFF))
            self.assertEqual(probes, [self.GEM])  # 3p used up per the pool: Gemini decided
            st = ag.SP._json(ag.NEON_PAUSE, {})
            self.assertEqual(ag.mc_agquota.active_model(conf["neonModels"], st, self.NOW), self.GEM)

    def test_claude_pool_state_and_refresh_guard(self):
        lim = lambda label, status, reset=0: {"label": label, "status": status,  # noqa: E731
                                              "window": {"resetsAt": reset}}
        doc = {"reports": [{"provider": "anthropic", "limits": [lim("Claude 7 Day", "ok"),
                                                                 lim("Claude 7 Day (Fable)", "exhausted", 9)]}]}
        self.assertEqual(mc_boat.claude_pool_state(doc, "anthropic/claude-opus-5-5"), (1, 1, None))
        self.assertEqual(mc_boat.claude_pool_state(doc, "anthropic/claude-fable-5-2"), (0, 1, 9))
        self.assertIsNone(mc_boat.claude_pool_state({"reports": []}, ""))
        # `omp usage` refreshes an expired token, and a refresh revokes the token a live sandbox holds: skip it.
        with tempfile.TemporaryDirectory() as td:
            ledger = os.path.join(td, "boat-sandboxes.jsonl")
            with open(ledger, "w") as f:
                f.write(json.dumps({"event": "started", "sandbox": "sb1", "model": "anthropic/claude-opus-5-5",
                                    "tsMs": self.NOW}) + "\n")
            ran = []

            def run(argv, **kw):
                ran.append(argv[3])
                out = json.dumps({"credentials": [{"provider": "anthropic", "credential": {"expires": self.NOW}}]}) \
                    if argv[3] == "auth" else json.dumps(doc)
                return subprocess.CompletedProcess(argv, 0, out, "")

            old = mc_boat.STATE
            mc_boat.STATE = td
            try:
                got, why = mc_boat.boat_claude_usage("anthropic/claude-opus-5-5", now_ms=self.NOW, run=run,
                                                     ledger=ledger)
                self.assertIsNone(got)
                self.assertIn("near expiry", why)
                self.assertEqual(ran, ["auth"])
                got, why = mc_boat.boat_claude_usage("anthropic/claude-opus-5-5", now_ms=self.NOW, run=run,
                                                     ledger=os.path.join(td, "none.jsonl"))
                self.assertEqual((got, why), ((1, 1, None), "ok"))
            finally:
                mc_boat.STATE = old


class TestBootGateAndThirdPartyUpstreamRouting(unittest.TestCase):
    """Card boat-skip-bootgate-upstream: keep bootGate/rig-hardware cards and third-party upstream GitHub repos local."""

    def test_bootgate_card_stays_local_auto_and_explicit(self):
        vrepo = "/home/u/Github/trading/vertex-research-public"
        card = {"id": "gpu-unlock-2", "bootGate": "a8a7c891-934c-416e-886b-bc9681d664e4"}
        self.assertEqual(mc_boat.local_only_reason(card=card), "card bootGate")
        self.assertEqual(mc_boat.local_only_reason(card={"id": "c-true", "bootGate": True}), "card bootGate")
        for mode in ("auto", "base", "omp-public"):
            env, why = mc_boat.explain_boat_route(
                mode, vrepo, repo_remote="https://github.com/owner/vertex-research-public.git",
                off_flag="", card=card, generic_env="base",
            )
            self.assertEqual((env, why), (None, "card bootGate"))
        for val in (None, "", "   ", False):
            self.assertIsNone(mc_boat.local_only_reason(card={"id": "c-ok", "bootGate": val}))

    def test_rig_hardware_and_boot_patterns(self):
        self.assertIn("boot/autostart", mc_boat.rig_bound_reason("Check ~/.config/autostart/gpu-unlock-check.desktop") or "")
        self.assertIn("boot/autostart", mc_boat.rig_bound_reason("gpu-unlock 2.0.0; verify at next boot") or "")
        self.assertIn("boot/autostart", mc_boat.rig_bound_reason("Waits for the next rig boot") or "")
        for cmd in ("nvidia-settings", "lspci -nn", "lsusb", "dkms status", "modprobe nvidia"):
            self.assertIn("GPU", mc_boat.rig_bound_reason(f"Run `{cmd}` on the host") or "")
        self.assertIsNone(mc_boat.rig_bound_reason("Out of scope: verify at next boot\nNever run lspci\n"))
        self.assertIsNone(mc_boat.rig_bound_reason("Fix mc_boat.py so bootGate cards stay local\n"))

    def test_third_party_upstream_github_repos_stay_local(self):
        for remote in (
            "https://github.com/Zagitta/gpu-unlock.git",
            "git@github.com:virattt/ai-hedge-fund.git",
            "https://github.com/SpatiaOS/Procedura",
        ):
            for mode in ("auto", "base", "omp-public"):
                env, why = mc_boat.explain_boat_route(
                    mode, "/home/u/Github/tools/gpu-unlock", repo_remote=remote, off_flag="", generic_env="base",
                )
                self.assertIsNone(env, msg=f"{mode} {remote} -> {env} ({why})")
                self.assertIn("third-party upstream GitHub repo", why)

    def test_bare_basename_and_local_path_collisions_do_not_bypass_owner_guard(self):
        env, why = mc_boat.explain_boat_route(
            "auto", "/home/u/Github/tools/vertex-research-public",
            repo_remote="https://github.com/otheruser/vertex-research-public.git",
            off_flag="", generic_env="base",
        )
        self.assertIsNone(env)
        self.assertIn("third-party upstream GitHub repo", why)
        env, why = mc_boat.explain_boat_route(
            "auto", "/home/u/Github/tools/vertex-research-public",
            repo_remote="https://github.com/ExampleOrgAI/vertex-research-public.git",
            off_flag="", generic_env="base",
        )
        self.assertIsNone(env)
        self.assertIn("private org", why)
        env, why = mc_boat.explain_boat_route(
            "auto", "/tmp/x", repo_remote="https://github.com/example-org/os.git",
            off_flag="", generic_env="base",
        )
        self.assertIsNone(env)
        self.assertIn("third-party upstream GitHub repo", why)

    def test_exampleorg_repos_route_to_github_under_the_new_org_name(self):
        """Card boat-exampleorg-stale-gitlab: the org is ExampleOrgAltAI now; anyone can register the old name ExampleOrgAI."""
        def route(mode, slug):
            return mc_boat.explain_boat_route(mode, "/tmp/x", repo_remote=f"https://github.com/{slug}.git",
                                              off_flag="", generic_env="base")

        for slug in ("ExampleOrgAltAI/example-org-os", "ExampleOrgAltAI/docs", "exampleorgaltai/example-org-OS"):
            self.assertEqual(route("auto", slug)[0], "omp-exampleorg", msg=slug)
            self.assertEqual(route("omp-exampleorg", slug)[0], "omp-exampleorg", msg=slug)
            for env_bad in ("base", "omp-public"):
                self.assertIsNone(route(env_bad, slug)[0], msg=f"{env_bad} {slug}")
        # The old name, and org repos without a map entry, get no Boat env, also not the org's own one.
        for slug in ("ExampleOrgAI/example-org-os", "ExampleOrgAI/docs", "ExampleOrgAI/other", "ExampleOrgAltAI/other"):
            for mode in ("auto", "base", "omp-public", "omp-exampleorg"):
                env, why = route(mode, slug)
                self.assertIsNone(env, msg=f"{mode} {slug}")
                self.assertIn("private org", why)
        # A repo named docs in another account never gets the Example Org env.
        self.assertEqual(route("auto", "owner/docs")[0], "base")
        self.assertIsNone(route("auto", "someone/docs")[0])
        self.assertIsNone(route("omp-exampleorg", "owner/docs")[0])

    def test_gitlab_copy_of_a_github_repo_never_routes_to_boat(self):
        """Card boat-exampleorg-stale-gitlab: jobs cloned a GitLab copy that was 923 commits behind GitHub."""
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n")

            def route(mode, remote, cwd=td):
                return mc_boat.explain_boat_route(mode, cwd, repo_remote=remote, off_flag="", cloud_dir=td,
                                                  generic_env="base", gitlab_flag=flag)

            login = "u:p"  # not inside the address: the public export scan would read it as an email address
            for path, github in (("ExampleOrgAI/example-org-os", "ExampleOrgAltAI/example-org-os"), ("ExampleOrgAI/docs", "ExampleOrgAltAI/docs")):
                for remote in (f"gitlab-rig:{path}.git", f"gitlab-rig:{path.lower()}", f"http://127.0.0.1:8080/{path}.git",
                               f"git@gitlab-rig:{path}.git", f"ssh://git@gitlab-rig/{path}.git",
                               f"ssh://git@omarchy-rig:2222/{path}.git", f"http://u:p@127.0.0.1:8080/{path}.git",
                               f"ssh://git@omarchy-rig.x.ts.net:2222/{path}.git",
                               f"https://omarchy-rig.x.ts.net:8446/{path}.git", f"https://{login}@rig.x.ts.net:8446/{path}.git"):
                    for mode in ("auto", "base", "omp-exampleorg", mc_boat.EXAMPLEORG_GITLAB_ENV):
                        env, why = route(mode, remote, "/home/u/Github/example-org/os")
                        self.assertIsNone(env, msg=f"{mode} {remote}")
                        self.assertIn(f"GitHub {github}", why)
            # Another Example Org GitLab repo keeps its own env.
            self.assertEqual(route("auto", "gitlab-rig:ExampleOrgAI/private-app.git")[0], mc_boat.EXAMPLEORG_GITLAB_ENV)

    def test_owner_and_private_org_env_isolation_and_custom_map(self):
        env, why = mc_boat.explain_boat_route(
            "auto", "/tmp/x", repo_remote="https://github.com/owner/my-tool.git",
            off_flag="", generic_env="base",
        )
        self.assertEqual(env, "base")
        self.assertIn("default Boat env base", why)
        for mode in ("auto", "base", "omp-public"):
            env, why = mc_boat.explain_boat_route(
                mode, "/tmp/x", repo_remote="git@github.com:ExampleOrgAI/other.git",
                off_flag="", generic_env="base",
            )
            self.assertIsNone(env, msg=f"{mode} should refuse unmapped ExampleOrgAI repo")
            self.assertIn("private org", why)
        # Allowlisted owner repos must never run inside a private-org Boat env (symmetric credential isolation).
        env, why = mc_boat.explain_boat_route(
            "omp-exampleorg", "/tmp/x", repo_remote="https://github.com/owner/my-tool.git",
            off_flag="", generic_env="base",
        )
        self.assertIsNone(env)
        self.assertIn("private-org Boat env", why)
        custom = {"Zagitta/gpu-unlock": "omp-gpu"}
        env, _ = mc_boat.explain_boat_route(
            "auto", "/tmp/x", repo_remote="https://github.com/Zagitta/gpu-unlock.git",
            env_map=custom, off_flag="", generic_env="base",
        )
        self.assertEqual(env, "omp-gpu")
        env, _ = mc_boat.explain_boat_route(
            "base", "/tmp/x", repo_remote="https://github.com/Zagitta/gpu-unlock.git",
            env_map=custom, off_flag="", generic_env="base",
        )
        self.assertIsNone(env)

    def test_github_slug_refusal_reason_validation(self):
        self.assertIsNone(mc_boat.github_slug_refusal_reason(""))
        self.assertIsNone(mc_boat.github_slug_refusal_reason("owner/my-tool", env_name="base"))
        for bad in ("noslash", "owner/", "/repo", "owner/../Zagitta/gpu-unlock", "owner/a/b", "owner/foo.git"):
            why = mc_boat.github_slug_refusal_reason(bad, env_name="base")
            self.assertIsNotNone(why, msg=f"expected refusal for {bad!r}")
            self.assertIn("invalid GitHub repo slug", why)

    def test_worker_refuses_third_party_slug_before_boat_new_and_pins_pr_repo(self):
        bw = _load_script("mc-boat-worker")
        script = bw._build_repo_setup_script(
            work_dir="/home/user/work/r", repo_slug="owner/gpu-unlock",
            base_branch="main", branch="ws/c1", context_md="# ctx\n",
        )
        self.assertIn("gh pr create --repo %s --base %s", script)
        self.assertIn("owner/gpu-unlock", script)
        with tempfile.TemporaryDirectory() as td:
            task = os.path.join(td, "task.md")
            open(task, "w").write("Flow: short\n## Acceptance check\n- ok\n")
            calls_log = os.path.join(td, "boat.jsonl")
            mc_log = os.path.join(td, "mc.jsonl")
            fake_boat = os.path.join(td, "fake-boat")
            open(fake_boat, "w").write(f"#!/usr/bin/env python3\nimport json,sys\nopen({calls_log!r},'a').write(json.dumps(sys.argv[1:])+'\\n')\n")
            fake_mc = os.path.join(td, "fake-mc")
            open(fake_mc, "w").write(f"#!/usr/bin/env python3\nimport json,sys\nopen({mc_log!r},'a').write(json.dumps(sys.argv[1:])+'\\n')\n")
            os.chmod(fake_boat, 0o755)
            os.chmod(fake_mc, 0o755)
            env = dict(os.environ, MC_SPAWN_MC=fake_mc, MC_BOAT_HEARTBEAT_S="0")
            r_dry = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "base", "--name", "t", "--task", task,
                 "--card", "gpu-unlock-2", "--repo-slug", "Zagitta/gpu-unlock", "--boat-bin", fake_boat, "--dry-run"],
                capture_output=True, text=True, env=env, timeout=20,
            )
            self.assertEqual(r_dry.returncode, 2)
            self.assertIn("REFUSED:", r_dry.stderr)
            self.assertFalse(os.path.exists(calls_log))
            self.assertFalse(os.path.exists(mc_log))
            r_live = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "base", "--name", "t", "--task", task,
                 "--card", "gpu-unlock-2", "--repo-slug", "Zagitta/gpu-unlock", "--boat-bin", fake_boat],
                capture_output=True, text=True, env=env, timeout=20,
            )
            self.assertEqual(r_live.returncode, 2)
            self.assertIn("REFUSED:", r_live.stderr)
            self.assertFalse(os.path.exists(calls_log))
            mc_calls = [json.loads(x) for x in open(mc_log)]
            self.assertEqual(mc_calls[0][:3], ["receipt", "gpu-unlock-2", "blocked"])
            for env_bad in ("base", "omp-public"):
                r_bad = subprocess.run(
                    [sys.executable, mc_boat.WORKER_BIN, "--env", env_bad, "--name", "t", "--task", task,
                     "--repo-slug", "ExampleOrgAI/other", "--boat-bin", fake_boat, "--dry-run"],
                    capture_output=True, text=True, env=env, timeout=20,
                )
                self.assertEqual(r_bad.returncode, 2)
            r_ok = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-exampleorg", "--name", "t", "--task", task,
                 "--repo-slug", "ExampleOrgAltAI/docs", "--boat-bin", fake_boat, "--dry-run"],
                capture_output=True, text=True, env=env, timeout=20,
            )
            self.assertEqual(r_ok.returncode, 0, msg=r_ok.stderr)
            self.assertEqual(json.loads(r_ok.stdout)["repo_slug"], "ExampleOrgAltAI/docs")
            # Card boat-exampleorg-stale-gitlab: a saved start command cannot clone the GitLab copy.
            r_copy = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-exampleorg-gl", "--name", "t", "--task", task,
                 "--gitlab-project", "ExampleOrgAI/example-org-os", "--boat-bin", fake_boat, "--dry-run"],
                capture_output=True, text=True, env=env, timeout=20,
            )
            self.assertEqual(r_copy.returncode, 2)
            self.assertIn("GitHub ExampleOrgAltAI/example-org-os", r_copy.stderr)
            # Allowlisted owner repo refused on private-org env omp-exampleorg.
            r_cross = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-exampleorg", "--name", "t", "--task", task,
                 "--repo-slug", "owner/my-tool", "--boat-bin", fake_boat, "--dry-run"],
                capture_output=True, text=True, env=env, timeout=20,
            )
            self.assertEqual(r_cross.returncode, 2)
            # Whitespace-padded repo-slug is stripped before validation and dry-run output.
            r_ws = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "base", "--name", "t", "--task", task,
                 "--repo-slug", "  owner/my-tool  ", "--boat-bin", fake_boat, "--dry-run"],
                capture_output=True, text=True, env=env, timeout=20,
            )
            self.assertEqual(r_ws.returncode, 0, msg=r_ws.stderr)
            self.assertEqual(json.loads(r_ws.stdout)["repo_slug"], "owner/my-tool")
            r_gl = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "base", "--name", "t", "--task", task,
                 "--gitlab-project", "othergrp/tunnel-e2e", "--boat-bin", fake_boat, "--dry-run"],
                capture_output=True, text=True, env=env, timeout=20,
            )
            self.assertEqual(r_gl.returncode, 0, msg=r_gl.stderr)

    def test_lane_model_and_autogrind_boat_routable_respect_bootgate_and_third_party(self):
        sp = _load_script("mc-spawn")
        ag = _load_script("mc-autogrind")
        sp._ENV_CACHE.clear()
        conf = {"neonModel": "antigravity-cli/gemini-4-neon", "boatClaudeModel": "anthropic/claude-opus-5-5"}
        orig_off = mc_boat.BOAT_OFF_FLAG
        mc_boat.BOAT_OFF_FLAG = "/nonexistent/boat.off"
        try:
            with tempfile.TemporaryDirectory() as td:
                own_repo = os.path.join(td, "my-tool")
                third_repo = os.path.join(td, "gpu-unlock")
                for p, url in ((own_repo, "https://github.com/owner/my-tool.git"),
                               (third_repo, "https://github.com/Zagitta/gpu-unlock.git")):
                    os.makedirs(p)
                    subprocess.run(["git", "init", "-q", p], check=True)
                    subprocess.run(["git", "-C", p, "remote", "add", "origin", url], check=True)
                boot_card = {"id": "c-boot", "bootGate": "a8a7c891"}
                self.assertEqual(
                    sp.lane_model("anthropic/claude-opus-5-5", "auto", own_repo, conf, card=boot_card, card_id="c-boot"),
                    (None, "anthropic/claude-opus-5-5"),
                )
                self.assertEqual(
                    sp.lane_model("anthropic/claude-opus-5-5", "auto", own_repo, conf, card={"id": "c-ok"}, card_id="c-ok"),
                    ("anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5"),
                )
                self.assertEqual(
                    sp.lane_model("anthropic/claude-opus-5-5", "auto", third_repo, conf, card={"id": "c-3p"}, card_id="c-3p"),
                    (None, "anthropic/claude-opus-5-5"),
                )
                with unittest.mock.patch.object(ag, "repo_choice", return_value=(own_repo, "card")):
                    self.assertFalse(ag._boat_routable(boot_card, "infra", "", "auto"))
                    self.assertTrue(ag._boat_routable({"id": "c-ok"}, "infra", "", "auto"))
                with unittest.mock.patch.object(ag, "repo_choice", return_value=(third_repo, "card")):
                    self.assertFalse(ag._boat_routable({"id": "c-3p"}, "infra", "", "auto"))
        finally:
            mc_boat.BOAT_OFF_FLAG = orig_off
class TestAutogrindBoatFallbackGuard(unittest.TestCase):
    """Card autogrind-boat-claude-fallback-guard: Boat-full rig Claude fallback, _boat_policy parity, and --dry-run guards."""

    def test_pick_boat_card_falls_back_to_rig_claude_when_boat_lanes_full(self):
        ag = _load_script("mc-autogrind")
        code_card = {
            "id": "c-code", "s": "planned", "t": "Fix chart layout in dashboard",
            "n": "Update chart width handling in src/chart.ts and verify with unit tests.",
            "risk": "code", "area": "meta-dev",
        }
        review_card = {
            "id": "c-rev", "s": "planned", "t": "EGM review of plan in vertex-research-public",
            "n": "Run EGM review on docs/plan.md and resolve all findings before merge.",
            "risk": "code", "area": "meta-dev",
        }
        base_ctx = {
            "byId": {"c-code": code_card, "c-rev": review_card},
            "holds": set(),
            "cfg": dict(ag.DEFAULTS),
            "now": 1_760_000_000_000,
            "recent": {},
            "freeze": None,
            "queued": set(),
            "budget": 5,
            "stackOf": lambda c: "meta-dev",
            "stale": lambda c: [],
            "tries": {},
            "progress": {},
            "receipts": {},
            "repo": lambda c, st, txt: ("/home/u/Github/trading/vertex-research-public", "named"),
            "boatOk": lambda c, st, txt: True,
        }
        # Both Boat lanes have 0 free (e.g. Neon open and full or neon_cap == 0, Boat Claude full/closed):
        # Boat-routable card falls back to idle rig Claude slot.
        ctx_full = {**base_ctx, "lanes": {"meta-dev": {"neon": 0, "boatclaude": 0, "claude": 1}}}
        starts, skipped = ag.pick([code_card], ctx_full, {"meta-dev": 1})
        self.assertEqual([c["id"] for c, _ in starts], ["c-code"])
        self.assertEqual(ctx_full["laneOf"]["c-code"], "claude")
        self.assertEqual(skipped, [])

        # Boat-first priority preserved when Boat lanes have free slots.
        ctx_boat = {**base_ctx, "lanes": {"meta-dev": {"neon": 1, "boatclaude": 1, "claude": 2}}}
        starts2, _ = ag.pick([code_card, review_card], ctx_boat, {"meta-dev": 4})
        self.assertEqual(ctx_boat["laneOf"]["c-code"], "neon")
        self.assertEqual(ctx_boat["laneOf"]["c-rev"], "boatclaude")
        self.assertEqual([c["id"] for c, _ in starts2], ["c-code", "c-rev"])

    def test_claude_only_cards_never_route_to_boat_neon(self):
        ag = _load_script("mc-autogrind")
        sp = _load_script("mc-spawn")
        eval_card = {
            "id": "c-eval", "s": "planned",
            "t": "Vertex: remove stale ', retired' from openbb_status MCP tool description and re-run semantic-layer evals",
            "n": "Update tool description and run semantic-layer evals.",
            "risk": "code", "area": "meta-dev",
        }
        pinned_card = {
            "id": "c-pin", "s": "planned", "t": "Fix chart layout in dashboard",
            "n": "Update chart layout in src/chart.ts and verify with unit tests.",
            "risk": "code", "lane": "claude", "area": "meta-dev",
        }
        base_ctx = {
            "byId": {"c-eval": eval_card, "c-pin": pinned_card},
            "holds": set(),
            "cfg": dict(ag.DEFAULTS),
            "now": 1_760_000_000_000,
            "recent": {},
            "freeze": None,
            "queued": set(),
            "budget": 5,
            "stackOf": lambda c: "meta-dev",
            "stale": lambda c: [],
            "tries": {},
            "progress": {},
            "receipts": {},
            "repo": lambda c, st, txt: ("/home/u/Github/trading/vertex-research-public", "named"),
            "boatOk": lambda c, st, txt: True,
        }
        # Owner 2026-12-01 (card boat-unified-model-priority): no provider pinning; both cards use the unified Boat lane.
        ctx_rig = {**base_ctx, "lanes": {"meta-dev": {"neon": 2, "boatclaude": 0, "claude": 1}}}
        starts_rig, _ = ag.pick([eval_card, pinned_card], ctx_rig, {"meta-dev": 3})
        self.assertEqual([c["id"] for c, _ in starts_rig], ["c-eval", "c-pin"])
        self.assertEqual(ctx_rig["laneOf"]["c-eval"], "neon")
        self.assertEqual(ctx_rig["laneOf"]["c-pin"], "neon")

        ctx_wait = {**base_ctx, "lanes": {"meta-dev": {"neon": 2, "boatclaude": 0, "claude": 0}}}
        starts_wait, _ = ag.pick([eval_card], ctx_wait, {"meta-dev": 2})
        self.assertEqual([c["id"] for c, _ in starts_wait], ["c-eval"])
        self.assertEqual(ctx_wait["laneOf"]["c-eval"], "neon")

        # mc-spawn lane_model: Claude-only card never maps to neonModel.
        conf = {
            "neonModel": "antigravity-cli/gemini-4-neon",
            "boatClaudeModel": "anthropic/claude-opus-5-5",
            "boatClaudeCaps": {"vertex": 6},
            "boatClaudeDefaultCap": 0,
        }
        sp._ENV_CACHE.clear()
        with unittest.mock.patch.object(mc_boat, "resolve_boat_env", return_value="omp-public"), \
             unittest.mock.patch.object(mc_boat, "local_only_reason", return_value=None), \
             unittest.mock.patch.object(mc_boat, "rig_bound_reason", return_value=None), \
             unittest.mock.patch.object(os.path, "isfile", return_value=True), \
             tempfile.TemporaryDirectory() as td:
            lane_file = os.path.join(td, "boat-claude-lane.json")
            # Exercise real mc_boat.boat_claude_open (unmocked) so signature mismatches cannot hide behind mocks.
            with unittest.mock.patch.object(mc_boat, "BOAT_CLAUDE_LANE", lane_file):
                # Missing lane pause file => Boat Claude open.
                # Owner 2026-12-01 (card boat-unified-model-priority): unified priority selects neonModel on Boat.
                self.assertEqual(
                    sp.lane_model(None, "auto", "/tmp/repo", conf, card=eval_card, stack="vertex"),
                    ("antigravity-cli/gemini-4-neon", "antigravity-cli/gemini-4-neon"),
                )
                self.assertEqual(
                    sp.lane_model(None, "auto", "/tmp/repo", conf, card=eval_card, stack="meta-dev"),
                    ("antigravity-cli/gemini-4-neon", "antigravity-cli/gemini-4-neon"),
                )
                # Explicit non-Boat-Claude model stays on rig Claude (never silently upgraded or sent to Neon).
                self.assertEqual(
                    sp.lane_model("anthropic/claude-sonnet-4-6", "auto", "/tmp/repo", conf, card=eval_card, stack="vertex"),
                    ("anthropic/claude-sonnet-4-6", "anthropic/claude-sonnet-4-6"),
                )
                # Owner 2026-12-01 (card boat-unified-model-priority): no provider pinning; explicit Neon stays Neon.
                self.assertEqual(
                    sp.lane_model("antigravity-cli/gemini-4-neon", "auto", "/tmp/repo", conf, card=eval_card, stack="vertex"),
                    ("antigravity-cli/gemini-4-neon", "antigravity-cli/gemini-4-neon"),
                )
                self.assertEqual(
                    sp.lane_model("antigravity-cli/gemini-4-neon", "auto", "/tmp/repo", conf, card=eval_card, stack="meta-dev"),
                    ("antigravity-cli/gemini-4-neon", "antigravity-cli/gemini-4-neon"),
                )
            # Normal code card still routes to neonModel.
            code_card = {"id": "c-code", "t": "Fix chart layout", "risk": "code"}
            self.assertEqual(
                sp.lane_model(None, "auto", "/tmp/repo", conf, card=code_card),
                ("antigravity-cli/gemini-4-neon", "antigravity-cli/gemini-4-neon"),
            )
    def test_boat_policy_and_boat_routable_env_parity(self):
        ag = _load_script("mc-autogrind")
        orig_off = mc_boat.BOAT_OFF_FLAG
        mc_boat.BOAT_OFF_FLAG = "/nonexistent/boat.off"
        try:
            with unittest.mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("MC_BOAT_MODE", None)
                os.environ.pop("MC_RIG_NEED", None)
                mode, need, warn = ag._boat_policy({"id": "c1", "boat": "off"}, None)
                self.assertEqual((mode, need), ("auto", None))
                self.assertIn("WARNING", warn or "")

                mode2, need2, warn2 = ag._boat_policy({"id": "c2", "boat": "off", "rigNeed": "GPU"}, None)
                self.assertEqual((mode2, need2, warn2), ("off", "GPU", None))

            with unittest.mock.patch.dict(os.environ, {"MC_RIG_NEED": "GPU"}, clear=False):
                os.environ.pop("MC_BOAT_MODE", None)
                with unittest.mock.patch.object(
                    ag, "repo_choice", return_value=("/home/u/Github/trading/vertex-research-public", "named")
                ):
                    self.assertFalse(ag._boat_routable({"id": "c3"}, "meta-dev", "", "off"))

            with unittest.mock.patch.dict(os.environ, {"MC_BOAT_MODE": ""}, clear=False):
                os.environ.pop("MC_RIG_NEED", None)
                mode3, need3, warn3 = ag._boat_policy({"id": "c4", "rigNeed": "GPU"}, None)
                self.assertEqual((mode3, need3, warn3), ("auto", "GPU", None))

            with unittest.mock.patch.dict(os.environ, {"MC_BOAT_MODE": "   "}, clear=False):
                os.environ.pop("MC_RIG_NEED", None)
                mode4, need4, warn4 = ag._boat_policy({"id": "c5", "boat": "   ", "rigNeed": "GPU"}, "  ")
                self.assertEqual((mode4, need4, warn4), ("auto", "GPU", None))
        finally:
            mc_boat.BOAT_OFF_FLAG = orig_off

    def _run_autogrind_hermetic(
        self,
        ag,
        td,
        cards,
        *,
        dry_run,
        args_boat="auto",
        lane_map=None,
        receipts=None,
        lanes_free=None,
        nopen=True,
        bopen=False,
        env_overrides=None,
        confs=None,
    ):
        state_dir = os.path.join(td, "state")
        mcdir = os.path.join(td, "mc")
        os.makedirs(state_dir, exist_ok=True)
        os.makedirs(os.path.join(mcdir, "tasks"), exist_ok=True)
        for c in cards:
            tp = os.path.join(mcdir, "tasks", f"{c['id']}-task.md")
            with open(tp, "w", encoding="utf-8") as f:
                f.write("Flow: short\nRisk: code\n\n## Acceptance check\n- ok\n")
            c["task"] = tp
        launched = []
        mc_cmds = []

        def fake_launch(card, stack, cwd, brief, is_dry, ws=None, boat=None, model=None, reuse_wt=None, rig_need=None,
                        boat_only=False):
            launched.append({"card": card["id"], "boat": boat, "rig_need": rig_need, "model": model, "brief": brief,
                             "boat_only": boat_only})
            return True, "ok"

        def fake_subproc(cmd, *a, **k):
            mc_cmds.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, "", "")

        def fake_free_slots(_cards, _conf, _panes, lanes_out=None, _nopen=True, _bopen=True, receipts=None):
            if confs is not None:
                confs.append(_conf)
            slot_spec = dict(lanes_free or {"claude": 1, "neon": 1, "boatclaude": 0})
            if lanes_out is not None:
                lanes_out["meta-dev"] = slot_spec
            return {"meta-dev": sum(slot_spec.values())}, {"meta-dev": "0/1"}

        def fake_pick(_cards, ctx, _free):
            for cid, ln in (lane_map or {}).items():
                ctx.setdefault("laneOf", {})[cid] = ln
            return [(c, "meta-dev") for c in _cards], []

        log_path = os.path.join(state_dir, "autogrind.log")
        patches = [
            unittest.mock.patch.object(ag, "MCDIR", mcdir),
            unittest.mock.patch.object(ag, "STATE", state_dir),
            unittest.mock.patch.object(ag, "RUN_LOCK", os.path.join(state_dir, "run.lock")),
            unittest.mock.patch.object(ag, "OFF_FLAG", os.path.join(state_dir, "autogrind.off")),
            unittest.mock.patch.object(ag, "LEDGER", os.path.join(state_dir, "ledger.jsonl")),
            unittest.mock.patch.object(ag, "STATUS", os.path.join(state_dir, "status.json")),
            unittest.mock.patch.object(ag, "LOG", log_path),
            unittest.mock.patch.object(ag, "SKIPHEAL", os.path.join(state_dir, "skipheal.json")),
            unittest.mock.patch.object(ag, "STARVE", os.path.join(state_dir, "starve.json")),
            unittest.mock.patch.object(ag, "write_gates", lambda *a, **k: None),
            unittest.mock.patch.object(ag, "clear_auto_boat_off", lambda *a, **k: False),
            unittest.mock.patch.object(ag, "quota_watch", lambda *a, **k: False),
            unittest.mock.patch.object(ag, "cfg", return_value={**ag.DEFAULTS, "neonModel": "n/neon", "boatClaudeModel": ""}),
            unittest.mock.patch.object(ag, "neon_lane_pick", return_value=(nopen, "ok" if nopen else "closed", set())),
            unittest.mock.patch.object(ag, "boat_claude_lane_open", return_value=(bopen, "ok" if bopen else "closed")),
            unittest.mock.patch.object(ag, "confirm_started", return_value=[]),
            unittest.mock.patch.object(ag, "holds", return_value=set()),
            unittest.mock.patch.object(ag, "probes", return_value={}),
            unittest.mock.patch.object(ag, "stale_findings", return_value=[]),
            unittest.mock.patch.object(ag, "receipts_map", return_value=receipts or {}),
            unittest.mock.patch.object(ag, "usage_high", return_value=(False, "ok")),
            unittest.mock.patch.object(ag, "repo_choice", return_value=("/home/u/Github/trading/vertex-research-public", "named")),
            unittest.mock.patch.object(ag, "launch", side_effect=fake_launch),
            unittest.mock.patch.object(ag, "free_slots", side_effect=fake_free_slots),
            unittest.mock.patch.object(ag.SP, "maint_pause", return_value=None),
            unittest.mock.patch.object(ag.SP, "dev_freeze", return_value=None),
            unittest.mock.patch.object(ag.SP, "card_list", return_value=cards),
            unittest.mock.patch.object(ag.SP, "card_stack", return_value="meta-dev"),
            unittest.mock.patch.object(ag.SP, "panes", return_value=[]),
            unittest.mock.patch.object(ag.SP, "read_jsonl", return_value=[]),
            unittest.mock.patch.object(ag.SP, "tab_cap", return_value=None),
            unittest.mock.patch.object(ag.SP, "_now_ms", return_value=1_760_000_000_000),
            unittest.mock.patch.object(mc_boat, "BOAT_OFF_FLAG", "/nonexistent/boat.off"),
            unittest.mock.patch("subprocess.run", side_effect=fake_subproc),
        ]
        if lane_map is not None:
            patches.append(unittest.mock.patch.object(ag, "pick", side_effect=fake_pick))
        buf = io.StringIO()
        with contextlib.ExitStack() as es:
            es.enter_context(unittest.mock.patch.dict(os.environ, {}, clear=False))
            os.environ.pop("MC_BOAT_MODE", None)
            os.environ.pop("MC_RIG_NEED", None)
            for k, v in (env_overrides or {}).items():
                os.environ[k] = v
            for p in patches:
                es.enter_context(p)
            with unittest.mock.patch("sys.stdout", buf):
                ag.run(argparse.Namespace(dry_run=dry_run, report=False, explain=False, boat=args_boat))
        log_text = open(log_path, encoding="utf-8").read() if os.path.exists(log_path) else ""
        return buf.getvalue(), launched, mc_cmds, log_text

    def test_run_limits_mac_starts_by_free_memory(self):
        """Card mac-ram-gate: Boat and rig are full, 3 Mac jobs hold a slot. The reading holds 2 more jobs, or none."""
        ag = _load_script("mc-autogrind")
        gb = 1024 * 1024
        for tmp_gb, want in ((6 + 4 * ag.mc_mac.GROW_TMP_GB, 2), (6, None)):
            with self.subTest(tmp_gb=tmp_gb), tempfile.TemporaryDirectory() as td, \
                    mock.patch.object(ag.mc_mac, "MAC_HEALTH_STATE", os.path.join(td, "health.json")), \
                    mock.patch.object(ag.mc_mac, "MAC_LEDGER", os.path.join(td, "mac-jobs.jsonl")), \
                    mock.patch.object(ag.mc_mac, "MAC_OFF_FLAG", os.path.join(td, "off")), \
                    mock.patch.object(ag.mc_mac, "_ssh_probe_mac",
                                      lambda *_: (True, "ok", f"tmp-kb={tmp_gb * gb}\nmem-kb={99 * gb}\n")), \
                    mock.patch.object(ag.SP, "live_lane_counts", return_value={"claude": 1, "neon": 1, "mac": 3}):
                confs = []
                card = {"id": "c-mac", "s": "planned", "t": "Fix parser", "risk": "code"}
                _, _, _, log_text = self._run_autogrind_hermetic(
                    ag, td, [card], dry_run=False, lane_map={}, confs=confs,
                    lanes_free={"claude": 0, "neon": 0, "boatclaude": 0},
                    env_overrides={"MC_MAC_OVERFLOW": "auto", "MC_MAC_MAX_JOBS": ""},
                )
            self.assertEqual(confs[-1]["macOverflowMax"], 64)
            self.assertEqual(confs[-1].get("_macRoom"), want)
            self.assertEqual("free space in /tmp is 6.0 GB" in log_text, want is None)

    def test_run_normalizes_bare_boat_off_and_receipt_fallback(self):
        ag = _load_script("mc-autogrind")
        with tempfile.TemporaryDirectory() as td:
            # 1) Bare boat="off" without rigNeed on neon lane normalizes to "auto" and logs warning.
            c_bare = {"id": "c-bare", "s": "planned", "t": "Fix parser", "risk": "code", "boat": "off"}
            _, launched, _, log_text = self._run_autogrind_hermetic(
                ag, td, [c_bare], dry_run=False, lane_map={"c-bare": "neon"},
            )
            self.assertEqual(len(launched), 1)
            self.assertEqual(launched[0]["boat"], "auto")
            self.assertIn("WARNING --boat off names no rig need", log_text)

        with tempfile.TemporaryDirectory() as td:
            # 2) Bare boat="off" + Boat-fallback receipt enters fallback block, sets boat=off + rigNeed, and persists them.
            c_fb = {"id": "c-fb", "s": "planned", "t": "Fix sandbox", "risk": "code", "boat": "off"}
            rec = {"c-fb": {"result": "blocked", "summary": "Boat sandbox cannot reach 127.0.0.1:47821", "tsMs": 1_760_000_000_000 - 20 * 60_000}}
            _, launched2, mc_cmds2, _ = self._run_autogrind_hermetic(
                ag, td, [c_fb], dry_run=False, lane_map={"c-fb": "claude"}, receipts=rec,
            )
            self.assertEqual(len(launched2), 1)
            self.assertEqual(launched2[0]["boat"], "off")
            self.assertTrue(str(launched2[0]["rig_need"]).startswith("Boat fallback: "))
            self.assertTrue(any(cmd[-4:] == ["field", "c-fb", "boat", "off"] for cmd in mc_cmds2))
            self.assertTrue(
                any(len(cmd) >= 5 and cmd[-4:-1] == ["field", "c-fb", "rigNeed"] and str(cmd[-1]).startswith("Boat fallback: ") for cmd in mc_cmds2)
            )

        with tempfile.TemporaryDirectory() as td:
            # 3) boat="off" with valid rigNeed="GPU" stays off and preserves rigNeed.
            c_gpu = {"id": "c-gpu", "s": "planned", "t": "Benchmark GPU", "risk": "code", "boat": "off", "rigNeed": "GPU"}
            _, launched3, _, _ = self._run_autogrind_hermetic(
                ag, td, [c_gpu], dry_run=False, lane_map={"c-gpu": "claude"},
            )
            self.assertEqual(len(launched3), 1)
            self.assertEqual(launched3[0]["boat"], "off")
            self.assertEqual(launched3[0]["rig_need"], "GPU")

        with tempfile.TemporaryDirectory() as td:
            # 4) Boat-routable card with Neon open+full and Boat Claude closed uses idle rig Claude locally.
            c_full = {"id": "c-full", "s": "planned", "t": "Fix chart", "risk": "code"}
            _, launched4, _, log4 = self._run_autogrind_hermetic(
                ag, td, [c_full], dry_run=False,
                lanes_free={"claude": 1, "neon": 0, "boatclaude": 0}, nopen=True, bopen=False,
            )
            self.assertEqual(len(launched4), 1)
            self.assertEqual(launched4[0]["boat"], "off")
            self.assertEqual(launched4[0]["rig_need"], "Boat fallback: Boat lanes full or closed; rig Claude lane")
            self.assertIn("Boat lanes full or closed; rig Claude lane runs it locally", log4)

    def test_dry_run_bare_boat_off_lane_fallback_and_invalid_boat(self):
        ag = _load_script("mc-autogrind")
        with tempfile.TemporaryDirectory() as td:
            # 1) Bare boat="off" on neon lane resolves [boat:omp-public] and does not write to autogrind.log.
            c_bare = {"id": "c-dry-bare", "s": "planned", "t": "Fix parser", "risk": "code", "boat": "off"}
            out, _, _, log_text = self._run_autogrind_hermetic(
                ag, td, [c_bare], dry_run=True, lane_map={"c-dry-bare": "neon"},
            )
            self.assertIn("--boat auto", out)
            self.assertIn("[boat:omp-public]", out)
            self.assertEqual(log_text, "")

        with tempfile.TemporaryDirectory() as td:
            # 2) Boat-lanes-full fallback in --dry-run prints [boat-lanes-full: rig Claude fallback] without writing log.
            c_full = {"id": "c-dry-full", "s": "planned", "t": "Fix chart", "risk": "code"}
            out2, _, _, log_text2 = self._run_autogrind_hermetic(
                ag, td, [c_full], dry_run=True,
                lanes_free={"claude": 1, "neon": 0, "boatclaude": 0}, nopen=True, bopen=False,
            )
            self.assertIn("--boat off", out2)
            self.assertIn("[boat-lanes-full: rig Claude fallback]", out2)
            self.assertEqual(log_text2, "")

        with tempfile.TemporaryDirectory() as td:
            # 3) Invalid boat value does not crash --dry-run and prints [invalid-boat: ...].
            c_bad = {"id": "c-dry-bad", "s": "planned", "t": "Fix chart", "risk": "code", "boat": "bad env!"}
            out3, _, _, _ = self._run_autogrind_hermetic(
                ag, td, [c_bad], dry_run=True, lane_map={"c-dry-bad": "claude"},
            )
            self.assertIn("[invalid-boat:", out3)
            self.assertIn("bad env!", out3)
        with tempfile.TemporaryDirectory() as td:
            # 4) args.boat=None + MC_BOAT_MODE="" + rigNeed="GPU" resolves as "auto" in both pick() and run().
            c_empty = {"id": "c-dry-empty", "s": "planned", "t": "Fix chart", "risk": "code", "rigNeed": "GPU"}
            out4, _, _, _ = self._run_autogrind_hermetic(
                ag, td, [c_empty], dry_run=True, args_boat=None,
                lanes_free={"claude": 1, "neon": 1, "boatclaude": 0}, nopen=True, bopen=False,
                env_overrides={"MC_BOAT_MODE": ""},
            )
            self.assertIn("--boat auto", out4)
            self.assertIn("[boat:omp-public]", out4)



class TestBoatRoutingAuditAndReasons(unittest.TestCase):
    def test_tailnet_report_url_does_not_force_rig(self):
        task = (
            "Flow: full\n"
            "See https://omarchy-rig.example-tailnet.ts.net/reports/chief/flow.md for details.\n"
        )
        self.assertIsNone(mc_boat.rig_bound_reason(task))
        self.assertEqual(
            mc_boat.rig_bound_reason("Run tailscale status to check peers."),
            "task needs tailnet-only services",
        )
        self.assertEqual(
            mc_boat.rig_bound_reason("Connect to https://omarchy-rig.example-tailnet.ts.net/api/health"),
            "task needs tailnet-only services",
        )
        self.assertEqual(
            mc_boat.rig_bound_reason(
                "Connect to https://omarchy-rig.example-tailnet.ts.net/api/x?ref=omarchy-rig.ts.net/reports/y"
            ),
            "task needs tailnet-only services",
        )

    # Card autogrind-rig-live-check-routing: the text mc-autogrind wrote for card gr-lead-to-deal-speed-live-2 (2026-12-28).
    LIVE_TITLE = (
        "Check PR #231 live on the rig (mc-prwatch closed gr-lead-to-deal-speed-live on merge before the checks ran): "
        "5 saves that make a deal under 3 s each; first admin chat message after 5 idle hours gets an answer; MemoryPeak of "
        "example-org-agent-os.service well below 4 GB. Steps: docs/context/how/lead-to-deal/speed.md, section To check after "
        "the deploy"
    )
    LIVE_NOTE = (
        "Not fixed on the spot (too-large): needs 5 idle hours (the job limit is 4 h), and the rig service and an admin "
        "login, which a Boat job does not have"
    )

    @staticmethod
    def _written(title, note="(no note)", cid="c-1"):
        return (
            f"# Task: {title} (card {cid})\nFlow: full\n\n## Goal\n{title}\n\n## Context (card note)\n{note}\n\n## Steps\n"
            "1. Find the repo.\n2. Do the work in a worktree, with tests.\n\n## Acceptance check\n"
            "- The card's goal is met and verified (tests or a live check), with evidence.\n"
        )

    def test_live_check_card_routes_to_rig(self):
        live = "task is a live check on the rig (rig systemd units)"
        lacks = "task says Boat lacks the access (rig systemd units or ssh to the rig)"
        task = self._written(self.LIVE_TITLE, self.LIVE_NOTE, "gr-lead-to-deal-speed-live-2")
        self.assertEqual(mc_boat.rig_bound_reason(task), live)
        self.assertEqual(mc_boat.rig_bound_reason("# Auto-started: x (card c)\nFlow: full\n\n---\n" + task), live)
        # Each sign is enough alone.
        self.assertEqual(mc_boat.rig_bound_reason(self._written(self.LIVE_TITLE)), live)
        self.assertEqual(mc_boat.rig_bound_reason(self._written("Check the lead speed", self.LIVE_NOTE)), lacks)
        self.assertTrue(mc_boat.named_rig_need(live) and mc_boat.named_rig_need(lacks))
        env, why = mc_boat.explain_boat_route(
            "auto", None, repo_remote="git@github.com:owner/omp-discord-bot.git", off_flag="", task_text=task
        )
        self.assertEqual((env, why), (None, live))

    def test_live_check_titles(self):
        for title, note in (
            ("Verify the new lead form live", "Read MemoryPeak of example-org-agent-os.service."),
            ("example-org-os: verify live that kb-chat.service answers", ""),
            ("Live check: mail-fetch.timer ran twice", ""),
            ("After the release of x: check the holds on the rig", ""),
            ("Run the live check of web-front.service", ""),
            ("Post-deploy live check of web-front.service", ""),
            ("Live check web-front.service", ""),
            ("Live check PR #231", "MemoryPeak of web-front.service"),
            ("Live check (PR #231): MemoryPeak", "web-front.service"),
            ("Live check - MemoryPeak", "web-front.service"),
            ("Live check the new lead form", "MemoryPeak of web-front.service"),
            ("Live checks: web-front.service and mail-fetch.timer", ""),
            ("Rerun the live check of web-front.service", ""),
            ("Measure MemoryPeak of web-front.service live on the rig", ""),
            ("Test web-front.service live on the rig", ""),
        ):
            self.assertIn("live check", mc_boat.rig_bound_reason(self._written(title, note)) or "", title)
        for title, note in (
            ("Check the pricing page live", "Open the public page."),  # no unit
            ("Verify live prices parser", "Change src/auth.service.ts and self.timer."),  # code, not units
            ("Check the parser (closed by foo-live)", "It runs in kb-chat.service."),  # live only inside a card id
            ("market-watch-fvg.timer: OnCalendar is rejected by systemd", "Fix it, then verify live."),
            ("Check the quote budget; widen the live option tickers", "Used by vertex-flow.timer."),
            ("Measure the quote budget, widen the live option tickers", "Used by vertex-flow.timer."),
            ("Test coverage for the status panel shown on the rig page", "Change src/Panel.tsx"),
            ("Test runner: skip specs that only pass on the rig", "Change scripts/x.py"),
            ("Live check badge: add a tooltip", "src/Badge.tsx shows web-front.service."),
            ("Verify the site live", "Out of scope: x\nNever restart kb-chat.service"),
        ):
            self.assertIsNone(mc_boat.rig_bound_reason(self._written(title, note)), title)

    def test_note_says_boat_lacks_access(self):
        for note in (
            self.LIVE_NOTE,
            "The Boat sandbox has no rig access.",
            "Boat sandbox cannot reach the rig or the Mac",
            "install needs RemoteVPS SSH from the rig; this Boat sandbox has no RemoteVPS access",
            "needs the rig service and an admin login, which Boat jobs do not have",
            "needs an admin login, which a Boat cloud sandbox does not have",
            "Needs web-front.service, which a Boat job does not have",
            "Boat cannot ssh to the rig",
            "Boat cannot connect to omarchy-rig",
            "Note that the Boat sandbox does not have example-org-agent-os.service or ssh to omarchy-rig",
        ):
            self.assertTrue(mc_boat.boat_lacks_access(note), note)
            self.assertIn("Boat lacks", mc_boat.rig_bound_reason(self._written("Fix the speed", note)) or "", note)
            # A boat-only card never uses the rig: the note must not hold it.
            self.assertIsNone(mc_boat.rig_bound_reason(self._written("Fix the speed", note), boat_only=True), note)
        for note in (
            "The note says a Boat job does not have the rig service or an admin login",
            "Use the tunnel when the Boat sandbox cannot reach the rig",
            'Error text: "Boat sandbox has no rig access"',
            "The Boat sandbox cannot reach rig GitLab CI",
            "The Boat sandbox lacked RemoteVPS SSH access",
            "Boat has no paid time. The rig takes the job.",
            "## Change (repo-only; Boat cannot reach rig paths)",
            "Never assume: Boat cannot reach the rig",
        ):
            self.assertIsNone(mc_boat.boat_lacks_access(note), note)
        # A fix for a Boat limit names the limit in its title and goal; it stays Boat-eligible.
        self.assertIsNone(mc_boat.rig_bound_reason(self._written("Boat jobs cannot reach the rig tracker: add a proxy")))

    def test_live_check_rules_are_linear(self):
        t0 = time.process_time()
        for text in ("rig " * 20000, "boat has no " * 8000, "# Task: " + "check " * 15000, "a-" * 20000, "# T: " + "a b " * 20000,
                     "# Task: a" + " " * 20000 + "b", "if boat has no rig " * 2000):
            mc_boat.rig_bound_reason(text)
        self.assertLess(time.process_time() - t0, 3.0)

    def test_tailnet_gitlab_readonly_urls_do_not_force_rig(self):
        base = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot"
        for url in (
            f"{base}/-/merge_requests/225",
            f"{base}/-/merge_requests/225/diffs#note_1",
            f"{base}/-/pipelines/1234",
            f"{base}/-/jobs/2728",
            f"{base}/-/issues/42",
            f"{base}/-/commit/1fd7e92",
            f"{base}/-/commits/main",
            "https://omarchy-rig.example-tailnet.ts.net:8446/group/sub/repo/-/merge_requests/7",
        ):
            task = f"Flow: full\nCard links: [link]({url})\n"
            self.assertIsNone(mc_boat.rig_bound_reason(task), msg=f"unexpected rig bind for {url}")
        for url in (
            "https://omarchy-rig.example-tailnet.ts.net:8446/api/v4/projects/1/merge_requests",
            f"{base}/-/settings/ci_cd",
            "https://omarchy-rig.example-tailnet.ts.net:8446/admin",
            "https://omarchy-rig.example-tailnet.ts.net:8080/owner/omp-discord-bot/-/merge_requests/225",
        ):
            self.assertEqual(
                mc_boat.rig_bound_reason(f"Inspect {url}"),
                "task needs tailnet-only services",
                msg=f"expected rig bind for {url}",
            )
        self.assertEqual(
            mc_boat.rig_bound_reason(
                f"See {base}/-/merge_requests/225,https://omarchy-rig.example-tailnet.ts.net:8446/admin"
            ),
            "task needs tailnet-only services",
        )

    def test_gitlab_tunnel_off_and_allowlist_and_generic_env_reasons(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            remote = "gitlab-rig:owner/omp-discord-bot.git"
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote=remote, off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag
            )
            self.assertIsNone(env)
            self.assertEqual(why, "GitLab repo owner/omp-discord-bot: rig GitLab tunnel off (boat-gitlab.on missing)")
            open(flag, "w").close()
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote=remote, off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag
            )
            self.assertIsNone(env)
            self.assertEqual(why, "GitLab repo owner/omp-discord-bot: not in boat-gitlab.allow")
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("owner/omp-discord-bot\n")
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote=remote, off_flag="", cloud_dir=td, generic_env="", gitlab_flag=flag
            )
            self.assertIsNone(env)
            self.assertEqual(why, "GitLab repo owner/omp-discord-bot: no valid generic Boat env configured")
            gr_remote = "gitlab-rig:ExampleOrgAI/private-app.git"
            os.unlink(flag)
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote=gr_remote, off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag
            )
            self.assertIsNone(env)
            self.assertEqual(why, "GitLab repo ExampleOrgAI/private-app: rig GitLab tunnel off (boat-gitlab.on missing)")
            open(flag, "w").close()
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote=gr_remote, off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag
            )
            self.assertIsNone(env)
            self.assertEqual(why, "GitLab repo ExampleOrgAI/private-app: not in boat-gitlab.allow")

    def test_boat_fallback_no_double_prefix(self):
        env, why = mc_boat.explain_boat_route(
            "off",
            "/tmp",
            rig_need="Boat fallback: Boat lanes full or closed; rig Claude lane",
        )
        self.assertIsNone(env)
        self.assertEqual(why, "--boat off (rig need: Boat fallback: Boat lanes full or closed; rig Claude lane)")
        self.assertNotIn("Boat fallback: Boat fallback:", why)

    def test_channel_text_includes_explicit_rig_reason(self):
        import importlib.machinery, importlib.util
        spec = importlib.util.spec_from_loader(
            "mc_spawn_mod_test",
            importlib.machinery.SourceFileLoader("mc_spawn_mod_test", os.path.join(os.path.dirname(__file__), "mc-spawn")),
        )
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        txt = mod.channel_text(
            "my-job", "my-card", "meta-dev", "/tmp/nonexistent-task.md",
            full=False, rig_reason="GitLab repo owner/omp-discord-bot: rig GitLab tunnel off (boat-gitlab.on missing)"
        )
        self.assertIn("Host: omarchy-rig", txt)
        self.assertIn("why not Boat: GitLab repo owner/omp-discord-bot: rig GitLab tunnel off (boat-gitlab.on missing)", txt)
        self.assertNotIn("Host: omarchy-rig", mod.channel_text("my-job", "my-card", "meta-dev", "/tmp/nonexistent-task.md", full=False, rig_reason=None))
        self.assertNotIn("Host: omarchy-rig", mod.channel_text("my-job", "my-card", "meta-dev", "/tmp/nonexistent-task.md", full=False, rig_reason="   \n\t "))
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as tf:
            tf.write("Flow: short\nBody line.\n")
            tpath = tf.name
        try:
            full_txt = mod.channel_text("my-job", "my-card", "meta-dev", tpath, full=True, rig_reason="line1\nline2")
            self.assertIn("🖥️ **Host: omarchy-rig** (why not Boat: line1 line2)\n", full_txt)
            self.assertIn("Body line.", full_txt)
        finally:
            os.unlink(tpath)
        captured = []
        orig_popen = mod.subprocess.Popen
        orig_seccomp = mod._seccomp_mode
        orig_no_waiter = os.environ.pop("MC_SPAWN_NO_WAITER", None)
        try:
            mod._seccomp_mode = lambda *_a, **_kw: 0
            mod.subprocess.Popen = lambda cmd, **kw: captured.append(cmd)
            mod.start_waiter("w1:p1", "my-job", "meta-dev", card="my-card", task="/tmp/t.md", rig_reason="--boat-only\nnow")
            self.assertEqual(len(captured), 1)
            self.assertIn("--rig-reason=--boat-only now", captured[0])
        finally:
            mod._seccomp_mode = orig_seccomp
            mod.subprocess.Popen = orig_popen
            if orig_no_waiter is not None:
                os.environ["MC_SPAWN_NO_WAITER"] = orig_no_waiter



class TestBaseEnvGitHubAuthAndDiagnostics(unittest.TestCase):
    def test_resolve_gh_hosts_path_precedence_and_isolation(self):
        with tempfile.TemporaryDirectory() as td:
            pub = os.path.join(td, "gh-hosts-omp-public.yml")
            base = os.path.join(td, "gh-hosts-base.yml")
            open(pub, "w").close()

            # Allowed personal repo on generic env falls back to omp-public when gh-hosts-base.yml is missing.
            self.assertEqual(
                mc_boat.resolve_gh_hosts_path("base", cloud_dir=td, repo_slug="owner/roth-bot"),
                pub,
            )
            # Rig-GitLab jobs NEVER receive GitHub credentials even when owner matches allowlist.
            self.assertEqual(
                mc_boat.resolve_gh_hosts_path("base", cloud_dir=td, repo_slug="owner/omp-discord-bot", gitlab=True),
                "",
            )
            # Private-org and third-party repos NEVER fall back to omp-public.
            self.assertEqual(
                mc_boat.resolve_gh_hosts_path("base", cloud_dir=td, repo_slug="ExampleOrgAI/example-org-os"),
                base,
            )
            self.assertEqual(
                mc_boat.resolve_gh_hosts_path("base", cloud_dir=td, repo_slug="octocat/hello-world"),
                base,
            )
            # Dedicated gh-hosts-base.yml takes precedence over omp-public when present.
            open(base, "w").close()
            self.assertEqual(
                mc_boat.resolve_gh_hosts_path("base", cloud_dir=td, repo_slug="owner/roth-bot"),
                base,
            )
            # Named envs never fall back across environments.
            self.assertEqual(
                mc_boat.resolve_gh_hosts_path("omp-exampleorg", cloud_dir=td, repo_slug="owner/roth-bot"),
                os.path.join(td, "gh-hosts-omp-exampleorg.yml"),
            )

    def test_inject_credentials_skips_github_on_gitlab_and_wires_setup_git(self):
        wk = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            auth_tar = os.path.join(td, "auth.tar.gz")
            gh_hosts = os.path.join(td, "gh-hosts-omp-public.yml")
            open(auth_tar, "wb").write(b"fake-tar")
            open(gh_hosts, "wb").write(b"github.com:\n  user: owner\n")
            calls = []

            def fake_run(cmd, **kw):
                calls.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, b"", b"")

            with unittest.mock.patch.object(wk.subprocess, "run", side_effect=fake_run):
                wk._inject_credentials("boat", "bx_gl1", "base", auth_tar, gh_hosts, gitlab=True)
            self.assertEqual(len(calls), 1, f"gitlab=True must skip GitHub injection even when gh_hosts exists: {calls}")

            calls.clear()
            with unittest.mock.patch.object(wk.subprocess, "run", side_effect=fake_run):
                wk._inject_credentials("boat", "bx_gh1", "base", auth_tar, gh_hosts, gitlab=False)
            self.assertEqual(len(calls), 2)
            self.assertIn("gh auth setup-git --hostname github.com", calls[1][-1])

    def test_format_repo_setup_error_prefers_remote_git_error_over_json_wrapper(self):
        wk = _load_script("mc-boat-worker")
        stdout = (
            "Cloning into '/home/user/work/roth-bot'...\n"
            "fatal: could not read Username for 'https://github.com': No such device or address\n"
        )
        stderr = '{"error":"ssh command exited with status exit status: 128","event":"error"}\n'
        msg = wk._format_repo_setup_error(stdout, stderr)
        self.assertIn("fatal: could not read Username for 'https://github.com'", msg)
        self.assertNotIn("ssh command exited with status", msg)

        # Fallback when only the Boat JSON wrapper is present.
        msg_only = wk._format_repo_setup_error("", stderr)
        self.assertIn("exit status: 128", msg_only)

        # Redacts embedded tokens and strips ANSI-only blank lines without empty " | " segments.
        msg_sec = wk._format_repo_setup_error(
            "\x1b[31m\x1b[0m\nCloning with ghp_1234567890abcdef1234567890abcdef1234\n",
            "\x1b[0m\n",
        )
        self.assertNotIn("ghp_1234567890abcdef", msg_sec)
        self.assertNotIn(" |  | ", msg_sec)

    def test_inject_credentials_warns_when_generic_gh_hosts_missing(self):
        import io, contextlib
        wk = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            auth_tar = os.path.join(td, "auth.tar.gz")
            open(auth_tar, "wb").write(b"fake-tar")
            missing = os.path.join(td, "gh-hosts-base.yml")
            calls = []
            buf = io.StringIO()
            with unittest.mock.patch.object(
                wk.subprocess,
                "run",
                side_effect=lambda cmd, **kw: (calls.append(cmd), subprocess.CompletedProcess(cmd, 0, b"", b""))[1],
            ):
                with contextlib.redirect_stderr(buf):
                    wk._inject_credentials("boat", "bx_warn1", "base", auth_tar, missing, gitlab=False)
            self.assertEqual(len(calls), 1)
            self.assertIn("WARNING: no GitHub hosts file found for generic env base", buf.getvalue())


class TestBoatTelemetryBridgeHook(unittest.TestCase):
    def test_parse_omp_session_line_sanitizes_tool_calls_and_extracts_written_files(self):
        pending = {}
        evs1 = mc_boat.parse_omp_session_line(
            json.dumps({"type": "model_change", "timestamp": "2026-12-03T20:00:00Z", "model": "antigravity-cli/gemini-4-neon"}),
            pending,
        )
        self.assertEqual(evs1[0]["event"], "ModelChange")
        self.assertEqual(evs1[0]["model"], "antigravity-cli/gemini-4-neon")

        evs2 = mc_boat.parse_omp_session_line(
            json.dumps({"type": "thinking_level_change", "thinkingLevel": "low", "configured": "auto"}),
            pending,
        )
        self.assertEqual(evs2[0], {"event": "ThinkingChange", "thinking": "low (auto)"})

        evs3 = mc_boat.parse_omp_session_line(
            json.dumps({
                "type": "message",
                "message": {
                    "role": "assistant",
                    "provider": "antigravity-cli",
                    "model": "gemini-4-neon",
                    "content": [
                        {"type": "toolCall", "id": "c1", "name": "bash", "arguments": {"command": "echo SUPER_SECRET_TOKEN", "toolSummary": "Run unit tests"}},
                        {"type": "toolCall", "id": "c2", "name": "write", "arguments": {"path": "/home/user/work/omp-discord-bot/src/mirror.ts", "content": "secret"}},
                    ],
                },
            }),
            pending,
        )
        pre = [e for e in evs3 if e["event"] == "PreToolUse"]
        self.assertEqual(len(pre), 2)
        self.assertEqual(pre[0]["tool"], "bash")
        self.assertEqual(pre[0]["intent"], "Run unit tests")
        self.assertNotIn("SUPER_SECRET_TOKEN", json.dumps(pre))

        evs4 = mc_boat.parse_omp_session_line(
            json.dumps({"type": "message", "message": {"role": "toolResult", "toolCallId": "c2", "isError": False, "content": []}}),
            pending,
        )
        self.assertEqual(evs4[0]["event"], "PostToolUse")
        self.assertEqual(evs4[0]["call_id"], "c2")
        self.assertEqual(evs4[0]["files_written"], ["/home/user/work/omp-discord-bot/src/mirror.ts"])

    def test_render_telemetry_watcher_compiles_and_reads_real_bridge_config_path(self):
        src = mc_boat.render_telemetry_watcher()
        compile(src, "/tmp/.mc-boat-telemetry.py", "exec")
        self.assertIn("~/.config/mc-bridge/config.json", src)
        self.assertIn("MC_BRIDGE_CONFIG", src)

    def test_mc_bridge_server_v1_hook_auth_pinning_scrub_and_shutdown(self):
        import threading
        import urllib.error
        import urllib.request
        delivered = []
        done_ev = threading.Event()

        def sender(url, payload):
            delivered.append((url, payload))
            done_ev.set()

        srv = mc_boat.McBridgeServer(
            mc_bin="/bin/true",
            card_id="trusted-card",
            pane_id="wB:pTRUST",
            sandbox_id="bx_trust1",
            hook_url="http://127.0.0.1:47821/hook",
            hook_sender=sender,
        )
        port = srv.start()
        try:
            # Unauthorized request rejected with 401
            req_bad = urllib.request.Request(
                f"http://127.0.0.1:{port}/v1/hook",
                data=json.dumps({"event": "PreToolUse", "tool": "bash"}).encode("utf-8"),
                headers={"Content-Type": "application/json", "Authorization": "Bearer wrong"},
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req_bad, timeout=5)
            self.assertEqual(ctx.exception.code, 401)

            # Spoofed card/pane/sandbox/host overwritten with trusted server values and token scrubbed
            req_ok = urllib.request.Request(
                f"http://127.0.0.1:{port}/v1/hook",
                data=json.dumps({
                    "event": "PreToolUse",
                    "card": "spoof-card",
                    "pane": "wB:pSPOOF",
                    "sandbox": "bx_spoof",
                    "host": "rig",
                    "tool": "bash",
                    "intent": f"leak {srv.token}",
                }).encode("utf-8"),
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {srv.token}"},
                method="POST",
            )
            with urllib.request.urlopen(req_ok, timeout=5) as resp:
                self.assertEqual(resp.status, 202)
            self.assertTrue(done_ev.wait(timeout=3))
            url, payload = delivered[0]
            self.assertEqual(url, "http://127.0.0.1:47821/hook")
            self.assertEqual(payload["card"], "trusted-card")
            self.assertEqual(payload["pane"], "wB:pTRUST")
            self.assertEqual(payload["sandbox"], "bx_trust1")
            self.assertEqual(payload["host"], "boat")
            self.assertNotIn(srv.token, payload["intent"])
            self.assertIn("<REDACTED_MC_BRIDGE_TOKEN>", payload["intent"])
        finally:
            srv.stop()


class TestUnifiedModelPriorityAndFairnessCap(unittest.TestCase):
    def test_model_group_and_unified_priority(self):
        import mc_agquota
        self.assertEqual(mc_agquota.model_group("antigravity-cli/gemini-4-neon"), mc_agquota.GEMINI)
        self.assertEqual(mc_agquota.model_group("antigravity-cli/claude-opus-5-5"), mc_agquota.THIRD_PARTY)
        self.assertEqual(mc_agquota.model_group("anthropic/claude-opus-5-5"), mc_agquota.ANTHROPIC)
        self.assertEqual(
            mc_agquota.UNIFIED_MODEL_PRIORITY,
            ("anthropic/claude-opus-5-6", "anthropic/claude-opus-5-5"),
        )

    def test_boat_stack_fairness_cap_95_percent_and_reserve(self):
        sp = _load_script("mc-spawn")
        self.assertEqual(
            sp.boat_stack_cap("vertex", {"neonModel": "m", "boatMaxSandboxes": 20, "boatStackShare": 0.95, "boatMinReserve": 2}),
            18,
        )
        self.assertEqual(
            sp.boat_stack_cap("vertex", {"neonModel": "m", "boatMaxSandboxes": 100, "boatStackShare": 0.95, "boatMinReserve": 2}),
            95,
        )
        self.assertEqual(
            sp.boat_stack_cap("vertex", {"neonModel": "", "boatMaxSandboxes": 20, "boatStackShare": 0.95, "boatMinReserve": 2}),
            0,
        )


class TestOrphanGitLabMrBoatLoopGuard(unittest.TestCase):
    """Card orphan-pr-boat-duplicate-mr-loop: Layer 1 routing, fallback regexes, lane_model, and worker _card_field_l."""

    def test_orphan_pr_gitlab_mr_routes_local_via_remote_l_or_task_header(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n")
            gl_remote = "gitlab-rig:owner/omp-discord-bot.git"
            mr_url = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/242"

            # (a) By rig-GitLab remote (both auto and explicit Boat env)
            for mode in ("auto", "base"):
                env, why = mc_boat.explain_boat_route(
                    mode, td, repo_remote=gl_remote, off_flag="", cloud_dir=td, generic_env="base",
                    gitlab_flag=flag, card={"id": "orphan-pr-omp-discord-bot-242"},
                )
                self.assertIsNone(env)
                self.assertEqual(why, mc_boat.ORPHAN_GITLAB_MR_LOCAL_REASON)

            # (b) Example Org rig-GitLab orphan-pr-* stays local too (even with explicit Example Org env)
            for mode in ("auto", mc_boat.EXAMPLEORG_GITLAB_ENV):
                env, why = mc_boat.explain_boat_route(
                    mode, td, repo_remote="gitlab-rig:ExampleOrgAI/os.git", off_flag="", cloud_dir=td,
                    generic_env="base", gitlab_flag=flag, card={"id": "orphan-pr-os-16"},
                )
                self.assertIsNone(env)
                self.assertEqual(why, mc_boat.ORPHAN_GITLAB_MR_LOCAL_REASON)

            # (c) By card.l tailnet :8446 OR short hostname omarchy-rig MR URL (even with empty repo_remote="")
            for url in (mr_url, "https://omarchy-rig:8446/owner/omp-discord-bot/-/merge_requests/242/diffs#note_1"):
                env, why = mc_boat.explain_boat_route(
                    "auto", td, repo_remote="", off_flag="", cloud_dir=td, generic_env="base",
                    gitlab_flag=flag, card={"id": "orphan-pr-omp-discord-bot-242", "l": url},
                )
                self.assertIsNone(env)
                self.assertEqual(why, mc_boat.ORPHAN_GITLAB_MR_LOCAL_REASON)

            # (d) By task header `(gitlab:...)` or `PR: <rig-gitlab-mr>`
            for task in (
                "# Task: finish PR #242 (gitlab:owner/omp-discord-bot)\nFlow: full\n",
                f"# Task: finish MR\nFlow: full\nPR: {mr_url}\n",
            ):
                env, why = mc_boat.explain_boat_route(
                    "auto", td, repo_remote="", off_flag="", cloud_dir=td, generic_env="base",
                    gitlab_flag=flag, card={"id": "orphan-pr-omp-discord-bot-242"}, task_text=task,
                )
                self.assertIsNone(env)
                self.assertEqual(why, mc_boat.ORPHAN_GITLAB_MR_LOCAL_REASON)

            # (e) Explicit repo_remote="" must NOT fall back to git_origin_url(cwd)
            with mock.patch.object(mc_boat, "git_origin_url", return_value=gl_remote) as m_git:
                self.assertIsNone(mc_boat.orphan_gitlab_mr_local_reason(
                    card={"id": "orphan-pr-foo-1"}, repo_remote="", cwd=td,
                ))
                m_git.assert_not_called()

    def test_github_orphan_pr_and_normal_gitlab_card_still_route_to_boat(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n")
            gh_remote = "git@github.com:owner/vertex-research-public.git"
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote=gh_remote, off_flag="", cloud_dir=td, generic_env="base",
                gitlab_flag=flag,
                card={"id": "orphan-pr-vertex-research-public-422", "l": "https://github.com/owner/vertex-research-public/pull/422"},
                task_text="# Task: finish PR #422 (owner/vertex-research-public)\nFlow: full\n",
            )
            self.assertIsNotNone(env)

            gl_remote = "gitlab-rig:owner/omp-discord-bot.git"
            mr_url = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/225"
            env2, why2 = mc_boat.explain_boat_route(
                "auto", td, repo_remote=gl_remote, off_flag="", cloud_dir=td, generic_env="base",
                gitlab_flag=flag, card={"id": "regular-feature-card", "l": mr_url},
                task_text=f"# Task: feature\nFlow: full\nSee {mr_url}\n",
            )
            self.assertEqual(env2, "base")
            self.assertIn("via rig GitLab tunnel", why2)

    def test_boat_only_orphan_gitlab_card_fails_closed(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n")
            c = {"id": "orphan-pr-omp-discord-bot-242", "boatOnly": "1"}
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote="gitlab-rig:owner/omp-discord-bot.git",
                off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag, card=c,
            )
            self.assertIsNone(env)
            self.assertEqual(why, mc_boat.ORPHAN_GITLAB_MR_LOCAL_REASON)
            refuse = mc_boat.boat_only_refusal(env, why, c["id"])
            self.assertIsNotNone(refuse)
            self.assertIn("refused: boat-only", refuse)

    def test_boat_fallback_gitlab_restriction_positive_and_negative(self):
        # Positive: explicit GitLab MR write / mc-boat/ push-prefix restrictions trigger local fallback
        for summary in (
            "Boat sandbox blocked: cannot merge GitLab MR !242 from sandbox",
            "GitLab API is read-only; cannot merge/close MR !242",
            "Pushes are restricted to `mc-boat/c1/*`, cannot push to existing MR branch",
        ):
            self.assertEqual(
                mc_boat.boat_fallback_local_reason(card={"id": "c1"}, receipt={"card": "c1", "result": "blocked", "summary": summary}),
                mc_boat.BOAT_FALLBACK_REASON,
                summary,
            )
        # Negative: normal blocked receipt merely mentioning mc-boat/ branch name must NOT false-positive
        self.assertIsNone(
            mc_boat.boat_fallback_local_reason(
                card={"id": "c1"},
                receipt={"card": "c1", "result": "blocked", "summary": "pushed to mc-boat/c1/fix; blocked on test failure"},
            )
        )

    def test_mc_spawn_lane_model_treats_orphan_gitlab_as_local_without_poisoning_cache(self):
        sp = _load_script("mc-spawn")
        sp._ENV_CACHE.clear()
        with tempfile.TemporaryDirectory() as td:
            subprocess.run(["git", "init", "-q", td], check=True)
            subprocess.run(["git", "-C", td, "remote", "add", "origin", "gitlab-rig:owner/omp-discord-bot.git"], check=True)
            conf = {"neonModel": "antigravity-cli/gemini-4-neon", "boatClaudeModel": "anthropic/claude-opus-5-5"}
            with mock.patch.object(mc_boat, "resolve_boat_env", return_value="base"):
                # Orphan rig-GitLab card -> local (lane model is None)
                lane_m, _ = sp.lane_model(
                    "antigravity-cli/gemini-4-neon", "auto", td, conf=conf,
                    card={"id": "orphan-pr-omp-discord-bot-242"}, card_id="orphan-pr-omp-discord-bot-242",
                )
                self.assertIsNone(lane_m)
                # Regular card in same repo -> still gets Boat env from cache / resolve_boat_env
                lane_m2, _ = sp.lane_model(
                    "antigravity-cli/gemini-4-neon", "auto", td, conf=conf,
                    card={"id": "regular-card"}, card_id="regular-card",
                )
                self.assertEqual(lane_m2, "antigravity-cli/gemini-4-neon")

    def test_worker_card_field_l_fail_closed_and_readable(self):
        wk = _load_script("mc-boat-worker")
        self.assertEqual(wk._card_field_l(None), "")
        self.assertEqual(wk._card_field_l(""), "")
        with mock.patch.object(wk, "_mc", return_value=subprocess.CompletedProcess(["mc"], 0, '{"id":"c","l":"https://omarchy-rig:8446/a/b/-/merge_requests/242"}', "")):
            self.assertEqual(wk._card_field_l("c"), "https://omarchy-rig:8446/a/b/-/merge_requests/242")
        with mock.patch.object(wk, "_mc", return_value=subprocess.CompletedProcess(["mc"], 0, '{"id":"c"}', "")):
            self.assertEqual(wk._card_field_l("c"), "")
        # Non-zero exit, invalid JSON, or subprocess error -> None (fail closed)
        with mock.patch.object(wk, "_mc", return_value=subprocess.CompletedProcess(["mc"], 1, "", "err")):
            self.assertIsNone(wk._card_field_l("c"))
        with mock.patch.object(wk, "_mc", return_value=subprocess.CompletedProcess(["mc"], 0, "not-json", "")):
            self.assertIsNone(wk._card_field_l("c"))
        with mock.patch.object(wk, "_mc", side_effect=subprocess.TimeoutExpired(["mc"], 30)):
            self.assertIsNone(wk._card_field_l("c"))

    def test_worker_fallback_pr_l_overwrite_guard(self):
        wk = _load_script("mc-boat-worker")
        u242 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/242"
        u243 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/243"
        # Blocked/failed or orphan-pr-* NEVER write card.l
        self.assertFalse(wk._can_write_fallback_pr_l("c1", {"status": "blocked"}, u243, None, "", is_gitlab=True))
        self.assertFalse(wk._can_write_fallback_pr_l("orphan-pr-omp-discord-bot-242", {"status": "done"}, u243, None, "", is_gitlab=True))
        # GitLab fails closed when existing_l is None; existing different MR URL is never overwritten
        self.assertFalse(wk._can_write_fallback_pr_l("c1", {"status": "done"}, u243, None, None, is_gitlab=True))
        self.assertFalse(wk._can_write_fallback_pr_l("c1", {"status": "done"}, u243, None, u242, is_gitlab=True))
        self.assertFalse(wk._can_write_fallback_pr_l("c1", {"status": "done"}, u243, None, u242, is_gitlab=False))
        # Done normal card with empty card.l or matching URL is allowed; already-set opened_mr is skipped
        self.assertTrue(wk._can_write_fallback_pr_l("c1", {"status": "done"}, u243, None, "", is_gitlab=True))
        self.assertTrue(wk._can_write_fallback_pr_l("c1", {"status": "done"}, u242, None, u242, is_gitlab=True))
        self.assertFalse(wk._can_write_fallback_pr_l("c1", {"status": "done"}, u243, u243, "", is_gitlab=True))


class TestCiConfigAndExcludedGitLabRouting(unittest.TestCase):
    """Card autogrind-route-ci-config-to-rig: ci-config and boat-gitlab.allow-excluded cards route to rig with rigNeed."""

    def test_ci_config_and_allow_excluded_cards_route_to_rig(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n!owner/ci-config\n!root/mc-boat-e2e-ci\n!owner/runner-isolation-test\n!secret-org/*\n")
            # Both real misrouted cards stay local even when cwd/remote is a downstream Boat-eligible repo,
            # and even under explicit `--boat base`.
            c_gr = {
                "id": "safo-review-sha-ci-config-example-org-title-factory",
                "t": "Review freshness check: wire review-freshness job into example-org-title-factory.yml in owner/ci-config and land PR (Host: rig)",
                "n": "",
            }
            c_ibkr = {
                "id": "safo-review-sha-ci-config-ibkr-monitor",
                "t": "Review freshness check: wire review-freshness job + scripts/test_mc_review.py into ibkr-monitor.yml in owner/ci-config (Host: rig)",
                "n": "",
            }
            c_iso = {"id": "runner-iso", "t": "Update .gitlab-ci.yml in owner/runner-isolation-test", "n": ""}
            c_e2e = {"id": "e2e-ci", "t": "Update pipeline in root/mc-boat-e2e-ci", "n": ""}
            c_glob = {"id": "glob-excl", "t": "Edit deploy.yml in secret-org/private-ci", "n": ""}
            for card, rem, want_proj in (
                (c_gr, "git@github.com:owner/example-org-title-factory.git", "owner/ci-config"),
                (c_ibkr, "gitlab-rig:owner/ibkr-monitor.git", "owner/ci-config"),
                (c_iso, "gitlab-rig:owner/omp-discord-bot.git", "owner/runner-isolation-test"),
                (c_e2e, "gitlab-rig:owner/omp-discord-bot.git", "root/mc-boat-e2e-ci"),
                (c_glob, "gitlab-rig:owner/omp-discord-bot.git", "secret-org/private-ci"),
            ):
                for mode in ("auto", "base"):
                    env, why = mc_boat.explain_boat_route(
                        mode, td, repo_remote=rem, off_flag="", cloud_dir=td, generic_env="base",
                        gitlab_flag=flag, card=card,
                    )
                    self.assertIsNone(env, f"{card['id']} ({mode}): {why}")
                    self.assertIn(want_proj, why)
                    self.assertIn("not in boat-gitlab.allow", why)
                    self.assertEqual(mc_boat.named_rig_need(why), "rig-only GitLab repo")
            # Bare host=rig on a ci-config card keeps rig with no spurious "override ignored" warning.
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote="git@github.com:owner/example-org-title-factory.git",
                off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag,
                card={**c_gr, "host": "rig"},
            )
            self.assertIsNone(env)
            self.assertNotIn("WARNING", why)
            self.assertIn("rig-only GitLab repo", why)
            # Explicit --boat base on an excluded GitLab repo remote stays local.
            env, why = mc_boat.explain_boat_route(
                "base", td, repo_remote="gitlab-rig:owner/runner-isolation-test.git",
                off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag,
            )
            self.assertIsNone(env)
            self.assertIn("not in boat-gitlab.allow", why)
            # boatOnly=1 fails closed (explain_boat_route -> None, boat_only_refusal -> non-None).
            env, why = mc_boat.explain_boat_route(
                "auto", td, repo_remote="git@github.com:owner/example-org-title-factory.git",
                off_flag="", cloud_dir=td, generic_env="base", gitlab_flag=flag,
                card={**c_gr, "boatOnly": "1"},
            )
            self.assertIsNone(env)
            self.assertIn("refused: boat-only", mc_boat.boat_only_refusal(env, why, c_gr["id"]) or "")

    def test_meta_and_passing_mentions_do_not_false_positive(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n!owner/ci-config\n!root/mc-boat-e2e-ci\n!owner/runner-isolation-test\n")
            c_self = {
                "id": "autogrind-route-ci-config-to-rig",
                "t": "omp-discord-bot: mc-autogrind/mc-spawn route ci-config and boat-gitlab.allow-excluded cards to rig with rigNeed",
                "n": ("Not fixed on the spot (other-repo): mc-autogrind/mc-spawn live in omp-discord-bot; "
                      "no access to omp-discord-bot or rig-only GitLab owner/ci-config (!owner/ci-config). "
                      "Matched downstream repo name instead of ci-config."),
                "repo": "/home/owner/Github/tools/omp-discord-bot",
            }
            c_receipt = {
                "id": "safo-review-sha-ci-example-org-title-factory",
                "t": "Review freshness check: add GitLab MR review-freshness job to example-org-title-factory",
                "n": ("🧾 Receipt done: Live GitLab CI runs from external example-org-title-factory.yml@owner/ci-config; "
                      "filed rig follow-up card safo-review-sha-ci-config-example-org-title-factory to wire into ci-config."),
            }
            c_passing = {
                "id": "oil-dependabot",
                "t": "oil dependabot MRs !2 !6: browser lane will fail (ci-config installs chromium)",
                "n": "Out of scope: owner/ci-config\nNever edit ci-config/oil.yml",
            }
            # Review r1 P1/P2: bare ci-config as modifier noun, negated verbs, mid-line receipts, follow-up phrasing, examples.
            meta_cases = [
                {"id": "m1", "t": "Fix bug in ci-config detection", "n": ""},
                {"id": "m2", "t": "Add rigNeed to ci-config cards", "n": "", "repo": "/home/u/Github/tools/omp-discord-bot"},
                {"id": "m3", "t": "Add test in ci-config routing", "n": ""},
                {"id": "m4", "t": "Update docs on ci-config routing", "n": ""},
                {"id": "m5", "t": "Move guard into ci-config helper", "n": ""},
                {"id": "m6", "t": "omp-discord-bot: fix routing", "n": "Example: cards touching ci-config/ibkr-monitor.yml were misrouted."},
                {"id": "m7", "t": "Fix ibkr-monitor tests", "n": "Don't edit ibkr-monitor.yml in owner/ci-config."},
                {"id": "m8", "t": "Fix ibkr-monitor tests", "n": "Done. 🧾 Receipt done: wire into ibkr-monitor.yml in owner/ci-config"},
                {"id": "m9", "t": "Fix ibkr-monitor tests", "n": "Created follow-up card to wire into ibkr-monitor.yml in owner/ci-config"},
            ]
            for card, rem in (
                (c_self, "gitlab-rig:owner/omp-discord-bot.git"),
                (c_receipt, "git@github.com:owner/example-org-title-factory.git"),
                (c_passing, "gitlab-rig:owner/omp-discord-bot.git"),
                *((mc, "gitlab-rig:owner/omp-discord-bot.git") for mc in meta_cases),
            ):
                env, why = mc_boat.explain_boat_route(
                    "auto", td, repo_remote=rem, off_flag="", cloud_dir=td, generic_env="base",
                    gitlab_flag=flag, card=card,
                )
                self.assertEqual(env, "base", f"{card['id']} falsely routed local: {why}")

    def test_review_r1_clause_negation_contraction_and_format_regressions(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n!owner/ci-config\n!org/group/ci-config\n!owner/ciconfig\n")
            # Review r1 P1 #1: greedy clause with later preposition/hyphenated token
            for title, want in (
                ("Add job to owner/ci-config to run on merge-request", "owner/ci-config"),
                ("Update pipeline in owner/ci-config to trigger on self-hosted", "owner/ci-config"),
                ("Add review-freshness job in owner/ci-config and open PR in example-org-title-factory", "owner/ci-config"),
                ("Wire review-freshness job into example-org-title-factory.yml in owner/ci-config and update scripts/test_mc_review.py in example-org-title-factory", "owner/ci-config"),
                # Review r1 P1 #2: "not" in normal sentence
                ("Fix job that is not running: update ibkr-monitor.yml in owner/ci-config", "owner/ci-config"),
                # Review r1 P1 #3: apostrophes/contractions on same line
                ("Don't break prod: wire review-freshness into ibkr-monitor.yml in owner/ci-config (it's live)", "owner/ci-config"),
                # Review r1 P2 #8: backticked file, 3-level subgroup, subdir subpath, single-word repo, create/migrate verbs
                ("Wire job into `ibkr-monitor.yml` in owner/ci-config", "owner/ci-config"),
                ("Update org/group/ci-config/templates/review.yml", "org/group/ci-config"),
                ("Create ibkr-monitor.yml in owner/ci-config", "owner/ci-config"),
                ("Migrate .gitlab-ci.yml in owner/ciconfig", "owner/ciconfig"),
            ):
                got = mc_boat.rig_only_gitlab_project(card={"id": "r1", "t": title, "n": ""}, gitlab_flag=flag)
                self.assertEqual(got, want, f"title={title!r}")
            # Review r1 P1 #2: Not fixed on the spot (other-repo): ... when ONLY note names ci-config
            c_note_only = {
                "id": "r1-note-only",
                "t": "Wire review-freshness CI job for example-org-title-factory",
                "n": "Not fixed on the spot (other-repo): wire review-freshness into example-org-title-factory.yml in owner/ci-config",
            }
            self.assertEqual(
                mc_boat.rig_only_gitlab_project(card=c_note_only, gitlab_flag=flag),
                "owner/ci-config",
            )
            # Review r1 P2 #10: gitlab_flag="" must NOT read ./boat-gitlab.allow from CWD
            self.assertEqual(mc_boat.gitlab_allow_file(gitlab_flag=""), "")
            # Review r1 P1 #6: mc_repo_route subpath with generic dir name also present in idx
            import mc_repo_route
            idx_gen = {"omp-discord-bot": "/h/omp-discord-bot", "scripts": "/h/scripts", "tools": "/h/tools",
                       "ci-config": "/h/ci-config", "example-org-title-factory": "/h/example-org-title-factory"}
            self.assertEqual(
                mc_repo_route.find_excluded_repos("outside omp-discord-bot/tools", idx_gen),
                {"/h/omp-discord-bot"},
            )
            self.assertEqual(
                mc_repo_route.explicit_target_repo("lives in omp-discord-bot/scripts/mc_boat.py", idx_gen, generic_names={"tools", "scripts"}),
                "/h/omp-discord-bot",
            )
            # Two-file sentence across two repos must fail closed (conflict), not silently pick the second repo
            self.assertIsNone(
                mc_repo_route.explicit_target_repo(
                    "Wire review-freshness job into example-org-title-factory.yml in owner/ci-config and update scripts/test_mc_review.py in example-org-title-factory",
                    idx_gen,
                )
            )
            # 3-level subgroup slug resolves in mc_repo_route
            self.assertEqual(
                mc_repo_route.explicit_target_repo("Update `ibkr-monitor.yml` in org/group/ci-config", idx_gen),
                "/h/ci-config",
            )

    def test_review_r2_period_prefix_negation_meta_and_edit_regressions(self):
        with tempfile.TemporaryDirectory() as td:
            flag = os.path.join(td, "boat-gitlab.on")
            open(flag, "w").close()
            with open(os.path.join(td, "boat-gitlab.allow"), "w") as f:
                f.write("*\n!owner/ci-config\n!org/ci\n!org/ci.config\n!a/b/ci-config\n")
            # Review r2 P1 #1: trailing period after owner/repo must not break matching.
            for title, want in (
                ("Wire review-freshness into example-org-title-factory.yml in owner/ci-config.", "owner/ci-config"),
                ("Target repo: owner/ci-config. Next sentence.", "owner/ci-config"),
                ("Lives in owner/ci-config. Next sentence.", "owner/ci-config"),
                ("Update oil.yml@owner/ci-config.", "owner/ci-config"),
                # Review r2 P2 #2: subpath prefix headings
                ("ci-config/oil.yml: add review-freshness job", "owner/ci-config"),
                ("owner/ci-config/oil.yml: add review-freshness job", "owner/ci-config"),
                # Review r2 P2 #5: remove/delete/drop from, direct-object owner/repo, gerunds, short/dotted/1-char subpaths
                ("Remove stale job from owner/ci-config", "owner/ci-config"),
                ("Update owner/ci-config to pin runner", "owner/ci-config"),
                ("Harden owner/ci-config pipeline", "owner/ci-config"),
                ("Updating example-org-title-factory.yml in owner/ci-config", "owner/ci-config"),
                ("Adding review-freshness job to owner/ci-config", "owner/ci-config"),
                ("Update org/ci/.gitlab-ci.yml", "org/ci"),
                ("Update org/ci.config/.gitlab-ci.yml", "org/ci.config"),
                ("Update a/b/ci-config/.gitlab-ci.yml", "a/b/ci-config"),
            ):
                got = mc_boat.rig_only_gitlab_project(card={"id": "r2", "t": title, "n": ""}, gitlab_flag=flag)
                self.assertEqual(got, want, f"positive title={title!r}")
            # Review r2 P2 #3 & #4: negated edit verbs, curly apostrophe, compound modifiers, follow-up without 'card', pipe receipts.
            for label, t, n in (
                ("wont", "Won't edit example-org-title-factory.yml in owner/ci-config", ""),
                ("will-not", "Will not edit example-org-title-factory.yml in owner/ci-config", ""),
                ("didnt", "Didn't wire review-freshness into example-org-title-factory.yml in owner/ci-config", ""),
                ("shouldnt", "Shouldn't edit example-org-title-factory.yml in owner/ci-config", ""),
                ("unable", "Unable to edit example-org-title-factory.yml in owner/ci-config", ""),
                ("curly", "Don\u2019t edit example-org-title-factory.yml in owner/ci-config", ""),
                ("compound-mod", "omp-discord-bot: add rigNeed to ci-config and boat-gitlab.allow cards", ""),
                ("host-mod", "omp-discord-bot: fix bug in ci-config host detection", ""),
                ("pipe-mod", "omp-discord-bot: fix bug in ci-config pipeline routing", ""),
                ("pr-mod", "omp-discord-bot: fix bug in ci-config pr handler", ""),
                ("copy-from", "Copy template from ci-config into omp-discord-bot", ""),
                ("followup-nocard", "Fix ibkr-monitor tests", "Filed a follow-up to wire review-freshness into example-org-title-factory.yml in owner/ci-config"),
                ("pipe-receipt", "Fix MCP", "Fix MCP | 🧾 Receipt blocked (11-26 16:26, pane p): wire job into example-org-title-factory.yml in owner/ci-config"),
            ):
                got = mc_boat.rig_only_gitlab_project(card={"id": f"r2-{label}", "t": t, "n": n}, gitlab_flag=flag)
                self.assertIsNone(got, f"false positive {label}: got {got!r}")
            # Review r2 P3 #7: non-excluded explicit GitHub remote with colliding basename must not be overridden by card["repo"] basename.
            got_gh = mc_boat.rig_only_gitlab_project(
                card={"id": "r2-gh", "t": "Fix readme", "repo": "/home/u/Github/public/ci-config"},
                repo_remote="https://github.com/owner/ci-config.git",
                gitlab_flag=flag,
            )
            self.assertIsNone(got_gh)
            # Review r2 P2 #6: multi-file clause in mc_repo_route resolves target repo instead of stopping on second filename.
            import mc_repo_route
            self.assertEqual(
                mc_repo_route.explicit_target_repo(
                    "Wire review-freshness job + scripts/test_mc_review.py into ibkr-monitor.yml in owner/omp-discord-bot",
                    {"omp-discord-bot": "/h/omp-discord-bot", "ibkr-monitor": "/h/ibkr-monitor"},
                ),
                "/h/omp-discord-bot",
            )

    def test_mc_spawn_lane_model_treats_ci_config_as_local_without_poisoning_cache(self):
        sp = _load_script("mc-spawn")
        sp._ENV_CACHE.clear()
        with tempfile.TemporaryDirectory() as td:
            subprocess.run(["git", "init", "-q", td], check=True)
            subprocess.run(["git", "-C", td, "remote", "add", "origin", "gitlab-rig:owner/ibkr-monitor.git"], check=True)
            conf = {"neonModel": "antigravity-cli/gemini-4-neon", "boatClaudeModel": "anthropic/claude-opus-5-5"}
            c_ci = {
                "id": "safo-review-sha-ci-config-ibkr-monitor",
                "t": "Review freshness check: wire review-freshness job into ibkr-monitor.yml in owner/ci-config (Host: rig)",
            }
            with mock.patch.object(mc_boat, "resolve_boat_env", return_value="base"):
                lane_m, _ = sp.lane_model(
                    "antigravity-cli/gemini-4-neon", "auto", td, conf=conf, card=c_ci, card_id=c_ci["id"],
                )
                self.assertIsNone(lane_m)
                lane_m2, _ = sp.lane_model(
                    "antigravity-cli/gemini-4-neon", "auto", td, conf=conf,
                    card={"id": "regular-ibkr", "t": "Fix ibkr-monitor alert"}, card_id="regular-ibkr",
                )
                self.assertEqual(lane_m2, "antigravity-cli/gemini-4-neon")

    def test_autogrind_run_routes_ci_config_to_rig_with_rigneed_and_ci_config_repo(self):
        ag = _load_script("mc-autogrind")
        with tempfile.TemporaryDirectory() as td:
            c = {
                "id": "safo-review-sha-ci-config-example-org-title-factory",
                "t": "Review freshness check: wire review-freshness job into example-org-title-factory.yml in owner/ci-config and land PR (Host: rig)",
                "n": "",
                "s": "planned",
                "area": "meta-dev",
                "stack": "meta-dev",
            }
            ci_repo = os.path.join(td, "Github", "tools", "ci-config")
            gr_repo = os.path.join(td, "Github", "example-org", "example-org-title-factory")
            for rp, rem in (
                (ci_repo, "gitlab-rig:owner/ci-config.git"),
                (gr_repo, "git@github.com:owner/example-org-title-factory.git"),
            ):
                os.makedirs(rp, exist_ok=True)
                subprocess.run(["git", "init", "-q", rp], check=True)
                subprocess.run(["git", "-C", rp, "remote", "add", "origin", rem], check=True)
            # 1) repo_choice picks ci-config over downstream repo (even with passing ~/Github path in note)
            #    and write_task_from_card emits Host+rigNeed.
            c_with_path = {
                **c,
                "n": f"Found in {gr_repo}; wire into example-org-title-factory.yml in owner/ci-config",
            }
            old_root, old_repos, old_mcdir = ag.REPO_ROOT, ag._REPOS, ag.MCDIR
            ag.REPO_ROOT = os.path.join(td, "Github")
            ag._REPOS = None
            ag.MCDIR = os.path.join(td, "mc-write")
            try:
                picked, how = ag.repo_choice(c_with_path, "", "meta-dev")
                self.assertEqual((os.path.realpath(picked), how), (os.path.realpath(ci_repo), "named"))
                tp_gen = ag.write_task_from_card(c)
                self.assertIn("Host: rig (rig-only GitLab repo: owner/ci-config", open(tp_gen, encoding="utf-8").read())
            finally:
                ag.REPO_ROOT, ag._REPOS, ag.MCDIR = old_root, old_repos, old_mcdir
            # 2) Even when an existing task has no Host: line and repo_choice returns a Boat-eligible repo,
            #    ag.run() forces --boat off with rigNeed, upgrades stale Boat fallback rigNeed, and avoids
            #    spurious warnings on bare boat="off".
            c_bare_off = {**c, "boat": "off", "rigNeed": "Boat fallback: lanes full"}
            _, launched, mc_cmds, log_text = TestAutogrindBoatFallbackGuard._run_autogrind_hermetic(
                self, ag, td, [c_bare_off], dry_run=False, lane_map={c["id"]: "claude"},
            )
            self.assertEqual(len(launched), 1, log_text)
            row = launched[0]
            self.assertEqual(row["boat"], "off")
            self.assertEqual(mc_boat.named_rig_need(row["rig_need"]), "rig-only GitLab repo")
            self.assertIn("owner/ci-config", row["rig_need"])
            self.assertNotIn("WARNING --boat off names no rig need", log_text)
            self.assertTrue(
                any(cmd[1:4] == ["field", c["id"], "rigNeed"] and "owner/ci-config" in cmd[4] for cmd in mc_cmds),
                mc_cmds,
            )
            self.assertIn("rig-only GitLab", log_text)

    def test_parenthetical_direct_file_meta_of_and_bang_pattern_guards(self):
        import time
        import mc_repo_route
        ag = _load_script("mc-autogrind")
        # ReDoS regression: named_rig_need must be O(N) on long hyphenated strings. CPU time: a busy runner does not count.
        t0 = time.thread_time()
        self.assertIsNone(mc_boat.named_rig_need("a-" * 20000))
        self.assertLess(time.thread_time() - t0, 1.5)
        self.assertEqual(mc_boat.named_rig_need("owner/ci-config"), "rig-only GitLab repo")
        # Real card safo-review-sha-ci-oil-ciconfig and variants must route to owner/ci-config.
        for title in (
            "Review freshness check: wire GitLab MR review-freshness job in oil.yml (owner/ci-config on rig)",
            "Review freshness check: wire GitLab MR review-freshness job in oil.yml (ci-config on rig)",
            "Wire review-freshness job in oil.yml (owner/ci-config, Host: rig)",
            "Wire review-freshness job in oil.yml (owner/ci-config; Host: rig)",
            "Wire external ci-config mc-dashboard.yml with review-freshness",
            "Update oil.yml of owner/ci-config",
            "Add the new review-freshness CI check along with the scripts/mc_review.py parity tests "
            "and updated workflow rules to example-org-title-factory.yml in owner/ci-config",
        ):
            self.assertEqual(
                mc_boat.rig_only_gitlab_project(card={"t": title, "n": ""}, check_remote=False),
                "owner/ci-config",
                title,
            )
        # Repo: line in card note (before task file exists) and H1 task header prefix both match.
        self.assertEqual(
            mc_boat.rig_only_gitlab_project(card={"t": "Fix lint", "n": "Repo: ~/Github/tools/ci-config"}, check_remote=False),
            "owner/ci-config",
        )
        self.assertEqual(
            mc_boat.rig_only_gitlab_project(
                card={"t": "Fix lint", "n": ""},
                task_text="# Task: ci-config/oil.yml: add review-freshness job\n",
                check_remote=False,
            ),
            "owner/ci-config",
        )
        # Meta-dev cards using direct-object meta modifiers, meta-noun `of <qual>`, code-file parens,
        # note body `proj:` prose, `!owner/repo`, or bare `(ci-config)` stay None.
        for title, note in (
            ("omp-discord-bot: fix routing of owner/ci-config cards", ""),
            ("omp-discord-bot: fix detection of owner/ci-config in mc_boat.py", ""),
            ("omp-discord-bot: update handling of owner/ci-config and boat-gitlab.allow", ""),
            ("omp-discord-bot: add rigNeed to owner/ci-config cards", ""),
            ("omp-discord-bot: fix owner/ci-config routing in mc-autogrind", ""),
            ("omp-discord-bot: wire owner/ci-config detection into mc-autogrind", ""),
            ("omp-discord-bot: add owner/ci-config tests to test_mc_boat.py", ""),
            ("omp-discord-bot: update owner/ci-config handling", ""),
            ("omp-discord-bot: add owner/ci-config to boat-gitlab.allow", ""),
            ("omp-discord-bot: add `owner/ci-config` to the boat-gitlab.allow", ""),
            ("omp-discord-bot: remove owner/ci-config from boat-gitlab.allow", ""),
            ("omp-discord-bot: fix `owner/ci-config` and `root/mc-boat-e2e-ci` routing", ""),
            ("omp-discord-bot: add routing to `owner/ci-config` and `root/mc-boat-e2e-ci` cards", ""),
            ("omp-discord-bot: fix mc_boat.py (ci-config)", ""),
            ("omp-discord-bot: fix mc_boat.py (owner/ci-config)", ""),
            ("omp-discord-bot: fix scripts/mc_boat.py (owner/ci-config)", ""),
            ("omp-discord-bot: update boat-gitlab.allow (!owner/ci-config, !root/mc-boat-e2e-ci)", ""),
            ("omp-discord-bot: fix routing (ci-config)", ""),
            ("omp-discord-bot: fix routing (e.g. owner/ci-config)", ""),
            ("omp-discord-bot: check !owner/ci-config/oil.yml exclusion syntax", ""),
            ("omp-discord-bot: audit allowlist", "owner/ci-config: currently misrouted to Boat\nci-config: excluded in boat-gitlab.allow"),
        ):
            self.assertIsNone(
                mc_boat.rig_only_gitlab_project(card={"t": title, "n": note}, check_remote=False),
                (title, note),
            )
        # `!owner/repo` and bare `!repo` exclusion syntax must not vote as target repos in mc_repo_route or mc-autogrind repo_choice.
        idx = {
            "ci-config": "/home/u/Github/tools/ci-config",
            "omp-discord-bot": "/home/u/Github/tools/omp-discord-bot",
            "oil": "/home/u/Github/example-org/oil",
        }
        self.assertIsNone(
            mc_repo_route.explicit_target_repo("Updated boat-gitlab.allow lives in !owner/ci-config", idx)
        )
        self.assertEqual(
            ag.repo_choice(
                {"t": "Fix boat-gitlab.allow exclusions", "n": "Excludes !owner/ci-config and !ci-config; lives in omp-discord-bot"},
                "",
                "meta-dev",
                idx=idx,
                nested={},
                cmds={},
            ),
            ("/home/u/Github/tools/omp-discord-bot", "named"),
        )
        self.assertEqual(
            ag.repo_choice(
                {"t": "Fix exclusions", "n": "Excludes !ci-config"},
                "",
                "no-such-stack",
                idx=idx,
                nested={},
                cmds={},
            ),
            (None, "the card and task name no git repo"),
        )
        # Real card safo-review-sha-ci-oil-ciconfig must route to ci-config (never oil), even when oil is cloned.
        self.assertEqual(
            ag.repo_choice(
                {"t": "Review freshness check: wire GitLab MR review-freshness job in oil.yml (owner/ci-config on rig)", "n": ""},
                "",
                "meta-dev",
                idx=idx,
                nested={},
                cmds={},
            ),
            ("/home/u/Github/tools/ci-config", "named"),
        )

    def test_autogrind_start_now_routes_ci_config_to_rig_with_rigneed(self):
        ag = _load_script("mc-autogrind")
        with tempfile.TemporaryDirectory() as td:
            ci_repo = os.path.join(td, "Github", "tools", "ci-config")
            os.makedirs(ci_repo, exist_ok=True)
            subprocess.run(["git", "init", "-q", "-b", "main", ci_repo], check=True)
            subprocess.run(["git", "-C", ci_repo, "config", "user.email", "t@t"], check=True)
            subprocess.run(["git", "-C", ci_repo, "config", "user.name", "t"], check=True)
            with open(os.path.join(ci_repo, "oil.yml"), "w", encoding="utf-8") as f:
                f.write("stages: [test]\n")
            subprocess.run(["git", "-C", ci_repo, "add", "oil.yml"], check=True)
            subprocess.run(["git", "-C", ci_repo, "commit", "-q", "-m", "init"], check=True)
            subprocess.run(["git", "-C", ci_repo, "remote", "add", "origin", "gitlab-rig:owner/ci-config.git"], check=True)
            subprocess.run(["git", "-C", ci_repo, "update-ref", "refs/remotes/origin/main", "HEAD"], check=True)
            c_title = {
                "id": "safo-review-sha-ci-oil-ciconfig",
                "t": "Review freshness check: wire GitLab MR review-freshness job in oil.yml (owner/ci-config on rig)",
                "n": "",
                "s": "partial",
                "area": "meta-dev",
                "stack": "meta-dev",
            }
            c_remote = {
                "id": "ci-remote-only",
                "t": "Tighten pipeline rules",
                "n": "",
                "s": "partial",
                "area": "meta-dev",
                "stack": "meta-dev",
                "repo": ci_repo,
            }
            for c in (c_title, c_remote):
                spawned_cmds = []
                mc_calls = []

                def fake_spawn(cmd):
                    spawned_cmds.append(list(cmd))
                    return subprocess.CompletedProcess(cmd, 0, "ok", "")

                def fake_mc(args):
                    mc_calls.append(list(args))
                    return subprocess.CompletedProcess(args, 0, "ok", "")

                old = (ag.REPO_ROOT, ag._REPOS, ag.MCDIR, ag.LEDGER, ag.LAUNCHER, ag.SP.MC, ag.SP.card_list, ag.SP.panes, ag.SP.card_live_job)
                ag.REPO_ROOT = os.path.join(td, "Github")
                ag._REPOS = None
                ag.MCDIR = os.path.join(td, "mc")
                ag.LEDGER = os.path.join(td, "ledger.jsonl")
                ag.LAUNCHER = "/bin/true"
                ag.SP.MC = os.path.join(td, "nonexistent-mc-bin")
                ag.SP.card_list = lambda c=c: [c]
                ag.SP.panes = lambda: []
                ag.SP.card_live_job = lambda cid, p, cards: None
                try:
                    res = ag.start_now(c["id"], spawn=fake_spawn, mc_run=fake_mc)
                finally:
                    ag.REPO_ROOT, ag._REPOS, ag.MCDIR, ag.LEDGER, ag.LAUNCHER, ag.SP.MC, ag.SP.card_list, ag.SP.panes, ag.SP.card_live_job = old
                self.assertEqual(res["result"], "started", (c["id"], res))
                self.assertEqual(len(spawned_cmds), 1)
                cmd = spawned_cmds[0]
                self.assertIn("--boat", cmd)
                self.assertEqual(cmd[cmd.index("--boat") + 1], "off", cmd)
                self.assertIn("--rig-need", cmd)
                self.assertIn("owner/ci-config", cmd[cmd.index("--rig-need") + 1], cmd)
                self.assertEqual(mc_boat.named_rig_need(cmd[cmd.index("--rig-need") + 1]), "rig-only GitLab repo")
                self.assertTrue(
                    any(a[:3] == ["field", c["id"], "rigNeed"] and "owner/ci-config" in a[3] for a in mc_calls),
                    mc_calls,
                )
                self.assertTrue(
                    any(a[:3] == ["field", c["id"], "task"] for a in mc_calls),
                    mc_calls,
                )

    def test_compound_edit_clauses_and_from_verb_scoping(self):
        positives = [
            "Create branch and update owner/ci-config",
            "Add test and remove old job from owner/ci-config",
            "Fix typo and update ci-config example-org.yml",
            "Bump version and edit owner/ci-config",
        ]
        for title in positives:
            c = {"id": "c-compound-pos", "t": title, "n": ""}
            self.assertEqual(
                mc_boat.rig_only_gitlab_project(card=c, allow_file=""),
                "owner/ci-config",
                title,
            )

        negatives = [
            "Remove old test and copy template from owner/ci-config",
            "Create branch and add owner/ci-config to boat-gitlab.allow",
            "Create branch and update owner/ci-config cards",
        ]
        for title in negatives:
            c = {"id": "c-compound-neg", "t": title, "n": ""}
            self.assertIsNone(
                mc_boat.rig_only_gitlab_project(card=c, allow_file=""),
                title,
            )

        import time
        t0 = time.process_time()
        evil = "add " + ("a." * 10000) + " and update " + ("b-" * 10000) + " in owner/other"
        self.assertIsNone(
            mc_boat.rig_only_gitlab_project(card={"id": "c-redos", "t": evil, "n": ""}, allow_file="")
        )
        self.assertLess(time.process_time() - t0, 0.25)  # CPU time: the CI host is loaded

    def test_github_url_and_github_qualifier_not_hijacked_as_rig_only_gitlab(self):
        for title in (
            "Update foo.yml in https://github.com/owner/ci-config.git",
            "Update foo.yml in git@github.com:owner/ci-config.git",
            "Repo: owner/ci-config (GitHub)",
            "Update foo.yml in GitHub owner/ci-config",
        ):
            self.assertIsNone(
                mc_boat.rig_only_gitlab_project(card={"id": "c-gh", "t": title, "n": ""}, allow_file=""),
                title,
            )
        # DiffReviewR1 Major #3: prepositions after "GitHub" must NOT be stripped before excluded GitLab targets.
        for title in (
            "Disable GitHub in ci-config",
            "Update foo.yml for GitHub in owner/ci-config",
            "Mirror from GitHub into owner/ci-config",
        ):
            self.assertEqual(
                mc_boat.rig_only_gitlab_project(card={"id": "c-gh-prep", "t": title, "n": ""}, allow_file=""),
                "owner/ci-config",
                title,
            )


class TestOrphanGitLabGatedGitHubPrRouting(unittest.TestCase):
    """Card prguard-route-gitlab-gated-github-pr-to-rig (Layer 3): spawn-time safety net in mc_boat.py."""

    def setUp(self):
        mc_boat._GITLAB_PROJ_CACHE.clear()

    def test_named_rig_need_matches_gitlab_gated_rig_need(self):
        kit_bin = os.path.join(os.path.dirname(HERE), "kit", "bin")
        if kit_bin not in sys.path:
            sys.path.insert(0, kit_bin)
        import mc_orphans
        self.assertEqual(mc_boat.named_rig_need("rig GitLab CI"), "rig GitLab CI")
        self.assertEqual(mc_boat.named_rig_need(mc_orphans.GITLAB_GATED_RIG_NEED), "rig GitLab CI")
        self.assertEqual(mc_boat.named_rig_need("Host: rig (rig GitLab CI: GitLab-gated repo)"), "rig GitLab CI")
        # Card stamped boat=off + GITLAB_GATED_RIG_NEED stays local even with boatOnly=1 (fails closed)
        card = {
            "id": "orphan-pr-example-org-title-factory-52",
            "boat": "off",
            "rigNeed": mc_orphans.GITLAB_GATED_RIG_NEED,
            "boatOnly": "1",
        }
        env, why = mc_boat.explain_boat_route(
            "auto", None, repo_remote="git@github.com:owner/example-org-title-factory.git",
            off_flag="", generic_env="base", card=card,
        )
        self.assertIsNone(env)
        self.assertEqual(why, "card boat=off (rig need: rig GitLab CI)")
        self.assertIsNotNone(mc_boat.boat_only_refusal(env, why, card_id=card["id"]))

    def test_explicit_config_repos_env_and_file_route_unstamped_orphan_pr_to_rig(self):
        gh_remote = "git@github.com:owner/example-org-title-factory.git"
        card = {
            "id": "orphan-pr-example-org-title-factory-52",
            "l": "https://github.com/owner/example-org-title-factory/pull/52",
        }
        # (a) Explicit gitlab_gated_repos kwarg (list and comma-separated str), auto & explicit --boat base
        for mode in ("auto", "base"):
            env, why = mc_boat.explain_boat_route(
                mode, None, repo_remote=gh_remote, off_flag="", generic_env="base", card=card,
                gitlab_gated_repos=["owner/example-org-title-factory"],
            )
            self.assertIsNone(env)
            self.assertEqual(why, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

        env_s, why_s = mc_boat.explain_boat_route(
            "auto", None, repo_remote="", off_flag="", generic_env="base", card=card,
            gitlab_gated_repos="other/repo, owner/example-org-title-factory",
        )
        self.assertIsNone(env_s)
        self.assertEqual(why_s, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

        # (b) MC_GITLAB_GATED_REPOS env var
        with mock.patch.dict(os.environ, {"MC_GITLAB_GATED_REPOS": "owner/example-org-title-factory"}):
            env_e, why_e = mc_boat.explain_boat_route(
                "auto", None, repo_remote=gh_remote, off_flag="", generic_env="base", card=card,
            )
            self.assertIsNone(env_e)
            self.assertEqual(why_e, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

        # (c) gitlab_gated_file kwarg and MC_GITLAB_GATED_FILE env var (with # comments)
        with tempfile.TemporaryDirectory() as td:
            cfg = os.path.join(td, "gitlab-gated-repos.txt")
            with open(cfg, "w") as f:
                f.write("# comment line\nowner/example-org-title-factory  # inline comment\n")
            env_f, why_f = mc_boat.explain_boat_route(
                "auto", None, repo_remote=gh_remote, off_flag="", generic_env="base", card=card,
                gitlab_gated_file=cfg,
            )
            self.assertIsNone(env_f)
            self.assertEqual(why_f, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

            with mock.patch.dict(os.environ, {"MC_GITLAB_GATED_FILE": cfg}):
                env_fe, why_fe = mc_boat.explain_boat_route(
                    "auto", None, repo_remote=gh_remote, off_flag="", generic_env="base", card=card,
                )
                self.assertIsNone(env_fe)
                self.assertEqual(why_fe, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

        # (d) Non-orphan card on the same repo stays Boat-eligible
        env_reg, _ = mc_boat.explain_boat_route(
            "auto", None, repo_remote=gh_remote, off_flag="", generic_env="base",
            card={"id": "regular-example-org-card"},
            gitlab_gated_repos=["owner/example-org-title-factory"],
        )
        self.assertEqual(env_reg, "base")

        # (e) boatOnly=1 fails closed when unstamped orphan-pr-* routes to local rig
        bo_card = dict(card, boatOnly="1")
        env_bo, why_bo = mc_boat.explain_boat_route(
            "auto", None, repo_remote=gh_remote, off_flag="", generic_env="base", card=bo_card,
            gitlab_gated_repos=["owner/example-org-title-factory"],
        )
        self.assertIsNone(env_bo)
        self.assertEqual(why_bo, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)
        refusal = mc_boat.boat_only_refusal(env_bo, why_bo, card_id=bo_card["id"])
        self.assertIsNotNone(refusal)
        self.assertIn(mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON, refusal)

    def test_cwd_non_origin_gitlab_remote_prstate_and_api_parity(self):
        with tempfile.TemporaryDirectory() as td:
            subprocess.run(["git", "init", "-q", td], check=True)
            subprocess.run(["git", "-C", td, "remote", "add", "origin", "git@github.com:owner/example-org-title-factory.git"], check=True)
            subprocess.run(["git", "-C", td, "remote", "add", "gitlab", "gitlab-rig:owner/example-org-title-factory.git"], check=True)
            card = {
                "id": "orphan-pr-example-org-title-factory-52",
                "l": "https://github.com/owner/example-org-title-factory/pull/52",
            }
            prstate_no_ci = os.path.join(td, "prstate-noci.json")
            with open(prstate_no_ci, "w") as f:
                json.dump({"cards": {card["id"]: {"pr": card["l"], "state": "no-ci"}}}, f)

            # (a) repo_remote=None (live mc-spawn path) + API unreachable + prstate=no-ci -> local rig
            with mock.patch.dict(os.environ, {"MC_GITLAB_GATED_API": "off", "MC_ORPHAN_GITLAB_PROJECTS": "off"}):
                env, why = mc_boat.explain_boat_route(
                    "auto", td, off_flag="", generic_env="base", card=card, prstate_path=prstate_no_ci,
                )
                self.assertIsNone(env)
                self.assertEqual(why, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

                # (b) Same checkout, but prstate has NO entry (unknown GH CI) and API unreachable -> stays Boat-eligible
                env_u, _ = mc_boat.explain_boat_route(
                    "auto", td, off_flag="", generic_env="base", card=card, prstate_path="off",
                )
                self.assertEqual(env_u, "base")

                # (c) prstate has stale URL under cid, falls back to matching normalized PR URL across cards.values()
                prstate_fallback = os.path.join(td, "prstate-fb.json")
                with open(prstate_fallback, "w") as f:
                    json.dump({"cards": {
                        card["id"]: {"pr": "https://github.com/owner/example-org-title-factory/pull/999", "state": "ready"},
                        "source-card": {"pr": "https://github.com/owner/example-org-title-factory/pull/52/files#diff", "state": "no-ci"},
                    }}, f)
                env_fb, why_fb = mc_boat.explain_boat_route(
                    "auto", td, off_flag="", generic_env="base", card=card, prstate_path=prstate_fallback,
                )
                self.assertIsNone(env_fb)
                self.assertEqual(why_fb, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

            # (d) Active GitHub CI in prstate (ready / ci-pending / ci-failing) keeps card Boat-eligible even with active GitLab CI
            gl_active = os.path.join(td, "gl-active.json")
            with open(gl_active, "w") as f:
                json.dump({
                    "owner/example-org-title-factory": {
                        "archived": False,
                        "ci_config_path": "example-org-title-factory.yml@owner/ci-config",
                    }
                }, f)
            for st in ("ready", "ci-pending", "ci-failing"):
                ps = os.path.join(td, f"prstate-{st}.json")
                with open(ps, "w") as f:
                    json.dump({"cards": {card["id"]: {"pr": card["l"], "state": st}}}, f)
                with mock.patch.dict(os.environ, {"MC_ORPHAN_GITLAB_PROJECTS": gl_active}):
                    env_act, _ = mc_boat.explain_boat_route(
                        "auto", td, off_flag="", generic_env="base", card=card, prstate_path=ps,
                    )
                    self.assertEqual(env_act, "base", st)

            # (e) Definitive archived or no-ci.yml GitLab project overrides non-origin gitlab remote even with prstate=no-ci
            for proj_val in (
                {"archived": True, "ci_config_path": "example-org-title-factory.yml@owner/ci-config"},
                {"archived": False, "ci_config_path": "no-ci.yml@owner/ci-config"},
                {"archived": False, "ci_config_path": "no-ci.yml"},
            ):
                gl_inact = os.path.join(td, "gl-inact.json")
                with open(gl_inact, "w") as f:
                    json.dump({"owner/example-org-title-factory": proj_val}, f)
                with mock.patch.dict(os.environ, {"MC_ORPHAN_GITLAB_PROJECTS": gl_inact}):
                    env_in, _ = mc_boat.explain_boat_route(
                        "auto", td, off_flag="", generic_env="base", card=card, prstate_path=prstate_no_ci,
                    )
                    self.assertEqual(env_in, "base", proj_val)

            # (f) Active GitLab CI fires even when prstate is conflicts or absent
            ps_conf = os.path.join(td, "prstate-conf.json")
            with open(ps_conf, "w") as f:
                json.dump({"cards": {card["id"]: {"pr": card["l"], "state": "conflicts"}}}, f)
            with mock.patch.dict(os.environ, {"MC_ORPHAN_GITLAB_PROJECTS": gl_active}):
                for ps_arg in (ps_conf, "off"):
                    env_c, why_c = mc_boat.explain_boat_route(
                        "auto", td, off_flag="", generic_env="base", card=card, prstate_path=ps_arg,
                    )
                    self.assertIsNone(env_c)
                    self.assertEqual(why_c, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

            # (g) Explicit repo_remote="" or repo_remote="git@github.com:..." NEVER shells out to git_remote_urls(cwd)
            with mock.patch.object(mc_boat, "git_remote_urls", side_effect=AssertionError("must not call git_remote_urls")):
                with mock.patch.dict(os.environ, {"MC_ORPHAN_GITLAB_PROJECTS": "off"}):
                    self.assertIsNone(mc_boat.orphan_gitlab_gated_github_pr_local_reason(
                        card=card, repo_remote="", cwd=td, prstate_path=prstate_no_ci,
                    ))
                    env_r, _ = mc_boat.explain_boat_route(
                        "auto", td, repo_remote="git@github.com:owner/example-org-title-factory.git",
                        off_flag="", generic_env="base", card=card, prstate_path=prstate_no_ci,
                    )
                    self.assertEqual(env_r, "base")

    def test_cross_namespace_third_party_guard_and_local_gitlab_ci_yml(self):
        with tempfile.TemporaryDirectory() as td:
            gl_fx = os.path.join(td, "gl.json")
            with open(gl_fx, "w") as f:
                json.dump({
                    "owner/example-org-title-factory": {
                        "archived": False,
                        "ci_config_path": "example-org-title-factory.yml@owner/ci-config",
                    },
                    "owner/omp-discord-bot": {
                        "archived": False,
                        "ci_config_path": "omp-discord-bot.yml@owner/ci-config",
                    },
                    "owner/inline-ci-repo": {
                        "archived": False,
                        "ci_config_path": "",
                    },
                }, f)
            with mock.patch.dict(os.environ, {"MC_ORPHAN_GITLAB_PROJECTS": gl_fx, "MC_GITLAB_OWNER": "owner",
                                              "MC_PR_OWNERS": "owner,acme/example-org-title-factory"}):
                # (a) Cross-namespace mirror: acme/example-org-title-factory -> matches owner/example-org-title-factory
                env_cn, why_cn = mc_boat.explain_boat_route(
                    "auto", None, repo_remote="git@github.com:acme/example-org-title-factory.git",
                    off_flag="", generic_env="base",
                    card={"id": "orphan-pr-example-org-title-factory-52", "l": "https://github.com/acme/example-org-title-factory/pull/52"},
                )
                self.assertIsNone(env_cn)
                self.assertEqual(why_cn, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

                # (b) Third-party colliding basename (upstream-org/omp-discord-bot) must NOT match owner/omp-discord-bot
                self.assertIsNone(mc_boat.orphan_gitlab_gated_github_pr_local_reason(
                    card={"id": "orphan-pr-omp-discord-bot-9", "l": "https://github.com/upstream-org/omp-discord-bot/pull/9"},
                    repo_remote="git@github.com:upstream-org/omp-discord-bot.git",
                ))

                # (c) Pure GitHub repo (vertex-research-public) not in GitLab -> stays Boat-eligible
                env_pub, _ = mc_boat.explain_boat_route(
                    "auto", None, repo_remote="git@github.com:owner/vertex-research-public.git",
                    off_flag="", generic_env="base",
                    card={"id": "orphan-pr-vertex-research-public-422", "l": "https://github.com/owner/vertex-research-public/pull/422"},
                )
                self.assertEqual(env_pub, "omp-public")

                # (d) Empty ci_config_path + .gitlab-ci.yml present in cwd (when repo_remote=None)
                subprocess.run(["git", "init", "-q", td], check=True)
                subprocess.run(["git", "-C", td, "remote", "add", "origin", "git@github.com:owner/inline-ci-repo.git"], check=True)
                card_in = {"id": "orphan-pr-inline-ci-repo-7", "l": "https://github.com/owner/inline-ci-repo/pull/7"}
                env_no_yml, _ = mc_boat.explain_boat_route("auto", td, off_flag="", generic_env="base", card=card_in)
                self.assertEqual(env_no_yml, "base")
                open(os.path.join(td, ".gitlab-ci.yml"), "w").close()
                env_yml, why_yml = mc_boat.explain_boat_route("auto", td, off_flag="", generic_env="base", card=card_in)
                self.assertIsNone(env_yml)
                self.assertEqual(why_yml, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

                # (e) Task header `# Task: finish PR #52 (owner/example-org-title-factory)` when card.l is absent
                env_th, why_th = mc_boat.explain_boat_route(
                    "auto", None, repo_remote="", off_flag="", generic_env="base",
                    card={"id": "orphan-pr-example-org-title-factory-52"},
                    task_text="# Task: finish PR #52 (owner/example-org-title-factory)\nFlow: full\n",
                )
                self.assertIsNone(env_th)
                self.assertEqual(why_th, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

    def test_live_gitlab_api_gating_and_cache(self):
        with tempfile.TemporaryDirectory() as td:
            tok = os.path.join(td, "token")
            with open(tok, "w") as f:
                f.write("glpat-test-token\n")
            subprocess.run(["git", "init", "-q", td], check=True)
            subprocess.run(["git", "-C", td, "remote", "add", "origin", "git@github.com:owner/example-org-title-factory.git"], check=True)
            card = {"id": "orphan-pr-example-org-title-factory-52", "l": "https://github.com/owner/example-org-title-factory/pull/52"}

            class _Resp:
                def __init__(self, body):
                    self._b = io.BytesIO(json.dumps(body).encode())
                def __enter__(self):
                    return self._b
                def __exit__(self, *a):
                    return False

            calls = []
            def _fake_urlopen(req, timeout=None):
                calls.append((req.full_url, timeout))
                return _Resp({"archived": False, "ci_config_path": "example-org-title-factory.yml@owner/ci-config"})

            env_patch = {
                "MC_GITLAB_GATED_API": "",
                "OMP_GITLAB_TOKEN_FILE": tok,
                "MC_GITLAB_API": "http://127.0.0.1:8080/api/v4",
            }
            with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch("urllib.request.urlopen", side_effect=_fake_urlopen):
                os.environ.pop("MC_ORPHAN_GITLAB_PROJECTS", None)
                # (a) Explicit repo_remote prevents live API calls even when MC_GITLAB_GATED_API is enabled
                env_expl, _ = mc_boat.explain_boat_route(
                    "auto", td, repo_remote="git@github.com:owner/example-org-title-factory.git",
                    off_flag="", generic_env="base", card=card,
                )
                self.assertEqual(env_expl, "base")
                self.assertEqual(len(calls), 0)

                # (b) repo_remote=None queries live API once and caches for 60s
                env1, why1 = mc_boat.explain_boat_route("auto", td, off_flag="", generic_env="base", card=card)
                env2, why2 = mc_boat.explain_boat_route("auto", td, off_flag="", generic_env="base", card=card)
                self.assertIsNone(env1)
                self.assertEqual(why1, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)
                self.assertIsNone(env2)
                self.assertEqual(why2, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)
                self.assertEqual(len(calls), 1)
                self.assertIn("/projects/owner%2Fexample-org-title-factory", calls[0][0])

            # (c) MC_GITLAB_GATED_API="off" blocks live API even when repo_remote=None
            mc_boat._GITLAB_PROJ_CACHE.clear()
            with mock.patch.dict(os.environ, {"MC_GITLAB_GATED_API": "off", "OMP_GITLAB_TOKEN_FILE": tok}), \
                    mock.patch("urllib.request.urlopen", side_effect=AssertionError("must not call live API")):
                os.environ.pop("MC_ORPHAN_GITLAB_PROJECTS", None)
                env_off, _ = mc_boat.explain_boat_route("auto", td, off_flag="", generic_env="base", card=card)
                self.assertEqual(env_off, "base")

            # (d) HTTP 404 is negatively cached (1 HTTP call across 2 lookups); transient 500/URLError is NOT cached
            import urllib.error
            mc_boat._GITLAB_PROJ_CACHE.clear()
            calls_404 = []
            def _fake_404(req, timeout=None):
                calls_404.append(req.full_url)
                raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, None)
            with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch("urllib.request.urlopen", side_effect=_fake_404):
                os.environ.pop("MC_ORPHAN_GITLAB_PROJECTS", None)
                self.assertIsNone(mc_boat._gitlab_project_info_boat("owner/missing-repo", allow_live_api=True))
                self.assertIsNone(mc_boat._gitlab_project_info_boat("owner/missing-repo", allow_live_api=True))
                self.assertEqual(len(calls_404), 1)

            mc_boat._GITLAB_PROJ_CACHE.clear()
            calls_500 = []
            def _fake_500(req, timeout=None):
                calls_500.append(req.full_url)
                raise urllib.error.HTTPError(req.full_url, 500, "Server Error", {}, None)
            with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch("urllib.request.urlopen", side_effect=_fake_500):
                os.environ.pop("MC_ORPHAN_GITLAB_PROJECTS", None)
                self.assertIsNone(mc_boat._gitlab_project_info_boat("owner/flaky-repo", allow_live_api=True))
                self.assertIsNone(mc_boat._gitlab_project_info_boat("owner/flaky-repo", allow_live_api=True))
                self.assertEqual(len(calls_500), 2)

            mc_boat._GITLAB_PROJ_CACHE.clear()
            calls_net = []
            def _fake_net(req, timeout=None):
                calls_net.append(req.full_url)
                raise urllib.error.URLError("connection refused")
            with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch("urllib.request.urlopen", side_effect=_fake_net):
                os.environ.pop("MC_ORPHAN_GITLAB_PROJECTS", None)
                self.assertIsNone(mc_boat._gitlab_project_info_boat("owner/down-repo", allow_live_api=True))
                self.assertIsNone(mc_boat._gitlab_project_info_boat("owner/down-repo", allow_live_api=True))
                self.assertEqual(len(calls_net), 2)

            # (e) _rig_gitlab_path_any strips .GIT case-insensitively and rejects . / .. segments
            self.assertEqual(mc_boat._rig_gitlab_path_any("gitlab-rig:owner/repo.GIT"), "owner/repo")
            self.assertIsNone(mc_boat._rig_gitlab_path_any("gitlab-rig:owner/./repo.git"))
            self.assertIsNone(mc_boat._rig_gitlab_path_any("gitlab-rig:owner/../repo.git"))

            # (f) gitlab.com MR URL in task_text header returns None (does not fall through to GitHub origin)
            self.assertIsNone(mc_boat.orphan_gitlab_gated_github_pr_local_reason(
                card={"id": "orphan-pr-glcom-12"},
                task_text="# Task: finish MR\nPR: https://gitlab.com/owner/example-org-title-factory/-/merge_requests/12\n",
                repo_remote="git@github.com:owner/example-org-title-factory.git",
                gitlab_gated_repos=["owner/example-org-title-factory"],
            ))

            # (g) Multi-URL origin remote (primary GitHub + secondary rig-GitLab) routes unconditionally to local rig
            subprocess.run(
                ["git", "-C", td, "remote", "set-url", "--add", "origin", "gitlab-rig:owner/example-org-title-factory.git"],
                check=True,
            )
            env_multi, why_multi = mc_boat.explain_boat_route("auto", td, off_flag="", generic_env="base", card=card)
            self.assertIsNone(env_multi)
            self.assertEqual(why_multi, mc_boat.ORPHAN_GITLAB_GATED_GH_LOCAL_REASON)

    def test_boat_fallback_gitlab_gated_regex_and_lane_model_cache_safety(self):
        # Positive sandbox-block receipts for GitLab-gated GitHub checkouts
        for summary in (
            "Boat bx_abc1234: cannot verify rig GitLab CI for PR #52",
            "Boat sandbox: cannot reach gitlab-rig to push or check pipeline",
            "In Boat cloud sandbox: no rig GitLab access for example-org-title-factory",
            "Boat sandbox: GitLab-gated repo requires local rig for CI",
        ):
            self.assertEqual(
                mc_boat.boat_fallback_local_reason(card={"id": "c1"}, receipt={"card": "c1", "result": "blocked", "summary": summary}),
                mc_boat.BOAT_FALLBACK_REASON,
                summary,
            )
        # Negative: normal test/CI failure mentioning GitLab must NOT trigger Boat fallback
        for summary in (
            "Boat bx_abc1234: GitLab CI failed on lint step in PR #52",
            "Boat bx_abc1234: blocked on merge conflict in gitlab-gated helper",
            "Boat bx_abc1234: unit test failed in test_gitlab_rig_path",
        ):
            self.assertIsNone(
                mc_boat.boat_fallback_local_reason(card={"id": "c1"}, receipt={"card": "c1", "result": "blocked", "summary": summary}),
                summary,
            )

        # mc-spawn lane_model treats unstamped GitLab-gated orphan-pr-* as local WITHOUT poisoning _ENV_CACHE
        sp = _load_script("mc-spawn")
        sp._ENV_CACHE.clear()
        with tempfile.TemporaryDirectory() as td:
            subprocess.run(["git", "init", "-q", td], check=True)
            subprocess.run(["git", "-C", td, "remote", "add", "origin", "git@github.com:owner/example-org-title-factory.git"], check=True)
            conf = {"neonModel": "antigravity-cli/gemini-4-neon", "boatClaudeModel": "anthropic/claude-opus-5-5"}
            with mock.patch.dict(os.environ, {"MC_GITLAB_GATED_REPOS": "owner/example-org-title-factory"}), \
                    mock.patch.object(mc_boat, "resolve_boat_env", return_value="base"):
                lane_m, _ = sp.lane_model(
                    "antigravity-cli/gemini-4-neon", "auto", td, conf=conf,
                    card={"id": "orphan-pr-example-org-title-factory-52", "l": "https://github.com/owner/example-org-title-factory/pull/52"},
                    card_id="orphan-pr-example-org-title-factory-52",
                )
                self.assertIsNone(lane_m)
                lane_m2, _ = sp.lane_model(
                    "antigravity-cli/gemini-4-neon", "auto", td, conf=conf,
                    card={"id": "regular-card"}, card_id="regular-card",
                )
                self.assertEqual(lane_m2, "antigravity-cli/gemini-4-neon")


class TestRigChiefSyncRouting(unittest.TestCase):
    """Card autogrind-route-legacy-sync-to-rig: scripts/legacy-sync.mjs and ~/Documents/reports/web/chief sync/deploy cards route to rig with rigNeed."""

    def test_detects_legacy_sync_and_legacy_app_sync_positives(self):
        positives = [
            # Real triggering card firstmate-dashboard-sync-force-start
            "Run scripts/legacy-sync.mjs in ~/Github/tools/mc-dashboard to pull omp-discord-bot commit 5cb1a631cd (kit/dashboard/web/app.js FORCEN / Force start strip), rebuild dist/client, deploy, and verify https://omarchy-rig.example-tailnet.ts.net/reports/chief/ shows Force start",
            "Execute `scripts/legacy-sync.mjs` and rebuild dist/client",
            "Run ./scripts/legacy-sync.mjs to refresh public/legacy-app.js",
            "Run ~/Github/tools/mc-dashboard/scripts/legacy-sync.mjs and deploy",
            "Run legacy-sync.mjs and verify mc-tests",
            "Fix route badge in mc-dashboard and run scripts/legacy-sync.mjs",
            # Real prior sync cards (legacy-app.js sync)
            "Sync mc-dashboard v4 legacy-app.js (91886e9), rebuild dist/client, and verify 8791 traces",
            "Sync mc-dashboard v4 legacy-app.js (d98fc1e), rebuild dist/client, and verify mc-tests",
            "Update public/legacy-app.js from omp-discord-bot",
            # Review r1: sentence-ending periods, negated-clause pivots, compound-break verbs
            "Need to run scripts/legacy-sync.mjs.",
            "1. Run scripts/legacy-sync.mjs. Then rebuild dist/client.",
            "Sync public/legacy-app.js.",
            "Do not edit public/legacy-app.js directly, run scripts/legacy-sync.mjs and rebuild dist/client",
            "Never hand-edit public/legacy-app.js — run scripts/legacy-sync.mjs instead",
            "Boat sandbox could not run scripts/legacy-sync.mjs, rerun on omarchy-rig and deploy",
            "Run scripts/legacy-sync.mjs and sync cards view",
            "Run scripts/legacy-sync.mjs and confirm cards render",
            # Review r2: Boat copula/worker limitations and colon pivots
            "Boat sandbox is unable to run scripts/legacy-sync.mjs",
            "Boat worker cannot run scripts/legacy-sync.mjs",
            "Do not hand-edit public/legacy-app.js: run scripts/legacy-sync.mjs",
        ]
        for title in positives:
            self.assertEqual(mc_boat.rig_chief_sync_kind(card={"t": title}), "legacy-sync", title)
        # Note-only and task-only detection
        self.assertEqual(
            mc_boat.rig_chief_sync_kind(
                card={"t": "Sync v4 dashboard", "n": "Run scripts/legacy-sync.mjs after merging"}
            ),
            "legacy-sync",
        )
        self.assertEqual(
            mc_boat.rig_chief_sync_kind(
                card={"t": "Sync v4 dashboard"},
                task_text="1. Run `npm run build` (`scripts/legacy-sync.mjs` copying ~/Documents/reports/web/chief/app.js into public/legacy-app.js)\n",
            ),
            "legacy-sync",
        )

    def test_detects_chief_web_sync_deploy_positives(self):
        positives = [
            "Deploy kit/dashboard/web/app.js to ~/Documents/reports/web/chief/ and verify live",
            "Sync ~/Documents/reports/web/chief/index.html and app.js from kit/dashboard/web",
            "Rebuild and deploy ~/Documents/reports/web/chief",
            "Update /home/owner/Documents/reports/web/chief/app.js and verify live",
            "Copy kit/dashboard/web/* into $HOME/Documents/reports/web/chief/",
            "Publish unblock/start.html to ${HOME}/Documents/reports/web/chief/unblock/start.html",
            "~/Documents/reports/web/chief: sync app.js from kit/dashboard/web",
            "~/Documents/reports/web/chief deploy (kit/dashboard/web/app.js)",
            "Deploy kit/dashboard/web/ to ~/Documents/reports/web/chief/ and verify the cards render properly",
            "Sync ~/Documents/reports/web/chief/app.js and index.html so cards render",
            "Detect stale app.js and sync ~/Documents/reports/web/chief/app.js",
            "Add route in mc-dashboard and deploy kit/dashboard/web to ~/Documents/reports/web/chief/",
            "Boat sandbox cannot write ~/Documents/reports/web/chief, deploy kit/dashboard/web/app.js to ~/Documents/reports/web/chief/ on rig",
            "Boat is unable to sync ~/Documents/reports/web/chief",
            "Deploy the route fix to ~/Documents/reports/web/chief",
        ]
        for title in positives:
            self.assertEqual(mc_boat.rig_chief_sync_kind(card={"t": title}), "chief-web-sync", title)

    def test_false_positive_guards(self):
        negatives = [
            # Meta-dev cards about routing/detecting/testing these cards (including this card's own title)
            "omp-discord-bot: mc-autogrind/mc-spawn route scripts/legacy-sync.mjs and ~/Documents/reports/web/chief sync/deploy cards to rig with rigNeed (Repo: ~/Github/tools/omp-discord-bot)",
            "omp-discord-bot: route scripts/legacy-sync.mjs and ~/Documents/reports/web/chief/app.js sync/deploy cards to rig",
            "mc-autogrind: detect scripts/legacy-sync.mjs cards and stamp rigNeed",
            "mc_boat: add tests for ~/Documents/reports/web/chief sync/deploy routing",
            "fix false positive on scripts/legacy-sync.mjs in mc_boat.py",
            "mc-autogrind: route scripts/legacy-sync.mjs to rig with rigNeed",
            "mc-autogrind: detect ~/Documents/reports/web/chief deploy and stamp rigNeed",
            "docs: document scripts/legacy-sync.mjs rigNeed rule",
            # Standard tracker/template metadata paths under ~/Documents/reports/web/chief
            "Deploy vertex-web (see ~/Documents/reports/web/chief/flow.md)",
            "Sync items.json schema docs in ~/Documents/reports/web/chief/task-template.md",
            "Update ~/Documents/reports/web/chief/items.json receipt pruning",
            "Deploy service\nTask file: `/home/owner/Documents/reports/web/chief/tasks/deploy-foo-task.md`",
            "Sync receipts in ~/Documents/reports/web/chief/receipts/c1.json",
            # Read-only / informational references
            "Update kit/dashboard/web/app.js (served from ~/Documents/reports/web/chief/)",
            "Deploy foo; see ~/Documents/reports/web/chief/unblock/start.html",
            "Read ~/Documents/reports/web/chief/app.js to inspect header",
            # Normal code cards
            "Dashboard unblock/start.html: split ungated Ready to Start from gated Force Start",
            "mc-dashboard: enable pinch-and-zoom on all flowcharts",
            "mc-dashboard: add test verifying public/legacy-app.js loads",
            # Negated / follow-up / quoted / fenced
            "kit/dashboard/web/app.js: fix strip order (do not run scripts/legacy-sync.mjs here; follow-up card will sync ~/Documents/reports/web/chief)",
            "Fix unit test in mc-dashboard (without running scripts/legacy-sync.mjs)",
            "Fix dashboard badge; see follow-up card to deploy ~/Documents/reports/web/chief",
            'Document "Run scripts/legacy-sync.mjs" in README',
            "Fix docs\n```\nnode scripts/legacy-sync.mjs\n```\n",
            # Review r1: hyphenated tokens, URLs, extra metadata subpaths, read-only parentheticals, wrapper code edits
            "omp-discord-bot: route scripts/legacy-sync.mjs and ~/Documents/reports/web/chief to rig",
            "omp-discord-bot: detect scripts/legacy-sync.mjs or ~/Documents/reports/web/chief/app.js in mc_boat.py",
            "omp-discord-bot: guard scripts/legacy-sync.mjs and legacy-app.js in mc_boat.py",
            "omp-discord-bot: route legacy-sync.mjs, scripts/legacy-sync.mjs in mc_boat.py",
            "Follow up on autogrind-route-legacy-sync-to-rig for ~/Documents/reports/web/chief/app.js",
            "Fix pull-request badge for public/legacy-app.js",
            "Fix auto-refresh timer in public/legacy-app.js",
            "Check https://gitlab.rig/owner/mc-dashboard/-/blob/main/scripts/legacy-sync.mjs",
            "Sync ~/Documents/reports/web/chief/handoffs/card-x.md",
            "Sync ~/Documents/reports/web/chief/picturegate.log",
            "Sync ~/Documents/reports/web/chief/foo-task.md",
            "Update ~/Documents/reports/web/chief/my-card/report.md",
            "Update kit/dashboard/web/app.js (live copy at ~/Documents/reports/web/chief/app.js)",
            "Rebuild dist/client (compare against ~/Documents/reports/web/chief/app.js)",
            "mc-dashboard: update TypeScript wrapper around public/legacy-app.js",
            # Review r2: meta phrases containing gerunds / relative exec verbs / sync/deploy modifiers
            "Route sync/deploy cards for ~/Documents/reports/web/chief to the rig",
            "Test coverage for running scripts/legacy-sync.mjs",
            "Detect cards that run scripts/legacy-sync.mjs",
            "Fix false-positives on syncing ~/Documents/reports/web/chief",
            "omp-discord-bot: route scripts/legacy-sync.mjs and sync/deploy cards to rig",
            # Review follow-up: read-ref pre-guard gates after_ok too, and e.g./i.e. does not split clause
            "Fix kit/dashboard/web/app.js (served at ~/Documents/reports/web/chief/app.js) and push PR",
            "Compare against ~/Documents/reports/web/chief/app.js and update kit/dashboard/web/app.js",
            "See e.g. ~/Documents/reports/web/chief deploy docs",
            # Review r4 (orphan-pr-omp-discord-bot-263): sibling chief-* paths, read-ref legacy-sync.mjs, 3rd-person meta verbs
            "Sync ~/Documents/reports/web/chief-backup/items.json",
            "Deploy ~/Documents/reports/web/chief-staging/app.js",
            "Deploy ~/Documents/reports/web/chief.bak",
            "See scripts/legacy-sync.mjs for how legacy-app.js is generated",
            "Compare transform against scripts/legacy-sync.mjs",
            "See e.g. scripts/legacy-sync.mjs",
            "omp-discord-bot: mc-autogrind routes scripts/legacy-sync.mjs to rig",
            "omp-discord-bot: mc_boat detects scripts/legacy-sync.mjs",
            "omp-discord-bot: mc-autogrind routes ~/Documents/reports/web/chief deploy to rig",
            "omp-discord-bot: mc_boat classifies ~/Documents/reports/web/chief/app.js",
        ]
        for text in negatives:
            self.assertIsNone(mc_boat.rig_chief_sync_kind(card={"t": text}), text)
            self.assertIsNone(mc_boat.rig_chief_sync_kind(card={"t": "Code fix"}, task_text=text), text)
        # R11 receipt note on a non-sync card does not trigger rig_chief_sync_kind
        self.assertIsNone(mc_boat.rig_chief_sync_kind(
            card={"t": "Regular dashboard test", "n": "🧾 Receipt done: synced ~/Documents/reports/web/chief/app.js via scripts/legacy-sync.mjs"}
        ))
        # strip_rejected_chief_sync_tokens preserves sibling chief-* paths intact and strips 3rd-person meta mentions
        self.assertIn(
            "~/Documents/reports/web/chief-staging/app.js",
            mc_boat.strip_rejected_chief_sync_tokens(
                "omp-discord-bot: mc-autogrind routes ~/Documents/reports/web/chief-staging/app.js"
            ),
        )
        self.assertNotIn(
            "~/Documents/reports/web/chief",
            mc_boat.strip_rejected_chief_sync_tokens(
                "omp-discord-bot: mc-autogrind routes ~/Documents/reports/web/chief/app.js to rig"
            ),
        )

    def test_local_only_explain_route_and_boat_only_fail_closed(self):
        kw = dict(
            repo_remote="gitlab-rig:owner/mc-dashboard.git",
            off_flag="",
            generic_env="base",
        )
        c_sync = {
            "id": "firstmate-dashboard-sync-force-start",
            "t": "Run scripts/legacy-sync.mjs in ~/Github/tools/mc-dashboard to pull omp-discord-bot commit 5cb1a631cd",
            "n": "",
        }
        # Blocks both auto and explicit Boat env with rig files reason
        for mode in ("auto", "base"):
            env, why = mc_boat.explain_boat_route(mode, None, card=c_sync, **kw)
            self.assertIsNone(env, (mode, why))
            self.assertEqual(mc_boat.named_rig_need(why), "rig files", why)
            self.assertNotIn("WARNING", why)
        # Bare host=rig or boat=off gets zero override warnings when card is a legacy-sync card
        for extra in ({"host": "rig"}, {"boat": "off"}):
            warns = []
            why = mc_boat.local_only_reason(card={**c_sync, **extra}, warnings=warns)
            self.assertIn("rig need: rig files", why or "")
            self.assertEqual(warns, [])
        # boatOnly=1 still has no Boat route (fails closed; never routed to Boat)
        env_bo, why_bo = mc_boat.explain_boat_route("auto", None, card={**c_sync, "boatOnly": "1"}, **kw)
        self.assertIsNone(env_bo)
        self.assertIn("scripts/legacy-sync.mjs", why_bo)

    def test_mc_spawn_lane_model_treats_legacy_sync_as_local_without_poisoning_cache(self):
        sp = _load_script("mc-spawn")
        sp._ENV_CACHE.clear()
        with tempfile.TemporaryDirectory() as td:
            subprocess.run(["git", "init", "-q", td], check=True)
            subprocess.run(["git", "-C", td, "remote", "add", "origin", "gitlab-rig:owner/mc-dashboard.git"], check=True)
            conf = {"neonModel": "antigravity-cli/gemini-4-neon", "boatClaudeModel": "anthropic/claude-opus-5-5"}
            with mock.patch.object(mc_boat, "resolve_boat_env", return_value="base"):
                lane_m, _ = sp.lane_model(
                    "antigravity-cli/gemini-4-neon", "auto", td, conf=conf,
                    card={"id": "fmdb-sync", "t": "Run scripts/legacy-sync.mjs in ~/Github/tools/mc-dashboard"},
                    card_id="fmdb-sync",
                )
                self.assertIsNone(lane_m)
                lane_m2, _ = sp.lane_model(
                    "antigravity-cli/gemini-4-neon", "auto", td, conf=conf,
                    card={"id": "fmdb-ui", "t": "mc-dashboard: enable pinch-and-zoom on flowcharts"},
                    card_id="fmdb-ui",
                )
                self.assertEqual(lane_m2, "antigravity-cli/gemini-4-neon")

    def test_boat_fallback_detects_missing_rig_documents_and_legacy_sync_receipts(self):
        for summary in (
            "Cannot run scripts/legacy-sync.mjs, deploy dist/client, or verify omarchy-rig live from Boat sandbox bx_ydmqpgak: ~/Documents/reports/web/chief is absent",
            "Boat sandbox bx_123: ~/Documents/reports/web/chief is missing",
            "In Boat cloud sandbox: failed to run scripts/legacy-sync.mjs",
            "Boat sandbox bx_123: `~/Documents/reports/web/chief` is absent",
            "Boat sandbox bx_123: `~/Documents/reports/web/chief/` is missing",
            "Boat sandbox bx_123: ~/Documents/reports/web/chief does not exist",
            "Boat sandbox bx_123: ~/Documents/reports/web/chief not found",
        ):
            self.assertEqual(
                mc_boat.boat_fallback_local_reason(card={"id": "c1"}, receipt={"card": "c1", "result": "blocked", "summary": summary}),
                mc_boat.BOAT_FALLBACK_REASON,
                summary,
            )
        self.assertIsNone(mc_boat.boat_fallback_local_reason(
            card={"id": "c1"},
            receipt={"card": "c1", "result": "blocked", "summary": "Boat bx_123: unit test failed in legacy-sync parser"},
        ))

    # Card retry-cause-vertex-option-twin-liquidity-result: four starts of one card went to Boat, which cannot reach its data.
    TWIN_RECEIPTS = (
        "Not finished: there is still no option liquidity result. That is from the code; the rig store itself was not reachable "
        "from the sandbox.",
        "NOT finished: no liquidity label exists yet. The stored option chains are on omarchy-rig and this Boat cannot read them.",
        "No liquidity result yet: the chain store is on omarchy-rig, not in this Boat, and its present reads cannot satisfy gate v2.",
        "No liquidity result yet. The real store on the rig was NOT inspected (not reachable from this sandbox); this comes from "
        "the collector schedule and code.",
    )
    # One text per form of mc_boat._RIG_NEEDED_FORMS, cut from real receipts. Each text has only its own form.
    RIG_NEEDED_TEXTS = {
        "only on the rig": ("The chat test did not run: the gateway is only on omarchy-rig.",
                            "The real model never read the rule, because its key is on omarchy-rig only.",
                            "The stored chains live only on the rig.", "The change can be tested only on the rig."),
        "on the rig, this Boat cannot read it": (TWIN_RECEIPTS[1], "The chain store is on omarchy-rig, not in this sandbox.",
                                                 "The chains live on omarchy-rig and this Boat cannot read them."),
        "on the rig, not reachable from this sandbox": (TWIN_RECEIPTS[0], TWIN_RECEIPTS[3]),
        "must run on the rig": ("NEXT RUN MUST BE ON THE RIG (need: the agent service).", "This job has to run on the rig.",
                                "The query must be run on omarchy-rig."),
        "no route to the rig": ("The live checks cannot run here: no admin login, no route to the rig.",
                                "Not installed: no route or SSH key to omarchy-rig.", "This run has no omarchy-rig access.",
                                "The run has no login and no route to the rig.",
                                "Cannot reach omarchy-rig, so the store was not read."),
        "on the rig, not Boat": ("Needs: restart this card on omarchy-rig itself, not Boat.",
                                 "Next: run the query in a rig pane, not in Boat.",
                                 "Next, in a session ON THE RIG with live read access (do not start a Boat worker again)."),
        "needs the rig": ("Not measured: the task needs the rig (collector state files, live app).",
                          "The live check needs the rig to read the collector store.",
                          "The live check needs rig files that this sandbox does not have."),
    }

    def _fallback(self, summary, **receipt):
        return mc_boat.boat_fallback_local_reason(
            card={"id": "c1"}, receipt={"card": "c1", "result": "blocked", "host": "boat", "summary": summary, **receipt})

    def test_boat_receipt_that_needs_the_rig_leaves_boat(self):
        for result in ("blocked", "failed"):
            for summary in self.TWIN_RECEIPTS:
                self.assertEqual(self._fallback(summary, result=result), mc_boat.BOAT_FALLBACK_REASON, summary)
        self.assertEqual(set(self.RIG_NEEDED_TEXTS), set(mc_boat._RIG_NEEDED_FORMS))
        for form, texts in self.RIG_NEEDED_TEXTS.items():
            for text in texts:
                self.assertEqual(self._fallback(text), mc_boat.BOAT_FALLBACK_REASON, text)
                # Only this form finds the text, so the test fails when the form is lost.
                hits = [f for f, rx in mc_boat._RIG_NEEDED_FORMS.items() if re.search(rx, text, re.I)]
                self.assertEqual(hits, [form], text)
        # A negation in another clause does not count.
        for text in ("The test is not done because it must run on the rig.", "Nothing was merged, needs the rig."):
            self.assertEqual(self._fallback(text), mc_boat.BOAT_FALLBACK_REASON, text)

    def test_boat_receipt_rig_words_that_are_no_need(self):
        for summary in (
            "This work does not need to run on the rig, a Boat job can do it.",
            "The old blocker is gone: the data is no longer only on the rig.",
            "The check no longer needs the rig.",
            "The key is not only on the rig.",
            "No need to run on the rig. Blocked on review.",
            "Nothing here needs the rig.",
            "No step needs the rig.",
            "No longer true that the data is only on the rig.",
            "Tests ran on the rig, not in a Boat. Review finding open.",
            "Tests were run on the rig, not in Boat. Review finding open.",
            "Verified live on the rig, not in Boat. Review finding open.",
            "Tests ran only on the rig. Review finding open.",
            "No access to the rig CI runner.",
            "Cannot reach the rig tunnel, so the push failed.",
            "The e2e test failed: cannot connect to localhost:3000, the dev server crashed.",  # the sandbox's own server
            "CI is stuck: no access to the rig's GitLab, and it must run on the rig's runner.",
            "PyPI is not reachable from this sandbox.",
            "waiting on CI: the run waits for a rig runner (2 runners, 36 runs queued)",
            "The pipeline is stuck: no access to the rig runner.",
            "push to gitlab-rig failed: merge conflict",
            "Tests failed: 3 of 51. They ran on Boat, not on the rig.",
            "boat-only card: no rig fallback, it waits for the Boat route",
            "failed again after a rig fallback",
        ):
            self.assertIsNone(self._fallback(summary), summary)
        # Boat reaches the rig GitLab through the tunnel. The older forms still find the cases that the tunnel refuses.
        self.assertFalse(mc_boat._says_rig_needed("cannot reach rig GitLab CI; no access to the rig GitLab project"))
        need = self.TWIN_RECEIPTS[1]
        self.assertIsNone(self._fallback(need, result="done"))
        self.assertIsNone(self._fallback(need + " Individual quota reached."))

    def test_boat_receipt_rig_need_counts_only_for_a_boat_run(self):
        named, bare = self.TWIN_RECEIPTS[1], "The chat test did not run: the gateway is only on omarchy-rig."
        for host, summary, hit in (
            ("boat", bare, True), (" Boat ", bare, True),
            ("rig", named, False), ("mac", named, False),
            ("", named, True), (None, named, True), ("", bare, False),  # an old receipt must name Boat or a sandbox
        ):
            got = self._fallback(summary, host=host)
            self.assertEqual(got, mc_boat.BOAT_FALLBACK_REASON if hit else None, (host, summary))
        # Without a receipt, the note that mc-autoclear made from it is read.
        for summary, hit in ((named, True), (bare, False)):
            card = {"id": "c1", "n": f"🧾 Receipt blocked (12-31 15:58, pane wC:p8P): {summary} [blocked; not an owner step]"}
            self.assertEqual(mc_boat.boat_fallback_local_reason(card=card, receipt={}),
                             mc_boat.BOAT_FALLBACK_REASON if hit else None, summary)
        # The route: off Boat, except for a card that the owner binds to Boat.
        rec = {"card": "c1", "result": "blocked", "host": "boat", "summary": named}
        self.assertEqual(mc_boat.local_only_reason(card={"id": "c1", "risk": "research"}, receipt=rec), mc_boat.BOAT_FALLBACK_REASON)
        self.assertIsNone(mc_boat.local_only_reason(card={"id": "c1", "risk": "research", "boatOnly": "1"}, receipt=rec))

    def test_rig_needed_rule_is_linear(self):
        t0 = time.process_time()
        for text in ("rig " * 20000, "on the rig " * 8000, "no a or " * 10000, "only on" + " " * 40000 + "x", "needs the rig x " * 5000,
                     "on the rig this boat " * 4000, "not needs the rig. " * 4000):
            mc_boat._says_rig_needed(text)
        self.assertLess(time.process_time() - t0, 3.0)

    def test_autogrind_run_and_start_now_route_legacy_sync_and_chief_web_to_rig_with_rigneed(self):
        ag = _load_script("mc-autogrind")
        with tempfile.TemporaryDirectory() as td:
            fmdb = os.path.join(td, "Github", "tools", "mc-dashboard")
            os.makedirs(fmdb, exist_ok=True)
            subprocess.run(["git", "init", "-q", "-b", "main", fmdb], check=True)
            subprocess.run(["git", "-C", fmdb, "config", "user.email", "t@t"], check=True)
            subprocess.run(["git", "-C", fmdb, "config", "user.name", "t"], check=True)
            with open(os.path.join(fmdb, "README.md"), "w", encoding="utf-8") as f:
                f.write("fmdb\n")
            subprocess.run(["git", "-C", fmdb, "add", "README.md"], check=True)
            subprocess.run(["git", "-C", fmdb, "commit", "-q", "-m", "init"], check=True)
            subprocess.run(["git", "-C", fmdb, "remote", "add", "origin", "gitlab-rig:owner/mc-dashboard.git"], check=True)
            subprocess.run(["git", "-C", fmdb, "update-ref", "refs/remotes/origin/main", "HEAD"], check=True)

            c_ls = {
                "id": "firstmate-dashboard-sync-force-start",
                "t": "Run scripts/legacy-sync.mjs in ~/Github/tools/mc-dashboard to pull omp-discord-bot commit 5cb1a631cd and deploy",
                "n": "",
                "s": "planned",
                "area": "dashboard",
                "stack": "devops",
                "repo": fmdb,
                "boat": "off",
                "rigNeed": "Boat fallback: lanes full",
            }
            c_web = {
                "id": "chief-web-deploy-card",
                "t": "Deploy kit/dashboard/web/app.js to ~/Documents/reports/web/chief/ and verify live",
                "n": "",
                "s": "planned",
                "area": "dashboard",
                "stack": "devops",
                "repo": fmdb,
            }
            # 1) ag.run() routes both to rig with --boat off --rig-need, upgrades stale Boat fallback rigNeed,
            #    persists rigNeed via mc field, and emits zero override warnings.
            for c, expected_substr in (
                (c_ls, "scripts/legacy-sync.mjs"),
                (c_web, "~/Documents/reports/web/chief sync/deploy"),
            ):
                _, launched, mc_cmds, log_text = TestAutogrindBoatFallbackGuard._run_autogrind_hermetic(
                    self, ag, td, [c], dry_run=False, lane_map={c["id"]: "claude"},
                )
                self.assertEqual(len(launched), 1, (c["id"], log_text))
                row = launched[0]
                self.assertEqual(row["boat"], "off", c["id"])
                self.assertEqual(mc_boat.named_rig_need(row["rig_need"]), "rig files", row)
                self.assertIn(expected_substr, row["rig_need"], row)
                self.assertNotIn("WARNING --boat off names no rig need", log_text)
                self.assertTrue(
                    any(cmd[1:4] == ["field", c["id"], "rigNeed"] and expected_substr in cmd[4] for cmd in mc_cmds),
                    (c["id"], mc_cmds),
                )
                self.assertIn("chief-sync", log_text)

            # 2) boatOnly=1 card is never started on the rig or mutated with rigNeed
            c_bo = {**c_web, "id": "chief-web-boat-only", "boatOnly": "1"}
            _, launched_bo, mc_cmds_bo, log_bo = TestAutogrindBoatFallbackGuard._run_autogrind_hermetic(
                self, ag, td, [c_bo], dry_run=False, lane_map={c_bo["id"]: "claude"},
            )
            self.assertEqual(launched_bo, [], log_bo)
            self.assertFalse(any(cmd[1:4] == ["field", c_bo["id"], "rigNeed"] for cmd in mc_cmds_bo), mc_cmds_bo)

            # 3) ag.start_now() routes both to rig with --boat off --rig-need and persists rigNeed
            os.makedirs(os.path.join(td, "mc-sn", "tasks"), exist_ok=True)
            for c_base, expected_substr in (
                (c_ls, "scripts/legacy-sync.mjs"),
                (c_web, "~/Documents/reports/web/chief sync/deploy"),
            ):
                c = {k: v for k, v in c_base.items() if k != "task"}
                c["s"] = "partial"
                spawned_cmds = []
                mc_calls = []

                def fake_spawn(cmd):
                    spawned_cmds.append(list(cmd))
                    return subprocess.CompletedProcess(cmd, 0, "ok", "")

                def fake_mc(args):
                    mc_calls.append(list(args))
                    return subprocess.CompletedProcess(args, 0, "ok", "")

                old = (ag.REPO_ROOT, ag._REPOS, ag.MCDIR, ag.LEDGER, ag.LAUNCHER, ag.SP.MC, ag.SP.card_list, ag.SP.panes, ag.SP.card_live_job)
                ag.REPO_ROOT = os.path.join(td, "Github")
                ag._REPOS = None
                ag.MCDIR = os.path.join(td, "mc-sn")
                ag.LEDGER = os.path.join(td, "ledger-sn.jsonl")
                ag.LAUNCHER = "/bin/true"
                ag.SP.MC = os.path.join(td, "nonexistent-mc-bin")
                ag.SP.card_list = lambda c=c: [c]
                ag.SP.panes = lambda: []
                ag.SP.card_live_job = lambda cid, p, cards: None
                try:
                    res = ag.start_now(c["id"], spawn=fake_spawn, mc_run=fake_mc)
                finally:
                    ag.REPO_ROOT, ag._REPOS, ag.MCDIR, ag.LEDGER, ag.LAUNCHER, ag.SP.MC, ag.SP.card_list, ag.SP.panes, ag.SP.card_live_job = old
                self.assertEqual(res["result"], "started", (c["id"], res))
                self.assertEqual(len(spawned_cmds), 1)
                cmd = spawned_cmds[0]
                self.assertEqual(cmd[cmd.index("--boat") + 1], "off", cmd)
                self.assertIn("--rig-need", cmd)
                self.assertIn(expected_substr, cmd[cmd.index("--rig-need") + 1], cmd)
                self.assertEqual(mc_boat.named_rig_need(cmd[cmd.index("--rig-need") + 1]), "rig files")
                self.assertTrue(
                    any(a[:3] == ["field", c["id"], "rigNeed"] and expected_substr in a[3] for a in mc_calls),
                    mc_calls,
                )

    def test_chief_sync_detector_redos_linear_time(self):
        import time
        # CPU time: wall time failed at 0.55 s on a busy CI runner. Linear code uses about 0.25 s, one quadratic scan 3 s.
        t0 = time.thread_time()
        for bad in (
            "a-" * 20000,
            "scripts/legacy-sync.mjs and " + "foo " * 5000,
            "sync " + "a " * 10000 + "~/Documents/reports/web/chief",
            "do not run " + "a " * 10000,
            # Review r1: multi-match O(N^2) ReDoS regressions
            "route " + "~/Documents/reports/web/chief/app.js " * 2000,
            "check " + "~/Documents/reports/web/chief/app.js " * 2000,
            "route " + "legacy-app.js " * 2000,
        ):
            mc_boat.rig_chief_sync_kind(card={"t": bad})
            mc_boat.named_rig_need(bad)
        self.assertLess(time.thread_time() - t0, 1.5)


    def test_prepare_antigravity_auth_v8_v9_and_json(self):
        import io, sqlite3, tarfile

        def _make_tar(path, schema_ver, with_salt=False, data_val='{"type":"oauth"}'):
            with tempfile.TemporaryDirectory() as d:
                db = os.path.join(d, "agent.db")
                con = sqlite3.connect(db)
                con.execute("CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER)")
                con.execute("INSERT INTO auth_schema_version VALUES (1, ?)", (schema_ver,))
                if with_salt:
                    con.execute("CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, data TEXT, salt TEXT)")
                    con.execute("INSERT INTO auth_credentials VALUES (1, 'antigravity-cli', ?, 's1')", (data_val,))
                else:
                    con.execute("CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, data TEXT)")
                    con.execute("INSERT INTO auth_credentials VALUES (1, 'antigravity-cli', ?)", (data_val,))
                con.commit()
                con.close()
                with tarfile.open(path, "w:gz") as tf:
                    tf.add(db, arcname=".omp/agent/agent.db")

        with tempfile.TemporaryDirectory() as td:
            # 1. Clean schema v8 tar passes through untouched
            v8_tar = os.path.join(td, "v8.tar.gz")
            _make_tar(v8_tar, 8, with_salt=False, data_val='{"type":"oauth"}')
            mode, payload = mc_boat.prepare_antigravity_auth(v8_tar)
            self.assertEqual(mode, "tar")
            self.assertEqual(payload, open(v8_tar, "rb").read())

            # 2. Schema v9 encrypted tar auto-exports via PI_CODING_AGENT_DIR and strips non-antigravity rows
            v9_tar = os.path.join(td, "v9.tar.gz")
            _make_tar(v9_tar, 9, with_salt=True, data_val="enc:v1:ciphertext")
            seen = {}
            def fake_run(cmd, **kw):
                seen["cmd"] = cmd
                seen["agent_dir"] = (kw.get("env") or {}).get("PI_CODING_AGENT_DIR")
                seen["db_exists"] = bool(seen["agent_dir"] and os.path.isfile(os.path.join(seen["agent_dir"], "agent.db")))
                out = json.dumps({
                    "version": 1,
                    "credentials": [
                        {"provider": "anthropic", "credential": {"type": "oauth", "access": "secret-claude"}},
                        {"provider": "antigravity-cli", "credential": {"type": "oauth", "email": "a@example.com"}},
                    ],
                })
                return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")
            mode9, payload9 = mc_boat.prepare_antigravity_auth(v9_tar, omp_bin="fake-omp", run=fake_run)
            self.assertEqual(mode9, "json")
            self.assertEqual(seen["cmd"], ["fake-omp", "auth", "export"])
            self.assertTrue(seen["db_exists"])
            parsed = json.loads(payload9.decode("utf-8"))
            self.assertEqual([c["provider"] for c in parsed["credentials"]], ["antigravity-cli"])

            # 3. Direct JSON input filters to antigravity-cli only and fails closed on 0 matches
            j_ok = os.path.join(td, "ag.json")
            open(j_ok, "w").write(json.dumps({"version": 1, "credentials": [{"provider": "antigravity-cli", "credential": {}}]}))
            mj, pj = mc_boat.prepare_antigravity_auth(j_ok)
            self.assertEqual(mj, "json")
            self.assertEqual(len(json.loads(pj)["credentials"]), 1)
            j_bad = os.path.join(td, "empty.json")
            open(j_bad, "w").write(json.dumps({"version": 1, "credentials": [{"provider": "anthropic", "credential": {}}]}))
            with self.assertRaises(RuntimeError):
                mc_boat.prepare_antigravity_auth(j_bad)

            # 4. Fail-closed on v9 export non-zero rc and FileNotFoundError (never silently fall back to raw v9 tar)
            with self.assertRaises(RuntimeError):
                mc_boat.prepare_antigravity_auth(
                    v9_tar, omp_bin="fake-omp",
                    run=lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1, stdout="", stderr="secret-token-xyz"),
                )
            def raise_fnf(cmd, **kw):
                raise FileNotFoundError("fake-omp not found")
            with self.assertRaises(RuntimeError) as ctx_fnf:
                mc_boat.prepare_antigravity_auth(v9_tar, omp_bin="fake-omp", run=raise_fnf)
            self.assertIn("FileNotFoundError", str(ctx_fnf.exception))

            # 5. Invalid JSON and non-UTF8 JSON fail closed without leaking secrets
            j_inv = os.path.join(td, "bad.json")
            open(j_inv, "w").write("{SUPER_SECRET_TOKEN_12345")
            with self.assertRaises(RuntimeError) as ctx_inv:
                mc_boat.prepare_antigravity_auth(j_inv)
            self.assertNotIn("SUPER_SECRET_TOKEN_12345", str(ctx_inv.exception))
            j_bin = os.path.join(td, "badbin.json")
            open(j_bin, "wb").write(b"{\xff\xfe")
            with self.assertRaises(RuntimeError):
                mc_boat.prepare_antigravity_auth(j_bin)

            # 6. Symlink .omp/agent/agent.db tar member is ignored (never dereferenced)
            sym_tar = os.path.join(td, "sym.tar.gz")
            with tarfile.open(sym_tar, "w:gz") as tf:
                ti = tarfile.TarInfo(".omp/agent/agent.db")
                ti.type = tarfile.SYMTYPE
                ti.linkname = "/etc/passwd"
                tf.addfile(ti)
            ms, _ps = mc_boat.prepare_antigravity_auth(sym_tar)
            self.assertEqual(ms, "tar")

            # 7. Companion WAL file is extracted alongside agent.db during v9 export
            wal_tar = os.path.join(td, "wal.tar.gz")
            with tempfile.TemporaryDirectory() as wd:
                db = os.path.join(wd, "agent.db")
                con = sqlite3.connect(db)
                con.execute("CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER)")
                con.execute("INSERT INTO auth_schema_version VALUES (1, 9)")
                con.commit()
                con.close()
                wal = os.path.join(wd, "agent.db-wal")
                open(wal, "wb").write(b"wal-bytes")
                with tarfile.open(wal_tar, "w:gz") as tf:
                    tf.add(db, arcname=".omp/agent/agent.db")
                    tf.add(wal, arcname=".omp/agent/agent.db-wal")
            wal_seen = {}
            def fake_run_wal(cmd, **kw):
                ad = (kw.get("env") or {}).get("PI_CODING_AGENT_DIR")
                wal_seen["wal_exists"] = bool(ad and os.path.isfile(os.path.join(ad, "agent.db-wal")))
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"version": True, "credentials": [{"provider": "antigravity-cli", "credential": {}}]}), stderr="")
            mw, pw = mc_boat.prepare_antigravity_auth(wal_tar, omp_bin="fake-omp", run=fake_run_wal)
            self.assertEqual(mw, "json")
            self.assertTrue(wal_seen["wal_exists"])
            self.assertEqual(json.loads(pw.decode("utf-8"))["version"], 1)

    def test_inject_credentials_uses_omp_auth_import_for_json_bundle(self):
        import importlib.machinery, importlib.util
        loader = importlib.machinery.SourceFileLoader("mc_boat_worker_ag", mc_boat.WORKER_BIN)
        spec = importlib.util.spec_from_loader(loader.name, loader)
        wk = importlib.util.module_from_spec(spec)
        loader.exec_module(wk)
        with tempfile.TemporaryDirectory() as td:
            ag_json = os.path.join(td, "ag.json")
            gh_hosts = os.path.join(td, "gh.yml")
            open(ag_json, "w").write(json.dumps({"version": 1, "credentials": [{"provider": "antigravity-cli", "credential": {"type": "oauth"}}]}))
            open(gh_hosts, "w").write("github.com:\n  oauth_token: gho_fake\n")
            calls = []
            orig_run = wk.subprocess.run
            try:
                def fake_run(cmd, **kw):
                    calls.append((cmd, kw.get("input")))
                    return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")
                wk.subprocess.run = fake_run
                wk._inject_credentials("boat", "bx_ag1", "base", ag_json, gh_hosts, gitlab=True)
            finally:
                wk.subprocess.run = orig_run
            self.assertEqual(len(calls), 1)
            cmd, inp = calls[0]
            self.assertIn("omp auth import -", cmd[-1])
            self.assertIn("rm -f \"$HOME/.omp/agent/agent.db\"", cmd[-1])
            self.assertEqual([c["provider"] for c in json.loads(inp.decode("utf-8"))["credentials"]], ["antigravity-cli"])


class TestRigKnowledgeBaseRouting(unittest.TestCase):
    """Card fm-boat-kb-rig-only (owner standing rule 2026-12-07): all knowledge-base jobs route to omarchy-rig."""

    GH_BOT = "https://github.com/owner/omp-discord-bot.git"
    GH_KB = "https://github.com/owner/knowledge-bases.git"
    GH_KB_CHAT = "git@github.com:owner/kb-chat.git"
    ENV_MAP = {"owner/vertex-research-public": "omp-public"}

    def _route(self, mode="auto", cwd="/home/u/Github/tools/omp-discord-bot", **kw):
        kw.setdefault("repo_remote", self.GH_BOT)
        kw.setdefault("off_flag", "")
        kw.setdefault("env_map", self.ENV_MAP)
        kw.setdefault("generic_env", "base")
        return mc_boat.explain_boat_route(mode, cwd, **kw)

    def test_kb_stack_and_area_route_to_rig(self):
        for st in ("kb", "KB", "knowledge-bases", "knowledge-base", "kb-trading", "kb/options"):
            env, why = self._route(stack=st)
            self.assertIsNone(env, st)
            self.assertIn("knowledge-base work runs on rig", why)
            env, why = self._route(card={"id": "c1", "stack": st})
            self.assertIsNone(env, st)
            self.assertIn("knowledge-base work runs on rig", why)
            env, why = self._route(card={"id": "c1", "area": st})
            self.assertIsNone(env, st)
            self.assertIn("knowledge-base work runs on rig", why)
        for hdr in ("Flow: short\nStack: kb\n", "Flow: short\n- **Stack:** knowledge-bases\n"):
            env, why = self._route(task_text=hdr)
            self.assertIsNone(env, hdr)
            self.assertIn("knowledge-base work runs on rig", why)
        # Explicit Boat env is also blocked for KB stack
        env, why = self._route(mode="base", stack="kb")
        self.assertIsNone(env)
        self.assertIn("knowledge-base work runs on rig", why)

    def test_kb_repo_cwd_and_remote_route_to_rig(self):
        for cwd in (
            "/home/u/Github/knowledge-bases",
            "/home/u/Github/knowledge-bases/trading/kwaant",
            "/home/u/Github/knowledge-bases-wt-kb-marktalksinvesting-2",
            "/home/u/Github/tools/kb-chat",
            "/home/u/Github/tools/kb-ingest",
            "/home/u/Github/tools/kb-chat-wt-fix-1",
        ):
            env, why = self._route(cwd=cwd)
            self.assertIsNone(env, cwd)
            self.assertIn("knowledge-base work runs on rig", why)
        for remote in (
            self.GH_KB,
            self.GH_KB_CHAT,
            "https://github.com/owner/kb-ingest.git",
            "gitlab-rig:owner/knowledge-bases.git",
        ):
            env, why = self._route(cwd="/tmp/neutral", repo_remote=remote)
            self.assertIsNone(env, remote)
            self.assertIn("knowledge-base work runs on rig", why)
        env, why = self._route(card={"id": "c1", "repo": "~/Github/knowledge-bases"})
        self.assertIsNone(env)
        self.assertIn("knowledge-base work runs on rig", why)
        env, why = self._route(task_text="Flow: short\nRepo: `~/Github/knowledge-bases` (main)\n")
        self.assertIsNone(env)
        self.assertIn("knowledge-base work runs on rig", why)
        for task_repo in (
            "Flow: short\nRepo: **~/Github/tools/kb-custom**\n",
            "Flow: short\nRepo: https://github.com/owner/kb-custom#readme\n",
        ):
            env, why = self._route(task_text=task_repo)
            self.assertIsNone(env, task_repo)
            self.assertIn("knowledge-base work runs on rig", why)
        # Live git repo with neutral directory name but GitHub knowledge-bases origin
        with tempfile.TemporaryDirectory() as td:
            repo = os.path.join(td, "neutral-dir")
            os.makedirs(repo)
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
            subprocess.run(["git", "remote", "add", "origin", self.GH_KB], cwd=repo, check=True)
            env, why = mc_boat.explain_boat_route("auto", repo, off_flag="", generic_env="base")
            self.assertIsNone(env)
            self.assertIn("knowledge-base work runs on rig", why)
            why_direct = mc_boat.local_only_reason(cwd=repo)
            self.assertIsNotNone(why_direct)
            self.assertIn("knowledge-base work runs on rig", why_direct)

    def test_kb_task_and_card_text_route_to_rig(self):
        self.assertIn("kb-build", mc_boat.LOCAL_ONLY_RISKS)
        for kw in (
            dict(card={"id": "c1", "risk": "kb-build"}),
            dict(task_text="Flow: short\nRisk: kb-build\n## Goal\nSync creator\n"),
            dict(card={"id": "kb-marktalksinvesting"}),
            dict(card={"id": "kbchat-spreadstrader-403"}),
            dict(card={"id": "orphan-pr-knowledge-bases-27"}),
            dict(label="kb-ingest @creator"),
            dict(card={"id": "c1", "tags": ["kb", "youtube"]}),
            dict(task_text="Flow: short\nTags: trading, kb\n"),
            dict(card={"id": "c1", "t": "Build Instagram KB for @marktalksinvesting"}),
            dict(card={"id": "c1", "t": "Delete source media for all existing knowledge bases"}),
            dict(card={"id": "c1", "n": "Run kb-ingest and update kb-chat allowlist"}),
            dict(task_text="# Update knowledge-base catalog\nFlow: short\n"),
            dict(task_text="Flow: short\n## Goal\nIngest YouTube videos into the knowledge base.\n"),
            dict(task_text="Flow: short\n## Goal\nRun kb-build for @codybjugan.\n"),
            dict(task_text="Flow: short\n## Goal\nConsult kb-chat on 127.0.0.1:8787.\n"),
            dict(task_text="Flow: short\n## Goal\nRun kb-ingest and KB scraping for @foo.\n"),
            dict(task_text="Flow: short\n## Goal\nPush summaries to knowledge-bases/trading/kwaant.\n"),
            dict(task_text="Flow: short\n## Goal\nKB @kwaant: 7-day delta check.\n"),
            dict(task_text="Flow: short\nTags: [kb, youtube]\n"),
            dict(task_text="Flow: short\n## Goal\nRebuild all KBs and update kb-builder.\n"),
            dict(task_text="Flow: short\n## Goal\nRun KB chat health check and KB jobs.\n"),
            dict(task_text="Flow: short\n## Goal\nBuilding a new youtube kb for @foo.\n"),
            dict(task_text="Flow: short\n## Goal\nSync knowledgebase index.\n"),
        ):
            env, why = self._route(**kw)
            self.assertIsNone(env, kw)
            self.assertIn("knowledge-base work runs on rig", why, kw)

    def test_kb_overrides_boat_only_and_explicit_env(self):
        # card boat=off / host=rig with KB stack needs no spurious override warning
        for extra in ({"boat": "off"}, {"host": "rig"}):
            env, why = self._route(card={"id": "c1", "stack": "kb", **extra})
            self.assertIsNone(env)
            self.assertIn("rig need: knowledge-base", why)
            self.assertNotIn("WARNING", why)
        # boatOnly=1 fails closed (no Boat route -> refusal)
        env, why = self._route(card={"id": "kb-foo", "stack": "kb", "boatOnly": "1"})
        self.assertIsNone(env)
        self.assertIn("knowledge-base work runs on rig", why)
        self.assertIsNotNone(mc_boat.boat_only_refusal(env, why, "kb-foo"))
        # Explicit --boat omp-public still refuses KB repo/task
        env, why = self._route(mode="omp-public", cwd="/home/u/Github/knowledge-bases", repo_remote=self.GH_KB)
        self.assertIsNone(env)
        self.assertIn("knowledge-base work runs on rig", why)
        # boatOnly=1 suppresses "Boat fallback" in task Host: rig header too
        env, why = self._route(
            card={"id": "c-bo", "host": "rig", "boatOnly": "1"},
            task_text="Flow: short\nHost: rig (Boat fallback: lanes full)\n",
        )
        self.assertEqual(env, "base", why)

    def test_non_kb_jobs_still_route_to_boat(self):
        for kw in (
            dict(card={"id": "bot-retry-fix", "stack": "meta-dev", "t": "Fix retry backoff in omp-discord-bot"}),
            dict(cwd="/home/u/Github/tools/omp-discord-bot-wt-kb-fix"),
            dict(task_text="Flow: short\n## Goal\nIncrease buffer size from 64 KB to 128 KB (500kb cap).\n"),
            dict(task_text="Flow: short\n## Goal\nFix keyboard shortcut handling.\n"),
            dict(task_text="Flow: short\nNon-goal: do not touch kb-chat or knowledge-bases\n## Goal\nFix timeout.\n"),
            dict(task_text="Flow: short\nOut of scope: knowledge-base ingestion\n## Goal\nFix button label.\n"),
            dict(cwd="/home/u/Github/tools/my-app/src/kb"),
            dict(task_text="Flow: short\n## Goal\nRaise 64 KB stack limit and 16 KB index buffer.\n"),
            dict(task_text="Flow: short\n## Goal\nSend 128 KB update payload and 32 KB delta frame (4 KB work area).\n"),
            dict(task_text="Flow: short\n## Goal\nHandle non-KB jobs, non-KB stack, and 64-KB stack / 16-KB index limits.\n"),
            dict(task_text="Flow: short\n## Context\nFix IV | Receipt blocked: kb-chat unreachable\n## Steps\n1. Run tests.\n"),
        ):
            env, why = self._route(**kw)
            self.assertEqual(env, "base", (kw, why))
        # Hostnames and GitHub orgs starting with kb- must NOT be flagged as KB repos
        for remote in (
            "https://github.com/kb-labs/unrelated-app.git",
            "https://kb-gitlab.example.com/owner/unrelated-app.git",
        ):
            self.assertIsNone(mc_boat.rig_kb_local_reason(cwd="/tmp/neutral", repo_remote=remote), remote)
            self.assertIsNone(mc_boat.local_only_reason(cwd="/tmp/neutral", repo_remote=remote), remote)
        env, why = self._route(
            cwd="/tmp/neutral",
            repo_remote="https://github.com/kb-labs/unrelated-app.git",
            env_map={"kb-labs/unrelated-app": "base"},
        )
        self.assertEqual(env, "base", why)
        # Applied R11 receipt mentioning kb-chat in a non-KB card does NOT trigger rig_kb_local_reason
        c_rec = {
            "id": "openbb-iv",
            "stack": "vertex",
            "boatOnly": "1",
            "n": "🧾 Receipt blocked: Blocked in Boat.dev cloud sandbox (bx_4qzpnay3): kb-chat (127.0.0.1:8787) unreachable.",
        }
        self.assertIsNone(mc_boat.rig_kb_local_reason(card=c_rec))
        env, why = self._route(card=c_rec)
        self.assertEqual(env, "base", why)
        # Embedded R11 receipt line inside task_text (e.g. write_task_from_card Context) must NOT trigger KB routing,
        # while a real KB instruction in a later section still routes to rig.
        task_with_rec = (
            "# Task: Fix openbb IV caveat\nFlow: short\n\n## Context (card note)\n"
            "🧾 Receipt blocked: Blocked in Boat.dev cloud sandbox (bx_4qzpnay3): kb-chat (127.0.0.1:8787) unreachable.\n\n"
            "## Steps\n1. Run unit tests.\n"
        )
        self.assertIsNone(mc_boat.rig_kb_local_reason(card=c_rec, task_text=task_with_rec))
        env, why = self._route(card=c_rec, task_text=task_with_rec)
        self.assertEqual(env, "base", why)
        task_with_rec_and_kb_step = task_with_rec + "2. Run kb-ingest for @foo.\n"
        env, why = self._route(card=c_rec, task_text=task_with_rec_and_kb_step)
        self.assertIsNone(env)
        self.assertIn("knowledge-base work runs on rig", why)

    def test_mc_spawn_lane_model_respects_kb_stack(self):
        sp = _load_script("mc-spawn")
        conf = {"neonModel": "antigravity-cli/gemini-4-neon", "boatClaudeModel": "anthropic/claude-opus-5-5"}
        with unittest.mock.patch.object(mc_boat, "resolve_boat_env", return_value="base"):
            sp._ENV_CACHE.clear()
            lane, start = sp.lane_model(
                "anthropic/claude-opus-5-5",
                "auto",
                "/home/u/Github/tools/omp-discord-bot",
                conf=conf,
                stack="kb",
            )
            self.assertIsNone(lane)
            self.assertEqual(start, "anthropic/claude-opus-5-5")

    def test_mc_autogrind_boat_routable_respects_kb_stack(self):
        ag = _load_script("mc-autogrind")
        with unittest.mock.patch.object(ag, "repo_choice", return_value=("/home/u/Github/tools/omp-discord-bot", "stack")), \
                unittest.mock.patch.object(mc_boat, "git_origin_url", return_value=self.GH_BOT), \
                unittest.mock.patch.object(mc_boat, "BOAT_OFF_FLAG", ""), \
                unittest.mock.patch.dict(os.environ, {"MC_BOAT_MODE": "auto"}):
            self.assertTrue(
                ag._boat_routable(
                    {"id": "c-meta", "t": "Fix retry"},
                    "meta-dev",
                    "Flow: short\n## Goal\nFix retry\n",
                    "auto",
                )
            )
            self.assertFalse(
                ag._boat_routable(
                    {"id": "c-kb", "t": "Sync creator"},
                    "kb",
                    "Flow: short\n## Goal\nSync\n",
                    "auto",
                )
            )

    def test_kb_space_area_and_stack_header_and_remote_web_urls(self):
        # Canonical space-separated "Knowledge Bases" area and Stack: header
        for kw in (
            dict(card={"id": "c1", "area": "Knowledge Bases"}),
            dict(card={"id": "c1", "stack": "knowledge base"}),
            dict(stack="Knowledge Bases"),
            dict(task_text="Flow: short\nStack: knowledge bases\n## Goal\nSync creator\n"),
            dict(task_text="Flow: short\n**Stack:** `Knowledge Bases`\n## Goal\nSync creator\n"),
        ):
            env, why = self._route(**kw)
            self.assertIsNone(env, kw)
            self.assertIn("knowledge-base work runs on rig", why, kw)
        # Remote URLs with web-UI subpaths: KB repo matched, non-KB repo with kb-* filename ignored
        for kb_url in (
            "https://github.com/owner/kb-custom/tree/main",
            "https://github.com/owner/kb-custom/pull/12",
            "https://omarchy-rig.example-tailnet.ts.net:8446/owner/kb-custom/-/merge_requests/12",
            "https://github.com/owner/knowledge-bases/blob/main/README.md",
        ):
            self.assertIsNotNone(mc_boat.rig_kb_local_reason(cwd="/tmp/neutral", repo_remote=kb_url), kb_url)
        for non_kb_url in (
            "https://github.com/owner/omp-discord-bot/blob/main/scripts/kb-helper.py",
            "https://github.com/owner/omp-discord-bot/tree/main/kb-docs",
            "https://github.com/kb-labs/actions",
            "https://github.com/kb-labs/wiki",
        ):
            self.assertIsNone(mc_boat.rig_kb_local_reason(cwd="/tmp/neutral", repo_remote=non_kb_url), non_kb_url)
        # Fenced code blocks and period-separated Receipt blocked: in task_text do NOT false-positive
        for safe_task in (
            "Flow: short\n## Context (card note)\nFix IV. Receipt blocked: kb-chat unreachable\n## Steps\n1. Run tests.\n",
            "Flow: short\n## Debug log\n```\nERROR: kb-chat unreachable\nknowledge-base sync failed\n```\n## Steps\n1. Fix timeout.\n",
        ):
            env, why = self._route(task_text=safe_task)
            self.assertEqual(env, "base", (safe_task, why))
        # rig_kb_need produces a named rig need accepted by named_rig_need
        need = mc_boat.rig_kb_need(mc_boat.rig_kb_local_reason(stack="kb"))
        self.assertTrue(mc_boat.named_rig_need(need), need)
        self.assertTrue(mc_boat.named_rig_need(mc_boat.rig_kb_need()), "default rig_kb_need")

    def test_mc_spawn_early_gates_resolve_kb_stack_without_stack_flag(self):
        import argparse
        sp = _load_script("mc-spawn")
        # Card with neutral area/title/cwd where resolve_stack resolves to "kb" (e.g. via STACK_KEYWORDS):
        # 1) early boatOnly gate must forward resolved stack and refuse with EXIT_BOAT_ONLY before panes().
        # 2) early --fresh-attempt --keep-tests gate must forward resolved stack so KB job is NOT refused with exit 5.
        with tempfile.TemporaryDirectory() as td:
            task_p = os.path.join(td, "task.md")
            with open(task_p, "w") as f:
                f.write("# Task: Sync notes\nFlow: short\n## Acceptance check\n- ok\n")
            base_ns = dict(
                label="sync-notes", cwd=td, task=task_p, card="c-kb-kw",
                stack=None, boat="auto", rig_need=None, boat_only=False,
                fresh_attempt=False, keep_tests=False, dry_run=True,
                queue=None, queue_id=None, workspace=None, base=None,
                no_worktree=True, isolate="auto",
            )
            card_bo = {"id": "c-kb-kw", "t": "Sync notes", "area": "general", "boatOnly": "1"}
            args_bo = argparse.Namespace(**base_ns)
            with unittest.mock.patch.object(sp, "_card_is_done", return_value=False), \
                    unittest.mock.patch.object(sp, "resolve_cwd", return_value=None), \
                    unittest.mock.patch.object(sp, "_card_for_boat", return_value=card_bo), \
                    unittest.mock.patch.object(sp, "_receipt", return_value=None), \
                    unittest.mock.patch.object(sp, "panes", side_effect=AssertionError("panes() must not run before early boatOnly refusal")), \
                    unittest.mock.patch.object(sp, "resolve_stack", return_value="kb") as m_rs, \
                    unittest.mock.patch.object(mc_boat, "git_origin_url", return_value=self.GH_BOT), \
                    unittest.mock.patch.object(mc_boat, "BOAT_OFF_FLAG", ""):
                rc = sp.spawn(args_bo)
            self.assertEqual(rc, sp.EXIT_BOAT_ONLY)
            m_rs.assert_called_with(None, "general", "Sync notes sync-notes", create=False)

            # Now test --fresh-attempt --keep-tests: with resolve_stack -> "kb", early gate sees local route and does NOT return 5.
            card_kt = {"id": "c-kb-kt", "t": "Sync notes", "area": "general"}
            args_kt = argparse.Namespace(**{**base_ns, "card": "c-kb-kt", "fresh_attempt": True, "keep_tests": True})
            sentinel = RuntimeError("passed-early-keep-tests-gate")
            with unittest.mock.patch.object(sp, "_card_is_done", return_value=False), \
                    unittest.mock.patch.object(sp, "resolve_cwd", return_value=None), \
                    unittest.mock.patch.object(sp, "prepare_fresh_attempt", return_value={"keep_tests": True}), \
                    unittest.mock.patch.object(sp, "_card_for_boat", return_value=card_kt), \
                    unittest.mock.patch.object(sp, "_receipt", return_value=None), \
                    unittest.mock.patch.object(sp, "panes", side_effect=sentinel), \
                    unittest.mock.patch.object(sp, "resolve_stack", return_value="kb") as m_rs2, \
                    unittest.mock.patch.object(mc_boat, "git_origin_url", return_value=self.GH_BOT), \
                    unittest.mock.patch.object(mc_boat, "BOAT_OFF_FLAG", ""):
                with self.assertRaises(RuntimeError) as ctx_err:
                    sp.spawn(args_kt)
            self.assertIs(ctx_err.exception, sentinel)
            m_rs2.assert_called_with(None, "general", "Sync notes sync-notes", create=False)

class TestBoatBillingDepletionAndAutoClear(unittest.TestCase):
    """Card fm-spawn-rig-default-mac-overflow (owner 2026-12-08): Boat usage_depleted -> Rig default + auto-clear on reset."""

    DEPLETED_BILLING_JSON = json.dumps({
        "event": "billing.status",
        "limits": {
            "billingStatus": "depleted",
            "blockedReason": "usage_depleted",
            "startBlockedReason": "usage_depleted",
            "canStart": False,
            "subscriptionCurrentPeriodEnd": "2026-12-22T00:22:09.000Z",
            "planIncluded": {"periodEnd": "2026-12-22T00:22:09.000Z", "vmHoursRemaining": 0},
        },
    })
    ACTIVE_BILLING_JSON = json.dumps({
        "event": "billing.status",
        "limits": {
            "billingStatus": "active",
            "blockedReason": None,
            "startBlockedReason": None,
            "canStart": True,
            "subscriptionCurrentPeriodEnd": "2027-01-22T00:22:09.000Z",
            "planIncluded": {"periodEnd": "2027-01-22T00:22:09.000Z", "vmHoursRemaining": 555.56},
        },
    })

    def test_parse_boat_billing_and_iso_ms(self):
        period_ms = mc_boat.parse_iso_ms("2026-12-22T00:22:09.000Z")
        self.assertEqual(period_ms, 1797898929000)
        self.assertEqual(mc_boat.parse_iso_ms("2026-12-22T00:22:09Z"), 1797898929000)
        self.assertIsNone(mc_boat.parse_iso_ms("not-a-timestamp"))

        dep = mc_boat.parse_boat_billing("notice: checking\n" + self.DEPLETED_BILLING_JSON)
        self.assertIsNotNone(dep)
        self.assertFalse(dep["canStart"])
        self.assertTrue(dep["depleted"])
        self.assertEqual(dep["blockedReason"], "usage_depleted")
        self.assertEqual(dep["periodEnd"], "2026-12-22T00:22:09.000Z")
        self.assertEqual(dep["periodEndMs"], 1797898929000)

        act = mc_boat.parse_boat_billing(self.ACTIVE_BILLING_JSON)
        self.assertTrue(act["canStart"])
        self.assertFalse(act["depleted"])
        self.assertIsNone(mc_boat.parse_boat_billing(""))
        self.assertIsNone(mc_boat.parse_boat_billing("not json"))

        self.assertTrue(mc_boat.is_usage_depleted_error("Error: start blocked (usage_depleted)"))
        self.assertTrue(mc_boat.is_usage_depleted_error('{"billingStatus": "depleted"}'))
        self.assertFalse(mc_boat.is_usage_depleted_error("network timeout"))

    def test_auto_boat_depleted_writes_without_env_and_protects_manual_flag(self):
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")
            now_ms = 1796760000000
            until_ms = 1797898929000
            # Even with MC_BOAT_AUTO_OFF unset/0, AUTO_BILLING_TOKEN writes boat.off while quota/fastfail do not.
            with mock.patch.dict(os.environ, {"MC_BOAT_AUTO_OFF": "0"}):
                self.assertFalse(mc_boat.write_auto_boat_off(mc_boat.AUTO_QUOTA_TOKEN, until_ms, "q", off, now_ms=now_ms))
                self.assertFalse(os.path.exists(off))
                self.assertTrue(mc_boat.write_auto_boat_off(mc_boat.AUTO_BILLING_TOKEN, until_ms, "usage_depleted", off, now_ms=now_ms))
                self.assertTrue(os.path.exists(off))
                self.assertEqual(open(off).read().split()[:2], [mc_boat.AUTO_BILLING_TOKEN, str(until_ms)])

            # Running auto-boat-depleted is never downgraded by quota or fast-fail even when MC_BOAT_AUTO_OFF=1.
            with mock.patch.dict(os.environ, {"MC_BOAT_AUTO_OFF": "1"}):
                self.assertFalse(mc_boat.write_auto_boat_off(mc_boat.AUTO_FASTFAIL_TOKEN, until_ms + 999999, "ff", off, now_ms=now_ms))
                self.assertFalse(mc_boat.write_auto_boat_off(mc_boat.AUTO_QUOTA_TOKEN, until_ms + 999999, "q", off, now_ms=now_ms))
                self.assertEqual(open(off).read().split()[0], mc_boat.AUTO_BILLING_TOKEN)

            # Manual flag is never overwritten or cleared by AUTO_BILLING_TOKEN.
            open(off, "w").write("owner-manual-hold\n")
            self.assertFalse(mc_boat.write_auto_boat_off(mc_boat.AUTO_BILLING_TOKEN, until_ms + 999999, "dep", off, now_ms=now_ms))
            self.assertIsNone(mc_boat.clear_auto_boat_off(until_ms + 999999, off, billing_ok=True))
            self.assertEqual(open(off).read(), "owner-manual-hold\n")

    def test_clear_auto_boat_off_billing_token_early_on_can_start_and_after_until(self):
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")
            until_ms = 1797898929000
            mc_boat.write_auto_boat_off(mc_boat.AUTO_BILLING_TOKEN, until_ms, "usage_depleted", off, now_ms=until_ms - 10000)
            # Before until_ms with billing_ok=None or False: stays paused.
            self.assertIsNone(mc_boat.clear_auto_boat_off(until_ms - 1, off, billing_ok=None))
            self.assertIsNone(mc_boat.clear_auto_boat_off(until_ms - 1, off, billing_ok=False))
            # Even at/after until_ms with billing_ok=False (still depleted): stays paused.
            self.assertIsNone(mc_boat.clear_auto_boat_off(until_ms + 5000, off, billing_ok=False))
            self.assertTrue(os.path.exists(off))
            # Early clear when billing reports canStart: true (billing_ok=True).
            self.assertEqual(mc_boat.clear_auto_boat_off(until_ms - 5000, off, billing_ok=True), mc_boat.AUTO_BILLING_TOKEN)
            self.assertFalse(os.path.exists(off))
            # Time-based clear when billing_ok=None and now_ms >= until_ms.
            mc_boat.write_auto_boat_off(mc_boat.AUTO_BILLING_TOKEN, until_ms, "usage_depleted", off, now_ms=until_ms - 10000)
            self.assertEqual(mc_boat.clear_auto_boat_off(until_ms, off, billing_ok=None), mc_boat.AUTO_BILLING_TOKEN)
            self.assertFalse(os.path.exists(off))

    def test_sync_boat_billing_lifecycle_pause_cache_clear_and_manual_preservation(self):
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")
            cache = os.path.join(td, "boat-billing.json")
            dep = mc_boat.parse_boat_billing(self.DEPLETED_BILLING_JSON)
            act = mc_boat.parse_boat_billing(self.ACTIVE_BILLING_JSON)
            t0 = 1796760000000
            period_ms = dep["periodEndMs"]
            calls = []

            def fetch_dep():
                calls.append("dep")
                return dep

            def fetch_act():
                calls.append("act")
                return act

            # 1) First check sees usage_depleted -> writes boat.off until periodEndMs.
            r1 = mc_boat.sync_boat_billing(t0, off_flag=off, state_path=cache, fetcher=fetch_dep, check_interval_ms=30 * 60_000)
            self.assertEqual(r1["action"], "paused")
            self.assertTrue(r1["alert"])
            self.assertEqual(r1["untilMs"], period_ms)
            self.assertTrue(os.path.exists(off))
            self.assertEqual(len(calls), 1)

            # 2) Within throttle window before periodEndMs -> cached, no CLI call.
            r2 = mc_boat.sync_boat_billing(t0 + 60_000, off_flag=off, state_path=cache, fetcher=fetch_act, check_interval_ms=30 * 60_000)
            self.assertEqual(r2["action"], "cached")
            self.assertEqual(len(calls), 1)

            # 3) At periodEndMs -> immediately re-checks even inside interval; canStart: true clears boat.off!
            r3 = mc_boat.sync_boat_billing(period_ms, off_flag=off, state_path=cache, fetcher=fetch_act, check_interval_ms=999 * 3600_000)
            self.assertEqual(r3["action"], "cleared")
            self.assertEqual(r3["cleared"], mc_boat.AUTO_BILLING_TOKEN)
            self.assertFalse(os.path.exists(off))
            self.assertEqual(len(calls), 2)

            # 4) Manual flag is never touched or cleared.
            open(off, "w").write("2026-12-08 manual owner override\n")
            r4 = mc_boat.sync_boat_billing(period_ms + 999 * 3600_000, off_flag=off, state_path=cache, fetcher=fetch_act, check_interval_ms=1000)
            self.assertEqual(r4["action"], "manual_flag")
            self.assertTrue(os.path.exists(off))

    def test_explain_boat_route_reports_usage_depleted_rig_default(self):
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")
            mc_boat.write_auto_boat_off(mc_boat.AUTO_BILLING_TOKEN, 1797898929000, "usage_depleted", off, now_ms=1796760000000)
            env, why = mc_boat.explain_boat_route(
                "auto", "/home/u/Github/trading/vertex-research-public",
                repo_remote="https://github.com/owner/vertex-research-public.git",
                off_flag=off,
            )
            self.assertIsNone(env)
            self.assertIn("kill switch", why)
            self.assertIn("usage_depleted -> rig default", why)

    def test_boat_worker_usage_depleted_sets_boat_off_and_starts_again_on_the_rig(self):
        bw = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")
            task_p = os.path.join(td, "task.md")
            ledger = os.path.join(td, "ledger.jsonl")
            open(task_p, "w").write("# Task\nFlow: short\n## Acceptance check\n- ok\n")
            import time
            mc_calls = []
            alerts = []
            dep = {**mc_boat.parse_boat_billing(self.DEPLETED_BILLING_JSON), "periodEndMs": int(time.time() * 1000) + 3 * 86_400_000}

            def fake_run(cmd, *a, **kw):
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="Error: cannot start sandbox: usage_depleted")

            def fake_mc(*args):
                mc_calls.append(args)
                return subprocess.CompletedProcess(["mc", *args], 0, stdout="", stderr="")

            with mock.patch.object(mc_boat, "BOAT_OFF_FLAG", off), \
                    mock.patch.object(mc_boat, "fetch_boat_billing", return_value=dep), \
                    mock.patch.object(bw.mc_boat, "read_rig_omp_version", return_value="19.8.6"), \
                    mock.patch.object(bw.subprocess, "run", side_effect=fake_run), \
                    mock.patch.object(bw, "_mc", side_effect=fake_mc), \
                    mock.patch.object(bw, "_alert", side_effect=alerts.append), \
                    mock.patch.object(bw, "_start_again", return_value=bw.mc_boat_gitlab.FALLBACK_EXIT) as again, \
                    mock.patch.object(bw, "_card_boat_only", return_value=False):
                rc = bw.main(["--env", "omp-public", "--name", "test-dep", "--task", task_p, "--card", "c-dep", "--ledger", ledger])
            self.assertEqual(rc, bw.mc_boat_gitlab.FALLBACK_EXIT)
            self.assertTrue(os.path.exists(off))
            self.assertEqual(open(off).read().split()[:2], [mc_boat.AUTO_BILLING_TOKEN, str(dep["periodEndMs"])])
            self.assertEqual(len(alerts), 1)
            self.assertIn("usage_depleted", alerts[0])
            # Card boat-out-of-hours-rig-fallback: the worker starts the job on the rig itself (no planned card, no receipt).
            again.assert_called_once()
            self.assertFalse([c for c in mc_calls if c[0] in ("receipt", "set")])

    def test_autogrind_boat_depleted_defaults_to_rig_and_clears_on_billing_reset(self):
        ag = _load_script("mc-autogrind")
        logs = []
        ag.log = logs.append
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")
            dep = mc_boat.parse_boat_billing(self.DEPLETED_BILLING_JSON)
            act = mc_boat.parse_boat_billing(self.ACTIVE_BILLING_JSON)
            t0 = 1796760000000
            ag.BOAT_OFF = off

            # Proactive sync detects usage_depleted -> writes boat.off.
            with mock.patch.object(ag.SP, "wall_alert"):
                res = ag.sync_boat_billing_state(t0, ag.DEFAULTS, dry_run=False, billing=lambda: dep)
            self.assertEqual(res["action"], "paused")
            self.assertTrue(os.path.exists(off))

            # While boat.off exists, free_slots sets Boat neon=0 so pick() defaults to rig claude lane!
            cards = [
                {"id": "c-rig-def", "s": "planned", "stack": "vertex", "t": "Normal task"},
                {"id": "c-bo", "s": "planned", "stack": "vertex", "t": "Boat only task", "boatOnly": "1"},
            ]
            conf = {**ag.DEFAULTS, "defaultCap": 2, "neonModel": "antigravity-cli/gemini-4-neon"}
            with mock.patch.object(ag.SP, "live_slots", return_value={}), \
                    mock.patch.object(ag.SP, "reservations", return_value=[]), \
                    mock.patch.object(ag.SP, "read_jsonl", return_value=[]), \
                    mock.patch.object(ag.SP, "boat_tabs", return_value=set()), \
                    mock.patch.object(ag.SP, "mac_tabs", return_value=set()), \
                    mock.patch.object(ag.SP, "stack_caps", return_value={"vertex": 2}):
                lanes = {}
                free, _detail = ag.free_slots(cards, conf, [], lanes=lanes, neon_open=True, boat_claude_open=False)
            self.assertEqual(lanes["vertex"]["neon"], 0)
            self.assertEqual(lanes["vertex"]["claude"], 2)
            self.assertEqual(free["vertex"], 2)

            ctx = {
                "byId": {c["id"]: c for c in cards}, "holds": {}, "cfg": conf, "now": t0,
                "recent": {}, "freeze": None, "queued": set(), "budget": 4,
                "stackOf": lambda c: "vertex", "tries": {}, "progress": {}, "receipts": {},
                "lanes": lanes, "boatOk": lambda *_: False,
            }
            with mock.patch.object(ag, "task_path", return_value=None), \
                    mock.patch.object(ag, "skip_reason", return_value=None):
                starts, _skipped = ag.pick(cards, ctx, free)
            self.assertEqual([c["id"] for c, _ in starts], ["c-rig-def"])
            self.assertEqual(ctx["laneOf"]["c-rig-def"], "claude")
            self.assertIn("c-bo", ctx["waits"])

            # When billing reports canStart: true at reset, clear_auto_boat_off removes boat.off!
            cleared = ag.clear_auto_boat_off(dep["periodEndMs"], conf, billing=lambda: act)
            self.assertTrue(cleared)
            self.assertFalse(os.path.exists(off))
            self.assertTrue(any("Boat billing credits reset" in ln for ln in logs))


class TestRigOverflowToMac(unittest.TestCase):
    """Card fm-spawn-rig-default-mac-overflow (owner 2026-12-08): Rig overflow -> omarchy-mac over SSH."""

    def test_mac_overflow_enabled_cap_and_threshold(self):
        import mc_mac
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "mac-overflow.off")
            self.assertEqual(mc_mac.mac_overflow_enabled("auto", off_flag=off, env={})[0], True)
            self.assertEqual(mc_mac.mac_overflow_enabled("off", off_flag=off, env={})[0], False)
            self.assertEqual(mc_mac.mac_overflow_enabled("auto", off_flag=off, env={"MC_MAC_OVERFLOW": "0"})[0], False)
            open(off, "w").close()
            self.assertEqual(mc_mac.mac_overflow_enabled("auto", off_flag=off, env={})[0], False)

        self.assertEqual(mc_mac.mac_overflow_cap({}, {}), mc_mac.DEFAULT_MAC_MAX_JOBS)
        self.assertEqual(mc_mac.mac_overflow_cap({"macOverflowMax": 5}, {}), 5)
        self.assertEqual(mc_mac.mac_overflow_cap({"macOverflowMax": 5}, {"MC_MAC_MAX_JOBS": "2"}), 2)
        self.assertEqual(mc_mac.rig_overflow_threshold({}, {}), 0)
        self.assertEqual(mc_mac.rig_overflow_threshold({"rigOverflowThreshold": 8}, {}), 8)
        self.assertEqual(mc_mac.rig_overflow_threshold({"rigOverflowThreshold": 8}, {"MC_RIG_OVERFLOW_CAP": "4"}), 4)

    def test_mac_ineligible_reason_blocks_rig_bound_boat_only_risks_and_gpu_browser(self):
        import mc_mac
        with tempfile.TemporaryDirectory() as td:
            subprocess.run(["git", "init", "-q", td], check=True)
            # Normal non-rig-bound git task is eligible.
            self.assertIsNone(
                mc_mac.mac_ineligible_reason(
                    cwd=td, card={"id": "c-ok", "risk": "code"}, stack="infra",
                    task_text="# Fix parser\nFlow: short\n## Acceptance check\n- tests pass\n",
                    repo_remote="https://github.com/owner/vertex-research-public.git",
                )
            )
            # Boat-only cards never overflow to Mac.
            self.assertIsNotNone(mc_mac.mac_ineligible_reason(cwd=td, card={"id": "c-bo", "boatOnly": "1"}))
            self.assertIsNotNone(mc_mac.mac_ineligible_reason(cwd=td, boat_only=True))
            # Hardware (Herdr, GPU, browser) and RemoteVPS stay on the rig, also next to a need that goes over ssh.
            for bad_task in (
                "Open a herdr tab for this\n",
                "Run nvidia-smi and check GPU load\n",
                "Run systemctl --user status foo\nthen hyprctl reload\n",
                "Host: rig (rig files: ~/x; local models)\n",
                "Host: rig (rig systemd units, Herdr)\n",
                "Run puppeteer headless chrome e2e tests\n",
                "Run ssh root@remotevps status\n",
            ):
                self.assertIsNotNone(mc_mac.mac_ineligible_reason(cwd=td, task_text=bad_task), bad_task)
            # Files, services and the tailnet go over ssh (card mac-takes-file-jobs).
            for ok_task in (
                "Run systemctl --user restart foo.service\n",
                "Edit ~/.config/omp-discord/none.json\n",
                "Host: rig (rig files)\n",
                "Host: rig (rig GitLab MR; tailnet-only)\n",
            ):
                self.assertIsNone(mc_mac.mac_ineligible_reason(cwd=td, task_text=ok_task), ok_task)
            self.assertIsNone(mc_mac.mac_ineligible_reason(cwd=td, risk="kb-build"))
            # Other local-only risks stay on rig.
            for rk in ("service-deploy", "secrets", "orders"):
                self.assertIsNotNone(mc_mac.mac_ineligible_reason(cwd=td, risk=rk), rk)
            # Elevated isolation and --keep-tests stay on rig.
            self.assertIsNotNone(mc_mac.mac_ineligible_reason(cwd=td, iso_profile="service-deploy"))
            self.assertIsNotNone(mc_mac.mac_ineligible_reason(cwd=td, keep_tests=True))
            # A folder without a repo gets an empty start; a shared checkout with --no-worktree stays on the rig.
            with tempfile.TemporaryDirectory() as non_git:
                self.assertIsNone(mc_mac.mac_ineligible_reason(cwd=non_git, no_worktree=True))
            self.assertIsNotNone(mc_mac.mac_ineligible_reason(cwd=td, no_worktree=True))
            self.assertIsNotNone(mc_mac.mac_ineligible_reason(cwd=None))

    def test_check_mac_reachable_caches_and_enforces_batch_and_host_keys(self):
        import mc_mac
        seen_cmds = []

        def fake_run(cmd, *a, **kw):
            seen_cmds.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout="Linux\nmac-ready\ntmp-kb=9999999\nmem-kb=9999999\n", stderr="")

        with tempfile.TemporaryDirectory() as td:
            health = os.path.join(td, "mac-health.json")
            off = os.path.join(td, "mac-overflow.off")
            t0 = 1_700_000_000_000
            with mock.patch.object(mc_mac.subprocess, "run", side_effect=fake_run), \
                    mock.patch.object(mc_mac, "_broker_problem", return_value=None):
                ok, why = mc_mac.check_mac_reachable("omarchy-mac", state_path=health, off_flag=off, now_ms=t0, env={})
                self.assertTrue(ok, why)
                self.assertEqual(len(seen_cmds), 1)
                self.assertIn("BatchMode=yes", seen_cmds[0])
                self.assertIn("StrictHostKeyChecking=yes", seen_cmds[0])
                # Cached within HEALTH_OK_TTL_MS -> no second SSH call.
                ok2, _ = mc_mac.check_mac_reachable("omarchy-mac", state_path=health, off_flag=off, now_ms=t0 + 10_000, env={})
                self.assertTrue(ok2)
                self.assertEqual(len(seen_cmds), 1)

            # Unreachable Mac fails closed.
            ok_down, why_down = mc_mac.check_mac_reachable(
                "omarchy-mac", state_path=health, off_flag=off, now_ms=t0 + 999_999,
                probe=lambda h, to: (False, "ssh omarchy-mac timed out after 5s"), env={},
            )
            self.assertFalse(ok_down)
            self.assertIn("timed out", why_down)

    def test_mac_worker_remote_script_non_disruptive_and_safe(self):
        mw = _load_script("mc-mac-worker")
        script = mw.build_remote_script(
            work_dir="/tmp/mc-mac-worker/c1-123",
            rig_host="omarchy-rig",
            rig_repo="/home/owner/Github/trading/vertex-research-public",
            branch="ws/c1-fix",
            base_branch="main",
            card="c1",
            stack="vertex",
            model="antigravity-cli/gemini-4-neon",
            nice_level=10,
            pane="wB:p99",
        )
        self.assertIn("trap cleanup EXIT", script)
        self.assertIn("nice -n 10 omp -p", script)
        self.assertIn("StrictHostKeyChecking=yes", script)
        self.assertIn("BatchMode=yes", script)
        self.assertIn("push_work HEAD:refs/heads/ws/c1-fix", script)
        self.assertNotIn("--force", script)
        self.assertNotIn("hyprctl", script)
        with self.assertRaises(ValueError):
            mw.build_remote_script(
                work_dir="/tmp/x", rig_host="omarchy-rig", rig_repo="/tmp/r",
                branch="--bad-branch", base_branch="main", card="c1", stack="vertex",
                model="", nice_level=10, pane="wB:p1",
            )

    def test_mc_spawn_rig_default_and_mac_overflow_on_cap_and_threshold(self):
        import mc_mac
        sp = _load_script("mc-spawn")
        # The old order (Boat, rig, Mac); "Mac first" is in test_mc_mac_first.py.
        old_order = mock.patch.object(mc_mac, "mac_first_skip", return_value="old order")
        old_order.start()
        self.addCleanup(old_order.stop)
        with tempfile.TemporaryDirectory() as td:
            repo = os.path.join(td, "repo")
            os.makedirs(repo)
            subprocess.run(["git", "init", "-q", "-b", "main", repo], check=True)
            subprocess.run(["git", "-C", repo, "config", "user.email", "t@t"], check=True)
            subprocess.run(["git", "-C", repo, "config", "user.name", "t"], check=True)
            open(os.path.join(repo, "f.txt"), "w").write("hi\n")
            subprocess.run(["git", "-C", repo, "add", "f.txt"], check=True)
            subprocess.run(["git", "-C", repo, "commit", "-q", "-m", "init"], check=True)
            subprocess.run(["git", "-C", repo, "remote", "add", "origin", "https://github.com/owner/vertex-research-public.git"], check=True)
            task_p = os.path.join(td, "task.md")
            open(task_p, "w").write("# Normal feature\nFlow: short\n## Acceptance check\n- tests pass\n")
            off = os.path.join(td, "boat.off")
            mc_boat.write_auto_boat_off(mc_boat.AUTO_BILLING_TOKEN, 1797898929000, "usage_depleted", off, now_ms=1796760000000)

            def make_args(**kw):
                base = dict(
                    label="overflow-job", cwd=repo, task=task_p, card="c-ovf", stack="infra",
                    slug=None, base="main", model=None, workspace="wT", no_worktree=False,
                    boat="auto", rig_need=None, boat_only=False, isolate="off", dry_run=True,
                    queue=None, queue_id=None, queue_attempts=0, queue_ts=0, queue_alerted=0,
                    queue_spilled_from=None, queue_handoff=None, mac_overflow="auto",
                    fresh_attempt=None, keep_tests=[], prior_branch=None, failure_note=None,
                )
                base.update(kw)
                return argparse.Namespace(**base)

            # 1) Boat depleted + rig has free slot (0/1) -> runs on rig default (NOT Mac, NOT Boat).
            args_rig = make_args()
            with mock.patch.dict(os.environ, {"MC_MAC_OVERFLOW": "auto", "MC_MAC_MAX_JOBS": "3", "MC_RIG_OVERFLOW_CAP": "0"}), \
                    mock.patch.object(mc_boat, "BOAT_OFF_FLAG", off), \
                    mock.patch.object(mc_mac, "MAC_OFF_FLAG", os.path.join(td, "no-mac.off")), \
                    mock.patch.object(sp, "STATE", td), \
                    mock.patch.object(sp, "QUEUE", os.path.join(td, "queued.jsonl")), \
                    mock.patch.object(sp, "SPAWNED", os.path.join(td, "spawned.jsonl")), \
                    mock.patch.object(sp, "RESERVED", os.path.join(td, "reserved.json")), \
                    mock.patch.object(sp, "SLOTS_LOCK", os.path.join(td, "slots.lock")), \
                    mock.patch.object(sp, "card_list", return_value=[{"id": "c-ovf", "s": "planned", "stack": "infra"}]), \
                    mock.patch.object(sp, "stack_caps", return_value={"infra": 1}), \
                    mock.patch.object(sp, "live_slots", return_value={}), \
                    mock.patch.object(sp, "panes", return_value=[]):
                q_res = sp.cap_check(args_rig, "infra", "wT", task_text=open(task_p).read(), repo_cwd=repo)
            self.assertIsNone(q_res)
            self.assertFalse(getattr(args_rig, "_mac_overflow", False))

            # 2) Boat depleted + rig cap full (1/1) + Mac reachable -> overflows to omarchy-mac!
            args_mac = make_args()
            with mock.patch.dict(os.environ, {"MC_MAC_OVERFLOW": "auto", "MC_MAC_MAX_JOBS": "3", "MC_RIG_OVERFLOW_CAP": "0"}), \
                    mock.patch.object(mc_boat, "BOAT_OFF_FLAG", off), \
                    mock.patch.object(mc_mac, "MAC_OFF_FLAG", os.path.join(td, "no-mac.off")), \
                    mock.patch.object(mc_mac, "check_mac_reachable", return_value=(True, "reachable")), \
                    mock.patch.object(sp, "STATE", td), \
                    mock.patch.object(sp, "QUEUE", os.path.join(td, "queued.jsonl")), \
                    mock.patch.object(sp, "SPAWNED", os.path.join(td, "spawned.jsonl")), \
                    mock.patch.object(sp, "RESERVED", os.path.join(td, "reserved.json")), \
                    mock.patch.object(sp, "SLOTS_LOCK", os.path.join(td, "slots.lock")), \
                    mock.patch.object(sp, "card_list", return_value=[{"id": "c-ovf", "s": "planned", "stack": "infra"}]), \
                    mock.patch.object(sp, "stack_caps", return_value={"infra": 1}), \
                    mock.patch.object(sp, "live_slots", return_value={"c-busy": "wT:t1"}), \
                    mock.patch.object(sp, "panes", return_value=[{"pane_id": "wT:p1", "tab_id": "wT:t1"}]):
                q_res2 = sp.cap_check(args_mac, "infra", "wT", task_text=open(task_p).read(), repo_cwd=repo)
            self.assertIsNone(q_res2)
            self.assertTrue(getattr(args_mac, "_mac_overflow", False))
            self.assertEqual(args_mac._mac_host, "omarchy-mac")

            # 3) Rig cap full + Mac UNREACHABLE -> queues normally instead of failing or dropping!
            args_down = make_args(dry_run=False)
            with mock.patch.dict(os.environ, {"MC_MAC_OVERFLOW": "auto", "MC_MAC_MAX_JOBS": "3", "MC_RIG_OVERFLOW_CAP": "0"}), \
                    mock.patch.object(mc_boat, "BOAT_OFF_FLAG", off), \
                    mock.patch.object(mc_mac, "MAC_OFF_FLAG", os.path.join(td, "no-mac.off")), \
                    mock.patch.object(mc_mac, "check_mac_reachable", return_value=(False, "ssh timed out")), \
                    mock.patch.object(sp, "STATE", td), \
                    mock.patch.object(sp, "QUEUE", os.path.join(td, "queued.jsonl")), \
                    mock.patch.object(sp, "SPAWNED", os.path.join(td, "spawned.jsonl")), \
                    mock.patch.object(sp, "RESERVED", os.path.join(td, "reserved.json")), \
                    mock.patch.object(sp, "SLOTS_LOCK", os.path.join(td, "slots.lock")), \
                    mock.patch.object(sp, "card_list", return_value=[{"id": "c-ovf", "s": "planned", "stack": "infra"}]), \
                    mock.patch.object(sp, "stack_caps", return_value={"infra": 1}), \
                    mock.patch.object(sp, "live_slots", return_value={"c-busy": "wT:t1"}), \
                    mock.patch.object(sp, "panes", return_value=[{"pane_id": "wT:p1", "tab_id": "wT:t1"}]):
                q_res3 = sp.cap_check(args_down, "infra", "wT", task_text=open(task_p).read(), repo_cwd=repo)
            self.assertIsNotNone(q_res3)
            self.assertTrue(q_res3.get("queued"))
            self.assertFalse(getattr(args_down, "_mac_overflow", False))

            # 4) Rig cap full + RIG-BOUND task -> queues on rig, NEVER overflows to Mac!
            args_rigbound = make_args(dry_run=True)
            with mock.patch.dict(os.environ, {"MC_MAC_OVERFLOW": "auto", "MC_MAC_MAX_JOBS": "3", "MC_RIG_OVERFLOW_CAP": "0"}), \
                    mock.patch.object(mc_boat, "BOAT_OFF_FLAG", off), \
                    mock.patch.object(mc_mac, "MAC_OFF_FLAG", os.path.join(td, "no-mac.off")), \
                    mock.patch.object(mc_mac, "check_mac_reachable", return_value=(True, "reachable")), \
                    mock.patch.object(sp, "STATE", td), \
                    mock.patch.object(sp, "QUEUE", os.path.join(td, "queued2.jsonl")), \
                    mock.patch.object(sp, "SPAWNED", os.path.join(td, "spawned.jsonl")), \
                    mock.patch.object(sp, "RESERVED", os.path.join(td, "reserved.json")), \
                    mock.patch.object(sp, "SLOTS_LOCK", os.path.join(td, "slots.lock")), \
                    mock.patch.object(sp, "card_list", return_value=[{"id": "c-ovf", "s": "planned", "stack": "infra"}]), \
                    mock.patch.object(sp, "stack_caps", return_value={"infra": 1}), \
                    mock.patch.object(sp, "live_slots", return_value={"c-busy": "wT:t1"}), \
                    mock.patch.object(sp, "panes", return_value=[{"pane_id": "wT:p1", "tab_id": "wT:t1"}]):
                q_res4 = sp.cap_check(args_rigbound, "infra", "wT", task_text="Flow: short\nCheck the GPU with nvidia-smi\n", repo_cwd=repo)
            self.assertIsNotNone(q_res4)
            self.assertTrue(q_res4.get("queued"))
            self.assertFalse(getattr(args_rigbound, "_mac_overflow", False))

    def test_mc_autogrind_rig_overflow_picks_mac_lane_and_respects_global_cap(self):
        ag = _load_script("mc-autogrind")
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")
            mc_boat.write_auto_boat_off(mc_boat.AUTO_BILLING_TOKEN, 1797898929000, "usage_depleted", off, now_ms=1796760000000)
            ag.BOAT_OFF = off
            cards = [
                {"id": "c-m1", "s": "planned", "stack": "vertex", "t": "Overflow 1"},
                {"id": "c-m2", "s": "planned", "stack": "example-org", "t": "Overflow 2"},
                {"id": "c-m3", "s": "planned", "stack": "vertex", "t": "Overflow 3 (over global cap)"},
                {"id": "c-rig", "s": "planned", "stack": "vertex", "t": "Rig only", "risk": "service-deploy"},
                {"id": "c-bo", "s": "planned", "stack": "vertex", "t": "Boat only", "boatOnly": "1"},
            ]
            conf = {**ag.DEFAULTS, "defaultCap": 1, "macOverflowMax": 2, "_macOpen": True}
            # Both stacks at rig local cap (1/1), Boat paused, 0 Mac jobs active -> 2 global Mac overflow slots.
            with mock.patch.dict(os.environ, {"MC_MAC_OVERFLOW": "auto", "MC_MAC_MAX_JOBS": ""}), \
                    mock.patch.object(ag.SP, "live_slots", side_effect=lambda st, p, c, why=None: {f"busy-{st}": f"wT:t-{st}"}), \
                    mock.patch.object(ag.SP, "reservations", return_value=[]), \
                    mock.patch.object(ag.SP, "read_jsonl", return_value=[]), \
                    mock.patch.object(ag.SP, "boat_tabs", return_value=set()), \
                    mock.patch.object(ag.SP, "mac_tabs", return_value=set()), \
                    mock.patch.object(ag.SP, "stack_caps", return_value={"vertex": 1, "example-org": 1}):
                lanes = {}
                free, detail = ag.free_slots(cards, conf, [], lanes=lanes, neon_open=True, boat_claude_open=False)
            self.assertEqual(lanes["vertex"], {"claude": 0, "neon": 0, "boatclaude": 0, "mac": 2})
            self.assertEqual(lanes["example-org"], {"claude": 0, "neon": 0, "boatclaude": 0, "mac": 2})
            self.assertIn("mac 0/2", detail["vertex"])
            with mock.patch.dict(os.environ, {"MC_MAC_MAX_JOBS": ""}), \
                    mock.patch.object(ag.SP, "live_slots", return_value={}), \
                    mock.patch.object(ag.SP, "reservations", return_value=[]), \
                    mock.patch.object(ag.SP, "read_jsonl", return_value=[]):
                ag.free_slots(cards, {**conf, "_macRoom": 1}, [], lanes=(few := {}), neon_open=True, boat_claude_open=False)
            self.assertEqual(few["vertex"]["mac"], 1)  # the memory holds fewer jobs than the number allows
            self.assertEqual(few["example-org"]["mac"], 1)
            with mock.patch.dict(os.environ, {"MC_MAC_MAX_JOBS": ""}), \
                    mock.patch.object(ag.SP, "live_slots", return_value={}), \
                    mock.patch.object(ag.SP, "reservations", return_value=[]), \
                    mock.patch.object(ag.SP, "read_jsonl", return_value=[]):
                for room, want in ((12, 12), (100, 64), (0, 0)):  # more than 8 jobs with enough memory; 64 is the runaway stop
                    ag.free_slots(cards, {**conf, "macOverflowMax": 64, "_macRoom": room}, [], lanes=(got := {}),
                                  neon_open=True, boat_claude_open=False)
                    self.assertEqual(got["vertex"]["mac"], want)

            ctx = {
                "byId": {c["id"]: c for c in cards}, "holds": {}, "cfg": conf, "now": 1796760000000,
                "recent": {}, "freeze": None, "queued": set(), "budget": 6,
                "stackOf": lambda c: c["stack"], "tries": {}, "progress": {}, "receipts": {},
                "lanes": lanes, "boatOk": lambda *_: False,
                "macOk": lambda c, st, txt: c.get("risk") != "service-deploy",
            }
            with mock.patch.object(ag, "task_path", return_value=None), \
                    mock.patch.object(ag, "skip_reason", return_value=None):
                starts, _skipped = ag.pick(cards, ctx, free)
            # Exactly 2 non-rig-bound cards start on Mac lane (global cap 2 across both stacks); c-m3, c-rig, c-bo wait.
            self.assertEqual([c["id"] for c, _ in starts], ["c-m1", "c-m2"])
            self.assertEqual(ctx["laneOf"]["c-m1"], "mac")
            self.assertEqual(ctx["laneOf"]["c-m2"], "mac")
            self.assertIn("c-m3", ctx["waits"])
            self.assertIn("c-rig", ctx["waits"])
            self.assertIn("c-bo", ctx["waits"])

            # Verify launch() passes --mac-overflow on when lane == "mac".
            ok_l, dry_cmd = ag.launch(
                cards[0], "vertex", "/tmp/repo", "/tmp/brief.md", True,
                ws="wT", boat="auto", model="antigravity-cli/gemini-4-neon", mac_overflow="on",
            )
            self.assertTrue(ok_l)
            self.assertIn("--mac-overflow on", dry_cmd)

    def test_review_r1_regressions(self):
        """Regression coverage for fresh-context diff review R1 findings."""
        import mc_mac

        # 1) mc-mac-worker quotes mc args via printf %q, forwards HERDR_PANE_ID, sets GIT_SSH_COMMAND, preserves workdir on push fail
        mw = _load_script("mc-mac-worker")
        script = mw.build_remote_script(
            work_dir="/tmp/mc-mac-worker/r1-1", rig_host="omarchy-rig", rig_repo="/tmp/repo",
            branch="ws/r1", base_branch="main", card="c-r1", stack="meta-dev",
            model="", nice_level=10, pane="wB:p42",
        )
        self.assertIn("printf '%q'", script)
        self.assertIn("HERDR_PANE_ID=$(printf '%q'", script)
        self.assertIn("GIT_SSH_COMMAND=", script)
        self.assertIn("GIT_TERMINAL_PROMPT=0", script)
        self.assertIn("KEEP_WORKDIR=1", script)

        # 2) --fresh-attempt is ineligible for Mac overflow
        self.assertIsNotNone(mc_mac.mac_ineligible_reason(fresh_attempt=True))

        # 3) check_mac_reachable(dry_run=True) does not invoke SSH or write cache
        with tempfile.TemporaryDirectory() as td:
            health = os.path.join(td, "mac-health.json")
            off = os.path.join(td, "no-mac.off")
            with mock.patch.object(mc_mac.subprocess, "run", side_effect=AssertionError("dry_run must not run ssh")):
                ok_dry, why_dry = mc_mac.check_mac_reachable("omarchy-mac", state_path=health, off_flag=off, dry_run=True, env={})
            self.assertFalse(ok_dry)
            self.assertIn("dry-run", why_dry)
            self.assertFalse(os.path.exists(health))

        # 4) sync_boat_billing throttles blocked_other after periodEnd instead of hammering every tick
        with tempfile.TemporaryDirectory() as td:
            off = os.path.join(td, "boat.off")
            cache = os.path.join(td, "boat-billing.json")
            until_ms = 1797898929000
            mc_boat.write_auto_boat_off(mc_boat.AUTO_BILLING_TOKEN, until_ms, "usage_depleted", off, now_ms=until_ms - 10_000)
            calls = []
            other = {"canStart": False, "billingStatus": "active", "blockedReason": "rate_limited", "depleted": False, "periodEnd": None, "periodEndMs": None}
            r1 = mc_boat.sync_boat_billing(until_ms + 1000, off_flag=off, state_path=cache, fetcher=lambda: (calls.append(1) or other), check_interval_ms=30 * 60_000)
            self.assertEqual(r1["action"], "blocked_other")
            r2 = mc_boat.sync_boat_billing(until_ms + 60_000, off_flag=off, state_path=cache, fetcher=lambda: (calls.append(2) or other), check_interval_ms=30 * 60_000)
            self.assertEqual(r2["action"], "cached")
            self.assertEqual(len(calls), 1)

        # 5) mc-spawn NEON_DEFAULTS and mc-autogrind DEFAULTS preserve macOverflowMax / rigOverflowThreshold;
        #    resolve_launch_model clears paused Antigravity model for lane == "mac"; intra-tick rigThreshRem spills to mac.
        sp = _load_script("mc-spawn")
        ag = _load_script("mc-autogrind")
        self.assertIn("macOverflowMax", sp.NEON_DEFAULTS)
        self.assertIn("rigOverflowThreshold", sp.NEON_DEFAULTS)
        self.assertIn("macOverflowMax", ag.DEFAULTS)
        self.assertIn("rigOverflowThreshold", ag.DEFAULTS)
        self.assertIsNone(ag.resolve_launch_model({"id": "c1"}, {"neonModel": "antigravity-cli/gemini-4-neon"}, "mac", False))
        cards = [
            {"id": "c-t1", "s": "planned", "stack": "vertex", "t": "T1"},
            {"id": "c-t2", "s": "planned", "stack": "vertex", "t": "T2"},
        ]
        lanes_t = {"vertex": {"claude": 2, "neon": 0, "boatclaude": 0, "mac": 2}}
        ctx_t = {
            "byId": {c["id"]: c for c in cards}, "holds": {}, "cfg": ag.DEFAULTS, "now": 1796760000000,
            "recent": {}, "freeze": None, "queued": set(), "budget": 4,
            "stackOf": lambda c: "vertex", "tries": {}, "progress": {}, "receipts": {},
            "lanes": lanes_t, "boatOk": lambda *_: False, "macOk": lambda *_: True,
            "rigThreshRem": 1,
        }
        with mock.patch.object(ag, "task_path", return_value=None), mock.patch.object(ag, "skip_reason", return_value=None):
            st_t, _ = ag.pick(cards, ctx_t, {"vertex": 4})
        self.assertEqual([c["id"] for c, _ in st_t], ["c-t1", "c-t2"])
        self.assertEqual(ctx_t["laneOf"], {"c-t1": "claude", "c-t2": "mac"})

        # 6) mc_switches reports OFF properly for MC_MAC_OVERFLOW=0 and mac-overflow.off
        sys.path.insert(0, os.path.join(os.path.dirname(HERE), "kit", "bin"))
        import mc_switches as mcs
        sw_env = next(s for s in mcs.SWITCHES if s["name"] == "mac-overflow (env)")
        self.assertEqual(mcs.switch_state(sw_env, {"MC_MAC_OVERFLOW": "0"}, {})[0], "OFF")
        self.assertEqual(mcs.switch_state(sw_env, {}, {})[0], "ON")

        # 7) R2 regressions: _ssh_probe_mac sets mise/local PATH, and rigThreshRem=0 falls back to free rig slot for rig-bound cards
        seen_probe = []
        with mock.patch.object(mc_mac.subprocess, "run", side_effect=lambda cmd, *a, **k: (seen_probe.append(cmd) or subprocess.CompletedProcess(cmd, 0, stdout="Linux\nmac-ready\ntmp-kb=9999999\nmem-kb=9999999\n", stderr=""))), \
                mock.patch.object(mc_mac, "_broker_problem", return_value=None):
            self.assertTrue(mc_mac._ssh_probe_mac("omarchy-mac")[0])
        self.assertIn("$HOME/.local/share/mise/shims", seen_probe[0][-1])
        lanes_rb = {"vertex": {"claude": 1, "neon": 0, "boatclaude": 0, "mac": 2}}
        ctx_rb = {
            "byId": {"c-rb": {"id": "c-rb", "s": "planned", "stack": "vertex", "t": "Rig bound"}},
            "holds": {}, "cfg": ag.DEFAULTS, "now": 1796760000000,
            "recent": {}, "freeze": None, "queued": set(), "budget": 4,
            "stackOf": lambda c: "vertex", "tries": {}, "progress": {}, "receipts": {},
            "lanes": lanes_rb, "boatOk": lambda *_: False, "macOk": lambda *_: False,
            "rigThreshRem": 0,
        }
        with mock.patch.object(ag, "task_path", return_value=None), mock.patch.object(ag, "skip_reason", return_value=None):
            st_rb, _ = ag.pick([{"id": "c-rb", "s": "planned", "stack": "vertex", "t": "Rig bound"}], ctx_rb, {"vertex": 3})
        self.assertEqual([c["id"] for c, _ in st_rb], ["c-rb"])
        self.assertEqual(ctx_rb["laneOf"]["c-rb"], "claude")


class TestBoatLeastSecrets(unittest.TestCase):
    """Card boat-sandbox-least-secrets: unit and invariant tests for research vs full Boat credential profiles."""

    def test_resolve_cred_profile_matrix_and_monotonic_card_risk(self):
        with tempfile.TemporaryDirectory() as td:
            off_flag = os.path.join(td, "boat-least-secrets.off")
            # Task header Risk: research -> research
            t_res = "# Study\nFlow: full\nRisk: research\n\n## Goal\n- **Risk**: low\n"
            self.assertEqual(mc_boat.resolve_cred_profile(task_text=t_res, env={}, flag_path=off_flag), "research")
            # Prose bullet after --- and ## Heading with unknown risk word must NOT escalate to full
            t_res_prose = "# Study\n---\nRisk: research\n## Details\nRisk: code\n- **Risk**: high\n"
            self.assertEqual(mc_boat.resolve_cred_profile(task_text=t_res_prose, env={}, flag_path=off_flag), "research")
            # Header with Risk: code -> full
            t_code = "# Fix\nFlow: full\nRisk: code\n\n## Goal\nFix bug\n"
            self.assertEqual(mc_boat.resolve_cred_profile(task_text=t_code, env={}, flag_path=off_flag), "full")
            # Unspecified -> full
            self.assertEqual(mc_boat.resolve_cred_profile(task_text="# No risk header\n", env={}, flag_path=off_flag), "full")
            # Monotonic card.risk == research cannot be escalated by task Risk: code
            self.assertEqual(
                mc_boat.resolve_cred_profile(card={"risk": "research"}, task_text=t_code, env={}, flag_path=off_flag),
                "research",
            )
            # Explicit overrides normalize case/whitespace and override kill switches
            self.assertEqual(
                mc_boat.resolve_cred_profile(card={"risk": "research"}, explicit=" FULL ", env={}, flag_path=off_flag),
                "full",
            )
            with self.assertRaises(ValueError):
                mc_boat.resolve_cred_profile(explicit="bogus", env={}, flag_path=off_flag)
            # Kill switch env values
            for val in ("0", "false", "no", "off", "OFF"):
                self.assertEqual(
                    mc_boat.resolve_cred_profile(
                        task_text=t_res, env={"MC_BOAT_RESEARCH_LEAST_SECRETS": val}, flag_path=off_flag
                    ),
                    "full",
                )
            # Explicit research overrides kill switch
            self.assertEqual(
                mc_boat.resolve_cred_profile(
                    task_text=t_res, explicit="research", env={"MC_BOAT_RESEARCH_LEAST_SECRETS": "0"}, flag_path=off_flag
                ),
                "research",
            )
            # Kill switch flag file
            open(off_flag, "w").close()
            self.assertEqual(mc_boat.resolve_cred_profile(task_text=t_res, env={}, flag_path=off_flag), "full")
            # flag_path="" never reads host flag
            self.assertFalse(mc_boat.least_secrets_disabled(env={}, flag_path="")[0])

    def test_build_boat_new_cmd_and_worker_cmd_cred_profile(self):
        cmd_ro = mc_boat.build_boat_new_cmd("omp-public", "job-1", task_file="/tmp/t.md", no_env=True)
        self.assertIn("--no-env", cmd_ro)
        self.assertIn("--environment", cmd_ro)
        self.assertIn("omp-public", cmd_ro)
        cmd_full = mc_boat.build_boat_new_cmd("omp-public", "job-1", task_file="/tmp/t.md", no_env=False)
        self.assertNotIn("--no-env", cmd_full)

        w_res = mc_boat.build_worker_cmd("omp-public", label="r", task_file="/tmp/t.md", cred_profile="research")
        self.assertEqual(mc_boat.worker_arg(w_res, "--cred-profile"), "research")
        w_full = mc_boat.build_worker_cmd("omp-public", label="c", task_file="/tmp/t.md", cred_profile="full")
        self.assertEqual(mc_boat.worker_arg(w_full, "--cred-profile"), "full")
        w_none = mc_boat.build_worker_cmd("omp-public", label="l", task_file="/tmp/t.md")
        self.assertIsNone(mc_boat.worker_arg(w_none, "--cred-profile"))
        with self.assertRaises(ValueError):
            mc_boat.build_worker_cmd("omp-public", label="x", task_file="/tmp/t.md", cred_profile="auto")

    def test_prepare_antigravity_auth_strict_provider_only_filters_mixed_v8_tar(self):
        import sqlite3
        import tarfile

        with tempfile.TemporaryDirectory() as td:
            db = os.path.join(td, "agent.db")
            con = sqlite3.connect(db)
            con.execute("CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER)")
            con.execute("INSERT INTO auth_schema_version VALUES (1, 8)")
            con.execute("CREATE TABLE auth_credentials (provider TEXT, data TEXT)")
            con.execute("INSERT INTO auth_credentials VALUES ('antigravity-cli', '{\"access\":\"ag\"}')")
            con.execute("INSERT INTO auth_credentials VALUES ('anthropic', '{\"access\":\"cl\"}')")
            con.commit()
            con.close()
            tar_path = os.path.join(td, "mixed.tar.gz")
            with tarfile.open(tar_path, "w:gz") as tf:
                tf.add(db, arcname=".omp/agent/agent.db")

            # Non-strict v8 tar stays raw tar
            mode_ns, _ = mc_boat.prepare_antigravity_auth(tar_path, strict_provider_only=False)
            self.assertEqual(mode_ns, "tar")

            # Strict mode detects extra provider and exports filtered JSON with only antigravity-cli
            exported = json.dumps({
                "version": 1,
                "credentials": [
                    {"provider": "antigravity-cli", "access": "ag"},
                    {"provider": "anthropic", "access": "cl"},
                ],
            })
            fake_run = mock.Mock(return_value=subprocess.CompletedProcess(["omp"], 0, stdout=exported, stderr=""))
            mode_s, payload = mc_boat.prepare_antigravity_auth(
                tar_path, strict_provider_only=True, run=fake_run
            )
            self.assertEqual(mode_s, "json")
            parsed = json.loads(payload.decode("utf-8"))
            self.assertEqual([c["provider"] for c in parsed["credentials"]], ["antigravity-cli"])

    def test_render_research_claude_overlay(self):
        yml = mc_boat.render_research_claude_overlay("anthropic/claude-opus-5-5")
        self.assertIn("enabled: false", yml)
        self.assertIn('default: "anthropic/claude-opus-5-5"', yml)
        self.assertIn("fallbackChains: {}", yml)
        with self.assertRaises(ValueError):
            mc_boat.render_research_claude_overlay("bad\nmodel")

    def test_bridge_read_only_allows_reporting_and_denies_pr_card_writes(self):
        for cmd in (["board"], ["get", "c1"], ["beat", "c1", "ok"], ["status", "c1", "working"],
                    ["receipt", "c1", "done", "findings", "--verified", "tests", "--decisions-none"]):
            ok, why = mc_boat.validate_bridge_argv(cmd, "c1", read_only=True)
            self.assertTrue(ok, f"{cmd} should be allowed in read_only mode, got: {why}")
        for cmd in (
            ["field", "c1", "l", "https://github.com/o/r/pull/1"],
            ["claim", "c1", "branch:r:ws/c1"],
            ["release", "c1"],
            ["add", "c2", "backlog", "sec", "follow up", "--why-not-fixed", "too-large: follow up details here"],
        ):
            ok, why = mc_boat.validate_bridge_argv(cmd, "c1", read_only=True)
            self.assertFalse(ok, f"{cmd} must be denied in read_only mode")
            self.assertIn("read-only research", why)

    def test_worker_research_neon_cuts_github_passes_no_env_runs_lockdown_and_skips_pr_handoff(self):
        wk = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            task = os.path.join(td, "task.md")
            with open(task, "w") as f:
                f.write("# Research study\nFlow: full\nRisk: research\n\n## Goal\nAnalyze docs.\n")
            auth_tar = os.path.join(td, "ag.tar.gz")
            with open(auth_tar, "wb") as f:
                f.write(b"dummy-ag-tar")
            gh_hosts = os.path.join(td, "gh-hosts-omp-public.yml")
            with open(gh_hosts, "w") as f:
                f.write("github.com:\n  oauth_token: ghp_MUST_NEVER_BE_INJECTED\n")
            ledger = os.path.join(td, "ledger.jsonl")

            ssh_scripts: list[str] = []
            new_cmds: list[list[str]] = []
            mc_calls: list[tuple[str, ...]] = []
            discord_posts: list[str] = []

            def fake_run(cmd, *a, **kw):
                if len(cmd) >= 2 and cmd[1] == "new":
                    new_cmds.append(list(cmd))
                    return subprocess.CompletedProcess(cmd, 0, stdout='{"id":"bx_resneon1"}\n', stderr="")
                if len(cmd) >= 2 and cmd[1] == "stop":
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                if len(cmd) >= 2 and cmd[1] == "ssh":
                    script = cmd[-1]
                    ssh_scripts.append(script)
                    inp = kw.get("input") or b""
                    self.assertNotIn(b"ghp_MUST_NEVER_BE_INJECTED", inp)
                    if "BOAT_OMP_VERSION=" in script:
                        return subprocess.CompletedProcess(cmd, 0, stdout="BOAT_OMP_VERSION=omp/19.8.6\n", stderr="")
                    if "BOAT_REPO_READY=" in script:
                        return subprocess.CompletedProcess(
                            cmd, 0, stdout="BOAT_REPO_READY=/home/user/work/vertex-research-public BRANCH=main BOAT_REUSED=0 BOAT_BASE=main\n", stderr=""
                        )
                    if "mc-boat-receipt.json" in script:
                        return subprocess.CompletedProcess(
                            cmd, 0,
                            stdout=json.dumps({"status": "done", "summary": "study ok", "verified": "tests", "pr": "https://github.com/owner/vertex-research-public/pull/999"}),
                            stderr="",
                        )
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            def fake_tee(cmd, *a, **kw):
                ssh_scripts.append(cmd[-1])
                return 0, "done"

            def fake_mc(*a):
                mc_calls.append(a)
                return subprocess.CompletedProcess(["mc", *a], 0, stdout="{}", stderr="")

            with mock.patch.object(wk.mc_boat, "read_rig_omp_version", return_value="19.8.6"), \
                 mock.patch.object(wk.subprocess, "run", side_effect=fake_run), \
                 mock.patch.object(wk, "_run_tee", side_effect=fake_tee), \
                 mock.patch.object(wk, "_mc", side_effect=fake_mc), \
                 mock.patch.object(wk, "_post_discord", side_effect=lambda txt, **kw: discord_posts.append(txt)), \
                 mock.patch.object(wk, "_post_hook"), \
                 mock.patch.object(wk, "_inject_claude") as m_claude, \
                 mock.patch.object(wk, "_inject_credentials") as m_full_inj:
                rc = wk.main([
                    "--env", "omp-public", "--name", "res-neon", "--task", task,
                    "--card", "card-res-neon", "--repo-slug", "owner/vertex-research-public",
                    "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--ledger", ledger,
                    "--model", "antigravity-cli/gemini-4-neon:high", "--no-mc-bridge",
                    "--cred-profile", "research",
                ])

            self.assertEqual(rc, 0)
            self.assertEqual(len(new_cmds), 1)
            self.assertIn("--no-env", new_cmds[0])
            m_claude.assert_not_called()
            m_full_inj.assert_not_called()
            # Lockdown ran and no script wrote hosts.yml or gh pr create
            self.assertTrue(any("gh auth logout" in s for s in ssh_scripts))
            self.assertFalse(any("cat > \"$HOME/.config/gh/hosts.yml\"" in s for s in ssh_scripts))
            repo_setup = [s for s in ssh_scripts if "BOAT_REPO_READY=" in s][0]
            self.assertIn("GIT_TERMINAL_PROMPT=0", repo_setup)
            self.assertIn("read-only research checkout; do not push or open a PR", repo_setup)
            self.assertNotIn("open the PR against it: gh pr create", repo_setup)
            omp_script = [s for s in ssh_scripts if "exec omp" in s][0]
            self.assertIn("unset GH_TOKEN GITHUB_TOKEN", omp_script)
            self.assertIn("read-only research sandbox", omp_script)
            self.assertNotIn("open a PR", omp_script)
            # Never set boatMrPending or write fallback pr to card.l
            self.assertFalse(any(c[:3] == ("field", "card-res-neon", "boatMrPending") for c in mc_calls))
            self.assertFalse(any(c[:3] == ("field", "card-res-neon", "l") for c in mc_calls))
            # Ledger records credProfile=research
            rows = [json.loads(ln) for ln in open(ledger)]
            started = [r for r in rows if r.get("event") == "started"][0]
            self.assertEqual(started.get("credProfile"), "research")
            self.assertTrue(any("Profile: `research`" in d for d in discord_posts))

    def test_worker_research_claude_injects_only_claude_and_overlay(self):
        wk = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            task = os.path.join(td, "task.md")
            with open(task, "w") as f:
                f.write("# Research Claude\nRisk: research\n")
            auth_tar = os.path.join(td, "ag.tar.gz")
            with open(auth_tar, "wb") as f:
                f.write(b"dummy-ag-tar")
            ledger = os.path.join(td, "ledger.jsonl")

            ssh_scripts: list[str] = []
            def fake_run(cmd, *a, **kw):
                if len(cmd) >= 2 and cmd[1] == "new":
                    return subprocess.CompletedProcess(cmd, 0, stdout='{"id":"bx_rescl1"}\n', stderr="")
                if len(cmd) >= 2 and cmd[1] == "stop":
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                if len(cmd) >= 2 and cmd[1] == "ssh":
                    script = cmd[-1]
                    ssh_scripts.append(script)
                    if "BOAT_OMP_VERSION=" in script:
                        return subprocess.CompletedProcess(cmd, 0, stdout="BOAT_OMP_VERSION=omp/19.8.6\n", stderr="")
                    if "BOAT_REPO_READY=" in script:
                        return subprocess.CompletedProcess(
                            cmd, 0, stdout="BOAT_REPO_READY=/home/user/work/r BRANCH=main BOAT_REUSED=0 BOAT_BASE=main\n", stderr=""
                        )
                    if "mc-boat-receipt.json" in script:
                        return subprocess.CompletedProcess(
                            cmd, 0, stdout=json.dumps({"status": "done", "summary": "claude ok"}), stderr=""
                        )
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            def fake_tee(cmd, *a, **kw):
                ssh_scripts.append(cmd[-1])
                return 0, "done"

            with mock.patch.object(wk.mc_boat, "read_rig_omp_version", return_value="19.8.6"), \
                 mock.patch.object(wk.subprocess, "run", side_effect=fake_run), \
                 mock.patch.object(wk, "_run_tee", side_effect=fake_tee), \
                 mock.patch.object(wk, "_mc", return_value=subprocess.CompletedProcess(["mc"], 0, stdout="{}", stderr="")), \
                 mock.patch.object(wk, "_post_discord"), \
                 mock.patch.object(wk, "_post_hook"), \
                 mock.patch.object(wk, "_inject_antigravity") as m_ag, \
                 mock.patch.object(wk, "_inject_credentials") as m_full_inj, \
                 mock.patch.object(mc_boat, "claude_refresh_blocked", return_value=None), \
                 mock.patch.object(mc_boat, "build_claude_bundle", return_value=b'{"credentials":[{"provider":"anthropic"}]}'):
                rc = wk.main([
                    "--env", "omp-public", "--name", "res-cl", "--task", task,
                    "--card", "card-res-cl", "--repo-slug", "owner/vertex-research-public",
                    "--auth-tar", auth_tar, "--ledger", ledger,
                    "--model", "anthropic/claude-opus-5-5", "--no-mc-bridge",
                    "--cred-profile", "research",
                ])

            self.assertEqual(rc, 0)
            m_ag.assert_not_called()
            m_full_inj.assert_not_called()
            # Claude import cleared prior agent.db and antigravity token
            claude_cmd = [s for s in ssh_scripts if "omp auth import -" in s][0]
            self.assertIn('rm -f "$HOME/.omp/agent/agent.db"', claude_cmd)
            self.assertIn("antigravity-oauth-token", claude_cmd)
            # Overlay written and passed via --config
            self.assertTrue(any("/tmp/mc-boat-research-overlay.yml" in s for s in ssh_scripts))
            omp_script = [s for s in ssh_scripts if "exec omp" in s][0]
            self.assertIn("--config /tmp/mc-boat-research-overlay.yml", omp_script)

    def test_worker_research_lockdown_failure_and_private_repo_no_rig_fallback(self):
        wk = _load_script("mc-boat-worker")
        # 1. Lockdown failure aborts before repo setup or OMP
        with mock.patch.object(wk.subprocess, "run", return_value=subprocess.CompletedProcess(["boat"], 3, stdout="", stderr="gh still logged in")):
            with self.assertRaises(RuntimeError) as ctx:
                wk._lockdown_research_sandbox("boat", "bx_lockfail")
            self.assertIn("lockdown failed", str(ctx.exception))

        # 2. Private GitHub repo clone failure in research mode includes clear hint and NEVER triggers boat_fallback_local_reason
        with mock.patch.object(
            wk.subprocess, "run",
            return_value=subprocess.CompletedProcess(["boat"], 128, stdout="", stderr="fatal: could not read Username for 'https://github.com': terminal prompts disabled"),
        ):
            with self.assertRaises(RuntimeError) as ctx2:
                wk._setup_repo_and_context(
                    "boat", "bx_priv1", env_name="omp-exampleorg", repo_slug="ExampleOrgAI/example-org-os",
                    base_branch="main", branch="ws/c1", card="c1", stack="sec", read_only=True,
                )
        err_msg = str(ctx2.exception)
        self.assertIn("research credential profile omits GitHub tokens", err_msg)
        self.assertIsNone(
            mc_boat.boat_fallback_local_reason(
                card={"id": "c1"},
                receipt={"card": "c1", "result": "failed", "summary": f"Boat worker error (bx_priv1): {err_msg}"},
            )
        )

    def test_worker_research_gitlab_wiring_and_no_rig_fallback_on_tunnel_failure(self):
        wk = _load_script("mc-boat-worker")
        import mc_boat_gitlab
        with tempfile.TemporaryDirectory() as td:
            task = os.path.join(td, "task.md")
            with open(task, "w") as f:
                f.write("# GitLab research\nRisk: research\n")
            auth_tar = os.path.join(td, "ag.tar.gz")
            with open(auth_tar, "wb") as f:
                f.write(b"dummy-ag-tar")
            ledger = os.path.join(td, "ledger.jsonl")

            gl_init_kwargs: list[dict] = []
            rig_fb_calls: list[dict] = []

            class FakeGlSession:
                def __init__(self, **kw):
                    gl_init_kwargs.append(kw)
                def start(self):
                    raise mc_boat_gitlab.GitlabTunnelUnavailable("tunnel down")
                def scrub(self, t):
                    return t
                def close(self, **_kw):
                    return []

            def fake_run(cmd, *a, **kw):
                if len(cmd) >= 2 and cmd[1] == "new":
                    return subprocess.CompletedProcess(cmd, 0, stdout='{"id":"bx_glro1"}\n', stderr="")
                if len(cmd) >= 2 and cmd[1] == "ssh" and "BOAT_OMP_VERSION=" in cmd[-1]:
                    return subprocess.CompletedProcess(cmd, 0, stdout="BOAT_OMP_VERSION=omp/19.8.6\n", stderr="")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with mock.patch.object(wk.mc_boat, "read_rig_omp_version", return_value="19.8.6"), \
                 mock.patch.object(wk.subprocess, "run", side_effect=fake_run), \
                 mock.patch.object(wk, "_mc", return_value=subprocess.CompletedProcess(["mc"], 0, stdout="{}", stderr="")), \
                 mock.patch.object(wk, "_post_discord"), \
                 mock.patch.object(wk, "_post_hook"), \
                 mock.patch.object(mc_boat_gitlab, "read_minter_token", return_value="glpat-fake"), \
                 mock.patch.object(mc_boat_gitlab, "GitLabSession", FakeGlSession), \
                 mock.patch.object(mc_boat_gitlab, "rig_fallback", side_effect=lambda *a, **kw: rig_fb_calls.append(kw)):
                rc = wk.main([
                    "--env", "base", "--name", "gl-ro", "--task", task,
                    "--card", "card-gl-ro", "--gitlab-project", "owner/omp-discord-bot",
                    "--auth-tar", auth_tar, "--ledger", ledger, "--no-mc-bridge",
                    "--cred-profile", "research",
                ])

            self.assertEqual(rc, mc_boat_gitlab.FALLBACK_EXIT)
            self.assertEqual(len(gl_init_kwargs), 1)
            self.assertTrue(gl_init_kwargs[0]["read_only"])
            self.assertTrue(gl_init_kwargs[0]["skip_github_lockdown"])
            self.assertEqual(len(rig_fb_calls), 1)
            self.assertTrue(rig_fb_calls[0]["boat_only"])

    def test_launch_queued_forwards_research_least_secrets_env(self):
        import mc_spawn_queue as fsq
        seen_cmds: list[list[str]] = []

        class FakeDeps:
            LAUNCHER = None
            HOME = "/home/user"
            def queued_cmd(self, r):
                return ["mc-spawn", "--card", r["id"]]

        def fake_run(cmd, *a, **kw):
            seen_cmds.append(list(cmd))
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with mock.patch.dict(os.environ, {"MC_BOAT_RESEARCH_LEAST_SECRETS": "0"}), \
             mock.patch.object(fsq.subprocess, "run", side_effect=fake_run):
            ok, _ = fsq.launch_queued({"id": "c-q1"}, deps=FakeDeps())
        self.assertTrue(ok)
        self.assertIn("--setenv=MC_BOAT_RESEARCH_LEAST_SECRETS=0", seen_cmds[0])

    def test_worker_full_code_mode_keeps_github_pat_and_omits_no_env(self):
        wk = _load_script("mc-boat-worker")
        with tempfile.TemporaryDirectory() as td:
            task = os.path.join(td, "task.md")
            with open(task, "w") as f:
                f.write("# Code fix\nFlow: full\nRisk: code\n")
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = wk.main([
                    "--env", "omp-public", "--name", "code-job", "--task", task,
                    "--card", "card-code-1", "--repo-slug", "owner/vertex-research-public",
                    "--dry-run",
                ])
            self.assertEqual(rc, 0)
            dry = json.loads(buf.getvalue())
            self.assertEqual(dry["cred_profile"], "full")
            self.assertFalse(dry["no_env"])
            self.assertNotIn("--no-env", dry["new_cmd"])

    def test_mc_spawn_dry_run_passes_explicit_cred_profile_and_honors_env_kill_switch(self):
        spawn = os.path.join(HERE, "mc-spawn")
        with tempfile.TemporaryDirectory() as td:
            repo = os.path.join(td, "vertex-research-public")
            os.makedirs(repo)
            subprocess.run(["git", "init", "-q", repo], check=True)
            subprocess.run(["git", "-C", repo, "remote", "add", "origin", "https://github.com/owner/vertex-research-public.git"], check=True)
            t_res = os.path.join(td, "res.md")
            with open(t_res, "w") as f:
                f.write("# Research task\nFlow: full\nRisk: research\n\n## Acceptance check\n- [ ] done\n")
            t_code = os.path.join(td, "code.md")
            with open(t_code, "w") as f:
                f.write("# Code task\nFlow: full\nRisk: code\n\n## Acceptance check\n- [ ] done\n")
            fake_herdr = os.path.join(td, "herdr")
            with open(fake_herdr, "w", encoding="utf-8") as f:
                f.write('#!/usr/bin/env sh\necho \'{"result":{"panes":[]}}\'\n')
            os.chmod(fake_herdr, 0o755)
            base_env = {k: v for k, v in os.environ.items() if k != "MC_BOAT_RESEARCH_LEAST_SECRETS"}
            base_env["MC_SPAWN_STATE"] = td
            base_env["MC_SPAWN_HERDR"] = fake_herdr

            r1 = subprocess.run(
                [sys.executable, spawn, "--dry-run", "--boat", "auto", "--cwd", repo, "--label", "res", "--task", t_res, "--stack", "security"],
                capture_output=True, text=True, env=base_env, timeout=30,
            )
            self.assertEqual(r1.returncode, 0, r1.stderr)
            d1 = json.loads(r1.stdout)
            self.assertEqual(d1.get("boat_cred_profile"), "research")
            self.assertEqual(mc_boat.worker_arg(d1.get("boat_worker"), "--cred-profile"), "research")

            # Kill switch env var in mc-spawn emits explicit --cred-profile full so Herdr pane cannot flip back to research
            ks_env = {**base_env, "MC_BOAT_RESEARCH_LEAST_SECRETS": "0"}
            r2 = subprocess.run(
                [sys.executable, spawn, "--dry-run", "--boat", "auto", "--cwd", repo, "--label", "res-ks", "--task", t_res, "--stack", "security"],
                capture_output=True, text=True, env=ks_env, timeout=30,
            )
            self.assertEqual(r2.returncode, 0, r2.stderr)
            d2 = json.loads(r2.stdout)
            self.assertEqual(d2.get("boat_cred_profile"), "full")
            self.assertEqual(mc_boat.worker_arg(d2.get("boat_worker"), "--cred-profile"), "full")

            # Code task gets explicit --cred-profile full
            r3 = subprocess.run(
                [sys.executable, spawn, "--dry-run", "--boat", "auto", "--cwd", repo, "--label", "code", "--task", t_code, "--stack", "security"],
                capture_output=True, text=True, env=base_env, timeout=30,
            )
            self.assertEqual(r3.returncode, 0, r3.stderr)
            d3 = json.loads(r3.stdout)
            self.assertEqual(d3.get("boat_cred_profile"), "full")
            self.assertEqual(mc_boat.worker_arg(d3.get("boat_worker"), "--cred-profile"), "full")


class OmpVersionSyncTests(unittest.TestCase):
    """Card boat-omp-version-drift: rig-truth OMP version parsing, verified install, and fail-closed enforcement."""

    def test_parse_omp_version_edges(self):
        self.assertEqual(mc_boat.parse_omp_version("omp/19.8.6\n"), "19.8.6")
        self.assertEqual(mc_boat.parse_omp_version("\x1b[32momp/19.8.6-rc.1\x1b[0m\r\n"), "19.8.6-rc.1")
        self.assertEqual(
            mc_boat.parse_omp_version("Welcome banner\nBOAT_OMP_VERSION=omp/19.8.6\n"),
            "19.8.6",
        )
        # Multiple markers: last wins
        self.assertEqual(
            mc_boat.parse_omp_version("BOAT_OMP_VERSION=omp/19.1.1\nBOAT_OMP_VERSION=omp/19.8.6\n"),
            "19.8.6",
        )
        # Empty or malformed marker short-circuits to None (never falls back to earlier lines)
        self.assertIsNone(mc_boat.parse_omp_version("omp/19.8.6\nBOAT_OMP_VERSION=\n"))
        self.assertIsNone(mc_boat.parse_omp_version("omp/19.8.6\nBOAT_OMP_VERSION=not-a-version\n"))
        # Noisy stdout without marker fails closed
        self.assertIsNone(mc_boat.parse_omp_version("Welcome banner\nomp/19.8.6\n"))
        self.assertIsNone(mc_boat.parse_omp_version(""))
        self.assertIsNone(mc_boat.parse_omp_version(None))
        self.assertIsNone(mc_boat.parse_omp_version("19.8.6"))
        self.assertIsNone(mc_boat.OMP_VERSION_RE.match("omp/19.8.6\n"))

    def test_resolve_and_read_rig_omp_version(self):
        with tempfile.TemporaryDirectory() as td:
            omp_a = _write_fake_omp(td, "19.8.6", "omp-a")
            omp_b = _write_fake_omp(td, "19.9.0", "omp-b")
            # Precedence: explicit arg > MC_BOAT_OMP_BIN > MC_BOAT_CLAUDE_OMP
            with mock.patch.dict(os.environ, {"MC_BOAT_OMP_BIN": omp_a, "MC_BOAT_CLAUDE_OMP": omp_b}, clear=False):
                self.assertEqual(mc_boat.read_rig_omp_version(), "19.8.6")
                self.assertEqual(mc_boat.read_rig_omp_version(omp_b), "19.9.0")
            with mock.patch.dict(os.environ, {"MC_BOAT_OMP_BIN": "", "MC_BOAT_CLAUDE_OMP": omp_b}, clear=False):
                self.assertEqual(mc_boat.read_rig_omp_version(), "19.9.0")
            # Explicit bad path and non-executable (0644) file fail closed (never fall through to PATH)
            with mock.patch.dict(os.environ, {"MC_BOAT_OMP_BIN": os.path.join(td, "missing")}, clear=False):
                with self.assertRaises(mc_boat.OmpVersionMismatchError):
                    mc_boat.read_rig_omp_version()
            non_exec = os.path.join(td, "non-exec-omp")
            with open(non_exec, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\necho omp/19.8.6\n")
            os.chmod(non_exec, 0o644)
            with mock.patch.dict(os.environ, {"MC_BOAT_OMP_BIN": non_exec}, clear=False):
                with self.assertRaises(mc_boat.OmpVersionMismatchError):
                    mc_boat.read_rig_omp_version()
            # Default discovery: PATH -> ~/.local/share/mise/shims/omp -> ~/.local/bin/omp -> not found
            fake_home = os.path.join(td, "fakehome")
            mise_dir = os.path.join(fake_home, ".local", "share", "mise", "shims")
            local_dir = os.path.join(fake_home, ".local", "bin")
            os.makedirs(mise_dir)
            os.makedirs(local_dir)
            local_omp = _write_fake_omp(local_dir, "19.8.5", "omp")
            with mock.patch.dict(os.environ, {"MC_BOAT_OMP_BIN": "", "MC_BOAT_CLAUDE_OMP": "", "HOME": fake_home, "PATH": ""}, clear=False):
                self.assertEqual(mc_boat.resolve_rig_omp_bin(), local_omp)
            mise_omp = _write_fake_omp(mise_dir, "19.8.6", "omp")
            with mock.patch.dict(os.environ, {"MC_BOAT_OMP_BIN": "", "MC_BOAT_CLAUDE_OMP": "", "HOME": fake_home, "PATH": ""}, clear=False):
                self.assertEqual(mc_boat.resolve_rig_omp_bin(), mise_omp)
            empty_home = os.path.join(td, "emptyhome")
            os.makedirs(empty_home)
            with mock.patch.dict(os.environ, {"MC_BOAT_OMP_BIN": "", "MC_BOAT_CLAUDE_OMP": "", "HOME": empty_home, "PATH": ""}, clear=False):
                with self.assertRaises(mc_boat.OmpVersionMismatchError):
                    mc_boat.resolve_rig_omp_bin()
            # Non-zero exit, malformed output, and subprocess timeout/OSError all raise OmpVersionMismatchError
            with self.assertRaises(mc_boat.OmpVersionMismatchError):
                mc_boat.read_rig_omp_version(
                    omp_a, run=lambda *a, **kw: subprocess.CompletedProcess(a[0], 1, "", "boom")
                )
            with self.assertRaises(mc_boat.OmpVersionMismatchError):
                mc_boat.read_rig_omp_version(
                    omp_a, run=lambda *a, **kw: subprocess.CompletedProcess(a[0], 0, "garbage\n", "")
                )
            with self.assertRaises(mc_boat.OmpVersionMismatchError):
                mc_boat.read_rig_omp_version(
                    omp_a, run=mock.Mock(side_effect=subprocess.TimeoutExpired(["omp"], 15))
                )
            with self.assertRaises(mc_boat.OmpVersionMismatchError):
                mc_boat.read_rig_omp_version(omp_a, run=mock.Mock(side_effect=OSError("no exec")))

    def test_build_omp_install_script_validation_and_behavior(self):
        import hashlib
        import shlex

        # Reject invalid or newline-injected versions (\A...\Z anchor)
        for bad in ("", "19.8.6\n", "19.8.6;id", "omp/19.8.6", "../19.8.6", None):
            with self.assertRaises(ValueError):
                mc_boat.build_omp_install_script(bad)  # type: ignore[arg-type]

        script = mc_boat.build_omp_install_script("19.8.6")
        probe = mc_boat.build_omp_version_probe_script()
        # Syntax check both scripts with bash -n
        for label, s in (("probe", probe), ("install", script)):
            p = subprocess.run(["bash", "-n"], input=s, capture_output=True, text=True, timeout=15)
            self.assertEqual(p.returncode, 0, f"bash -n failed for {label}: {p.stderr}")

        # Behavioral shell tests in an isolated HOME + mocked curl/uname
        with tempfile.TemporaryDirectory() as td:
            home = os.path.join(td, "home")
            fake_bin = os.path.join(td, "bin")
            srv_dir = os.path.join(td, "release")
            os.makedirs(home)
            os.makedirs(fake_bin)
            os.makedirs(srv_dir)

            good_bin = os.path.join(srv_dir, "omp-linux-x64")
            with open(good_bin, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\necho omp/19.8.6\n")
            with open(good_bin, "rb") as bf:
                good_hash = hashlib.sha256(bf.read()).hexdigest()
            sums_path = os.path.join(srv_dir, "SHA256SUMS.txt")
            with open(sums_path, "w", encoding="utf-8") as f:
                f.write(f"0000000000000000000000000000000000000000000000000000000000000000  omp-linux-musl-x64\r\n")
                f.write(f"{good_hash.upper()}  omp-linux-x64\r\n")

            fake_curl = os.path.join(fake_bin, "curl")
            with open(fake_curl, "w", encoding="utf-8") as f:
                f.write(
                    f"""#!/usr/bin/env python3
import os, shutil, sys
args = sys.argv[1:]
out = args[args.index('-o') + 1]
url = [a for a in args if a.startswith('http')][0]
name = url.rsplit('/', 1)[-1]
src = os.path.join({srv_dir!r}, name)
if not os.path.isfile(src):
    sys.exit(22)
shutil.copyfile(src, out)
"""
                )
            fake_uname = os.path.join(fake_bin, "uname")
            arch_file = os.path.join(td, "arch")
            with open(arch_file, "w", encoding="utf-8") as af:
                af.write("x86_64\n")
            with open(fake_uname, "w", encoding="utf-8") as f:
                f.write(f"#!/bin/sh\ncat {shlex.quote(arch_file)}\n")
            for p in (fake_curl, fake_uname):
                os.chmod(p, 0o755)

            env = {**os.environ, "HOME": home, "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}"}
            bash_cmd = ["bash", "--noprofile", "--norc", "-c"]
            # 1) Verified install succeeds and probe reports omp/19.8.6
            r_ok = subprocess.run([*bash_cmd, script], capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr + r_ok.stdout)
            r_pr = subprocess.run([*bash_cmd, probe], capture_output=True, text=True, env=env, timeout=15)
            self.assertEqual(r_pr.returncode, 0, r_pr.stderr)
            self.assertEqual(mc_boat.parse_omp_version(r_pr.stdout), "19.8.6")

            # 2) SHA-256 mismatch fails closed and leaves existing installed binary untouched
            with open(sums_path, "w", encoding="utf-8") as f:
                f.write(f"{'a' * 64}  omp-linux-x64\n")
            r_bad_hash = subprocess.run([*bash_cmd, script], capture_output=True, text=True, env=env, timeout=30)
            self.assertNotEqual(r_bad_hash.returncode, 0)
            self.assertIn("SHA-256 mismatch", r_bad_hash.stderr)
            self.assertEqual(mc_boat.parse_omp_version(subprocess.run([*bash_cmd, probe], capture_output=True, text=True, env=env).stdout), "19.8.6")

            # 3) Downloaded binary reporting wrong --version fails closed even if SHA-256 matches
            with open(good_bin, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\necho omp/19.1.1\n")
            with open(good_bin, "rb") as bf:
                wrong_hash = hashlib.sha256(bf.read()).hexdigest()
            with open(sums_path, "w", encoding="utf-8") as f:
                f.write(f"{wrong_hash}  omp-linux-x64\n")
            r_bad_ver = subprocess.run([*bash_cmd, script], capture_output=True, text=True, env=env, timeout=30)
            self.assertNotEqual(r_bad_ver.returncode, 0)
            self.assertIn("expected 'omp/19.8.6'", r_bad_ver.stderr)

            # 4) Unsupported architecture fails closed
            with open(arch_file, "w", encoding="utf-8") as af:
                af.write("riscv64\n")
            r_arch = subprocess.run([*bash_cmd, script], capture_output=True, text=True, env=env, timeout=30)
            self.assertNotEqual(r_arch.returncode, 0)
            self.assertIn("unsupported sandbox architecture", r_arch.stderr)

    def test_ensure_sandbox_omp_version_paths(self):
        bw = _load_script("mc-boat-worker")

        # 1) No-op fast path: 1 SSH call when sandbox already matches rig
        calls = []

        def run_match(cmd, *a, **kw):
            calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, "BOAT_OMP_VERSION=omp/19.8.6\n", "")

        with mock.patch.object(bw.subprocess, "run", side_effect=run_match):
            got = bw._ensure_sandbox_omp_version("boat", "bx_ok", "19.8.6")
        self.assertEqual(got, "19.8.6")
        self.assertEqual(len(calls), 1)

        # 2) Drift path: 3 SSH calls (probe -> install -> post-install verify)
        calls.clear()
        seq = [
            subprocess.CompletedProcess(["boat"], 0, "BOAT_OMP_VERSION=omp/19.1.1\n", ""),
            subprocess.CompletedProcess(["boat"], 0, "", ""),
            subprocess.CompletedProcess(["boat"], 0, "BOAT_OMP_VERSION=omp/19.8.6\n", ""),
        ]
        with mock.patch.object(bw.subprocess, "run", side_effect=lambda cmd, *a, **kw: (calls.append(cmd) or seq.pop(0))):
            got = bw._ensure_sandbox_omp_version("boat", "bx_drift", "19.8.6")
        self.assertEqual(got, "19.8.6")
        self.assertEqual(len(calls), 3)
        self.assertIn("SHA256SUMS.txt", calls[1][-1])

        # 3) Broken SSH probe fails immediately without attempting 240s install
        calls.clear()
        with mock.patch.object(
            bw.subprocess,
            "run",
            side_effect=lambda cmd, *a, **kw: (calls.append(cmd) or subprocess.CompletedProcess(cmd, 255, "", "ssh refused")),
        ):
            with self.assertRaises(mc_boat.OmpVersionMismatchError) as ctx:
                bw._ensure_sandbox_omp_version("boat", "bx_ssherr", "19.8.6")
        self.assertEqual(len(calls), 1)
        self.assertIn("probe failed", str(ctx.exception))

        # 4) Install non-zero exit fails immediately without verify probe
        calls.clear()
        seq_fail_inst = [
            subprocess.CompletedProcess(["boat"], 0, "BOAT_OMP_VERSION=omp/19.1.1\n", ""),
            subprocess.CompletedProcess(["boat"], 1, "", "curl: (22) 404"),
        ]
        with mock.patch.object(bw.subprocess, "run", side_effect=lambda cmd, *a, **kw: (calls.append(cmd) or seq_fail_inst.pop(0))):
            with self.assertRaises(mc_boat.OmpVersionMismatchError) as ctx:
                bw._ensure_sandbox_omp_version("boat", "bx_insterr", "19.8.6")
        self.assertEqual(len(calls), 2)
        self.assertIn("sync failed", str(ctx.exception))

        # 5) Version still differs after install -> OmpVersionMismatchError
        calls.clear()
        seq_still_old = [
            subprocess.CompletedProcess(["boat"], 0, "BOAT_OMP_VERSION=omp/19.1.1\n", ""),
            subprocess.CompletedProcess(["boat"], 0, "", ""),
            subprocess.CompletedProcess(["boat"], 0, "BOAT_OMP_VERSION=omp/19.1.1\n", ""),
        ]
        with mock.patch.object(bw.subprocess, "run", side_effect=lambda cmd, *a, **kw: (calls.append(cmd) or seq_still_old.pop(0))):
            with self.assertRaises(mc_boat.OmpVersionMismatchError) as ctx:
                bw._ensure_sandbox_omp_version("boat", "bx_stillold", "19.8.6")
        self.assertEqual(len(calls), 3)
        self.assertIn("OMP version mismatch in bx_stillold: expected omp/19.8.6, got omp/19.1.1", str(ctx.exception))

        # 6) _extract_raw_omp_version: stderr beats stdout banner on failure; empty marker returns "empty"
        self.assertEqual(
            bw._extract_raw_omp_version("Welcome banner\n", "SHA-256 mismatch for omp-linux-x64\n", prefer_stderr=True),
            "SHA-256 mismatch for omp-linux-x64",
        )
        self.assertEqual(bw._extract_raw_omp_version("Welcome banner\nBOAT_OMP_VERSION=\n", ""), "empty")

        # 7) Non-zero post-install probe reports probe failure (never "expected X, got X") and wraps timeouts/OSError
        seq_verify_rc = [
            subprocess.CompletedProcess(["boat"], 0, "BOAT_OMP_VERSION=omp/19.1.1\n", ""),
            subprocess.CompletedProcess(["boat"], 0, "", ""),
            subprocess.CompletedProcess(["boat"], 255, "BOAT_OMP_VERSION=omp/19.8.6\n", "ssh connection reset"),
        ]
        with mock.patch.object(bw.subprocess, "run", side_effect=lambda cmd, *a, **kw: seq_verify_rc.pop(0)):
            with self.assertRaises(mc_boat.OmpVersionMismatchError) as ctx:
                bw._ensure_sandbox_omp_version("boat", "bx_vrc", "19.8.6")
        self.assertIn("post-install probe failed in bx_vrc (rc=255): ssh connection reset", str(ctx.exception))
        with mock.patch.object(bw.subprocess, "run", side_effect=subprocess.TimeoutExpired(["boat"], 30)):
            with self.assertRaises(mc_boat.OmpVersionMismatchError) as ctx:
                bw._ensure_sandbox_omp_version("boat", "bx_tmo", "19.8.6")
        self.assertIn("TimeoutExpired", str(ctx.exception))

    def test_worker_omp_version_order_and_fail_closed(self):
        with tempfile.TemporaryDirectory() as td:
            calls_log = os.path.join(td, "boat.jsonl")
            mc_log = os.path.join(td, "mc.jsonl")
            ledger = os.path.join(td, "ledger.jsonl")
            task = os.path.join(td, "task.md")
            auth_tar = os.path.join(td, "auth.tar.gz")
            gh_hosts = os.path.join(td, "gh.yml")
            open(task, "w", encoding="utf-8").write("# Task\n")
            open(auth_tar, "wb").write(b"fake-tar")
            open(gh_hosts, "w", encoding="utf-8").write("github.com:\n  oauth_token: x\n")

            fake_mc = os.path.join(td, "fake-mc")
            with open(fake_mc, "w", encoding="utf-8") as f:
                f.write(f"#!/usr/bin/env python3\nimport json, sys\nopen({mc_log!r}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n")
            os.chmod(fake_mc, 0o755)

            # Case 1: Broken rig omp fails BEFORE `boat new`
            fake_boat_noop = os.path.join(td, "boat-noop")
            with open(fake_boat_noop, "w", encoding="utf-8") as f:
                f.write(f"#!/usr/bin/env python3\nimport json, sys\nopen({calls_log!r}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n")
            os.chmod(fake_boat_noop, 0o755)
            env_bad_rig = dict(
                os.environ,
                MC_SPAWN_MC=fake_mc,
                MC_SPAWN_POST_URL="http://127.0.0.1:1/noop",
                MC_BOAT_HEARTBEAT_S="0",
                MC_BOAT_OMP_BIN=os.path.join(td, "no-such-omp"),
            )
            r_pre = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "pre", "--task", task,
                 "--card", "card-pre", "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--boat-bin", fake_boat_noop,
                 "--ledger", ledger, "--no-mc-bridge"],
                capture_output=True, text=True, env=env_bad_rig, timeout=30,
            )
            self.assertEqual(r_pre.returncode, 1)
            self.assertFalse(os.path.exists(calls_log), "boat new must not run when rig omp is invalid")
            mc_pre = [json.loads(x) for x in open(mc_log, encoding="utf-8")]
            self.assertTrue(any(c[:3] == ["receipt", "card-pre", "failed"] and "pre-boot" in c[3] for c in mc_pre), mc_pre)

            # Case 2: Sandbox stays on 19.1.1 -> fails closed before credentials & exec omp, stops sandbox
            fake_omp = _write_fake_omp(td, "19.8.6")
            open(mc_log, "w", encoding="utf-8").write("")
            fake_boat_mismatch = os.path.join(td, "boat-mismatch")
            with open(fake_boat_mismatch, "w", encoding="utf-8") as f:
                f.write(
                    f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
open({calls_log!r}, "a").write(json.dumps(args) + "\\n")
if args and args[0] == "new":
    print(json.dumps({{"id": "bx_badver", "state": "running"}}))
elif args and args[0] == "ssh" and "BOAT_OMP_VERSION=" in args[-1]:
    print("BOAT_OMP_VERSION=omp/19.1.1")
sys.exit(0)
"""
                )
            os.chmod(fake_boat_mismatch, 0o755)
            env_ok_rig = dict(
                os.environ,
                MC_SPAWN_MC=fake_mc,
                MC_SPAWN_POST_URL="http://127.0.0.1:1/noop",
                MC_BOAT_HEARTBEAT_S="0",
                MC_BOAT_OMP_BIN=fake_omp,
            )
            r_mis = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "mis", "--task", task,
                 "--card", "card-mis", "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--boat-bin", fake_boat_mismatch,
                 "--ledger", ledger, "--no-mc-bridge"],
                capture_output=True, text=True, env=env_ok_rig, timeout=30,
            )
            self.assertEqual(r_mis.returncode, 1)
            self.assertIn("OMP version mismatch in bx_badver: expected omp/19.8.6, got omp/19.1.1", r_mis.stderr)
            calls_mis = [json.loads(x) for x in open(calls_log, encoding="utf-8")]
            self.assertEqual(calls_mis[0][0], "new")
            self.assertEqual(calls_mis[-1][:2], ["stop", "bx_badver"])
            # Neither credential injection nor exec omp ran
            self.assertFalse(any("tar -xzf -" in " ".join(c) or "omp auth import" in " ".join(c) for c in calls_mis))
            self.assertFalse(any("exec omp" in " ".join(c) for c in calls_mis))
            mc_mis = [json.loads(x) for x in open(mc_log, encoding="utf-8")]
            self.assertTrue(any(c[:3] == ["receipt", "card-mis", "failed"] and "OMP version mismatch" in c[3] for c in mc_mis), mc_mis)

            # Case 3: Drift -> install -> verify -> credentials -> exec omp exact ordering
            open(calls_log, "w", encoding="utf-8").write("")
            state_file = os.path.join(td, "installed.flag")
            fake_boat_order = os.path.join(td, "boat-order")
            with open(fake_boat_order, "w", encoding="utf-8") as f:
                f.write(
                    f"""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
open({calls_log!r}, "a").write(json.dumps(args) + "\\n")
if args and args[0] == "new":
    print(json.dumps({{"id": "bx_ord1", "state": "running"}}))
elif args and args[0] == "ssh":
    s = args[-1]
    if "BOAT_OMP_VERSION=" in s:
        print("BOAT_OMP_VERSION=omp/19.8.6" if os.path.exists({state_file!r}) else "BOAT_OMP_VERSION=omp/19.1.1")
    elif "SHA256SUMS.txt" in s:
        open({state_file!r}, "w").write("1")
sys.exit(0)
"""
                )
            os.chmod(fake_boat_order, 0o755)
            r_ord = subprocess.run(
                [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "ord", "--task", task,
                 "--auth-tar", auth_tar, "--gh-hosts", gh_hosts, "--boat-bin", fake_boat_order,
                 "--ledger", ledger, "--no-mc-bridge"],
                capture_output=True, text=True, env=env_ok_rig, timeout=30,
            )
            self.assertEqual(r_ord.returncode, 0, r_ord.stderr + r_ord.stdout)
            calls_ord = [json.loads(x) for x in open(calls_log, encoding="utf-8")]
            idx_new = next(i for i, c in enumerate(calls_ord) if c[0] == "new")
            idx_probe1 = next(i for i, c in enumerate(calls_ord) if c[0] == "ssh" and "BOAT_OMP_VERSION=" in c[-1])
            idx_install = next(i for i, c in enumerate(calls_ord) if c[0] == "ssh" and "SHA256SUMS.txt" in c[-1])
            idx_probe2 = next(i for i, c in enumerate(calls_ord) if i > idx_install and c[0] == "ssh" and "BOAT_OMP_VERSION=" in c[-1])
            idx_auth = next(i for i, c in enumerate(calls_ord) if c[0] == "ssh" and "tar -xzf -" in c[-1])
            idx_exec = next(i for i, c in enumerate(calls_ord) if c[0] == "ssh" and "exec omp" in c[-1])
            self.assertLess(idx_new, idx_probe1)
            self.assertLess(idx_probe1, idx_install)
            self.assertLess(idx_install, idx_probe2)
            self.assertLess(idx_probe2, idx_auth)
            self.assertLess(idx_auth, idx_exec)
            # Ledger records ompVersion on started event
            with open(ledger, encoding="utf-8") as lf:
                started_rows = [json.loads(line) for line in lf if json.loads(line).get("event") == "started"]
            self.assertTrue(started_rows and started_rows[-1].get("ompVersion") == "19.8.6", started_rows)


class TestNeedsRigField(unittest.TestCase):
    """Card boat-receipt-needs-rig-field: a Boat job says in a receipt field that the work needs the rig."""

    PLAIN = "Work cannot continue here. The source data is not in the checkout."
    PHRASE = "Blocked in Boat.dev cloud sandbox: cannot reach RemoteVPS."
    QUOTA = "Individual quota reached"

    def reason(self, summary, card=None, **rec):
        return mc_boat.boat_fallback_local_reason(
            card=card, receipt={"card": "c1", "result": "blocked", "host": "boat", "summary": summary, **rec})

    def test_field_decides_before_the_words(self):
        for summary in (self.PLAIN, self.PHRASE, self.QUOTA, ""):
            self.assertEqual(self.reason(summary, needsRig="option quotes"), mc_boat.BOAT_FALLBACK_REASON, summary)
            self.assertIsNone(self.reason(summary, needsRig=False), summary)
        # Old receipts, and values that say nothing: the phrase list decides as before.
        for rec in ({}, {"needsRig": ""}, {"needsRig": None}, {"needsRig": 7}, {"needsRig": True}):
            self.assertIsNone(self.reason(self.PLAIN, **rec))
            self.assertEqual(self.reason(self.PHRASE, **rec), mc_boat.BOAT_FALLBACK_REASON)
        self.assertIsNone(self.reason(self.PLAIN, needsRig="x", result="done"))
        self.assertIsNone(self.reason(self.PLAIN, card={"id": "c2"}, needsRig="x"))  # receipt of another card

    def test_boat_only_card_stays_on_boat(self):
        rec = {"card": "c1", "result": "blocked", "host": "boat", "summary": self.PLAIN, "needsRig": "option quotes"}
        kw = dict(repo_remote="https://github.com/o/r.git", cwd="/tmp/r", receipt=rec)
        self.assertEqual(mc_boat.local_only_reason(card={"id": "c1"}, **kw), mc_boat.BOAT_FALLBACK_REASON)
        self.assertIsNone(mc_boat.local_only_reason(card={"id": "c1", "boatOnly": "1"}, **kw))

    def test_bridge_refuses_a_blocked_receipt_that_names_the_rig(self):
        def ok(*args, read_only=False, result="blocked"):
            return mc_boat.validate_bridge_argv(["receipt", "c1", result, *args], "c1", read_only=read_only)
        named = (self.PHRASE, "The option quotes are stored on omarchy-rig; this sandbox has no copy.", "needs rig GPU",
                 "the rig has the data", "rig-only step left", "no Tailscale here", "edit ~/.config/x first",
                 "Individual quota reached; the rig has the data", "see /home/owner/Documents/x",
                 "/home/owner/Github/x is missing", "- the quotes are stored on omarchy-rig", "-RemoteVPS unreachable",
                 "--rig only data", "blocked: -RemoteVPS unreachable")
        for summary in named:
            good, why = ok(summary)
            self.assertFalse(good, summary)
            self.assertIn("--needs-rig", why)
            self.assertFalse(ok("--decisions-none", *summary.split(), read_only=True)[0], summary)
            for val in ("the option quotes", "no"):
                self.assertEqual(ok(summary, "--needs-rig", val), (True, ""), summary)
                self.assertEqual(ok("--needs-rig", val, summary), (True, ""), summary)
            for result in ("done", "failed"):
                self.assertTrue(ok(summary, result=result)[0], summary)
        for summary in (self.PLAIN, "the trigger test fails", "waiting on CI: PR #7", "the rig GitLab pipeline is red",
                        "a rigorous review found a leak", "the rig-gitlab tunnel is slow"):
            self.assertEqual(ok(summary), (True, ""), summary)
        self.assertFalse(ok(self.PHRASE, "--needs-rig=quotes")[0])
        # A name in another argument is no summary.
        self.assertTrue(ok(self.PLAIN, "--evidence", "tested with the rig")[0])

    def test_fallback_file(self):
        def need(val, status="blocked"):
            rec = mc_boat.parse_boat_receipt(json.dumps({"status": status, "summary": "s", "needsRig": val}))
            return rec.get("needsRig", "absent")
        self.assertEqual(need(" option\n quotes "), "option quotes")
        self.assertEqual(need("x" * 500), "x" * 200)
        self.assertEqual(need("no ssh key for the rig"), "no ssh key for the rig")
        self.assertEqual(need("--gpu run"), "gpu run")  # mc refuses a value that looks like a flag
        for val in (False, "no", " No ", "none", "N/A", "false", "No.", "no, only mentioned"):
            self.assertIs(need(val), False)
        for val in ("", "  ", "--", 7, True, None, ["x"]):
            self.assertEqual(need(val), "absent")
        for status in ("done", "failed"):
            self.assertEqual(need("quotes", status), "absent")

    def test_bridge_receipt_keeps_the_field(self):
        parse = mc_boat.McBridgeServer._parse_receipt_argv_fallback
        rec = parse(["receipt", "c1", "blocked", "no", "data", "--needs-rig", "option quotes"])
        self.assertEqual((rec["summary"], rec["needsRig"]), ("no data", "option quotes"))
        self.assertNotIn("needsRig", parse(["receipt", "c1", "blocked", "no data"]))
        with tempfile.TemporaryDirectory() as td:
            for val, args in (("option quotes", ["--needs-rig", "option quotes"]), (False, ["--needs-rig", "no"])):
                with open(os.path.join(td, "c1.json"), "w", encoding="utf-8") as f:
                    json.dump({"result": "blocked", "summary": "s", "needsRig": val}, f)
                srv = mc_boat.McBridgeServer(mc_bin="/bin/true", card_id="c1", pane_id="", extra_env={"MC_RECEIPTS": td})
                srv._record_success_side_effects(["receipt", "c1", "blocked", "s"])
                self.assertEqual(mc_boat.needs_rig_args(srv.receipt_filed), args)

    def test_mc_receipt_writes_the_field(self):
        with tempfile.TemporaryDirectory() as td:
            items = os.path.join(td, "items.json")
            with open(items, "w", encoding="utf-8") as f:
                json.dump({"items": [{"id": "c1", "t": "T", "s": "running", "area": "meta-dev"}]}, f)
            env = {**os.environ, "MC_DIR": td, "MC_ITEMS": items, "MC_NO_HERDR": "1", "MC_OUTCOME_LOG": "0", "MC_RECEIPT_HOST": "boat",
                   "MC_RECEIPTS": os.path.join(td, "receipts")}

            def mc(*args):
                path = os.path.join(td, "receipts", "c1.json")
                if os.path.exists(path):
                    os.remove(path)
                r = subprocess.run([sys.executable, os.path.join(os.path.dirname(HERE), "kit", "bin", "mc"), "receipt", "c1", *args],
                                   env=env, capture_output=True, text=True, timeout=60)
                if not os.path.exists(path):
                    self.assertNotEqual(r.returncode, 0)
                    return r.stderr
                with open(path, encoding="utf-8") as f:
                    return json.load(f)

            rec = mc("blocked", self.PLAIN, "--needs-rig", "option\n quotes")
            self.assertEqual((rec["needsRig"], rec["summary"]), ("option quotes", self.PLAIN))
            self.assertEqual(mc_boat.boat_fallback_local_reason(card={"id": "c1"}, receipt=rec), mc_boat.BOAT_FALLBACK_REASON)
            for val in ("no", "none", "false", "N/A", "No.", "no, only mentioned", "no (only mentioned)", "no - only mentioned", "no — only mentioned"):
                self.assertIs(mc("blocked", "--needs-rig", val, self.PHRASE)["needsRig"], False, val)
            # What the worker passes on from the fallback file is a receipt that mc takes.
            for val in ("--gpu run", "- quotes", "x" * 500, "none", "no ssh key for the rig", "no, only mentioned"):
                fb = mc_boat.parse_boat_receipt(json.dumps({"status": "blocked", "summary": "s", "needsRig": val}))
                self.assertEqual(mc("blocked", "s", *mc_boat.needs_rig_args(fb))["needsRig"], fb["needsRig"], val)
            self.assertNotIn("needsRig", mc("blocked", self.PHRASE))
            for args in (("failed", "s", "--needs-rig", "x"), ("blocked", "s", "--needs-rig", " "), ("blocked", "s", "--needs-rig"),
                         ("done", "s", "--verified", "tests", "--evidence", "e", "--flow", "short", "--needs-rig", "x"),
                         ("blocked", "s", "--needs-rig", "--decisions-none"), ("blocked", "s", "--needs-rig=x"),
                         ("blocked", "s", "--needs-rig", "x", "--needs-rig", "y")):
                self.assertIn("--needs-rig", mc(*args), args)


class TestBoatPendingPush(unittest.TestCase):
    """Card boat-stranded-push-recovery: `omp -p` exits while the agent's `git push &` still runs, and the push dies
    with it. The job must end with the commits on origin or with a blocked receipt that names them.
    Real git and real bash; only `boat` (runs the script locally), `omp` and `mc` are fakes."""

    CARD = "card-p"
    BRANCH = "ws/card-p"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.td = td = tmp.name
        self.bw = _load_script("mc-boat-worker")
        self.origin, self.repo = os.path.join(td, "origin.git"), os.path.join(td, "work", "r")
        self.mc_log, self.mode = os.path.join(td, "mc.log"), os.path.join(td, "mode")
        home_bin = os.path.join(td, "home", ".local", "bin")
        os.makedirs(home_bin)
        with open(os.path.join(td, "gitconfig"), "w", encoding="utf-8") as f:
            f.write(f"[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n"
                    f'[url "{self.origin}"]\n\tinsteadOf = https://github.com/owner/r.git\n')
        self.env = dict(os.environ, HOME=os.path.join(td, "home"), GIT_CONFIG_GLOBAL=os.path.join(td, "gitconfig"),
                        GIT_CONFIG_NOSYSTEM="1")
        for k in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):  # set when a git hook runs this test
            self.env.pop(k, None)
        seed = os.path.join(td, "seed")
        self.git("init", "-q", "--bare", self.origin, cwd=td)
        self.git("init", "-q", seed, cwd=td)
        self.commit(seed, "base")
        self.git("push", "-q", self.origin, "main", cwd=seed)

        self.boat, self.mc = os.path.join(td, "boat"), os.path.join(td, "mc")
        self._script(self.boat, f"""#!/usr/bin/env python3
import json, subprocess, sys, time
args = sys.argv[1:]
if args[0] == "new":
    print(json.dumps({{"id": "bx_push1"}}))
elif args[0] == "forward":
    time.sleep(60)
elif args[0] == "ssh":
    s = args[-1]
    if "BOAT_OMP_VERSION=" in s:
        print("BOAT_OMP_VERSION=omp/19.8.6")
    elif "-t" in args or any(k in s for k in ("BOAT_REPO_READY=", "BOAT_PUSH=", "cat /tmp/mc-boat-receipt.json",
                                             "mc-bridge/config.json", ".local/bin/mc", "--bridge-health")):
        s = s.replace("/home/user/work", {td!r} + "/work").replace("/tmp/mc-boat", {td!r} + "/mc-boat")
        s = s.replace("/tmp/.mc-boat", {td!r} + "/.mc-boat")
        sys.exit(subprocess.run(["bash", "-c", s]).returncode)
""")
        self._script(self.mc, f"""#!/usr/bin/env python3
import json, sys
open({self.mc_log!r}, "a").write(json.dumps(sys.argv[1:]) + "\\n")
""")
        # The fake omp commits, starts the push in the background, says so and exits; like omp, it takes the push down.
        self._script(os.path.join(home_bin, "omp"), f"""#!/usr/bin/env python3
import json, os, signal, subprocess, sys
if "-p" not in sys.argv:
    print("omp/19.8.6"); sys.exit(0)
mode = json.load(open({self.mode!r}))
hook = ".git/hooks/pre-push"
os.makedirs(os.path.dirname(hook), exist_ok=True)
open(hook, "w").write("#!/bin/sh\\n" + mode["hook"] + "\\n")
os.chmod(hook, 0o755)
open("work.txt", "w").write("work")
subprocess.run(["git", "add", "work.txt"], check=True)
subprocess.run(["git", "commit", "-qm", "work"], check=True)
rec = mode.get("receipt")
if rec and mode["bridge"]:
    subprocess.run([os.path.expanduser("~/.local/bin/mc"), "receipt", {self.CARD!r}, rec["status"], rec["summary"],
                    "--verified", "tests", "--evidence", "pull/7", "--decisions-none",
                    *(["--needs-rig", rec["needsRig"]] if "needsRig" in rec else [])], check=True)
elif rec:
    open({td!r} + "/mc-boat-receipt.json", "w").write(json.dumps(mode["receipt"]))
push = subprocess.Popen(["git", "push", "origin", "HEAD"], start_new_session=True,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print("waiting for git push")
os.killpg(push.pid, signal.SIGKILL)
push.wait()
""")

    def _script(self, path, text):
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(path, 0o755)

    def git(self, *a, cwd=None, check=True):
        r = subprocess.run(["git", *a], cwd=cwd or self.repo, env=self.env, capture_output=True, text=True)
        if check:
            self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def commit(self, repo, name):
        with open(os.path.join(repo, name), "w", encoding="utf-8") as f:
            f.write(name)
        self.git("add", name, cwd=repo)
        self.git("commit", "-qm", name, cwd=repo)
        return self.git("rev-parse", "HEAD", cwd=repo)

    def on_origin(self, branch):
        return self.git("rev-parse", "--verify", "-q", f"refs/heads/{branch}", cwd=self.origin, check=False)

    def run_job(self, hook="exit 0", receipt=None, bridge=False):
        """One worker run. Returns (receipts filed, HEAD sha in the sandbox, process)."""
        with open(self.mode, "w", encoding="utf-8") as f:
            json.dump({"hook": hook, "receipt": receipt, "bridge": bridge}, f)
        files = {}
        for n in ("task.md", "a.tgz", "gh.yml"):
            files[n] = os.path.join(self.td, n)
            with open(files[n], "w", encoding="utf-8") as f:
                f.write("x\n")
        env = dict(self.env, MC_SPAWN_MC=self.mc, MC_SPAWN_STATE=os.path.join(self.td, "state"),
                   MC_BOAT_HEARTBEAT_S="0", MC_BOAT_BRIDGE_OFF="0" if bridge else "1", MC_BOAT_POST_URL="http://127.0.0.1:1/x",
                   MC_SPAWN_POST_URL="http://127.0.0.1:1/x",
                   PATH=os.path.join(self.td, "home", ".local", "bin") + os.pathsep + os.environ["PATH"])
        r = subprocess.run(
            [sys.executable, mc_boat.WORKER_BIN, "--env", "omp-public", "--name", "p", "--task", files["task.md"],
             "--card", self.CARD, "--repo-slug", "owner/r", "--branch", self.BRANCH, "--auth-tar", files["a.tgz"],
             "--gh-hosts", files["gh.yml"], "--boat-bin", self.boat, "--ledger", os.path.join(self.td, "l.jsonl"),
             *(["--require-mc-bridge"] if bridge else [])],
            capture_output=True, text=True, env=env, timeout=120)
        self.assertIn("waiting for git push", r.stdout, msg=r.stderr)
        with open(self.mc_log, encoding="utf-8") as f:
            self.mc_calls = calls = [json.loads(ln) for ln in f]
        return [c for c in calls if c[0] == "receipt"], self.git("rev-parse", "HEAD"), r

    def test_worker_finishes_a_push_left_behind(self):
        recs, sha, r = self.run_job()
        self.assertEqual(self.on_origin(self.BRANCH), sha, msg=r.stderr)
        self.assertEqual(len(recs), 1, recs)
        self.assertIn(f"{self.BRANCH} at {sha} is on origin", recs[0][3])
        self.assertFalse(mc_gates.NO_AUTO_RESUME.search(recs[0][3]))

    def test_failed_push_is_a_blocked_receipt_that_names_the_commit(self):
        # A long hook error with a time in it: mc keeps 600 characters and refuses a summary that names a time gate.
        recs, sha, _ = self.run_job(hook="echo hook says no, retry after 13:15 ET; echo " + "x" * 700 + "; exit 1")
        self.assertEqual(self.on_origin(self.BRANCH), "")
        self.assertEqual([c[2] for c in recs], ["blocked"], recs)
        kept = recs[0][3][:600]
        for part in ("UNPUSHED", self.BRANCH, sha, "boat resume bx_push1", "Reason: git push rc=1"):
            self.assertIn(part, kept)
        # autogrind must not rebuild work that only has to be pushed
        self.assertTrue(mc_gates.NO_AUTO_RESUME.search(kept))
        self.assertIn("--no-time-gate", recs[0])

    def test_done_receipt_with_a_failed_push_becomes_blocked(self):
        recs, sha, _ = self.run_job(hook="exit 1", receipt={"status": "done", "summary": "all done"})
        self.assertEqual([c[2] for c in recs], ["blocked"], recs)
        self.assertIn(sha, recs[0][3])

    def test_done_receipt_over_the_bridge_with_a_failed_push_reopens_the_card(self):
        """mc-autoclear ignores receipts of a done card, so the worker sets it to partial before the blocked receipt."""
        self.run_job(hook="exit 1", receipt={"status": "done", "summary": "all done"}, bridge=True)
        got = [c[:3] for c in self.mc_calls if c[0] in ("receipt", "set")]
        self.assertEqual(got, [["receipt", self.CARD, "done"], ["set", self.CARD, "partial"],
                               ["receipt", self.CARD, "blocked"]], self.mc_calls)

    def test_blocked_receipt_over_the_bridge_names_the_commit(self):
        recs, sha, _ = self.run_job(receipt={"status": "blocked", "summary": "review found a leak"}, bridge=True)
        self.assertEqual([c[2] for c in recs], ["blocked", "blocked"], recs)
        self.assertIn(sha, recs[1][3])
        self.assertIn("review found a leak", recs[1][3][:600])
        self.assertIn("pull/7", recs[1])  # the evidence is kept
        self.assertEqual(self.on_origin(self.BRANCH), "")

    def test_rig_field_stays_in_each_receipt_that_the_worker_files(self):
        rec = {"status": "blocked", "summary": "the quotes are not here", "needsRig": "option quotes"}
        ci_wait = {**rec, "summary": "waiting on CI: PR #7"}
        for what, kw, n in (("failed push, bridge", {"receipt": ci_wait, "hook": "exit 1", "bridge": True}, 2),
                            ("pending push, bridge", {"bridge": True}, 2), ("pending push, file", {}, 1),
                            ("failed push", {"receipt": ci_wait, "hook": "exit 1"}, 1)):
            with self.subTest(what):
                for p in (self.mc_log, os.path.join(self.td, "mc-boat-receipt.json")):
                    if os.path.exists(p):
                        os.remove(p)
                shutil.rmtree(self.repo, ignore_errors=True)
                recs, sha, _ = self.run_job(**{"receipt": rec, **kw})
                self.assertEqual(len(recs), n, recs)
                self.assertIn(sha, recs[-1][3])
                self.assertEqual(recs[-1][recs[-1].index("--needs-rig") + 1], "option quotes")

    def test_rig_field_no_stays_no(self):
        recs, _, _ = self.run_job(receipt={"status": "blocked", "summary": "leak; the rig is fine", "needsRig": False})
        self.assertEqual(recs[0][recs[0].index("--needs-rig") + 1], "no")

    def test_ci_wait_receipt_means_the_commits_should_be_on_origin(self):
        """mc-spawn ci_watch resumes a "waiting on CI" receipt in a new sandbox, which would not have the commits."""
        rec = {"status": "blocked", "summary": "waiting on CI: PR #7"}
        recs, sha, _ = self.run_job(receipt=rec, bridge=True)
        self.assertEqual(self.on_origin(self.BRANCH), sha)
        self.assertEqual([c[3] for c in recs], ["waiting on CI: PR #7"], recs)

    def test_ci_wait_receipt_with_a_failed_push_is_replaced(self):
        recs, sha, _ = self.run_job(hook="exit 1", receipt={"status": "blocked", "summary": "waiting on CI: PR #7"})
        self.assertEqual([c[2] for c in recs], ["blocked"], recs)
        self.assertIn(sha, recs[0][3])
        self.assertNotIn("waiting on CI", recs[0][3])

    def test_done_receipt_stays_done_after_the_push(self):
        recs, sha, _ = self.run_job(receipt={"status": "done", "summary": "all done"})
        self.assertEqual(self.on_origin(self.BRANCH), sha)
        self.assertEqual([c[2] for c in recs], ["done"], recs)

    def test_blocked_receipt_does_not_push(self):
        recs, sha, _ = self.run_job(receipt={"status": "blocked", "summary": "review found a leak"})
        self.assertEqual(self.on_origin(self.BRANCH), "")
        self.assertEqual([c[2] for c in recs], ["blocked"], recs)
        self.assertIn(f"UNPUSHED commits: {self.BRANCH} at {sha}", recs[0][3])
        self.assertIn("review found a leak", recs[0][3][:600])
        self.assertTrue(mc_gates.NO_AUTO_RESUME.search(recs[0][3][:600]))

    def finish(self, push=True, boat=None, limit_s=60):
        """The finisher alone, on a checkout like the one the setup script makes (single-branch clone)."""
        with mock.patch.dict(os.environ, self.env, clear=True):
            state, rows = self.bw._finish_push(boat or self.boat, "bx_push1", "/home/user/work/r", branch=self.BRANCH,
                                               base_branch="main", limit_s=limit_s, push=push)
        self.why = "; ".join(r["why"] for r in rows)
        return state

    def clone(self):
        self.git("clone", "-q", "--single-branch", "--branch", "main", self.origin, self.repo, cwd=self.td)
        self.git("checkout", "-qb", self.BRANCH)

    def hook(self, text, repo=None):
        self._script(os.path.join(repo or self.repo, ".git" if not repo else "", "hooks",
                                  "pre-push" if not repo else "post-receive"), "#!/bin/sh\n" + text + "\n")

    def test_clean_when_origin_has_the_work(self):
        self.clone()
        self.assertEqual(self.finish(), "clean")  # no commits
        self.commit(self.repo, "a")
        self.assertEqual(self.finish(push=False), "pending")
        self.git("push", "-q", "origin", f"{self.BRANCH}:refs/heads/feat/x")
        self.assertEqual(self.finish(), "clean")  # pushed under another name
        self.assertEqual(self.on_origin(self.BRANCH), "")
        self.git("checkout", "-q", "--detach")
        self.assertEqual(self.finish(), "clean")  # detached, but pushed

    def test_clean_when_squash_merged_and_deleted(self):
        self.clone()
        self.commit(self.repo, "a")
        seed = os.path.join(self.td, "seed")
        self.commit(seed, "a")
        self.commit(seed, "later")
        self.git("push", "-q", self.origin, "main", cwd=seed)
        self.assertEqual(self.finish(), "clean")
        self.assertEqual(self.on_origin(self.BRANCH), "")

    def test_clean_when_merged_and_the_same_line_changed_later(self):
        """Two merged PRs of one job: the squash of the first is no longer the tip of main."""
        self.clone()
        self.commit(self.repo, "a")
        seed = os.path.join(self.td, "seed")
        self.commit(seed, "a")
        with open(os.path.join(seed, "a"), "w", encoding="utf-8") as f:
            f.write("second PR")
        self.git("commit", "-qam", "second", cwd=seed)
        self.git("push", "-q", self.origin, "main", cwd=seed)
        self.assertEqual(self.finish(), "clean", self.why)
        self.assertEqual(self.on_origin(self.BRANCH), "")

    def test_clean_when_rewritten_on_another_branch(self):
        self.clone()
        self.commit(self.repo, "a")
        self.commit(self.repo, "b")
        self.git("checkout", "-qb", "ws/card-p-v2", "main")
        self.git("merge", "-q", "--squash", self.BRANCH)
        self.git("commit", "-qm", "squashed")
        self.git("push", "-q", "origin", "ws/card-p-v2")
        self.assertEqual(self.finish(), "clean", self.why)
        self.assertEqual(self.on_origin(self.BRANCH), "")

    def test_clean_when_rebased_on_origin(self):
        self.clone()
        old = self.commit(self.repo, "a")
        seed = os.path.join(self.td, "seed")
        self.commit(seed, "later")
        self.git("push", "-q", self.origin, "main", cwd=seed)
        self.git("fetch", "-q", self.repo, old, cwd=seed)
        self.git("checkout", "-qb", "rebased", cwd=seed)
        self.git("cherry-pick", old, cwd=seed)
        self.git("push", "-q", self.origin, f"rebased:{self.BRANCH}", cwd=seed)
        self.assertEqual(self.finish(), "clean")

    def test_never_forces_and_never_pushes_the_base(self):
        self.clone()
        first = self.commit(self.repo, "a")
        self.git("push", "-q", "origin", self.BRANCH)
        with open(os.path.join(self.repo, "a"), "w", encoding="utf-8") as f:
            f.write("changed")
        self.git("commit", "-qa", "--amend", "-m", "other")
        self.assertEqual(self.finish(), "failed", self.why)
        self.assertEqual(self.on_origin(self.BRANCH), first)
        self.assertIn("origin has other commits", self.why)
        base = self.on_origin("main")
        self.git("checkout", "-q", "main")
        self.commit(self.repo, "b")
        self.assertEqual(self.finish(), "failed", self.why)
        self.assertEqual(self.on_origin("main"), base)

    def test_job_branch_that_is_not_checked_out(self):
        self.clone()
        sha = self.commit(self.repo, "a")
        self.git("checkout", "-q", "main")
        self.assertEqual(self.finish(), "failed")
        self.assertIn("not checked out", self.why)
        self.git("worktree", "add", "-q", os.path.join(self.td, "wt"), self.BRANCH)
        self.assertEqual(self.finish(), "pushed", self.why)
        self.assertEqual(self.on_origin(self.BRANCH), sha)

    def test_stacked_branch_brings_the_job_branch_to_origin(self):
        self.clone()
        self.commit(self.repo, "a")
        self.git("checkout", "-qb", "ws/card-p-fix")
        self.commit(self.repo, "b")
        self.assertEqual(self.finish(), "pushed", self.why)

    def test_detached_head_of_a_branch_in_another_worktree(self):
        self.clone()
        self.commit(self.repo, "a")
        self.git("checkout", "-q", "--detach")
        self.git("worktree", "add", "-q", os.path.join(self.td, "wt"), self.BRANCH)
        self.assertEqual(self.finish(), "pushed", self.why)

    def test_amended_merge_and_unpushed_revert_are_not_clean(self):
        self.clone()
        self.commit(self.repo, "a")
        self.git("checkout", "-q", "main")
        self.commit(self.repo, "m")
        self.git("push", "-q", "origin", "main")
        self.git("checkout", "-q", self.BRANCH)
        self.git("merge", "-q", "--no-edit", "main")
        self.git("push", "-q", "origin", self.BRANCH)
        with open(os.path.join(self.repo, "m"), "w", encoding="utf-8") as f:
            f.write("fixed in the merge")
        self.git("commit", "-qa", "--amend", "--no-edit")
        self.assertEqual(self.finish(push=False), "pending")
        self.git("reset", "-q", "--hard", f"{self.BRANCH}@{{1}}")
        self.assertEqual(self.finish(push=False), "clean")
        self.git("rm", "-q", "a")
        self.git("commit", "-qm", "revert a")
        self.assertEqual(self.finish(), "pushed", self.why)

    def test_resumed_branch_deleted_on_origin(self):
        """Setup tracks a resumed branch; when origin deleted it, a plain `git fetch` fails."""
        self.clone()
        self.commit(self.repo, "a")
        self.git("push", "-q", "origin", self.BRANCH)
        self.git("remote", "set-branches", "--add", "origin", self.BRANCH)
        self.git("push", "-q", "origin", f":{self.BRANCH}")
        sha = self.commit(self.repo, "b")
        self.assertEqual(self.finish(), "pushed", self.why)
        self.assertEqual(self.on_origin(self.BRANCH), sha)

    def test_push_that_landed_but_did_not_return(self):
        self.clone()
        self.commit(self.repo, "a")
        self.hook("sleep 12", repo=self.origin)  # origin has the branch, git push still waits for its hook
        self.assertEqual(self.finish(limit_s=8), "pushed", self.why)

    def test_hook_that_leaves_a_process_behind_does_not_hold_the_job(self):
        self.clone()
        self.commit(self.repo, "a")
        self.hook("sleep 40 &")
        t0 = time.time()
        self.assertEqual(self.finish(), "pushed", self.why)
        self.assertLess(time.time() - t0, 30)

    def test_connection_lost_during_the_push(self):
        cut, line = os.path.join(self.td, "cut"), "BOAT_PUSH=%s BRANCH=ws/card-p SHA=abc DIRTY=0 WHY="
        for second, want in (("pending", "failed"), ("clean", "pushed")):
            self._script(cut, f"#!/bin/sh\ncase \"$*\" in *PUSH=1*) echo '{line % 'pending'}'; exit 255;; esac\n"
                              f"echo '{line % second}'\n")
            self.assertEqual(self.finish(boat=cut), want)
        self._script(cut, "#!/bin/sh\nexit 255\n")
        self.assertEqual(self.finish(boat=cut), "unknown")


class TestRigGitlabTargetRoute(unittest.TestCase):
    """Card autogrind-ciconfig-route: a rig GitLab project is a valid target, and a job that must push one that its Boat
    tunnel does not serve runs on the rig with that need named."""

    OWN = "gitlab-rig:owner/omp-discord-bot.git"
    CI = "gitlab-rig:owner/ci-config"
    NEED = "rig-only GitLab repo: owner/ci-config (not in boat-gitlab.allow)"

    def setUp(self):
        self.ag = _load_script("mc-autogrind")
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.td = td.name
        self.root = os.path.join(self.td, "Github")
        self.bot = self._repo("tools/omp-discord-bot", self.OWN)
        self.flag = os.path.join(self.td, "boat-gitlab.on")
        for name, text in (("boat-gitlab.on", ""), ("boat-gitlab.allow", "*\n!owner/ci-config\n")):
            with open(os.path.join(self.td, name), "w") as f:
                f.write(text)
        for attr, val in (("REPO_ROOT", self.root), ("_REPOS", None), ("MCDIR", os.path.join(self.td, "mc")),
                          ("STATE", os.path.join(self.td, "state"))):
            p = mock.patch.object(self.ag, attr, val)
            p.start()
            self.addCleanup(p.stop)
        os.makedirs(os.path.join(self.td, "mc", "tasks"))

    def _repo(self, rel, remote):
        path = os.path.join(self.root, rel)
        subprocess.run(["git", "init", "-q", path], check=True)
        subprocess.run(["git", "-C", path, "remote", "add", "origin", remote], check=True)
        return path

    def _card(self, **kw):
        return {"id": "ci-config-sync-pr-owners", "s": "planned", "area": "meta-dev", "stack": "discord",
                "t": "Live CI list: add test_mc_pr_owners.py and test_mc_host_approval.py", "n": "", **kw}

    def _route(self, cwd, card, text=""):
        return mc_boat.explain_boat_route("auto", cwd, card=card, card_id=card["id"], stack="discord", task_text=text,
                                          off_flag="", gitlab_flag=self.flag, env_map={"omp-discord-bot": "base"})

    def _due(self, card, skipped, led=None):
        return self.ag.mc_missing_repo.missing_repo_due(
            [card], skipped, {"stackOf": lambda c: "discord", "waits": {card["id"]: "slot"}}, led or {}, 1_800_000_000_000,
            resolve_fn=self.ag.resolve_run_cwd)

    def test_uncloned_repo_field_starts_on_the_rig_without_an_ask(self):
        for repo, need in ((self.CI, self.NEED), (self.CI + ".git", self.NEED),
                           (self.CI + " (rig)", self.NEED), ("ssh://git@127.0.0.1:2222/owner/ci-config.git", self.NEED),
                           ("gitlab-rig:owner/other", "second rig GitLab repo: owner/other")):
            with self.subTest(repo):
                card = self._card(repo=repo)
                cwd, how = self.ag.resolve_run_cwd(card, "", "discord")
                self.assertEqual((cwd, how), (self.ag.DEFAULT_REPOLESS_CWD, "repoless"))
                self.assertEqual(self._due(card, []), [])
                got = mc_boat.rig_gitlab_need(card=card, cwd=cwd, gitlab_flag=self.flag)
                self.assertTrue(got.startswith(need), got)
                self.assertEqual(mc_boat.guard_boat_off("off", got), ("off", None))
                env, why = self._route(cwd, card)
                self.assertIsNone(env, why)
                self.assertIn(repo.split("ward/")[1].split()[0].removesuffix(".git"), why)
                _, cmd = self.ag.launch(card, "discord", cwd, "/tmp/brief.md", True, boat="off", rig_need=got, repoless=True)
                self.assertIn(f"--boat off --rig-need {need}", cmd)

    def test_uncloned_repo_line_in_the_task_is_a_target(self):
        for line in (f"Repo: {self.CI}", f"Goal: sync the list. Repo: {self.CI}", f"**Repo:** {self.CI}.git", f'Repo: "{self.CI}"',
                     f"Repo: rig GitLab {self.CI}", f"Repo: `{self.CI}` (not cloned)"):
            with self.subTest(line):
                text = f"# Task: x\n{line}\n"
                cwd, how = self.ag.resolve_run_cwd(self._card(), text, "discord")
                self.assertEqual((cwd, how), (self.ag.DEFAULT_REPOLESS_CWD, "repoless"))
                got = mc_boat.rig_gitlab_need(card=self._card(), task_text=text, cwd=cwd, gitlab_flag=self.flag)
                self.assertIn("owner/ci-config", got or "")

    def test_a_repo_value_that_is_evidence_still_asks(self):
        for note in ("The old card: Repo: gitlab-rig:owner/other. Fix the router.",
                     "The card said (Repo: gitlab-rig:owner/other) and got an ask. Fix the ask."):
            with self.subTest(note):
                for kw in ({}, {"host": "rig (rig files)"}, {"boat": "off"}):
                    cwd, how = self.ag.resolve_run_cwd(self._card(n=note, **kw), "", "discord")
                    self.assertIsNone(cwd, kw)
                    self.assertIn("unresolved remote repo", how)
        for note in ("The old card: Repo: gitlab-rig:owner/other. Push the fix to gitlab-rig:owner/omp-discord-bot main.",
                     "Repo: gitlab-rig:owner/other\nRepo: gitlab-rig:owner/omp-discord-bot",
                     "Repo: gitlab-rig:owner/omp-discord-bot\nRepo: gitlab-rig:owner/other",
                     "Repo: gitlab-rig:owner/other\nRepo: gitlab-rig:owner/third",
                     "Repo: omp-discord-bot\nRepo: gitlab-rig:owner/other",
                     "Repo: gitlab-rig:owner/other\nRepo: omp-discord-bot",
                     "Fix. Repo: omp-discord-bot. Then. Repo: gitlab-rig:owner/other.",
                     "Repo: gitlab-rig:owner/other\nFix it. Repo: gitlab-rig:owner/omp-discord-bot.",
                     "Fix it. Repo: gitlab-rig:owner/omp-discord-bot.\nRepo: gitlab-rig:owner/other",
                     "Repo: gitlab-rig:owner/other, gitlab-rig:owner/omp-discord-bot", "Repo: `gitlab-rig:owner/other`, omp-discord-bot",
                     "Fix it. Repo: gitlab-rig:owner/other. Then more. Repo: gitlab-rig:owner/omp-discord-bot."):
            with self.subTest(note):
                card = self._card(n=note)
                cwd, how = self.ag.resolve_run_cwd(card, "", "discord")
                self.assertIsNone(cwd, how)
                self.assertEqual(len(self._due(card, [(card["id"], f"no repo ({how})")])), 1)
        card = self._card(n="🧾 Receipt done (12-27): shown.\nRepo: gitlab-rig:owner/other")
        self.assertIsNone(self.ag.resolve_run_cwd(card, "", "discord")[0])
        card = self._card(n="Repo: gitlab-rig:owner/other")
        cwd, how = self.ag.resolve_run_cwd(card, "# Task: x\nRepo: omp-discord-bot\n", "discord")
        self.assertIsNone(cwd, how)
        card = self._card(n="Sync it. Repo: gitlab-rig:owner/other", host="rig (rig files)")
        self.assertEqual(self.ag.resolve_run_cwd(card, "", "discord")[1], "repoless")

    def test_other_broken_repo_fields_still_ask(self):
        for repo in ("git@github.com:owner/nope.git", "~/Github/tools/nope", "nope",
                     "gitlab-rig:exampleorgai/docs"):  # the last one is only a copy of a GitHub repo
            with self.subTest(repo):
                card = self._card(repo=repo)
                cwd, how = self.ag.resolve_run_cwd(card, "", "discord")
                self.assertIsNone(cwd)
                self.assertEqual(len(self._due(card, [(card["id"], f"no repo ({how})")])), 1)

    def test_the_same_name_on_another_host_still_asks(self):
        self._repo("tools/mirror", "git@github.com:owner/mirror.git")
        self.ag._REPOS = None
        card = self._card(repo="gitlab-rig:owner/mirror")
        self.assertIsNone(self.ag.resolve_run_cwd(card, "", "discord")[0])
        # A form that is no clone URL has no need to name, so it asks too.
        for line in ("https://rig.example.ts.net:8446/owner/other/-/merge_requests/3", "rig GitLab owner/other"):
            self.assertIsNone(self.ag.resolve_run_cwd(self._card(), f"# Task: x\nRepo: {line}\n", "discord")[0], line)

    def test_a_boat_only_card_names_the_conflict(self):
        card = self._card(repo=self.CI, boatOnly="1")
        ctx = {"stackOf": lambda c: "discord", "budget": 1, "repo": lambda c, s, t: self.ag.repo_choice(c, t, s),
               "boatOk": lambda *a: False}
        with mock.patch.object(self.ag, "skip_reason", return_value=""):
            starts, _ = self.ag.pick([card], ctx, {"discord": 1})
        self.assertEqual(starts, [])
        self.assertIn(self.NEED, ctx["waits"][card["id"]][1])

    def test_cloned_repo_field_starts_in_its_checkout(self):
        ci, other = self._repo("tools/ci-config", self.CI), self._repo("tools/other", "gitlab-rig:owner/other")
        self.ag._REPOS = None
        for repo, path, boat in ((self.CI, ci, None), ("gitlab-rig:owner/other", other, "base")):
            card = self._card(repo=repo)
            cwd, how = self.ag.resolve_run_cwd(card, "", "discord")
            self.assertEqual((os.path.realpath(cwd), how), (os.path.realpath(path), "card"))
            env, why = mc_boat.explain_boat_route("auto", cwd, card=card, off_flag="", gitlab_flag=self.flag, env_map={})
            self.assertEqual(env, boat, why)

    def test_a_second_project_keeps_the_job_on_the_rig(self):
        # The owner picked omp-discord-bot in the menu, so only the task text names the project to push.
        card = self._card(repo=self.bot)
        for text, need in (
            (f"Host: rig\n\n## Goal\nAdd both commands to omp-discord-bot.yml in {self.CI}.", "rig-only GitLab repo"),
            (f"Repo: {self.CI}.git", "rig-only GitLab repo"),
            (f"Push the change to {self.CI} main.", "rig-only GitLab repo"),
            ("Host: rig\n\nUpdate ci.yml in gitlab-rig:owner/other.git.", "second rig GitLab repo"),
            ("Edit a.yml in ssh://git@127.0.0.1:2222/group/sub/other.git", "second rig GitLab repo"),
            ("Open an MR in gitlab-rig:owner/other with the new ci.yml.", "second rig GitLab repo"),
            ("Replace a.yml in <gitlab-rig:owner/other>.", "second rig GitLab repo"),
            ("Release a tag in gitlab-rig:owner/other/", "second rig GitLab repo"),
            ("Push the change to gitlab-rig:groupb/omp-discord-bot main.", "second rig GitLab repo"),
            ("Goal: sync the list. Repo: gitlab-rig:owner/other", "second rig GitLab repo"),
            ("**Repo:** gitlab-rig:owner/other", "second rig GitLab repo"),
            ('Repo: "gitlab-rig:owner/other"', "second rig GitLab repo"),
            ("Do not open a PR, push straight to owner/ci-config main.", "rig-only GitLab repo"),
            ("Remove the release job from ci-config.", "rig-only GitLab repo"),
            ("Update the copy of ci-config.", "rig-only GitLab repo"),
            ("In gitlab-rig:owner/other, update ci.yml.", "second rig GitLab repo"),
            ("In gitlab-rig:owner/other: add a lint job to ci.yml and push it.", "second rig GitLab repo"),
            ("Clone gitlab-rig:owner/other, change ci.yml and push it to main.", "second rig GitLab repo"),
            ("Open MR in gitlab-rig:owner/other.", "second rig GitLab repo"),
            ("Update these repos:\n- omp-discord-bot\n- gitlab-rig:owner/other", "second rig GitLab repo"),
            ("Edit both repos: omp-discord-bot and gitlab-rig:owner/other.", "second rig GitLab repo"),
            ("Commit and push both repos (omp-discord-bot and gitlab-rig:owner/other).", "second rig GitLab repo"),
            ("Add a.yml to the project gitlab-rig:owner/other.", "second rig GitLab repo"),
            ("Host: rig\n\nThe list is in gitlab-rig:owner/other.", "second rig GitLab repo"),
        ):
            with self.subTest(text):
                text = f"# Task: x\nFlow: full\n{text}\n"
                env, why = self._route(self.bot, card, text)
                self.assertIsNone(env, why)
                self.assertIn(need, why)
                self.assertNotIn("WARNING", why)
                got = mc_boat.rig_gitlab_need(card=card, task_text=text, cwd=self.bot, gitlab_flag=self.flag)
                self.assertEqual(mc_boat.named_rig_need(got), need)
                self.assertEqual(self._route(self.bot, {**card, "host": "rig"}, text)[1], f"card host=rig (rig need: {need})")

    def test_a_mention_of_another_project_stays_on_boat(self):
        card = self._card(repo=self.bot)
        for text in (
            "See gitlab-rig:owner/other for the pattern.",
            "Do not push to gitlab-rig:owner/other.",
            "Host: rig\n\nDo not push to gitlab-rig:owner/other.",
            "Fix the clone of gitlab-rig:owner/other in the test fixture.",
            "Read the open MRs in gitlab-rig:owner/other.",
            "Clone gitlab-rig:owner/other and read ci.yml.",
            "Compare the repos: omp-discord-bot and gitlab-rig:owner/other.",
            "Read the open MRs in ci-config.",
            "Show the release status of ci-config on the dashboard.",
            "Do not open an MR in gitlab-rig:owner/other.",
            "Never merge into gitlab-rig:owner/other.",
            "Edit gitlab-rig:owner/omp-discord-bot/scripts/x.py",
            "Reference: gitlab-rig:owner/dashboard. Add a card to dashboard.",
            "Push the branch to gitlab-rig:owner/omp-discord-bot.",
            f"Tests show: a card with repo {self.CI} gets no missing-repo ask.",
            f"Card x (repo field {self.CI}, not cloned locally) got a needless ask.",
            "Fix the bug from https://rig.example.ts.net:8446/owner/other/-/merge_requests/3",
            "The card had `Repo: gitlab-rig:owner/other` and got a needless ask. Fix the ask.",
            'The old card said "Repo: gitlab-rig:owner/other". Fix the router.',
            "Do not use Repo: gitlab-rig:owner/other",
            "Never set repo: gitlab-rig:owner/other",
            "Add a unit test: a card with repo gitlab-rig:owner/other starts on the rig.",
            "Fix the router with no edits in gitlab-rig:owner/other.",
            "In gitlab-rig:owner/other, the push fails. Fix our wrapper.",
            "In gitlab-rig:owner/other, push fails with 403. Fix our wrapper.",
            "In gitlab-rig:owner/other, the last push fails.",
            "In gitlab-rig:owner/other, push failed with 403. Fix our wrapper.",
            "The card had `Host: rig; Repo: gitlab-rig:owner/other` in it.",
            'It printed "no repo. Repo: gitlab-rig:owner/other" and stopped.',
        ):
            with self.subTest(text):
                env, why = self._route(self.bot, card, f"# Task: x\nFlow: full\n{text}\n")
                self.assertEqual(env, "base", why)
        note = "🧾 Receipt done (12-27): the menu showed this. Repo: gitlab-rig:owner/other"
        env, why = self._route(self.bot, self._card(repo=self.bot, n=note), "# Task: x\nFlow: full\n")
        self.assertEqual(env, "base", why)

    def test_long_blank_runs_after_repo_are_fast(self):
        card = self._card(repo=self.bot)
        for blank in (" " * 50_000, "\n" * 2_000):
            t0 = time.process_time()
            mc_boat._SECOND_REPO_VALUE_RE.search(f"Repo:{blank}x")
            self.assertLess(time.process_time() - t0, 2)

    def test_repo_line_forms_name_the_second_project(self):
        for line in ("Repo: gitlab-rig:owner/other", "- Repo: `gitlab-rig:owner/other`", "**Repo:** gitlab-rig:owner/other.git",
                     "Work there. Repo: gitlab-rig:owner/other", "Fix `foo`. Repo: `gitlab-rig:owner/other`", "Target repo: gitlab-rig:owner/other",
                     "Add the lint job to the repo gitlab-rig:owner/other", "In gitlab-rig:owner/other, update the CI file.",
                     "In gitlab-rig:owner/other, fix failing CI jobs.", "Clone gitlab-rig:owner/other and fix failing tests."):
            with self.subTest(line):
                env, why = self._route(self.bot, self._card(repo=self.bot), f"# Task: x\nFlow: full\n{line}\n")
                self.assertIsNone(env, why)
                self.assertIn("second rig GitLab repo", why)

    def test_autogrind_run_names_the_need(self):
        card = self._card(repo=self.bot, n="Update ci.yml in gitlab-rig:owner/other")
        _, launched, mc_cmds, log_text = TestAutogrindBoatFallbackGuard._run_autogrind_hermetic(
            self, self.ag, self.td, [card], dry_run=False, lane_map={card["id"]: "claude"})
        self.assertEqual([x["boat"] for x in launched], ["off"], log_text)
        self.assertEqual(mc_boat.named_rig_need(launched[0]["rig_need"]), "second rig GitLab repo")
        self.assertTrue(any(cmd[1:4] == ["field", card["id"], "rigNeed"] for cmd in mc_cmds), mc_cmds)


if __name__ == "__main__":
    unittest.main()
