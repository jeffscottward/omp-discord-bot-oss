"""Rig-side pieces for Boat jobs on rig-GitLab repos (card boat-gitlab-tunnel).

Design: ~/Documents/reports/web/boat-gitlab-tunnel/design.md. The GitLab token never enters the Boat VM:
the VM talks to GitLabProxy (rig loopback, reached through `boat forward --reverse`), which checks an
allowlist for ONE project, injects auth on the rig side and only lets pushes to `mc-boat/<card>/*` through.

Nothing here mints a token or enables a route by itself; mc_boat.GITLAB_WORKER_READY and the flag file gate that.
"""
from __future__ import annotations

import base64
import datetime as _dt
import gzip
import http.server
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from pathlib import Path

STATE = os.path.expanduser("~/.local/state/mc-spawn")
LEASE_DIR = os.path.join(STATE, "gitlab-leases")
AUDIT_LOG = os.path.join(STATE, "boat-gitlab-audit.jsonl")
FALLBACK_LOG = os.path.join(STATE, "boat-gitlab-fallbacks.jsonl")
API_BASE = os.environ.get("OMP_GITLAB_API", "http://127.0.0.1:8080/api/v4")
TOKEN_PREFIX = "mc-boat-"
TOKEN_PREFIXES = ("fm-boat-", "mc-boat-")  # the sweep also revokes tokens made before the rename
ORPHAN_MAX_AGE_S = 30 * 60
FALLBACK_EXIT = 75  # EX_TEMPFAIL: tunnel failed before any write; mc-spawn reruns on the rig once
BREAKER_MAX = 3
BREAKER_WINDOW_S = 3600

_GLPAT_RE = re.compile(r"glpat-[A-Za-z0-9_\-]{10,}")


# ---------------------------------------------------------------- redaction
def redactor(*secrets_: str):
    """Return scrub(text) that hides each exact secret plus its base64 and `user:secret` Basic forms and glpat-*."""
    needles: set[str] = set()
    for s in secrets_:
        if not s:
            continue
        needles.add(s)
        needles.add(base64.b64encode(s.encode()).decode())
        for user in ("fm-boat", "mc-boat", "oauth2", "gitlab-ci-token"):
            needles.add(base64.b64encode(f"{user}:{s}".encode()).decode())
        needles.add(urllib.parse.quote(s, safe=""))
    ordered = sorted((n for n in needles if len(n) >= 6), key=len, reverse=True)

    def scrub(text: str) -> str:
        for n in ordered:
            text = text.replace(n, "[REDACTED]")
        return _GLPAT_RE.sub("[REDACTED]", text)

    return scrub


# Environment variables that make git/glab print headers or credentials; the worker removes them for the job.
UNSAFE_ENV = ("GIT_TRACE", "GIT_TRACE_PACKET", "GIT_TRACE_CURL", "GIT_CURL_VERBOSE", "GIT_TRACE2", "GIT_TRACE2_EVENT",
              "GIT_TRACE2_PERF", "GLAB_DEBUG", "DEBUG")


def safe_env(env: dict[str, str]) -> dict[str, str]:
    return {k: v for k, v in env.items() if k not in UNSAFE_ENV}


