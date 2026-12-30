"""Checked access to the owner's browser relay for one job sandbox (card sandbox-relay-port-stale).

Chrome starts the relay (`omp browser-relay native-host`) on a new port each time. The sandbox launcher opens a
RelayForwarder on the host before the sandbox starts, and pasta maps the relay port inside the sandbox to it
(mc_netns.tcp_spec `relay`). The forwarder checks for each connection that the relay itself owns the target port, and
passes only the routes that drive tabs. Design and limits: docs/sandbox-relay-port/plan.md.
"""

from __future__ import annotations

import errno
import os
import re
import socket
import sys
import threading
import time

import mc_netns

RELAY_ENDPOINTS_REL = os.path.join(".omp", "browser-relay", "endpoints")
RELAY_MAX_CONNS = 64
RELAY_HEAD_MAX = 16384
RELAY_HEAD_TIMEOUT_S = 10.0
# Only the routes that drive tabs. Closed: /ext (the extension's own channel: a job could pose as a browser towards OMP
# sessions outside the sandbox) and POST /omp/* (restart or refresh the relay).
_RELAY_REQUEST_RE = re.compile(r"GET (/json(?:/list|/version)?/?|(/cdp)/?(?:\?[\w.~%=&-]*)?) HTTP/1\.1", re.ASCII)
_RELAY_HOST_RE = re.compile(r"[\w.:\[\]-]+", re.ASCII)
_RELAY_WS_HEADERS = ("upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions",
                     "sec-websocket-protocol")


def _own_loopback_listeners() -> dict[int, str]:
    """Port -> socket inode of this user's 127.0.0.1 TCP listeners in the launcher's (host) network namespace."""
    out: dict[int, str] = {}
    with open("/proc/net/tcp", encoding="ascii") as f:
        for row in f.read().splitlines()[1:]:
            col = row.split()
            addr, _, port = col[1].partition(":")
            if col[3] == "0A" and addr == "0100007F" and col[7] == str(os.getuid()):
                out[int(port, 16)] = col[9]
    return out


def _is_relay_listener(pid: int, inode: str) -> bool:
    """True when `pid` runs `omp browser-relay native-host` and holds the listening socket `inode`."""
    try:
        with open(f"/proc/{pid}/cmdline", encoding="utf-8", errors="replace") as f:
            argv = f.read().split("\0")
        if os.path.basename(argv[0]) != "omp" or argv[1:3] != ["browser-relay", "native-host"]:
            return False
        fd_dir = f"/proc/{pid}/fd"
        for fd in os.listdir(fd_dir):
            try:
                if os.readlink(os.path.join(fd_dir, fd)) == f"socket:[{inode}]":
                    return True
            except OSError:
                continue  # a descriptor can close between listdir and readlink
    except OSError:
        pass
    return False


def _endpoint_names(home: str) -> list[str]:
    """Well-formed endpoint file names (`<pid>-<port>`), newest first."""
    folder = os.path.join(home, RELAY_ENDPOINTS_REL)
    try:
        names = os.listdir(folder)
    except FileNotFoundError:
        return []
    found: list[tuple[int, str]] = []
    for name in names:
        if re.fullmatch(r"[1-9]\d{0,9}-[1-9]\d{0,4}", name, re.ASCII):
            try:
                found.append((os.lstat(os.path.join(folder, name)).st_mtime_ns, name))
            except FileNotFoundError:
                continue  # a relay removed its file in this moment; the others still count
    return [name for _mtime, name in sorted(found, reverse=True)]


def live_relays(home: str) -> list[int]:
    """Ports of the live browser relays, newest endpoint file first. An endpoint file (`<pid>-<port>`) only names a
    candidate: the relay process itself must own the listener. Sandboxed processes listen in their own network
    namespace, so they are not in the launcher's /proc/net/tcp and never count."""
    names = _endpoint_names(home)
    listeners = _own_loopback_listeners() if names else {}
    out: list[int] = []
    for name in names:
        pid, _, port = name.partition("-")
        if (inode := listeners.get(int(port))) and _is_relay_listener(int(pid), inode):
            out.append(int(port))
    return out


def _relay_request(head: bytes) -> tuple[bytes, bool] | None:
    """Rebuild one request head for the relay from known parts: (head, is a WebSocket start). None = refused."""
    try:
        lines = head.decode("ascii").split("\r\n")
    except UnicodeDecodeError:
        return None
    m = _RELAY_REQUEST_RE.fullmatch(lines[0])
    if m is None:
        return None
    ws = m[2] is not None
    # Origin stays: the relay refuses /cdp for web pages by this header.
    keep = ("host", "origin", *(_RELAY_WS_HEADERS if ws else ()))
    out = [lines[0]]
    hosts = 0
    for line in lines[1:]:
        name, sep, value = line.partition(":")
        value = value.strip(" \t")
        if not sep or not value.isprintable():
            return None
        if name.lower() == "host":
            hosts += 1
            if not _RELAY_HOST_RE.fullmatch(value):
                return None
        if name.lower() in keep:
            out.append(f"{name}: {value}")
    if hosts != 1:
        return None
    if not ws:
        out.append("Connection: close")
    return ("\r\n".join(out) + "\r\n\r\n").encode("ascii"), ws


