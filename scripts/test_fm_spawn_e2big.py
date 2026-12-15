#!/usr/bin/env python3
"""Unit tests for fm-spawn E2BIG context pre-flight fallback (card dead-channel-e2big-error-guard).

Run: python3 scripts/test_fm_spawn_e2big.py"""
import atexit, io, json, os, shutil, tempfile, time, unittest
from contextlib import redirect_stderr
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.realpath(tempfile.mkdtemp(prefix="fm-spawn-e2big-test-"))
atexit.register(shutil.rmtree, TMP, True)
os.environ["FM_SPAWN_STATE"] = os.path.join(TMP, "state")
os.environ["OMP_BOT_STACKS"] = os.path.join(TMP, "no-stacks.json")
os.environ["FM_SPAWN_VERTEX_OVERLAY"] = os.path.join(TMP, "vertex-overlay.yml")
os.environ["FM_SPAWN_OMP_CONFIG"] = os.path.join(TMP, "config.yml")
os.environ["FM_SPAWN_ROLES_OVERLAY"] = os.path.join(TMP, "no-openai-roles.yml")
os.environ["FM_PROVIDERS_JSON"] = os.path.join(TMP, "providers.json")
os.environ["FM_NEON_LANE_JSON"] = os.path.join(TMP, "neon-lane.json")

loader = SourceFileLoader("fm_spawn_e2big", os.path.join(HERE, "fm-spawn"))
m = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(m)


def _write(path, content):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)


def _providers_doc(anthropic_pct=10, now_ms=None):
    now = int(now_ms if now_ms is not None else time.time() * 1000)
    status = "exhausted" if anthropic_pct >= 100 else "ok"
    return {
        "generatedAt": now,
        "providers": [
            {
                "id": "anthropic",
                "rows": [{"account": "a1", "name": "Claude", "pct": anthropic_pct, "status": status}],
            },
            {
                "id": "antigravity-cli",
                "rows": [{"account": "g1", "name": "Gemini", "pct": 5, "status": "ok"}],
            },
        ],
    }


