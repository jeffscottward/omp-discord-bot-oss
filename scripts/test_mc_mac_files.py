#!/usr/bin/env python3
"""Files between the rig and a Mac job (card mac-takes-file-jobs). Both ends run for real on this machine: the fake `ssh`
runs the rig command here, HOME is a scratch folder, and the "Mac" is the folder `mac`. No network, no real file."""

import glob
import io
import json
import os
import shlex
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
TOOL = os.path.join(HERE, "mc_mac_files.py")
# Made-up values, put together at run time: the public export refuses a file with a line that looks like a key or an address.
VAL, AT = "9f8e7d6c5b" * 2, "@"
KEY = "-----BEGIN OPENSSH " + "PRIVATE KEY-----\n" + "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU" * 3 + "\n"
TOKENS = ("ghp_" + "a1B2" * 9, "glpat-" + "a1B2" * 5, "AKIA" + "A1B2" * 4, "sk_live_" + "a1B2" * 6, "npm_" + "a1B2" * 9,
          "hf_" + "a1B2" * 9, "ghs_" + "a1B2" * 9, "tskey-auth-" + "a1B2" * 6, "xapp-1-" + "A1B2" * 6, "whsec_" + "a1B2" * 6, "123456789:AA" + "a1B2" * 9,
          "SG." + "a1B2" * 5 + "." + "a1B2" * 9, "xoxb-" + "12345678-" * 3, "eyJhbGciOiJI" + ".eyJzdWIiOiIx" + ".c2lnbmF0")
SECRET = {  # one file for each way to find a secret
    ".ssh/config": "Host x\n", ".config/gh/hosts.yml": "x: 1\n", ".config/google-chrome/Default/History": "x",
    ".config/vertex/other-settings": "hidden from jobs by the sandbox\n",
    ".config/app/.env": "A=1\n", ".config/app/prod.env": "A=1\n", ".config/app/server.pem": "x", ".config/app/api-token.txt": "x",
    ".config/app/cookies.txt": "x", ".omp/agent/agent.db": "x", ".config/app/note.txt": KEY,
    ".config/app/svc.json": f'{{"apiKey": "{VAL}"}}', ".config/app/db.toml": 'password = "hunter2"\n',
    ".config/app/broker.txt": "the broker-token-0123456789 is here",
    ".config/app/prod-place": f"postgresql://app:{VAL}{AT}db.example.com/prod\n", ".config/app/prod-db-url": "x",
    ".config/app/hook": "https://discord.com/api/v10/webhooks/123456/" + "abcDEF123456" * 2 + "\n", ".local/share/x/age-key.txt": "x",
    ".config/app/age": "AGE-SECRET-KEY-1" + "QPZRY9X8GF2TVDW0" * 3, ".config/app/role.json.pre-rotate": f'{{"password": "{VAL}"}}',
    ".config/app/dev.vars.before": "x", ".config/app/x.unknown": f"api_key = {VAL}\n", ".config/app/pass.ini": "DB_PASS=hunter22\n", ".config/app/run.sh": f"export API_KEY={VAL}\n",
    ".omp/run/daemon/x.log": "x", ".config/moby/chrome-profile/Default/x": "x",
    ".config/app/session-state": "opaque\n",
    ".config/app/s1.json": f'{{"secretKey": "{VAL}"}}', ".config/app/s2.toml": f'SIGNING_KEY="{VAL}"\n',
    ".config/app/b.conf": f"Authorization: Bearer {VAL}\n", ".config/app/auth.json.bak": "{}", ".npmrc.old": "x",
    ".config/app/app.json.bak-20261228": f'{{"apiKey": "{VAL}"}}',
    **{f".config/app/t{i}.txt": f"x {t} y\n" for i, t in enumerate(TOKENS)},
}
FINE = {".config/app/db.md": f"postgres://user:password{AT}db.example.com and postgres://a:b1c2d3e4{AT}localhost/x\n", "Documents/Login.swift": "let password: String\n", "Documents/db.test.ts": f"postgres://postgres:postgres{AT}db:5432/app\n",
        "Documents/env.ts": "export const token = process.env.TOKEN\n", ".config/app/go.sh": "API_KEY=$(cat x)\n",
        ".config/app/settings.json": '{"tokenLimit": 4096, "token_file": "/home/x/t", "secret": "$SECRET", "name": "x"}',
        ".config/app/.env.example": "API_KEY=\nNEXT_PUBLIC_SITE_V2=x\n", ".config/app/tokens.py": "token = os.environ['TOKEN']\npassword: str\n",
        "Documents/report.md": "# Report\nThe token count is 12345678901234.\n"}


