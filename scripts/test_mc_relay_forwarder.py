#!/usr/bin/env python3
"""Tests for mc_relay_forwarder (card sandbox-relay-port-stale). The whole chain with a sandbox is in test_mc_isolate."""

from __future__ import annotations

import contextlib
import errno
import io
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mc_netns  # noqa: E402
import mc_relay_forwarder as rf  # noqa: E402

# Started as `<dir>/omp browser-relay native-host`: Python runs the file `browser-relay` of its folder. Each connection
# can carry more than one request, like the real relay; every request line goes to stdout.
FAKE_RELAY = r'''
import os, socket, threading
srv = socket.create_server(("127.0.0.1", int(os.environ.get("RELAY_PORT", "0"))))
print(srv.getsockname()[1], flush=True)
def serve(c):
    buf = b""
    while True:
        while b"\r\n\r\n" not in buf:
            d = c.recv(4096)
            if not d: return c.close()
            buf += d
        head, _, buf = buf.partition(b"\r\n\r\n")
        print(head.split(b"\r\n")[0].decode(), flush=True)
        if b"\r\nUpgrade: websocket" in head:
            c.sendall(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")
            while d := c.recv(4096): c.sendall(b"echo:" + d)
            return c.close()
        ok = head.startswith(b"GET /json")
        body = os.environ["RELAY_NAME"].encode() if ok else b"no"
        c.sendall(b"HTTP/1.1 %s\r\nContent-Length: %d\r\n\r\n" % (b"200 OK" if ok else b"426 Upgrade Required", len(body)) + body)
        if b"\r\nConnection: close" in head: return c.close()
while True:
    threading.Thread(target=serve, args=(srv.accept()[0],), daemon=True).start()
'''


class FakeRelay:
    """A process that passes the relay check, with its endpoint file in `home`."""

    def __init__(self, home: str, name: str = "relay", *, program: str = "omp", args: tuple[str, ...] = ()) -> None:
        self.dir = tempfile.mkdtemp(prefix="mc-fake-relay-")
        with open(os.path.join(self.dir, "browser-relay"), "w", encoding="utf-8") as f:
            f.write(FAKE_RELAY)
        env = {**os.environ, "RELAY_NAME": name, "PYTHONHOME": sys.base_prefix}
        self.proc = subprocess.Popen([os.path.join(self.dir, program), *(args or ("browser-relay", "native-host"))],
                                     executable=sys.executable, cwd=self.dir, env=env, stdout=subprocess.PIPE, text=True)
        assert self.proc.stdout is not None
        self.port = int(self.proc.stdout.readline())
        self.endpoint = add_endpoint(home, self.proc.pid, self.port)

    def kill(self) -> list[str]:
        """Stop the process; its endpoint file stays, as after a crash. Returns the request lines it got."""
        if self.proc.returncode is not None:
            return []
        self.proc.kill()
        out, _ = self.proc.communicate()
        shutil.rmtree(self.dir, ignore_errors=True)
        return out.splitlines()


def add_endpoint(home: str, pid: int | str, port: int | str) -> str:
    d = os.path.join(home, rf.RELAY_ENDPOINTS_REL)
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, f"{pid}-{port}")
    with open(path, "w", encoding="ascii"):
        pass
    now = time.time_ns()  # the kernel clock of new files is coarse: two files in one tick would tie
    os.utime(path, ns=(now, now))
    return path


def dead_pid() -> int:
    p = subprocess.Popen(["true"])
    p.wait()
    return p.pid


