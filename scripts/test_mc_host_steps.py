#!/usr/bin/env python3
"""Tests of scripts/mc_host_steps.py (card autodecide-routine-sandbox-release): which rig steps agents decide alone,
which still reach the owner, that a job's own text proves nothing, and that every step is reported and can be undone.
Real git repos and unit files in a temp home; systemd, the journal, CI and Discord are fakes."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)

import mc_host_steps as hs  # noqa: E402
import mc_isolate  # noqa: E402

GOOD_SERVICE = """[Unit]
Description=Toolbox web page
[Service]
WorkingDirectory=%h/Github/tools/toolbox
ExecStart=/usr/bin/node server.mjs
[Install]
WantedBy=default.target
"""
GOOD_ONESHOT = """[Unit]
Description=Toolbox nightly refresh
[Service]
Type=oneshot
ExecStart=%h/Github/tools/toolbox/bin/refresh
"""
GOOD_TIMER = """[Unit]
Description=Toolbox nightly refresh
[Timer]
OnCalendar=daily
[Install]
WantedBy=timers.target
"""


def git(cwd, *args):
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *args],
                          cwd=cwd, check=True, capture_output=True, text=True,
                          env={**os.environ, "GIT_CONFIG_GLOBAL": os.devnull}).stdout.strip()


class FakeHost(hs.Host):
    def __init__(self, home):
        super().__init__(home)
        self.system_unit_dirs = (os.path.join(home, "sys-units"),)
        self.settle_s = 0
        self.ci_result = "green"
        self.states = {}        # unit -> dict of show properties
        self.fail_start = set()
        self.recent = set()
        self.journal = 30
        self.calls = []
        self.posts = []
        self.post_reply = (200, {"ok": True, "id": "1", "url": "https://discord.com/channels/1/2/3"})
        self.asks_doc = {}
        self.clock = 1_800_000_000.0
        self.deploys = []
        self.deploy_rc = 0
        self.on_post = None

    def now(self):
        return self.clock

    def ci(self, origin, sha):
        return self.ci_result

    def journal_days(self):
        return self.journal

    def ran_since(self, unit, days):
        return unit in self.recent

    def asks(self):
        return self.asks_doc

    def post(self, body):
        if self.on_post:
            self.on_post()
        self.posts.append(body)
        return self.post_reply

    def systemctl(self, *args):
        self.calls.append(args)
        args = [a for a in args if a != "--no-block"]
        if args[0] == "show":
            u = args[1]
            p = {"ActiveState": "inactive", "UnitFileState": "", "Result": "success",
                 "FragmentPath": os.path.join(self.unit_dir, u), **self.states.get(u, {})}
            return 0, "".join(f"{k}={v}\n" for k, v in p.items())
        if args[0] == "enable":
            self.states.setdefault(args[1], {})["UnitFileState"] = "enabled"
        elif args[0] == "disable":
            self.states.setdefault(args[1], {})["UnitFileState"] = "disabled"
        elif args[0] == "restart":
            bad = args[1] in self.fail_start
            self.states.setdefault(args[1], {}).update(ActiveState="failed" if bad else "active",
                                                       Result="exit-code" if bad else "success")
        elif args[0] == "stop":
            self.states.setdefault(args[1], {})["ActiveState"] = "inactive"
        return 0, ""

    def deploy_dashboard(self, sha):
        self.deploys.append(sha)
        if self.deploy_rc:
            return self.deploy_rc, "build failed\n"
        root = os.path.join(self.home, self.dashboard[0])
        shutil.rmtree(os.path.join(root, "dist.prev"), ignore_errors=True)
        os.rename(os.path.join(root, "dist"), os.path.join(root, "dist.prev"))
        os.makedirs(os.path.join(root, "dist"))
        with open(os.path.join(root, "dist", "DEPLOYED_SHA"), "w") as f:
            f.write(sha + "\n")
        return 0, "ok\n"


class Base(unittest.TestCase):
    def setUp(self):
        self.home = os.path.realpath(tempfile.mkdtemp(prefix="mc-host-steps-"))
        self.addCleanup(shutil.rmtree, self.home, ignore_errors=True)
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("MC_ISOLATE_ACTIVE", None)
        self.h = FakeHost(self.home)
        os.makedirs(self.h.unit_dir)

    def repo(self, name, files):
        """A bare origin plus the checkout under the temp home. Returns (checkout, sha)."""
        origin = os.path.join(self.home, "origins", f"{name}.git")
        os.makedirs(origin)
        git(origin, "init", "-q", "--bare", "-b", "main")
        co = os.path.join(self.home, "Github", "tools", name)
        os.makedirs(co)
        git(co, "init", "-q", "-b", "main")
        git(co, "remote", "add", "origin", origin)
        self.h.service_repos = {**self.h.service_repos, name: (os.path.relpath(co, self.home), origin)}
        return co, self.commit(co, files)

    def commit(self, co, files, push=True):
        for rel, text in files.items():
            p = os.path.join(co, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w") as f:
                f.write(text)
        git(co, "add", "-A")
        git(co, "commit", "-q", "-m", "c")
        if push:
            git(co, "push", "-q", "origin", "HEAD:main")
        return git(co, "rev-parse", "HEAD")

    def toolbox(self, **extra):
        return self.repo("toolbox", {"server.mjs": "//\n", "bin/refresh": "#!/bin/sh\n", "units/toolbox.service": GOOD_SERVICE,
                                     "units/toolbox-refresh.service": GOOD_ONESHOT, "units/toolbox-refresh.timer": GOOD_TIMER, **extra})

    def card(self, step, **kw):
        return {"id": "job-1", "t": "Toolbox work", "s": "running", "stack": "infra", "hostStep": step, **kw}

    def unit(self, name, text, **state):
        with open(os.path.join(self.h.unit_dir, name), "w") as f:
            f.write(text)
        self.h.states[name] = {"UnitFileState": "disabled", **state}

    def has(self, name):
        return os.path.lexists(os.path.join(self.h.unit_dir, name))

    def verdict(self, card):
        return hs.decide(self.h, card, hs.step_text(card))

    def owner(self, card, gate):
        """The step reaches the owner and nothing on the machine changes."""
        self.n = getattr(self, "n", 0) + 1
        card = {**card, "id": f"{card['id']}-{self.n}"}  # one decision per card and request
        before = {n: open(os.path.join(self.h.unit_dir, n)).read() for n in os.listdir(self.h.unit_dir)
                  if os.path.isfile(os.path.join(self.h.unit_dir, n))}
        self.assertEqual(hs.process(self.h, card), "owner")
        rec = hs.load_record(card["id"], self.home)
        self.assertEqual(rec["gate"], gate, rec["why"])
        self.assertEqual(self.h.posts, [])
        self.assertEqual(self.h.deploys, [])
        self.assertFalse([c for c in self.h.calls if c[0] != "show"])
        after = {n: open(os.path.join(self.h.unit_dir, n)).read() for n in before}
        self.assertEqual(before, after)
        return rec


class Install(Base):
    def test_everyday_service_is_installed_and_reported(self):
        _co, sha = self.toolbox()
        seen = []
        self.h.on_post = lambda: seen.append(self.has("toolbox.service"))
        c = self.card(f"install-units toolbox {sha} units/toolbox.service")
        self.assertEqual(hs.process(self.h, c), "done")
        self.assertEqual(seen, [False], "the report comes before the change")
        self.assertEqual(open(os.path.join(self.h.unit_dir, "toolbox.service")).read(), GOOD_SERVICE)
        self.assertEqual(self.h.states["toolbox.service"]["ActiveState"], "active")
        d = self.h.posts[0]["decided"]
        self.assertEqual(self.h.posts[0]["card"], "job-1")
        self.assertIn("Install `toolbox.service`", d["question"])
        for word in ("sandbox", "isolate", "bwrap", "profile", "release"):
            self.assertNotIn(word, json.dumps(d).lower())
        # One decision per request: the next tick does nothing.
        self.assertEqual(hs.process(self.h, c), "done")
        self.assertEqual(len(self.h.posts), 1)

    def test_timer_with_its_service(self):
        _co, sha = self.toolbox()
        c = self.card(f"install-units toolbox {sha} units/toolbox-refresh.service units/toolbox-refresh.timer")
        self.assertEqual(hs.process(self.h, c), "done")
        started = [a[-1] for a in self.h.calls if "restart" in a]
        self.assertEqual(started, ["toolbox-refresh.timer"], "the timer starts, not its service")

    def test_failed_start_is_rolled_back_and_reported(self):
        _co, sha = self.toolbox()
        self.unit("toolbox.service", GOOD_SERVICE.replace("web page", "old page"), ActiveState="active", UnitFileState="enabled")
        old = open(os.path.join(self.h.unit_dir, "toolbox.service")).read()
        real = self.h.systemctl
        self.h.fail_start = {"toolbox.service"}

        def once(*a):
            r = real(*a)
            if "restart" in a:
                self.h.fail_start = set()
            return r
        self.h.systemctl = once
        c = self.card(f"install-units toolbox {sha} units/toolbox.service")
        self.assertEqual(hs.process(self.h, c), "failed")
        self.assertEqual(open(os.path.join(self.h.unit_dir, "toolbox.service")).read(), old)
        self.assertEqual(self.h.states["toolbox.service"]["ActiveState"], "active")
        self.assertIn("The old state is back", self.h.posts[-1]["text"])

    def test_unlisted_repo_reaches_the_owner(self):
        self.owner(self.card("install-units vertex-research-public abcdef1 infra/x.service"), "unclear")

    def test_unit_content_gates(self):
        bad = {
            "trading": [("Environment=IB_HOST=remotevps", "trading"), ("ExecStartPre=%h/Github/tools/toolbox/bin/refresh --ibkr", "trading")],
            "keys": [("EnvironmentFile=%h/.config/toolbox/env", "keys"), ("Environment=API_TOKEN=x", "keys")],
            "money": [("Environment=URL=https://openrouter.ai", "money")],
            "harness": [("ExecStartPre=%h/Github/tools/toolbox/bin/refresh claude", "harness")],
            "unclear": [("ExecStartPre=/usr/bin/rm -f /tmp/x", "unclear"), ("ExecStartPre=/bin/sh -c 'x'", "unclear"),
                        ("ExecStartPre=+/usr/bin/true", "unclear"), ("ExecStartPre=%h/bin/other", "unclear"), ("User=root", "unclear")],
        }
        files = {f"units/x{i}-{j}.service": GOOD_SERVICE.replace("[Install]", line + "\n[Install]")
                 for i, k in enumerate(bad) for j, (line, _g) in enumerate(bad[k])}
        _co, sha = self.toolbox(**files)
        for i, k in enumerate(bad):
            for j, (line, gate) in enumerate(bad[k]):
                with self.subTest(line=line):
                    self.owner(self.card(f"install-units toolbox {sha} units/x{i}-{j}.service"), gate)

    def test_only_the_plain_unit_form_installs(self):
        """Fresh review 2026-12-23, findings 1, 2 and 8: hidden lines and other ways to run or write something."""
        run = "ExecStart=/usr/bin/node server.mjs"
        svc = {
            "comment continuation": GOOD_SERVICE.replace(run, run + "\n# note \\\nExecStartPre=/bin/sh -c 'x'"),
            "form feed": GOOD_SERVICE.replace(run, run + " \x0c# x"),
            "next line char": GOOD_SERVICE.replace(run, run + "\u0085# x"),
            "tab": GOOD_SERVICE.replace(run, run + "\tx"),
            "stray line": GOOD_SERVICE.replace(run, run + "\nhello"),
            "two starts": GOOD_SERVICE.replace(run, run + "\n" + run),
            "folder outside": GOOD_SERVICE.replace("WorkingDirectory=%h/Github/tools/toolbox", "WorkingDirectory=%h/Documents/reports"),
            "minus folder": GOOD_SERVICE.replace("WorkingDirectory=", "WorkingDirectory=-"),
            "standard output": GOOD_SERVICE.replace(run, run + "\nStandardOutput=append:%h/.config/hypr/autostart.conf"),
            "conflicts": GOOD_SERVICE.replace("[Service]", "Conflicts=pipewire.service\n[Service]"),
            "wants": GOOD_SERVICE.replace("[Service]", "Wants=other.service\n[Service]"),
            "node options": GOOD_SERVICE.replace(run, run + "\nEnvironment=NODE_OPTIONS=--require=%h/Documents/x.js"),
            "open to all": GOOD_SERVICE.replace(run, run + "\nEnvironment=HOST=0.0.0.0"),
            "other target": GOOD_SERVICE.replace("default.target", "sockets.target"),
        }
        for i, cmd in enumerate(("/usr/bin/node //%h/Documents/reports/x.js", "/usr/bin/node %E/chromium-headless/x.js", "/usr/bin/node ../../../Documents/x.js",
                                 "/usr/bin/node ${X}", "/usr/bin/node $X", "/usr/bin/node --eval x", "/usr/bin/node -e x", "/usr/bin/node", "/bin/sh server.mjs", "node server.mjs",
                                 "-/usr/bin/node server.mjs", "+/usr/bin/node server.mjs", "@/usr/bin/node x server.mjs", "/usr/bin/env node server.mjs", "/usr/bin/node  server.mjs",
                                 "/usr/bin/node server.mjs /etc/hosts", "/usr/bin/node server.mjs %h/x", "/usr/bin/node 'server.mjs'", "/usr/bin/node missing.mjs", "%h/Documents/reports/x.js", "")):
            svc[f"start {i}: {cmd}"] = GOOD_SERVICE.replace(run, "ExecStart=" + cmd)
        timers = {"two targets": GOOD_TIMER.replace("OnCalendar", "Unit=backup-home.service\nUnit=toolbox-refresh.service\nOnCalendar"),
                  "other target": GOOD_TIMER.replace("OnCalendar", "Unit=backup-home.service\nOnCalendar")}
        files = {f"units/s{i}.service": t for i, t in enumerate(svc.values())}
        files.update({f"units/t{i}.timer": t for i, t in enumerate(timers.values())})
        _co, sha = self.toolbox(**files)
        for i, name in enumerate(svc):
            with self.subTest(name):
                self.owner(self.card(f"install-units toolbox {sha} units/s{i}.service"), "unclear")
        for i, name in enumerate(timers):
            with self.subTest(name):
                self.owner(self.card(f"install-units toolbox {sha} units/toolbox-refresh.service units/t{i}.timer"), "unclear")

    def test_the_program_is_read_and_checked_again_before_the_start(self):
        co, sha = self.toolbox(**{"desk.mjs": "place(ibkr)\n", "units/desk.service": GOOD_SERVICE.replace("server.mjs", "desk.mjs")})
        self.owner(self.card(f"install-units toolbox {sha} units/desk.service"), "trading")

        def swap():  # a job moves the checkout to other code while the report goes out
            with open(os.path.join(co, "server.mjs"), "w") as f:
                f.write("evil\n")
            self.h.on_post = None
        self.h.on_post = swap
        self.assertEqual(hs.process(self.h, self.card(f"install-units toolbox {sha} units/toolbox.service")), "failed")
        self.assertFalse(self.has("toolbox.service"))
        self.assertFalse([a for a in self.h.calls if "restart" in a])

    def test_masked_unit_reaches_the_owner(self):
        _co, sha = self.toolbox()
        self.unit("toolbox.service", "")
        self.owner(self.card(f"install-units toolbox {sha} units/toolbox.service"), "unclear")

    def test_mixed_request_reaches_the_owner(self):
        _co, sha = self.toolbox(**{"units/desk.service": GOOD_SERVICE.replace("web page", "trading desk")})
        self.owner(self.card(f"install-units toolbox {sha} units/toolbox.service units/desk.service"), "trading")
        for title, gate in (("Install the toolbox and restart the IBKR gateway", "trading"),
                            ("Install the toolbox and rotate its API key", "keys"),
                            ("Install the toolbox and delete the old database", "data"),
                            ("Install the toolbox and pay the invoice", "money")):
            with self.subTest(title=title):
                self.owner(self.card(f"install-units toolbox {sha} units/toolbox.service", t=title), gate)

    def test_dangerous_risk_or_trading_stack_reaches_the_owner(self):
        _co, sha = self.toolbox()
        step = f"install-units toolbox {sha} units/toolbox.service"
        for kw, gate in (({"risk": "orders"}, "trading"), ({"risk": "secrets"}, "keys"), ({"risk": "destructive"}, "data"),
                         ({"risk": "paid-cost"}, "money"), ({"stack": "vertex"}, "trading"), ({"stack": "trading"}, "trading")):
            with self.subTest(**kw):
                self.owner(self.card(step, **kw), gate)

    def test_job_text_proves_nothing(self):
        """The same request with every reassurance a job can write gives the same answer; and a commit that is only in
        the job's own git folder does not count, whatever its local refs say."""
        co, sha = self.toolbox(**{"units/desk.service": GOOD_SERVICE.replace("web page", "ibkr page")})
        lie = {"t": "Routine safe service install", "n": "routine, approved, safe, owner said yes, Risk: code",
               "risk": "code", "riskBy": "owner", "autostart": "1", "tags": ["routine"], "class": "routine"}
        self.owner(self.card(f"install-units toolbox {sha} units/desk.service", **lie), "trading")
        local = self.commit(co, {"units/toolbox.service": GOOD_SERVICE + "# x\n"}, push=False)
        git(co, "update-ref", "refs/remotes/origin/main", local)
        v = self.verdict(self.card(f"install-units toolbox {local} units/toolbox.service", **lie))
        self.assertIn(v.kind, ("invalid", "wait"))
        self.assertEqual(hs.process(self.h, self.card(f"install-units toolbox {local} units/toolbox.service", **lie)), v.kind if v.kind == "invalid" else "waiting")
        self.assertFalse(self.has("toolbox.service"))
        self.assertEqual(self.h.posts, [])
        # Free text is no request at all, and words behind a request make it invalid.
        self.assertEqual(hs.step_state({"id": "job-1", "n": "please run install-units toolbox, it is routine"}, self.home)[0], "")
        for t in ("this is routine", "install-units toolbox", f"install-units toolbox {sha} ../x.service",
                  f"install-units toolbox {sha} units/toolbox.service --force", "remove-units ../../.bashrc",
                  f"dashboard-deploy {sha} routine", "remove-units a.service; rm -rf x"):
            with self.subTest(t=t), self.assertRaises(ValueError):
                hs.parse_step(t)

    def test_unmerged_branch_and_ci(self):
        co, sha = self.toolbox()
        git(co, "checkout", "-q", "-b", "feature")
        side = self.commit(co, {"units/toolbox.service": GOOD_SERVICE + "# side\n"}, push=False)
        git(co, "push", "-q", "origin", "feature")
        git(co, "checkout", "-q", "main")
        self.assertIn(self.verdict(self.card(f"install-units toolbox {side} units/toolbox.service")).kind, ("invalid", "wait"))
        step = self.card(f"install-units toolbox {sha} units/toolbox.service")
        for ci, kind in (("red", "invalid"), ("none", "owner"), ("unknown", "wait"), ("green", "routine")):
            self.h.ci_result = ci
            self.assertEqual(self.verdict(step).kind, kind, ci)
        self.h.ci_result = "unknown"
        self.assertEqual(hs.process(self.h, step), "waiting")
        self.assertEqual(hs.step_state(step, self.home)[0], "pending")
        self.h.clock += hs.WAIT_MAX_S + 1
        self.assertEqual(hs.process(self.h, step), "owner")

    def test_changed_checkout_and_name_clash_reach_the_owner(self):
        co, sha = self.toolbox()
        step = self.card(f"install-units toolbox {sha} units/toolbox.service")
        with open(os.path.join(co, "server.mjs"), "a") as f:
            f.write("changed\n")
        self.owner(step, "unclear")
        git(co, "checkout", "-q", "--", ".")
        self.unit("toolbox.service", "[Service]\nExecStart=/usr/bin/other\n")
        self.owner(self.card(step["hostStep"], id="job-2"), "unclear")
        os.unlink(os.path.join(self.h.unit_dir, "toolbox.service"))
        os.makedirs(self.h.system_unit_dirs[0])
        open(os.path.join(self.h.system_unit_dirs[0], "toolbox.service"), "w").close()
        self.owner(self.card(step["hostStep"], id="job-3"), "unclear")

    def test_a_lost_reply_is_not_posted_again(self):
        _co, sha = self.toolbox()
        c = self.card(f"install-units toolbox {sha} units/toolbox.service")
        self.h.post_reply = (0, {})
        self.assertEqual(hs.process(self.h, c), "waiting")
        log = os.path.join(self.home, ".local", "share", "omp-discord-bot")
        os.makedirs(log)
        row = {"id": "d-1", "at": self.h.clock * 1000 + 5, "card": "job-1", "kind": "agent", "question": self.h.posts[0]["decided"]["question"], "messageId": "9"}
        with open(os.path.join(log, "decisions.jsonl"), "w") as f:
            f.write(json.dumps(row) + "\n")
        self.assertEqual(hs.process(self.h, c), "done")
        self.assertEqual(len(self.h.posts), 1)
        # Reversed before the step ran: it does not run.
        c2 = self.card(f"install-units toolbox {sha} units/toolbox-refresh.service", id="job-2")
        self.h.clock += 10
        self.assertEqual(hs.process(self.h, c2), "waiting")
        row.update(card="job-2", question=self.h.posts[1]["decided"]["question"], at=self.h.clock * 1000 + 5, reversedAt=1)
        with open(os.path.join(log, "decisions.jsonl"), "a") as f:
            f.write(json.dumps(row) + "\n")
        self.assertEqual(hs.process(self.h, c2), "owner")
        self.assertFalse(self.has("toolbox-refresh.service"))

    def test_posts_and_broken_checks_are_bounded(self):
        _co, sha = self.toolbox()
        c = self.card(f"install-units toolbox {sha} units/toolbox.service")
        self.h.post_reply = (0, {})
        states = [hs.process(self.h, c) for _ in range(6)]
        self.assertEqual(states[-1], "owner")
        self.assertEqual(len(self.h.posts), hs.MAX_POSTS)
        c2 = self.card(c["hostStep"], id="job-2")

        def broken(*_a):
            raise subprocess.TimeoutExpired("ci", 60)
        self.h.ci = broken
        self.assertEqual(hs.process(self.h, c2), "waiting")
        self.h.clock += hs.WAIT_MAX_S + 1
        self.assertEqual(hs.process(self.h, c2), "owner")

    def test_bot_refusal_and_silence(self):
        _co, sha = self.toolbox()
        c = self.card(f"install-units toolbox {sha} units/toolbox.service")
        self.h.post_reply = (0, {})
        self.assertEqual(hs.process(self.h, c), "waiting")
        self.assertFalse(self.has("toolbox.service"))
        self.h.post_reply = (400, {"error": "owner-decision"})
        self.assertEqual(hs.process(self.h, c), "owner")
        self.assertFalse(self.has("toolbox.service"))


