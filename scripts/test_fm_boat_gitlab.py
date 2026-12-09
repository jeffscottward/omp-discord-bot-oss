#!/usr/bin/env python3
"""Tests for fm_boat_gitlab (card boat-gitlab-tunnel) against a fake GitLab HTTP server."""
from __future__ import annotations

import base64
import datetime as dt
import gzip
import http.server
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fm_boat_gitlab as g  # noqa: E402

TOKEN = "glpat-SECRETsecretSECRET123"
Z40 = "0" * 40
A40 = "a" * 40


class FakeGitLab:
    def __init__(self):
        self.calls: list[tuple[str, str, dict]] = []
        self.tokens = {7: [
            {"id": 1, "name": "fm-boat-old", "created_at": "2026-11-26T00:00:00Z"},
            {"id": 2, "name": "fm-boat-new", "created_at": "2026-11-26T00:50:00Z"},
            {"id": 3, "name": "human-token", "created_at": "2026-01-01T00:00:00Z"},
        ]}
        fake = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _reply(self, code, obj=None, raw=None):
                b = raw if raw is not None else (json.dumps(obj).encode() if obj is not None else b"")
                self.send_response(code)
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

            def _go(self, m):
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n) if n else b""
                fake.calls.append((m, self.path, dict(self.headers)))
                fake.last_body = body
                if self.path == "/api/v4/projects/7/jobs":
                    self.send_response(302)
                    self.send_header("Location", "/api/v4/users")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                p = self.path
                if p.startswith("/api/v4/projects/grp%2Fbox-e2e") and m == "GET":
                    return self._reply(200, {"id": 7})
                if p == "/api/v4/projects/7/access_tokens" and m == "POST":
                    js = json.loads(body)
                    fake.created = js
                    return self._reply(201, {"id": 99, "token": TOKEN})
                if p.startswith("/api/v4/projects/7/access_tokens?") and m == "GET":
                    return self._reply(200, fake.tokens[7])
                if p.startswith("/api/v4/projects/7/access_tokens/") and m == "DELETE":
                    return self._reply(204)
                if p == "/api/v4/projects/7" and m == "GET":
                    return self._reply(200, {"ci_config_path": ".gitlab-ci.yml@grp/ci-config", "default_branch": "main"})
                if p.startswith("/api/v4/projects/7/protected_branches"):
                    return self._reply(200, [{
                        "name": "main",
                        "allow_force_push": False,
                        "push_access_levels": [{"access_level": 40}],
                        "merge_access_levels": [{"access_level": 40}],
                    }])
                if p.startswith("/api/v4/projects/7/protected_tags"):
                    return self._reply(200, [{"name": "*", "create_access_levels": [{"access_level": 40}]}])
                if p == "/api/v4/projects/9" and m == "GET":
                    return self._reply(200, {"ci_config_path": ".gitlab-ci.yml@grp/ci-config", "default_branch": "main"})
                if p.startswith("/api/v4/projects/9/protected_branches"):
                    return self._reply(200, [{
                        "name": "main",
                        "allow_force_push": True,
                        "push_access_levels": [{"access_level": 30}],
                        "merge_access_levels": [{"access_level": 40}],
                    }])
                if p.startswith("/api/v4/projects/9/protected_tags"):
                    return self._reply(200, [{"name": "*", "create_access_levels": [{"access_level": 30}]}])
                if p == "/api/v4/projects/10" and m == "GET":
                    return self._reply(200, {"ci_config_path": ".gitlab-ci.yml@grp/ci-config", "default_branch": "main"})
                if p.startswith("/api/v4/projects/10/protected_branches"):
                    return self._reply(200, [{
                        "name": "main",
                        "allow_force_push": False,
                        "push_access_levels": [{"access_level": 0}],
                        "merge_access_levels": [{"access_level": 40}],
                    }])
                if p.startswith("/api/v4/projects/10/protected_tags"):
                    return self._reply(200, [{"name": "*", "create_access_levels": [{"access_level": 0}]}])
                if p.startswith("/api/v4/projects/7/runners") or p.startswith("/api/v4/projects/10/runners") or p.startswith("/api/v4/projects/9/runners"):
                    if "tag_list=fm-boat" not in p or "status=online" not in p or "paused=false" not in p:
                        return self._reply(400, {"error": "missing runner query params"})
                    return self._reply(200, [{"id": 2, "description": "omarchy-rig-podman-boat", "online": True, "paused": False, "active": True, "status": "online"}])
                if p.startswith("/api/v4/projects/11/runners"):
                    return self._reply(200, [{"id": 2, "description": "omarchy-rig-podman-boat", "online": True, "paused": True, "active": False, "status": "paused"}])
                if p == "/api/v4/projects/11" and m == "GET":
                    return self._reply(200, {"ci_config_path": ".gitlab-ci.yml@grp/ci-config", "default_branch": "main"})
                if p.startswith("/api/v4/projects/11/protected_branches"):
                    return self._reply(200, [{"name": "main", "allow_force_push": False, "push_access_levels": [{"access_level": 40}], "merge_access_levels": [{"access_level": 40}]}])
                if p.startswith("/api/v4/projects/11/protected_tags"):
                    return self._reply(200, [{"name": "*", "create_access_levels": [{"access_level": 40}]}])
                if p.startswith("/api/v4/projects/7/pipelines") or p == "/api/v4/version":
                    return self._reply(200, {"ok": True})
                if "/grp/box-e2e.git/" in p:
                    return self._reply(200, raw=b"git-ok")
                return self._reply(404, {})

            def do_GET(self):
                self._go("GET")

            def do_POST(self):
                self._go("POST")

            def do_DELETE(self):
                self._go("DELETE")

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def pkt(s: str) -> bytes:
    b = s.encode()
    return f"{len(b) + 4:04x}".encode() + b