WS_HEAD = (b"GET /cdp?claim=AB12 HTTP/1.1\r\nHost: 127.0.0.1:9\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           b"Sec-WebSocket-Key: a2V5\r\nSec-WebSocket-Version: 13\r\n\r\n")
JSON_HEAD = b"GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\n"


class RelayCase(unittest.TestCase):
    def setUp(self) -> None:
        self.home = tempfile.mkdtemp(prefix="mc-relay-home-")
        self.addCleanup(shutil.rmtree, self.home, True)

    def relay(self, name: str = "relay", **kw) -> FakeRelay:
        r = FakeRelay(self.home, name, **kw)
        self.addCleanup(r.kill)
        return r

    def listener(self, port: int = 0) -> socket.socket:
        srv = socket.create_server(("127.0.0.1", port))
        srv.settimeout(0.5)
        self.addCleanup(srv.close)
        return srv

    def start(self) -> tuple[rf.RelayForwarder | None, str]:
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            fwd = rf.start_relay_forwarder(self.home, tempfile.mkdtemp(dir=self.home))
        if fwd is not None:
            self.addCleanup(fwd.stop)
        return fwd, err.getvalue()

    def forwarder(self) -> rf.RelayForwarder:
        fwd, _ = self.start()
        assert fwd is not None
        return fwd


def ask(fwd: rf.RelayForwarder, data: bytes) -> bytes:
    """Send `data` and read until the forwarder closes the connection."""
    with socket.create_connection(("127.0.0.1", fwd.listen_port), timeout=5) as s:
        s.sendall(data)
        out = b""
        with contextlib.suppress(ConnectionResetError):
            while chunk := s.recv(4096):
                out += chunk
        return out


class LiveRelays(RelayCase):
    def test_running_relay_is_found_newest_first(self) -> None:
        self.assertEqual(rf.live_relays(self.home), [])  # no folder
        a, b = self.relay(), self.relay()
        self.assertEqual(rf.live_relays(self.home), [b.port, a.port])
        a.kill()  # its endpoint file stays
        self.assertEqual(rf.live_relays(self.home), [b.port])

    def test_endpoint_files_alone_open_nothing(self) -> None:
        relay = self.relay()
        os.unlink(relay.endpoint)
        port = self.listener().getsockname()[1]
        add_endpoint(self.home, os.getpid(), port)  # this process owns the port, but it is no relay
        add_endpoint(self.home, relay.proc.pid, port)  # a real relay process, but not its port
        add_endpoint(self.home, os.getpid(), relay.port)  # the relay's port, but not its process
        add_endpoint(self.home, dead_pid(), port)
        for pid, bad in ((relay.proc.pid, "x"), (relay.proc.pid, 0), (relay.proc.pid, 70000), (-1, port), ("a", port),
                         (relay.proc.pid, f"{relay.port}.tmp"), (f"0{relay.proc.pid}", relay.port)):
            add_endpoint(self.home, pid, bad)
        self.assertEqual(rf.live_relays(self.home), [])
        add_endpoint(self.home, relay.proc.pid, relay.port)
        self.assertEqual(rf.live_relays(self.home), [relay.port])

    def test_an_endpoint_file_that_disappears_hides_no_other_relay(self) -> None:
        relay = self.relay()
        with mock.patch.object(os, "listdir", side_effect=lambda d, real=os.listdir: (
                [*real(d), "123-45678"] if d.endswith("endpoints") else real(d))):
            self.assertEqual(rf.live_relays(self.home), [relay.port])

    def test_other_command_lines_are_no_relay(self) -> None:
        self.relay(program="python3")
        self.relay(args=("browser-relay", "install"))
        self.assertEqual(rf.live_relays(self.home), [])

    def test_a_listener_on_another_address_is_no_relay(self) -> None:
        relay = self.relay()
        with open("/proc/net/tcp", encoding="ascii") as f:
            table = f.read()
        self.assertIn(f"0100007F:{relay.port:04X}", table)
        for old, new in ((f"0100007F:{relay.port:04X}", f"00000000:{relay.port:04X}"), (" 0A ", " 01 ")):
            with mock.patch.object(rf, "open", mock.mock_open(read_data=table.replace(old, new)), create=True):
                self.assertNotIn(relay.port, rf._own_loopback_listeners())


class Requests(unittest.TestCase):
    def test_tab_routes_pass(self) -> None:
        for path in ("/json", "/json/", "/json/list", "/json/version", "/json/version/"):
            out = rf._relay_request(f"GET {path} HTTP/1.1\r\nHost: localhost:9\r\nConnection: keep-alive\r\nX-A: b".encode())
            self.assertEqual(out, (f"GET {path} HTTP/1.1\r\nHost: localhost:9\r\nConnection: close\r\n\r\n".encode(), False))
        for path in ("/cdp", "/cdp/", "/cdp?claim=0A-f_%20"):
            out = rf._relay_request(f"GET {path} HTTP/1.1\r\nhost: [::1]:9\r\nOrigin: http://a.b\r\nUpgrade: websocket\r\n"
                                    "Connection: Upgrade\r\nSec-WebSocket-Key: k\r\nCookie: c".encode())
            self.assertEqual(out, (f"GET {path} HTTP/1.1\r\nhost: [::1]:9\r\nOrigin: http://a.b\r\nUpgrade: websocket\r\n"
                                   "Connection: Upgrade\r\nSec-WebSocket-Key: k\r\n\r\n".encode(), True))

    def test_everything_else_is_refused(self) -> None:
        for line in ("GET /ext HTTP/1.1", "GET /ext?/cdp HTTP/1.1", "GET /cdp/../ext HTTP/1.1", "GET /cdp/ext HTTP/1.1",
                     "GET /cdp#/ext HTTP/1.1", "GET /cdp?a/../../ext HTTP/1.1", "GET //cdp HTTP/1.1", "GET / HTTP/1.1",
                     "GET http://127.0.0.1/ext HTTP/1.1", "GET /%65xt HTTP/1.1", "GET /json/version?x HTTP/1.1",
                     "POST /omp/relay/restart?version=99.0.0 HTTP/1.1", "POST /omp/extensions/recheck HTTP/1.1",
                     "POST /cdp HTTP/1.1", "GET /cdp HTTP/1.0", "GET /cdp HTTP/1.1\nGET /ext HTTP/1.1", "get /cdp HTTP/1.1"):
            self.assertIsNone(rf._relay_request(f"{line}\r\nHost: a".encode()), line)
        for headers in ("", "Host: a\r\nHost: b", "Host: a/ext?", "Host: a b", "Host: a\nX: y", "Host: a\r\nbad",
                        "Host: a\r\nOrigin: x\nUpgrade: y", "Host:"):
            self.assertIsNone(rf._relay_request(f"GET /cdp HTTP/1.1\r\n{headers}".encode()), headers)
        self.assertIsNone(rf._relay_request("GET /cdp HTTP/1.1\r\nHost: a\r\nOrigin: \u00e9".encode()))


class Forwarder(RelayCase):
    def test_json_and_websocket(self) -> None:
        relay = self.relay()
        fwd = self.forwarder()
        self.assertEqual(fwd.port, relay.port)
        self.assertEqual(os.listdir(fwd.view), [f"1-{relay.port}"])
        self.assertTrue(ask(fwd, JSON_HEAD).endswith(b"\r\n\r\nrelay"))
        with socket.create_connection(("127.0.0.1", fwd.listen_port), timeout=5) as s:
            s.sendall(WS_HEAD)
            self.assertEqual(s.recv(4096), b"HTTP/1.1 101 Switching Protocols\r\n\r\n")
            for msg in (b"one", b"two"):
                s.sendall(msg)
                self.assertEqual(s.recv(4096), b"echo:" + msg)
        self.assertEqual(relay.kill(), ["GET /json/version HTTP/1.1", "GET /cdp?claim=AB12 HTTP/1.1"])

    def test_idle_websocket_outlives_the_request_limits(self) -> None:
        self.relay()
        with mock.patch.object(rf, "RELAY_HEAD_TIMEOUT_S", 0.3):
            fwd = self.forwarder()
            with socket.create_connection(("127.0.0.1", fwd.listen_port), timeout=5) as s:
                s.sendall(WS_HEAD)
                s.recv(4096)
                time.sleep(0.8)
                s.sendall(b"late")
                self.assertEqual(s.recv(4096), b"echo:late")

    def test_one_connection_carries_one_checked_request(self) -> None:
        relay = self.relay()
        fwd = self.forwarder()
        ext = b"GET /ext HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\n"
        self.assertIn(b" 403 ", ask(fwd, ext))
        self.assertIn(b" 403 ", ask(fwd, JSON_HEAD + ext))
        for first in (JSON_HEAD, b"GET /cdp HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\n"):  # /cdp without Upgrade: status 426
            with socket.create_connection(("127.0.0.1", fwd.listen_port), timeout=5) as s:
                s.sendall(first)
                s.recv(4096)
                with contextlib.suppress(OSError):
                    s.sendall(ext)
                    while s.recv(4096):
                        pass
        time.sleep(0.2)
        self.assertEqual(relay.kill(), ["GET /json/version HTTP/1.1", "GET /cdp HTTP/1.1"])

    def test_relay_restart_on_a_new_port(self) -> None:
        old = self.relay("old")
        fwd = self.forwarder()
        self.assertTrue(ask(fwd, JSON_HEAD).endswith(b"old"))
        old.kill()
        self.assertEqual(ask(fwd, JSON_HEAD), b"")
        self.relay("new")
        self.assertTrue(ask(fwd, JSON_HEAD).endswith(b"new"))
        self.relay("newer")  # a second Chrome profile does not take over a live session
        self.assertTrue(ask(fwd, JSON_HEAD).endswith(b"new"))

    def test_another_program_on_the_old_relay_port_gets_nothing(self) -> None:
        relay = self.relay()
        fwd = self.forwarder()
        relay.kill()  # the endpoint file stays
        srv = self.listener(relay.port)
        self.assertEqual(ask(fwd, JSON_HEAD), b"")
        with self.assertRaises(TimeoutError):
            srv.accept()

    def test_program_change_between_check_and_connection(self) -> None:
        self.relay()
        fwd = self.forwarder()
        srv = self.listener()
        port = srv.getsockname()[1]
        with mock.patch.object(rf, "live_relays", side_effect=[[port], []]):
            self.assertEqual(ask(fwd, JSON_HEAD), b"")
        conn, _ = srv.accept()
        with conn:
            conn.settimeout(2)
            self.assertEqual(conn.recv(4096), b"")

    def test_request_head_limits(self) -> None:
        relay = self.relay()
        fwd = self.forwarder()
        self.assertEqual(ask(fwd, JSON_HEAD[:-2] + b"X-A: " + b"a" * rf.RELAY_HEAD_MAX + b"\r\n\r\n"), b"")
        with mock.patch.object(rf, "RELAY_HEAD_TIMEOUT_S", 0.5):
            start = time.monotonic()
            with socket.create_connection(("127.0.0.1", fwd.listen_port), timeout=5) as s:
                with contextlib.suppress(OSError):  # one byte at a time does not extend the limit
                    for i in range(40):
                        s.sendall(JSON_HEAD[i:i + 1])
                        time.sleep(0.1)
                self.assertLess(time.monotonic() - start, 3)
        self.assertEqual(relay.kill(), [])

    def test_head_limit_holds_for_a_fast_drip(self) -> None:
        a, b = socket.socketpair()
        with a, b, mock.patch.object(rf, "RELAY_HEAD_TIMEOUT_S", 0.2):
            stop = threading.Event()

            def drip() -> None:
                with contextlib.suppress(OSError):
                    while not stop.wait(0.0003):
                        a.sendall(b"x")

            a.settimeout(1)  # nobody reads `b` after the limit: a full socket must not block the thread
            t = threading.Thread(target=drip)
            t.start()
            try:
                with self.assertRaises(TimeoutError):
                    rf._read_head(b)
            finally:
                stop.set()
                t.join()

    def test_relay_that_does_not_answer(self) -> None:
        self.relay()
        fwd = self.forwarder()
        silent = self.listener()
        with mock.patch.object(rf, "live_relays", return_value=[silent.getsockname()[1]]), \
                mock.patch.object(rf, "RELAY_HEAD_TIMEOUT_S", 0.3):
            start = time.monotonic()
            for head in (JSON_HEAD, WS_HEAD):
                self.assertEqual(ask(fwd, head), b"")
            self.assertLess(time.monotonic() - start, 2.5)  # the limit of the answer, not the 3 s of the connect

    def test_stop_closes_the_port(self) -> None:
        self.relay()
        fwd = self.forwarder()
        fwd.stop()
        with self.assertRaises(ConnectionRefusedError):
            socket.create_connection(("127.0.0.1", fwd.listen_port), timeout=2)

    def test_connection_limit(self) -> None:
        self.relay()
        with mock.patch.object(rf, "RELAY_MAX_CONNS", 1):
            fwd = self.forwarder()
        with socket.create_connection(("127.0.0.1", fwd.listen_port), timeout=5) as s:
            s.sendall(WS_HEAD)
            s.recv(4096)
            self.assertEqual(ask(fwd, JSON_HEAD), b"")
        deadline = time.monotonic() + 5  # the slot comes back after the first connection ends
        while not (out := ask(fwd, JSON_HEAD)) and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(out.endswith(b"relay"))

    def test_ipv6_address_of_the_forwarder_is_held(self) -> None:
        try:
            with socket.socket(socket.AF_INET6) as s:
                s.bind(("::1", 0))
        except OSError:
            self.skipTest("this host has no [::1]")
        self.relay()
        fwd = self.forwarder()
        with socket.socket(socket.AF_INET6) as s, self.assertRaises(OSError):
            s.bind(("::1", fwd.listen_port))
        with self.assertRaises(ConnectionRefusedError):
            socket.create_connection(("::1", fwd.listen_port), timeout=2)

    def test_host_without_ipv6(self) -> None:
        self.relay()
        real = socket.socket

        def no_v6(family=socket.AF_INET, *a, **kw):
            if family == socket.AF_INET6:
                raise OSError(errno.EAFNOSUPPORT, "no IPv6")
            return real(family, *a, **kw)

        with mock.patch.object(socket, "socket", no_v6):
            fwd = self.forwarder()
        self.assertTrue(ask(fwd, JSON_HEAD).endswith(b"relay"))

    def test_start_without_a_relay(self) -> None:
        self.assertEqual(self.start(), (None, ""))  # no folder
        add_endpoint(self.home, dead_pid(), 45678)
        self.assertEqual(self.start(), (None, ""))  # an old file is normal when Chrome is closed
        add_endpoint(self.home, os.getpid(), 45678)
        fwd, err = self.start()
        self.assertIsNone(fwd)
        self.assertEqual(err.count("WARNING"), 1)
        self.assertIn(f"{os.getpid()}-45678", err)

    def test_relay_on_the_port_of_the_bot(self) -> None:
        relay = self.relay()
        with mock.patch.object(mc_netns, "BOT_PORT", relay.port):
            fwd, err = self.start()
        self.assertIsNone(fwd)
        self.assertIn("port of the bot", err)

    def test_start_never_raises(self) -> None:
        self.relay()
        for name in ("live_relays", "RelayForwarder"):
            with mock.patch.object(rf, name, side_effect=ValueError("boom")):
                fwd, err = self.start()
            self.assertIsNone(fwd)
            self.assertIn("did not start: boom", err)


if __name__ == "__main__":
    unittest.main()
