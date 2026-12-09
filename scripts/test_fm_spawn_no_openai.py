#!/usr/bin/env python3
"""Tests for fm-spawn's OpenAI guard (card fm-spawn-no-openai-inherit, 2026-11-22).

A job without --model starts on OMP's global modelRoles.default, and its advisor/subagents use the other global roles.
On 2026-11-21 default and advisor were openai-codex/gpt-6-luna for 11 h, and jobs started then ran on OpenAI.
stack_omp_args() now drops an explicit OpenAI/Codex model and adds a --config overlay that sets every OpenAI role
(and a missing default) to JOB_SAFE_MODEL. The card `model` field stays "default" (rig Claude lane).

Run: python3 scripts/test_fm_spawn_no_openai.py"""
import atexit, io, os, shutil, tempfile, unittest
from contextlib import redirect_stderr
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.path.realpath(tempfile.mkdtemp(prefix="fm-spawn-no-openai-test-"))
atexit.register(shutil.rmtree, TMP, True)
os.environ["FM_SPAWN_STATE"] = os.path.join(TMP, "state")
os.environ["OMP_BOT_STACKS"] = os.path.join(TMP, "no-stacks.json")
os.environ["FM_SPAWN_VERTEX_OVERLAY"] = os.path.join(TMP, "vertex-overlay.yml")
os.environ["FM_SPAWN_OMP_CONFIG"] = os.path.join(TMP, "missing-config.yml")
os.environ["FM_SPAWN_ROLES_OVERLAY"] = os.path.join(TMP, "no-openai-roles.yml")

loader = SourceFileLoader("fm_spawn", os.path.join(HERE, "fm-spawn"))
m = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(m)

OVL = m.ROLES_OVERLAY
SAFE = "anthropic/claude-opus-5-5"

# The layout of the real ~/.omp/agent/config.yml (judge/advisor before default, other keys after the block).
CONFIG = """lastChangelogVersion: 19.1.0
modelRoles:
  judge: openrouter/~typesafe/jev-latest
  advisor: {advisor}
  default: {default}
dev:
  autoqaConsent: granted
retry:
  fallbackChains:
    default:
      - antigravity-cli/gemini-4-neon
"""
N = [0]


def config(default="anthropic/claude-opus-5-5", advisor="anthropic/claude-opus-5-5:auto", text=None):
    N[0] += 1
    path = os.path.join(TMP, f"config-{N[0]}.yml")
    with open(path, "w") as f:
        f.write(text if text is not None else CONFIG.format(default=default, advisor=advisor))
    return path


def overlay_text():
    with open(OVL) as f:
        return f.read()


class IsOpenAI(unittest.TestCase):
    def test_openai_models(self):
        for model in ("openai-codex/gpt-6-luna", "openai-codex/gpt-6-luna:max", "OpenAI-Codex/GPT-6-Luna",
                      '"openai-codex/gpt-6-luna"', "openai/gpt-5", "openai/gpt-oss-120b",
                      "openrouter/~openai/gpt-luna-latest", "venice/openai-gpt-6-luna", "gpt-6-luna", "codex-mini",
                      "o3"):
            self.assertTrue(m.is_openai_model(model), model)

    def test_other_models(self):
        for model in ("anthropic/claude-opus-5-5", "antigravity-cli/gemini-4-neon", "nous/qwen/qwen4-max:free",
                      "antigravity-cli/gpt-oss-120b-medium", "nous/openai/gpt-oss-120b:free",
                      "openrouter/openai/gpt-oss-20b", "gpt-oss-120b", "openrouter/~typesafe/jev-latest", "opus",
                      "default", None, ""):
            self.assertFalse(m.is_openai_model(model), model)


class Roles(unittest.TestCase):
    def test_reads_roles_with_suffix_and_quotes(self):
        cfg = config(default='"openai-codex/gpt-6-luna:max"')
        self.assertEqual(m.omp_model_roles(cfg), {"judge": "openrouter/~typesafe/jev-latest",
                                                  "advisor": "anthropic/claude-opus-5-5:auto",
                                                  "default": "openai-codex/gpt-6-luna:max"})

    def test_empty_null_values_are_unset(self):
        for val in ('""', "null", "~", "", "# none yet"):
            cfg = config(text=f"modelRoles:\n  advisor: anthropic/claude-opus-5-5\n  default: {val}\n")
            self.assertEqual(m.omp_model_roles(cfg), {"advisor": "anthropic/claude-opus-5-5"}, val)

    def test_flow_map_and_comments(self):
        cfg = config(text="dev: 1\nmodelRoles: {advisor: 'openai-codex/gpt-6-luna:xhigh', default: anthropic/claude-opus-5-5}\n")
        self.assertEqual(m.omp_model_roles(cfg), {"advisor": "openai-codex/gpt-6-luna:xhigh",
                                                  "default": "anthropic/claude-opus-5-5"})
        cfg = config(text="modelRoles:  # roles\n  # a comment\n\n  default: openai-codex/gpt-6-luna  # pick\nx: 1\n")
        self.assertEqual(m.omp_model_roles(cfg), {"default": "openai-codex/gpt-6-luna"})

    def test_missing_or_blockless_file(self):
        self.assertEqual(m.omp_model_roles(os.path.join(TMP, "nope.yml")), {})
        self.assertEqual(m.omp_model_roles(config(text="dev:\n  x: 1\n")), {})