class Base(unittest.TestCase):
    def setUp(self):
        self.gl = FakeGitLab()
        self.api = g.GitLabAPI(TOKEN, base=self.gl.url + "/api/v4")
        self.td = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.gl.close()
        self.td.cleanup()


class TestApi(Base):
    def test_create_scopes_and_revoke(self):
        pid = self.api.project("grp/box-e2e")["id"]
        tid, tok = self.api.create_token(pid, "fm-boat-c-s", today=dt.date(2026, 11, 26))
        self.assertEqual((tid, tok), (99, TOKEN))
        self.assertEqual(self.gl.created["scopes"], ["write_repository", "read_api"])
        self.assertEqual(self.gl.created["access_level"], 30)
        self.assertEqual(self.gl.created["expires_at"], "2026-11-28")
        self.assertTrue(self.api.revoke_token(pid, tid))
        self.assertTrue(all(h.get("Private-Token") == TOKEN for _, _, h in self.gl.calls))

    def test_security_checks_pass_and_fail(self):
        self.assertEqual(self.api.security_problems(7, "c"), [])
        self.assertEqual(self.api.security_problems(10, "c"), [])  # access_level 0 ("No one") is stricter than 40
        self.assertTrue(self.api.security_problems(8, "c"))
        weak = self.api.security_problems(9, "c")
        self.assertEqual(len(weak), 2)
        self.assertTrue(any("non-Maintainer push/merge" in w for w in weak))
        self.assertTrue(any("non-Maintainer create" in w for w in weak))
        no_runner = self.api.security_problems(11, "c")
        self.assertEqual(len(no_runner), 1)
        self.assertTrue(any("fm-boat runner" in w for w in no_runner))

class TestRedact(unittest.TestCase):
    def test_exact_base64_basic_and_pattern(self):
        s = g.redactor(TOKEN)
        basic = base64.b64encode(f"fm-boat:{TOKEN}".encode()).decode()
        out = s(f"a {TOKEN} b {base64.b64encode(TOKEN.encode()).decode()} c Basic {basic} d glpat-OTHERotherOTHER")
        self.assertNotIn(TOKEN, out)
        self.assertNotIn(basic, out)
        self.assertNotIn("glpat-OTHER", out)
        self.assertEqual(g.safe_env({"GIT_TRACE": "1", "PATH": "x", "GIT_CURL_VERBOSE": "1"}), {"PATH": "x"})