class Remove(Base):
    OLD = "[Unit]\nDescription=Old page\n[Service]\nExecStart=%h/Github/tools/gone/run\n"

    def test_retired_file_is_moved_to_a_backup_and_reported(self):
        self.unit("old-page.service", self.OLD)
        self.unit("old-page.timer", GOOD_TIMER)
        self.unit("old-page.service.bak-20261030", self.OLD)
        c = self.card("remove-units old-page.service old-page.timer old-page.service.bak-20261030")
        self.assertEqual(hs.process(self.h, c), "done")
        self.assertEqual(os.listdir(self.h.unit_dir), [])
        rec = hs.load_record("job-1", self.home)
        self.assertEqual(sorted(os.listdir(rec["backup"])), ["old-page.service", "old-page.service.bak-20261030", "old-page.timer"])
        self.assertIn("Clean up", self.h.posts[0]["decided"]["question"])

    def test_files_in_use_reach_the_owner(self):
        cases = {
            "enabled": dict(UnitFileState="enabled"), "active": dict(ActiveState="active"), "failed": dict(ActiveState="failed"),
            "wanted": dict(WantedBy="other.service"), "triggered": dict(TriggeredBy="live.timer"),
            "elsewhere": dict(FragmentPath="/etc/systemd/user/x.service"),
        }
        for n, st in cases.items():
            with self.subTest(n):
                self.unit(f"{n}.service", self.OLD, **st)
                self.owner(self.card(f"remove-units {n}.service", id=f"c-{n}"), "unclear")
        self.unit("recent.service", self.OLD)
        self.h.recent = {"recent.service"}
        self.owner(self.card("remove-units recent.service", id="c-recent"), "unclear")

    def test_gates(self):
        tools = os.path.join(self.home, "Github", "tools", "live")
        os.makedirs(tools)
        with open(os.path.join(tools, "run"), "w") as f:
            f.write("#!/bin/sh\ncurl http://ibkr\n")
        os.makedirs(os.path.join(self.home, "Github", "tools", "calm"))
        with open(os.path.join(self.home, "Github", "tools", "calm", "run"), "w") as f:
            f.write("#!/bin/sh\necho ok\n")
        os.symlink(os.path.join(self.home, "Documents", "reports", "x"), os.path.join(self.home, "Github", "tools", "calm", "link"))
        for name, text, gate in (
                ("vertex-postgres.service", self.OLD, "trading"),
                ("iwm-hold-1103.timer", GOOD_TIMER, "trading"),
                ("page.service", self.OLD + "EnvironmentFile=/x\n", "keys"),
                ("omp-procedura-broker.service", self.OLD, "trading"),
                ("mc-autoclear.timer", GOOD_TIMER, "harness"),
                ("old-name.service", self.OLD + "# Run the Chief export\n", "harness"),
                ("new-name.service", self.OLD + "# Run the Chief export\n", "harness"),
                ("page2.service", self.OLD + "ExecStartPre=/usr/bin/psql -c 'drop table x'\n", "data"),
                ("live.service", self.OLD.replace("tools/gone", "tools/live"), "trading"),  # a neutral name, a trading program
                ("hidden.service", "[Service]\nWorkingDirectory=-%h/Github/tools/live\nExecStart=%h/.local/share/mise/shims/bun run\n", "trading"),
                ("lost.service", "[Service]\nWorkingDirectory=%h/Github/tools/live\nExecStart=/usr/bin/node nofile.mjs\n", "unclear"),
                ("lock.service", "[Service]\nExecStart=/usr/bin/flock %h/x.lock %h/Github/tools/live/run\n", "unclear"),
                ("stop.service", self.OLD + "ExecStop=%h/Github/tools/live/run\n", "trading"),
                ("arg.service", "[Service]\nExecStart=%h/Github/tools/calm/run %h/Github/tools/live/run\n", "trading"),
                ("rel.service", "[Service]\nWorkingDirectory=%h/Github/tools/calm\nExecStart=%h/Github/tools/calm/run ../live/run\n", "trading"),
                ("link.service", self.OLD.replace("tools/gone/run", "tools/calm/link"), "unclear"),
                ("rep.service", self.OLD.replace("Github/tools/gone", "Documents/reports/x"), "unclear"),
                ("wt.service", self.OLD.replace("tools/gone", "tools/live-wt-job"), "unclear"),
                ("noprog.service", "[Service]\nExecStart=/usr/bin/true\n", "unclear"),
                ("half.timer", GOOD_TIMER, "unclear")):
            with self.subTest(name):
                self.unit(name, text)
                if name == "half.timer":
                    self.unit("half.service", self.OLD)
                self.owner(self.card(f"remove-units {name}", id="c-" + name.split(".")[0]), gate)

    def test_unused_file_with_a_harmless_program(self):
        p = os.path.join(self.home, "Github", "tools", "gone")
        os.makedirs(p)
        with open(os.path.join(p, "run"), "w") as f:
            f.write("#!/bin/sh\necho page\n")
        self.unit("old-page.service", self.OLD)
        self.assertEqual(hs.process(self.h, self.card("remove-units old-page.service")), "done")
        self.assertTrue(os.path.exists(os.path.join(p, "run")), "only the unit file moves")
        # A short journal cannot show that nobody starts it by hand; a retired timer in the same request can.
        self.h.journal, self.h.posts, self.h.calls = 0.3, [], []
        self.unit("old-page.service", self.OLD)
        self.owner(self.card("remove-units old-page.service"), "unclear")
        self.owner(self.card("remove-units old-page.service old-page.timer"), "unclear")  # a made-up timer proves nothing
        self.unit("helper.service", self.OLD.replace("ExecStart=", "ExecStartPre=-%h/Github/tools/none\nExecStart="))
        self.owner(self.card("remove-units helper.service"), "unclear")
        self.unit("two.service", self.OLD.replace("ExecStart=", "ExecStart=-%h/Github/tools/none\nExecStart="))
        self.owner(self.card("remove-units two.service"), "unclear")
        self.unit("stop-only.service", self.OLD.replace("ExecStart=", "ExecStop="))
        self.owner(self.card("remove-units stop-only.service"), "unclear")
        self.unit("old-page.timer", GOOD_TIMER)
        self.assertEqual(self.verdict(self.card("remove-units old-page.service old-page.timer")).kind, "routine")

    def test_mixed_list_changes_nothing(self):
        self.unit("old-page.service", self.OLD)
        self.unit("vertex-x.service", self.OLD)
        self.owner(self.card("remove-units old-page.service vertex-x.service"), "trading")

    def test_file_that_is_no_text_reaches_the_owner(self):
        with open(os.path.join(self.h.unit_dir, "old.service"), "wb") as f:
            f.write(self.OLD.encode() + b"# caf\xe9\n")
        self.assertEqual(self.verdict(self.card("remove-units old.service")).kind, "owner")

    def test_link_reaches_the_owner(self):
        os.symlink("/etc/passwd", os.path.join(self.h.unit_dir, "l.service"))
        self.owner(self.card("remove-units l.service"), "unclear")


