#!/usr/bin/env python3
"""Unit tests for build-running.py mc_gates.py & build-index.py fallback lookup
(card build-running-fm-gates-fallback).

Covers:
  - Importing a plain-file copy of build-running.py from a standalone MC_DIR (no ../bin/mc_gates.py)
    falling back to BOT_INSTALL_DIR/current, PATH `mc` CLI symlink sibling, and OMP_BOT_REPO.
  - Standalone copy without a sibling build-index.py resolving both build-index.py and mc_gates.py.
  - Precedence order: sibling kit > BOT_INSTALL_DIR/current > `mc` CLI sibling > ~/.local/bin/mc_gates.py > OMP_BOT_REPO.
  - Skipping dangling symlinks at higher-priority locations.
  - Clear FileNotFoundError listing searched paths when no candidate exists.
"""
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
KIT_DIR = os.path.abspath(os.path.join(HERE, "..", ".."))
REPO_DIR = os.path.abspath(os.path.join(KIT_DIR, ".."))
BUILD_RUNNING = os.path.join(KIT_DIR, "dashboard", "build-running.py")
BUILD_INDEX = os.path.join(KIT_DIR, "dashboard", "build-index.py")
REAL_MC_GATES = os.path.join(REPO_DIR, "scripts", "mc_gates.py")

spec = importlib.util.spec_from_file_location("br_fg_test", BUILD_RUNNING)
br = importlib.util.module_from_spec(spec)
spec.loader.exec_module(br)