class TestLeaseSweep(Base):
    def test_lease_never_holds_token_and_sweep(self):
        ld = os.path.join(self.td.name, "leases")
        audit_p = os.path.join(self.td.name, "audit.jsonl")
        lp = g.write_lease("job1", card="c", sandbox="sb", project_id=7, token_name="fm-boat-c-sb", lease_dir=ld)
        self.assertEqual(os.stat(lp).st_mode & 0o777, 0o600)
        g.update_lease(lp, token_id=99, forward_pid=os.getpid(), forward_pid_start=g._pid_start(os.getpid()))
        with self.assertRaises(ValueError):
            g.update_lease(lp, token="x")
        self.assertTrue(g.lease_alive(json.loads(open(lp).read())))  # this process
        killed = []
        now = dt.datetime(2026, 11, 26, 1, 0, tzinfo=dt.timezone.utc).timestamp()
        out = g.sweep(self.api, lease_dir=ld, now=now, alive=lambda r: False, kill=killed.append, audit_path=audit_p)
        self.assertEqual(out["revoked"], [99])
        self.assertEqual(killed, [os.getpid()])  # start time matches; a recycled pid would not
        self.assertFalse(os.path.exists(lp))
        # fm-boat-old (60 min) revoked; fm-boat-new (10 min) and human token kept.
        self.assertEqual(out["orphans"], [1])
        self.assertNotIn(TOKEN, open(audit_p).read())

    def test_tokenless_dead_lease_kept_until_orphan_age(self):
        ld = os.path.join(self.td.name, "leases")
        lp = g.write_lease("j2", card="c", sandbox="sb", project_id=7, token_name="fm-boat-c-sb", lease_dir=ld)
        g.sweep(self.api, lease_dir=ld, alive=lambda r: False, audit_path=os.path.join(self.td.name, "a"))
        self.assertTrue(os.path.exists(lp))
        g.sweep(self.api, lease_dir=ld, alive=lambda r: False, now=time.time() + 3600, audit_path=os.path.join(self.td.name, "a"))
        self.assertFalse(os.path.exists(lp))

    def test_failed_revoke_keeps_lease(self):
        calls = []
        failed = g.teardown(stop_proxy=lambda: calls.append("p"), stop_forward=lambda: calls.append("f"),
                            revoke=lambda: False, stop_sandbox=lambda: calls.append("s"),
                            clear_lease=lambda: calls.append("L"), alert=lambda m: calls.append("A"))
        self.assertEqual(calls, ["p", "f", "s", "A"])
        self.assertEqual(failed, ["revoke"])

    def test_teardown_order_and_errors_do_not_stop_it(self):
        calls = []

        def boom():
            calls.append("p")
            raise RuntimeError("x")
        failed = g.teardown(stop_proxy=boom, stop_forward=lambda: calls.append("f"),
                            revoke=lambda: calls.append("r"), stop_sandbox=lambda: calls.append("s"),
                            clear_lease=lambda: calls.append("L"))
        self.assertEqual(calls, ["p", "f", "r", "s", "L"])
        self.assertEqual(failed, ["stop_proxy"])


