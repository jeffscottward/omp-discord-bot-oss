#!/usr/bin/env python3
"""Host-side helpers for the mc_isolate bwrap sandbox (card autogrind-bwrap-dbus-herdr-escape, owner 2026-11-26).

The sandbox masks /run/user/<uid> (session D-Bus, systemd --user, keyring) and ~/.config/herdr, and makes ~/Github
read-only except the job's own worktree and git dir (so main checkouts, which units and Chief run code from, stay
read-only). Four narrow host routes replace what jobs still need:

1. HerdrProxy: a per-session Unix socket bound at ~/.config/herdr/herdr.sock inside bwrap. It forwards only the OMP
   agent-state reports (`pane.report_agent`, `pane.report_agent_session`) for the job's own pane to the real Herdr
   socket. Every other Herdr method (pane run/send/read, tab create, ...) is refused.
2. Op `merge-ff` (push-broker socket): `git merge --ff-only <branch>` in the job repo's main checkout, run in the same
   confined systemd-run unit as brokered pushes, with hooks disabled.
3. Op `restart-when-idle` (push-broker socket): queue the checkout's scripts/restart-when-idle.sh with
   `systemd-run --user` (the restart script itself checks the GitLab pipeline before any restart).

4. Op `ingest-install` (push-broker socket, `ingest-install` profile only): runs `infra/openbb/rig/install.sh` in a
   confined systemd-run unit with exact writable paths (`~/.local/share/vertex-openbb`, `~/.local/share/pnpm/store`,
   tick-runner run lock dir, repo `.git` with read-only mirror objects and hooks), then atomically installs the three exact host files from
   mirror-verified blobs and runs gated `systemctl --user daemon-reload` (+ optional `enable --now vertex-openbb.timer`).

5. Op `mc-dashboard-deploy` (push-broker socket, `service-deploy` profile + `mc-dashboard` origin only):
   fast-forwards the main checkout from a broker-owned trusted mirror via a private gitdir, runs optional confined
   `npm ci --ignore-scripts`, runs `check:app` + `vike build` + `v4-parity.mjs` in a `PrivateNetwork=yes` confined
   systemd-run unit (only `dist.next/`, `node_modules/.vite`, and cache writable), audits `dist.next/`, atomically
   swaps `dist`, and runs gated host `systemctl --user restart/show` on `mc-front.service` (+ `mc-trailbase.service`
   when `traildepot/` changed).
6. Op `mc-front-systemctl` (push-broker socket, `service-deploy` profile + `mc-dashboard` scope only):
   runs gated `systemctl --user is-active|status|show|restart` on `mc-front.service` / `mc-trailbase.service`.

The in-sandbox clients are `mc_isolate.py host-op git-merge|systemd-run|ingest-install|mc-dashboard-deploy|mc-front-systemctl`,
called by the shims.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any

HERDR_ALLOWED_METHODS = frozenset({"pane.report_agent", "pane.report_agent_session"})
MAX_LINE = 64 * 1024
BRANCH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$")
CARD_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")
PANE_RE = re.compile(r"^[A-Za-z0-9]+:[A-Za-z0-9]+$")
RESTART_ARG_RE = re.compile(r"^(?:[0-9a-f]{7,40}|[0-9]{1,6})$")
MERGE_OK_OPTS = frozenset({"--ff-only", "--no-edit", "-q", "--quiet", "--stat", "--no-stat", "-n"})
SYSTEMD_RUN_BIN = "/usr/bin/systemd-run"
BASH_BIN = "/usr/bin/bash"
INSTALL_BIN = "/usr/bin/install"
INGEST_SHA_RE = re.compile(r"[0-9a-f]{7,40}")
INGEST_INSTALL_REL = os.path.join("infra", "openbb", "rig", "install.sh")
INGEST_LOCK_WAIT_S = 600
INGEST_MIN_TIMEOUT_S = 1200
INGEST_SYSTEMCTL_TIMEOUT_S = 30
INGEST_TARGET_SPECS = (
    ("infra/openbb/rig/vertex-openbb-run.sh", (".local", "bin", "vertex-openbb-run"), 0o700),
    ("infra/openbb/rig/vertex-openbb.service", (".config", "systemd", "user", "vertex-openbb.service"), 0o644),
    ("infra/openbb/rig/vertex-openbb.timer", (".config", "systemd", "user", "vertex-openbb.timer"), 0o644),
)
INGEST_CACHE_SUBDIRS = (
    "uv", "bun", "pnpm-cache", "npm",
    "xdg-cache", "xdg-state", "xdg-config",
)
# The op installs a user unit that runs unconfined on the next vertex-openbb.timer tick, so only the vertex repo's own
# origin may supply it, whatever other repos the session's broker authorizes (card bwrap-ingest-install-host-op).
INGEST_ALLOWED_ORIGINS = frozenset({"https://github.com/owner/vertex-research-public"})

# Card bwrap-firstmate-front-deploy-host-op: only mc-dashboard checkouts may run dashboard deploys or
# mc-front/mc-trailbase systemctl ops through the host broker.
CHIEF_DASHBOARD_ALLOWED_ORIGINS = frozenset({
    "gitlab-rig:owner/firstmate-dashboard", "gitlab-rig:owner/mc-dashboard",
    "https://github.com/owner/firstmate-dashboard", "https://github.com/owner/mc-dashboard",
})
CHIEF_DASHBOARD_SHA_RE = re.compile(r"[0-9a-f]{7,40}")
CHIEF_DASHBOARD_DEPLOY_REL = os.path.join("scripts", "deploy.sh")
CHIEF_DEPLOY_LOCK_WAIT_S = 600
CHIEF_DEPLOY_MIN_TIMEOUT_S = 1200
CHIEF_FRONT_UNITS = frozenset({"mc-front.service", "mc-trailbase.service"})
CHIEF_FRONT_UNIT_ALIASES = {
    "mc-front": "mc-front.service",
    "mc-front.service": "mc-front.service",
    "mc-trailbase": "mc-trailbase.service",
    "mc-trailbase.service": "mc-trailbase.service",
    # old-name-ok: running jobs still name the old units
    **{f"firstmate-{u}{end}": f"mc-{u}.service" for u in ("front", "trailbase") for end in ("", ".service")},  # old-name-ok
}
CHIEF_SYSTEMCTL_ACTIONS = frozenset({"is-active", "status", "show", "restart"})
CHIEF_SHOW_ALLOWED_PROPERTIES = (
    "Id", "LoadState", "ActiveState", "SubState", "MainPID", "ExecMainPID",
    "ExecMainStatus", "ExecMainCode", "ActiveEnterTimestamp", "ActiveExitTimestamp",
    "StateChangeTimestamp", "Result", "NRestarts",
)
CHIEF_SHOW_ALLOWED_SET = frozenset(CHIEF_SHOW_ALLOWED_PROPERTIES)
CHIEF_DEPLOY_CACHE_SUBDIRS = ("npm", "xdg-cache", "xdg-state", "xdg-config")
CHIEF_PASSWORD_LINE_RE = re.compile(r"(?im)(\bpassword\s*[:=]).*$")


def normalize_origin_url(url: str) -> str:
    """`host/path` for https/ssh/scp-style URLs (no user, port, `.git` or trailing slash); `file:<path>` for an
    absolute local path; "" for anything else (relative paths, other schemes), which never matches the pin."""
    u = url.strip()
    m = re.fullmatch(r"(?:https|ssh)://(?:[^@/]*@)?([^/:@\[\]]+)(?::\d+)?/(.+)", u)
    if m is None:
        m = re.fullmatch(r"(?:[^@/:]+@)?([^/:@\[\]]+):(?!/)(.+)", u)
    if m is not None:
        out = f"{m.group(1).lower()}/{m.group(2)}"
    elif os.path.isabs(u):
        out = "file:" + os.path.normpath(u)
    else:
        return ""
    out = out.rstrip("/")
    if out.endswith(".git"):
        out = out[: -len(".git")]
    return out.rstrip("/")


def _ingest_origin_allowed(url: str) -> bool:
    norm = normalize_origin_url(url)
    return bool(norm) and norm in {normalize_origin_url(a) for a in INGEST_ALLOWED_ORIGINS}


def _chief_dashboard_origin_allowed(url: str) -> bool:
    norm = normalize_origin_url(url)
    return bool(norm) and norm in {normalize_origin_url(a) for a in CHIEF_DASHBOARD_ALLOWED_ORIGINS}


# ---------------------------------------------------------------- Herdr proxy (host side)


HERDR_STATES = frozenset({"working", "blocked", "idle", "done"})
SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


def herdr_request_allowed(req: Any, pane_id: str) -> tuple[bool, str]:
    """Allow only the OMP agent-state reports of the job's own pane."""
    if not isinstance(req, dict):
        return False, "request must be a JSON object"
    method = req.get("method")
    if method not in HERDR_ALLOWED_METHODS:
        return False, f"method {method!r} is not allowed from an isolated job"
    params = req.get("params")
    if not isinstance(params, dict) or params.get("pane_id") != pane_id:
        return False, "pane_id must be this job's own pane"
    return True, ""


def sanitize_herdr_request(req: Any, pane_id: str, *, sessions_dir: str) -> tuple[dict[str, Any] | None, str]:
    """Rebuild an allowed report from known fields only. Herdr runs `resume_argv` (and `omp --resume=<path>`) on the
    host after a restart, so `resume_argv` is refused and a session path must be an OMP session file."""
    ok, why = herdr_request_allowed(req, pane_id)
    if not ok:
        return None, why
    params = req["params"]
    if "resume_argv" in params:
        return None, "resume_argv is not allowed from an isolated job"
    if params.get("agent", "omp") != "omp":
        return None, "agent must be omp"
    clean: dict[str, Any] = {"pane_id": pane_id, "agent": "omp"}
    src = params.get("source")
    if isinstance(src, str) and len(src) <= 40:
        clean["source"] = src
    if isinstance(params.get("seq"), int):
        clean["seq"] = params["seq"]
    if req["method"] == "pane.report_agent":
        if params.get("state") not in HERDR_STATES:
            return None, "invalid state"
        clean["state"] = params["state"]
        msg = params.get("message")
        if isinstance(msg, str):
            clean["message"] = msg[:2000]
    sss = params.get("session_start_source")
    if isinstance(sss, str) and len(sss) <= 40:
        clean["session_start_source"] = sss
    sid = params.get("agent_session_id")
    if sid is not None:
        if not isinstance(sid, str) or not SESSION_ID_RE.match(sid):
            return None, "invalid agent_session_id"
        clean["agent_session_id"] = sid
    spath = params.get("agent_session_path")
    if spath is not None:
        real_dir = os.path.realpath(sessions_dir)
        if (not isinstance(spath, str) or not os.path.isabs(spath) or not spath.endswith(".jsonl")
                or not os.path.realpath(spath).startswith(real_dir + os.sep)):
            return None, "agent_session_path must be an OMP session file"
        clean["agent_session_path"] = spath
    rid = req.get("id")
    out = {"id": rid if isinstance(rid, str) and len(rid) <= 200 else "mc-isolate", "method": req["method"],
           "params": clean}
    return out, ""


def _recv_line(conn: socket.socket, timeout: float) -> bytes | None:
    conn.settimeout(timeout)
    buf = bytearray()
    try:
        while len(buf) <= MAX_LINE:
            chunk = conn.recv(4096)
            if not chunk:
                break
            nl = chunk.find(b"\n")
            if nl != -1:
                buf.extend(chunk[:nl])
                return bytes(buf)
            buf.extend(chunk)
    except (socket.timeout, OSError):
        return None
    if len(buf) > MAX_LINE:
        return None
    return bytes(buf) if buf else None


class HerdrProxy:
    """Filtered forwarder from the sandbox's herdr.sock to the real Herdr server socket."""

    def __init__(self, real_sock: str, pane_id: str, sock_path: str, *, audit_path: str | None = None,
                 sessions_dir: str = "") -> None:
        self.real_sock = real_sock
        self.pane_id = pane_id
        self.sessions_dir = sessions_dir or os.path.expanduser("~/.omp/agent/sessions")
        self.sock_path = sock_path
        self.audit_path = audit_path
        self._stop = threading.Event()
        self._srv: socket.socket | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(self.sock_path)
        os.chmod(self.sock_path, 0o600)
        srv.listen(8)
        srv.settimeout(0.25)
        self._srv = srv
        self._thread = threading.Thread(target=self._loop, name="mc-herdr-proxy", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._srv is not None:
            try:
                self._srv.close()
            except OSError:
                pass
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        try:
            os.unlink(self.sock_path)
        except OSError:
            pass

    def _loop(self) -> None:
        assert self._srv is not None
        while not self._stop.is_set():
            try:
                conn, _ = self._srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn: socket.socket) -> None:
        try:
            import mc_push_broker

            if mc_push_broker._peer_uid(conn) != os.getuid():
                return
            line = _recv_line(conn, 5.0)
            if line is None:
                return
            try:
                req = json.loads(line.decode("utf-8"))
            except Exception:
                req = None
            clean, why = sanitize_herdr_request(req, self.pane_id, sessions_dir=self.sessions_dir)
            if clean is None:
                rid = req.get("id") if isinstance(req, dict) else None
                err = {"id": rid, "error": {"code": "forbidden", "message": f"mc-isolate: {why}"}}
                conn.sendall((json.dumps(err) + "\n").encode("utf-8"))
                self._audit(req, why)
                return
            up = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                up.settimeout(3.0)
                up.connect(self.real_sock)
                up.sendall((json.dumps(clean, separators=(",", ":")) + "\n").encode("utf-8"))
                resp = _recv_line(up, 3.0)
            finally:
                up.close()
            if resp is not None:
                conn.sendall(resp + b"\n")
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def _audit(self, req: Any, why: str) -> None:
        if not self.audit_path:
            return
        method = req.get("method") if isinstance(req, dict) else None
        try:
            with open(self.audit_path, "a", encoding="utf-8") as f:
                f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "kind": "herdr",
                                    "pane": self.pane_id, "method": str(method)[:80], "decision": "deny",
                                    "reason": why}) + "\n")
        except OSError:
            pass


def sweep_stale_session_dirs(pb_root: str) -> int:
    """Remove `pb/s-*` session dirs (broker socket, Herdr proxy socket, GitHub token file) left by a killed session:
    their broker socket no longer accepts connections. Returns the count removed."""
    n = 0
    try:
        names = os.listdir(pb_root)
    except OSError:
        return 0
    for name in names:
        d = os.path.join(pb_root, name)
        if not name.startswith("s-") or not os.path.isdir(d) or os.path.islink(d):
            continue
        sock = os.path.join(d, "p.sock")
        alive = False
        if os.path.exists(sock):
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(0.5)
            try:
                s.connect(sock)
                alive = True
            except OSError:
                alive = False
            finally:
                s.close()
        elif time.time() - os.lstat(d).st_mtime < 60:
            alive = True  # a session that is still starting
        if not alive:
            shutil.rmtree(d, ignore_errors=True)
            n += 1
    return n


def start_herdr_proxy(host_env: dict[str, str], sock_dir: str, *, home: str, audit_path: str | None) -> HerdrProxy | None:
    """Start the proxy when the pane runs under Herdr (HERDR_PANE_ID) and its server socket exists."""
    pane = (host_env.get("HERDR_PANE_ID") or "").strip()
    real = (host_env.get("HERDR_SOCKET_PATH") or "").strip() or os.path.join(home, ".config", "herdr", "herdr.sock")
    if not pane or not PANE_RE.match(pane) or not os.path.exists(real):
        return None
    proxy = HerdrProxy(os.path.realpath(real), pane, os.path.join(sock_dir, "h.sock"), audit_path=audit_path,
                       sessions_dir=os.path.join(home, ".omp", "agent", "sessions"))
    try:
        proxy.start()
    except OSError:
        return None
    return proxy


# ---------------------------------------------------------------- host ops (served by the push broker)


def brokered_checkouts(info: dict[str, Any], allowed_common_dirs: frozenset[str] | set[str]) -> list[str]:
    """Main checkouts (`<checkout>/.git` = an authorized common dir) under $HOME, read-only inside the sandbox."""
    import mc_isolate

    home = os.path.realpath(info["home"])
    out: list[str] = []
    for common in sorted(allowed_common_dirs):
        if os.path.basename(common) != ".git":
            continue
        co = os.path.dirname(common)
        if os.path.isdir(co) and mc_isolate._is_under(co, home) and co != home and co not in out:
            out.append(co)
    return out


def _frame(conn: socket.socket, kind: str, text: str) -> None:
    import mc_push_broker

    mc_push_broker._send_frame(conn, {"type": kind, "b64": base64.b64encode(text.encode("utf-8")).decode("ascii")})


def handle_host_op(broker: Any, conn: socket.socket, req: dict[str, Any], t0: float) -> None:
    """Dispatch an authenticated `op` request received on the push-broker socket."""
    op = req.get("op")
    checkouts = brokered_checkouts(broker.info, broker.allowed_common_dirs)
    if op == "merge-ff":
        _op_merge_ff(broker, conn, req, t0, checkouts)
    elif op == "restart-when-idle":
        _op_restart(broker, conn, req, t0, checkouts)
    elif op == "ingest-install":
        _op_ingest_install(broker, conn, req, t0, checkouts)
    elif op in ("firstmate-dashboard-deploy", "mc-dashboard-deploy"):
        _op_chief_dashboard_deploy(broker, conn, req, t0, checkouts)
    elif op in ("firstmate-front-systemctl", "mc-front-systemctl"):
        _op_chief_front_systemctl(broker, conn, req, t0, checkouts)
    else:
        broker._deny(conn, f"unknown op {str(op)[:40]!r}", t0=t0)


INTEGRATE_LOCK_DIR = "/tmp"
INTEGRATE_LOCK_WAIT_S = 1800


def _try_lock(path: str) -> int | None:
    """One non-blocking exclusive flock on `path`: its fd when taken (the caller closes it), None when another holder
    has it. Card fm-isolate-tmp-locks-not-shared: read-only open (flock needs no write access) of a regular file only."""
    import fcntl

    fd = os.open(path, os.O_RDONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, 0o644)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(f"lock path is not a regular file: {path}")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    except BaseException:
        os.close(fd)
        raise
    return fd


def _acquire_lock(path: str, conn: socket.socket, *, timeout_s: int) -> int | None:
    import fcntl

    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise OSError(f"lock path is not a regular file: {path}")
    deadline = time.monotonic() + timeout_s
    told = False
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            if not told:
                _frame(conn, "stderr", f"mc-host-gate: waiting for {path}\n")
                told = True
            if time.monotonic() >= deadline:
                os.close(fd)
                return None
            time.sleep(1.0)