# ---------------------------------------------------------------- GitLab API (rig only)
class GitLabAPI:
    """Minimal GitLab REST client. The token stays in this object; it is never put on argv or in logs."""

    def __init__(self, token: str, base: str = API_BASE, timeout: float = 15.0):
        self._token = token
        self.base = base.rstrip("/")
        self.timeout = timeout

    def _req(self, method: str, path: str, body: dict | None = None) -> tuple[int, object]:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header("PRIVATE-TOKEN", self._token)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                raw = r.read()
                return r.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                return e.code, json.loads(raw) if raw else None
            except ValueError:
                return e.code, None

    def project(self, path: str) -> dict:
        st, js = self._req("GET", "/projects/" + urllib.parse.quote(path, safe=""))
        if st != 200 or not isinstance(js, dict):
            raise RuntimeError(f"project lookup failed ({st})")
        return js

    def create_token(
        self, project_id: int, name: str, *, today: _dt.date | None = None, read_only: bool = False
    ) -> tuple[int, str]:
        # GitLab expires a token at 00:00 UTC ON expires_at (live e2e 2026-11-26: "tomorrow" died at midnight mid-job),
        # so +2 days gives a 24-48 h upper bound; the worker revoke and the sweep end it much sooner.
        exp = (today or _dt.datetime.now(_dt.timezone.utc).date()) + _dt.timedelta(days=2)
        scopes = ["read_repository", "read_api"] if read_only else ["write_repository", "read_api"]
        access_level = 20 if read_only else 30  # 20 = Reporter (read-only), 30 = Developer
        st, js = self._req("POST", f"/projects/{int(project_id)}/access_tokens", {
            "name": name, "scopes": scopes, "access_level": access_level,
            "expires_at": exp.isoformat()})
        if st not in (200, 201) or not isinstance(js, dict) or not js.get("token"):
            raise RuntimeError(f"token create failed ({st})")
        return int(js["id"]), str(js["token"])

    def revoke_token(self, project_id: int, token_id: int, retries: int = 3, backoff_s: float = 2.0) -> bool:
        for i in range(retries):
            st, _ = self._req("DELETE", f"/projects/{int(project_id)}/access_tokens/{int(token_id)}")
            if st in (204, 200, 404):
                return True
            if i + 1 < retries:
                time.sleep(backoff_s)
        return False

    def list_tokens(self, project_id: int) -> list[dict]:
        st, js = self._req("GET", f"/projects/{int(project_id)}/access_tokens?state=active&per_page=100")
        return js if st == 200 and isinstance(js, list) else []

    @staticmethod
    def _maintainer_only(levels: object) -> bool:
        """True when GitLab access_levels grant access only to No one (0) or Maintainer+ (>=40)."""
        if not isinstance(levels, list) or not levels:
            return False
        for entry in levels:
            if not isinstance(entry, dict):
                return False
            lvl = entry.get("access_level")
            if isinstance(lvl, bool) or not isinstance(lvl, int) or (0 < lvl < 40):
                return False
        return True

    def security_problems(self, project_id: int, card: str) -> list[str]:
        """Design §4: refuse the route unless the CI boundary holds. Returns problems (empty = ok)."""
        probs: list[str] = []
        st, proj = self._req("GET", f"/projects/{int(project_id)}")
        if st != 200 or not isinstance(proj, dict):
            return [f"project read failed ({st})"]
        ci = (proj.get("ci_config_path") or "").strip()
        if not ci or "@" not in ci:
            probs.append("ci_config_path is not taken from a protected external source")
        default = proj.get("default_branch") or "main"
        st, pb = self._req("GET", f"/projects/{int(project_id)}/protected_branches?per_page=100")
        matched_pb = (
            [b for b in pb if isinstance(b, dict) and b.get("name") in (default, "*")]
            if (st == 200 and isinstance(pb, list)) else []
        )
        if not matched_pb:
            probs.append(f"default branch {default} is not protected")
        elif any(
            b.get("allow_force_push") is True
            or not self._maintainer_only(b.get("push_access_levels"))
            or not self._maintainer_only(b.get("merge_access_levels"))
            for b in matched_pb
        ):
            probs.append(f"default branch {default} protection allows non-Maintainer push/merge or force-push")
        st, pt = self._req("GET", f"/projects/{int(project_id)}/protected_tags?per_page=100")
        matched_pt = (
            [t for t in pt if isinstance(t, dict) and t.get("name") == "*"]
            if (st == 200 and isinstance(pt, list)) else []
        )
        if not matched_pt:
            probs.append("tags are not protected (*)")
        elif any(not self._maintainer_only(t.get("create_access_levels")) for t in matched_pt):
            probs.append("tags (*) protection allows non-Maintainer create")
        st, runners = self._req("GET", f"/projects/{int(project_id)}/runners?tag_list=mc-boat&status=online&paused=false&per_page=100")
        online_boat = [r for r in runners if isinstance(r, dict) and r.get("online") is True and r.get("paused") is not True and r.get("active") is not False] if st == 200 and isinstance(runners, list) else []
        if not online_boat:
            probs.append("no online mc-boat runner is available for this project")
        return probs

# ---------------------------------------------------------------- lease files (design §5)
def lease_path(job: str, lease_dir: str = LEASE_DIR) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", job).strip("-.") or "job"
    return os.path.join(lease_dir, safe + ".json")


def _pid_start(pid: int) -> str | None:
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
    except Exception:
        return None


def write_lease(job: str, *, card: str, sandbox: str, project_id: int, token_name: str,
                lease_dir: str = LEASE_DIR, pid: int | None = None, **extra) -> str:
    """Write (fsync) the lease BEFORE minting; never holds the token value."""
    os.makedirs(lease_dir, mode=0o700, exist_ok=True)
    pid = pid or os.getpid()
    row = {"job": job, "card": card, "sandbox": sandbox, "project_id": int(project_id), "token_name": token_name,
           "pid": pid, "pid_start": _pid_start(pid), "created": time.time(), **extra}
    p = lease_path(job, lease_dir)
    tmp = p + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(row, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, p)
    return p