class TestFallback(unittest.TestCase):
    def test_once_per_card_and_breaker(self):
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "fb.jsonl")
            self.assertTrue(g.fallback_allowed("c1", p))
            self.assertEqual(g.record_fallback("c1", "probe", p, now=1000), 1)
            self.assertFalse(g.fallback_allowed("c1", p))
            self.assertTrue(g.fallback_allowed("c2", p))
            g.record_fallback("c2", "probe", p, now=1100)
            n = g.record_fallback("c3", "probe", p, now=1200)
            self.assertTrue(g.breaker_tripped(n))
            self.assertEqual(g.record_fallback("c4", "probe", p, now=1000 + 7200), 1)
            a = os.path.join(td, "allow")
            self.assertFalse(g.allowlisted("grp/box-e2e", a))
            with open(a, "w") as f:
                f.write("*e2e*\n")
            self.assertTrue(g.allowlisted("grp/box-e2e", a))
            self.assertFalse(g.allowlisted("grp/prod", a))
            # Deny-overrides `!pattern` exclusions work regardless of line order relative to `*`.
            with open(a, "w") as f:
                f.write("# allow all except CI config repos\n!/root/fm-boat-e2e-ci/\n*\n!owner/ci-config\n!owner/CI-CONFIG\n!\n")
            self.assertTrue(g.allowlisted("owner/omp-discord-bot", a))
            self.assertFalse(g.allowlisted("owner/ci-config", a))
            self.assertFalse(g.allowlisted("/owner/ci-config", a))
            self.assertFalse(g.allowlisted("owner/ci-config/", a))
            self.assertFalse(g.allowlisted("owner/CI-CONFIG", a))
            self.assertFalse(g.allowlisted("root/fm-boat-e2e-ci", a))
            self.assertFalse(g.allowlisted(" / ", a))
            self.assertEqual(g.excluded_projects(a), ["root/fm-boat-e2e-ci", "owner/ci-config"])
            self.assertTrue(g.is_explicitly_excluded("owner/CI-CONFIG", a))
            self.assertTrue(g.is_explicitly_excluded("/owner/ci-config/", a))
            self.assertTrue(g.is_explicitly_excluded("root/fm-boat-e2e-ci", a))
            self.assertFalse(g.is_explicitly_excluded("owner/omp-discord-bot", a))
            self.assertEqual(g.excluded_projects(os.path.join(td, "missing.allow")), [])
            self.assertFalse(g.is_explicitly_excluded("owner/ci-config", os.path.join(td, "missing.allow")))