def _touch(path, content="# stub\n"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(content)
    return path


def _test_precedence():
    with tempfile.TemporaryDirectory(prefix="br-fg-prec-") as td:
        home = os.path.join(td, "home")
        here = os.path.join(td, "mc")
        live = os.path.join(td, "live")
        repo = os.path.join(td, "repo")
        mc_rel = os.path.join(td, "mc-release")
        os.makedirs(here, exist_ok=True)

        # 1. Nothing exists -> FileNotFoundError with searched paths.
        try:
            br._find_mc_gates(here=here, env={"BOT_INSTALL_DIR": live}, home=home, which=lambda _: None)
            raise AssertionError("expected FileNotFoundError when no mc_gates.py exists")
        except FileNotFoundError as exc:
            msg = str(exc)
            assert "mc_gates.py not found; searched:" in msg, msg
            assert os.path.normpath(os.path.join(live, "current", "kit", "bin", "mc_gates.py")) in msg, msg

        # 2. OMP_BOT_REPO scripts/mc_gates.py fallback.
        repo_scripts_fg = _touch(os.path.join(repo, "scripts", "mc_gates.py"))
        got = br._find_mc_gates(
            here=here,
            env={"BOT_INSTALL_DIR": live, "OMP_BOT_REPO": repo},
            home=home,
            which=lambda _: None,
        )
        assert got == repo_scripts_fg, (got, repo_scripts_fg)

        # 3. OMP_BOT_REPO kit/bin/mc_gates.py beats scripts/mc_gates.py.
        repo_bin_fg = _touch(os.path.join(repo, "kit", "bin", "mc_gates.py"))
        got = br._find_mc_gates(
            here=here,
            env={"BOT_INSTALL_DIR": live, "OMP_BOT_REPO": repo},
            home=home,
            which=lambda _: None,
        )
        assert got == repo_bin_fg, (got, repo_bin_fg)

        # 4. ~/.local/bin/mc_gates.py beats OMP_BOT_REPO.
        local_bin_fg = _touch(os.path.join(home, ".local", "bin", "mc_gates.py"))
        got = br._find_mc_gates(
            here=here,
            env={"BOT_INSTALL_DIR": live, "OMP_BOT_REPO": repo},
            home=home,
            which=lambda _: None,
        )
        assert got == local_bin_fg, (got, local_bin_fg)

        # 5. Symlinked `mc` CLI in PATH resolves to sibling mc_gates.py and beats ~/.local/bin/mc_gates.py.
        mc_rel_bin = _touch(os.path.join(mc_rel, "kit", "bin", "mc"), "#!/bin/sh\n")
        mc_rel_fg = _touch(os.path.join(mc_rel, "kit", "bin", "mc_gates.py"))
        path_mc = os.path.join(td, "pathbin", "mc")
        os.makedirs(os.path.dirname(path_mc), exist_ok=True)
        os.symlink(mc_rel_bin, path_mc)
        got = br._find_mc_gates(
            here=here,
            env={"BOT_INSTALL_DIR": live, "OMP_BOT_REPO": repo},
            home=home,
            which=lambda name: path_mc if name == "mc" else None,
        )
        assert got == mc_rel_fg, (got, mc_rel_fg)

        # 6. BOT_INSTALL_DIR/current beats PATH `mc` CLI and OMP_BOT_REPO (CI-gated live release wins).
        live_fg = _touch(os.path.join(live, "current", "kit", "bin", "mc_gates.py"))
        got = br._find_mc_gates(
            here=here,
            env={"BOT_INSTALL_DIR": live, "OMP_BOT_REPO": repo},
            home=home,
            which=lambda name: path_mc if name == "mc" else None,
        )
        assert got == live_fg, (got, live_fg)

        # 7. Default ~/.local/share/omp-discord-bot-live/current works when BOT_INSTALL_DIR is unset.
        default_live_fg = _touch(
            os.path.join(home, ".local", "share", "omp-discord-bot-live", "current", "kit", "bin", "mc_gates.py")
        )
        got = br._find_mc_gates(here=here, env={"OMP_BOT_REPO": repo}, home=home, which=lambda _: None)
        assert got == default_live_fg, (got, default_live_fg)

        # 8. Dangling symlink at higher-priority sibling is skipped safely.
        dangling = os.path.join(td, "bin", "mc_gates.py")
        os.makedirs(os.path.dirname(dangling), exist_ok=True)
        os.symlink(os.path.join(td, "does-not-exist.py"), dangling)
        got = br._find_mc_gates(
            here=here,
            env={"BOT_INSTALL_DIR": live, "OMP_BOT_REPO": repo},
            home=home,
            which=lambda _: None,
        )
        assert got == live_fg, (got, live_fg)

        # 9. Valid sibling ../bin/mc_gates.py beats BOT_INSTALL_DIR/current.
        os.unlink(dangling)
        sibling_fg = _touch(dangling)
        got = br._find_mc_gates(
            here=here,
            env={"BOT_INSTALL_DIR": live, "OMP_BOT_REPO": repo},
            home=home,
            which=lambda _: None,
        )
        assert got == sibling_fg, (got, sibling_fg)


def _load_plain_copy(copy_path, env_overrides):
    """Run a clean Python subprocess that imports a plain-file copy of build-running.py."""
    code = (
        "import importlib.util, sys; "
        "spec = importlib.util.spec_from_file_location('br_copy', sys.argv[1]); "
        "m = importlib.util.module_from_spec(spec); "
        "spec.loader.exec_module(m); "
        "assert callable(m.mc_gates.is_undated_gate); "
        "assert m.mc_gates.is_undated_gate({'t': 'Gate: hold'}) is True; "
        "assert callable(m.bi.slug); "
        "print(m.mc_gates.__file__)"
    )
    env = {
        "HOME": env_overrides["HOME"],
        "OMP_KIT_ENV": os.path.join(env_overrides["HOME"], "no-such-kit.env"),
        "PATH": env_overrides.get("PATH", ""),
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    for k, v in env_overrides.items():
        if k not in ("HOME", "PATH"):
            env[k] = v
    return subprocess.run(
        [sys.executable, "-B", "-c", code, copy_path],
        env=env,
        capture_output=True,
        text=True,
    )


def _test_plain_copy_subprocess():
    with tempfile.TemporaryDirectory(prefix="br-fg-copy-") as td:
        home = os.path.join(td, "home")
        os.makedirs(home, exist_ok=True)
        mc_dir = os.path.join(td, "reports-web", "chief")
        os.makedirs(mc_dir, exist_ok=True)

        # Reproduce unit-firstmate-running-fix: build-running.py and build-index.py copied as plain files into MC_DIR.
        plain_br = os.path.join(mc_dir, "build-running.py")
        plain_bi = os.path.join(mc_dir, "build-index.py")
        shutil.copy2(BUILD_RUNNING, plain_br)
        shutil.copy2(BUILD_INDEX, plain_bi)

        # Case A: fails cleanly with informative FileNotFoundError when no fallback exists.
        res_fail = _load_plain_copy(plain_br, {"HOME": home, "PATH": ""})
        assert res_fail.returncode != 0, res_fail.stdout
        assert "FileNotFoundError" in res_fail.stderr and "mc_gates.py not found; searched:" in res_fail.stderr, res_fail.stderr

        # Case B: succeeds via BOT_INSTALL_DIR/current (live CI-gated release layout).
        live_root = os.path.join(td, "live")
        live_rel = os.path.join(live_root, "releases", "abc123456789")
        os.makedirs(os.path.join(live_rel, "kit", "bin"), exist_ok=True)
        os.makedirs(os.path.join(live_rel, "kit", "dashboard"), exist_ok=True)
        os.makedirs(os.path.join(live_rel, "scripts"), exist_ok=True)
        os.makedirs(os.path.join(live_rel, "config"), exist_ok=True)
        shutil.copy2(REAL_MC_GATES, os.path.join(live_rel, "scripts", "mc_gates.py"))
        os.symlink("../../scripts/mc_gates.py", os.path.join(live_rel, "kit", "bin", "mc_gates.py"))
        os.symlink(live_rel, os.path.join(live_root, "current"))

        res_live = _load_plain_copy(plain_br, {"HOME": home, "BOT_INSTALL_DIR": live_root})
        assert res_live.returncode == 0, res_live.stderr
        assert os.path.realpath(res_live.stdout.strip()) == os.path.realpath(
            os.path.join(live_rel, "scripts", "mc_gates.py")
        ), res_live.stdout

        # Case B2 (PR #240 review): a stub beside the MC_DIR copy wins over BOT_INSTALL_DIR/current.
        stub_fg = os.path.join(mc_dir, "mc_gates.py")
        shutil.copy2(REAL_MC_GATES, stub_fg)
        res_sibling = _load_plain_copy(plain_br, {"HOME": home, "BOT_INSTALL_DIR": live_root})
        assert res_sibling.returncode == 0, res_sibling.stderr
        assert os.path.realpath(res_sibling.stdout.strip()) == os.path.realpath(stub_fg), res_sibling.stdout
        os.remove(stub_fg)

        # Case B3 (PR #240 review): a plain-file ~/.local/bin/mc still resolves mc_gates from the live sibling.
        # The decoy build-index check lives in _test_standalone_build_index_ignores_local_dashboard(), where a solo
        # copy actually reaches the bin-dir candidates (here, the MC_DIR build-index copy wins first).
        local_bin = os.path.join(home, ".local", "bin")
        os.makedirs(local_bin, exist_ok=True)
        with open(os.path.join(local_bin, "mc"), "w") as fh:
            fh.write("#!/bin/sh\n")
        _touch(os.path.join(home, ".local", "dashboard", "build-index.py"), "raise SystemExit('DECOY')\n")
        res_local = _load_plain_copy(plain_br, {"HOME": home, "BOT_INSTALL_DIR": live_root, "PATH": local_bin})
        assert res_local.returncode == 0, res_local.stderr
        assert os.path.realpath(res_local.stdout.strip()) == os.path.realpath(
            os.path.join(live_rel, "kit", "bin", "mc_gates.py")
        ), res_local.stdout

        # Case C: standalone build-running.py WITHOUT build-index.py beside it resolves both from BOT_INSTALL_DIR.
        shutil.copy2(BUILD_INDEX, os.path.join(live_rel, "kit", "dashboard", "build-index.py"))
        solo_dir = os.path.join(td, "solo")
        os.makedirs(solo_dir, exist_ok=True)
        solo_br = os.path.join(solo_dir, "build-running.py")
        shutil.copy2(BUILD_RUNNING, solo_br)
        res_solo = _load_plain_copy(solo_br, {"HOME": home, "BOT_INSTALL_DIR": live_root})
        assert res_solo.returncode == 0, res_solo.stderr

        # Case D: succeeds via PATH `mc` symlink when BOT_INSTALL_DIR is absent.
        bin_dir = os.path.join(td, "usrbin")
        os.makedirs(bin_dir, exist_ok=True)
        live_mc = _touch(os.path.join(live_rel, "kit", "bin", "mc"), "#!/bin/sh\n")
        os.chmod(live_mc, 0o755)
        os.symlink(live_mc, os.path.join(bin_dir, "mc"))
        res_path = _load_plain_copy(plain_br, {"HOME": home, "PATH": bin_dir})
        assert res_path.returncode == 0, res_path.stderr
        assert os.path.realpath(res_path.stdout.strip()) == os.path.realpath(
            os.path.join(live_rel, "scripts", "mc_gates.py")
        ), res_path.stdout

        # Case E: succeeds via OMP_BOT_REPO when neither BOT_INSTALL_DIR nor PATH mc exists.
        res_repo = _load_plain_copy(plain_br, {"HOME": home, "OMP_BOT_REPO": REPO_DIR})
        assert res_repo.returncode == 0, res_repo.stderr
        assert os.path.realpath(res_repo.stdout.strip()) == os.path.realpath(REAL_MC_GATES), res_repo.stdout


def _test_find_build_index_and_edge_cases():
    with tempfile.TemporaryDirectory(prefix="br-bi-edge-") as td:
        home = os.path.join(td, "home")
        here = os.path.join(td, "mc")
        os.makedirs(here, exist_ok=True)
        os.makedirs(home, exist_ok=True)

        # 1. Isolated env without PATH does NOT leak host process PATH.
        try:
            br._find_build_index(here=here, env={}, home=home)
            raise AssertionError("expected FileNotFoundError when no build-index.py exists")
        except FileNotFoundError as exc:
            assert "build-index.py not found; searched:" in str(exc), str(exc)

        # 2. Directory named `mc` at ~/.local/bin/mc is ignored (must be a regular file).
        os.makedirs(os.path.join(home, ".local", "bin", "mc"), exist_ok=True)
        repo_rel = os.path.join(home, "myrepo")
        repo_bi = _touch(os.path.join(repo_rel, "kit", "dashboard", "build-index.py"))
        # Tilde expansion in OMP_BOT_REPO resolves against `home`.
        got = br._find_build_index(here=here, env={"OMP_BOT_REPO": "~/myrepo"}, home=home)
        assert got == repo_bi, (got, repo_bi)

        # 3. `mc` on env PATH resolves through symlink to sibling ../dashboard/build-index.py.
        mc_rel = os.path.join(td, "rel")
        mc_cli = _touch(os.path.join(mc_rel, "kit", "bin", "mc"), "#!/bin/sh\n")
        os.chmod(mc_cli, 0o755)
        rel_bi = _touch(os.path.join(mc_rel, "kit", "dashboard", "build-index.py"))
        path_dir = os.path.join(td, "pathbin")
        os.makedirs(path_dir, exist_ok=True)
        os.symlink(mc_cli, os.path.join(path_dir, "mc"))
        got = br._find_build_index(here=here, env={"PATH": path_dir, "OMP_BOT_REPO": "~/myrepo"}, home=home)
        assert got == rel_bi, (got, rel_bi)

        # 4. BOT_INSTALL_DIR with ~ expansion beats PATH `mc` and OMP_BOT_REPO.
        live_bi = _touch(os.path.join(home, "live", "current", "kit", "dashboard", "build-index.py"))
        got = br._find_build_index(
            here=here,
            env={"BOT_INSTALL_DIR": "~/live", "PATH": path_dir, "OMP_BOT_REPO": "~/myrepo"},
            home=home,
        )
        assert got == live_bi, (got, live_bi)

        # 5. Dangling sibling symlink in `here` is skipped in favor of live release.
        os.symlink(os.path.join(td, "missing.py"), os.path.join(here, "build-index.py"))
        got = br._find_build_index(here=here, env={"BOT_INSTALL_DIR": "~/live"}, home=home)
        assert got == live_bi, (got, live_bi)

        # 6. Symlinked `here` dir resolves realpath before checking sibling ../bin/mc_gates.py.
        real_kit = os.path.join(td, "realkit")
        real_dash = os.path.join(real_kit, "dashboard")
        os.makedirs(real_dash, exist_ok=True)
        real_fg = _touch(os.path.join(real_kit, "bin", "mc_gates.py"))
        linked_dash = os.path.join(td, "linked-dash")
        os.symlink(real_dash, linked_dash)
        got = br._find_mc_gates(here=linked_dash, env={}, home=home)
        assert got == real_fg, (got, real_fg)


def _run_standalone_build_index(home, local_bin, bot_install):
    """Import a solo build-running.py copy; print _find_build_index() or FAIL (the decoy raises SystemExit)."""
    with tempfile.TemporaryDirectory(prefix="br-fg-solo-") as td:
        solo = os.path.join(td, "build-running.py")
        shutil.copy2(BUILD_RUNNING, solo)
        res = subprocess.run(
            [sys.executable, "-B", "-c",
             "import importlib.util, sys; spec = importlib.util.spec_from_file_location('br_copy', sys.argv[1]); "
             "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); print(m._find_build_index())",
             solo],
            env={"HOME": home, "OMP_KIT_ENV": os.path.join(home, "no-such-kit.env"), "PATH": local_bin,
                 "BOT_INSTALL_DIR": bot_install, "PYTHONDONTWRITEBYTECODE": "1"},
            capture_output=True,
            text=True,
        )
    return res


def _test_standalone_build_index_ignores_local_dashboard():
    """PR #240 review: a plain ~/.local/bin/mc plus a decoy ~/.local/dashboard/build-index.py.

    Root cause of the review finding: this case never reached the bin-dir candidates, because the sibling
    build-index copy from the case above was still present. A solo copy with no siblings does reach them.
    The test proves it is sensitive: with the guard removed, the decoy is picked, so this shape reaches it.
    """
    with tempfile.TemporaryDirectory(prefix="br-fg-guard-") as td:
        home = os.path.join(td, "home")
        local_bin = os.path.join(home, ".local", "bin")
        os.makedirs(local_bin, exist_ok=True)
        with open(os.path.join(local_bin, "mc"), "w") as fh:
            fh.write("#!/bin/sh\n")
        decoy = _touch(os.path.join(home, ".local", "dashboard", "build-index.py"), "raise SystemExit('DECOY')\n")

        with open(BUILD_RUNNING) as fh:
            src = fh.read()
        start = src.index("    for bin_dir in _iter_mc_bin_dirs(home, which):")
        with open(os.path.join(td, "no-guard-build-running.py"), "w") as fh:
            fh.write(src[:start] + "    for bin_dir in _iter_mc_bin_dirs(home, which):\n" + src[src.index("        candidates.append(", start):])
        solo = os.path.join(td, "build-running.py")
        shutil.copy2(os.path.join(td, "no-guard-build-running.py"), solo)
        res_noguard = subprocess.run(
            [sys.executable, "-B", "-c",
             "import importlib.util, sys; spec = importlib.util.spec_from_file_location('br_copy', sys.argv[1]); "
             "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); print(m._find_build_index())",
             solo],
            env={"HOME": home, "OMP_KIT_ENV": os.path.join(home, "no-such-kit.env"), "PATH": local_bin,
                 "BOT_INSTALL_DIR": "", "PYTHONDONTWRITEBYTECODE": "1"},
            capture_output=True,
            text=True,
        )
        assert res_noguard.returncode != 0 and "DECOY" in res_noguard.stderr, (res_noguard.returncode, res_noguard.stdout, res_noguard.stderr[-300:])
        res = _run_standalone_build_index(home, local_bin, "")
        # Guarded code: the decoy is never chosen; the result is either the decoy path (guarded pre-check) or a clean
        # "not found", and in no case is the decoy executed.
        assert "DECOY" not in res.stderr and "DECOY" not in res.stdout, (res.returncode, res.stdout, res.stderr[-300:])


_test_precedence()
_test_standalone_build_index_ignores_local_dashboard()
_test_plain_copy_subprocess()
_test_find_build_index_and_edge_cases()
print("build-running mc_gates fallback tests: ok")