def update_lease(path: str, **fields) -> None:
    row = json.loads(Path(path).read_text())
    row.update(fields)
    if "token" in row:
        raise ValueError("lease must not hold the token value")
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(row, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def lease_alive(row: dict) -> bool:
    pid = row.get("pid")
    if not isinstance(pid, int) or pid <= 0:
        return False
    start = _pid_start(pid)
    return start is not None and (row.get("pid_start") in (None, start))


def audit(event: str, path: str = AUDIT_LOG, **fields) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fields.pop("token", None)
    with open(path, "a") as f:
        f.write(json.dumps({"ts": time.time(), "event": event, **fields}) + "\n")


def sweep(api: GitLabAPI, *, lease_dir: str = LEASE_DIR, now: float | None = None, alive=lease_alive,
          kill=None, audit_path: str = AUDIT_LOG, extra_projects: tuple[int, ...] = ()) -> dict:
    """Design §5: revoke tokens of dead leases, kill their forward pid, and revoke orphan mc-boat-* tokens >30 min."""
    now = now if now is not None else time.time()
    out = {"revoked": [], "orphans": [], "leases_cleared": []}
    projects: set[int] = set(int(p) for p in extra_projects)
    live_names: set[str] = set()
    for p in sorted(Path(lease_dir).glob("*.json")) if os.path.isdir(lease_dir) else []:
        try:
            row = json.loads(p.read_text())
        except Exception:
            continue
        pid_proj = row.get("project_id")
        if isinstance(pid_proj, int):
            projects.add(pid_proj)
        if alive(row):
            live_names.add(row.get("token_name") or "")
            continue
        fwd = row.get("forward_pid")
        if kill and isinstance(fwd, int) and row.get("forward_pid_start") and _pid_start(fwd) == row.get("forward_pid_start"):
            kill(fwd)
        tid = row.get("token_id")
        if tid is None and now - float(row.get("created") or 0) <= ORPHAN_MAX_AGE_S + 600:
            continue  # minted-but-unrecorded token: keep the lease so its project stays in the orphan scan
        ok = True
        if isinstance(tid, int) and isinstance(pid_proj, int):
            ok = api.revoke_token(pid_proj, tid)
            audit("sweep-revoke", audit_path, project_id=pid_proj, token_id=tid, ok=ok, job=row.get("job"))
            if ok:
                out["revoked"].append(tid)
        if ok:
            p.unlink(missing_ok=True)
            out["leases_cleared"].append(row.get("job"))
    for proj in sorted(projects):
        for t in api.list_tokens(proj):
            name = str(t.get("name") or "")
            if not name.startswith(TOKEN_PREFIXES) or name in live_names or t.get("id") in out["revoked"]:
                continue
            try:
                created = _dt.datetime.fromisoformat(str(t.get("created_at")).replace("Z", "+00:00")).timestamp()
            except ValueError:
                continue
            if now - created > ORPHAN_MAX_AGE_S:
                ok = api.revoke_token(proj, int(t["id"]))
                audit("sweep-orphan", audit_path, project_id=proj, token_id=t["id"], name=name, ok=ok)
                if ok:
                    out["orphans"].append(int(t["id"]))
    return out


# ---------------------------------------------------------------- fallback guard + breaker (design §6)
def fallback_allowed(card: str, path: str = FALLBACK_LOG) -> bool:
    """At most one rig fallback per card."""
    if not os.path.exists(path):
        return True
    for ln in Path(path).read_text().splitlines():
        try:
            if json.loads(ln).get("card") == card:
                return False
        except ValueError:
            continue
    return True


def record_fallback(card: str, reason: str, path: str = FALLBACK_LOG, now: float | None = None) -> int:
    """Log one fallback; return the number of fallbacks in the breaker window (incl. this one)."""
    now = now if now is not None else time.time()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a") as f:
        f.write(json.dumps({"ts": now, "card": card, "reason": reason}) + "\n")
    n = 0
    for ln in Path(path).read_text().splitlines():
        try:
            if now - float(json.loads(ln).get("ts", 0)) <= BREAKER_WINDOW_S:
                n += 1
        except ValueError:
            continue
    return n


def breaker_tripped(count: int) -> bool:
    return count >= BREAKER_MAX


def allowlisted(project_path: str, allow_file: str) -> bool:
    """Per-project opt-in (design §1): fnmatch globs, one per line; `!pattern` excludes (deny overrides).
    Missing or unreadable file = nothing allowed."""
    import fnmatch
    proj = str(project_path or "").strip().strip("/")
    if not proj:
        return False
    proj_l = proj.lower()
    try:
        lines = Path(allow_file).read_text().splitlines()
    except OSError:
        return False
    allowed = False
    for ln in lines:
        pat = ln.strip()
        if not pat or pat.startswith("#"):
            continue
        if pat.startswith("!"):
            neg = pat[1:].strip().strip("/")
            if neg and (fnmatch.fnmatch(proj, neg) or fnmatch.fnmatch(proj_l, neg.lower())):
                return False
        else:
            pos = pat.strip("/")
            if pos and fnmatch.fnmatch(proj, pos):
                allowed = True
    return allowed


def excluded_projects(allow_file: str) -> list[str]:
    """Return `!pattern` exclusion entries from `boat-gitlab.allow` (stripped, in file order; empty on missing/unreadable)."""
    try:
        lines = Path(allow_file).read_text().splitlines()
    except OSError:
        return []
    out: list[str] = []
    seen_l: set[str] = set()
    for ln in lines:
        pat = ln.strip()
        if pat.startswith("!"):
            neg = pat[1:].strip().strip("/")
            if neg and neg.lower() not in seen_l:
                out.append(neg)
                seen_l.add(neg.lower())
    return out


def is_explicitly_excluded(project_path: str, allow_file: str) -> bool:
    """True when `project_path` matches a `!pattern` exclusion in `boat-gitlab.allow` (case-insensitive)."""
    import fnmatch
    proj = str(project_path or "").strip().strip("/")
    if not proj:
        return False
    proj_l = proj.lower()
    return any(fnmatch.fnmatch(proj, pat) or fnmatch.fnmatch(proj_l, pat.lower()) for pat in excluded_projects(allow_file))
# ---------------------------------------------------------------- allowlisting proxy (design §2)
def _pkt_lines(body: bytes):
    i = 0
    while i + 4 <= len(body):
        try:
            n = int(body[i:i + 4], 16)
        except ValueError:
            return
        if n == 0:
            return
        if n < 4:
            return
        yield body[i + 4:i + n]
        i += n


def receive_pack_refs(body: bytes) -> list[str]:
    """Ref names in a git-receive-pack request's command list (stops at the flush packet)."""
    refs = []
    for pl in _pkt_lines(body):
        line = pl.split(b"\0", 1)[0].rstrip(b"\n").decode("utf-8", "replace")
        parts = line.split(" ")
        if len(parts) == 3 and len(parts[0]) in (40, 64):
            refs.append(parts[2])
        elif line.startswith("shallow ") or line.startswith("push-cert"):
            continue
        else:
            break
    return refs


CMD_LIMIT = 1024 * 1024  # the receive-pack command list is tiny; only this much is ever decompressed


def _decode_body(body: bytes, enc: str, limit: int = CMD_LIMIT) -> bytes:
    """Decompress at most `limit` bytes (review: no zip-bomb on the rig). The command list sits at the start."""
    enc = (enc or "").lower()
    if enc in ("gzip", "deflate"):
        d = zlib.decompressobj(31 if enc == "gzip" else 15)
        return d.decompress(body, limit)
    return body


MAX_BODY = 512 * 1024 * 1024  # largest push the proxy buffers


def _read_body(rfile, headers) -> bytes:
    """Read a request body by Content-Length or `Transfer-Encoding: chunked` (git sends pushes over
    http.postBuffer chunked). The caller forwards it de-chunked with a fresh Content-Length."""
    if "chunked" in (headers.get("Transfer-Encoding") or "").lower():
        out = bytearray()
        while True:
            line = rfile.readline(1024)
            if not line:
                raise ValueError("truncated chunked body")
            try:
                size = int(line.split(b";", 1)[0].strip(), 16)
            except ValueError:
                raise ValueError("bad chunk size") from None
            if size == 0:
                while rfile.readline(1024) not in (b"\r\n", b"\n", b""):
                    pass  # trailers
                return bytes(out)
            if len(out) + size > MAX_BODY:
                raise ValueError("body too large")
            chunk = rfile.read(size)
            if len(chunk) != size:
                raise ValueError("truncated chunk")
            out += chunk
            rfile.readline(4)  # CRLF after the chunk
    n = int(headers.get("Content-Length") or 0)
    if n > MAX_BODY:
        raise ValueError("body too large")
    return rfile.read(n) if n > 0 else b""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # never follow upstream redirects (they could leave the one project)
        return None


_NO_REDIRECT = urllib.request.build_opener(_NoRedirect)


_SAFE_TARGET = re.compile(r"^/(?!.*//)(?!.*/\.\.?(?:/|\?|$))(?!.*%2[eE])[^\s#\\]*$")


def _forward_target(path_qs: str) -> str:
    """The exact target forwarded upstream: rebuilt from the same parse the policy checked."""
    u = urllib.parse.urlsplit(path_qs)
    return u.path + ("?" + u.query if u.query else "")


class GitLabProxy:
    """Rig-loopback proxy for ONE project. The VM authenticates with a per-job bridge secret; the proxy adds the
    real GitLab token upstream. Everything off the allowlist gets 403."""

    def __init__(self, *, project_path: str, project_id: int, card: str, gitlab_token: str,
                 upstream: str = "http://127.0.0.1:8080", host: str = "127.0.0.1",
                 read_only: bool = False):
        self.project_path = project_path.strip("/")
        self.project_id = int(project_id)
        self.card = card
        self._gl_token = gitlab_token
        self.upstream = upstream.rstrip("/")
        self.host = host
        self.read_only = bool(read_only)
        self.secret = secrets.token_urlsafe(32)
        self.branch_prefix = f"refs/heads/mc-boat/{card}/"
        self.old_branch_prefix = f"refs/heads/fm-boat/{card}/"  # old-name-ok: a card that goes on from before the rename
        self.write_observed = False
        self.denied: list[str] = []
        self._srv: http.server.ThreadingHTTPServer | None = None
        self._thr: threading.Thread | None = None
        enc = urllib.parse.quote(self.project_path, safe="")
        repo = re.escape(self.project_path)
        self._git_re = re.compile(rf"^/{repo}(?:\.git)?/(info/refs|git-upload-pack|git-receive-pack)$")
        self._api_re = re.compile(
            rf"^/api/v4/projects/(?:{self.project_id}|{re.escape(enc)})"
            r"(?:/(?:pipelines|jobs|repository/branches|merge_requests|repository/commits)(?:/[0-9A-Za-z_./%-]*)?)?$")

    # -- policy
    def check(self, method: str, path_qs: str, body: bytes = b"", content_encoding: str = "") -> str | None:
        """Return None when allowed, else a denial reason."""
        if not path_qs.startswith("/") or path_qs.startswith("//") or not _SAFE_TARGET.match(path_qs):
            return "unsafe request target"
        u = urllib.parse.urlsplit(path_qs)
        path = u.path
        if path == "/api/v4/version" and method == "GET":
            return None
        m = self._git_re.match(path)
        if m:
            what = m.group(1)
            if what == "info/refs":
                qs = urllib.parse.parse_qs(u.query, keep_blank_values=True)
                svcs = qs.get("service") or []
                if method != "GET" or set(qs.keys()) != {"service"} or len(svcs) != 1:
                    return "bad info/refs request"
                svc = svcs[0]
                if svc == "git-receive-pack" and self.read_only:
                    return "read-only research sandbox: git push disabled"
                if svc in ("git-upload-pack", "git-receive-pack"):
                    return None
                return "bad info/refs request"
            if method != "POST":
                return "git rpc must be POST"
            if what == "git-receive-pack":
                if self.read_only:
                    return "read-only research sandbox: git push disabled"
                try:
                    refs = receive_pack_refs(_decode_body(body, content_encoding))
                except Exception:
                    return "unreadable receive-pack body"
                if not refs:
                    return "receive-pack without ref commands"
                bad = [r for r in refs if not r.startswith((self.branch_prefix, self.old_branch_prefix))]
                if bad:
                    return f"push outside {self.branch_prefix}*: {bad[0]}"
            return None
        if self._api_re.match(path):
            return None if method == "GET" else "API is read-only"
        return "path not on allowlist"

    def _authorized(self, headers) -> bool:
        if headers.get("X-MC-Bridge") == self.secret:
            return True
        auth = headers.get("Authorization") or ""
        if auth.startswith("Basic "):
            try:
                _, pw = base64.b64decode(auth[6:]).decode().split(":", 1)
                return secrets.compare_digest(pw, self.secret)
            except Exception:
                return False
        return False

    # -- server
    def start(self) -> int:
        proxy = self

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):  # never log request lines (they may hold paths with secrets)
                pass

            def _send(self, code: int, msg: str, extra: dict | None = None):
                b = msg.encode()
                self.send_response(code)
                for k, v in (extra or {}).items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

            def _handle(self, method: str):
                if not proxy._authorized(self.headers):
                    self.close_connection = True  # never read an unauthenticated body
                    return self._send(401, "auth required", {"WWW-Authenticate": 'Basic realm="mc-boat"'})
                try:
                    body = _read_body(self.rfile, self.headers)
                except ValueError as e:
                    self.close_connection = True
                    return self._send(400, f"mc-boat proxy: {e}")
                why = proxy.check(method, self.path, body, self.headers.get("Content-Encoding", ""))
                if why:
                    proxy.denied.append(why)
                    return self._send(403, "mc-boat proxy: " + why)
                if "git-receive-pack" in self.path and method == "POST":
                    proxy.write_observed = True
                req = urllib.request.Request(proxy.upstream + _forward_target(self.path), data=body if method == "POST" else None,
                                             method=method)
                for k in ("Content-Type", "Content-Encoding", "Accept", "Git-Protocol", "User-Agent"):
                    if self.headers.get(k):
                        req.add_header(k, self.headers[k])
                if self.path.startswith("/api/"):
                    req.add_header("PRIVATE-TOKEN", proxy._gl_token)
                else:
                    cred = base64.b64encode(f"mc-boat:{proxy._gl_token}".encode()).decode()
                    req.add_header("Authorization", "Basic " + cred)
                try:
                    with _NO_REDIRECT.open(req, timeout=300) as r:
                        data, code, hdrs = r.read(), r.status, r.headers
                except urllib.error.HTTPError as e:
                    data, code, hdrs = e.read(), e.code, e.headers
                except Exception:
                    return self._send(502, "upstream unavailable")
                self.send_response(code)
                for k in ("Content-Type", "Cache-Control"):
                    if hdrs.get(k):
                        self.send_header(k, hdrs[k])
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self._handle("GET")

            def do_POST(self):
                self._handle("POST")

            def do_PUT(self):
                self._send(403, "mc-boat proxy: method not allowed")

            do_DELETE = do_PATCH = do_PUT

        self._srv = http.server.ThreadingHTTPServer((self.host, 0), H)
        self._srv.daemon_threads = True
        self._thr = threading.Thread(target=self._srv.serve_forever, daemon=True)
        self._thr.start()
        return self._srv.server_address[1]

    def stop(self) -> None:
        if self._srv is not None:
            self._srv.shutdown()
            self._srv.server_close()
            self._srv = None