class TestProxy(Base):
    def setUp(self):
        super().setUp()
        self.px = g.GitLabProxy(project_path="grp/box-e2e", project_id=7, card="c", gitlab_token=TOKEN,
                                upstream=self.gl.url)
        self.port = self.px.start()
        self.base = f"http://127.0.0.1:{self.port}"

    def tearDown(self):
        self.px.stop()
        super().tearDown()

    def req(self, method, path, body=None, auth=True, headers=None):
        r = urllib.request.Request(self.base + path, data=body, method=method)
        if auth:
            r.add_header("Authorization", "Basic " + base64.b64encode(f"x:{self.px.secret}".encode()).decode())
        for k, v in (headers or {}).items():
            r.add_header(k, v)
        try:
            with urllib.request.urlopen(r, timeout=10) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def test_path_tricks_denied(self):
        for t in ("//other/grp/box-e2e.git/info/refs?service=git-upload-pack",
                  "/grp/x/../box-e2e.git/info/refs?service=git-upload-pack",
                  "/grp%2Fbox-e2e.git/info/refs?service=git-upload-pack",
                  "/api/v4/projects/7/../../users", "/api/v4/projects/7/pipelines/%2e%2e/x"):
            self.assertIsNotNone(self.px.check("GET", t), t)
        self.assertIsNone(self.px.check("GET", "/api/v4/projects/grp%2Fbox-e2e/pipelines"))

    def test_zip_bomb_bounded(self):
        bomb = gzip.compress(b"\0" * (64 * 1024 * 1024))
        out = g._decode_body(bomb, "gzip")
        self.assertLessEqual(len(out), g.CMD_LIMIT)

    def test_auth_required(self):
        self.assertEqual(self.req("GET", "/api/v4/version", auth=False)[0], 401)
        import socket
        t0 = time.monotonic()
        s = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        s.sendall(b"POST /grp/box-e2e.git/git-receive-pack HTTP/1.1\r\nHost: x\r\nContent-Length: 400000000\r\n\r\n")
        resp = s.recv(64)
        s.close()
        self.assertIn(b" 401 ", resp)
        self.assertLess(time.monotonic() - t0, 3)

    def test_allowlist(self):
        self.assertEqual(self.req("GET", "/api/v4/version")[0], 200)
        self.assertEqual(self.req("GET", "/api/v4/projects/7/pipelines")[0], 200)
        self.assertEqual(self.req("GET", "/grp/box-e2e.git/info/refs?service=git-upload-pack")[0], 200)
        self.assertEqual(self.req("GET", "/api/v4/users")[0], 403)
        self.assertEqual(self.req("GET", "/api/v4/projects/8/pipelines")[0], 403)
        self.assertEqual(self.req("GET", "/grp/other.git/info/refs?service=git-upload-pack")[0], 403)
        self.assertEqual(self.req("POST", "/api/v4/projects/7/pipelines", body=b"{}")[0], 403)
        self.assertEqual(self.req("GET", "/users/sign_in")[0], 403)

    def test_upstream_gets_token_vm_never_does(self):
        self.req("GET", "/grp/box-e2e.git/info/refs?service=git-upload-pack")
        self.req("GET", "/api/v4/version")
        git_call = [h for m, p, h in self.gl.calls if "box-e2e.git" in p][0]
        api_call = [h for m, p, h in self.gl.calls if p == "/api/v4/version"][0]
        self.assertEqual(git_call["Authorization"],
                         "Basic " + base64.b64encode(f"fm-boat:{TOKEN}".encode()).decode())
        self.assertEqual(api_call["Private-Token"], TOKEN)

    def test_push_ref_policy(self):
        ok = pkt(f"{Z40} {A40} refs/heads/fm-boat/c/work\0report-status") + b"0000PACK"
        st, _ = self.req("POST", "/grp/box-e2e.git/git-receive-pack", body=ok)
        self.assertEqual(st, 200)
        self.assertTrue(self.px.write_observed)
        bad = pkt(f"{Z40} {A40} refs/heads/fm-boat/c/x\0report-status") + pkt(f"{Z40} {A40} refs/heads/main") + b"0000"
        self.assertEqual(self.req("POST", "/grp/box-e2e.git/git-receive-pack", body=bad)[0], 403)
        tag = gzip.compress(pkt(f"{Z40} {A40} refs/tags/v1\0x") + b"0000")
        self.assertEqual(self.req("POST", "/grp/box-e2e.git/git-receive-pack", body=tag,
                                  headers={"Content-Encoding": "gzip"})[0], 403)
        other_card = pkt(f"{Z40} {A40} refs/heads/fm-boat/other/x\0x") + b"0000"
        self.assertEqual(self.req("POST", "/grp/box-e2e.git/git-receive-pack", body=other_card)[0], 403)

    def test_chunked_push_over_1mib(self):
        import http.client
        head = pkt(f"{Z40} {A40} refs/heads/fm-boat/c/big\0report-status") + b"0000PACK"
        body = head + os.urandom(1_500_000)
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        auth = "Basic " + base64.b64encode(f"x:{self.px.secret}".encode()).decode()
        c.request("POST", "/grp/box-e2e.git/git-receive-pack", body=iter([body[i:i + 65536] for i in range(0, len(body), 65536)]),
                  headers={"Authorization": auth, "Content-Type": "application/x-git-receive-pack-request"},
                  encode_chunked=True)
        r = c.getresponse()
        r.read()
        c.close()
        self.assertEqual(r.status, 200)
        self.assertEqual(self.gl.last_body, body)
        sent = [h for m, p, h in self.gl.calls if p.endswith("git-receive-pack")][-1]
        self.assertEqual(sent.get("Content-Length"), str(len(body)))
        self.assertNotIn("Transfer-Encoding", sent)

    def test_upstream_redirect_not_followed(self):
        st, _ = self.req("GET", "/api/v4/projects/7/jobs")
        self.assertEqual(st, 302)
        self.assertFalse(any(p == "/api/v4/users" for _, p, _ in self.gl.calls))

    def test_vm_script_has_no_token(self):
        s = g.vm_git_config_script(18080, "grp/box-e2e")
        self.assertNotIn(TOKEN, s)
        self.assertIn("insteadOf gitlab-rig:", s)
        self.assertNotIn("github", s)


class FakeProc:
    pid = 4242

    def __init__(self, alive=True):
        self.alive = alive
        self.terminated = False

    def poll(self):
        return None if self.alive and not self.terminated else 1

    def terminate(self):
        self.terminated = True

    def wait(self, timeout=None):
        return 0

    def kill(self):
        self.terminated = True