class Files(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.td = os.path.realpath(tmp.name)
        self.home, self.mac = os.path.join(self.td, "home"), os.path.join(self.td, "mac")
        os.makedirs(self.home)
        self.write(self.td + "/bin/ssh", '#!/bin/bash\n[ -e "$FAKE_DOWN" ] && exit 255\nexec bash -c "${@: -1}"\n')
        os.chmod(self.td + "/bin/ssh", 0o755)
        self.write(self.td + "/broker", "broker-token-0123456789")
        self.env = {**os.environ, "HOME": self.home, "PATH": self.td + "/bin:" + os.environ["PATH"], "FAKE_DOWN": self.td + "/down",
                    "MC_SPAWN_STATE": self.td + "/state", "MC_MAC_BROKER_TOKEN_FILE": self.td + "/broker", "GIT_CONFIG_GLOBAL": "/dev/null",
                    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        self.profile = "off"

    def write(self, path, text):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path

    def rig(self, rel, text):
        return self.write(os.path.join(self.home, rel), text)

    def read(self, path):
        with open(path, encoding="utf-8") as f:
            return f.read()

    def run_tool(self, cmd, *args, env=None):
        r = subprocess.run([sys.executable, TOOL, cmd, "--root", self.mac, "--tool", TOOL, "--cwd", self.home, "--card", "c1",
                            "--profile", self.profile, *args], capture_output=True, text=True, env={**self.env, **(env or {})})
        self.out, self.err = r.stdout, r.stderr
        self.assertNotIn("Traceback", r.stderr)
        return r.returncode

    def copied(self):
        return {os.path.relpath(os.path.join(d, f), self.mac + self.home) for d, _, fs in os.walk(self.mac) for f in fs}

    def test_a_result_goes_back_with_its_mode_and_a_backup(self):
        src = self.rig(".config/app/run.sh", "one\n")
        os.chmod(src, 0o750)
        self.assertEqual(self.run_tool("get", "~/.config/app"), 0)
        here = self.mac + src
        self.assertEqual(self.read(here), "one\n")
        self.write(here, "two\n")
        new = self.write(self.mac + self.home + "/Documents/new.txt", "new\n")
        self.assertEqual(self.run_tool("changed"), 0)
        self.assertEqual(sorted(self.out.split()), sorted([src, new[len(self.mac):]]))
        self.assertEqual(self.run_tool("put"), 0, self.err)
        self.assertEqual((self.read(src), self.read(self.home + "/Documents/new.txt")), ("two\n", "new\n"))
        self.assertEqual(stat.S_IMODE(os.stat(src).st_mode), 0o750)
        kept = [os.path.join(d, f) for d, _, fs in os.walk(self.td + "/state/mac-files/c1/backup") for f in fs]
        self.assertEqual([self.read(p) for p in kept], ["one\n"])
        self.assertEqual(self.run_tool("changed"), 0)
        self.assertEqual(self.out, "")

    def test_a_newer_rig_file_is_never_overwritten(self):
        src = self.rig("Documents/list.md", "a\n")
        self.run_tool("get", src)
        here = self.mac + src
        self.write(here, "a\nmac\n")
        self.write(src, "a\nrig\n")
        self.assertEqual(self.run_tool("put", "~/Documents/list.md"), 3)
        self.assertEqual(self.read(src), "a\nrig\n")
        self.assertEqual(self.run_tool("get", src), 0)
        self.assertEqual((self.read(here), self.read(here + ".rig")), ("a\nmac\n", "a\nrig\n"))
        self.assertEqual(self.run_tool("put"), 3, "the job did not merge yet")
        self.assertEqual(self.read(src), "a\nrig\n")
        self.write(here, "a\nrig\nmac\n")
        os.unlink(here + ".rig")
        self.assertEqual(self.run_tool("put"), 0, self.err)
        self.assertEqual(self.read(src), "a\nrig\nmac\n")

    def test_a_new_file_does_not_replace_one_that_the_job_never_read(self):
        src = self.rig("Documents/out.txt", "rig\n")
        mine = self.write(self.td + "/work/out.txt", "mac\n")
        self.assertEqual(self.run_tool("put", mine, "--as", src), 3)
        self.assertEqual(self.read(src), "rig\n")
        self.assertEqual(self.run_tool("put", mine, "--as", "~/Documents/other.txt"), 0, self.err)
        self.assertEqual(self.read(self.home + "/Documents/other.txt"), "mac\n")

    def test_no_secret_leaves_the_rig(self):
        for rel, text in {**SECRET, **FINE}.items():
            self.rig(rel, text)
        os.chmod(self.home + "/.config/app/session-state", 0o600)
        os.symlink(self.home + "/.ssh/config", self.home + "/Documents/link.txt")
        os.symlink(self.home + "/.config/app/.env", self.home + "/Documents/settings")
        self.assertEqual(self.run_tool("get", "~/.config", "~/.ssh", "~/.omp", "~/.local/share", "~/Documents", *(f"~/{r}" for r in SECRET)), 4)
        self.assertEqual(self.copied(), set(FINE))
        for rel in (*SECRET, "Documents/link.txt", "Documents/settings"):
            self.assertIn(f"not copied: {self.home}/{rel}: ", self.err)
        for value in ("hunter2", *TOKENS):
            self.assertNotIn(value, self.out + self.err)

    def test_a_refused_result_is_kept_in_a_private_folder(self):
        self.write(self.mac + self.home + "/Documents/a.txt", TOKENS[0])
        self.assertEqual(self.run_tool("put"), 4)
        self.assertFalse(os.path.exists(self.home + "/Documents/a.txt"))
        self.assertEqual(self.run_tool("save"), 0)
        kept = self.out.strip()
        self.assertEqual(self.read(kept + self.home + "/Documents/a.txt"), TOKENS[0])
        self.assertEqual(stat.S_IMODE(os.stat(kept).st_mode), 0o700)

    def test_one_bad_file_does_not_stop_the_others(self):
        for n in ("a", "b", "c"):
            self.rig(f"Documents/d/{n}.txt", n)
        os.chmod(self.home + "/Documents/d/b.txt", 0)
        with open(os.fsencode(self.home + "/Documents/d/") + b"\xff.txt", "w") as f:
            f.write("x")
        self.assertEqual(self.run_tool("get", "~/Documents/d"), 4 if os.geteuid() else 0)
        self.assertEqual(self.read(self.mac + self.home + "/Documents/d/c.txt"), "c")
        self.assertEqual((self.run_tool("changed"), self.out), (0, ""))
        self.write(self.mac + self.home + "/Documents/d/c.txt", "new")
        self.rig("Documents/file", "x")
        self.write(self.mac + self.home + "/Documents/file/below.txt", "n")
        self.assertEqual(self.run_tool("put"), 4, self.err)
        self.assertIn("NOT written: " + self.home + "/Documents/file/below.txt", self.err)
        self.assertEqual(self.read(self.home + "/Documents/d/c.txt"), "new")

    def test_a_file_that_was_deleted_on_the_rig_can_come_back(self):
        src = self.rig("Documents/a.txt", "a\n")
        self.run_tool("get", src)
        self.write(self.mac + src, "b\n")
        os.unlink(src)
        self.assertEqual(self.run_tool("put"), 3)
        self.assertEqual(self.run_tool("get", src), 4)
        self.assertEqual(self.run_tool("put"), 0, self.err)
        self.assertEqual(self.read(src), "b\n")

    def test_backups_expire_by_their_own_age(self):
        src = self.rig("Documents/a.txt", "0")
        old = self.write(self.td + "/state/mac-files/c1/backup/1/x", "x")
        self.run_tool("get", src)
        self.write(self.mac + src, "1")
        self.assertEqual(self.run_tool("put"), 0)
        for d in ("c1", "c1/backup", "c1/backup/1"):
            os.utime(self.td + "/state/mac-files/" + d, (1, 1))
        self.write(self.mac + src, "2")
        self.assertEqual(self.run_tool("put"), 0)
        self.assertFalse(os.path.exists(old))
        self.assertEqual(len(os.listdir(self.td + "/state/mac-files/c1/backup")), 2)

    def test_a_sandbox_job_writes_only_what_its_sandbox_could(self):
        self.profile = "autogrind"
        unit, conf = self.rig(".config/systemd/user/x.service", "a\n"), self.rig(".config/omp-discord/autogrind.json", "{}")
        step = self.rig(".local/state/mc-spawn/host-steps/c1.json", "{}")
        report = self.rig("Documents/reports/r.md", "a\n")
        repo = self.home + "/Documents/reports/repo"
        tracked = self.write(repo + "/t.txt", "a\n")
        for a in (["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "x"]):
            subprocess.run(["git", "-C", repo, *a], check=True, env=self.env)
        self.run_tool("get", unit, conf, step, report, tracked)
        for p in (unit, conf, step, report, tracked):
            self.write(self.mac + p, "changed\n")
        self.assertEqual(self.run_tool("put"), 4)
        self.assertEqual([p for p in (unit, conf, step, report, tracked) if self.read(p) == "changed\n"], [report])
        self.profile = "off"
        self.assertEqual(self.run_tool("put", unit), 0, self.err)
        git = self.write(self.mac + repo + "/.git/hooks/pre-push", "x")
        self.assertEqual(self.run_tool("put", git), 4)
        self.assertEqual(self.run_tool("put", self.write(self.mac + "/etc/x", "x")), 4)

    def test_unsent_lists_a_clone_as_one_line_and_no_caches(self):
        for n in ("a.txt", "clone/.git/HEAD", "clone/x.py", ".pytest_cache/v", *(f"d/{i}" for i in range(25))):
            self.write(f"{self.td}/work/{n}", n)
        self.assertEqual(self.run_tool("unsent", self.td + "/work"), 0)
        lines = self.out.splitlines()
        self.assertEqual((lines[:3], lines[-1], len(lines)), (["a.txt", "clone/", "d/0"], "... and 7 more", 21))

    def test_unsent_files_are_kept_on_the_rig(self):
        src = self.rig("Documents/a.txt", "a\n")
        self.run_tool("get", src)
        self.assertEqual((self.run_tool("save"), self.out), (0, ""))
        self.write(self.mac + src, "b\n")
        self.write(self.td + "/down", "")
        self.assertNotEqual(self.run_tool("save"), 0)
        os.unlink(self.td + "/down")
        self.assertEqual(self.run_tool("save"), 0)
        self.assertEqual((self.read(self.out.strip() + src), self.read(src)), ("b\n", "a\n"))

    def test_a_transfer_that_breaks_off_leaves_no_folder(self):
        sys.path.insert(0, HERE)
        import mc_mac_files
        full = io.BytesIO()
        with tarfile.open(fileobj=full, mode="w") as tar:
            mc_mac_files.add_meta(tar, {"files": {"/x/a": {}, "/x/b": {}}})
            mc_mac_files.add(tar, "/x/a", io.BytesIO(b"q" * 300_000), 300_000)
            at = tar.offset  # exactly between two files
            mc_mac_files.add(tar, "/x/b", io.BytesIO(b"q" * 300_000), 300_000)
        for size, rc in ((at + 100_000, 1), (at, 1), (None, 0)):
            r = subprocess.run([sys.executable, TOOL, "store", "--card", "c9"], input=full.getvalue()[:size], capture_output=True, env=self.env)
            self.assertEqual(r.returncode, rc, r.stderr)
            kept = glob.glob(f"{self.td}/**/*unsent-*", recursive=True)
            self.assertEqual(len(kept), 1 - rc, kept)
        self.assertEqual(r.stdout.decode().strip(), kept[0])

    def test_limits(self):
        self.rig("Documents/big", "x" * 5000)
        self.rig("Documents/x", "a")
        self.assertEqual(self.run_tool("get", "~/Documents/big", env={"MC_MAC_FILES_MAX_BYTES": "4000"}), 4)
        self.assertIn("no room on the Mac", self.err)
        self.assertEqual(self.run_tool("get", "~/Documents/x", "~/Documents/none"), 4)
        self.rig("Documents/x-wal", "")
        self.assertEqual(self.run_tool("get", "~/Documents"), 4)
        self.assertNotIn("Documents/x-wal", self.copied())
        self.write(self.mac + self.home + "/Documents/x", "b")
        self.assertEqual(self.run_tool("put"), 4)
        self.assertIn("live database", self.err)

    def test_uncommitted_files_become_a_commit_without_the_secrets(self):
        repo = self.home + "/repo"
        self.write(repo + "/a.txt", "a\n")
        self.write(repo + "/gone.txt", "a\n")
        self.write(repo + "/.gitignore", "*.log\n")
        git = lambda *a: subprocess.run(["git", "-C", repo, *a], check=True, env=self.env, capture_output=True, text=True).stdout  # noqa: E731
        for a in (["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "x"]):
            git(*a)
        git("worktree", "add", "-q", "-b", "ws/x", self.home + "/repo-wt-x")
        main, repo = repo, self.home + "/repo-wt-x"
        code = f"import sys; sys.path.insert(0, {HERE!r}); import mc_mac_files, json; print(json.dumps(mc_mac_files.wip_commit({main!r}, {repo!r})))"
        wip = lambda: json.loads(subprocess.run([sys.executable, "-c", code], check=True, env=self.env, capture_output=True, text=True).stdout)  # noqa: E731
        self.assertEqual(wip(), ["", []])
        for name, text in (("a.txt", "b\n"), ("new file.txt", "n\n"), (".env", "A=1\n"), ("notes.txt", TOKENS[0]), ("x.log", "x")):
            self.write(f"{repo}/{name}", text)
        with open(os.fsencode(repo) + b"/caf\xe9.txt", "w") as f:
            f.write("c")
        os.unlink(repo + "/gone.txt")
        git("add", "new file.txt")
        self.write(repo + "/tmp.txt", "x")
        git("add", "tmp.txt")
        os.unlink(repo + "/tmp.txt")
        os.symlink("a.txt", repo + "/link")
        os.symlink(self.home, repo + "/node_modules")
        before = git("status", "--porcelain")
        sha, left = wip()
        self.assertEqual(git("show", "--format=%s", "--name-status", sha).split("\n")[2:-1], ["M\ta.txt", 'A\t"caf\\351.txt"', "D\tgone.txt", "A\tnew file.txt"])
        self.assertEqual(sorted(x.split(" ")[0] for x in left), [".env", "link", "notes.txt", "tmp.txt", "x.log"])
        self.assertEqual(left[-1], "x.log (git ignores it)")
        self.assertEqual(git("status", "--porcelain"), before)
        # a job can point its worktree at its own git settings, which run commands: then no git runs there
        subprocess.run(["git", "init", "-q", self.home + "/evil"], check=True, env=self.env)
        self.write(repo + "/.git", f"gitdir: {self.home}/evil/.git\n")
        self.assertEqual(wip()[0], "")
        self.assertIn("not trusted", wip()[1][0])


class TaskText(unittest.TestCase):
    def test_names_in_the_prompt(self):
        sys.path.insert(0, HERE)
        import mc_mac_files as m
        odd = os.fsdecode(b"caf\xe9.log")
        self.assertEqual(m.name_list(["é a.log (git ignores it)", odd, "a\nb"]), "é a.log (git ignores it), 'caf\\udce9.log', 'a\\nb'")
        m.name_list([odd]).encode()
        self.assertTrue(m.name_list([f"f{i}" for i in range(23)]).endswith("f18, f19 and 3 more"))

    def test_rig_commands_that_change_units(self):
        sys.path.insert(0, HERE)
        import mc_mac_files as m
        for ok in ("systemctl --user status restart.service", "systemctl --user -p ActiveState show x", "systemctl --user list-timers", "systemctl",
                   "bash -c 'systemctl --user is-active x; ls'", "rg systemctl scripts", "journalctl --user -u x", "ls systemctl-notes",
                   "systemd-run --user --collect -E A=b /x/restart-when-idle.sh 0a1b2c3"):
            self.assertIsNone(m.unit_change(shlex.split(ok)), ok)
        for bad in ("systemctl --user restart x", "systemctl --user try-reload-or-restart x", "systemctl reboot", "/usr/bin/systemctl --user preset x",
                    "bash -c 'cd /; systemctl --user daemon-reload; bash x/restart-when-idle.sh abc'", "systemd-run --user true", "sudo systemctl stop x",
                    "systemd-run --user bash -c 'x; /x/restart-when-idle.sh abc'", "systemd-run --user /x/restart-when-idle.sh abc other",
                    "systemctl --user -p A=b restart x"):
            self.assertIsNotNone(m.unit_change(shlex.split(bad)), bad)

    def test_a_task_that_names_a_login_file(self):
        with tempfile.TemporaryDirectory() as td:
            for rel, text in ((".config/app/a.json", f'{{"api_key": "{VAL}"}}'), (".config/ok/a.json", "{}"), (".ssh/x", ""), ("Documents/x.md", "x")):
                os.makedirs(os.path.dirname(f"{td}/{rel}"), exist_ok=True)
                with open(f"{td}/{rel}", "w", encoding="utf-8") as f:
                    f.write(text)
            code = (f"import sys, re; sys.path.insert(0, {HERE!r}); import mc_mac_files as m\n"
                    "for t in sys.argv[1:]: print(m.task_secret(t, re.compile(r'\\s*Never')))")
            texts = ["Read ~/.config/app/a.json.", "Host: rig (rig files: ~/.config/app/, Docker)", "Use $HOME/.config/app/a.json",
                     "Use the key in ~/.ssh/", "Read ~/.config/ok/ and ~/Documents/x.md, see ~/.config and ~/.config/none.env", "Never read ~/.config/app/a.json"]
            out = subprocess.run([sys.executable, "-c", code, *texts], capture_output=True, text=True, check=True, env={**os.environ, "HOME": td}).stdout
            self.assertEqual(out.splitlines(), ["~/.config/app/a.json: a setting with a key or password"] * 3
                             + ["~/.ssh: a login or browser folder"] + ["None"] * 2)


    @unittest.skipIf(os.geteuid() == 0, "root reads every folder")
    def test_a_config_folder_that_cannot_be_read_stops_no_start(self):
        with tempfile.TemporaryDirectory() as td:
            shut = td + "/.config/shut"
            os.makedirs(shut)
            os.chmod(shut, 0)
            code = f"import sys; sys.path.insert(0, {HERE!r}); import mc_mac_files as m; print(m.task_secret('Read ~/.config/shut/'))"
            try:
                out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env={**os.environ, "HOME": td})
            finally:
                os.chmod(shut, 0o700)
            self.assertEqual(out.stdout.strip(), "~/.config/shut: a folder that cannot be read", out.stderr[-300:])

    def test_login_change(self):
        sys.path.insert(0, HERE)
        import mc_mac_files as m
        refused = (
            "gh auth logout", "gh auth logout -h github.com", "env GH_REPO=a/b gh auth login", "/usr/bin/gh auth token",
            "gh auth git-credential get", "gh auth status --show-token", "gh auth status -t", "glab auth logout",
            "env -u GH_TOKEN gh auth logout", "env -i HOME=/x bash -c 'gh auth logout'", "sudo -n gh auth logout",
            "nice -n 5 gh auth refresh", "timeout -k 5 30 gh auth switch", "nohup gh auth logout", "command gh auth logout",
            "bash -lc 'cd x && HOME=/t gh auth logout || true'", "bash -c 'if gh auth status -t; then :; fi'",
            "bash -c 'timeout 5 gh auth logout'", "bash -c 'x=$(gh auth token)'", "bash -c '! gh auth logout'",
            "bash -c 'env -u GH_TOKEN gh auth logout'", "bash -c '/usr/bin/env gh auth logout'", "gh auth status -at",
            "bash -c 'HOME=\"/tmp/a b\" gh auth logout'", "bash -c 'timeout -s KILL 0.5 gh auth logout'",
            "bash -c 'if false; then :; elif gh auth logout; then :; fi'", "bash -c 'echo x | xargs gh auth logout'",
            "bash -c 'bash -c \"gh auth logout\"'", "timeout --signal KILL 5 gh auth logout", "bash -c 'gh auth logout;ls'",
            "bash -c 'echo \"$(gh auth token)\"'", "bash -c 'true\ngh auth logout\n'", "bash -e -c 'gh auth logout>/dev/null'",
            "bash -euo pipefail -c 'gh auth logout'", "bash -o pipefail -c 'gh auth token | wc -c'")
        passed = (
            "gh auth status", "gh auth status -h github.com", "gh pr create --title 'stop gh auth logout'", "gh auth", "",
            "env", "grep -rn 'gh auth login' docs", "bash -c 'grep -rn \"gh auth login\" docs'", "bash x.sh", "bash -c",
            "bash -c 'gh pr create --title \"stop gh auth logout\"'", "bash -c 'git push \"$@\"' _ 'title=stop gh auth logout'",
            "bash -c 'gh auth status; ls -t'", "bash -c 'gh auth status'", "gh pr list",
            "gh pr comment 5 --body 'Do not run `gh auth login` here'", "grep -rn '`gh auth login`' docs",
            "bash -c 'gh auth status\nls -t'", "bash -c 'gh auth status 2>&1 | sort -t:'")
        self.assertEqual([c for c in refused if not m.login_change(shlex.split(c))], [])
        for script, bad in (("# don't keep it\ngh auth logout\n# can't fail\n", True), ("cat <<E\nit's\nE\n(gh auth logout)", True),
                            ("ls # don't\ngh auth logout # can't", True), ("x=`gh auth token`", True), ("echo `gh auth status`", False),
                            ("# It's safe\ngh auth status; gh pr list", False), ("cat <<E\nit's\nE\ngh auth status\nls -t", False)):
            self.assertEqual(bool(m.login_change(["bash", "-c", script])), bad, script)
        self.assertEqual([c for c in passed if m.login_change(shlex.split(c))], [])
        start = time.process_time()
        for text in ("1 2 3 4 5\n", "NAME=some_value\n", "\n", "$(", "bash -c ", "a b "):
            m.login_change(["bash", "-c", text * (60_000 // len(text))])
        self.assertLess(time.process_time() - start, 10)


if __name__ == "__main__":
    unittest.main()