# ---------------------------------------------------------------- teardown order (design §5)
def teardown(*, stop_proxy, stop_forward, revoke, stop_sandbox, clear_lease, alert=None) -> list[str]:
    """Run teardown in the fixed order; every step runs even if an earlier one fails. Returns failed step names.
    A failed revoke keeps the lease so the sweep can retry."""
    failed: list[str] = []
    revoked = False
    for name, fn in (("stop_proxy", stop_proxy), ("stop_forward", stop_forward), ("revoke", revoke),
                     ("stop_sandbox", stop_sandbox)):
        try:
            r = fn()
            if name == "revoke":
                revoked = r is not False
                if not revoked:
                    failed.append(name)
        except Exception:
            failed.append(name)
    if revoked:
        try:
            clear_lease()
        except Exception:
            failed.append("clear_lease")
    elif alert:
        alert("GitLab token revoke failed; lease kept for the sweep")
    return failed


def vm_git_config_script(port: int, project_path: str, secret_file: str = "$HOME/.config/mc-boat/gitlab-bridge") -> str:
    """Shell for the VM: credential helper reads the bridge secret from a 0600 file (written via stdin);
    insteadOf pins every rig-GitLab URL form to the tunnel; GitHub remotes are not configured."""
    base = f"http://127.0.0.1:{int(port)}/"
    return (
        "set -euo pipefail\n"
        f"git config --global credential.{base}.helper "
        f"'!f() {{ echo username=mc-boat; echo password=$(cat {secret_file}); }}; f'\n"
        f"git config --global url.{base}.insteadOf gitlab-rig:\n"
        f"git config --global --add url.{base}.insteadOf http://127.0.0.1:8080/\n"
        f"git config --global --add url.{base}.insteadOf ssh://git@127.0.0.1:2222/\n"
    )