class TestSession(Base):
    def make(self, ls_rc=0, alive=True, lock_rc=0):
        self.ssh_calls = []
        self.procs = []

        def ssh(script, stdin):
            self.ssh_calls.append((script, stdin))
            if "gh auth status" in script:
                return lock_rc, ""
            return (ls_rc if "ls-remote" in script else 0), ""

        def popen(argv):
            pr = FakeProc(alive)
            self.procs.append((argv, pr))
            return pr
        return g.GitLabSession(api=self.api, project_path="grp/box-e2e", card="c", sandbox="sb1", job="c-sb1",
                               ssh=ssh, forward_cmd=lambda lp, rp: ["boat", "forward", str(lp), str(rp)], popen=popen,
                               lease_dir=os.path.join(self.td.name, "leases"),
                               audit_path=os.path.join(self.td.name, "audit.jsonl"),
                               upstream=self.gl.url, probe_timeout_s=0.5)

    def test_start_close_order_and_no_token_in_vm(self):
        s = self.make().start()
        self.assertEqual(s.repo_url, f"http://127.0.0.1:{s.proxy._srv.server_address[1]}/grp/box-e2e.git")
        for script, stdin in self.ssh_calls:
            self.assertNotIn(TOKEN, script)
            self.assertNotIn(TOKEN.encode(), stdin)
        self.assertEqual(self.ssh_calls[0][1], s.proxy.secret.encode())
        lease = json.load(open(s.lease))
        self.assertEqual((lease["token_id"], lease["forward_pid"]), (99, 4242))
        self.assertIn("forward_pid_start", lease)
        self.assertNotIn(TOKEN, json.dumps(lease))
        self.assertNotIn(TOKEN, s.scrub(f"x {TOKEN} y {s.proxy.secret}"))
        self.assertNotIn(s.proxy.secret, s.scrub(f"x {s.proxy.secret}"))
        order = []
        lease_p = s.lease
        failed = s.close(stop_sandbox=lambda: order.append("sandbox"))
        self.assertEqual(failed, [])
        self.assertTrue(self.procs[0][1].terminated)
        deletes = [p for m, p, _ in self.gl.calls if m == "DELETE"]
        self.assertEqual(deletes, ["/api/v4/projects/7/access_tokens/99"])
        self.assertEqual(order, ["sandbox"])
        self.assertFalse(os.path.exists(lease_p))

    def test_probe_failure_revokes_and_raises(self):
        s = self.make(ls_rc=1)
        with self.assertRaises(g.GitlabTunnelUnavailable):
            s.start()
        self.assertEqual(len(self.procs), 2)  # one retry on the next VM port
        self.assertIn("DELETE", [m for m, _, _ in self.gl.calls])
        self.assertEqual(os.listdir(os.path.join(self.td.name, "leases")), [])

    def test_github_lockdown_failure_falls_back(self):
        with self.assertRaises(g.GitlabTunnelUnavailable):
            self.make(lock_rc=3).start()
        self.assertIn("DELETE", [m for m, _, _ in self.gl.calls])

    def test_security_failure_mints_nothing(self):
        self.api.security_problems = lambda pid, card: ["tags are not protected (*)"]
        with self.assertRaises(g.GitlabTunnelUnavailable):
            self.make().start()
        self.assertNotIn("POST", [m for m, _, _ in self.gl.calls])

    def test_rig_fallback_once_then_failed(self):
        calls = []
        p = os.path.join(self.td.name, "fb.jsonl")
        self.assertTrue(g.rig_fallback("c", "probe", fm=lambda *a: calls.append(a), path=p))
        self.assertEqual(calls[0], ("field", "c", "boat", "off"))
        self.assertEqual(calls[1][:3], ("receipt", "c", "blocked"))
        self.assertFalse(g.rig_fallback("c", "probe", fm=lambda *a: calls.append(a), path=p))
        self.assertEqual(calls[2][:3], ("receipt", "c", "failed"))