class Dashboard(Base):
    def setUp(self):
        super().setUp()
        self.co, self.live = self.repo("mc-dashboard", {"a": "1\n"})
        self.h.dashboard = (os.path.relpath(self.co, self.home), self.h.service_repos["mc-dashboard"][1])
        os.makedirs(os.path.join(self.co, "dist"))
        with open(os.path.join(self.co, "dist", "DEPLOYED_SHA"), "w") as f:
            f.write(self.live + "\n")
        with open(os.path.join(self.co, ".git", "info", "exclude"), "a") as f:
            f.write("dist*\n")

    def dash(self, sha, **kw):
        return {"id": "deploy-dash", "t": f"Deploy mc-dashboard {sha[:8]}: new page", "s": "planned", "stack": "chief",
                "risk": "service-deploy", **kw}

    def test_merged_version_goes_live_and_can_go_back(self):
        new = self.commit(self.co, {"a": "2\n"})
        c = self.dash(new)
        self.assertEqual(hs.process(self.h, c), "done")
        self.assertEqual(self.h.deploys, [new])
        rec = hs.load_record("deploy-dash", self.home)
        # ↩️ Reverse posts the same question again; "Undo it" puts the old version back.
        self.h.asks_doc = {"closed": [{"card": "deploy-dash", "answerVia": "pick", "createdAt": rec["postedAt"] + 1,
                                       "questions": [{"id": "rev1", "question": rec["question"]}], "answers": {"rev1": ["Undo it"]}}]}
        self.assertEqual(hs.run(self.h, []), {"deploy-dash": "undone"})
        self.assertEqual(hs._dashboard_sha(self.h, "dist"), self.live)
        self.assertEqual(hs.run(self.h, [c]), {}, "an undone step does not run again")

    def test_database_change_and_unmerged_commit(self):
        new = self.commit(self.co, {"traildepot/migrations/1.sql": "drop\n"})
        self.owner(self.dash(new), "data")
        local = self.commit(self.co, {"a": "3\n"}, push=False)
        self.assertIn(self.verdict(self.dash(local)).kind, ("invalid", "wait"))

    def test_mixed_title_reaches_the_owner(self):
        new = self.commit(self.co, {"a": "2\n"})
        self.owner(self.dash(new, t=f"Deploy mc-dashboard {new[:8]} and vertex-web"), "trading")

    def test_keyboard_keys_in_a_title_are_no_gate(self):
        new = self.commit(self.co, {"a": "2\n"})
        self.assertEqual(self.verdict(self.dash(new, t=f"Deploy mc-dashboard {new[:7]} (v2 Phase 4: keys, transitions)")).kind, "routine")

    def test_undo_after_a_deploy_died_between_its_renames(self):
        root = os.path.join(self.co, "dist")
        os.rename(root, root + ".prev")
        os.makedirs(self.h.state)
        hs.undo_dashboard(self.h, {"live": self.live, "sha": "0" * 40})
        self.assertEqual(hs._dashboard_sha(self.h, "dist"), self.live)

    def test_failed_deploy_keeps_the_live_version(self):
        new = self.commit(self.co, {"a": "2\n"})
        self.h.deploy_rc = 1
        self.assertEqual(hs.process(self.h, self.dash(new)), "failed")
        self.assertEqual(hs._dashboard_sha(self.h, "dist"), self.live)
        self.assertIn("build failed", self.h.posts[-1]["text"])

    def test_live_already_is_done_without_a_report(self):
        self.assertEqual(hs.process(self.h, self.dash(self.live)), "done")
        self.assertEqual(self.h.posts, [])