# ---------------------------------------------------------------- job session (worker wiring)
MINTER_TOKEN_FILE = os.path.expanduser(os.environ.get("MC_BOAT_GITLAB_MINTER", "~/.config/mc-boat/gitlab-minter.token"))
VM_SECRET_FILE = "/home/user/.config/mc-boat/gitlab-bridge"
VM_PORTS = tuple(range(18080, 18100))


# Review finding 1 (design §6): shared hardened GitHub/third-party lockdown script defined once in mc_boat.
import sys as _sys  # noqa: E402
_HERE_GL = os.path.dirname(os.path.realpath(__file__))
if _HERE_GL not in _sys.path:
    _sys.path.insert(0, _HERE_GL)
import mc_boat as _mc_boat_shared  # noqa: E402
VM_GITHUB_LOCKDOWN = _mc_boat_shared.VM_GITHUB_LOCKDOWN


class GitlabTunnelUnavailable(RuntimeError):
    """Setup failed before any write: the job falls back to the rig (card boat=off + transient blocked receipt)."""


def read_minter_token(path: str = MINTER_TOKEN_FILE) -> str:
    if not os.path.exists(path):
        raise GitlabTunnelUnavailable("no GitLab minter token on the rig")
    if os.stat(path).st_mode & 0o077:
        raise GitlabTunnelUnavailable("GitLab minter token file must be 0600")
    with open(path) as f:
        return f.read().strip()


