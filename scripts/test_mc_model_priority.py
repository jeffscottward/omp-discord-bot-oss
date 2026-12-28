#!/usr/bin/env python3
"""Cross-language parity and symlink-resolution tests for config/model-priority.json (P1-3)."""
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
SCRIPTS = os.path.join(REPO, "scripts")
KIT_BIN = os.path.join(REPO, "kit", "bin")
CONFIG_PATH = os.path.join(REPO, "config", "model-priority.json")


class TestModelPriorityParity(unittest.TestCase):
    def test_python_modules_match_config_json(self):
        cfg = json.load(open(CONFIG_PATH, encoding="utf-8"))
        sys.path.insert(0, SCRIPTS)
        import mc_model_priority
        import mc_agquota
        import mc_e2big

        self.assertEqual(mc_model_priority.DEFAULT_NEON_MODEL, cfg["defaultNeonModel"])
        self.assertEqual(mc_model_priority.ANTHROPIC_FALLBACK_MODEL, cfg["anthropicFallback"])
        self.assertEqual(mc_model_priority.FABLE_MODEL, cfg["fableModel"])
        self.assertEqual(list(mc_model_priority.UNIFIED_MODEL_PRIORITY), cfg["unifiedPriority"])
        self.assertEqual(list(mc_model_priority.ANTIGRAVITY_PINNED_MODELS), cfg["antigravityPinned"])

        self.assertEqual(mc_agquota.ANTHROPIC_FALLBACK_MODEL, cfg["anthropicFallback"])
        self.assertEqual(list(mc_agquota.UNIFIED_MODEL_PRIORITY), cfg["unifiedPriority"])
        self.assertEqual(mc_e2big.JOB_SAFE_MODEL, cfg["anthropicFallback"])

        loader = importlib.machinery.SourceFileLoader("mc_spawn_mp", os.path.join(SCRIPTS, "mc-spawn"))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        self.assertEqual(mod.FABLE_MODEL, cfg["fableModel"])

        ag_loader = importlib.machinery.SourceFileLoader("mc_autogrind_mp", os.path.join(SCRIPTS, "mc-autogrind"))
        ag_spec = importlib.util.spec_from_loader(ag_loader.name, ag_loader)
        ag_mod = importlib.util.module_from_spec(ag_spec)
        ag_loader.exec_module(ag_mod)
        self.assertEqual(ag_mod.DEFAULTS["neonModel"], cfg["defaultNeonModel"])
        self.assertEqual(ag_mod.DEFAULTS["neonModels"], cfg["unifiedPriority"])

    def test_kit_bin_mc_e2big_symlink_imports_cleanly_without_scripts_on_sys_path(self):
        cfg = json.load(open(CONFIG_PATH, encoding="utf-8"))
        # Simulate mc-stallheal / kit/bin callers whose sys.path only contains kit/bin
        code = (
            f"import sys; sys.path = [{KIT_BIN!r}] + [p for p in sys.path if 'scripts' not in p]; "
            "import mc_e2big; print(mc_e2big.JOB_SAFE_MODEL)"
        )
        r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=15)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), cfg["anthropicFallback"])


if __name__ == "__main__":
    unittest.main()
