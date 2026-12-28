#!/usr/bin/env python3
"""boat-image-build against a fake `boat` (card mc-boat-image-old-git-bun).

The script runs for real. The fake keeps the saved images in a JSON file and records every call, so the tests can ask
which VM ran a script and which VM was saved. No network, no Boat account."""

import fcntl
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import signal
import subprocess
import sys
import tempfile
import unittest
import zipfile

HERE = os.path.dirname(os.path.realpath(__file__))
SCRIPT = os.path.join(HERE, "boat-image-build")
_loader = importlib.machinery.SourceFileLoader("boat_image_build", SCRIPT)
img = importlib.util.module_from_spec(importlib.util.spec_from_loader(_loader.name, _loader))
_loader.exec_module(img)

FAKE_BOAT = r'''#!/usr/bin/env python3
import json, os, sys, time
state_path = os.environ["FAKE_STATE"]
s = json.load(open(state_path))
a = sys.argv[1:]
stdin = sys.stdin.buffer.read() if a[0] == "ssh" else b""
script = stdin.decode("utf-8", "replace") if a[-2:] == ["bash", "-s"] else ""
call = {"args": a, "script": script}
s["calls"].append(call)
rc, out = 0, ""

def fails(kind, name):
    """`fail` holds "<kind>:<name>" or "<kind>:<name>#<n>" (only the n-th time)."""
    key = f"{kind}:{name}"
    s["seen"][key] = s["seen"].get(key, 0) + 1
    return key in s["fail"] or f"{key}#{s['seen'][key]}" in s["fail"]

if a[0] == "new":
    vm = f"bx_{len(s['vms']) + 1}"
    src = a[a.index("--from") + 1] if "--from" in a else None
    s["vms"][vm] = {"role": a[a.index("--name") + 1].replace("boat-image-", ""), "from": src}
    out = json.dumps({"event": "ready", "id": vm})
elif a[0] == "ssh":
    vm = s["vms"][a[1]]
    if "BOAT_IMAGE_OK" in script:
        if s["kill"] and vm["from"] == "omp-base-v1":
            with open(state_path, "w") as f:
                json.dump(s, f)  # the script ends this process when the signal arrives
            os.kill(os.getppid(), s["kill"])
            time.sleep(30)
        if fails("check", vm["from"]):
            rc = 4
        else:
            out = "" if s["silent"] else "BOAT_IMAGE_OK"
    elif script and fails("script", vm["role"]):
        rc = 1
elif a[0] == "snapshot":
    vm, name = a[-2:]
    if s["kill_again"] and s["seen"].get("save:omp-base-v1"):
        os.kill(os.getppid(), s["kill"])
        time.sleep(0.3)
    if fails("save", name) or (s["fail_kept"] and "-prev-" in name):
        rc = 1
    else:
        s["next_id"] += 1
        if not s["stale"]:
            s["named"][name] = f"snap{s['next_id']}"
        s["saves"].append([vm, name])
elif a == ["--json", "snapshots"]:
    out = json.dumps({"named": [{"name": n, "snapshotId": i, "status": "ready"} for n, i in s["named"].items()],
                      "namedAllowance": {"free": s["free"]}})
elif a[:3] == ["--json", "snapshot", "tree"]:
    name = next(n for n, i in s["named"].items() if i == a[3])
    out = json.dumps({"entries": [{"path": ".local/bin/bun"}, {"path": ".agents/skills/a.md", "size": 5},
                                 {"path": ".omp/agent/sessions/x", "size": len(name)}]
                      + ([] if name in s["partial"] else [{"path": ".omp/agent/config.yml", "size": 9}])
                      + ([{"path": "__system__/var/lib/dpkg/status"}] if name in s["dirty"] else [])})
elif a[0] == "delete":
    s["deleted"].append(a[-1])
    if s["kill_again"]:
        os.kill(os.getppid(), s["kill"])
        time.sleep(0.3)
    if fails("delete", s["vms"][a[-1]]["role"]):
        rc = 1
else:
    rc, out = 9, f"unknown call {a}"
json.dump(s, open(state_path, "w"))
print(out)
sys.exit(rc)
'''