def _pdeathsig():
    """preexec_fn: the forward process gets SIGKILL when the worker dies (design §5)."""
    try:
        import ctypes
        import signal as _sig
        ctypes.CDLL("libc.so.6", use_errno=True).prctl(1, _sig.SIGKILL)  # PR_SET_PDEATHSIG
    except Exception:
        pass


class GitLabSession:
    """One Boat job's GitLab access: lease -> CI boundary check -> project token -> proxy -> reverse forward ->
    VM git config -> probe. close() runs the fixed teardown order. Injected callables keep it testable:
      ssh(script, stdin_bytes) -> (rc, stdout)   runs bash in the VM
      forward_cmd(local_port, remote_port) -> argv
      popen(argv) -> Popen-like (poll/pid/terminate/wait)"""

    read_only: bool = False
    skip_github_lockdown: bool = False

    def __init__(self, *, api: GitLabAPI, project_path: str, card: str, sandbox: str, job: str,
                 ssh, forward_cmd, popen=None, lease_dir: str = LEASE_DIR, audit_path: str = AUDIT_LOG,
                 upstream: str = "http://127.0.0.1:8080", probe_timeout_s: float = 20.0, ports=VM_PORTS,
                 read_only: bool = False, skip_github_lockdown: bool = False):
        self.api = api
        self.project_path = project_path
        self.card = card
        self.sandbox = sandbox
        self.job = job
        self.ssh = ssh
        self.forward_cmd = forward_cmd
        self.popen = popen or self._popen
        self.lease_dir = lease_dir
        self.audit_path = audit_path
        self.upstream = upstream
        self.probe_timeout_s = probe_timeout_s
        self.ports = ports
        self.read_only = bool(read_only)
        self.skip_github_lockdown = bool(skip_github_lockdown)
        self.project_id: int | None = None
        self.token_id: int | None = None
        self.token_name = f"{TOKEN_PREFIX}{card}-{sandbox}"[:255]
        self.lease: str | None = None
        self.proxy: GitLabProxy | None = None
        self.forward = None
        self.vm_port: int | None = None
        self._scrub = redactor()

    @staticmethod
    def _popen(argv):
        import subprocess
        return subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, start_new_session=True, preexec_fn=_pdeathsig)

    @property
    def branch_prefix(self) -> str:
        return f"mc-boat/{self.card}/"

    @property
    def repo_url(self) -> str:
        return f"http://127.0.0.1:{self.vm_port}/{self.project_path}.git"

    def scrub(self, text: str) -> str:
        return self._scrub(text or "")

    def start(self) -> "GitLabSession":
        try:
            self.project_id = int(self.api.project(self.project_path)["id"])
            probs = self.api.security_problems(self.project_id, self.card)
            if probs:
                raise GitlabTunnelUnavailable("CI boundary check failed: " + "; ".join(probs))
            self.lease = write_lease(self.job, card=self.card, sandbox=self.sandbox, project_id=self.project_id,
                                     token_name=self.token_name, lease_dir=self.lease_dir)
            self.token_id, token = self.api.create_token(
                self.project_id, self.token_name, read_only=self.read_only
            )
            self._scrub = redactor(token)
            update_lease(self.lease, token_id=self.token_id)
            audit("create", self.audit_path, project_id=self.project_id, token_id=self.token_id,
                  name=self.token_name, card=self.card, sandbox=self.sandbox, read_only=self.read_only)
            self.proxy = GitLabProxy(project_path=self.project_path, project_id=self.project_id, card=self.card,
                                     gitlab_token=token, upstream=self.upstream, read_only=self.read_only)
            del token
            self._scrub = redactor(self.proxy._gl_token, self.proxy.secret)
            last = "tunnel probe failed"
            for _attempt in range(2):
                # `boat forward --reverse` binds the VM side on the SAME port as the rig side (live e2e 2026-11-26:
                # --remote is ignored), so the VM port is the proxy's ephemeral port; a retry uses a fresh one.
                port = self.proxy.start()
                self.forward = self.popen(self.forward_cmd(port, port))
                fpid = getattr(self.forward, "pid", None)
                update_lease(self.lease, forward_pid=fpid, forward_pid_start=_pid_start(fpid) if isinstance(fpid, int) else None)
                self.vm_port = port
                rc, _ = self.ssh(
                    "set -euo pipefail; umask 077; mkdir -p \"$(dirname " + VM_SECRET_FILE + ")\"; cat > " + VM_SECRET_FILE,
                    self.proxy.secret.encode())
                if rc != 0:
                    raise GitlabTunnelUnavailable("could not install the bridge secret in the VM")
                if _attempt == 0 and not self.skip_github_lockdown:
                    # Run lockdown BEFORE vm_git_config_script installs the loopback GitLab credential helper so
                    # VM_GITHUB_LOCKDOWN's strict credential.*helper= check never trips on the tunnel helper.
                    rc, _ = self.ssh(VM_GITHUB_LOCKDOWN, b"")
                    if rc != 0:
                        raise GitlabTunnelUnavailable("GitHub login still active in the VM (lockdown failed)")
                rc, _ = self.ssh(vm_git_config_script(port, self.project_path, VM_SECRET_FILE), b"")
                if rc != 0:
                    raise GitlabTunnelUnavailable("could not configure git in the VM")
                if self._probe():
                    return self
                last = f"tunnel probe failed on VM port {port}"
                self._stop_forward()
                self.proxy.stop()
            raise GitlabTunnelUnavailable(last)
        except GitlabTunnelUnavailable:
            self.close()
            raise
        except Exception as e:
            self.close()
            raise GitlabTunnelUnavailable(self.scrub(str(e))[:200]) from None
        except BaseException:  # SystemExit from the worker's signal handler: still revoke (review)
            self.close()
            raise

    def _probe(self) -> bool:
        deadline = time.monotonic() + self.probe_timeout_s
        script = f"git ls-remote {self.repo_url} HEAD >/dev/null"
        while time.monotonic() < deadline:
            if self.forward is not None and self.forward.poll() is not None:
                return False
            rc, _ = self.ssh(script, b"")
            if rc == 0:
                return True
            time.sleep(1.0)
        return False

    def forward_alive(self) -> bool:
        return self.forward is not None and self.forward.poll() is None

    def restart_forward(self) -> None:
        if self.proxy is None or self.vm_port is None or self.proxy._srv is None:
            return
        self.forward = self.popen(self.forward_cmd(self.proxy._srv.server_address[1], self.vm_port))
        if self.lease:
            update_lease(self.lease, forward_pid=getattr(self.forward, "pid", None))

    def _stop_forward(self) -> None:
        f, self.forward = self.forward, None
        if f is None:
            return
        try:
            if f.poll() is None:
                f.terminate()
                f.wait(timeout=3)
        except Exception:
            try:
                f.kill()
            except Exception:
                pass

    @property
    def write_observed(self) -> bool:
        return bool(self.proxy and self.proxy.write_observed)

    def _revoke(self) -> bool:
        if self.token_id is None or self.project_id is None:
            return True
        ok = self.api.revoke_token(self.project_id, self.token_id)
        audit("revoke", self.audit_path, project_id=self.project_id, token_id=self.token_id, ok=ok, card=self.card)
        if ok:
            self.token_id = None
        return ok

    def close(self, stop_sandbox=lambda: None, alert=None) -> list[str]:
        def _clear():
            if self.lease:
                Path(self.lease).unlink(missing_ok=True)
                self.lease = None
        return teardown(stop_proxy=lambda: self.proxy.stop() if self.proxy else None,
                        stop_forward=self._stop_forward, revoke=self._revoke, stop_sandbox=stop_sandbox,
                        clear_lease=_clear, alert=alert)

    def _existing_mr_allows_create(self, minter: GitLabAPI, existing_mr_url: str) -> bool:
        """Card orphan-pr-boat-duplicate-mr-loop: fail closed if card.l already tracks an open/unknown PR or MR.
        Every extracted URL must be a GitLab MR on this project whose API state is explicitly merged or closed."""
        matches = list(_PR_MR_URL_RX.finditer(str(existing_mr_url or "")))
        if not matches:
            return True
        proj_path = str(getattr(self, "project_path", "") or "").strip().strip("/").lower()
        if not proj_path:
            return False
        minter_host = urllib.parse.urlparse(str(getattr(minter, "base", "") or "")).netloc.lower()
        for m in matches:
            if m.group("kind").lower() != "merge_requests":
                return False
            host = m.group("host").lower()
            if not (_RIG_GITLAB_HOST_RX.match(host) or (minter_host and host == minter_host)):
                return False
            if m.group("path").strip("/").lower() != proj_path:
                return False
            st, mr_obj = minter._req("GET", f"/projects/{self.project_id}/merge_requests/{m.group('num')}")
            if st != 200 or not isinstance(mr_obj, dict):
                return False
            if str(mr_obj.get("state") or "").strip().lower() not in ("merged", "closed"):
                return False
        return True

    def open_mr(self, minter: GitLabAPI, title: str, review: str = "", existing_mr_url: str = "") -> str | None:
        """After the job: open (or find) an MR for the newest pushed mc-boat/<card>/* branch. Uses the rig minter.
        review: the job's `Agent review: <sha>` line (from its receipt). It goes into a new MR's description, or is
        appended to an existing MR when it is not there yet, so the MR pipeline `review-freshness` job (card
        safo-review-sha-ci-mr) finds it.
        existing_mr_url: current card.l value; if it holds any open or unverified PR/MR URL and no opened MR already
        exists on `src`, refuse to create a duplicate MR (fail closed)."""
        if getattr(self, "read_only", False):
            return None
        if self.project_id is None:
            return None
        branches = []
        for prefix in (self.branch_prefix, f"fm-boat/{self.card}/"):  # old-name-ok: a card that goes on from before the rename
            st, found = minter._req("GET", f"/projects/{self.project_id}/repository/branches?search="
                                    + urllib.parse.quote(f"^{prefix}") + "&per_page=50")
            if st != 200 or not isinstance(found, list):
                return None
            branches += found
        if not branches:
            return None
        newest = max(branches, key=lambda b: str((b.get("commit") or {}).get("committed_date") or ""))
        src = newest["name"]
        st, existing = minter._req("GET", f"/projects/{self.project_id}/merge_requests?state=opened&source_branch="
                                   + urllib.parse.quote(src, safe=""))
        if st != 200 or not isinstance(existing, list):
            return None  # fail closed on transient API error rather than creating a duplicate MR
        if existing:
            mr = existing[0]
            desc = str(mr.get("description") or "")
            if review and review not in desc and mr.get("iid") is not None:
                st, _ = minter._req("PUT", f"/projects/{self.project_id}/merge_requests/{mr['iid']}",
                                    {"description": (desc.rstrip() + "\n\n" if desc.strip() else "") + review + "\n"})
                if st == 200:
                    # A description edit starts no pipeline, and the MR pipeline of the job's last push already read
                    # the old text: start a new MR pipeline so review-freshness sees the line.
                    minter._req("POST", f"/projects/{self.project_id}/merge_requests/{mr['iid']}/pipelines")
            return mr.get("web_url")
        if existing_mr_url and not self._existing_mr_allows_create(minter, existing_mr_url):
            return None
        st, proj = minter._req("GET", f"/projects/{self.project_id}")
        target = (proj or {}).get("default_branch") or "main"
        body = {"source_branch": src, "target_branch": target, "title": title[:250], "remove_source_branch": True}
        if review:
            body["description"] = review + "\n"
        st, mr = minter._req("POST", f"/projects/{self.project_id}/merge_requests", body)
        return mr.get("web_url") if st in (200, 201) and isinstance(mr, dict) else None