def _op_merge_ff(broker: Any, conn: socket.socket, req: dict[str, Any], t0: float, checkouts: list[str]) -> None:
    import mc_push_broker

    repo = req.get("repo")
    ref = req.get("ref")
    argv_log = ["merge-ff", str(repo), str(ref)]
    if not isinstance(repo, str) or os.path.realpath(repo) not in checkouts:
        broker._deny(conn, f"merge-ff: {repo!r} is not a protected checkout of this job's repo", t0=t0, argv=argv_log)
        return
    if not isinstance(ref, str) or not BRANCH_RE.match(ref) or ".." in ref or ref.endswith((".lock", "/")):
        broker._deny(conn, f"merge-ff: invalid branch name {ref!r}", t0=t0, argv=argv_log)
        return
    toplevel = os.path.realpath(repo)
    git_bin = mc_push_broker.resolve_real_git(broker.info.get("bin_dir"))
    dirs = mc_push_broker._resolve_repo_dirs(toplevel, git_bin=git_bin)
    if dirs is None or dirs[0] != toplevel:
        broker._deny(conn, f"merge-ff: not a git worktree root: {toplevel}", t0=t0, argv=argv_log)
        return
    _top, git_dir, common_dir = dirs
    chk = subprocess.run([git_bin, "-C", toplevel, "-c", "core.fsmonitor=false", "show-ref", "--verify", "--quiet",
                          f"refs/heads/{ref}"], capture_output=True, timeout=10, check=False)
    if chk.returncode != 0:
        broker._deny(conn, f"merge-ff: no local branch {ref!r}", t0=t0, argv=argv_log)
        return

    # The job prompt runs `flock /tmp/<repo>-integrate.lock git -C <repo> merge --ff-only <branch>`. Card
    # fm-isolate-tmp-locks-not-shared: when the launcher bound that host file into the sandbox
    # (broker.shared_lock_files), the job's flock is the host lock. Waiting for it here would wait on the job's own
    # lock until INTEGRATE_LOCK_WAIT_S and refuse, so a bound lock is only tried: free (the job merges without flock)
    # -> hold it for this merge; held (normally by the job's own flock) -> merge under that lock. When it was not bound
    # (the bind check failed), the job's flock is private, so wait for the host lock here as before.
    lock_path = os.path.join(INTEGRATE_LOCK_DIR, f"{os.path.basename(toplevel)}-integrate.lock")
    bound = os.path.join(os.path.realpath(INTEGRATE_LOCK_DIR), os.path.basename(lock_path)) in getattr(
        broker, "shared_lock_files", frozenset())
    try:
        lock_fd = _try_lock(lock_path) if bound else _acquire_lock(lock_path, conn, timeout_s=INTEGRATE_LOCK_WAIT_S)
    except OSError as e:
        broker._deny(conn, f"merge-ff: cannot open {lock_path}: {e.strerror or e}", t0=t0, argv=argv_log)
        return
    if lock_fd is None and not bound:
        broker._deny(conn, f"merge-ff: {lock_path} still held after {INTEGRATE_LOCK_WAIT_S}s", t0=t0, argv=argv_log)
        return
    req_dir = ""
    unit_name = f"mc-merge-{os.getpid()}-{secrets.token_hex(4)}"
    try:
        # Inside the try (code review r3): a failed mkdtemp/chmod must not leave the shared lock fd open in the broker.
        req_dir = tempfile.mkdtemp(prefix="m-", dir=broker.pb_root)
        os.chmod(req_dir, 0o700)
        ok, err, config_binds, _snap = mc_push_broker.snapshot_and_validate_repo_config(
            toplevel, git_dir, common_dir, work_dir=req_dir, home_dir=broker.info["home"], git_bin=git_bin
        )
        if not ok:
            broker._deny(conn, f"merge-ff: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        has_wt_cfg = any(os.path.basename(dst) == "config.worktree" for _src, dst in config_binds)
        git_cmd = [git_bin, "-c", "core.fsmonitor=false", "-c", f"core.hooksPath={os.devnull}",
                   "-c", "protocol.ext.allow=never"]
        if not has_wt_cfg:
            git_cmd += ["-c", "extensions.worktreeConfig=false"]
        git_cmd += ["merge", "--ff-only", "--no-edit", f"refs/heads/{ref}"]
        env_file = os.path.join(req_dir, "env")
        broker_env = mc_push_broker.write_broker_env_file(env_file, broker.info, base_env=broker.base_env)
        if broker.runner is not None:
            rc = broker.runner(conn=conn, cwd=toplevel, git_cmd=git_cmd, broker_env=broker_env, env_file=env_file,
                               config_binds=config_binds, unit_name=unit_name, timeout_s=broker.timeout_s)
        else:
            avail_ok, avail_err = mc_push_broker.check_systemd_push_available(
                sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin)
            if not avail_ok:
                broker._deny(conn, f"merge-ff: systemd-run isolation unavailable ({avail_err})", t0=t0, argv=argv_log)
                return
            systemd_argv = mc_push_broker.build_systemd_push_argv(
                broker.info, git_cmd, cwd=toplevel, env_file=env_file, unit_name=unit_name, sock_dir=broker.sock_dir,
                config_binds=config_binds, runtime_dir=broker.runtime_dir, timeout_s=broker.timeout_s,
                env=broker.base_env, sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin,
                writable_code=True)
            broker._active_unit = unit_name
            try:
                rc = mc_push_broker._stream_subprocess(
                    systemd_argv, conn, timeout_s=broker.timeout_s,
                    on_cancel=lambda: mc_push_broker._stop_systemd_unit(
                        unit_name, sudo_bin=broker.sudo_bin, systemctl_bin=broker.systemctl_bin))
            finally:
                broker._active_unit = None
        mc_push_broker._send_frame(conn, {"type": "exit", "code": int(rc)})
        # Card fm-isolate-tmp-locks-not-shared: which lock ordered this merge ("broker": taken here; "already-held": a
        # bound lock that another flock held, normally the job's own).
        _audit_allow(broker, toplevel, common_dir, argv_log, rc, t0,
                     extra={"integrate_lock": "broker" if lock_fd is not None else "already-held"})
    finally:
        if req_dir:
            shutil.rmtree(req_dir, ignore_errors=True)
        if lock_fd is not None:
            os.close(lock_fd)


def _allowed_restart_scripts(broker: Any, checkouts: list[str]) -> set[str]:
    import mc_isolate

    allowed: set[str] = set()
    for co in checkouts:
        real_co = os.path.realpath(co)
        p = os.path.realpath(os.path.join(real_co, "scripts", "restart-when-idle.sh"))
        if os.path.isfile(p) and mc_isolate._is_under(p, real_co):
            allowed.add(p)
    if allowed:
        home = os.path.realpath(broker.info["home"])
        live_root = os.path.realpath(os.path.join(home, ".local", "share", "omp-discord-bot-live"))
        if mc_isolate._is_under(live_root, home):
            live_script = os.path.realpath(os.path.join(live_root, "current", "scripts", "restart-when-idle.sh"))
            if os.path.isfile(live_script) and mc_isolate._is_under(live_script, live_root):
                allowed.add(live_script)
    return allowed


def _op_restart(broker: Any, conn: socket.socket, req: dict[str, Any], t0: float, checkouts: list[str]) -> None:
    script = req.get("script")
    card = req.get("card")
    pane = req.get("pane")
    args = req.get("args") or []
    argv_log = ["restart-when-idle", str(script), str(card), str(pane), *[str(a) for a in args][:4]]
    allowed_scripts = _allowed_restart_scripts(broker, checkouts)
    real_script = os.path.realpath(script) if isinstance(script, str) else ""
    if not isinstance(script, str) or real_script not in allowed_scripts:
        broker._deny(conn, "restart-when-idle: script is not a protected checkout's or live release's scripts/restart-when-idle.sh",
                     t0=t0, argv=argv_log)
        return
    if card is not None and (not isinstance(card, str) or not CARD_RE.match(card)):
        broker._deny(conn, "restart-when-idle: invalid OMP_RESTART_CARD", t0=t0, argv=argv_log)
        return
    # The notices go to the pane this sandbox runs in (host env), never to a pane the job names.
    host_pane = (broker.base_env.get("HERDR_PANE_ID") or "").strip()
    if pane is not None and pane != host_pane:
        broker._deny(conn, "restart-when-idle: HERDR_PANE_ID/OMP_RESTART_PANE must be this job's own pane",
                     t0=t0, argv=argv_log)
        return
    pane = host_pane if PANE_RE.match(host_pane) else None
    if not isinstance(args, list) or len(args) > 2 or not all(isinstance(a, str) and RESTART_ARG_RE.match(a) for a in args):
        broker._deny(conn, "restart-when-idle: arguments must be [rev] [timeout]", t0=t0, argv=argv_log)
        return
    cmd = [SYSTEMD_RUN_BIN, "--user", "--collect", "--quiet", "-p", "KillMode=process"]
    if card:
        cmd += ["-E", f"OMP_RESTART_CARD={card}"]
    if pane:
        cmd += ["-E", f"HERDR_PANE_ID={pane}"]
    cmd += [real_script, *args]
    runner = getattr(broker, "restart_runner", None)
    if runner is not None:
        rc = runner(cmd)
    else:
        try:
            cp = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False, env=broker.base_env,
                                cwd=os.path.dirname(os.path.dirname(real_script)))
            rc = cp.returncode
            if cp.stdout:
                _frame(conn, "stdout", cp.stdout)
            if cp.stderr:
                _frame(conn, "stderr", cp.stderr)
        except Exception as e:  # noqa: BLE001
            _frame(conn, "stderr", f"mc-host-gate: systemd-run failed: {e}\n")
            rc = 126
    if rc == 0:
        _frame(conn, "stderr", "mc-host-gate: queued scripts/restart-when-idle.sh on the host (systemd --user)\n")
    import mc_push_broker

    mc_push_broker._send_frame(conn, {"type": "exit", "code": int(rc)})
    _audit_allow(broker, os.path.dirname(os.path.dirname(real_script)), "", argv_log, rc, t0)



def _clean_git_env(base_env: dict[str, str] | None) -> dict[str, str]:
    env = dict(os.environ if base_env is None else base_env)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_NO_REPLACE_OBJECTS"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_ALLOW_PROTOCOL"] = "https:ssh:file"
    return env


def _verify_safe_dir(root: str, path: str, *, create: bool = False, mode: int = 0o755) -> tuple[bool, str]:
    import mc_isolate

    real_root = os.path.realpath(root)
    abs_path = os.path.abspath(path)
    if not mc_isolate._is_under(abs_path, real_root):
        return False, f"path escapes root {real_root}: {path}"
    if mc_isolate._has_symlink_component(real_root, abs_path):
        return False, f"symlink component along path: {path}"
    if os.path.lexists(path):
        if os.path.islink(path) or not os.path.isdir(path):
            return False, f"expected directory, found non-directory: {path}"
        return True, ""
    if not create:
        return True, ""
    try:
        os.makedirs(path, mode=mode, exist_ok=True)
    except OSError as e:
        return False, f"failed to create directory {path}: {e}"
    if mc_isolate._has_symlink_component(real_root, path) or os.path.islink(path) or not os.path.isdir(path):
        return False, f"unsafe directory after creation: {path}"
    return True, ""


def _verify_safe_file_or_absent(root: str, path: str) -> tuple[bool, str]:
    import mc_isolate

    real_root = os.path.realpath(root)
    abs_path = os.path.abspath(path)
    if not mc_isolate._is_under(abs_path, real_root):
        return False, f"path escapes root {real_root}: {path}"
    if mc_isolate._has_symlink_component(real_root, os.path.dirname(abs_path)):
        return False, f"symlink component in parent directory of {path}"
    if not os.path.lexists(path):
        return True, ""
    try:
        st = os.lstat(path)
    except OSError as e:
        return False, f"lstat failed on {path}: {e}"
    if not stat.S_ISREG(st.st_mode):
        return False, f"expected regular file, found symlink or special file: {path}"
    return True, ""


def _verify_openbb_config_files(home: str) -> tuple[bool, str]:
    import mc_isolate

    real_home = os.path.realpath(home)
    cfg_dir = os.path.join(real_home, ".config", "vertex")
    if mc_isolate._has_symlink_component(real_home, cfg_dir):
        return False, f"symlink component in {cfg_dir}"
    uid = os.getuid()
    for name in ("openbb.env", "openbb-key"):
        p = os.path.join(cfg_dir, name)
        try:
            st = os.lstat(p)
        except OSError:
            return False, f"missing {p}"
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != uid or stat.S_IMODE(st.st_mode) != 0o600:
            return False, f"{p} must be a plain mode-0600 single-link file owned by current user"
    return True, ""


def _resolve_remote_head(
    origin_url: str, *, git_bin: str, base_env: dict[str, str] | None
) -> tuple[bool, str, tuple[str, str]]:
    if not origin_url or origin_url.startswith("-") or any(c in origin_url for c in ("\x00", "\r", "\n")):
        return False, "invalid pre-bwrap origin URL", ("", "")
    cmd = [
        git_bin, "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false",
        "-c", "protocol.ext.allow=never", "ls-remote", "--", origin_url,
        "HEAD", "refs/heads/main", "refs/heads/master",
    ]
    try:
        cp = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False, env=_clean_git_env(base_env))
    except Exception as e:  # noqa: BLE001
        return False, f"git ls-remote failed: {e}", ("", "")
    if cp.returncode != 0:
        err = (cp.stderr or cp.stdout or "").strip()[:240]
        return False, f"git ls-remote failed ({err or f'exit {cp.returncode}'})", ("", "")
    refs: dict[str, str] = {}
    for line in cp.stdout.splitlines():
        parts = line.strip().split("\t")
        if len(parts) == 2 and re.fullmatch(r"[0-9a-f]{40}", parts[0]):
            refs[parts[1]] = parts[0]
    for ref_name in ("HEAD", "refs/heads/main", "refs/heads/master"):
        if ref_name in refs:
            return True, "", (refs[ref_name], ref_name)
    return False, "origin has no HEAD/main/master ref", ("", "")


MINIMAL_BARE_GIT_CONFIG = (
    "[core]\n"
    "\trepositoryformatversion = 0\n"
    "\tfilemode = true\n"
    "\tbare = true\n"
    "[transfer]\n"
    "\tfsckObjects = true\n"
    "[fetch]\n"
    "\tfsckObjects = true\n"
)