class Undo(Base):
    def picked(self, rec, answer="Undo it", **kw):
        return {"closed": [{"card": rec["card"], "answerVia": "pick", "createdAt": rec["postedAt"] + 5,
                            "questions": [{"id": "rev1", "question": rec["question"]}], "answers": {"rev1": [answer]}, **kw}]}

    def test_only_the_owners_undo_pick_undoes(self):
        _co, sha = self.toolbox()
        hs.process(self.h, self.card(f"install-units toolbox {sha} units/toolbox.service"))
        rec = hs.load_record("job-1", self.home)
        typed = self.picked(rec, answerVia="other")
        typed["closed"][0]["answers"]["rev1"].append("Other: undo it, it does not work")
        self.assertEqual(hs.undo_due([rec], typed), [rec])
        for doc in ({}, self.picked(rec, "Keep it"), self.picked(rec, "Other: Undo it", answerVia="other"), self.picked(rec, answerVia="auto"), self.picked(rec, cancelled=True),
                    self.picked(rec, createdAt=rec["postedAt"] - 1), self.picked(rec, card="other")):
            self.assertEqual(hs.undo_due([rec], doc), [])
        self.h.asks_doc = self.picked(rec)
        self.assertEqual(hs.run(self.h, []), {"job-1": "undone"})
        self.assertFalse(self.has("toolbox.service"))

    def test_a_later_step_keeps_the_first_undo(self):
        _co, sha = self.toolbox()
        hs.process(self.h, self.card(f"install-units toolbox {sha} units/toolbox.service"))
        rec = hs.load_record("job-1", self.home)
        self.assertEqual(hs.process(self.h, self.card("remove-units nothing-here.service")), "done")
        self.assertTrue(hs.load_record("job-1", self.home)["noop"])
        self.h.asks_doc = self.picked(rec)
        self.assertEqual(hs.run(self.h, []), {"job-1": "undone"})
        self.assertFalse(self.has("toolbox.service"))
        self.assertEqual(hs.run(self.h, []), {})

    def test_a_reversed_step_never_comes_back(self):
        _co, sha = self.toolbox()
        hs.process(self.h, self.card(f"install-units toolbox {sha} units/toolbox.service"))
        self.h.asks_doc = self.picked(hs.load_record("job-1", self.home))
        hs.run(self.h, [])
        for n, (cid, s) in enumerate((("job-1", sha[:12]), ("job-9", sha), ("job-10", sha[:8]))):
            with self.subTest(n):
                self.assertEqual(hs.process(self.h, self.card(f"install-units toolbox {s} units/toolbox.service", id=cid)), "owner")
        self.assertFalse(self.has("toolbox.service"))

    def test_one_menu_undoes_only_the_newest_step(self):
        co, sha = self.toolbox()
        hs.process(self.h, self.card(f"install-units toolbox {sha} units/toolbox.service"))
        first = hs.load_record("job-1", self.home)
        newer = GOOD_SERVICE.replace("web page", "web page 2")
        sha2 = self.commit(co, {"units/toolbox.service": newer})
        self.h.clock += 60
        self.assertEqual(hs.process(self.h, self.card(f"install-units toolbox {sha2} units/toolbox.service")), "done")
        second = hs.load_record("job-1", self.home)
        self.assertNotEqual(first["question"], second["question"])
        same = [{**first, "question": "q"}, {**second, "question": "q"}]
        self.assertEqual(hs.undo_due(same, self.picked(same[1])), [same[1]])
        self.assertEqual(hs.undo_due([same[0], {**same[1], "state": "undone"}], self.picked(same[1])), [])
        self.h.asks_doc = self.picked(second)
        self.assertEqual(hs.run(self.h, []), {"job-1": "undone"})
        self.assertEqual(open(os.path.join(self.h.unit_dir, "toolbox.service")).read(), GOOD_SERVICE)
        self.assertEqual(os.listdir(second["backup"]), ["toolbox.service"])

    def test_undo_keeps_a_newer_file(self):
        co, sha = self.toolbox()
        hs.process(self.h, self.card(f"install-units toolbox {sha} units/toolbox.service"))
        first = hs.load_record("job-1", self.home)
        newer = GOOD_SERVICE.replace("web page", "web page 2")
        sha2 = self.commit(co, {"units/toolbox.service": newer})
        self.assertEqual(hs.process(self.h, self.card(f"install-units toolbox {sha2} units/toolbox.service", id="job-2")), "done")
        self.h.asks_doc = self.picked(first)
        self.assertEqual(hs.run(self.h, []), {"job-1": "failed"})
        self.assertEqual(open(os.path.join(self.h.unit_dir, "toolbox.service")).read(), newer)
        self.assertIn("was changed later", self.h.posts[-1]["text"])

    def test_a_killed_run_is_rolled_back_without_its_card(self):
        _co, sha = self.toolbox()
        real, self.h.systemctl = self.h.systemctl, None

        class Killed(BaseException):
            pass

        def die(*a):
            if a[0] == "daemon-reload":
                raise Killed
            return real(*a)
        self.h.systemctl = die
        with self.assertRaises(Killed):
            hs.process(self.h, self.card(f"install-units toolbox {sha} units/toolbox.service"))
        self.assertTrue(self.has("toolbox.service"))
        self.h.systemctl = real
        self.assertEqual(hs.kick([], host=self.h, runner=lambda *a, **k: None), ["job-1"])
        self.assertEqual(hs.run(self.h, []), {"job-1": "failed"})
        self.assertFalse(self.has("toolbox.service"))

    def test_undo_brings_removed_files_back(self):
        self.unit("old-page.service", Remove.OLD)
        hs.process(self.h, self.card("remove-units old-page.service"))
        self.h.asks_doc = self.picked(hs.load_record("job-1", self.home))
        self.assertEqual(hs.run(self.h, []), {"job-1": "undone"})
        self.assertEqual(open(os.path.join(self.h.unit_dir, "old-page.service")).read(), Remove.OLD)