_RIG_GITLAB_HOST_RX = re.compile(r"^(?:omarchy-rig[\w.-]*(?::\d+)?|[a-z0-9.-]+\.ts\.net:8446|(?:127\.0\.0\.1|localhost):\d+)$", re.I)
_PR_MR_URL_RX = re.compile(
    r"https?://(?P<host>[^/\s]+)/(?P<path>[^/\s]+(?:/[^/\s#?]+)+?)(?:/-)?/(?P<kind>merge_requests|pull)/(?P<num>\d+)"
    r"(?:/[^\s)>`\"',#]*)?(?:#[^\s)>`\"',]*)?",
    re.I,
)


def extract_pr_mr_urls(text: str | None) -> list[str]:
    """Return every PR/MR URL found in `text` (including sub-paths/fragments)."""
    return [m.group(0) for m in _PR_MR_URL_RX.finditer(str(text or ""))]


def should_open_mr(card_id: str | None, receipt: dict | None) -> tuple[bool, str]:
    """Card orphan-pr-boat-duplicate-mr-loop: decide whether mc-boat-worker may open/update a GitLab MR and set card.l.
    Cardless ad-hoc runs (empty card_id) stay allowed even without a receipt. Tracked orphan-pr-* cards and non-done
    receipts (blocked, failed, or missing) never open a duplicate MR or overwrite card.l."""
    cid = str(card_id or "").strip()
    if not cid:
        return True, ""
    if cid.startswith("orphan-pr-"):
        return False, "orphan-pr-* card already tracks an existing MR"
    status = ""
    if isinstance(receipt, dict):
        status = str(receipt.get("status") or receipt.get("result") or "").strip().lower()
    if status != "done":
        return False, f"receipt status is {status or 'missing'}; only done opens a GitLab MR"
    return True, ""