class BoatImageBuild(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.dir = td.name
        self.state = os.path.join(td.name, "state.json")
        self.boat = os.path.join(td.name, "boat")
        self.omp = os.path.join(td.name, "omp")
        for path, text in ((self.boat, FAKE_BOAT), (self.omp, "#!/bin/sh\necho omp/19.8.14\n")):
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
            os.chmod(path, 0o755)

    def run_it(self, *args, fail=(), fail_kept=False, dirty=(), partial=(), stale=False, silent=False, kill=0, kill_again=False, closed_stdout=False,
                named=("omp-base-v1", "omp-base-next"), free=10):
        s = {"calls": [], "vms": {}, "saves": [], "deleted": [], "seen": {}, "next_id": 0, "free": free,
             "named": {n: f"old-{n}" for n in named}, "fail": list(fail), "dirty": list(dirty), "fail_kept": fail_kept,
             "partial": list(partial), "stale": stale, "silent": silent, "kill": kill, "kill_again": kill_again}
        with open(self.state, "w", encoding="utf-8") as f:
            json.dump(s, f)
        out = subprocess.PIPE
        if closed_stdout:
            r, out = os.pipe()
            os.close(r)
            self.addCleanup(os.close, out)
        p = subprocess.run([sys.executable, SCRIPT, *args], stdout=out, stderr=subprocess.PIPE, text=True, timeout=60,
                           env=dict(os.environ, FAKE_STATE=self.state, MC_BOAT_BIN=self.boat,
                                    MC_BOAT_OMP_BIN=self.omp, TMPDIR=self.dir, MC_BOAT_SNAPSHOT="some-other-image"))
        with open(self.state, encoding="utf-8") as f:
            s = json.load(f)
        s["rc"], s["err"], s["out"] = p.returncode, p.stderr, p.stdout
        # True for every run: all VMs are deleted, none gets the account's secrets, each has an end time.
        self.assertEqual(sorted(s["deleted"]), sorted(s["vms"]), p.stderr)
        for c in s["calls"]:
            if c["args"][0] == "new":
                self.assertIn("--no-env", c["args"])
                self.assertIn("--ttl", c["args"])
        # No VM that used apt-get is ever saved.
        saved = {vm for vm, _ in s["saves"]}
        apt = {c["args"][1] for c in s["calls"] if "apt-get" in c["script"]}
        self.assertFalse(saved & apt)
        return s

    def roles(self, s):
        return [(s["vms"][vm]["role"], name) for vm, name in s["saves"]]

    def test_build_saves_only_the_next_image(self):
        s = self.run_it("build", named=("omp-base-v1",))
        self.assertEqual(s["rc"], 0, s["err"])
        self.assertEqual(self.roles(s), [("new", "omp-base-next")])
        self.assertEqual({v["role"]: v["from"] for v in s["vms"].values()},
                         {"source": "omp-base-v1", "compile": None, "new": None, "check": "omp-base-next"})

    def test_build_fills_the_new_vm_before_the_save(self):
        s = self.run_it("build")
        vm = s["saves"][0][0]
        steps = [c["args"][3:] if c["args"][0] == "ssh" else ["save"] for c in s["calls"]
                 if vm in c["args"] and c["args"][0] != "delete"]
        scripts = [c["script"] for c in s["calls"] if c["args"][:2] == ["ssh", vm] and c["script"]]
        self.assertEqual([a[0] for a in steps], ["tar", "tar", "bash", "bash", "bash", "save"])
        self.assertEqual(scripts[0], img.install_tools_script())
        self.assertIn("TARGET_VER=19.8.14", scripts[1])
        self.assertEqual(scripts[2], img.login_check_script())
        packed = next(c["script"] for c in s["calls"] if "image-part.tgz" in c["script"])
        for path in img.HOME_PATHS:
            self.assertIn(f" {path}", packed)
        for path in img.HOME_EXCLUDES:
            self.assertIn(f"--exclude={path}", packed)

    def test_image_never_takes_shell_files_or_the_login_database(self):
        got = img.home_files({p: 1 for p in (
            ".bashrc", ".profile", ".ssh/id", ".omp/agent/agent.db", ".omp/agent/agent.db-wal", ".omp/agent/sessions/a",
            ".local/share/mise/downloads/x", ".local/bin/other", ".omp/agent/config.yml", ".agents/skills/a/b.md",
            ".local/bin/op")})
        self.assertEqual(sorted(got), [".agents/skills/a/b.md", ".local/bin/op", ".omp/agent/config.yml"])

    def test_incomplete_copy_is_found(self):
        s = self.run_it("build", partial=["omp-base-next"])
        self.assertEqual(s["rc"], 1)
        self.assertIn(".omp/agent/config.yml", s["err"])
        s = self.run_it("promote", partial=["omp-base-v1"])  # the replaced image lost a file
        self.assertEqual((s["rc"], self.roles(s)[-1]), (1, ("previous", "omp-base-v1")))

    def test_promote_refuses_the_image_of_a_failed_build(self):
        s = self.run_it("promote", partial=["omp-base-next"])
        self.assertEqual((s["rc"], s["saves"], s["vms"]), (1, [], {}))

    def test_stop_signal_after_the_replacement_restores_the_old_image(self):
        for sig in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(sig=sig):
                s = self.run_it("promote", kill=int(sig))
                self.assertEqual((s["rc"], self.roles(s)[-1]), (128 + sig, ("previous", "omp-base-v1")))

    def test_closed_terminal_does_not_stop_the_restore(self):
        s = self.run_it("promote", fail=["check:omp-base-v1"], closed_stdout=True)
        self.assertEqual(self.roles(s)[-1], ("previous", "omp-base-v1"))

    def test_second_stop_signal_does_not_stop_the_restore_or_the_deletes(self):
        s = self.run_it("promote", kill=int(signal.SIGTERM), kill_again=True)
        self.assertEqual(self.roles(s)[-1], ("previous", "omp-base-v1"))

    def test_save_without_a_new_image_or_a_silent_check_is_a_failure(self):
        for kw in ({"stale": True}, {"silent": True}):
            with self.subTest(**kw):
                self.assertEqual(self.run_it("build", **kw)["rc"], 1)

    def test_second_run_is_refused(self):
        with open(os.path.join(self.dir, f"boat-image-build-{os.getuid()}.lock"), "w") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            s = self.run_it("build")
        self.assertEqual((s["rc"], s["calls"]), (1, []))

    def bash(self, script, home, **env):
        return subprocess.run(["bash", "-s"], input=script, capture_output=True, text=True, timeout=30,
                              env={"HOME": home, "PATH": os.environ["PATH"], **env})

    def test_login_check_script_stops_on_each_login_file(self):
        self.assertEqual(self.bash(img.login_check_script(), self.dir).returncode, 0)
        for path in (".config/gh/hosts.yml", ".git-credentials", ".netrc", ".omp/agent/agent.db", ".gemini",
                     ".claude/.credentials.json", ".aws/credentials"):
            with self.subTest(path=path), tempfile.TemporaryDirectory() as home:
                os.makedirs(os.path.dirname(os.path.join(home, path)), exist_ok=True)
                open(os.path.join(home, path), "w").close()
                p = self.bash(img.login_check_script(), home)
                self.assertEqual(p.returncode, 3)
                self.assertIn(path, p.stderr)

    def test_download_with_a_wrong_hash_is_not_installed(self):
        bin_dir, home = os.path.join(self.dir, "bin"), os.path.join(self.dir, "home")
        os.makedirs(os.path.join(home, ".local/opt/git/bin"))
        os.makedirs(bin_dir)
        open(os.path.join(home, ".local/opt/git/bin/git"), "w").close()
        zip_path = os.path.join(self.dir, "bun.zip")
        with zipfile.ZipFile(zip_path, "w") as z:
            z.writestr("bun-linux-x64/bun", "fake bun")
        for name, text in (("curl", f'while [ "$1" != -o ]; do shift; done; cp {zip_path} "$2"'), ("sudo", "exit 0")):
            with open(os.path.join(bin_dir, name), "w") as f:
                f.write(f"#!/bin/bash\n{text}\n")
            os.chmod(f.name, 0o755)
        env = {"PATH": f"{bin_dir}:{os.environ['PATH']}"}
        bun = os.path.join(home, ".local/bin/bun")
        script = img.install_tools_script()
        self.assertNotEqual(self.bash(script, home, **env).returncode, 0)
        self.assertFalse(os.path.exists(bun))
        p = self.bash(img.compile_git_script(), home, **env)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("git.tar.xz: FAILED", p.stdout)
        with open(zip_path, "rb") as f:
            good = script.replace(img.BUN_SHA256, hashlib.sha256(f.read()).hexdigest())
        p = self.bash(good, home, **env)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(os.path.exists(bun))
        self.assertEqual(os.readlink(os.path.join(home, ".local/bin/git")), "../opt/git/bin/git")
        with open(os.path.join(home, ".profile")) as f:
            self.assertIn(img.SHELL_LINES, f.read())

    def test_checks_cover_each_tool_version(self):
        script = img.check_script("19.8.14")
        for text in (f"git version {img.GIT_VERSION}", img.BUN_VERSION, "omp/19.8.14", "--show-ref-format", "grep -hP",
                     "apt-get check", img.login_check_script()):
            self.assertIn(text, script)
        self.assertEqual(subprocess.run(["bash", "-n"], input=script, text=True).returncode, 0)

    def test_build_stops_before_the_save_when_a_step_fails(self):
        for role in ("source", "compile", "new"):
            with self.subTest(role=role):
                s = self.run_it("build", fail=[f"script:{role}"])
                self.assertEqual((s["rc"], s["saves"]), (1, []))

    def test_promote_keeps_the_old_image_first_and_saves_a_clean_vm(self):
        s = self.run_it("promote")
        self.assertEqual(s["rc"], 0, s["err"])
        (r1, kept), (r2, target) = self.roles(s)
        self.assertEqual((r1, r2, target), ("previous", "promote", "omp-base-v1"))
        self.assertRegex(kept, r"^omp-base-v1-prev-\d{8}-\d{6}$")
        ran = {c["args"][1] for c in s["calls"] if c["args"][0] == "ssh"}
        self.assertFalse(ran & {vm for vm, _ in s["saves"]})
        self.assertIn(f"rollback {kept}", s["out"])

    def test_failed_check_before_the_replacement_changes_nothing(self):
        for kw in ({"fail": ["check:omp-base-next"]}, {"dirty": ["omp-base-next"]}, {"named": ("omp-base-v1",)}):
            with self.subTest(**kw):
                s = self.run_it("promote", **kw)
                self.assertEqual((s["rc"], s["saves"]), (1, []))

    def test_failed_check_after_the_replacement_restores_the_old_image(self):
        for kw in ({"fail": ["check:omp-base-v1"]}, {"dirty": ["omp-base-v1"]}):
            with self.subTest(**kw):
                s = self.run_it("promote", **kw)
                self.assertEqual(s["rc"], 1)
                self.assertEqual([r for r, _ in self.roles(s)], ["previous", "promote", "previous"])
                self.assertEqual(self.roles(s)[-1], ("previous", "omp-base-v1"))

    def test_failed_restore_names_the_rollback_command(self):
        s = self.run_it("promote", fail=["check:omp-base-v1", "save:omp-base-v1#2"])
        self.assertEqual(s["rc"], 1)
        self.assertRegex(s["err"], r"RESTORE FAILED.*boat-image-build rollback omp-base-v1-prev-")

    def test_no_replacement_without_a_kept_copy(self):
        s = self.run_it("promote", free=2)  # both free places are used
        self.assertEqual((s["rc"], s["saves"]), (1, []))
        self.assertIn("boat snapshot rm", s["err"])

    def test_failed_save_of_the_old_image_stops_before_the_replacement(self):
        s = self.run_it("promote", fail_kept=True)
        self.assertEqual((s["rc"], s["saves"]), (1, []))

    def test_failed_delete_does_not_stop_the_other_deletes(self):
        s = self.run_it("build", fail=["delete:source"])
        self.assertEqual(s["rc"], 0, s["err"])
        self.assertIn("WARNING", s["out"])

    def test_rollback(self):
        s = self.run_it("rollback", "omp-base-v1-prev-1", named=("omp-base-v1", "omp-base-v1-prev-1"))
        self.assertEqual(s["rc"], 0, s["err"])
        self.assertEqual(self.roles(s), [("rollback", "omp-base-v1")])
        self.assertEqual([v["from"] for v in s["vms"].values()], ["omp-base-v1-prev-1"])
        s = self.run_it("rollback", "gone")
        self.assertEqual((s["rc"], s["saves"], s["vms"]), (1, [], {}))


if __name__ == "__main__":
    unittest.main()