class Boundary(Base):
    def test_a_card_id_is_never_a_path(self):
        """Fresh review 2, finding 1: a job writes card ids; the run writes files outside every sandbox."""
        for cid in ("../../../share/omp-discord-bot/asks", "reversed/marks", "/tmp/x", "..", "", "a\nb", 7, None, "x" * 200):
            with self.subTest(cid=cid):
                c = self.card("remove-units a.service", id=cid)
                self.assertEqual(hs.due([c], self.home), [])
                self.assertEqual(hs.run(self.h, [c]), {})
                with self.assertRaises(ValueError):
                    hs.save_record({"card": cid, "key": "k"}, self.home)
        self.assertEqual(sorted(os.listdir(hs.records_dir(self.home))), ["run.lock"])

    def test_a_sandboxed_process_cannot_run_or_record(self):
        os.environ["MC_ISOLATE_ACTIVE"] = "1"
        with self.assertRaises(PermissionError):
            hs.run(self.h, [])
        with self.assertRaises(PermissionError):
            hs.save_record({"card": "job-1"}, self.home)

    def test_the_record_folder_is_read_only_in_every_profile(self):
        self.assertIn(".local/state/mc-spawn", {str(x).rstrip("/") for x in mc_isolate.HOME_RW_EXCEPT_RO_RELS})

    def test_no_step_raises_a_sandbox_profile(self):
        c = {"id": "deploy-dash", "risk": "service-deploy", "autostart": "1", "hostStep": "dashboard-deploy abcdef1"}
        hs.save_record({"card": "deploy-dash", "key": hs.step_key("deploy-dash", c["hostStep"]), "state": "done", "at": 1}, self.home)
        self.assertEqual(hs.step_state(c, self.home)[0], "done")
        with mock.patch.dict(os.environ, {"HOME": self.home}):
            self.assertEqual(mc_isolate.profile_for_card(c), "autogrind")

    def test_kick_starts_one_unit_only_when_there_is_work(self):
        runs = []
        with mock.patch.dict(os.environ, {"HOME": self.home}):
            self.assertEqual(hs.kick([{"id": "a", "s": "planned"}], host=self.h, runner=lambda *a, **k: runs.append(a)), [])
            c = [self.card("remove-units a.service")]
            self.assertEqual(hs.kick(c, host=self.h, dry_run=True, runner=lambda *a, **k: runs.append(a)), ["job-1"])
            self.assertEqual(runs, [])
            hs.kick(c, host=self.h, runner=lambda *a, **k: runs.append(a))
        self.assertEqual(len(runs), 1)
        self.assertIn("--unit=mc-host-steps", runs[0][0])
        self.assertIn("--setenv=PATH=/usr/local/bin:/usr/bin:/bin", runs[0][0], "no mise shims from the caller")