class TestOpenMrReviewLine(unittest.TestCase):
    """Card safo-review-sha-ci-mr: the receipt's Agent review line reaches the MR description."""

    class Minter:
        def __init__(self, existing, put_status=200):
            self.calls, self.existing, self.put_status = [], existing, put_status

        def _req(self, method, path, body=None):
            self.calls.append((method, path, body))
            if "repository/branches" in path:
                return 200, [{"name": "fm-boat/c/x", "commit": {"committed_date": "2026-11-29T00:00:00Z"}}]
            if "merge_requests?state=opened" in path:
                return 200, self.existing
            if method == "GET":
                return 200, {"default_branch": "main"}
            if method == "PUT":
                return self.put_status, {}
            return 201, {"web_url": "https://gl/x/-/merge_requests/9"}

    def session(self):
        s = g.GitLabSession.__new__(g.GitLabSession)
        s.project_id, s.card = 7, "c"
        return s

    def test_review_line_from_receipt(self):
        self.assertEqual(g.review_line({"summary": "done", "evidence": f"tests ok; Agent review: {A40.upper()}; x"}),
                         f"Agent review: {A40}")
        self.assertEqual(g.review_line({"evidence": f"Agent review: {Z40}; Agent review: {A40}"}), f"Agent review: {A40}")
        self.assertEqual(g.review_line({"evidence": "Agent review: none (docs only)"}), "")
        self.assertEqual(g.review_line({"evidence": "Agent review: abc1234"}), "")
        self.assertEqual(g.review_line(None), "")

    def test_new_mr_gets_description(self):
        m = self.Minter([])
        self.session().open_mr(m, "t", review=f"Agent review: {A40}")
        post = [c for c in m.calls if c[0] == "POST"][0]
        self.assertEqual(post[2]["description"], f"Agent review: {A40}\n")
        m = self.Minter([])
        self.session().open_mr(m, "t")
        self.assertNotIn("description", [c for c in m.calls if c[0] == "POST"][0][2])

    def test_existing_mr_gets_line_appended_once(self):
        m = self.Minter([{"iid": 3, "web_url": "u", "description": "old text"}])
        self.assertEqual(self.session().open_mr(m, "t", review=f"Agent review: {A40}"), "u")
        put = [c for c in m.calls if c[0] == "PUT"][0]
        self.assertEqual(put[1], "/projects/7/merge_requests/3")
        self.assertEqual(put[2]["description"], f"old text\n\nAgent review: {A40}\n")
        # The edit starts no pipeline by itself: a new MR pipeline is started after a successful PUT only.
        self.assertIn(("POST", "/projects/7/merge_requests/3/pipelines", None), m.calls)
        m = self.Minter([{"iid": 3, "web_url": "u", "description": ""}], put_status=403)
        self.session().open_mr(m, "t", review=f"Agent review: {A40}")
        self.assertFalse([c for c in m.calls if c[0] == "POST"])
        m = self.Minter([{"iid": 3, "web_url": "u", "description": f"x\nAgent review: {A40}"}])
        self.session().open_mr(m, "t", review=f"Agent review: {A40}")
        self.assertFalse([c for c in m.calls if c[0] == "PUT"])