def _read_head(conn: socket.socket) -> tuple[bytes, bytes] | None:
    """(head without the blank line, bytes after it); None when the peer ends or sends too much before the blank line.
    TimeoutError when the whole head takes longer than RELAY_HEAD_TIMEOUT_S."""
    deadline = time.monotonic() + RELAY_HEAD_TIMEOUT_S
    buf = b""
    while b"\r\n\r\n" not in buf:
        if (left := deadline - time.monotonic()) <= 0:
            raise TimeoutError
        conn.settimeout(left)
        chunk = conn.recv(4096)
        if not chunk or len(buf) + len(chunk) > RELAY_HEAD_MAX:
            return None
        buf += chunk
    head, _, rest = buf.partition(b"\r\n\r\n")
    return head, rest


def _pump(src: socket.socket, dst: socket.socket) -> None:
    """Copy until `src` ends, then end both directions (this also wakes the thread that copies the other way)."""
    try:
        while data := src.recv(65536):
            dst.sendall(data)
    except OSError:
        pass
    for s in (dst, src):
        try:
            s.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


class RelayForwarder:
    """Host listener that pasta maps to the relay port inside one sandbox. Each connection goes to the live relay only,
    and only to the routes in _RELAY_REQUEST_RE; a relay restart on another port needs no change in the sandbox."""

    def __init__(self, home: str, port: int, view: str) -> None:
        self.home = home
        self.port = port  # the relay port at the job start = the port number inside the sandbox
        self.view = view  # host path of the sandbox's own endpoint folder
        self._current = port
        self._stop = threading.Event()
        self._slots = threading.BoundedSemaphore(RELAY_MAX_CONNS)
        self._srv = socket.create_server(("127.0.0.1", 0), backlog=RELAY_MAX_CONNS)
        self.listen_port: int = self._srv.getsockname()[1]
        self._guard: socket.socket | None = None
        try:
            # pasta sends the sandbox's [::1]:<port> to the host's [::1]:<listen_port>: hold that address, without
            # listening, so that no other program can be there.
            try:
                self._guard = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
                self._guard.bind(("::1", self.listen_port))
            except OSError as e:
                if e.errno not in (errno.EAFNOSUPPORT, errno.EADDRNOTAVAIL):  # these: the host has no [::1]
                    raise
            self._srv.settimeout(0.25)
            self._thread = threading.Thread(target=self._loop, name="mc-relay-forwarder", daemon=True)
            self._thread.start()
        except BaseException:
            self._close_listeners()
            raise

    def _close_listeners(self) -> None:
        for s in (self._srv, self._guard):
            if s is not None:
                s.close()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=2.0)
        self._close_listeners()

    def _target(self) -> int | None:
        live = live_relays(self.home)
        if self._current not in live:
            if not live:
                return None
            self._current = live[0]
        return self._current

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._srv.accept()
            except TimeoutError:
                continue
            except OSError:
                if self._stop.wait(0.25):  # for example out of descriptors: keep serving later connections
                    break
                continue
            if not self._slots.acquire(blocking=False):
                conn.close()
                continue
            try:
                threading.Thread(target=self._serve, args=(conn,), daemon=True).start()
            except RuntimeError:  # no more threads
                self._slots.release()
                conn.close()

    def _serve(self, conn: socket.socket) -> None:
        try:
            with conn:
                self._forward(conn)
        except OSError:
            pass
        finally:
            self._slots.release()

    def _forward(self, conn: socket.socket) -> None:
        got = _read_head(conn)
        if got is None:
            return
        conn.settimeout(RELAY_HEAD_TIMEOUT_S)
        req = _relay_request(got[0]) if not got[1] else None
        if req is None:
            conn.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            return
        head, ws = req
        target = self._target()
        if target is None:
            return
        with socket.create_connection(("127.0.0.1", target), timeout=3.0) as up:
            # Again after the connect: the relay may have stopped in between and another program may have its port.
            if target not in live_relays(self.home):
                return
            up.settimeout(RELAY_HEAD_TIMEOUT_S)
            up.sendall(head)
            if ws:
                answer = _read_head(up)
                if answer is None:
                    return
                conn.sendall(answer[0] + b"\r\n\r\n" + answer[1])
                if not answer[0].startswith(b"HTTP/1.1 101 "):
                    return  # not a WebSocket: a later request on this connection would skip the route check
                for s in (conn, up):
                    s.settimeout(None)
                    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                back = threading.Thread(target=_pump, args=(up, conn), daemon=True)
                back.start()
                _pump(conn, up)
                back.join()
            else:
                _pump(up, conn)


def start_relay_forwarder(home: str, session_dir: str) -> RelayForwarder | None:
    """The forwarder for the live browser relay, or None. Never raises: a job runs without the relay too. The endpoint
    folder for the sandbox goes into `session_dir`; OMP takes a file as live when its process exists, and process 1
    always exists in the sandbox."""
    try:
        live = live_relays(home)
        if live:
            if live[0] == mc_netns.BOT_PORT:  # possible while the bot is down; pasta refuses two entries for one port
                raise RuntimeError(f"the relay has the port of the bot ({live[0]})")
            view = os.path.join(session_dir, "relay")
            os.mkdir(view, 0o700)
            with open(os.path.join(view, f"1-{live[0]}"), "x", encoding="ascii"):
                pass
            return RelayForwarder(home, live[0], view)
        # A dead process only left its file behind. A living one that fails the check can mean that OMP changed.
        for name in _endpoint_names(home):
            if os.path.exists(f"/proc/{name.partition('-')[0]}"):
                print(f"mc-isolate: WARNING: {RELAY_ENDPOINTS_REL}/{name} names a running process that is not a browser "
                      "relay; this job cannot reach the signed-in Chrome", file=sys.stderr)
    except Exception as e:
        print(f"mc-isolate: WARNING: the browser relay forwarder did not start: {e}", file=sys.stderr)
    return None