def _reset_minimal_git_config(git_dir: str, *, bare: bool) -> str:
    cfg_path = os.path.join(git_dir, "config")
    if os.path.islink(cfg_path):
        os.unlink(cfg_path)
    text = MINIMAL_BARE_GIT_CONFIG if bare else MINIMAL_BARE_GIT_CONFIG.replace("bare = true", "bare = false")
    fd = os.open(cfg_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(cfg_path, 0o600)
    return cfg_path


def _mirror_git_prefix(git_bin: str, mirror_dir: str) -> list[str]:
    return [
        git_bin, "--git-dir", mirror_dir, "--no-replace-objects",
        "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never",
    ]


def _sync_trusted_mirror(
    mirror_dir: str,
    origin_url: str,
    remote_head: str,
    ref_name: str,
    *,
    git_bin: str,
    base_env: dict[str, str] | None,
    sha: str | None = None,
) -> tuple[bool, str]:
    env = _clean_git_env(base_env)
    if not os.path.isfile(os.path.join(mirror_dir, "HEAD")):
        os.makedirs(mirror_dir, mode=0o700, exist_ok=True)
        cp_init = subprocess.run(
            [git_bin, "init", "--bare", "--quiet", mirror_dir],
            capture_output=True, text=True, timeout=30, check=False, env=env,
        )
        if cp_init.returncode != 0:
            return False, f"mirror init failed: {(cp_init.stderr or '').strip()[:200]}"
    _reset_minimal_git_config(mirror_dir, bare=True)
    prefix = _mirror_git_prefix(git_bin, mirror_dir)
    # Skip fetch only when remote_head (and requested sha, if given) are already valid commits in the mirror.
    chk_head = subprocess.run(
        [*prefix, "cat-file", "-e", f"{remote_head}^{{commit}}"],
        capture_output=True, text=True, timeout=15, check=False, env=env,
    )
    chk_sha_ok = True
    if sha and chk_head.returncode == 0:
        chk_sha = subprocess.run(
            [*prefix, "cat-file", "-e", f"{sha}^{{commit}}"],
            capture_output=True, text=True, timeout=15, check=False, env=env,
        )
        chk_sha_ok = chk_sha.returncode == 0
    if chk_head.returncode == 0 and chk_sha_ok:
        return True, ""
    fetch_cmd = [
        git_bin, "--git-dir", mirror_dir,
        "-c", "transfer.fsckObjects=true",
        "-c", "fetch.fsckObjects=true",
        "-c", f"core.hooksPath={os.devnull}",
        "-c", "core.fsmonitor=false",
        "-c", "protocol.ext.allow=never",
        "fetch", "--no-tags", "--force", "--", origin_url, f"{ref_name}:refs/heads/origin-default",
    ]
    try:
        cp = subprocess.run(fetch_cmd, capture_output=True, text=True, timeout=120, check=False, env=env)
    except Exception as e:  # noqa: BLE001
        return False, f"mirror fetch failed: {e}"
    if cp.returncode != 0:
        err = (cp.stderr or cp.stdout or "").strip()[:240]
        return False, f"mirror fetch failed ({err or f'exit {cp.returncode}'})"
    return True, ""


def _validate_common_dir_for_ingest(common_dir: str, install_base: str) -> tuple[bool, str]:
    # Reject git tampering paths inside sandbox-writable common_dir.
    replace_dir = os.path.join(common_dir, "refs", "replace")
    if os.path.islink(replace_dir):
        return False, "common_dir refs/replace is a symlink"
    if os.path.isdir(replace_dir):
        for _root, dirs, files in os.walk(replace_dir):
            if dirs or files:
                return False, "common_dir contains refs/replace entries"
    elif os.path.lexists(replace_dir):
        return False, "common_dir refs/replace is not a directory"

    for rel in (
        os.path.join("info", "grafts"),
        "shallow",
        os.path.join("objects", "info", "alternates"),
        os.path.join("info", "attributes"),
    ):
        cand = os.path.join(common_dir, rel)
        if os.path.lexists(cand):
            return False, f"disallowed git metadata in common_dir: {rel}"

    # Card ingest-install-config-worktree-deny: with extensions.worktreeConfig, mc_isolate.ensure_repo_config_files
    # creates an EMPTY config.worktree for every linked worktree on the host at each job start, and the sandbox gets
    # it read-only. Empty = no settings, same as absent. Any content, a symlink or a non-file stays refused.
    wt_cfg_rel = os.path.join("worktrees", "checkout", "config.worktree")
    wt_cfg = os.path.join(common_dir, wt_cfg_rel)
    if os.path.lexists(wt_cfg):
        if any(os.path.islink(os.path.join(common_dir, *parts)) for parts in (("worktrees",), ("worktrees", "checkout"))):
            return False, f"disallowed git metadata in common_dir: {wt_cfg_rel} (symlinked parent)"
        try:
            st_cfg = os.lstat(wt_cfg)
        except OSError as e:
            return False, f"failed to stat {wt_cfg_rel}: {e}"
        # A hardlink (st_nlink > 1) would let a job write the same inode through another, sandbox-writable name.
        if (
            not stat.S_ISREG(st_cfg.st_mode) or st_cfg.st_size != 0
            or st_cfg.st_nlink != 1 or st_cfg.st_uid != os.getuid()
        ):
            return False, f"disallowed git metadata in common_dir: {wt_cfg_rel} (must be absent or an empty file)"

    hooks_dir = os.path.join(common_dir, "hooks")
    if os.path.islink(hooks_dir) or not os.path.isdir(hooks_dir):
        return False, "common_dir/hooks must be an existing non-symlink directory"

    objects_dir = os.path.join(common_dir, "objects")
    if os.path.islink(objects_dir) or not os.path.isdir(objects_dir):
        return False, "common_dir/objects must be an existing non-symlink directory"

    wt_root = os.path.join(common_dir, "worktrees")
    if os.path.islink(wt_root):
        return False, "common_dir/worktrees is a symlink"

    import mc_isolate

    checkout_dir = os.path.join(install_base, "checkout")
    checkout_git = os.path.join(checkout_dir, ".git")
    if mc_isolate._has_symlink_component(os.path.realpath(install_base), checkout_git) or os.path.islink(checkout_git):
        return False, f"symlink component on {checkout_git}"
    wt_co = os.path.join(wt_root, "checkout")
    expected_wt_co = os.path.realpath(wt_co)
    if os.path.lexists(checkout_git):
        if os.path.isdir(checkout_git):
            return False, f"{checkout_git} must be a gitdir file, not a directory"
        if not os.path.isfile(checkout_git):
            return False, f"{checkout_git} must be a regular file"
        try:
            fd_cg = os.open(checkout_git, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            with os.fdopen(fd_cg, "r", encoding="utf-8") as f:
                raw_cg = f.read(4096).strip()
        except OSError as e:
            return False, f"failed to read {checkout_git}: {e}"
        if not raw_cg.startswith("gitdir:"):
            return False, f"{checkout_git} missing gitdir: header"
        target_gd = raw_cg.split(":", 1)[1].strip()
        resolved_target = os.path.realpath(os.path.join(checkout_dir, target_gd))
        if resolved_target != expected_wt_co:
            return False, f"{checkout_git} gitdir escapes common_dir/worktrees/checkout"

    if os.path.lexists(wt_co):
        if os.path.islink(wt_co) or not os.path.isdir(wt_co):
            return False, "common_dir/worktrees/checkout must be a non-symlink directory"
        cd_file = os.path.join(wt_co, "commondir")
        if os.path.lexists(cd_file):
            if os.path.islink(cd_file) or not os.path.isfile(cd_file):
                return False, "worktrees/checkout/commondir must be a regular file"
            try:
                raw_cd = open(cd_file, encoding="utf-8").read().strip()
            except OSError as e:
                return False, f"failed to read worktrees/checkout/commondir: {e}"
            resolved_cd = os.path.realpath(os.path.join(wt_co, raw_cd))
            if resolved_cd != os.path.realpath(common_dir):
                return False, "worktrees/checkout/commondir escapes common_dir"
        gd_file = os.path.join(wt_co, "gitdir")
        if os.path.lexists(gd_file):
            if os.path.islink(gd_file) or not os.path.isfile(gd_file):
                return False, "worktrees/checkout/gitdir must be a regular file"
            try:
                raw_gd = open(gd_file, encoding="utf-8").read().strip()
            except OSError as e:
                return False, f"failed to read worktrees/checkout/gitdir: {e}"
            if os.path.realpath(os.path.join(wt_co, raw_gd)) != os.path.realpath(checkout_git):
                return False, "worktrees/checkout/gitdir does not point to vertex-openbb/checkout/.git"
    return True, ""


def _read_safe_host_wt_head(common_dir: str, mirror_dir: str, *, git_bin: str, git_env: dict[str, str]) -> str | None:
    wt_head = os.path.join(common_dir, "worktrees", "checkout", "HEAD")
    if not os.path.lexists(wt_head) or os.path.islink(wt_head):
        return None
    try:
        fd = os.open(wt_head, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            cand = f.read(128).strip()
    except OSError:
        return None
    if not re.fullmatch(r"[0-9a-f]{40}", cand):
        return None
    cp = subprocess.run(
        [*_mirror_git_prefix(git_bin, mirror_dir), "cat-file", "-e", f"{cand}^{{commit}}"],
        capture_output=True, text=True, timeout=15, check=False, env=git_env,
    )
    return cand if cp.returncode == 0 else None


def _write_index_from_mirror(
    mirror_dir: str, sha: str, dest_index: str, *, git_bin: str, git_env: dict[str, str]
) -> tuple[bool, str]:
    parent = os.path.dirname(dest_index)
    tmp_idx = os.path.join(parent, f".index-{secrets.token_hex(6)}.tmp")
    idx_env = {**git_env, "GIT_INDEX_FILE": tmp_idx}
    try:
        cp = subprocess.run(
            [*_mirror_git_prefix(git_bin, mirror_dir), "read-tree", sha],
            capture_output=True, text=True, timeout=30, check=False, env=idx_env,
        )
        if cp.returncode != 0:
            return False, f"read-tree failed: {(cp.stderr or cp.stdout or '').strip()[:200]}"
        os.replace(tmp_idx, dest_index)
        return True, ""
    except OSError as e:
        return False, f"failed to write git index: {e}"
    finally:
        if os.path.lexists(tmp_idx):
            try:
                os.unlink(tmp_idx)
            except OSError:
                pass


def _prepare_broker_gitdir(
    broker_gitdir: str,
    install_base: str,
    full_sha: str,
    req_dir: str,
    *,
    common_dir: str | None = None,
    mirror_dir: str | None = None,
    git_bin: str | None = None,
    git_env: dict[str, str] | None = None,
) -> tuple[bool, str, str]:
    """Wipe and recreate a fresh private broker-owned gitdir (RO inside bwrap) to bind over <common_dir> in Phase 1.
    Eliminates concurrent TOCTOU tampering from sandbox-writable <common_dir> and cross-run persistence."""
    ok, err = _verify_safe_dir(install_base, broker_gitdir, create=False)
    if not ok:
        return False, err, ""
    if os.path.lexists(broker_gitdir):
        if os.path.islink(broker_gitdir):
            return False, f"broker_gitdir is a symlink: {broker_gitdir}", ""
        shutil.rmtree(broker_gitdir)
    ok, err = _verify_safe_dir(install_base, broker_gitdir, create=True, mode=0o700)
    if not ok:
        return False, err, ""
    for sub in ("objects", "refs", os.path.join("refs", "heads"), "hooks", "worktrees"):
        ok, err = _verify_safe_dir(broker_gitdir, os.path.join(broker_gitdir, sub), create=True, mode=0o700)
        if not ok:
            return False, err, ""
    head_path = os.path.join(broker_gitdir, "HEAD")
    with open(head_path, "w", encoding="utf-8") as f:
        f.write("ref: refs/heads/main\n")
    _reset_minimal_git_config(broker_gitdir, bare=False)
    ro_cfg = os.path.join(req_dir, "broker-git-config")
    shutil.copyfile(os.path.join(broker_gitdir, "config"), ro_cfg)
    os.chmod(ro_cfg, 0o600)
    # Seed worktrees/checkout HEAD + index cleanly from trusted mirror when install_base/checkout/.git exists.
    checkout_git = os.path.join(install_base, "checkout", ".git")
    wt_co = os.path.join(broker_gitdir, "worktrees", "checkout")
    if os.path.isfile(checkout_git):
        ok, err = _verify_safe_dir(broker_gitdir, wt_co, create=True, mode=0o700)
        if not ok:
            return False, err, ""
        seed_sha = full_sha
        if common_dir and mirror_dir and git_bin and git_env:
            prev_sha = _read_safe_host_wt_head(common_dir, mirror_dir, git_bin=git_bin, git_env=git_env)
            if prev_sha:
                seed_sha = prev_sha
        for fname, content in (
            ("gitdir", os.path.realpath(checkout_git) + "\n"),
            ("commondir", "../..\n"),
            ("HEAD", seed_sha + "\n"),
        ):
            with open(os.path.join(wt_co, fname), "w", encoding="utf-8") as f:
                f.write(content)
        if mirror_dir and git_bin and git_env and os.path.isfile(os.path.join(mirror_dir, "HEAD")):
            ok_idx, err_idx = _write_index_from_mirror(
                mirror_dir, seed_sha, os.path.join(wt_co, "index"), git_bin=git_bin, git_env=git_env
            )
            if not ok_idx:
                return False, err_idx, ""
    return True, "", ro_cfg


def _sync_host_worktree_metadata(
    common_dir: str,
    install_base: str,
    mirror_dir: str,
    full_sha: str,
    *,
    git_bin: str,
    git_env: dict[str, str],
) -> tuple[bool, str]:
    """Sync host <common_dir>/worktrees/checkout/{HEAD,index,gitdir,commondir,locked} after Phase 1 succeeds,
    so host `git status` is clean and manual unsandboxed `install.sh <old-sha>` rollbacks succeed."""
    checkout_git = os.path.join(install_base, "checkout", ".git")
    if not os.path.isfile(checkout_git) or os.path.islink(checkout_git):
        return True, ""
    ok, err = _verify_safe_dir(common_dir, os.path.join(common_dir, "worktrees"), create=True, mode=0o755)
    if not ok:
        return False, err
    wt_co = os.path.join(common_dir, "worktrees", "checkout")
    ok, err = _verify_safe_dir(common_dir, wt_co, create=True, mode=0o755)
    if not ok:
        return False, err
    # Ensure full_sha exists in host common_dir/objects so host git commands resolve HEAD cleanly.
    chk = subprocess.run(
        [git_bin, "--git-dir", common_dir, "--no-replace-objects",
         "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false",
         "cat-file", "-e", f"{full_sha}^{{commit}}"],
        capture_output=True, text=True, timeout=15, check=False, env=git_env,
    )
    if chk.returncode != 0:
        cp_f = subprocess.run(
            [git_bin, "--git-dir", common_dir, "--no-replace-objects",
             "-c", "transfer.fsckObjects=true", "-c", "fetch.fsckObjects=true",
             "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false",
             "-c", "protocol.ext.allow=never",
             "fetch", "--no-tags", "--no-write-fetch-head", "--", mirror_dir, full_sha],
            capture_output=True, text=True, timeout=60, check=False, env=git_env,
        )
        if cp_f.returncode != 0:
            return False, f"failed to sync commit to host common_dir: {(cp_f.stderr or '').strip()[:200]}"
    for fname, content in (
        ("gitdir", os.path.realpath(checkout_git) + "\n"),
        ("commondir", "../..\n"),
        ("locked", "Live deploy worktree for vertex-openbb.service\n"),
        ("HEAD", full_sha + "\n"),
    ):
        dest = os.path.join(wt_co, fname)
        ok, err = _verify_safe_file_or_absent(common_dir, dest)
        if not ok:
            return False, err
        tmp = os.path.join(wt_co, f".{fname}-{secrets.token_hex(6)}.tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(content)
            os.replace(tmp, dest)
        finally:
            if os.path.lexists(tmp):
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
    idx_dest = os.path.join(wt_co, "index")
    ok, err = _verify_safe_file_or_absent(common_dir, idx_dest)
    if not ok:
        return False, err
    return _write_index_from_mirror(mirror_dir, full_sha, idx_dest, git_bin=git_bin, git_env=git_env)


def _write_ingest_phase1_shims(bin_dir: str, *, py_exe: str, real_install: str) -> None:
    os.makedirs(bin_dir, mode=0o700, exist_ok=True)
    os.chmod(bin_dir, 0o700)

    install_shim = (
        f"#!{py_exe}\n"
        "import os, stat, sys\n"
        "home = os.path.realpath(os.environ['MC_INGEST_HOME'])\n"
        "base = os.path.realpath(os.environ['MC_INGEST_BASE'])\n"
        "real_install = os.environ['MC_INGEST_REAL_INSTALL']\n"
        "args = sys.argv[1:]\n"
        "mode_str = None\n"
        "pos = []\n"
        "i = 0\n"
        "end_opts = False\n"
        "while i < len(args):\n"
        "    a = args[i]\n"
        "    if end_opts or not a.startswith('-') or a == '-':\n"
        "        pos.append(a)\n"
        "        i += 1\n"
        "        continue\n"
        "    if a == '--':\n"
        "        end_opts = True\n"
        "        i += 1\n"
        "        continue\n"
        "    if a == '-D':\n"
        "        i += 1\n"
        "        continue\n"
        "    if a in ('-m', '--mode'):\n"
        "        if i + 1 >= len(args):\n"
        "            print('mc-host-gate: install shim missing mode', file=sys.stderr)\n"
        "            raise SystemExit(126)\n"
        "        mode_str = args[i + 1]\n"
        "        i += 2\n"
        "        continue\n"
        "    if a.startswith('--mode='):\n"
        "        mode_str = a.split('=', 1)[1]\n"
        "        i += 1\n"
        "        continue\n"
        "    if a.startswith('-m') and len(a) > 2:\n"
        "        mode_str = a[2:]\n"
        "        i += 1\n"
        "        continue\n"
        "    if a.startswith('-Dm') and len(a) > 3:\n"
        "        mode_str = a[3:]\n"
        "        i += 1\n"
        "        continue\n"
        "    print(f'mc-host-gate: install shim refused option: {a}', file=sys.stderr)\n"
        "    raise SystemExit(126)\n"
        "if len(pos) != 2 or not mode_str:\n"
        "    print('mc-host-gate: install shim requires -m <mode> <src> <dst>', file=sys.stderr)\n"
        "    raise SystemExit(126)\n"
        "try:\n"
        "    mode_val = int(mode_str, 8)\n"
        "except ValueError:\n"
        "    print(f'mc-host-gate: install shim invalid octal mode: {mode_str}', file=sys.stderr)\n"
        "    raise SystemExit(126)\n"
        "src, dst = pos\n"
        "dst_norm = os.path.normpath(os.path.abspath(dst))\n"
        "rig_dir = os.path.join(base, 'checkout', 'infra', 'openbb', 'rig')\n"
        "noop_targets = {\n"
        "    os.path.normpath(os.path.join(home, '.local', 'bin', 'vertex-openbb-run')): (0o700, 'vertex-openbb-run.sh'),\n"
        "    os.path.normpath(os.path.join(home, '.config', 'systemd', 'user', 'vertex-openbb.service')): (0o644, 'vertex-openbb.service'),\n"
        "    os.path.normpath(os.path.join(home, '.config', 'systemd', 'user', 'vertex-openbb.timer')): (0o644, 'vertex-openbb.timer'),\n"
        "}\n"
        "steps_dst = os.path.normpath(os.path.join(base, 'vertex-openbb.steps'))\n"
        "def _check_src(expected_name):\n"
        "    if os.path.islink(src) or not os.path.exists(src):\n"
        "        return False\n"
        "    try:\n"
        "        st = os.lstat(src)\n"
        "    except OSError:\n"
        "        return False\n"
        "    if not stat.S_ISREG(st.st_mode):\n"
        "        return False\n"
        "    return os.path.realpath(src) == os.path.realpath(os.path.join(rig_dir, expected_name))\n"
        "if dst_norm in noop_targets:\n"
        "    want_mode, want_src = noop_targets[dst_norm]\n"
        "    if mode_val != want_mode or not _check_src(want_src):\n"
        "        print(f'mc-host-gate: install shim refused target/mode/source for {dst_norm}', file=sys.stderr)\n"
        "        raise SystemExit(126)\n"
        "    raise SystemExit(0)\n"
        "if dst_norm == steps_dst:\n"
        "    if mode_val != 0o644 or not _check_src('vertex-openbb.steps'):\n"
        "        print(f'mc-host-gate: install shim refused steps install for {dst_norm}', file=sys.stderr)\n"
        "        raise SystemExit(126)\n"
        "    os.execv(real_install, [real_install, *args])\n"
        "print(f'mc-host-gate: install shim refused destination: {dst_norm}', file=sys.stderr)\n"
        "raise SystemExit(126)\n"
    )
    inst_path = os.path.join(bin_dir, "install")
    with open(inst_path, "w", encoding="utf-8") as f:
        f.write(install_shim)
    os.chmod(inst_path, 0o700)

    systemctl_shim = (
        f"#!{py_exe}\n"
        "import os, sys\n"
        "args = sys.argv[1:]\n"
        "if args == ['--user', 'daemon-reload']:\n"
        "    raise SystemExit(0)\n"
        "if args == ['--user', 'enable', '--now', 'vertex-openbb.timer'] and os.environ.get('MC_INGEST_ALLOW_ENABLE') == '1':\n"
        "    raise SystemExit(0)\n"
        "print(f'mc-host-gate: systemctl shim refused args: {args!r}', file=sys.stderr)\n"
        "raise SystemExit(126)\n"
    )
    sc_path = os.path.join(bin_dir, "systemctl")
    with open(sc_path, "w", encoding="utf-8") as f:
        f.write(systemctl_shim)
    os.chmod(sc_path, 0o700)


def _atomic_install_host_files(
    home: str,
    target_blobs: list[tuple[str, int, bytes]],
) -> tuple[bool, str]:
    """Atomically install the three verified vertex-openbb host files with best-effort rollback on error."""
    backups: list[tuple[str, int | None, bytes | None]] = []
    replaced: list[tuple[str, int | None, bytes | None]] = []
    temp_paths: list[str] = []
    try:
        for dest, mode, data in target_blobs:
            ok, err = _verify_safe_dir(home, os.path.dirname(dest), create=True, mode=0o755)
            if not ok:
                return False, err
            ok, err = _verify_safe_file_or_absent(home, dest)
            if not ok:
                return False, err
            if os.path.lexists(dest):
                fd_r = os.open(dest, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
                try:
                    st = os.fstat(fd_r)
                    if not stat.S_ISREG(st.st_mode):
                        return False, f"expected regular file for backup: {dest}"
                    with os.fdopen(fd_r, "rb") as f:
                        fd_r = -1
                        backups.append((dest, stat.S_IMODE(st.st_mode), f.read()))
                finally:
                    if fd_r >= 0:
                        os.close(fd_r)
            else:
                backups.append((dest, None, None))
        for (dest, mode, data), backup in zip(target_blobs, backups):
            parent = os.path.dirname(dest)
            tmp_name = f".vertex-openbb-stage-{secrets.token_hex(6)}.tmp"
            tmp_path = os.path.join(parent, tmp_name)
            temp_paths.append(tmp_path)
            fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode)
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
            except Exception:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
                raise
            os.chmod(tmp_path, mode)
            os.replace(tmp_path, dest)
            temp_paths.remove(tmp_path)
            replaced.append(backup)
        return True, ""
    except OSError as e:
        for tp in temp_paths:
            try:
                os.unlink(tp)
            except OSError:
                pass
        for dest, old_mode, old_data in reversed(replaced):
            try:
                if old_data is None:
                    os.unlink(dest)
                else:
                    rb_tmp = os.path.join(os.path.dirname(dest), f".vertex-openbb-rb-{secrets.token_hex(6)}.tmp")
                    fd = os.open(rb_tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, old_mode or 0o600)
                    with os.fdopen(fd, "wb") as f:
                        f.write(old_data)
                    if old_mode is not None:
                        os.chmod(rb_tmp, old_mode)
                    os.replace(rb_tmp, dest)
            except OSError:
                pass
        return False, f"atomic host install failed: {e}"


def _run_host_systemctl(broker: Any, args: list[str]) -> tuple[int, str, str]:
    cmd = [broker.systemctl_bin, *args]
    runner = getattr(broker, "systemctl_runner", None)
    if runner is not None:
        return runner(cmd)
    env = dict(broker.base_env)
    if not env.get("XDG_RUNTIME_DIR"):
        env["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"
    try:
        cp = subprocess.run(cmd, capture_output=True, text=True, timeout=INGEST_SYSTEMCTL_TIMEOUT_S, check=False, env=env)
        return cp.returncode, cp.stdout or "", cp.stderr or ""
    except Exception as e:  # noqa: BLE001
        return 126, "", f"mc-host-gate: systemctl failed: {e}\n"


def _sibling_pb_dirs(info: dict[str, Any]) -> list[str]:
    own_dir = os.path.realpath(info["dir"])
    parent = os.path.dirname(own_dir)
    if not os.path.isdir(parent):
        return []
    out: list[str] = []
    try:
        for entry in sorted(os.listdir(parent)):
            cand_prof = os.path.realpath(os.path.join(parent, entry))
            if cand_prof == own_dir:
                continue
            cand_pb = os.path.join(cand_prof, "pb")
            if os.path.isdir(cand_pb):
                out.append(cand_pb)
    except OSError:
        return []
    return out


def _op_ingest_install(broker: Any, conn: socket.socket, req: dict[str, Any], t0: float, checkouts: list[str]) -> None:
    import mc_isolate
    import mc_push_broker

    repo = req.get("repo")
    sha = req.get("sha")
    enable = req.get("enable", False)
    argv_log = ["ingest-install", str(repo), str(sha), "--enable" if enable is True else ""]

    if mc_isolate.normalize_profile(broker.profile) != "ingest-install":
        broker._deny(conn, f"ingest-install: profile {broker.profile!r} is not allowed to run ingest-install",
                     t0=t0, argv=argv_log)
        return
    if not isinstance(enable, bool):
        broker._deny(conn, "ingest-install: enable must be a boolean", t0=t0, argv=argv_log)
        return
    if not isinstance(sha, str) or not INGEST_SHA_RE.fullmatch(sha):
        broker._deny(conn, f"ingest-install: invalid commit SHA {sha!r}", t0=t0, argv=argv_log)
        return
    if not isinstance(repo, str) or not repo or os.path.realpath(repo) not in checkouts:
        broker._deny(conn, f"ingest-install: {repo!r} is not a protected checkout of this job's repo",
                     t0=t0, argv=argv_log)
        return

    toplevel = os.path.realpath(repo)
    # Card ingest-install-main-checkout-stale: install.sh comes from the trusted mirror at full_sha and runs from a
    # broker-owned skeleton tree bound read-only over <toplevel>. The main checkout's working tree (its commit can be
    # older than the commit that added install.sh) is neither required nor visible to install.sh.
    install_script = os.path.join(toplevel, INGEST_INSTALL_REL)

    git_bin = mc_push_broker.resolve_real_git(broker.info.get("bin_dir"))
    dirs = mc_push_broker._resolve_repo_dirs(toplevel, git_bin=git_bin)
    if dirs is None or dirs[0] != toplevel:
        broker._deny(conn, f"ingest-install: not a git worktree root: {toplevel}", t0=t0, cwd=toplevel, argv=argv_log)
        return
    _top, git_dir, common_dir = dirs
    if common_dir != os.path.join(toplevel, ".git") or git_dir != common_dir:
        broker._deny(conn, f"ingest-install: {toplevel} is not a main checkout (common dir {common_dir})",
                     t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
        return

    origin_url = getattr(broker, "origin_urls", {}).get(common_dir)
    if not origin_url:
        broker._deny(conn, f"ingest-install: no pre-bwrap origin URL recorded for {common_dir}",
                     t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
        return
    if not _ingest_origin_allowed(origin_url):
        # No URL in the message: a URL can carry credentials, and the message reaches the sandbox and the audit log.
        broker._deny(conn, f"ingest-install: origin of {toplevel} is not the vertex-openbb repo",
                     t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
        return

    home = os.path.realpath(broker.info["home"])
    install_base = os.path.join(home, ".local", "share", "vertex-openbb")
    pnpm_store_dir = os.path.join(home, ".local", "share", "pnpm", "store")
    run_lock_dir = os.path.join(home, ".local", "state", "tick-runner", "vertex-openbb")
    run_lock_path = os.path.join(run_lock_dir, "run.lock")
    cache_root = os.path.join(install_base, ".broker-cache")
    broker_gitdir = os.path.join(install_base, ".broker-gitdir")
    state_root = os.path.realpath(broker.state_dir)
    os.makedirs(state_root, mode=0o700, exist_ok=True)
    mirror_dir = os.path.join(state_root, "vertex-openbb-mirror.git")

    # Serialize concurrent ingest-install requests across broker sessions in user-private broker.state_dir.
    op_lock_path = os.path.join(state_root, "vertex-openbb-ingest-install.lock")
    try:
        op_lock_fd = _acquire_lock(op_lock_path, conn, timeout_s=INGEST_LOCK_WAIT_S)
    except OSError as e:
        broker._deny(conn, f"ingest-install: failed to acquire lock {op_lock_path}: {e}",
                     t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
        return
    if op_lock_fd is None:
        broker._deny(conn, f"ingest-install: {op_lock_path} still held after {INGEST_LOCK_WAIT_S}s",
                     t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
        return

    req_dir: str | None = None
    try:
        ok, err = _verify_openbb_config_files(home)
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        for d, do_create in (
            (install_base, True),
            (pnpm_store_dir, True),
            (run_lock_dir, True),
            (os.path.join(home, ".local", "bin"), False),
            (os.path.join(home, ".config", "systemd", "user"), False),
        ):
            ok, err = _verify_safe_dir(home, d, create=do_create, mode=0o755)
            if not ok:
                broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return

        for fcheck in (
            run_lock_path,
            *(os.path.join(home, *dest_parts) for _g, dest_parts, _m in INGEST_TARGET_SPECS),
        ):
            ok, err = _verify_safe_file_or_absent(home, fcheck)
            if not ok:
                broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return

        ok, err = _verify_safe_dir(home, cache_root, create=True, mode=0o700)
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        for sub in INGEST_CACHE_SUBDIRS:
            ok, err = _verify_safe_dir(home, os.path.join(cache_root, sub), create=True, mode=0o700)
            if not ok:
                broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return

        ok, err = _verify_safe_dir(state_root, mirror_dir, create=False)
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        ok, err = _validate_common_dir_for_ingest(common_dir, install_base)
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        # Resolve remote default branch head and sync trusted broker-owned mirror.
        head_resolver = getattr(broker, "origin_head_resolver", None)
        if head_resolver is not None:
            ok, err, remote_info = head_resolver(toplevel, common_dir, origin_url)
        else:
            ok, err, remote_info = _resolve_remote_head(origin_url, git_bin=git_bin, base_env=broker.base_env)
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        remote_head, ref_name = remote_info if isinstance(remote_info, tuple) else (str(remote_info), "HEAD")
        if not re.fullmatch(r"[0-9a-f]{40}", remote_head):
            broker._deny(conn, f"ingest-install: invalid remote head {remote_head!r}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        mirror_syncer = getattr(broker, "mirror_syncer", None)
        if mirror_syncer is not None:
            ok, err = mirror_syncer(mirror_dir, origin_url, remote_head, ref_name)
        else:
            ok, err = _sync_trusted_mirror(
                mirror_dir, origin_url, remote_head, ref_name, git_bin=git_bin, base_env=broker.base_env, sha=sha
            )
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        git_env = _clean_git_env(broker.base_env)
        m_prefix = _mirror_git_prefix(git_bin, mirror_dir)
        cp_rev = subprocess.run(
            [*m_prefix, "rev-parse", "--verify", "--quiet", f"{sha}^{{commit}}"],
            capture_output=True, text=True, timeout=15, check=False, env=git_env,
        )
        full_sha = cp_rev.stdout.strip()
        if cp_rev.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40}", full_sha):
            broker._deny(conn, f"ingest-install: commit {sha!r} not found in trusted origin mirror",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        if full_sha != remote_head:
            cp_anc = subprocess.run(
                [*m_prefix, "merge-base", "--is-ancestor", full_sha, remote_head],
                capture_output=True, text=True, timeout=15, check=False, env=git_env,
            )
            if cp_anc.returncode != 0:
                broker._deny(
                    conn,
                    f"ingest-install: commit {full_sha[:12]} is not an ancestor of origin HEAD ({remote_head[:12]})",
                    t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
                )
                return

        # Read trusted blobs from the broker-owned mirror at full_sha.
        def _read_mirror_blob(rel_path: str) -> bytes | None:
            cp_b = subprocess.run(
                [*m_prefix, "cat-file", "blob", f"{full_sha}:{rel_path}"],
                capture_output=True, timeout=15, check=False, env=git_env,
            )
            if cp_b.returncode != 0 or not cp_b.stdout:
                return None
            return cp_b.stdout

        install_sh_bytes = _read_mirror_blob("infra/openbb/rig/install.sh")
        if install_sh_bytes is None:
            broker._deny(conn, f"ingest-install: {full_sha[:12]} missing infra/openbb/rig/install.sh",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        target_blobs: list[tuple[str, int, bytes]] = []
        for git_rel, dest_parts, mode in INGEST_TARGET_SPECS:
            blob = _read_mirror_blob(git_rel)
            if blob is None:
                broker._deny(conn, f"ingest-install: {full_sha[:12]} missing {git_rel}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return
            target_blobs.append((os.path.join(home, *dest_parts), mode, blob))

        req_dir = tempfile.mkdtemp(prefix="ii-", dir=broker.pb_root)
        os.chmod(req_dir, 0o700)

        ok, err, _repo_cfg_binds, _snap = mc_push_broker.snapshot_and_validate_repo_config(
            toplevel, git_dir, common_dir, work_dir=req_dir, home_dir=home, git_bin=git_bin,
            strip_worktree_config=True,
        )
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        ok, err, broker_ro_cfg = _prepare_broker_gitdir(
            broker_gitdir, install_base, full_sha, req_dir,
            common_dir=common_dir, mirror_dir=mirror_dir, git_bin=git_bin, git_env=git_env,
        )
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        config_binds = [(broker_ro_cfg, os.path.join(common_dir, "config"))]

        # Broker-owned skeleton toplevel: <skel>/.git is the mount point for the broker gitdir and
        # <skel>/infra/openbb/rig/install.sh is the mirror-verified snapshot. install.sh resolves its repository
        # from its own path (`git rev-parse --show-toplevel`), so it sees <toplevel> with only these two entries.
        skel_top = os.path.join(req_dir, "top")
        os.makedirs(os.path.join(skel_top, os.path.dirname(INGEST_INSTALL_REL)), mode=0o700)
        os.makedirs(os.path.join(skel_top, ".git"), mode=0o700)
        snap_install_sh = os.path.join(skel_top, INGEST_INSTALL_REL)
        fd_s = os.open(snap_install_sh, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o700)
        with os.fdopen(fd_s, "wb") as f:
            f.write(install_sh_bytes)
        os.chmod(snap_install_sh, 0o500)

        dummy_env = os.path.join(req_dir, "dummy-openbb.env")
        dummy_key = os.path.join(req_dir, "dummy-openbb-key")
        for dp in (dummy_env, dummy_key):
            fd_d = os.open(dp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
            os.close(fd_d)
            os.chmod(dp, 0o600)

        shim_bin_dir = os.path.join(req_dir, "bin")
        real_install = shutil.which("install") or INSTALL_BIN
        _write_ingest_phase1_shims(shim_bin_dir, py_exe=sys.executable, real_install=real_install)

        env_file = os.path.join(req_dir, "env")
        base_path = mc_push_broker.build_broker_env(broker.info, base_env=broker.base_env).get("PATH", "")
        phase1_extra_env = {
            "PATH": f"{shim_bin_dir}{os.pathsep}{base_path}" if base_path else shim_bin_dir,
            "MC_INGEST_HOME": home,
            "MC_INGEST_BASE": install_base,
            "MC_INGEST_REAL_INSTALL": real_install,
            "MC_INGEST_ALLOW_ENABLE": "1" if enable else "0",
            "UV_CACHE_DIR": os.path.join(cache_root, "uv"),
            "UV_LINK_MODE": "copy",
            "UV_PYTHON_INSTALL_DIR": os.path.join(home, ".local", "share", "uv", "python"),
            "BUN_INSTALL_CACHE_DIR": os.path.join(cache_root, "bun"),
            "pnpm_config_cache_dir": os.path.join(cache_root, "pnpm-cache"),
            "pnpm_config_verify_store_integrity": "true",
            "npm_config_cache": os.path.join(cache_root, "npm"),
            "HUSKY": "0",
            "XDG_CACHE_HOME": os.path.join(cache_root, "xdg-cache"),
            "XDG_STATE_HOME": os.path.join(cache_root, "xdg-state"),
            "XDG_CONFIG_HOME": os.path.join(cache_root, "xdg-config"),
            "GIT_NO_REPLACE_OBJECTS": "1",
            "GIT_CONFIG_COUNT": "4",
            "GIT_CONFIG_KEY_0": "core.hooksPath",
            "GIT_CONFIG_VALUE_0": os.devnull,
            "GIT_CONFIG_KEY_1": "core.fsmonitor",
            "GIT_CONFIG_VALUE_1": "false",
            "GIT_CONFIG_KEY_2": "extensions.worktreeConfig",
            "GIT_CONFIG_VALUE_2": "false",
            "GIT_CONFIG_KEY_3": "core.attributesFile",
            "GIT_CONFIG_VALUE_3": os.devnull,
        }
        phase1_unset_env = (
            "pnpm_config_store_dir",
            "pnpm_config_state_dir",
            "pnpm_config_package_import_method",
            *mc_isolate.PNPM10_CACHE_ENV,
            "pnpm_config_manage_package_manager_versions",
            "PNPM_HOME",
            "XDG_DATA_HOME",
        )
        phase1_base_env = {k: v for k, v in broker.base_env.items() if k not in phase1_unset_env}
        broker_env = mc_push_broker.write_broker_env_file(
            env_file, broker.info, base_env=phase1_base_env, extra_env=phase1_extra_env, unset_env=phase1_unset_env
        )

        bash_bin = shutil.which("bash") or BASH_BIN
        install_cmd = [bash_bin, install_script, full_sha] + (["--enable"] if enable else [])
        extra_rw_binds = [(broker_gitdir, common_dir)]
        # systemd sorts mounts parent-first, so <toplevel> (skeleton) is mounted before <toplevel>/.git and its children.
        extra_ro_binds = [
            (skel_top, toplevel),
            (dummy_env, os.path.join(home, ".config", "vertex", "openbb.env")),
            (dummy_key, os.path.join(home, ".config", "vertex", "openbb-key")),
            (os.path.join(mirror_dir, "objects"), os.path.join(common_dir, "objects")),
            (shim_bin_dir, shim_bin_dir),
        ]
        extra_tmpfs = [broker.pb_root]
        ssh_dir = os.path.join(home, ".ssh")
        if os.path.isdir(ssh_dir):
            extra_tmpfs.append(ssh_dir)
        extra_inaccessible = [*_sibling_pb_dirs(broker.info), mirror_dir]

        unit_name = f"mc-ingest-install-{os.getpid()}-{secrets.token_hex(4)}"
        eff_timeout = max(int(broker.timeout_s), INGEST_MIN_TIMEOUT_S)

        ingest_runner = getattr(broker, "ingest_runner", None)
        if ingest_runner is not None:
            rc = ingest_runner(
                conn=conn, cwd=toplevel, cmd=install_cmd, broker_env=broker_env, env_file=env_file,
                config_binds=config_binds, extra_rw_binds=extra_rw_binds, extra_ro_binds=extra_ro_binds,
                extra_tmpfs=extra_tmpfs, extra_inaccessible=extra_inaccessible,
                writable_paths=[install_base, pnpm_store_dir, run_lock_dir],
                unit_name=unit_name, timeout_s=eff_timeout,
            )
        else:
            avail_ok, avail_err = mc_push_broker.check_systemd_push_available(
                sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin
            )
            if not avail_ok:
                broker._deny(conn, f"ingest-install: systemd-run isolation unavailable ({avail_err})",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return
            systemd_argv = mc_push_broker.build_systemd_push_argv(
                broker.info,
                install_cmd,
                cwd=toplevel,
                env_file=env_file,
                unit_name=unit_name,
                sock_dir=broker.sock_dir,
                config_binds=config_binds,
                runtime_dir=broker.runtime_dir,
                timeout_s=eff_timeout,
                env=broker.base_env,
                sudo_bin=broker.sudo_bin,
                systemd_run_bin=broker.systemd_run_bin,
                writable_paths=[install_base, pnpm_store_dir, run_lock_dir],
                exclude_host_protect_under=(install_base,),
                include_worktree_deps=False,
                extra_rw_binds=extra_rw_binds,
                extra_ro_binds=extra_ro_binds,
                extra_tmpfs=extra_tmpfs,
                extra_inaccessible=extra_inaccessible,
                mandatory_ro_extra=[os.path.join(common_dir, "hooks")],
                extra_tmp_check_paths=[install_base, pnpm_store_dir, run_lock_dir, common_dir, broker_gitdir, req_dir, mirror_dir],
            )
            broker._active_unit = unit_name
            try:
                rc = mc_push_broker._stream_subprocess(
                    systemd_argv,
                    conn,
                    timeout_s=eff_timeout,
                    on_cancel=lambda: mc_push_broker._stop_systemd_unit(
                        unit_name, sudo_bin=broker.sudo_bin, systemctl_bin=broker.systemctl_bin
                    ),
                )
            finally:
                broker._active_unit = None

        if rc != 0:
            mc_push_broker._send_frame(conn, {"type": "exit", "code": int(rc)})
            _audit_allow(broker, toplevel, common_dir, argv_log, rc, t0)
            return

        # Phase 2: hold run.lock (O_NOFOLLOW), atomically install the 3 verified files, then run gated systemctl --user.
        ok, err = _verify_safe_dir(home, run_lock_dir, create=True, mode=0o755)
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        try:
            run_lock_fd = _acquire_lock(run_lock_path, conn, timeout_s=INGEST_LOCK_WAIT_S)
        except OSError as e:
            broker._deny(conn, f"ingest-install: unsafe run.lock: {e}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        if run_lock_fd is None:
            broker._deny(conn, f"ingest-install: {run_lock_path} still held after {INGEST_LOCK_WAIT_S}s",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        try:
            ok, err = _sync_host_worktree_metadata(
                common_dir, install_base, mirror_dir, full_sha, git_bin=git_bin, git_env=git_env
            )
            if ok:
                ok, err = _atomic_install_host_files(home, target_blobs)
        finally:
            os.close(run_lock_fd)
        if not ok:
            broker._deny(conn, f"ingest-install: {err}", t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        sc_ops = [["--user", "daemon-reload"]]
        if enable:
            sc_ops.append(["--user", "enable", "--now", "vertex-openbb.timer"])
        for sc_args in sc_ops:
            sc_rc, sc_out, sc_err = _run_host_systemctl(broker, sc_args)
            if sc_out:
                _frame(conn, "stdout", sc_out)
            if sc_err:
                _frame(conn, "stderr", sc_err)
            if sc_rc != 0:
                mc_push_broker._send_frame(conn, {"type": "exit", "code": int(sc_rc)})
                _audit_allow(broker, toplevel, common_dir, argv_log, sc_rc, t0)
                return

        _frame(conn, "stderr", f"mc-host-gate: installed vertex-openbb host files at {full_sha[:12]} and reloaded systemd --user\n")
        mc_push_broker._send_frame(conn, {"type": "exit", "code": 0})
        _audit_allow(broker, toplevel, common_dir, argv_log, 0, t0)
    finally:
        if req_dir and not os.path.islink(req_dir):
            shutil.rmtree(req_dir, ignore_errors=True)
        if os.path.isdir(broker_gitdir) and not os.path.islink(broker_gitdir):
            shutil.rmtree(broker_gitdir, ignore_errors=True)
        os.close(op_lock_fd)


def _atomic_write_text(dest: str, text: str, mode: int) -> None:
    parent = os.path.dirname(dest)
    tmp = os.path.join(parent, f".{os.path.basename(dest)}-{secrets.token_hex(6)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, dest)
    finally:
        if os.path.lexists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def _read_plain_single_link_text(path: str, *, max_bytes: int = 4096) -> tuple[bool, str, str]:
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return False, "missing", ""
    except OSError as e:
        return False, f"failed to open {path}: {e}", ""
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.getuid():
            os.close(fd)
            return False, f"{path} must be a plain single-link file owned by current user", ""
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            return True, "", f.read(max_bytes)
    except OSError as e:
        try:
            os.close(fd)
        except OSError:
            pass
        return False, f"failed to read {path}: {e}", ""


def _atomic_write_in_safe_dir(
    root: str, rel_parts: tuple[str, ...], data: bytes, mode: int, *, create_parents: bool = False
) -> tuple[bool, str]:
    """Walk `root` -> `rel_parts[:-1]` using O_DIRECTORY|O_NOFOLLOW dir_fds, then atomically replace `rel_parts[-1]`."""
    if not rel_parts or any(not p or p in (".", "..") or os.sep in p for p in rel_parts):
        return False, f"invalid relative path parts: {rel_parts!r}"
    uid = os.getuid()
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC
    step_flags = dir_flags | os.O_NOFOLLOW
    try:
        cur_fd = os.open(root, dir_flags)
    except OSError as e:
        return False, f"failed to open root dir {root}: {e}"
    try:
        st_root = os.fstat(cur_fd)
        if not stat.S_ISDIR(st_root.st_mode) or st_root.st_uid != uid:
            return False, f"unsafe root dir {root}"
        for part in rel_parts[:-1]:
            try:
                next_fd = os.open(part, step_flags, dir_fd=cur_fd)
            except FileNotFoundError:
                if not create_parents:
                    return False, f"missing directory component {part!r} under {root}"
                try:
                    os.mkdir(part, 0o755, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                next_fd = os.open(part, step_flags, dir_fd=cur_fd)
            st = os.fstat(next_fd)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid:
                os.close(next_fd)
                return False, f"unsafe directory component {part!r} under {root}"
            os.close(cur_fd)
            cur_fd = next_fd
        leaf = rel_parts[-1]
        tmp_name = f".{leaf}-{secrets.token_hex(6)}.tmp"
        wfd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode, dir_fd=cur_fd)
        try:
            with os.fdopen(wfd, "wb") as f:
                f.write(data)
                f.flush()
                os.fchmod(f.fileno(), mode)
            os.replace(tmp_name, leaf, src_dir_fd=cur_fd, dst_dir_fd=cur_fd)
            return True, ""
        finally:
            try:
                os.unlink(tmp_name, dir_fd=cur_fd)
            except OSError:
                pass
    except OSError as e:
        return False, f"safe write failed for {'/'.join(rel_parts)}: {e}"
    finally:
        try:
            os.close(cur_fd)
        except OSError:
            pass


def _validate_common_dir_for_dashboard(common_dir: str) -> tuple[bool, str]:
    replace_dir = os.path.join(common_dir, "refs", "replace")
    if os.path.islink(replace_dir):
        return False, "common_dir refs/replace is a symlink"
    if os.path.isdir(replace_dir):
        for _root, dirs, files in os.walk(replace_dir):
            if dirs or files:
                return False, "common_dir contains refs/replace entries"
    elif os.path.lexists(replace_dir):
        return False, "common_dir refs/replace is not a directory"

    for rel in (
        os.path.join("info", "grafts"),
        "shallow",
        os.path.join("objects", "info", "alternates"),
        os.path.join("info", "attributes"),
    ):
        if os.path.lexists(os.path.join(common_dir, rel)):
            return False, f"disallowed git metadata in common_dir: {rel}"

    wt_cfg = os.path.join(common_dir, "config.worktree")
    if os.path.lexists(wt_cfg):
        try:
            st_cfg = os.lstat(wt_cfg)
        except OSError as e:
            return False, f"failed to stat config.worktree: {e}"
        if (
            not stat.S_ISREG(st_cfg.st_mode) or st_cfg.st_size != 0
            or st_cfg.st_nlink != 1 or st_cfg.st_uid != os.getuid()
        ):
            return False, "disallowed git metadata in common_dir: config.worktree (must be absent or empty regular file)"

    for sub in ("hooks", "objects"):
        p = os.path.join(common_dir, sub)
        if os.path.islink(p) or not os.path.isdir(p):
            return False, f"common_dir/{sub} must be an existing non-symlink directory"

    for dir_rel in (
        "logs", "refs", os.path.join("refs", "heads"), os.path.join("refs", "remotes"),
        os.path.join("refs", "remotes", "origin"),
        os.path.join("objects", "pack"), os.path.join("objects", "info"),
    ):
        p = os.path.join(common_dir, dir_rel)
        if os.path.lexists(p) and (os.path.islink(p) or not os.path.isdir(p)):
            return False, f"common_dir/{dir_rel} must be a non-symlink directory"

    cfg_path = os.path.join(common_dir, "config")
    try:
        st_c = os.lstat(cfg_path)
    except OSError:
        return False, "common_dir/config must be an existing plain regular file"
    if not stat.S_ISREG(st_c.st_mode) or st_c.st_nlink != 1 or st_c.st_uid != os.getuid():
        return False, "common_dir/config must be a plain single-link regular file owned by current user"

    for file_rel in ("HEAD", "index", "packed-refs", "FETCH_HEAD", "ORIG_HEAD"):
        ok, err = _verify_safe_file_or_absent(common_dir, os.path.join(common_dir, file_rel))
        if not ok:
            return False, err
    return True, ""


def _prepare_dashboard_gitdir(
    gitdir: str,
    branch: str,
    sha: str,
    *,
    mirror_dir: str,
    toplevel: str,
    git_bin: str,
    git_env: dict[str, str],
) -> tuple[bool, str]:
    os.makedirs(gitdir, mode=0o700, exist_ok=True)
    for sub in ("objects", "refs", os.path.join("refs", "heads"), "hooks"):
        os.makedirs(os.path.join(gitdir, sub), mode=0o700, exist_ok=True)
    _reset_minimal_git_config(gitdir, bare=False)
    with open(os.path.join(gitdir, "config"), "a", encoding="utf-8") as f:
        f.write("[core]\n\tlogAllRefUpdates = false\n")
    _atomic_write_text(os.path.join(gitdir, "HEAD"), f"ref: refs/heads/{branch}\n", 0o600)
    _atomic_write_text(os.path.join(gitdir, "refs", "heads", branch), f"{sha}\n", 0o600)
    idx_path = os.path.join(gitdir, "index")
    ok, err = _write_index_from_mirror(mirror_dir, sha, idx_path, git_bin=git_bin, git_env=git_env)
    if not ok:
        return False, err
    priv_env = {**git_env, "GIT_OBJECT_DIRECTORY": os.path.join(mirror_dir, "objects")}
    priv_env.pop("GIT_ALTERNATE_OBJECT_DIRECTORIES", None)
    subprocess.run(
        [
            git_bin, "--git-dir", gitdir, "--work-tree", toplevel, "--no-replace-objects",
            "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false",
            "-c", "extensions.worktreeConfig=false", "-c", f"core.attributesFile={os.devnull}",
            "-c", "core.logAllRefUpdates=false", "-c", "protocol.ext.allow=never",
            "update-index", "-q", "--refresh",
        ],
        capture_output=True, text=True, timeout=30, check=False, env=priv_env,
    )
    return True, ""


def _audit_staged_tree(root: str) -> tuple[bool, str]:
    """Recursively verify a staged dist.next directory contains only current-user regular files and dirs (no symlinks,
    hardlinks, or special files) and includes client/index.html."""
    uid = os.getuid()
    try:
        st_root = os.lstat(root)
    except OSError as e:
        return False, f"staged build missing {root}: {e}"
    if not stat.S_ISDIR(st_root.st_mode) or st_root.st_uid != uid:
        return False, f"staged build root is not an owned directory: {root}"
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        for name in (*dirnames, *filenames):
            p = os.path.join(dirpath, name)
            try:
                st = os.lstat(p)
            except OSError as e:
                return False, f"lstat failed in staged build ({p}): {e}"
            if st.st_uid != uid:
                return False, f"unowned entry in staged build: {p}"
            if stat.S_ISLNK(st.st_mode):
                return False, f"symlink rejected in staged build: {p}"
            if stat.S_ISREG(st.st_mode):
                if st.st_nlink != 1:
                    return False, f"hardlink rejected in staged build: {p}"
            elif not stat.S_ISDIR(st.st_mode):
                return False, f"special file rejected in staged build: {p}"
    idx_html = os.path.join(root, "client", "index.html")
    try:
        st_idx = os.lstat(idx_html)
    except OSError:
        return False, f"staged build missing {idx_html}"
    if not stat.S_ISREG(st_idx.st_mode) or st_idx.st_nlink != 1 or st_idx.st_uid != uid:
        return False, f"staged build client/index.html is not a plain owned regular file: {idx_html}"
    return True, ""


def _chief_dashboard_scope(broker: Any, checkouts: list[str]) -> tuple[str | None, str | None]:
    """Return `(checkout, common_dir)` of the first authorized checkout whose pre-bwrap origin matches mc-dashboard."""
    origin_urls = getattr(broker, "origin_urls", {}) or {}
    for co in checkouts:
        common = os.path.realpath(os.path.join(co, ".git"))
        url = origin_urls.get(common, "")
        if url and _chief_dashboard_origin_allowed(url):
            return co, common
    return None, None


def _op_chief_dashboard_deploy(
    broker: Any, conn: socket.socket, req: dict[str, Any], t0: float, checkouts: list[str]
) -> None:
    import mc_isolate
    import mc_push_broker

    repo = req.get("repo")
    sha = req.get("sha")
    argv_log = ["mc-dashboard-deploy", str(repo), str(sha or "HEAD")]

    if mc_isolate.normalize_profile(broker.profile) != "service-deploy":
        broker._deny(
            conn,
            f"mc-dashboard-deploy: profile {broker.profile!r} is not allowed to run mc-dashboard-deploy",
            t0=t0, argv=argv_log,
        )
        return
    extra_keys = set(req.keys()) - {"op", "token", "cwd", "repo", "sha"}
    if extra_keys:
        broker._deny(
            conn,
            f"mc-dashboard-deploy: unsupported request field(s): {', '.join(sorted(extra_keys))}",
            t0=t0, argv=argv_log,
        )
        return
    if sha is not None and (not isinstance(sha, str) or not CHIEF_DASHBOARD_SHA_RE.fullmatch(sha)):
        broker._deny(conn, f"mc-dashboard-deploy: invalid commit SHA {sha!r}", t0=t0, argv=argv_log)
        return
    if not isinstance(repo, str) or not repo or os.path.realpath(repo) not in checkouts:
        broker._deny(
            conn,
            f"mc-dashboard-deploy: {repo!r} is not a protected checkout of this job's repo",
            t0=t0, argv=argv_log,
        )
        return

    toplevel = os.path.realpath(repo)
    git_bin = mc_push_broker.resolve_real_git(broker.info.get("bin_dir"))
    dirs = mc_push_broker._resolve_repo_dirs(toplevel, git_bin=git_bin)
    if dirs is None or dirs[0] != toplevel:
        broker._deny(conn, f"mc-dashboard-deploy: not a git worktree root: {toplevel}",
                     t0=t0, cwd=toplevel, argv=argv_log)
        return
    _top, git_dir, common_dir = dirs
    if common_dir != os.path.join(toplevel, ".git") or git_dir != common_dir:
        broker._deny(
            conn,
            f"mc-dashboard-deploy: {toplevel} is not a main checkout (common dir {common_dir})",
            t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
        )
        return

    origin_url = getattr(broker, "origin_urls", {}).get(common_dir)
    if not origin_url:
        broker._deny(
            conn,
            f"mc-dashboard-deploy: no pre-bwrap origin URL recorded for {common_dir}",
            t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
        )
        return
    if not _chief_dashboard_origin_allowed(origin_url):
        broker._deny(
            conn,
            f"mc-dashboard-deploy: origin of {toplevel} is not the mc-dashboard repo",
            t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
        )
        return

    home = os.path.realpath(broker.info["home"])
    state_root = os.path.realpath(broker.state_dir)
    os.makedirs(state_root, mode=0o700, exist_ok=True)
    mirror_dir = os.path.join(state_root, "mc-dashboard-mirror.git")
    deployed_sha_stamp = os.path.join(state_root, "mc-dashboard-deployed-sha")
    cache_root = os.path.join(home, ".cache", "mc-mc-dashboard-deploy")
    lock_stamp_path = os.path.join(cache_root, "node_modules-lock.sha256")
    op_lock_path = os.path.join(state_root, "mc-dashboard-deploy.lock")

    try:
        op_lock_fd = _acquire_lock(op_lock_path, conn, timeout_s=CHIEF_DEPLOY_LOCK_WAIT_S)
    except OSError as e:
        broker._deny(conn, f"mc-dashboard-deploy: failed to acquire lock {op_lock_path}: {e}",
                     t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
        return
    if op_lock_fd is None:
        broker._deny(
            conn,
            f"mc-dashboard-deploy: {op_lock_path} still held after {CHIEF_DEPLOY_LOCK_WAIT_S}s",
            t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
        )
        return

    host_lock_fd: int | None = None
    req_dir: str | None = None
    try:
        host_rt = broker.runtime_dir or broker.base_env.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
        if host_rt and os.path.isdir(host_rt) and not os.path.islink(host_rt):
            ok_rt, _ = _verify_safe_dir(os.path.dirname(os.path.abspath(host_rt)), host_rt, create=False)
            if ok_rt:
                host_lock_path = os.path.join(host_rt, "firstmate-deploy.lock")  # old-name-ok: scripts/deploy.sh of the dashboard repo takes this file
                try:
                    host_lock_fd = _acquire_lock(host_lock_path, conn, timeout_s=CHIEF_DEPLOY_LOCK_WAIT_S)
                except OSError as e:
                    broker._deny(conn, f"mc-dashboard-deploy: unsafe host deploy lock {host_lock_path}: {e}",
                                 t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                    return
                if host_lock_fd is None:
                    broker._deny(
                        conn,
                        f"mc-dashboard-deploy: {host_lock_path} still held after {CHIEF_DEPLOY_LOCK_WAIT_S}s",
                        t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
                    )
                    return

        req_dir = tempfile.mkdtemp(prefix="fdd-", dir=broker.pb_root)
        os.chmod(req_dir, 0o700)

        for root_dir, target, do_create, mode in (
            (home, toplevel, False, 0o755),
            (state_root, mirror_dir, False, 0o700),
            (home, cache_root, True, 0o700),
            *((cache_root, os.path.join(cache_root, sub), True, 0o700) for sub in CHIEF_DEPLOY_CACHE_SUBDIRS),
        ):
            ok, err = _verify_safe_dir(root_dir, target, create=do_create, mode=mode)
            if not ok:
                broker._deny(conn, f"mc-dashboard-deploy: {err}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return

        for drel in ("dist", "dist.next", "dist.prev", "node_modules", "scripts", "bin", "traildepot"):
            dp = os.path.join(toplevel, drel)
            if os.path.lexists(dp):
                ok, err = _verify_safe_dir(toplevel, dp, create=False)
                if not ok:
                    broker._deny(conn, f"mc-dashboard-deploy: {err}",
                                 t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                    return

        for froot, fpath in (
            (toplevel, os.path.join(toplevel, "dist", "DEPLOYED_SHA")),
            (toplevel, os.path.join(toplevel, "package.json")),
            (toplevel, os.path.join(toplevel, "package-lock.json")),
            (toplevel, os.path.join(toplevel, CHIEF_DASHBOARD_DEPLOY_REL)),
            (state_root, deployed_sha_stamp),
            (cache_root, lock_stamp_path),
        ):
            ok, err = _verify_safe_file_or_absent(froot, fpath)
            if not ok:
                broker._deny(conn, f"mc-dashboard-deploy: {err}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return

        ok, err = _validate_common_dir_for_dashboard(common_dir)
        if not ok:
            broker._deny(conn, f"mc-dashboard-deploy: {err}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        ok, err, _repo_cfg_binds, _snap = mc_push_broker.snapshot_and_validate_repo_config(
            toplevel, git_dir, common_dir, work_dir=req_dir, home_dir=home, git_bin=git_bin,
            strip_worktree_config=True,
        )
        if not ok:
            broker._deny(conn, f"mc-dashboard-deploy: {err}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        head_resolver = getattr(broker, "origin_head_resolver", None)
        if head_resolver is not None:
            ok, err, remote_info = head_resolver(toplevel, common_dir, origin_url)
        else:
            ok, err, remote_info = _resolve_remote_head(origin_url, git_bin=git_bin, base_env=broker.base_env)
        if not ok:
            broker._deny(conn, f"mc-dashboard-deploy: {err}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        remote_head, ref_name = remote_info if isinstance(remote_info, tuple) else (str(remote_info), "HEAD")
        if not re.fullmatch(r"[0-9a-f]{40}", remote_head):
            broker._deny(conn, f"mc-dashboard-deploy: invalid remote head {remote_head!r}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        mirror_syncer = getattr(broker, "mirror_syncer", None)
        if mirror_syncer is not None:
            ok, err = mirror_syncer(mirror_dir, origin_url, remote_head, ref_name)
        else:
            ok, err = _sync_trusted_mirror(
                mirror_dir, origin_url, remote_head, ref_name, git_bin=git_bin, base_env=broker.base_env, sha=sha
            )
        if not ok:
            broker._deny(conn, f"mc-dashboard-deploy: {err}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        git_env = _clean_git_env(broker.base_env)
        m_prefix = _mirror_git_prefix(git_bin, mirror_dir)
        target_spec = remote_head if sha is None else sha
        cp_rev = subprocess.run(
            [*m_prefix, "rev-parse", "--verify", "--quiet", f"{target_spec}^{{commit}}"],
            capture_output=True, text=True, timeout=15, check=False, env=git_env,
        )
        full_sha = cp_rev.stdout.strip()
        if cp_rev.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40}", full_sha):
            broker._deny(conn, f"mc-dashboard-deploy: commit {target_spec!r} not found in trusted origin mirror",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        if full_sha != remote_head:
            cp_anc = subprocess.run(
                [*m_prefix, "merge-base", "--is-ancestor", full_sha, remote_head],
                capture_output=True, text=True, timeout=15, check=False, env=git_env,
            )
            if cp_anc.returncode != 0:
                broker._deny(
                    conn,
                    f"mc-dashboard-deploy: commit {full_sha[:12]} is not an ancestor of origin HEAD ({remote_head[:12]})",
                    t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
                )
                return

        def _read_mirror_blob(rel_path: str) -> bytes | None:
            cp_b = subprocess.run(
                [*m_prefix, "cat-file", "blob", f"{full_sha}:{rel_path}"],
                capture_output=True, timeout=15, check=False, env=git_env,
            )
            return cp_b.stdout if cp_b.returncode == 0 and cp_b.stdout else None

        required_blobs = (
            "scripts/deploy.sh", "scripts/build-app.mjs", "scripts/v4-parity.mjs", "package.json", "package-lock.json"
        )
        blob_map: dict[str, bytes] = {}
        for rel in required_blobs:
            data = _read_mirror_blob(rel)
            if data is None:
                broker._deny(conn, f"mc-dashboard-deploy: {full_sha[:12]} missing {rel}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return
            blob_map[rel] = data
        lock_sha256 = hashlib.sha256(blob_map["package-lock.json"]).hexdigest()

        old_deployed_sha = ""
        for cand_stamp in (os.path.join(toplevel, "dist", "DEPLOYED_SHA"), deployed_sha_stamp):
            ok_s, _err_s, raw_s = _read_plain_single_link_text(cand_stamp, max_bytes=128)
            cand_val = raw_s.strip() if ok_s else ""
            if re.fullmatch(r"[0-9a-f]{40}", cand_val):
                cp_old = subprocess.run(
                    [*m_prefix, "cat-file", "-e", f"{cand_val}^{{commit}}"],
                    capture_output=True, text=True, timeout=15, check=False, env=git_env,
                )
                if cp_old.returncode == 0:
                    old_deployed_sha = cand_val
                    break

        ok_h, err_h, raw_head = _read_plain_single_link_text(os.path.join(common_dir, "HEAD"), max_bytes=256)
        if not ok_h:
            broker._deny(conn, f"mc-dashboard-deploy: unsafe HEAD: {err_h}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        head_line = raw_head.strip()
        if head_line not in ("ref: refs/heads/master", "ref: refs/heads/main"):
            broker._deny(conn, f"mc-dashboard-deploy: HEAD must be master or main (got {head_line!r})",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        branch = head_line.rsplit("/", 1)[-1]
        loose_ref = os.path.join(common_dir, "refs", "heads", branch)
        if os.path.lexists(loose_ref):
            ok_lr, err_lr, _ = _read_plain_single_link_text(loose_ref, max_bytes=128)
            if not ok_lr:
                broker._deny(conn, f"mc-dashboard-deploy: unsafe branch ref: {err_lr}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return

        mirror_obj_env = {**git_env, "GIT_OBJECT_DIRECTORY": os.path.join(mirror_dir, "objects")}
        mirror_obj_env.pop("GIT_ALTERNATE_OBJECT_DIRECTORIES", None)
        cp_cur = subprocess.run(
            [
                git_bin, "--git-dir", common_dir, "--no-replace-objects",
                "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false",
                "-c", "extensions.worktreeConfig=false", "-c", f"core.attributesFile={os.devnull}",
                "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}^{{commit}}",
            ],
            capture_output=True, text=True, timeout=15, check=False, env=mirror_obj_env,
        )
        cur_head = cp_cur.stdout.strip()
        if cp_cur.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40}", cur_head):
            broker._deny(conn, f"mc-dashboard-deploy: current HEAD on {branch} is not a trusted mirror commit",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return
        if cur_head != full_sha:
            cp_ff = subprocess.run(
                [*m_prefix, "merge-base", "--is-ancestor", cur_head, full_sha],
                capture_output=True, text=True, timeout=15, check=False, env=git_env,
            )
            if cp_ff.returncode != 0:
                broker._deny(
                    conn,
                    f"mc-dashboard-deploy: non-fast-forward ({cur_head[:12]} is not an ancestor of {full_sha[:12]})",
                    t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
                )
                return

        # Verify working tree cleanliness and perform fast-forward via a private broker-owned gitdir (never live common_dir).
        priv_gitdir = os.path.join(req_dir, "priv-gitdir")
        ok_pg, err_pg = _prepare_dashboard_gitdir(
            priv_gitdir, branch, cur_head, mirror_dir=mirror_dir, toplevel=toplevel, git_bin=git_bin, git_env=git_env
        )
        if not ok_pg:
            broker._deny(conn, f"mc-dashboard-deploy: {err_pg}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        priv_git_prefix = [
            git_bin, "--git-dir", priv_gitdir, "--work-tree", toplevel, "--no-replace-objects",
            "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false",
            "-c", "extensions.worktreeConfig=false", "-c", f"core.attributesFile={os.devnull}",
            "-c", "core.logAllRefUpdates=false", "-c", "protocol.ext.allow=never",
        ]
        cp_dirty = subprocess.run(
            [*priv_git_prefix, "diff-index", "--quiet", cur_head, "--"],
            capture_output=True, text=True, timeout=30, check=False, env={**mirror_obj_env, "GIT_OPTIONAL_LOCKS": "0"},
        )
        if cp_dirty.returncode != 0:
            broker._deny(
                conn,
                "mc-dashboard-deploy: main checkout working tree has tracked changes or does not match HEAD",
                t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
            )
            return

        cp_untracked = subprocess.run(
            [*priv_git_prefix, "ls-files", "--others", "--exclude-standard", "--", "scripts", "bin"],
            capture_output=True, text=True, timeout=30, check=False, env={**mirror_obj_env, "GIT_OPTIONAL_LOCKS": "0"},
        )
        if cp_untracked.returncode != 0 or cp_untracked.stdout.strip():
            broker._deny(
                conn,
                f"mc-dashboard-deploy: untracked files in scripts/ or bin/ are not allowed: "
                f"{cp_untracked.stdout.strip()[:200]}",
                t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
            )
            return

        traildepot_private = [
            p for p in (
                os.path.join(toplevel, "traildepot", "secrets"),
                os.path.join(toplevel, "traildepot", "data"),
                os.path.join(toplevel, "traildepot", "backups"),
            )
            if os.path.exists(p)
        ]
        ssh_dir = os.path.join(home, ".ssh")
        extra_tmpfs = [broker.pb_root]
        if os.path.isdir(ssh_dir):
            extra_tmpfs.append(ssh_dir)

        if cur_head != full_sha:
            # Pin refs/heads/origin-default to remote_head in the trusted mirror (covers warm cache hits & non-tip
            # ancestor deploys without needing uploadpack.allowReachableSHA1InWant), then transfer objects into
            # common_dir BEFORE mutating toplevel so a fetch failure never leaves toplevel diverged from HEAD.
            cp_ur = subprocess.run(
                [*m_prefix, "update-ref", "refs/heads/origin-default", remote_head],
                capture_output=True, text=True, timeout=15, check=False, env=git_env,
            )
            if cp_ur.returncode != 0:
                broker._deny(
                    conn,
                    f"mc-dashboard-deploy: mirror update-ref failed: {(cp_ur.stderr or '').strip()[:200]}",
                    t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
                )
                return

            fetch_cmd = [
                git_bin, "--git-dir", common_dir, "--no-replace-objects",
                "-c", "transfer.fsckObjects=true", "-c", "fetch.fsckObjects=true",
                "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false",
                "-c", "extensions.worktreeConfig=false", "-c", f"core.attributesFile={os.devnull}",
                "-c", "core.logAllRefUpdates=false", "-c", "core.sshCommand=false",
                "-c", "protocol.ext.allow=never",
                "fetch", "--no-tags", "--no-write-fetch-head", "--", mirror_dir, "refs/heads/origin-default",
            ]
            if getattr(broker, "dashboard_deploy_runner", None) is None:
                avail_ok, avail_err = mc_push_broker.check_systemd_push_available(
                    sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin
                )
                if not avail_ok:
                    broker._deny(conn, f"mc-dashboard-deploy: systemd-run isolation unavailable ({avail_err})",
                                 t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                    return
                # Always bind a broker-owned minimal git config over common_dir/config (eliminates deleted-config TOCTOU).
                fetch_cfg = os.path.join(req_dir, "fetch-git-config")
                _atomic_write_text(
                    fetch_cfg,
                    MINIMAL_BARE_GIT_CONFIG.replace("bare = true", "bare = false") + "[core]\n\tlogAllRefUpdates = false\n",
                    0o600,
                )
                f_env_file = os.path.join(req_dir, "fetch-env")
                f_unset = ("GIT_SSH", "GIT_SSH_COMMAND", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT")
                f_base = {k: v for k, v in broker.base_env.items() if k not in f_unset}
                mc_push_broker.write_broker_env_file(
                    f_env_file, broker.info, base_env=f_base,
                    extra_env={"GIT_TERMINAL_PROMPT": "0", "GIT_NO_REPLACE_OBJECTS": "1",
                               "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
                               "GIT_ALLOW_PROTOCOL": "file"},
                    unset_env=f_unset,
                )
                f_unit = f"mc-dashboard-fetch-{os.getpid()}-{secrets.token_hex(4)}"
                f_inacc = [*_sibling_pb_dirs(broker.info), *traildepot_private]
                f_argv = mc_push_broker.build_systemd_push_argv(
                    broker.info, fetch_cmd, cwd=toplevel, env_file=f_env_file, unit_name=f_unit,
                    sock_dir=broker.sock_dir, config_binds=[(fetch_cfg, os.path.join(common_dir, "config"))],
                    runtime_dir=broker.runtime_dir, timeout_s=120, env=broker.base_env,
                    sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin,
                    writable_paths=[common_dir], include_worktree_deps=False,
                    extra_ro_binds=[(mirror_dir, mirror_dir)], extra_tmpfs=extra_tmpfs,
                    extra_inaccessible=f_inacc, mandatory_ro_extra=[os.path.join(common_dir, "hooks")],
                    extra_tmp_check_paths=[toplevel, common_dir, req_dir, mirror_dir], private_network=True,
                )
                broker._active_unit = f_unit
                try:
                    cp_fetch = subprocess.run(f_argv, capture_output=True, text=True, timeout=135, check=False)
                except subprocess.TimeoutExpired:
                    mc_push_broker._stop_systemd_unit(f_unit, sudo_bin=broker.sudo_bin, systemctl_bin=broker.systemctl_bin)
                    broker._deny(conn, "mc-dashboard-deploy: object sync timed out",
                                 t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                    return
                except BaseException:
                    mc_push_broker._stop_systemd_unit(f_unit, sudo_bin=broker.sudo_bin, systemctl_bin=broker.systemctl_bin)
                    raise
                finally:
                    broker._active_unit = None
            else:
                fetch_env = {**git_env, "GIT_ALLOW_PROTOCOL": "file"}
                cp_fetch = subprocess.run(fetch_cmd, capture_output=True, text=True, timeout=60, check=False, env=fetch_env)
            if cp_fetch.returncode != 0:
                broker._deny(
                    conn,
                    f"mc-dashboard-deploy: failed syncing objects to host repo: {(cp_fetch.stderr or '').strip()[:240]}",
                    t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
                )
                return

            cp_rt = subprocess.run(
                [*priv_git_prefix, "read-tree", "-m", "-u", cur_head, full_sha],
                capture_output=True, text=True, timeout=60, check=False, env=mirror_obj_env,
            )
            if cp_rt.returncode != 0:
                broker._deny(
                    conn,
                    f"mc-dashboard-deploy: fast-forward checkout failed: {(cp_rt.stderr or cp_rt.stdout).strip()[:240]}",
                    t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
                )
                return

            branch_updated = False

            def _rollback_checkout() -> None:
                subprocess.run(
                    [*priv_git_prefix, "read-tree", "-m", "-u", full_sha, cur_head],
                    capture_output=True, text=True, timeout=60, check=False, env=mirror_obj_env,
                )
                if branch_updated:
                    _atomic_write_in_safe_dir(
                        common_dir, ("refs", "heads", branch), f"{cur_head}\n".encode("ascii"), 0o644,
                        create_parents=True,
                    )

            ok_recheck, err_recheck = _validate_common_dir_for_dashboard(common_dir)
            if not ok_recheck:
                _rollback_checkout()
                broker._deny(conn, f"mc-dashboard-deploy: {err_recheck}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return
            with open(os.path.join(priv_gitdir, "index"), "rb") as f_idx:
                priv_idx_bytes = f_idx.read()
            # Write index, origin ref, and HEAD BEFORE refs/heads/<branch> so refs/heads/<branch> is the final commit point.
            for rel_parts, payload_bytes, fmode, mk_parents in (
                (("index",), priv_idx_bytes, 0o644, False),
                (("refs", "remotes", "origin", branch), f"{remote_head}\n".encode("ascii"), 0o644, True),
                (("HEAD",), f"ref: refs/heads/{branch}\n".encode("ascii"), 0o644, False),
                (("refs", "heads", branch), f"{full_sha}\n".encode("ascii"), 0o644, True),
            ):
                ok_w, err_w = _atomic_write_in_safe_dir(
                    common_dir, rel_parts, payload_bytes, fmode, create_parents=mk_parents
                )
                if not ok_w:
                    _rollback_checkout()
                    broker._deny(conn, f"mc-dashboard-deploy: {err_w}",
                                 t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                    return
                if rel_parts == ("refs", "heads", branch):
                    branch_updated = True

        # Determine if npm ci is needed (missing node_modules/.package-lock.json, stamp mismatch, or lockfile diff).
        nm_dir = os.path.join(toplevel, "node_modules")
        nm_lock = os.path.join(nm_dir, ".package-lock.json")
        need_npm_ci = (not os.path.isdir(nm_dir)) or (not os.path.isfile(nm_lock))
        if not need_npm_ci:
            ok_st, _err_st, raw_stamp = _read_plain_single_link_text(lock_stamp_path, max_bytes=128)
            if ok_st and raw_stamp.strip() != lock_sha256:
                need_npm_ci = True
            elif not ok_st:
                for prev_ref in (cur_head, old_deployed_sha):
                    if prev_ref and prev_ref != full_sha:
                        cp_ld = subprocess.run(
                            [*m_prefix, "diff", "--quiet", prev_ref, full_sha, "--", "package-lock.json"],
                            capture_output=True, text=True, timeout=15, check=False, env=git_env,
                        )
                        if cp_ld.returncode != 0:
                            need_npm_ci = True
                            break

        # Fresh broker-owned read-only gitdir to bind over common_dir in Phase 0.5 and Phase 1 (eliminates live TOCTOU).
        ro_gitdir = os.path.join(req_dir, "ro-gitdir")
        ok_rg, err_rg = _prepare_dashboard_gitdir(
            ro_gitdir, branch, full_sha, mirror_dir=mirror_dir, toplevel=toplevel, git_bin=git_bin, git_env=git_env
        )
        if not ok_rg:
            broker._deny(conn, f"mc-dashboard-deploy: {err_rg}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        extra_ro_binds = [
            (ro_gitdir, common_dir),
            (os.path.join(mirror_dir, "objects"), os.path.join(common_dir, "objects")),
        ]
        extra_inaccessible = [*_sibling_pb_dirs(broker.info), mirror_dir, *traildepot_private]

        phase1_unset_env = (
            "MC_DEPLOY_BUILD", "MC_DEPLOY_GATE", "MC_DEPLOY_RESTART", "MC_OUTDIR", "MC_DIST",
            "MC_DEFAULT_UI", "OMP_KIT_ENV", "MC_WEB_DIR", "CHROME_BIN", "PUPPETEER_CORE",
            "BOT_INSTALL_DIR", "BOT_INSTALL_LOCK", "NODE_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP",
            "npm_config_scripts_prepend_node_path", *mc_isolate.PNPM10_CACHE_ENV, "PNPM_HOME", "XDG_DATA_HOME",
            "pnpm_config_store_dir", "pnpm_config_state_dir", "pnpm_config_package_import_method",
            "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        )
        phase1_base_env = {k: v for k, v in broker.base_env.items() if k not in phase1_unset_env}
        phase1_extra_env = {
            "npm_config_cache": os.path.join(cache_root, "npm"),
            "HUSKY": "0",
            "XDG_CACHE_HOME": os.path.join(cache_root, "xdg-cache"),
            "XDG_STATE_HOME": os.path.join(cache_root, "xdg-state"),
            "XDG_CONFIG_HOME": os.path.join(cache_root, "xdg-config"),
            "GIT_OPTIONAL_LOCKS": "0",
            "GIT_NO_REPLACE_OBJECTS": "1",
            "GIT_CONFIG_COUNT": "4",
            "GIT_CONFIG_KEY_0": "core.hooksPath",
            "GIT_CONFIG_VALUE_0": os.devnull,
            "GIT_CONFIG_KEY_1": "core.fsmonitor",
            "GIT_CONFIG_VALUE_1": "false",
            "GIT_CONFIG_KEY_2": "extensions.worktreeConfig",
            "GIT_CONFIG_VALUE_2": "false",
            "GIT_CONFIG_KEY_3": "core.attributesFile",
            "GIT_CONFIG_VALUE_3": os.devnull,
        }
        eff_timeout = max(int(broker.timeout_s), CHIEF_DEPLOY_MIN_TIMEOUT_S)

        # Phase 0.5: confined npm ci (--ignore-scripts, only node_modules + cache_root writable) when needed.
        if need_npm_ci:
            ok_nm, err_nm = _verify_safe_dir(toplevel, nm_dir, create=True, mode=0o755)
            if not ok_nm:
                broker._deny(conn, f"mc-dashboard-deploy: {err_nm}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return
            npm_env_file = os.path.join(req_dir, "npm-env")
            npm_broker_env = mc_push_broker.write_broker_env_file(
                npm_env_file, broker.info, base_env=phase1_base_env, extra_env=phase1_extra_env,
                unset_env=phase1_unset_env,
            )
            npm_bin = shutil.which("npm") or "/usr/bin/npm"
            npm_cmd = [npm_bin, "ci", "--no-audit", "--no-fund", "--ignore-scripts"]
            npm_unit = f"mc-dashboard-npmci-{os.getpid()}-{secrets.token_hex(4)}"
            npm_runner = getattr(broker, "npm_ci_runner", None)
            if npm_runner is not None:
                npm_rc = npm_runner(
                    conn=conn, cwd=toplevel, cmd=npm_cmd, broker_env=npm_broker_env, env_file=npm_env_file,
                    extra_ro_binds=extra_ro_binds, extra_tmpfs=extra_tmpfs, extra_inaccessible=extra_inaccessible,
                    writable_paths=[nm_dir, cache_root], private_network=False, unit_name=npm_unit,
                    timeout_s=eff_timeout,
                )
            else:
                avail_ok, avail_err = mc_push_broker.check_systemd_push_available(
                    sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin
                )
                if not avail_ok:
                    broker._deny(conn, f"mc-dashboard-deploy: systemd-run isolation unavailable ({avail_err})",
                                 t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                    return
                npm_argv = mc_push_broker.build_systemd_push_argv(
                    broker.info, npm_cmd, cwd=toplevel, env_file=npm_env_file, unit_name=npm_unit,
                    sock_dir=broker.sock_dir, runtime_dir=broker.runtime_dir, timeout_s=eff_timeout,
                    env=broker.base_env, sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin,
                    writable_paths=[nm_dir, cache_root], include_worktree_deps=False,
                    extra_ro_binds=extra_ro_binds, extra_tmpfs=extra_tmpfs, extra_inaccessible=extra_inaccessible,
                    extra_tmp_check_paths=[toplevel, nm_dir, cache_root, common_dir, req_dir, mirror_dir],
                    private_network=False,
                )
                broker._active_unit = npm_unit
                try:
                    npm_rc = mc_push_broker._stream_subprocess(
                        npm_argv, conn, timeout_s=eff_timeout,
                        on_cancel=lambda: mc_push_broker._stop_systemd_unit(
                            npm_unit, sudo_bin=broker.sudo_bin, systemctl_bin=broker.systemctl_bin
                        ),
                    )
                finally:
                    broker._active_unit = None
            if npm_rc != 0:
                mc_push_broker._send_frame(conn, {"type": "exit", "code": int(npm_rc)})
                _audit_allow(broker, toplevel, common_dir, argv_log, npm_rc, t0,
                             extra={"deployed_sha": full_sha, "need_npm_ci": True, "stage": "npm-ci"})
                return
            _atomic_write_text(lock_stamp_path, f"{lock_sha256}\n", 0o600)

        # Phase 1: PrivateNetwork=yes build + v4 parity gate. Live dist/, scripts/, bin/, src/, .git stay read-only.
        dist_next_dir = os.path.join(toplevel, "dist.next")
        if os.path.lexists(dist_next_dir):
            if os.path.islink(dist_next_dir) or not os.path.isdir(dist_next_dir):
                broker._deny(conn, f"mc-dashboard-deploy: unsafe dist.next: {dist_next_dir}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return
            shutil.rmtree(dist_next_dir)
        ok_dn, err_dn = _verify_safe_dir(toplevel, dist_next_dir, create=True, mode=0o755)
        if not ok_dn:
            broker._deny(conn, f"mc-dashboard-deploy: {err_dn}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        # Vite 8 writes node_modules/.vite and node_modules/.vite-temp; Vike 0.4 writes ephemeral +config.js.build-*.mjs
        # inside pages/. Bind an ephemeral copy of pages/ writable over toplevel/pages so host pages/ stays untouched.
        p1_writable = [dist_next_dir, cache_root]
        p1_extra_rw_binds: list[tuple[str, str]] = []
        if os.path.isdir(nm_dir) and not os.path.islink(nm_dir):
            for sub_cache in (".vite", ".vite-temp"):
                cdir = os.path.join(nm_dir, sub_cache)
                ok_vc, err_vc = _verify_safe_dir(nm_dir, cdir, create=True, mode=0o755)
                if not ok_vc:
                    broker._deny(conn, f"mc-dashboard-deploy: {err_vc}",
                                 t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                    return
                p1_writable.append(cdir)
        pages_dir = os.path.join(toplevel, "pages")
        if os.path.lexists(pages_dir):
            ok_pgdir, err_pgdir = _verify_safe_dir(toplevel, pages_dir, create=False)
            if not ok_pgdir:
                broker._deny(conn, f"mc-dashboard-deploy: {err_pgdir}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return
            for dp, dns, fns in os.walk(pages_dir, followlinks=False):
                for nm in (*dns, *fns):
                    if os.path.islink(os.path.join(dp, nm)):
                        broker._deny(conn, f"mc-dashboard-deploy: symlink inside pages/: {nm}",
                                     t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                        return
            req_pages = os.path.join(req_dir, "pages-rw")
            shutil.copytree(pages_dir, req_pages, symlinks=False)
            p1_extra_rw_binds.append((req_pages, pages_dir))
            p1_writable.append(pages_dir)

        env_file = os.path.join(req_dir, "env")
        broker_env = mc_push_broker.write_broker_env_file(
            env_file, broker.info, base_env=phase1_base_env, extra_env=phase1_extra_env,
            unset_env=phase1_unset_env,
        )
        bash_bin = shutil.which("bash") or BASH_BIN
        deploy_cmd = [
            bash_bin, "-c",
            "set -euo pipefail; npm run --silent check:app; "
            "MC_OUTDIR=dist.next ./node_modules/.bin/vike build; "
            "node scripts/v4-parity.mjs --dist dist.next/client",
        ]
        unit_name = f"mc-dashboard-deploy-{os.getpid()}-{secrets.token_hex(4)}"
        deploy_runner = getattr(broker, "dashboard_deploy_runner", None)
        if deploy_runner is not None:
            rc = deploy_runner(
                conn=conn, cwd=toplevel, cmd=deploy_cmd, broker_env=broker_env, env_file=env_file,
                config_binds=[], extra_rw_binds=p1_extra_rw_binds, extra_ro_binds=extra_ro_binds,
                extra_tmpfs=extra_tmpfs, extra_inaccessible=extra_inaccessible, writable_paths=p1_writable,
                private_network=True, need_npm_ci=need_npm_ci, unit_name=unit_name, timeout_s=eff_timeout,
            )
        else:
            avail_ok, avail_err = mc_push_broker.check_systemd_push_available(
                sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin
            )
            if not avail_ok:
                broker._deny(conn, f"mc-dashboard-deploy: systemd-run isolation unavailable ({avail_err})",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return
            systemd_argv = mc_push_broker.build_systemd_push_argv(
                broker.info, deploy_cmd, cwd=toplevel, env_file=env_file, unit_name=unit_name,
                sock_dir=broker.sock_dir, runtime_dir=broker.runtime_dir, timeout_s=eff_timeout,
                env=broker.base_env, sudo_bin=broker.sudo_bin, systemd_run_bin=broker.systemd_run_bin,
                writable_paths=p1_writable, include_worktree_deps=False,
                extra_rw_binds=p1_extra_rw_binds, extra_ro_binds=extra_ro_binds, extra_tmpfs=extra_tmpfs,
                extra_inaccessible=extra_inaccessible,
                extra_tmp_check_paths=[toplevel, dist_next_dir, cache_root, common_dir, req_dir, mirror_dir],
                private_network=True,
            )
            broker._active_unit = unit_name
            try:
                rc = mc_push_broker._stream_subprocess(
                    systemd_argv, conn, timeout_s=eff_timeout,
                    on_cancel=lambda: mc_push_broker._stop_systemd_unit(
                        unit_name, sudo_bin=broker.sudo_bin, systemctl_bin=broker.systemctl_bin
                    ),
                )
            finally:
                broker._active_unit = None

        if rc != 0:
            if os.path.isdir(dist_next_dir) and not os.path.islink(dist_next_dir):
                shutil.rmtree(dist_next_dir, ignore_errors=True)
            mc_push_broker._send_frame(conn, {"type": "exit", "code": int(rc)})
            _audit_allow(broker, toplevel, common_dir, argv_log, rc, t0,
                         extra={"deployed_sha": full_sha, "need_npm_ci": need_npm_ci, "stage": "phase1"})
            return

        # Phase 2: audit dist.next recursively, atomically swap dist, restart units, stamp DEPLOYED_SHA, verify show.
        ok_aud, err_aud = _audit_staged_tree(dist_next_dir)
        if not ok_aud:
            if os.path.isdir(dist_next_dir) and not os.path.islink(dist_next_dir):
                shutil.rmtree(dist_next_dir, ignore_errors=True)
            broker._deny(conn, f"mc-dashboard-deploy: {err_aud}",
                         t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
            return

        dist_dir = os.path.join(toplevel, "dist")
        dist_prev = os.path.join(toplevel, "dist.prev")
        for check_d in (dist_dir, dist_prev):
            if os.path.lexists(check_d) and (os.path.islink(check_d) or not os.path.isdir(check_d)):
                broker._deny(conn, f"mc-dashboard-deploy: unsafe dist target {check_d}",
                             t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log)
                return

        units = ["mc-front.service"]
        if old_deployed_sha and old_deployed_sha != full_sha:
            cp_td = subprocess.run(
                [*m_prefix, "diff", "--quiet", old_deployed_sha, full_sha, "--", "traildepot/"],
                capture_output=True, text=True, timeout=15, check=False, env=git_env,
            )
            if cp_td.returncode == 1:
                units = ["mc-trailbase.service", "mc-front.service"]
            elif cp_td.returncode != 0:
                broker._deny(
                    conn,
                    f"mc-dashboard-deploy: traildepot diff failed (rc {cp_td.returncode})",
                    t0=t0, cwd=toplevel, common_dir=common_dir, argv=argv_log,
                )
                return

        # Unconditionally persist old_deployed_sha into host state_root before moving dist/DEPLOYED_SHA out of dist/,
        # so a failed restart (first broker deploy OR after an intervening manual deploy) preserves the exact prior SHA.
        if old_deployed_sha:
            _atomic_write_text(deployed_sha_stamp, f"{old_deployed_sha}\n", 0o600)

        if os.path.exists(dist_prev):
            shutil.rmtree(dist_prev)
        if os.path.exists(dist_dir):
            os.rename(dist_dir, dist_prev)
        os.rename(dist_next_dir, dist_dir)

        sc_rc, sc_out, sc_err = _run_host_systemctl(broker, ["--user", "restart", *units])
        if sc_out:
            _frame(conn, "stdout", sc_out)
        if sc_err:
            _frame(conn, "stderr", sc_err)
        if sc_rc != 0:
            mc_push_broker._send_frame(conn, {"type": "exit", "code": int(sc_rc)})
            _audit_allow(broker, toplevel, common_dir, argv_log, sc_rc, t0,
                         extra={"deployed_sha": full_sha, "restarted_units": units, "need_npm_ci": need_npm_ci,
                                "stage": "restart"})
            return

        _atomic_write_text(os.path.join(dist_dir, "DEPLOYED_SHA"), f"{full_sha}\n", 0o644)
        _atomic_write_text(deployed_sha_stamp, f"{full_sha}\n", 0o600)

        show_args = [
            "--user", "--no-pager",
            "--property=Id,ActiveState,SubState,MainPID,ActiveEnterTimestamp",
            "show", *units,
        ]
        show_rc, show_out, show_err = _run_host_systemctl(broker, show_args)
        if show_out:
            _frame(conn, "stdout", show_out)
        if show_err:
            _frame(conn, "stderr", show_err)
        _frame(
            conn, "stderr",
            f"mc-host-gate: deployed mc-dashboard at {full_sha[:12]} (restarted: {' '.join(units)})\n",
        )
        mc_push_broker._send_frame(conn, {"type": "exit", "code": int(show_rc)})
        _audit_allow(
            broker, toplevel, common_dir, argv_log, show_rc, t0,
            extra={"deployed_sha": full_sha, "restarted_units": units, "need_npm_ci": need_npm_ci, "show_rc": show_rc},
        )
    finally:
        if req_dir and not os.path.islink(req_dir):
            shutil.rmtree(req_dir, ignore_errors=True)
        if host_lock_fd is not None:
            os.close(host_lock_fd)
        os.close(op_lock_fd)


def _op_chief_front_systemctl(
    broker: Any, conn: socket.socket, req: dict[str, Any], t0: float, checkouts: list[str]
) -> None:
    import mc_isolate
    import mc_push_broker

    action = req.get("action")
    raw_units = req.get("units")
    quiet = req.get("quiet", False)
    value = req.get("value", False)
    properties = req.get("properties") or []
    argv_log = ["mc-front-systemctl", str(action), str(raw_units)]

    if mc_isolate.normalize_profile(broker.profile) != "service-deploy":
        broker._deny(
            conn,
            f"mc-front-systemctl: profile {broker.profile!r} is not allowed",
            t0=t0, argv=argv_log,
        )
        return

    co, common_dir = _chief_dashboard_scope(broker, checkouts)
    if co is None or common_dir is None:
        broker._deny(
            conn,
            "mc-front-systemctl: session has no authorized mc-dashboard checkout",
            t0=t0, argv=argv_log,
        )
        return

    extra_keys = set(req.keys()) - {"op", "token", "cwd", "action", "units", "quiet", "value", "properties"}
    if extra_keys:
        broker._deny(
            conn,
            f"mc-front-systemctl: unsupported field(s): {', '.join(sorted(extra_keys))}",
            t0=t0, cwd=co, common_dir=common_dir, argv=argv_log,
        )
        return
    if not isinstance(action, str) or action not in CHIEF_SYSTEMCTL_ACTIONS:
        broker._deny(conn, f"mc-front-systemctl: disallowed action {action!r}",
                     t0=t0, cwd=co, common_dir=common_dir, argv=argv_log)
        return
    if (
        not isinstance(raw_units, list)
        or not (1 <= len(raw_units) <= 2)
        or not all(isinstance(u, str) and CHIEF_FRONT_UNIT_ALIASES.get(u) in CHIEF_FRONT_UNITS for u in raw_units)
    ):
        broker._deny(conn, f"mc-front-systemctl: disallowed units {raw_units!r}",
                     t0=t0, cwd=co, common_dir=common_dir, argv=argv_log)
        return
    units = list(dict.fromkeys(CHIEF_FRONT_UNIT_ALIASES[u] for u in raw_units))

    if not isinstance(quiet, bool) or (quiet and action != "is-active"):
        broker._deny(conn, "mc-front-systemctl: quiet is only allowed for is-active",
                     t0=t0, cwd=co, common_dir=common_dir, argv=argv_log)
        return
    if not isinstance(value, bool) or (value and action != "show"):
        broker._deny(conn, "mc-front-systemctl: value is only allowed for show",
                     t0=t0, cwd=co, common_dir=common_dir, argv=argv_log)
        return
    if (
        not isinstance(properties, list)
        or (properties and action != "show")
        or len(properties) > len(CHIEF_SHOW_ALLOWED_PROPERTIES)
        or not all(isinstance(p, str) and p in CHIEF_SHOW_ALLOWED_SET for p in properties)
    ):
        broker._deny(conn, "mc-front-systemctl: disallowed show properties",
                     t0=t0, cwd=co, common_dir=common_dir, argv=argv_log)
        return

    if action == "is-active":
        sc_args = ["--user", *(("--quiet",) if quiet else ()), "is-active", *units]
    elif action == "status":
        sc_args = ["--user", "--no-pager", "status", *units]
    elif action == "show":
        props = list(dict.fromkeys(properties)) if properties else list(CHIEF_SHOW_ALLOWED_PROPERTIES)
        sc_args = [
            "--user", "--no-pager",
            *(("--value",) if value else ()),
            *(f"--property={p}" for p in props),
            "show", *units,
        ]
    else:  # restart
        sc_args = ["--user", "restart", *units]

    lock_fd: int | None = None
    try:
        if action == "restart":
            state_root = os.path.realpath(broker.state_dir)
            os.makedirs(state_root, mode=0o700, exist_ok=True)
            lock_path = os.path.join(state_root, "mc-dashboard-deploy.lock")
            try:
                lock_fd = _acquire_lock(lock_path, conn, timeout_s=CHIEF_DEPLOY_LOCK_WAIT_S)
            except OSError as e:
                broker._deny(conn, f"mc-front-systemctl: failed to acquire lock {lock_path}: {e}",
                             t0=t0, cwd=co, common_dir=common_dir, argv=argv_log)
                return
            if lock_fd is None:
                broker._deny(conn, f"mc-front-systemctl: {lock_path} still held after {CHIEF_DEPLOY_LOCK_WAIT_S}s",
                             t0=t0, cwd=co, common_dir=common_dir, argv=argv_log)
                return

        sc_rc, sc_out, sc_err = _run_host_systemctl(broker, sc_args)
    finally:
        if lock_fd is not None:
            os.close(lock_fd)

    if action == "status":
        if sc_out:
            sc_out = CHIEF_PASSWORD_LINE_RE.sub(r"\1 [redacted]", sc_out)
        if sc_err:
            sc_err = CHIEF_PASSWORD_LINE_RE.sub(r"\1 [redacted]", sc_err)
    if sc_out:
        _frame(conn, "stdout", sc_out)
    if sc_err:
        _frame(conn, "stderr", sc_err)
    mc_push_broker._send_frame(conn, {"type": "exit", "code": int(sc_rc)})
    _audit_allow(broker, co, common_dir, argv_log, sc_rc, t0, extra={"action": action, "units": units})


def _audit_allow(broker: Any, cwd: str, common_dir: str, argv: list[str], rc: int, t0: float,
                 extra: dict[str, Any] | None = None) -> None:
    import mc_push_broker

    mc_push_broker._append_audit_record(broker.audit_path, {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "profile": broker.profile, "cwd": cwd,
        "common_dir": common_dir, "argv": argv, "decision": "allow", "reason": "", "exit_code": int(rc),
        "duration_ms": int((time.monotonic() - t0) * 1000), **(extra or {})})


# ---------------------------------------------------------------- in-sandbox clients (host-op subcommand)

GIT_GLOBAL_WITH_ARG = frozenset({"-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace",
                                 "--super-prefix", "--exec-path"})


def _real_bin(name: str) -> str:
    import mc_isolate

    return mc_isolate._real_system_bin_or_none(name, os.environ.get("MC_ISOLATE_BIN_DIR") or "") or f"/usr/bin/{name}"


def _brokered_env() -> list[str]:
    return [os.path.realpath(p) for p in (os.environ.get("MC_ISOLATE_BROKERED_CHECKOUTS") or "").split(os.pathsep) if p]


def parse_git_merge(argv: list[str], cwd: str) -> tuple[str | None, list[str], bool]:
    """Return (effective dir, merge args, simple) for `git [global opts] merge ...`; simple=False if other globals."""
    d = cwd
    i = 0
    simple = True
    while i < len(argv):
        a = argv[i]
        if a == "merge":
            return d, argv[i + 1:], simple
        if a == "-C" and i + 1 < len(argv):
            d = os.path.join(d, argv[i + 1])
            i += 2
            continue
        if a in GIT_GLOBAL_WITH_ARG:
            simple = False
            i += 2
            continue
        if a.startswith("-"):
            simple = False
            i += 1
            continue
        return None, [], False
    return None, [], False


def client_git_merge(argv: list[str]) -> int:
    git = _real_bin("git")
    d, margs, simple = parse_git_merge(argv, os.getcwd())
    top = None
    if d is not None:
        cp = subprocess.run([git, "-C", d, "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
                            capture_output=True, text=True, check=False)
        if cp.returncode == 0:
            top = os.path.realpath(cp.stdout.strip())
    if top is None or top not in _brokered_env():
        os.execv(git, [git, *argv])
    opts = [a for a in margs if a.startswith("-")]
    refs = [a for a in margs if not a.startswith("-")]
    if not simple or "--ff-only" not in opts or any(o not in MERGE_OK_OPTS for o in opts) or len(refs) != 1:
        print(f"mc-isolate: {top} is read-only inside the sandbox; only `git -C {top} merge --ff-only <branch>` "
              "is supported (the host broker runs it)", file=sys.stderr)
        return 126
    import mc_push_broker

    return mc_push_broker.run_push_client([], payload={"op": "merge-ff", "repo": top, "ref": refs[0]})


def parse_systemd_run(argv: list[str], env: dict[str, str]) -> tuple[str | None, dict[str, str], list[str]]:
    """Find restart-when-idle.sh, its -E/--setenv values and trailing args in a systemd-run argv."""
    setenv: dict[str, str] = {}
    with_arg = {"-E", "--setenv", "-p", "--property", "-u", "--unit", "--description", "--slice", "-d",
                "--working-directory", "--uid", "--gid", "--nice", "--on-active", "--on-boot", "--on-calendar",
                "--timer-property", "-H", "--host", "-M", "--machine", "--path-property", "--socket-property",
                "--service-type", "--on-unit-active", "--on-unit-inactive", "--on-startup", "--on-clock-change",
                "--on-timezone-change"}
    i = 0
    while i < len(argv):
        a = argv[i]
        val = None
        if a in ("-E", "--setenv") and i + 1 < len(argv):
            val = argv[i + 1]
        elif a.startswith("--setenv="):
            val = a.split("=", 1)[1]
        elif a.startswith("-E") and len(a) > 2:
            val = a[2:]
        if val is not None:
            k, sep, v = val.partition("=")
            setenv[k] = v if sep else env.get(k, "")
        if a in with_arg:
            i += 2
            continue
        if a.startswith("-"):
            i += 1
            continue
        return a, setenv, argv[i + 1:]
    return None, setenv, []


def client_systemd_run(argv: list[str]) -> int:
    script, setenv, rest = parse_systemd_run(argv, dict(os.environ))
    real = os.path.realpath(script) if script else ""
    if not script or os.path.basename(real) != "restart-when-idle.sh":
        sdr = _real_bin("systemd-run")
        os.execv(sdr, [sdr, *argv])
    # The job worktree's own copy (`scripts/restart-when-idle.sh` run from the worktree) means that repo's main
    # checkout copy: the restart always runs the checked-out main code. Any other path is sent as is (and refused).
    mains = {os.path.join(co, ".git"): os.path.join(co, "scripts", "restart-when-idle.sh") for co in _brokered_env()}
    if real not in mains.values() and os.path.basename(os.path.dirname(real)) == "scripts":
        cp = subprocess.run([_real_bin("git"), "-C", os.path.dirname(os.path.dirname(real)), "rev-parse",
                             "--path-format=absolute", "--git-common-dir"], capture_output=True, text=True, check=False)
        common = os.path.realpath(cp.stdout.strip()) if cp.returncode == 0 and cp.stdout.strip() else ""
        if common in mains:
            real = mains[common]
    import mc_push_broker

    payload = {"op": "restart-when-idle", "script": real, "card": setenv.get("OMP_RESTART_CARD") or None,
               "pane": setenv.get("OMP_RESTART_PANE") or setenv.get("HERDR_PANE_ID") or None, "args": rest}
    return mc_push_broker.run_push_client([], payload=payload)




def parse_ingest_install(argv: list[str]) -> tuple[str | None, str | None, bool, str | None]:
    """Parse `[--repo <path>] <sha> [--enable]` (flags in any order). Returns `(repo, sha, enable, err)`."""
    repo: str | None = None
    sha: str | None = None
    enable = False
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--enable":
            if enable:
                return None, None, False, "duplicate --enable"
            enable = True
            i += 1
            continue
        if a == "--repo":
            if repo is not None:
                return None, None, False, "duplicate --repo"
            if i + 1 >= len(argv) or not argv[i + 1]:
                return None, None, False, "missing value after --repo"
            repo = argv[i + 1]
            i += 2
            continue
        if a.startswith("--repo="):
            if repo is not None:
                return None, None, False, "duplicate --repo"
            val = a.split("=", 1)[1]
            if not val:
                return None, None, False, "missing value after --repo="
            repo = val
            i += 1
            continue
        if a.startswith("-"):
            return None, None, False, f"unknown option: {a}"
        if sha is not None:
            return None, None, False, f"unexpected argument: {a}"
        sha = a
        i += 1
    if not sha:
        return None, None, False, "usage: vertex-openbb-install [--repo <path>] <deployed-sha> [--enable]"
    return repo, sha, enable, None


def _resolve_brokered_checkout(
    repo_arg: str | None,
    *,
    marker_rel: str,
    cwd: str | None = None,
    brokered: list[str] | None = None,
    sha: str | None = None,
) -> tuple[str | None, str]:
    """Map `--repo`, else the current directory, else the one fitting brokered checkout, to a brokered main checkout."""
    checkouts = _brokered_env() if brokered is None else [os.path.realpath(c) for c in brokered]
    mains = {os.path.realpath(os.path.join(co, ".git")): co for co in checkouts}
    git = _real_bin("git")

    def _map_to_brokered(path: str) -> str:
        real = os.path.realpath(path)
        if real in checkouts:
            return real
        cp = subprocess.run(
            [git, "-C", real, "-c", "core.fsmonitor=false", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            capture_output=True, text=True, check=False,
        )
        if cp.returncode == 0 and cp.stdout.strip():
            common = os.path.realpath(cp.stdout.strip())
            if common in mains:
                return mains[common]
        return real

    def _has_marker(co: str) -> bool:
        if os.path.isfile(os.path.join(co, marker_rel)):
            return True
        if not sha or not INGEST_SHA_RE.fullmatch(sha):
            return False
        cp = subprocess.run(
            [git, "--git-dir", os.path.join(co, ".git"), "-c", "core.fsmonitor=false",
             "cat-file", "-e", f"{sha}:{marker_rel}"],
            capture_output=True, text=True, check=False,
        )
        return cp.returncode == 0

    if repo_arg is not None:
        return _map_to_brokered(repo_arg), ""

    cur = cwd if cwd is not None else os.getcwd()
    if cur and os.path.isdir(cur):
        mapped = _map_to_brokered(cur)
        if mapped in checkouts and (len(checkouts) == 1 or _has_marker(mapped)):
            return mapped, ""

    if len(checkouts) == 1:
        return checkouts[0], ""
    matches = [co for co in checkouts if _has_marker(co)]
    if len(matches) == 1:
        return matches[0], ""
    if len(matches) > 1:
        return None, f"multiple brokered checkouts contain {marker_rel}; pass --repo <path>"
    return None, f"no brokered checkout contains {marker_rel}; pass --repo <path>"


def _resolve_ingest_checkout(
    repo_arg: str | None,
    *,
    cwd: str | None = None,
    brokered: list[str] | None = None,
    sha: str | None = None,
) -> tuple[str | None, str]:
    return _resolve_brokered_checkout(repo_arg, marker_rel=INGEST_INSTALL_REL, cwd=cwd, brokered=brokered, sha=sha)


def client_ingest_install(argv: list[str]) -> int:
    repo_arg, sha, enable, err = parse_ingest_install(argv)
    if err or sha is None:
        print(f"mc-isolate ingest-install: {err}", file=sys.stderr)
        return 2
    repo, rerr = _resolve_ingest_checkout(repo_arg, sha=sha)
    if rerr or repo is None:
        print(f"mc-isolate ingest-install: {rerr}", file=sys.stderr)
        return 2
    import mc_push_broker

    return mc_push_broker.run_push_client(
        [], payload={"op": "ingest-install", "repo": repo, "sha": sha, "enable": enable}
    )


def parse_chief_dashboard_deploy(argv: list[str]) -> tuple[str | None, str | None, str | None]:
    """Parse `[--repo <path>] [<sha>]` (in any order). Returns `(repo, sha, err)`."""
    repo: str | None = None
    sha: str | None = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--repo":
            if repo is not None:
                return None, None, "duplicate --repo"
            if i + 1 >= len(argv) or not argv[i + 1]:
                return None, None, "missing value after --repo"
            repo = argv[i + 1]
            i += 2
            continue
        if a.startswith("--repo="):
            if repo is not None:
                return None, None, "duplicate --repo"
            val = a.split("=", 1)[1]
            if not val:
                return None, None, "missing value after --repo="
            repo = val
            i += 1
            continue
        if a.startswith("-"):
            return None, None, f"unknown option: {a} (usage: mc-dashboard-deploy [--repo <path>] [<sha>])"
        if sha is not None:
            return None, None, f"unexpected argument: {a}"
        sha = a
        i += 1
    return repo, sha, None


def _wire(payload: dict[str, Any]) -> dict[str, Any]:
    """The request with the old op and unit names: the host broker of a job that started before the rename knows only
    those, and this broker accepts both (design, section 7 ends this)."""
    old = {"mc-dashboard-deploy": "firstmate-dashboard-deploy", "mc-front-systemctl": "firstmate-front-systemctl"}  # old-name-ok: old brokers
    units = {"units": [u.replace("mc-", "firstmate-", 1) for u in payload["units"]]} if "units" in payload else {}  # old-name-ok: old brokers
    return {**payload, "op": old.get(payload["op"], payload["op"]), **units}


def client_chief_dashboard_deploy(argv: list[str]) -> int:
    repo_arg, sha, err = parse_chief_dashboard_deploy(argv)
    if err:
        print(f"mc-isolate mc-dashboard-deploy: {err}", file=sys.stderr)
        return 2
    repo, rerr = _resolve_brokered_checkout(repo_arg, marker_rel=CHIEF_DASHBOARD_DEPLOY_REL, sha=sha)
    if rerr or repo is None:
        print(f"mc-isolate mc-dashboard-deploy: {rerr}", file=sys.stderr)
        return 2
    import mc_push_broker

    payload: dict[str, Any] = {"op": "mc-dashboard-deploy", "repo": repo}
    if sha is not None:
        payload["sha"] = sha
    return mc_push_broker.run_push_client([], payload=_wire(payload))


def parse_chief_front_systemctl(argv: list[str]) -> tuple[dict[str, Any] | None, bool, str | None]:
    """Parse `systemctl --user ... mc-front|mc-trailbase ...`.

    Returns `(payload, should_broker, err)`:
    - `should_broker=False` only when `--user` is absent OR no argument references mc-front/mc-trailbase.
    - `should_broker=True` with `err` refuses disallowed flags/actions/units cleanly (exit 126, never fall through).
    """
    has_user = "--user" in argv
    mentions_target = any(a in CHIEF_FRONT_UNIT_ALIASES for a in argv)
    if not has_user or not mentions_target:
        return None, False, None

    quiet = False
    value = False
    properties: list[str] = []
    pos: list[str] = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--user", "--no-pager"):
            i += 1
            continue
        if a in ("-q", "--quiet"):
            quiet = True
            i += 1
            continue
        if a == "--value":
            value = True
            i += 1
            continue
        if a in ("-p", "--property"):
            if i + 1 >= len(argv) or not argv[i + 1]:
                return None, True, f"missing value after {a}"
            raw_prop = argv[i + 1]
            i += 2
        elif a.startswith("--property="):
            raw_prop = a.split("=", 1)[1]
            i += 1
        elif a.startswith("-p") and len(a) > 2:
            raw_prop = a[2:]
            i += 1
        elif a.startswith("-"):
            return None, True, f"disallowed systemctl option: {a}"
        else:
            pos.append(a)
            i += 1
            continue

        parts = raw_prop.split(",")
        if not parts or any(not p for p in parts):
            return None, True, f"empty property token in {raw_prop!r}"
        for p in parts:
            if p not in CHIEF_SHOW_ALLOWED_SET:
                return None, True, f"disallowed systemctl show property: {p!r}"
            if p not in properties:
                properties.append(p)

    if len(pos) < 2:
        return None, True, "usage: systemctl --user is-active|status|show|restart mc-front.service|mc-trailbase.service"
    action = pos[0]
    if action not in CHIEF_SYSTEMCTL_ACTIONS:
        return None, True, f"disallowed systemctl action {action!r} (allowed: {', '.join(sorted(CHIEF_SYSTEMCTL_ACTIONS))})"
    if quiet and action != "is-active":
        return None, True, "-q/--quiet is only allowed with is-active"
    if (value or properties) and action != "show":
        return None, True, "--value and -p/--property are only allowed with show"

    units: list[str] = []
    for raw_u in pos[1:]:
        norm = CHIEF_FRONT_UNIT_ALIASES.get(raw_u)
        if norm is None:
            return None, True, f"disallowed unit {raw_u!r} (allowed: mc-front.service, mc-trailbase.service)"
        if norm not in units:
            units.append(norm)
    if not units or len(pos[1:]) > 2:
        return None, True, "at most 2 allowed units may be specified"

    payload: dict[str, Any] = {"op": "mc-front-systemctl", "action": action, "units": units}
    if quiet:
        payload["quiet"] = True
    if value:
        payload["value"] = True
    if properties:
        payload["properties"] = properties
    return payload, True, None


def client_chief_front_systemctl(argv: list[str]) -> int:
    payload, should_broker, err = parse_chief_front_systemctl(argv)
    if not should_broker:
        sc = _real_bin("systemctl")
        os.execv(sc, [sc, *argv])
    if err or payload is None:
        print(f"mc-isolate systemctl: {err}", file=sys.stderr)
        return 126
    import mc_push_broker

    return mc_push_broker.run_push_client([], payload=_wire(payload))


def run_host_op(kind: str, argv: list[str]) -> int:
    if kind == "git-merge":
        return client_git_merge(argv)
    if kind == "systemd-run":
        return client_systemd_run(argv)
    if kind == "ingest-install":
        return client_ingest_install(argv)
    if kind == "mc-dashboard-deploy":
        return client_chief_dashboard_deploy(argv)
    if kind == "mc-front-systemctl":
        return client_chief_front_systemctl(argv)
    print(f"mc-isolate host-op: unknown kind {kind!r}", file=sys.stderr)
    return 2