class TestDuplicateMrGuards(unittest.TestCase):
    """Card orphan-pr-boat-duplicate-mr-loop: Layer 2 should_open_mr & open_mr fail-closed duplicate guards."""

    class Minter:
        def __init__(self, existing, *, list_status=200, mr_states=None):
            self.calls = []
            self.existing = existing
            self.list_status = list_status
            self.mr_states = mr_states or {}

        def _req(self, method, path, body=None):
            self.calls.append((method, path, body))
            if "repository/branches" in path:
                return 200, [{"name": "fm-boat/c/work", "commit": {"committed_date": "2026-12-03T00:00:00Z"}}]
            if "merge_requests?state=opened" in path:
                return self.list_status, self.existing
            if method == "GET" and "/merge_requests/" in path:
                iid = path.rsplit("/", 1)[-1]
                return self.mr_states.get(iid, (404, {}))
            if method == "GET":
                return 200, {"default_branch": "main"}
            return 201, {"web_url": "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/243"}

    def session(self, card="c", project_path="owner/omp-discord-bot"):
        s = g.GitLabSession.__new__(g.GitLabSession)
        s.project_id, s.card, s.project_path = 7, card, project_path
        return s

    def test_should_open_mr_rules(self):
        # Cardless ad-hoc runs stay allowed even without a receipt
        self.assertEqual(g.should_open_mr("", None)[0], True)
        self.assertEqual(g.should_open_mr(None, None)[0], True)
        # orphan-pr-* cards NEVER open a new MR (even on done)
        self.assertEqual(g.should_open_mr("orphan-pr-omp-discord-bot-242", {"status": "done"})[0], False)
        self.assertEqual(g.should_open_mr("orphan-pr-omp-discord-bot-242", {"status": "blocked"})[0], False)
        # Tracked cards: only done opens an MR; both "status" and "result" keys supported
        self.assertEqual(g.should_open_mr("feat-1", {"status": "done"})[0], True)
        self.assertEqual(g.should_open_mr("feat-1", {"result": "done"})[0], True)
        for rec in (None, {}, {"status": "blocked"}, {"result": "blocked"}, {"status": "failed"}):
            self.assertEqual(g.should_open_mr("feat-1", rec)[0], False, rec)

    def test_open_mr_fails_closed_on_list_api_error(self):
        m = self.Minter([], list_status=503)
        self.assertIsNone(self.session().open_mr(m, "t"))
        self.assertFalse([c for c in m.calls if c[0] == "POST"])

    def test_open_mr_refuses_duplicate_when_existing_card_l_is_open_or_unknown(self):
        url242 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/242"
        # Existing MR !242 is still opened -> refuse to POST !243
        m = self.Minter([], mr_states={"242": (200, {"iid": 242, "state": "opened"})})
        self.assertIsNone(self.session().open_mr(m, "t", existing_mr_url=url242))
        self.assertFalse([c for c in m.calls if c[0] == "POST"])

        # Sub-path/fragment (/diffs#note_1) still parsed and blocked while opened
        m2 = self.Minter([], mr_states={"242": (200, {"iid": 242, "state": "opened"})})
        self.assertIsNone(self.session().open_mr(m2, "t", existing_mr_url=url242 + "/diffs#note_1"))
        self.assertFalse([c for c in m2.calls if c[0] == "POST"])

        # API error looking up existing MR -> fail closed
        m3 = self.Minter([], mr_states={"242": (500, {})})
        self.assertIsNone(self.session().open_mr(m3, "t", existing_mr_url=url242))
        self.assertFalse([c for c in m3.calls if c[0] == "POST"])

        # Multi-URL card.l where one is merged and one is still opened -> fail closed
        url241 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/241"
        m4 = self.Minter([], mr_states={"241": (200, {"iid": 241, "state": "merged"}), "242": (200, {"iid": 242, "state": "opened"})})
        self.assertIsNone(self.session().open_mr(m4, "t", existing_mr_url=f"{url241} {url242}"))
        self.assertFalse([c for c in m4.calls if c[0] == "POST"])

        # Another project or GitHub PR in card.l -> fail closed
        m5 = self.Minter([])
        self.assertIsNone(self.session().open_mr(m5, "t", existing_mr_url="https://omarchy-rig:8446/other/repo/-/merge_requests/9"))
        self.assertIsNone(self.session().open_mr(m5, "t", existing_mr_url="https://github.com/owner/omp-discord-bot/pull/9"))
        # Foreign GitLab host (gitlab.com) with same path/iid must fail closed even if rig-GitLab has a merged MR with that iid
        m6 = self.Minter([], mr_states={"241": (200, {"iid": 241, "state": "merged"})})
        self.assertIsNone(self.session().open_mr(m6, "t", existing_mr_url="https://gitlab.com/owner/omp-discord-bot/-/merge_requests/241"))
        self.assertFalse([c for c in m6.calls if c[0] == "POST"])
        self.assertFalse([c for c in m5.calls if c[0] == "POST"])

    def test_open_mr_allows_create_when_existing_mrs_confirmed_merged_or_closed_and_reuses_same_branch(self):
        url241 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/241"
        url242 = "https://omarchy-rig.example-tailnet.ts.net:8446/owner/omp-discord-bot/-/merge_requests/242"
        m = self.Minter([], mr_states={"241": (200, {"iid": 241, "state": "merged"}), "242": (200, {"iid": 242, "state": "closed"})})
        out = self.session().open_mr(m, "t", existing_mr_url=f"{url241} {url242}")
        self.assertTrue(out and out.endswith("/243"))

        # Same-branch opened MR is still reused even when existing_mr_url is set
        m2 = self.Minter([{"iid": 242, "web_url": url242, "description": ""}])
        self.assertEqual(self.session().open_mr(m2, "t", existing_mr_url=url242), url242)
        self.assertFalse([c for c in m2.calls if c[0] == "POST"])

if __name__ == "__main__":
    unittest.main()
