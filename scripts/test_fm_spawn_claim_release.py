#!/usr/bin/env python3
"""Tests: fm-spawn gives back its claims after a failed start (card fm-spawn-claim-release-file-undefined, 2026-11-10).

The claim release runs as an atexit handler. Python 3.13+ removes __main__'s __file__ before atexit handlers run, so a
handler that read __file__ raised NameError and the claims of a failed start stayed held (fm-spawn.log 2026-11-10
07:36:45, vertex-portal-shell-auth-timer-flake). fm-spawn now reads its path once at import (SELF/HERE).

Run: python3 scripts/test_fm_spawn_claim_release.py"""
import ast, atexit, os, shutil, subprocess, sys, tempfile, unittest
from unittest import mock
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader

HERE = os.path.dirname(os.path.abspath(__file__))
SPAWN = os.path.join(HERE, "fm-spawn")
KIT = os.path.normpath(os.path.join(HERE, "..", "kit", "bin"))
TMP = tempfile.mkdtemp(prefix="fm-claim-release-test-")
atexit.register(shutil.rmtree, TMP, True)
sys.path.insert(0, KIT)
import fm_coord as fc  # noqa: E402


def env_for(name):
    d = os.path.join(TMP, name)
    os.makedirs(d)
    return d, {"FM_SPAWN_STATE": os.path.join(d, "state"), "FM_SPAWN_ITEMS": os.path.join(d, "items.json"),
               "FM_COORD": os.path.join(d, "coord.json"), "OMP_BOT_STACKS": os.path.join(d, "no-stacks.json")}


def hold(coord, card, resources):
    with fc.locked(coord) as d:
        fc.claim(d, card, resources, "wB:p0", fc.now_ms())


def held(coord, card):
    return sorted(c["resource"] for c in fc.read(coord)["claims"] if c.get("card") == card)


def log_text(env):
    p = os.path.join(env["FM_SPAWN_STATE"], "fm-spawn.log")
    return open(p).read() if os.path.exists(p) else ""


class ClaimRelease(unittest.TestCase):
    def test_release_at_exit_of_the_real_main_process(self):
        """fm-spawn run as __main__ (a copy whose main() is a failed start after a claim): the atexit release works."""
        d, env = env_for("main")
        os.makedirs(os.path.join(d, "scripts"))
        os.symlink(os.path.join(HERE, "..", "kit"), os.path.join(d, "kit"))  # HERE/../kit/bin, as in the repo
        src = open(SPAWN).read()
        tail = 'if __name__ == "__main__":\n    sys.exit(main())\n'
        self.assertTrue(src.endswith(tail), "fm-spawn's __main__ guard changed: update this test")
        # what coord_guard does on a claim, then the start fails before the tab exists (STARTED stays empty)
        copy = os.path.join(d, "scripts", "fm-spawn")
        with open(copy, "w") as f:
            f.write(src[:-len(tail)] + 'if __name__ == "__main__":\n'
                    '    CLAIMED.extend(["svc:demo", "pr:demo#1"])\n'
                    '    atexit.register(unclaim_if_not_started, "card-x")\n'
                    '    sys.exit(3)\n')
        hold(env["FM_COORD"], "card-x", ["svc:demo", "pr:demo#1", "branch:kept"])
        p = subprocess.run([sys.executable, copy], env={**os.environ, **env}, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 3, p.stderr)
        self.assertNotIn("NameError", p.stderr)
        self.assertNotIn("failed", log_text(env))
        self.assertEqual(held(env["FM_COORD"], "card-x"), ["branch:kept"])  # only what this spawn claimed is given back

    def test_release_without_module_file(self):
        """The module's __file__ gone (as for __main__ at exit): coord_mod and the release still work."""
        _, env = env_for("module")
        with mock.patch.dict(os.environ, env):  # FM_COORD is read at call time: keep it on the temp file throughout
            loader = SourceFileLoader("fm_spawn_claim_test", SPAWN)
            m = module_from_spec(spec_from_loader(loader.name, loader))
            loader.exec_module(m)
            hold(env["FM_COORD"], "card-y", ["svc:other"])
            del m.__dict__["__file__"]
            m.CLAIMED[:] = ["svc:other"]
            m.unclaim_if_not_started("card-y")
            self.assertEqual(held(env["FM_COORD"], "card-y"), [])
        self.assertNotIn("failed", log_text(env))

    def test_no_function_reads_file_late(self):
        """__file__ only at module level (SELF/HERE): any function may run from an atexit handler."""
        tree = ast.parse(open(SPAWN).read())
        late = []
        for fn in ast.walk(tree):
            if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                late += [f"line {n.lineno}" for n in ast.walk(fn) if isinstance(n, ast.Name) and n.id == "__file__"]
        self.assertEqual(late, [])


if __name__ == "__main__":
    unittest.main()