class TestE2BigPreflight(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp(dir=TMP)
        self.home = os.path.join(self.td, "home")
        self.repo_big = os.path.join(self.home, "Github", "example-org", "os")
        self.repo_small = os.path.join(self.home, "Github", "tools", "omp-discord-bot")
        _write(os.path.join(self.home, ".omp", "agent", "AGENTS.md"), "A" * 74_000)
        _write(os.path.join(self.home, "Github", "AGENTS.md"), "B" * 3_000)
        _write(os.path.join(self.repo_big, "AGENTS.md"), "C" * 3_000)
        _write(os.path.join(self.repo_big, "CLAUDE.md"), "D" * 15_000)
        os.makedirs(self.repo_small, exist_ok=True)
        self.prov_path = os.path.join(self.td, "providers.json")
        self.lane_path = os.path.join(self.td, "neon-lane.json")
        self.cfg_path = os.path.join(self.td, "omp-config.yml")
        _write(self.cfg_path, "modelRoles:\n  default: antigravity-cli/gemini-4-neon\n")
        _write(self.prov_path, json.dumps(_providers_doc(10)))
        _write(self.lane_path, json.dumps({}))
        self.env = {
            "FM_PROVIDERS_JSON": self.prov_path,
            "FM_NEON_LANE_JSON": self.lane_path,
            "FM_SPAWN_STATE": os.path.join(self.td, "state"),
        }
        self.env_80k = {
            **self.env,
            "FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES": "80000",
        }

    def test_measure_context_bytes_and_symlink_dedup(self):
        big = m.measure_context_bytes(self.repo_big, home=self.home)
        small = m.measure_context_bytes(self.repo_small, home=self.home)
        self.assertEqual(big, 95_000)
        self.assertEqual(small, 77_000)
        # Symlink CLAUDE.md -> AGENTS.md must not be double-counted.
        sym_repo = os.path.join(self.home, "Github", "sym-repo")
        _write(os.path.join(sym_repo, "AGENTS.md"), "X" * 5_000)
        os.symlink(os.path.join(sym_repo, "AGENTS.md"), os.path.join(sym_repo, "CLAUDE.md"))
        self.assertEqual(m.measure_context_bytes(sym_repo, home=self.home), 74_000 + 3_000 + 5_000)

    def test_default_threshold_is_disabled_and_keeps_neon_over_121kb(self):
        # Card neon-first-e2big-root-fix: default threshold is 0 (disabled) so >121 KB repos stay on Neon high.
        self.assertEqual(m.E2BIG_CONTEXT_MAX_BYTES_DEFAULT, 0)
        repo_vertex = os.path.join(self.home, "Github", "trading", "vertex-research-public")
        _write(os.path.join(repo_vertex, "AGENTS.md"), "V" * 45_000)  # 74 + 3 + 45 = 122 KB
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path), mock.patch.object(m, "log") as mock_log:
            model, info = m.e2big_preflight_model(
                "trading", "antigravity-cli/gemini-4-neon:high", repo_vertex,
                prompt_bytes=5_000, probe=True, env=self.env, home=self.home,
            )
        self.assertEqual(model, "antigravity-cli/gemini-4-neon:high")
        self.assertIsNone(info)
        mock_log.assert_not_called()

    def test_large_repo_falls_back_from_neon_to_opus_when_threshold_enabled(self):
        err = io.StringIO()
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path), mock.patch.object(m, "log") as mock_log, redirect_stderr(err):
            model, info = m.e2big_preflight_model(
                "example-org", "antigravity-cli/gemini-4-neon", self.repo_big,
                probe=True, env=self.env_80k, home=self.home,
            )
        self.assertEqual(model, "anthropic/claude-opus-5-5")
        self.assertIsNotNone(info)
        self.assertEqual(info["reason"], "e2big_preflight_fallback")
        self.assertEqual(info["contextBytes"], 95_000)
        self.assertEqual(info["toModel"], "anthropic/claude-opus-5-5")
        self.assertIn("e2big_preflight_fallback", err.getvalue())
        mock_log.assert_called_once()

    def test_default_antigravity_model_also_falls_back_when_threshold_enabled(self):
        err = io.StringIO()
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path), mock.patch.object(m, "log") as mock_log, redirect_stderr(err):
            model, info = m.e2big_preflight_model(
                "example-org", None, self.repo_big,
                probe=False, env=self.env_80k, home=self.home,
            )
        self.assertEqual(model, "anthropic/claude-opus-5-5")
        self.assertEqual(info["reason"], "e2big_preflight_fallback")
        # Dry-run (probe=False) must NOT call log().
        mock_log.assert_not_called()

    def test_small_repo_stays_on_gemini_neon(self):
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path), mock.patch.object(m, "log") as mock_log:
            model, info = m.e2big_preflight_model(
                "discord", "antigravity-cli/gemini-4-neon", self.repo_small,
                probe=True, env=self.env_80k, home=self.home,
            )
        self.assertEqual(model, "antigravity-cli/gemini-4-neon")
        self.assertIsNone(info)
        mock_log.assert_not_called()

    def test_exhausted_anthropic_skips_fallback_when_threshold_enabled(self):
        _write(self.prov_path, json.dumps(_providers_doc(100)))
        err = io.StringIO()
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path), mock.patch.object(m, "log") as mock_log, redirect_stderr(err):
            model, info = m.e2big_preflight_model(
                "example-org", "antigravity-cli/gemini-4-neon", self.repo_big,
                probe=True, env=self.env_80k, home=self.home,
            )
        self.assertEqual(model, "antigravity-cli/gemini-4-neon")
        self.assertEqual(info["reason"], "e2big_preflight_skipped")
        self.assertFalse(info["anthropicOpen"])
        mock_log.assert_called_once()

    def test_threshold_zero_disables_guard(self):
        env_off = {**self.env, "FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES": "0"}
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path):
            model, info = m.e2big_preflight_model(
                "example-org", "antigravity-cli/gemini-4-neon", self.repo_big,
                probe=True, env=env_off, home=self.home,
            )
        self.assertEqual(model, "antigravity-cli/gemini-4-neon")
        self.assertIsNone(info)

    def test_prompt_bytes_pushes_borderline_repo_to_opus_when_threshold_enabled(self):
        # repo_small has 77,000 B of context files (3,000 B below 80 KB); a 4,000 B prompt crosses 80 KB.
        err = io.StringIO()
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path), mock.patch.object(m, "log") as mock_log, redirect_stderr(err):
            model, info = m.e2big_preflight_model(
                "meta-dev", "antigravity-cli/gemini-4-neon", self.repo_small,
                prompt_bytes=4_000, probe=True, env=self.env_80k, home=self.home,
            )
        self.assertEqual(model, m.JOB_SAFE_MODEL)
        self.assertIsNotNone(info)
        self.assertEqual(info["reason"], "e2big_preflight_fallback")
        self.assertEqual(info["contextBytes"], 77_000)
        self.assertEqual(info["promptBytes"], 4_000)
        self.assertEqual(info["totalBytes"], 81_000)
        self.assertIn("prompt 4000 B", err.getvalue())
        mock_log.assert_called_once()

    def test_home_dot_claude_excluded_but_project_dotdirs_and_gemini_counted(self):
        # CRITICAL regression: host ~/.claude/CLAUDE.md (e.g. 50 KB) must NOT inflate small repos under $HOME.
        _write(os.path.join(self.home, ".claude", "CLAUDE.md"), "h" * 50_000)
        _write(os.path.join(self.home, ".omp", "AGENTS.md"), "o" * 20_000)
        self.assertEqual(m.measure_context_bytes(self.repo_small, home=self.home), 77_000)
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path):
            model, info = m.e2big_preflight_model(
                "discord", "antigravity-cli/gemini-4-neon", self.repo_small,
                probe=True, env=self.env_80k, home=self.home,
            )
        self.assertEqual(model, "antigravity-cli/gemini-4-neon")
        self.assertIsNone(info)

        # Project-level GEMINI.md, .omp/AGENTS.md, and .claude/CLAUDE.md ARE counted.
        proj = os.path.join(self.home, "Github", "dotdir-proj")
        _write(os.path.join(proj, "GEMINI.md"), "g" * 2_000)
        _write(os.path.join(proj, ".omp", "AGENTS.md"), "a" * 1_500)
        _write(os.path.join(proj, ".claude", "CLAUDE.md"), "c" * 1_000)
        self.assertEqual(m.measure_context_bytes(proj, home=self.home), 74_000 + 3_000 + 2_000 + 1_500 + 1_000)

    def test_vertex_live_fable_probe_fallback_recheck(self):
        # Simulate live stack_omp_args(probe=True) dropping Fable after probe failure -> resolved_sargs has no --model,
        # so effective_worker_model resolves to modelRoles.default (antigravity-cli/gemini-4-neon) and triggers Opus
        # when explicit preflight threshold is set.
        err = io.StringIO()
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path), mock.patch.object(m, "log"), redirect_stderr(err):
            model, info = m.e2big_preflight_model(
                "vertex", None, self.repo_big,
                probe=True, env=self.env_80k, home=self.home, resolved_sargs=["--config", "/tmp/vertex-overlay.yml"],
            )
        self.assertEqual(model, m.JOB_SAFE_MODEL)
        self.assertIsNotNone(info)
        self.assertEqual(info["reason"], "e2big_preflight_fallback")

    def test_real_example_org_os_if_present_keeps_neon_by_default_and_honors_override(self):
        real_gr = os.path.expanduser("~/Github/example-org/os")
        if not os.path.isdir(real_gr):
            self.skipTest("~/Github/example-org/os not present on this host")
        self.assertGreaterEqual(m.measure_context_bytes(real_gr), 80_000)
        with mock.patch.object(m, "OMP_CONFIG", self.cfg_path):
            model_def, info_def = m.e2big_preflight_model(
                "example-org", "antigravity-cli/gemini-4-neon:high", real_gr,
                probe=False, env=self.env,
            )
            self.assertEqual(model_def, "antigravity-cli/gemini-4-neon:high")
            self.assertIsNone(info_def)
            model_ovr, info_ovr = m.e2big_preflight_model(
                "example-org", "antigravity-cli/gemini-4-neon:high", real_gr,
                probe=False, env=self.env_80k,
            )
            self.assertEqual(model_ovr, m.JOB_SAFE_MODEL)
            self.assertIsNotNone(info_ovr)
            self.assertEqual(info_ovr["reason"], "e2big_preflight_fallback")


if __name__ == "__main__":
    unittest.main()