class StackArgs(unittest.TestCase):
    def setUp(self):
        with __import__("contextlib").suppress(FileNotFoundError):
            os.unlink(OVL)

    def args(self, cfg, stack="firstmate", model=None, fable=False, boat=False, probe=True):
        err = io.StringIO()
        with mock.patch.object(m, "OMP_CONFIG", cfg), mock.patch.object(m, "fable_available", return_value=fable), \
                mock.patch.object(m, "vertex_overlay", return_value=m.VERTEX_OVERLAY_STABLE), \
                mock.patch.object(m, "log"), redirect_stderr(err):
            out = m.stack_omp_args(stack, probe=probe, model=model, boat=boat)
        return out, err.getvalue()

    def test_openai_default_gets_roles_overlay(self):
        out, err = self.args(config("openai-codex/gpt-6-luna:max", "openai-codex/gpt-6-luna:xhigh"))
        self.assertEqual(out, ["--config", OVL])
        self.assertEqual(m.job_model(out), "default")  # rig Claude lane, never the Boat Claude lane id
        self.assertEqual(overlay_text().split("modelRoles:\n", 1)[1],
                         f"  judge: openrouter/~typesafe/jev-latest\n  advisor: {SAFE}\n  default: {SAFE}\n")
        self.assertIn("default=openai-codex/gpt-6-luna:max", err)

    def test_claude_default_unchanged(self):
        self.assertEqual(self.args(config())[0], [])
        self.assertFalse(os.path.exists(OVL))

    def test_openai_advisor_only(self):
        out, _ = self.args(config(advisor="openai-codex/gpt-6-luna:xhigh"))
        self.assertEqual(out, ["--config", OVL])
        self.assertIn(f"  advisor: {SAFE}\n  default: anthropic/claude-opus-5-5\n", overlay_text())

    def test_missing_default_or_config_fails_closed(self):
        # 2026-11-21 19:46-20:44 ET: a config without modelRoles.default started sessions on openai-codex.
        out, err = self.args(config(text="modelRoles:\n  advisor: antigravity-cli/gemini-4-neon:high\n"))
        self.assertEqual(out, ["--config", OVL])
        self.assertIn(f"  advisor: antigravity-cli/gemini-4-neon:high\n  default: {SAFE}\n", overlay_text())
        self.assertIn("default unset", err)
        self.assertEqual(self.args(config(default="null"))[0], ["--config", OVL])
        self.assertEqual(self.args(os.path.join(TMP, "nope.yml"))[0], ["--config", OVL])

    def test_explicit_openai_model_is_dropped(self):
        out, err = self.args(config(), model="openai-codex/gpt-6-luna")
        self.assertEqual(out, [])
        self.assertIn("model openai-codex/gpt-6-luna dropped", err)
        out, _ = self.args(config("openai-codex/gpt-6-luna:max"), model="venice/openai-gpt-6-luna")
        self.assertEqual(out, ["--config", OVL])

    def test_neon_lane_model_kept_with_overlay(self):
        out, _ = self.args(config("openai-codex/gpt-6-luna:max"), model="antigravity-cli/gemini-4-neon")
        self.assertEqual(out, ["--model", "antigravity-cli/gemini-4-neon", "--config", OVL])

    def test_vertex_keeps_fable_and_its_overlay(self):
        cfg = config("openai-codex/gpt-6-luna:max")
        out, _ = self.args(cfg, stack="vertex", fable=True)
        self.assertEqual(out, ["--model", m.FABLE_MODEL, "--config", m.VERTEX_OVERLAY_STABLE, "--config", OVL])
        out, _ = self.args(cfg, stack="vertex")
        self.assertEqual(out, ["--config", m.VERTEX_OVERLAY_STABLE, "--config", OVL])

    def test_free_gpt_oss_promo_default_kept(self):
        # claude-quota-failover may set a free promo model as the default; an open-weight gpt-oss one is no OpenAI route
        self.assertEqual(self.args(config("nous/openai/gpt-oss-120b:free", "nous/openai/gpt-oss-120b:free"))[0], [])

    def test_boat_job_gets_no_overlay(self):
        self.assertEqual(self.args(config("openai-codex/gpt-6-luna:max"), boat=True)[0], [])

    def test_dry_run_writes_nothing(self):
        cfg = config("openai-codex/gpt-6-luna:max")
        with mock.patch.object(m, "OMP_CONFIG", cfg), mock.patch.object(m, "log") as lg, \
                redirect_stderr(io.StringIO()):
            self.assertEqual(m.stack_omp_args("firstmate", probe=False, model="openai-codex/gpt-6-luna"),
                             ["--config", OVL])
            lg.assert_not_called()
            self.assertFalse(os.path.exists(OVL))
            m.stack_omp_args("firstmate", probe=True, model="openai-codex/gpt-6-luna")
            self.assertEqual(lg.call_count, 2)  # the drop and the overlay
            self.assertTrue(os.path.exists(OVL))

    def test_overlay_unchanged_bytes_not_rewritten(self):
        cfg = config("openai-codex/gpt-6-luna:max")
        self.args(cfg)
        before = os.stat(OVL).st_ino
        self.args(cfg)
        self.assertEqual(os.stat(OVL).st_ino, before)


if __name__ == "__main__":
    unittest.main()