REVIEW_LINE_RX = re.compile(r"Agent review:\s*([0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?)\b")


def review_line(receipt) -> str:
    """`Agent review: <full sha>` from a Boat receipt (summary or evidence), the last one; "" when none."""
    if not isinstance(receipt, dict):
        return ""
    text = " ".join(str(receipt.get(k) or "") for k in ("summary", "evidence"))
    found = REVIEW_LINE_RX.findall(text)
    return f"Agent review: {found[-1].lower()}" if found else ""


def rig_fallback(card: str, reason: str, *, mc, alert=None, path: str = FALLBACK_LOG, boat_only: bool = False) -> bool:
    """Design §6: the job goes back to the rig ONCE. Sets card boat=off and files a transient blocked receipt, which
    autogrind auto-resumes on the rig (card autogrind-auto-resume-blocked). Returns False when the card already
    fell back once (then the receipt is failed). Trips the breaker (removes the route flag) after 3 in 1 h.
    A boat-only job (card boat-only-guard-and-watchdog) never goes to the rig: no boat=off, a blocked receipt that
    says it waits for Boat, and False (no fallback happened)."""
    first = fallback_allowed(card, path)
    n = record_fallback(card, reason, path)
    if breaker_tripped(n):
        flag = os.path.join(STATE, "boat-gitlab.on")
        try:
            os.unlink(flag)
        except OSError:
            pass
        if alert:
            alert(f"Boat GitLab tunnel: {n} fallbacks in 1 h; route turned off ({flag} removed). Last: {reason[:160]}")
    if boat_only:
        mc("receipt", card, "blocked", f"Boat GitLab tunnel failed before any write ({reason[:200]}); "
           "boat-only card: no rig fallback, it waits for the Boat route")
        return False
    if first:
        mc("field", card, "boat", "off")
        mc("receipt", card, "blocked", f"Boat GitLab tunnel failed before any write ({reason[:200]}); "
           "rig fallback: card boat=off, autogrind resumes it on the rig")
    else:
        mc("receipt", card, "failed", f"Boat GitLab tunnel failed again after a rig fallback ({reason[:200]})")
    return first
