#!/usr/bin/env python3
"""Tests of scripts/mc_env.py and of commands that running jobs still call with old names (card chief-internal-rename)."""
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import mc_env  # noqa: E402

KIT = os.path.join(os.path.dirname(HERE), "kit", "bin")


class Env(unittest.TestCase):
    def test_names(self):
        for old, new in {"FM_DIR": "MC_DIR", "FM_SPAWN_FM": "MC_SPAWN_MC", "OMP_FM_ITEMS": "OMP_MC_ITEMS", "FIRSTMATE_X": "CHIEF_X",
                         "OMP_BOT_FIRSTMATE_PANE": "OMP_BOT_CHIEF_PANE", "FMT": "FMT", "XFM_A": "XFM_A", "MC_DIR": "MC_DIR"}.items():
            self.assertEqual(mc_env.new_name(old), new)

    def test_the_old_name_was_set_later_and_wins(self):
        env = {"MC_DIR": "/live", "FM_DIR": "/tmp/x", "FM_ISOLATE_ACTIVE": "1", "PATH": "p"}
        mc_env.adopt(env)
        self.assertEqual(env, {"MC_DIR": "/tmp/x", "MC_ISOLATE_ACTIVE": "1", "PATH": "p"})

    def test_a_launcher_variable_with_both_names_keeps_the_new_one(self):
        env = {"MC_ISOLATE_ACTIVE": "0", "FM_ISOLATE_ACTIVE": "1", "MC_CAPABILITY_PROFILE": "a", "FM_CAPABILITY_PROFILE": "b"}
        mc_env.adopt(env)
        self.assertEqual(env, {"MC_ISOLATE_ACTIVE": "0", "MC_CAPABILITY_PROFILE": "a"})

    def test_a_shell_shim_reads_the_old_names(self):
        import mc_isolate
        for name in ("PUSH_BROKER_SOCK", "GH_TOKEN_FILE", "ISOLATE_BROKERED_CHECKOUTS"):
            for env, want in (({"FM_" + name: "old"}, "old"), ({"FM_" + name: "old", "MC_" + name: "new"}, "new"), ({}, "")):
                r = subprocess.run(["/bin/sh", "-uc", mc_isolate.OLD_ENV_SH + f'printf %s "$MC_{name}"; env | grep -c ^MC_{name}= || true'],
                                   env={"PATH": "/usr/bin:/bin", **env}, capture_output=True, text=True)
                self.assertEqual(r.stdout.strip(), want + ("1" if want else "0"), (name, env, r.stderr))

    def test_requests_to_a_running_old_broker_have_the_old_names(self):
        import mc_host_gate as g
        self.assertEqual(g._wire({"op": "mc-front-systemctl", "action": "restart", "units": ["mc-front.service", "mc-trailbase.service"]}),
                         {"op": "firstmate-front-systemctl", "action": "restart", "units": ["firstmate-front.service", "firstmate-trailbase.service"]})
        self.assertEqual(g._wire({"op": "mc-dashboard-deploy", "repo": "/r"}), {"op": "firstmate-dashboard-deploy", "repo": "/r"})
        self.assertEqual(g._wire({"op": "ingest-install"}), {"op": "ingest-install"})
        self.assertTrue(all(g.CHIEF_FRONT_UNIT_ALIASES[u] in g.CHIEF_FRONT_UNITS for u in ("firstmate-front.service", "firstmate-trailbase")))

    def test_old_command_line_reads_the_scratch_tracker_and_normalizes_the_stack(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "items.json"), "w") as f:
                f.write('{"items": [{"id": "a", "t": "Card a", "s": "planned", "area": "firstmate", "stack": "firstmate", "cts": 1}]}')
            env = {k: v for k, v in os.environ.items() if not k.startswith(("MC_", "FM_"))}
            env |= {"MC_DIR": "/nonexistent", "FM_DIR": d, "FM_ITEMS": os.path.join(d, "items.json"), "OMP_KIT_ENV": "/nonexistent"}
            r = subprocess.run([sys.executable, os.path.join(KIT, "mc"), "get", "a"], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn('"stack": "chief"', r.stdout)


if __name__ == "__main__":
    unittest.main()