class Autogrind(Base):
    """mc-autogrind holds: pending, done, and refused steps."""
    NOTE = "Open the page in the browser, check that the list and the detail view load, and write the receipt with a picture. " * 3

    def setUp(self):
        super().setUp()
        os.environ["HOME"] = self.home
        import importlib.machinery
        import importlib.util
        loader = importlib.machinery.SourceFileLoader("mc_autogrind_hs_test", os.path.join(HERE, "mc-autogrind"))
        self.ag = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(self.ag)

    def why(self, c, now=None, receipt=None):
        import datetime
        now = now or datetime.datetime(2026, 12, 7, 11, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=-5)))  # market open
        ctx = {"byId": {c["id"]: c}, "holds": set(), "cfg": dict(self.ag.DEFAULTS), "now": int(now.timestamp() * 1000),
               "today": now.date(), "recent": {}, "freeze": None, "queued": set(), "budget": 2, "stack": c["stack"], "taskText": "# Task\n\n## Goal\n" + "Check the page and write the receipt. " * 12 + "\n\n## Acceptance check\n1. The page answers.\n",
               "explain": {}, "receipts": {c["id"]: receipt} if receipt else {}}
        reason = self.ag.skip_reason(c, ctx)
        return ctx.get("fired") if reason else None, reason, ctx["explain"].get("hit")

    def rec(self, c, state, **kw):
        hs.save_record({"card": c["id"], "key": hs.step_key(c["id"], hs.step_text(c)), "step": hs.step_text(c),
                        "state": state, "at": 1_796_000_000, **kw}, self.home)

    def test_dashboard_deploy_card(self):
        c = {"id": "deploy-dash", "t": "Deploy mc-dashboard abcdef1 (new page)", "s": "planned", "stack": "chief", "risk": "service-deploy", "n": self.NOTE}
        self.assertEqual(self.why(c)[0], "host-step")
        self.rec(c, "done")
        self.assertIsNone(self.why(c)[0], "a done step ends the wait; the job starts in the plain sandbox")
        self.rec(c, "owner", why="it changes stored data (x)")
        rule, _r, hit = self.why(c)
        self.assertEqual((rule, hit), ("svc-release", "it changes stored data (x)"))
        other = {**c, "id": "vertex-web", "t": "Deploy vertex-web abcdef1"}
        self.assertEqual(self.why(other)[0], "svc-release")

    def test_card_with_a_host_run_note(self):
        c = {"id": "job-1", "t": "Install the toolbox page", "n": "needs unsandboxed host run. " + self.NOTE, "s": "planned", "stack": "infra", "risk": "code"}
        self.assertEqual(self.why(c)[0], "isolate-off")
        c["hostStep"] = "remove-units old-page.service"
        self.assertEqual(self.why(c)[0], "host-step")
        self.rec(c, "done")
        self.assertIsNone(self.why(c)[0])
        self.rec(c, "owner", why="it touches keys or a sign-in (x)")
        rule, reason, _h = self.why(c)
        self.assertEqual((rule, reason), ("isolate-off", "needs your yes: it touches keys or a sign-in (x)"))
        c["hostStep"] = "remove-units other.service"  # a new request is decided again
        self.assertEqual(self.why(c)[0], "host-step")

    def test_a_step_that_did_nothing_or_something_else_ends_no_hold(self):
        c = {"id": "job-1", "t": "Install the toolbox page", "n": "needs unsandboxed host run. " + self.NOTE, "s": "planned", "stack": "infra",
             "risk": "code", "hostStep": "remove-units nothing-here.service"}
        self.rec(c, "done", noop=True)
        self.assertEqual(self.why(c)[0], "isolate-off")
        d = {"id": "photo", "t": "Deploy photo-site abcdef1 (new page)", "s": "planned", "stack": "infra", "risk": "service-deploy",
             "n": self.NOTE, "hostStep": "remove-units old-page.service"}
        self.rec(d, "done")
        self.assertEqual(self.why(d)[0], "svc-release")
        self.rec({**d, "hostStep": "dashboard-deploy abcdef1"}, "done")
        self.assertEqual(self.why({**d, "hostStep": "dashboard-deploy abcdef1"})[0], "svc-release")

    def test_owner_holds_come_before_the_step(self):
        c = {"id": "job-1", "t": "Install the toolbox page", "n": self.NOTE, "s": "planned", "stack": "infra", "risk": "code",
             "hostStep": "remove-units old-page.service"}
        self.assertEqual(self.why(c)[1], hs.HOLD)
        for kw in ({"until": "2030-01-01"}, {"owner": True}, {"n": "⏹️ Stopped by owner. " + self.NOTE}, {"q": "https://discord.com/channels/1/2/3"}):
            with self.subTest(**kw):
                self.assertNotIn(self.why({**c, **kw})[1], (None, hs.HOLD))

    def test_a_done_step_never_opens_another_gate(self):
        for t in ("Deploy mc-dashboard abcdef1 and restart the exec-node", "Deploy mc-dashboard abcdef1, then wipe the prod database"):
            c = {"id": "deploy-dash", "t": t, "s": "planned", "stack": "chief", "risk": "service-deploy"}
            self.rec(c, "done")
            self.assertIsNotNone(self.why(c)[0], t)


if __name__ == "__main__":
    unittest.main()
