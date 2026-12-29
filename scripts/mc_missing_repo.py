"""Auto-search local, GitHub, and local GitLab repos and keep asking until resolved (card autogrind-missing-repo-ask).

Owner standing rule (2026-12-04): whenever `mc-autogrind` (or `mc-unblock` / heal) encounters a card with no target
repo (`no repo`), never leave it floating:
1. Search local repos (`~/Github/*` and `~/Github/*/*`), GitHub (`gh repo list` for signed-in user + `ExampleOrgAltAI`),
   and local GitLab (`OMP_GITLAB_API`, if reachable) for the best matching repo candidates for the card's title/stack.
2. Post an owner `ask` menu (with the best candidate repos + a "Create new private repo" option + Other) with
   `"gate": "owner-fact"` and `"card": cid`, link it on the card (`q`), and move the card to `waiting` with `--action`
   so it surfaces in Needs you and keeps re-prompting if the menu expires, closes, or gets an unresolved reply.
3. When the owner picks an existing repo (cloning from GitHub/GitLab if needed) or "Create new private repo" (always
   `--private`, bootstrapping an initial commit if empty so worktrees work), set the card's `repo` field, move the
   card back to `planned` first, then clear `q` and `action` so autogrind can start it immediately.
"""
from __future__ import annotations

import base64
import contextlib
import fcntl
import glob
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.error
import sys
import urllib.request

_KIT_BIN = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "kit", "bin")
if os.path.isdir(_KIT_BIN) and _KIT_BIN not in sys.path:
    sys.path.append(_KIT_BIN)
import mc_pr_owners  # noqa: E402  the Example Org org name and its repos (card gr-org-rename-pr-tools)
import mc_repo_answer  # noqa: E402  which repo a free-text answer means (card autogrind-repo-answer-docs-misread)
import mc_stack_repos  # noqa: E402  default repo per stack (card fm-autogrind-stack-default-repo)
import mc_steps  # noqa: E402  canonical /post menu-URL extraction (card ux-audit-c)

HOME = os.path.expanduser("~")
DEFAULT_REPOS_ROOT = os.environ.get("MC_AUTOGRIND_REPOS") or os.path.join(HOME, "Github")
DEFAULT_GITLAB_API = os.environ.get("OMP_GITLAB_API") or "http://127.0.0.1:8080/api/v4"
DEFAULT_GITLAB_TOKEN_FILE = os.environ.get("OMP_GITLAB_TOKEN_FILE") or os.path.join(HOME, ".config/gitlab-rig/token")
DEFAULT_GITHUB_ORGS = ("", mc_pr_owners.EXAMPLE_ORG_GITHUB_ORG)  # "" = authenticated user's own GitHub repos
DEFAULT_REMOTE_HOSTS = tuple(
    h.strip() for h in (os.environ.get("MC_MISSING_REPO_SSH_HOSTS", "omarchy-mac")).split(",") if h.strip()
)
DEFAULT_SSH_TIMEOUT_S = 8.0
CHIEF_ID = "1450000000054525952"
LEDGER_NAME = "autogrind-missing-repo.json"
LEDGER_LOCK_NAME = "autogrind-missing-repo.lock"
CATALOG_CACHE_NAME = "missing-repo-catalog.json"
CATALOG_CACHE_TTL_S = 20 * 60
ASK_BACKOFF_H = 6
REPROMPT_COOLDOWN_S = 5 * 60
MAX_CANDIDATES = 4
MIN_CANDIDATE_SCORE = 6
DEFAULT_APPLY_LIMIT = 3
DEFAULT_STEP_BUDGET_S = 25.0
DEFAULT_CLONE_TIMEOUT_S = 45.0
DEFAULT_POST_TIMEOUT_S = 15.0
GITLAB_MAX_PAGES = 5
MISSING_REPO_NOTE_PREFIX = "[autogrind: missing target repo]"
MISSING_REPO_ACTION = "Pick the target repo (or create a new private repo) in the question menu"

_SAFE_REPO_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_SAFE_GITHUB_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,38}/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_SAFE_GITLAB_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:/[A-Za-z0-9][A-Za-z0-9._-]{0,63})+$")
_SAFE_SSH_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_SAFE_REMOTE_GITHUB_PATH_RE = re.compile(r"^~/Github/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)?$")
_TRIVIAL_SLASH_SLUGS = frozenset({
    "n/a", "yes/no", "on/off", "true/false", "and/or", "in/out", "up/down", "tbd/tba", "read/write",
})
_DISCORD_MSG_RE = re.compile(r"^https://discord\.com/channels/\d+/\d+/(\d+)$")
_OTHER_PREFIX_RE = re.compile(r"^\s*(?:[^\w]*\s*)?other\s*:\s*", re.I)
_EXAMPLE_ORG_RE = re.compile(r"(?i)\bexample[- ]?org\b|\b(?:exampleorgaltai|exampleorgai)\b")  # whole names: the public export replaces them
_REPOLESS_ANSWER_RE = re.compile(r"(?i)^(?:none|no\s+repo|repoless|repo\s*:\s*none|n/?a)(?:\s*$|[.,;!\s])")
_CREATE_ANSWER_RE = re.compile(
    r"(?i)^(?:create|new)(?:\s+(?:a|new|private))*\s+(?:private\s+)?repo(?:sitory)?(?:\s*[:=]\s*|\s+called\s+|\s+named\s+"
    # "create a repo like Example Org OS" and "a repo for the dialer" give no name for the new repo
    r"|\s+(?!\s*(?:(?:just|exactly|much)\s+)?(?:like|similar|same|based|modell?ed|that|which|for)(?![\w./-])))(.+)$"
)
_OPEN_OR_DEFER_RE = re.compile(
    r"(?i)(?:\?\s*$|\b(?:later|not now|hold off|wait|idk|not sure|which|what|why|huh|defer|skip for now|ask later)\b)"
)
_STOPPED_OR_PAUSED_RE = re.compile(r"(?:\u23f9\ufe0f?\s*(?:Stopped|Paused)\b|\u23f8\ufe0f?\s*Paused\b)", re.I)
_GITHUB_PATH_RE = re.compile(r"(~/Github/[\w.-]+(?:/[\w.-]+)?|/home/[\w.-]+/Github/[\w.-]+(?:/[\w.-]+)?)")
_URL_RE = re.compile(r"https?://\S+")

_STOPWORDS = frozenset({
    "the", "and", "for", "with", "from", "into", "that", "this", "when", "what", "where", "which", "have",
    "has", "had", "not", "are", "was", "were", "will", "would", "should", "could", "can", "may", "all",
    "any", "each", "only", "also", "then", "than", "more", "most", "some", "such", "make", "made", "use",
    "used", "using", "add", "fix", "fixed", "update", "updated", "check", "run", "running", "start", "set",
    "get", "keep", "need", "needs", "new", "old", "one", "two", "card", "cards", "task", "repo", "repos",
    "repository", "git", "github", "gitlab", "local", "private", "work", "job", "jobs", "auto", "autogrind",
    "build", "builds", "test", "tests", "bug", "issue", "plan", "planned", "backlog", "code", "file", "files",
    "line", "lines", "note", "notes", "item", "items", "target", "missing", "none", "other", "owner",
})

_GENERIC_NAME_TOKENS = frozenset({
    "app", "api", "web", "ui", "cli", "bot", "docs", "doc", "tools", "tool", "scripts", "script",
    "config", "data", "common", "shared", "core", "lib", "pkg", "src", "test", "tests", "tmp",
    "public", "private", "main", "dev", "prod", "home", "work", "backup", "archive", "research",
})

_STACK_CATEGORY_MAP = {
    "example-org": "example-org",
    "vertex": "trading",
    "vertex-ui": "trading",
    "trading": "trading",
    "kb": "knowledge-bases",
    "knowledge-bases": "knowledge-bases",
    "discord": "tools",
    "firstmate": "tools",  # old-name-ok: old cards
    "chief": "tools",
    "infra": "tools",
    "devops": "tools",
    "tools": "tools",
}

_MANUAL_TAGS = frozenset({"owner-manual", "macos-manual"})


# ---------------------------------------------------------------- helpers

def _discord_msg_id(url: object) -> str:
    m = _DISCORD_MSG_RE.match(str(url or "").strip())
    return m.group(1) if m else ""


def _short_path(path: str, home: str | None = None) -> str:
    h = home or HOME
    if path == h:
        return "~"
    if path.startswith(h + os.sep):
        return "~" + path[len(h):]
    return path


def _safe_within_root(dest: str, root: str) -> bool:
    r_real = os.path.realpath(root)
    d_real = os.path.realpath(dest)
    return d_real != r_real and d_real.startswith(r_real + os.sep)


def _git_top(path: str, home: str | None = None, repo_root: str | None = None) -> str:
    h = home or HOME
    root = repo_root or DEFAULT_REPOS_ROOT
    if not path or not os.path.isdir(path):
        return ""
    try:
        r = subprocess.run(["git", "-C", path, "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True, timeout=10)
        top = r.stdout.strip() if r.returncode == 0 else ""
    except Exception:
        top = ""
    if not top or "-wt-" in os.path.basename(top) or top in (h, root, os.path.join(h, "Github")):
        return ""
    return top


def _atomic_write_json(path: str, data: object) -> bool:
    """Write JSON atomically via a unique per-process temp file in the destination directory."""
    parent = os.path.dirname(path) or "."
    tmp_path = ""
    try:
        os.makedirs(parent, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=parent)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp_path, path)
        return True
    except OSError:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        return False


def _read_json(path: str, default: object):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _answer_texts(raw: object) -> list[str]:
    items = raw if isinstance(raw, list) else ([raw] if raw is not None else [])
    out: list[str] = []
    for it in items:
        if isinstance(it, dict):
            t = str(it.get("label") or it.get("text") or it.get("value") or "").strip()
        else:
            t = str(it or "").strip()
        if t:
            out.append(t)
    return out


def _card_tags(c: dict) -> set[str]:
    raw = c.get("tags")
    if isinstance(raw, list):
        return {str(x).strip().lstrip("#").lower() for x in raw if str(x).strip()}
    if isinstance(raw, str):
        return {x.strip().lstrip("#").lower() for x in re.split(r"[\s,]+", raw) if x.strip()}
    return set()


@contextlib.contextmanager
def ledger_lock(state_dir: str):
    """Advisory exclusive lock shared by mc-autogrind and mc-unblock around missing-repo ledger read/write."""
    os.makedirs(state_dir, exist_ok=True)
    lock_path = os.path.join(state_dir, LEDGER_LOCK_NAME)
    with open(lock_path, "w", encoding="utf-8") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lk, fcntl.LOCK_UN)


# ---------------------------------------------------------------- discovery

_REMOTE_URL_PATTERNS = (
    re.compile(r"^(?:git@github[^:\s]*:|https?://(?:[^@\s/]+@)?github\.com/|ssh://git@github[^/\s]*/)([A-Za-z0-9._-]+/[A-Za-z0-9._-]+?)(?:\.git)?/?$"),
    re.compile(r"^(?:gitlab-rig:|ssh://git@(?:127\.0\.0\.1|localhost|gitlab-rig)(?::\d+)?/|https?://(?:127\.0\.0\.1|localhost):\d+/)([A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+?)(?:\.git)?/?$"),
)


def parse_git_remote_slug(repo_dir: str) -> str:
    """Extract normalized `owner/repo` from `.git/config` `[remote "origin"]` without invoking git."""
    cfg_path = os.path.join(repo_dir, ".git", "config")
    try:
        raw = open(cfg_path, encoding="utf-8", errors="replace").read(32_768)
    except OSError:
        return ""
    in_origin = False
    for line in raw.splitlines():
        s = line.strip()
        if s.startswith("["):
            in_origin = bool(re.match(r'^\[remote\s+"origin"\]$', s))
            continue
        if in_origin and s.lower().startswith("url"):
            parts = s.split("=", 1)
            if len(parts) == 2:
                url = parts[1].strip()
                for rx in _REMOTE_URL_PATTERNS:
                    m = rx.match(url)
                    if m:
                        slug = m.group(1)
                        return slug[:-4] if slug.endswith(".git") else slug
                return ""
    return ""


def discover_local_repos(repo_root: str | None = None, home: str | None = None) -> list[dict]:
    """Scan `~/Github/*/.git` and `~/Github/*/*/.git` (directories only; skips `-wt-` worktrees)."""
    root = os.path.expanduser(repo_root or DEFAULT_REPOS_ROOT)
    h = home or HOME
    if not os.path.isdir(root):
        return []
    seen: set[str] = set()
    out: list[dict] = []
    for pat in ("*", "*/*"):
        for git_dir in sorted(glob.glob(os.path.join(root, pat, ".git"))):
            if not os.path.isdir(git_dir):
                continue  # skip worktrees (.git is a file)
            top = os.path.dirname(git_dir)
            real = os.path.realpath(top)
            name = os.path.basename(top)
            if real in seen or "-wt-" in name.lower():
                continue
            seen.add(real)
            rel = os.path.relpath(top, root)
            parts = rel.split(os.sep)
            category = parts[0] if len(parts) == 2 else ""
            slug = "/".join(parts)
            out.append({
                "source": "local",
                "sources": ["local"],
                "name": name,
                "owner": "",
                "category": category,
                "path": top,
                "display_path": _short_path(top, h),
                "slug": slug,
                "remote_slug": parse_git_remote_slug(top),
                "description": "",
                "private": None,
                "clone_url": "",
            })
    return out


_REMOTE_SCAN_PY = """import glob, json, os, re, subprocess
root = os.path.expanduser("~/Github")
out, seen = [], set()
rx = re.compile(r"[:/]([^/:\s]+/[^/:\s]+?)(?:\.git)?$")
for pat in ("*", "*/*"):
    for gd in sorted(glob.glob(os.path.join(root, pat, ".git"))):
        if not os.path.isdir(gd):
            continue
        top = os.path.dirname(gd)
        real = os.path.realpath(top)
        nm = os.path.basename(top)
        if real in seen or "-wt-" in nm.lower():
            continue
        seen.add(real)
        rel = os.path.relpath(top, root)
        parts = rel.split(os.sep)
        cat = parts[0] if len(parts) == 2 else ""
        rslug = ""
        try:
            r = subprocess.run(["git", "-C", top, "config", "--get", "remote.origin.url"], capture_output=True, text=True, timeout=2)
            m = rx.search((r.stdout or "").strip()) if r.returncode == 0 else None
            rslug = m.group(1) if m else ""
        except Exception:
            pass
        out.append({"name": nm, "category": cat, "slug": "/".join(parts), "display_path": "~/Github/" + "/".join(parts), "remote_slug": rslug})
print(json.dumps(out))
"""
_REMOTE_SCAN_B64 = base64.b64encode(_REMOTE_SCAN_PY.encode("utf-8")).decode("ascii")


def _ssh_host_configured(host: str, ssh_config_path: str | None = None) -> bool:
    """Fast local check that `host` is a declared Host alias in `~/.ssh/config` (avoids DNS delays in CI)."""
    cfg = os.path.expanduser(ssh_config_path or os.path.join(HOME, ".ssh", "config"))
    if not os.path.isfile(cfg):
        return False
    try:
        raw = open(cfg, encoding="utf-8", errors="replace").read(200_000)
    except OSError:
        return False
    for line in raw.splitlines():
        m = re.match(r"^\s*Host\s+(.+)$", line, re.I)
        if not m:
            continue
        for tok in m.group(1).split():
            if tok == host:
                return True
    return False


def discover_remote_local_repos(
    hosts: tuple[str, ...] | list[str] | None = None,
    timeout: float = DEFAULT_SSH_TIMEOUT_S,
    run_fn=None,
    ssh_config_path: str | None = None,
) -> list[dict]:
    """Fail-soft, timeout-bounded scan of `~/Github` repos on peer SSH hosts (e.g. `omarchy-mac`)."""
    host_list = DEFAULT_REMOTE_HOSTS if hosts is None else tuple(hosts)
    if not host_list:
        return []
    runner = run_fn or subprocess.run
    out: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for raw_host in host_list:
        host = str(raw_host or "").strip()
        if not host or not _SAFE_SSH_HOST_RE.match(host):
            continue
        if run_fn is None and not _ssh_host_configured(host, ssh_config_path=ssh_config_path):
            continue
        remote_cmd = f"python3 -c 'import base64;exec(base64.b64decode(\"{_REMOTE_SCAN_B64}\").decode())'"
        cmd = [
            "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4",
            "-o", "StrictHostKeyChecking=yes", host, remote_cmd,
        ]
        try:
            r = runner(cmd, capture_output=True, text=True, timeout=timeout)
        except (OSError, subprocess.SubprocessError):
            continue
        if getattr(r, "returncode", 1) != 0:
            continue
        try:
            rows = json.loads(r.stdout or "[]")
        except json.JSONDecodeError:
            continue
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict):
                continue
            name = str(row.get("name") or "").strip()
            disp = str(row.get("display_path") or "").strip()
            if not name or not _SAFE_REPO_NAME_RE.match(name) or not _SAFE_REMOTE_GITHUB_PATH_RE.match(disp) or ".." in disp:
                continue
            key = (host.lower(), disp.lower())
            if key in seen:
                continue
            seen.add(key)
            out.append({
                "source": "remote_local",
                "sources": [f"local:{host}"],
                "host": host,
                "name": name,
                "owner": "",
                "category": str(row.get("category") or ""),
                "path": "",
                "remote_path": disp,
                "display_path": disp,
                "slug": str(row.get("slug") or name),
                "remote_slug": str(row.get("remote_slug") or ""),
                "description": f"Local repo on {host}",
                "private": None,
                "clone_url": f"{host}:{disp}",
            })
    return out


def discover_github_repos(
    orgs: tuple[str, ...] = DEFAULT_GITHUB_ORGS,
    gh_bin: str = "gh",
    timeout: float = 15.0,
    run_fn=None,
) -> list[dict]:
    """List non-archived GitHub repos for the authenticated user (`""`) and configured orgs (e.g. `ExampleOrgAltAI`)."""
    runner = run_fn or subprocess.run
    seen: set[str] = set()
    out: list[dict] = []
    for org in orgs:
        cmd = [gh_bin, "repo", "list"]
        if org:
            cmd.append(org)
        cmd += ["--limit", "200", "--json", "name,nameWithOwner,description,isPrivate,isArchived,url"]
        try:
            r = runner(cmd, capture_output=True, text=True, timeout=timeout)
        except Exception:
            continue
        if getattr(r, "returncode", 1) != 0:
            continue
        try:
            rows = json.loads(r.stdout or "[]")
        except ValueError:
            continue
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict) or row.get("isArchived"):
                continue
            slug = str(row.get("nameWithOwner") or "").strip()
            name = str(row.get("name") or "").strip()
            if (not slug or not name or ".." in slug or mc_pr_owners.archived_example_org(slug) or "-wt-" in name.lower()
                    or not _SAFE_GITHUB_SLUG_RE.match(slug)):
                continue
            key = slug.lower()
            if key in seen:
                continue
            seen.add(key)
            owner = slug.split("/", 1)[0]
            out.append({
                "source": "github",
                "sources": ["github"],
                "name": name,
                "owner": owner,
                "category": "example-org" if mc_pr_owners.is_example_org_owner(owner) else "",
                "path": "",
                "display_path": "",
                "slug": slug,
                "remote_slug": slug,
                "description": str(row.get("description") or "").strip(),
                "private": bool(row.get("isPrivate")),
                "clone_url": str(row.get("url") or f"https://github.com/{slug}").strip(),
            })
    return out


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Prevent HTTP redirects from forwarding PRIVATE-TOKEN headers off-host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"redirect refused ({code})", headers, fp)


def _no_redirect_urlopen(req, timeout=5.0):
    opener = urllib.request.build_opener(_NoRedirectHandler())
    return opener.open(req, timeout=timeout)


def discover_gitlab_repos(
    api_base: str | None = None,
    token_file: str | None = None,
    timeout: float = 5.0,
    opener=None,
    max_pages: int = GITLAB_MAX_PAGES,
) -> list[dict]:
    """List non-archived projects from local rig GitLab if reachable. Never raises, redirects, or logs the token."""
    base = (api_base or DEFAULT_GITLAB_API).rstrip("/")
    tok_path = os.path.expanduser(token_file or DEFAULT_GITLAB_TOKEN_FILE)
    try:
        token = open(tok_path, encoding="utf-8").read().strip()
    except OSError:
        return []
    if not token:
        return []
    open_fn = opener or _no_redirect_urlopen
    seen: set[str] = set()
    out: list[dict] = []
    page = 1
    while page <= max_pages:
        url = f"{base}/projects?membership=true&simple=true&per_page=100&archived=false&page={page}"
        req = urllib.request.Request(url, headers={"PRIVATE-TOKEN": token})
        try:
            with open_fn(req, timeout=timeout) as resp:
                raw = resp.read()
                hdrs = getattr(resp, "headers", None)
                next_page = str(hdrs.get("X-Next-Page") or "").strip() if hdrs is not None else ""
            rows = json.loads(raw)
        except Exception:
            break
        if not isinstance(rows, list) or not rows:
            break
        for row in rows:
            if not isinstance(row, dict) or row.get("archived"):
                continue
            slug = str(row.get("path_with_namespace") or "").strip()
            name = str(row.get("path") or row.get("name") or "").strip()
            if (not slug or not name or ".." in slug or mc_pr_owners.archived_example_org(slug) or "-wt-" in name.lower()
                    or not _SAFE_GITLAB_SLUG_RE.match(slug) or not _SAFE_REPO_NAME_RE.match(name)):
                continue
            key = slug.lower()
            if key in seen:
                continue
            seen.add(key)
            owner = slug.split("/", 1)[0]
            out.append({
                "source": "gitlab",
                "sources": ["gitlab"],
                "name": name,
                "owner": owner,
                "category": "example-org" if (mc_pr_owners.is_example_org_owner(owner) or owner.lower() == "example-org") else "",
                "path": "",
                "display_path": "",
                "slug": slug,
                "remote_slug": slug,
                "description": str(row.get("description") or "").strip(),
                "private": str(row.get("visibility") or "").lower() != "public",
                "clone_url": f"gitlab-rig:{slug}.git",
            })
        if next_page.isdigit() and int(next_page) > page:
            page = int(next_page)
        else:
            break
    return out


def merge_repo_catalog(
    local_repos: list[dict],
    github_repos: list[dict],
    gitlab_repos: list[dict],
    remote_local_repos: list[dict] | None = None,
) -> list[dict]:
    """Deduplicate local, GitHub, GitLab, and peer-machine local repos, preferring already-cloned local repos.

    Never merges across differing GitHub owners (review M1).
    """
    merged: list[dict] = [dict(r, sources=list(r.get("sources") or ["local"])) for r in local_repos]
    by_remote: dict[str, dict] = {}
    by_name: dict[str, list[dict]] = {}
    for entry in merged:
        rslug = str(entry.get("remote_slug") or "").lower()
        if rslug:
            by_remote[rslug] = entry
        by_name.setdefault(str(entry.get("name") or "").lower(), []).append(entry)

    def _absorb_remote(rem: dict, remote_by_slug: dict[str, dict]) -> None:
        rslug = str(rem.get("slug") or "").lower()
        rname = str(rem.get("name") or "").lower()
        src = str(rem.get("source") or "")
        target = by_remote.get(rslug)
        if target is None:
            same_name = by_name.get(rname) or []
            if len(same_name) == 1:
                existing_rslug = str(same_name[0].get("remote_slug") or "").lower()
                # Bare-name match ONLY when local has no remote_slug, or when matching a rig GitLab mirror of the same repo name.
                # Never merge differing GitHub owners (e.g. local owner/os vs remote ExampleOrgAltAI/os).
                if not existing_rslug or (src == "gitlab" and existing_rslug.split("/")[-1] == rname):
                    target = same_name[0]
        if target is not None:
            if src and src not in target["sources"]:
                target["sources"].append(src)
            if rem.get("description") and not target.get("description"):
                target["description"] = rem["description"]
            if target.get("private") is None and rem.get("private") is not None:
                target["private"] = rem["private"]
            if not target.get("owner") and rem.get("owner"):
                target["owner"] = rem["owner"]
            if not target.get("remote_slug") and rem.get("slug"):
                target["remote_slug"] = rem["slug"]
            return
        if rslug in remote_by_slug:
            existing = remote_by_slug[rslug]
            if src and src not in existing["sources"]:
                existing["sources"].append(src)
            if rem.get("description") and not existing.get("description"):
                existing["description"] = rem["description"]
            return
        copy = dict(rem, sources=list(rem.get("sources") or [src]))
        remote_by_slug[rslug] = copy
        merged.append(copy)

    remote_by_slug: dict[str, dict] = {}
    for r in github_repos:
        _absorb_remote(r, remote_by_slug)
    for r in gitlab_repos:
        _absorb_remote(r, remote_by_slug)
    for r in (remote_local_repos or ()):
        src_tag = (list(r.get("sources") or []) or [f"local:{r.get('host') or 'remote'}"])[0]
        rslug = str(r.get("remote_slug") or "").lower()
        rname = str(r.get("name") or "").lower()
        target = by_remote.get(rslug) if rslug else None
        if target is None and rslug and rslug in remote_by_slug:
            target = remote_by_slug[rslug]
        if target is None:
            same_name = by_name.get(rname) or []
            if len(same_name) == 1:
                existing_rslug = str(same_name[0].get("remote_slug") or "").lower()
                if not existing_rslug or not rslug or existing_rslug == rslug:
                    target = same_name[0]
        if target is not None:
            if src_tag and src_tag not in target["sources"]:
                target["sources"].append(src_tag)
            continue
        merged.append(dict(r, sources=list(r.get("sources") or [src_tag])))
    return merged


def load_repo_catalog(
    repo_root: str | None = None,
    state_dir: str | None = None,
    now_s: float | None = None,
    ttl_s: float = CATALOG_CACHE_TTL_S,
    local_fn=None,
    github_fn=None,
    gitlab_fn=None,
    remote_local_fn=None,
    use_cache: bool = True,
) -> list[dict]:
    """Load merged repo catalog: local repos scanned fresh, remote GitHub+GitLab+peer-host repos cached for `ttl_s`."""
    local_repos = (local_fn or (lambda: discover_local_repos(repo_root)))()
    now = time.time() if now_s is None else float(now_s)
    cache_path = os.path.join(state_dir, CATALOG_CACHE_NAME) if state_dir else ""
    gh_repos = None
    gl_repos = None
    rl_repos = None
    if use_cache and cache_path:
        cached = _read_json(cache_path, None)
        if isinstance(cached, dict) and (now - float(cached.get("ts") or 0)) < ttl_s:
            if isinstance(cached.get("github"), list) and isinstance(cached.get("gitlab"), list):
                gh_repos = cached["github"]
                gl_repos = cached["gitlab"]
                rl_repos = cached.get("remote_local") if isinstance(cached.get("remote_local"), list) else []
    if gh_repos is None or gl_repos is None:
        gh_repos = (github_fn or discover_github_repos)()
        gl_repos = (gitlab_fn or discover_gitlab_repos)()
        if remote_local_fn is not None:
            rl_repos = remote_local_fn()
        elif github_fn is not None or gitlab_fn is not None:
            rl_repos = []
        else:
            rl_repos = discover_remote_local_repos()
        if use_cache and cache_path:
            _atomic_write_json(cache_path, {
                "ts": now, "github": gh_repos, "gitlab": gl_repos, "remote_local": rl_repos,
            })
    return merge_repo_catalog(local_repos, gh_repos, gl_repos, rl_repos)


# ---------------------------------------------------------------- ranking

def _tokenize(text: str) -> set[str]:
    clean = _URL_RE.sub(" ", str(text or "").lower())
    toks: set[str] = set()
    for raw in re.findall(r"[a-z0-9]+(?:[-_][a-z0-9]+)*", clean):
        if len(raw) >= 2 and raw not in _STOPWORDS:
            toks.add(raw)
        for part in re.split(r"[-_]+", raw):
            if len(part) >= 2 and part not in _STOPWORDS:
                toks.add(part)
    return toks


def _name_tokens(name: str) -> set[str]:
    out: set[str] = set()
    for part in re.split(r"[-_./\s]+", str(name or "").lower()):
        if len(part) >= 2 and part not in _STOPWORDS:
            out.add(part)
    return out


def _word_boundary_in(needle: str, haystack: str) -> bool:
    if not needle or not haystack:
        return False
    return bool(re.search(r"(?<![a-z0-9-])" + re.escape(needle.lower()) + r"(?![a-z0-9-])", haystack.lower()))


def _phrase_in(parts: list[str], haystack: str) -> bool:
    clean = [p for p in parts if p]
    if len(clean) < 2 or not haystack:
        return False
    pat = r"(?<![a-z0-9-])" + r"[-_/\s]+".join(re.escape(p.lower()) for p in clean) + r"(?![a-z0-9-])"
    return bool(re.search(pat, haystack.lower()))


def rank_candidates(
    card: dict,
    text: str = "",
    stack: str = "",
    catalog: list[dict] | None = None,
    reason: str = "",
    limit: int = MAX_CANDIDATES,
) -> list[dict]:
    """Rank candidate repos from local + GitHub + GitLab for a missing-repo card."""
    if not catalog:
        return []
    cid = str(card.get("id") or "").strip()
    title = str(card.get("t") or "").strip()
    note = str(card.get("n") or "").strip().replace(MISSING_REPO_NOTE_PREFIX, " ")
    st = str(stack or card.get("stack") or card.get("area") or "").strip().lower()
    head_text = f"{cid} {title}".strip()
    body_text = f"{note}\n{text or ''}\n{reason or ''}".strip()
    full_text = f"{head_text}\n{body_text}".strip()

    head_toks = _tokenize(head_text)
    body_toks = _tokenize(body_text) - head_toks
    all_toks = head_toks | body_toks
    mapped_cat = _STACK_CATEGORY_MAP.get(st, st)
    mentions_example_org = st == "example-org" or bool(_EXAMPLE_ORG_RE.search(full_text))
    explicit_paths = {p.lower().rstrip(".,);:") for p in _GITHUB_PATH_RE.findall(full_text)}

    scored: list[dict] = []
    for entry in catalog:
        score = 0
        reasons: list[str] = []
        name = str(entry.get("name") or "")
        name_l = name.lower()
        slug = str(entry.get("slug") or "")
        slug_l = slug.lower()
        rslug_l = str(entry.get("remote_slug") or "").lower()
        disp_l = str(entry.get("display_path") or "").lower()
        cat_l = str(entry.get("category") or "").lower()
        owner_l = str(entry.get("owner") or "").lower()
        desc = str(entry.get("description") or "")
        is_local = entry.get("source") == "local"

        if disp_l and disp_l in explicit_paths:
            score += 50
            reasons.append("named path")
        elif (slug_l and "/" in slug_l and _word_boundary_in(slug_l, full_text)) or (
            rslug_l and "/" in rslug_l and _word_boundary_in(rslug_l, full_text)
        ):
            score += 45
            reasons.append("exact slug")

        if len(name_l) >= 3 and name_l not in _GENERIC_NAME_TOKENS:
            if _word_boundary_in(name_l, head_text):
                score += 32
                reasons.append("name in title")
            elif _word_boundary_in(name_l, body_text):
                score += 18
                reasons.append("name in body")

        if cat_l and name_l and cat_l not in _GENERIC_NAME_TOKENS:
            cat_words = [w for w in re.split(r"[-_\s]+", cat_l) if w]
            name_words = [w for w in re.split(r"[-_\s]+", name_l) if w]
            if _phrase_in(cat_words + name_words, full_text):
                score += 28
                reasons.append("category+name phrase")
        name_parts = [w for w in re.split(r"[-_]+", name_l) if len(w) >= 2]
        if len(name_parts) >= 2 and _phrase_in(name_parts, full_text):
            score += 24
            reasons.append("name phrase")

        ntoks = {t for t in _name_tokens(name_l) if len(t) >= 3 and t not in _GENERIC_NAME_TOKENS}
        matched_head = ntoks & head_toks
        matched_body = ntoks & body_toks
        if matched_head:
            score += min(33, 11 * len(matched_head))
            reasons.append(f"title tokens: {','.join(sorted(matched_head)[:3])}")
        if matched_body:
            score += min(15, 5 * len(matched_body))
            reasons.append(f"body tokens: {','.join(sorted(matched_body)[:3])}")

        remaining_ntoks = ntoks - matched_head - matched_body
        stem_hits = 0
        for nt in remaining_ntoks:
            if len(nt) < 5:
                continue
            if any(len(qt) >= 5 and (qt.startswith(nt) or nt.startswith(qt)) for qt in all_toks):
                stem_hits += 1
        if stem_hits:
            score += min(8, 4 * stem_hits)
            reasons.append("stem match")

        if desc:
            dtoks = {t for t in _tokenize(desc) if len(t) >= 4 and t not in _GENERIC_NAME_TOKENS}
            dmatch = dtoks & all_toks
            if dmatch:
                score += min(12, 3 * len(dmatch))
                reasons.append("description")

        if mapped_cat and cat_l == mapped_cat:
            score += 8
            reasons.append(f"stack:{st or mapped_cat}")
        if mentions_example_org and (mc_pr_owners.is_example_org_owner(owner_l) or cat_l == "example-org"):
            score += 8
            reasons.append(mc_pr_owners.EXAMPLE_ORG_GITHUB_ORG)
        if st in ("vertex", "vertex-ui") and "vertex" in name_l:
            score += 10
            reasons.append("vertex")
        if st == "kb" and (cat_l == "knowledge-bases" or "kb" in ntoks or "knowledge" in ntoks):
            score += 10
            reasons.append("kb")

        if score < MIN_CANDIDATE_SCORE:
            continue
        if is_local:
            score += 3

        scored.append({**entry, "score": score, "reasons": reasons})

    scored.sort(key=lambda r: (
        -int(r["score"]),
        0 if r.get("source") == "local" else 1,
        len(str(r.get("name") or "")),
        str(r.get("slug") or "").lower(),
    ))
    return scored[:limit]


# ---------------------------------------------------------------- slug & destination helpers

def propose_repo_slug(card: dict, stack: str = "", default_owner: str = "") -> tuple[str, str]:
    """Return `(owner, repo_name)` for a new private repo proposed from `card`.

    Sanitizes `-wt-` and `..` so the proposed name always passes `destination_for_repo()` (review C2).
    """
    st = str(stack or card.get("stack") or card.get("area") or "").strip().lower()
    blob = f"{card.get('t') or ''}\n{card.get('n') or ''}"
    owner = mc_pr_owners.EXAMPLE_ORG_GITHUB_ORG if (st == "example-org" or _EXAMPLE_ORG_RE.search(blob)) else str(default_owner or "").strip()

    raw = str(card.get("id") or "").strip().lower()
    if not raw or len(raw) < 3:
        raw = str(card.get("t") or "new-project").strip().lower()
    slug = re.sub(r"[^a-z0-9]+", "-", raw).strip("-")
    slug = re.sub(r"^(?:task|card|fix|add|build|create|new)-", "", slug) or slug
    # Avoid "-wt-" worktree marker in proposed repo names (review C2)
    while "-wt-" in slug:
        slug = slug.replace("-wt-", "-worktree-")
    slug = re.sub(r"-{2,}", "-", slug)[:40].strip("-")
    if not slug or not slug[0].isalnum() or "-wt-" in slug:
        slug = "new-repo"
    return owner, slug


def _stack_container_dir(stack: str, repo_root: str, stacks_file: str | None = None) -> str:
    if not stack or not stacks_file:
        return ""
    cat = _read_json(stacks_file, None)
    rows = (cat.get("stacks") if isinstance(cat, dict) else cat) or []
    for s in rows:
        if isinstance(s, dict) and s.get("name") == stack and isinstance(s.get("cwd"), str) and s["cwd"]:
            d = os.path.expanduser(s["cwd"])
            if os.path.isdir(d) and _safe_within_root(d, repo_root) and not os.path.exists(os.path.join(d, ".git")):
                return d
    return ""


def destination_for_repo(
    name: str,
    stack: str = "",
    owner: str = "",
    repo_root: str | None = None,
    stacks_file: str | None = None,
) -> str:
    """Compute a safe local checkout path under `~/Github` for cloning or creating repo `name`."""
    clean_name = str(name or "").strip()
    if not _SAFE_REPO_NAME_RE.match(clean_name) or ".." in clean_name or "-wt-" in clean_name.lower():
        raise ValueError(f"unsafe repo name: {clean_name!r}")
    root = os.path.expanduser(repo_root or DEFAULT_REPOS_ROOT)
    st = str(stack or "").strip().lower()
    ow = str(owner or "").strip().lower()

    parent = _stack_container_dir(st, root, stacks_file)
    if not parent:
        if mc_pr_owners.is_example_org_owner(ow) or st == "example-org":
            cat = "example-org"
        elif st in _STACK_CATEGORY_MAP:
            cat = _STACK_CATEGORY_MAP[st]
        elif st and _SAFE_REPO_NAME_RE.match(st) and os.path.isdir(os.path.join(root, st)) and not os.path.exists(os.path.join(root, st, ".git")):
            cat = st
        elif os.path.isdir(os.path.join(root, "tools")):
            cat = "tools"
        else:
            cat = ""
        parent = os.path.join(root, cat) if cat else root

    dest = os.path.join(parent, clean_name)
    if not _safe_within_root(dest, root):
        raise ValueError(f"destination escapes repo root: {dest!r}")
    return dest


# ---------------------------------------------------------------- ask menu generation

def missing_repo_qid(cid: str, attempt: int = 1) -> str:
    """Stable question ID strictly <= 40 chars so `src/ask.ts` never truncates the hash or `-rN` suffix (review H1)."""
    att = max(1, int(attempt))
    suffix = f"-r{att}" if att > 1 else ""
    h = hashlib.sha1(str(cid or "").encode("utf-8")).hexdigest()[:8]
    # "mr-" (3) + safe + "-" (1) + h (8) + suffix <= 40
    max_safe = max(1, 40 - 3 - 1 - len(h) - len(suffix))
    safe = re.sub(r"[^a-z0-9-]", "-", str(cid or "card").lower())[:max_safe].strip("-") or "card"
    return f"mr-{safe}-{h}{suffix}"


def _truncate(text: str, max_len: int) -> str:
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(s) <= max_len:
        return s
    return s[: max_len - 1].rstrip() + "…"


def build_missing_repo_ask(
    card: dict,
    candidates: list[dict],
    stack: str = "",
    reason: str = "",
    attempt: int = 1,
    repo_root: str | None = None,
    stacks_file: str | None = None,
    default_owner: str = "",
    home: str | None = None,
    last_error: str = "",
    recommend_first: bool = False,
) -> tuple[str, dict, list[dict]]:
    """Build `(discord_text, ask_payload, options_meta)` for a missing-repo card.

    Always sets `"gate": "owner-fact"`, includes a "Create new private repo" option + "✏️ Other",
    marks the first candidate as recommended with `recommend_first` (the stack's default repo),
    prefixes with `"New question (not the earlier menu): "` when `attempt > 1`, and surfaces `last_error`
    when a prior clone/create attempt failed.
    """
    cid = str(card.get("id") or "").strip()
    title = _truncate(str(card.get("t") or cid), 180)
    st = str(stack or card.get("stack") or card.get("area") or "").strip()
    root = os.path.expanduser(repo_root or DEFAULT_REPOS_ROOT)
    h = home or HOME
    short_why = _truncate(str(reason or "no target repo found"), 260)

    options: list[object] = []
    options_meta: list[dict] = []

    for cand in (candidates or [])[:MAX_CANDIDATES]:
        src = str(cand.get("source") or "local")
        sources = list(cand.get("sources") or [src])
        desc_tail = f" — {_truncate(cand.get('description') or '', 120)}" if cand.get("description") else ""
        if src == "local":
            disp = str(cand.get("display_path") or _short_path(str(cand.get("path") or ""), h))
            label = f"📁 {disp}"
            extra = " + ".join(s.capitalize() if s != "github" else "GitHub" for s in sources if s != "local")
            src_note = f"Local git repo ({extra})" if extra else "Local git repo (ready now)"
            desc = _truncate(f"{src_note}{desc_tail}. Sets repo field and starts autogrind.", 240)
            options.append({"label": label, "description": desc})
            options_meta.append({
                "label": label,
                "action": "local",
                "path": str(cand.get("path") or ""),
                "display_path": disp,
                "slug": str(cand.get("slug") or ""),
            })
        elif src == "github":
            slug = str(cand.get("slug") or "")
            name = str(cand.get("name") or slug.split("/")[-1])
            owner = str(cand.get("owner") or slug.split("/")[0])
            try:
                dest = destination_for_repo(name, stack=st, owner=owner, repo_root=root, stacks_file=stacks_file)
            except ValueError:
                continue  # skip remote candidate whose name fails destination validation (review C2)
            disp_dest = _short_path(dest, h)
            label = f"🐙 GitHub: {slug}"
            vis = "private" if cand.get("private") else "public"
            desc = _truncate(f"Clone from GitHub ({vis}) to {disp_dest}{desc_tail}.", 240)
            options.append({"label": label, "description": desc})
            options_meta.append({
                "label": label,
                "action": "clone_github",
                "slug": slug,
                "owner": owner,
                "name": name,
                "dest": dest,
                "display_path": disp_dest,
                "clone_url": str(cand.get("clone_url") or f"https://github.com/{slug}"),
            })
        elif src == "gitlab":
            slug = str(cand.get("slug") or "")
            name = str(cand.get("name") or slug.split("/")[-1])
            owner = str(cand.get("owner") or slug.split("/")[0])
            try:
                dest = destination_for_repo(name, stack=st, owner=owner, repo_root=root, stacks_file=stacks_file)
            except ValueError:
                continue  # review C2
            disp_dest = _short_path(dest, h)
            label = f"🦊 GitLab: {slug}"
            desc = _truncate(f"Clone from local GitLab to {disp_dest}{desc_tail}.", 240)
            options.append({"label": label, "description": desc})
            options_meta.append({
                "label": label,
                "action": "clone_gitlab",
                "slug": slug,
                "owner": owner,
                "name": name,
                "dest": dest,
                "display_path": disp_dest,
                "clone_url": str(cand.get("clone_url") or f"gitlab-rig:{slug}.git"),
            })
        elif src == "remote_local":
            host = str(cand.get("host") or "").strip()
            rpath = str(cand.get("remote_path") or cand.get("display_path") or "").strip()
            name = str(cand.get("name") or "").strip()
            if not host or not _SAFE_SSH_HOST_RE.match(host) or not _SAFE_REMOTE_GITHUB_PATH_RE.match(rpath) or ".." in rpath:
                continue
            try:
                dest = destination_for_repo(name, stack=st, owner="", repo_root=root, stacks_file=stacks_file)
            except ValueError:
                continue
            disp_dest = _short_path(dest, h)
            label = f"💻 {host}: {rpath}"
            desc = _truncate(f"Clone from {host} ({rpath}) to {disp_dest}.", 240)
            options.append({"label": label, "description": desc})
            options_meta.append({
                "label": label,
                "action": "clone_remote_local",
                "host": host,
                "remote_path": rpath,
                "name": name,
                "dest": dest,
                "display_path": disp_dest,
                "clone_url": f"{host}:{rpath}",
            })

    new_owner, new_name = propose_repo_slug(card, stack=st, default_owner=default_owner)
    new_dest = destination_for_repo(new_name, stack=st, owner=new_owner, repo_root=root, stacks_file=stacks_file)
    if os.path.exists(new_dest):
        base_name = new_name
        picked = False
        for n in range(2, 10):
            cand_name = f"{base_name[:60]}-{n}"
            cand_dest = destination_for_repo(cand_name, stack=st, owner=new_owner, repo_root=root, stacks_file=stacks_file)
            if not os.path.exists(cand_dest):
                new_name, new_dest, picked = cand_name, cand_dest, True
                break
        if not picked:
            suf = hashlib.sha1(cid.encode("utf-8")).hexdigest()[:6]
            new_name = f"{base_name[:56]}-{suf}"
            new_dest = destination_for_repo(new_name, stack=st, owner=new_owner, repo_root=root, stacks_file=stacks_file)
    new_slug = f"{new_owner}/{new_name}" if new_owner else new_name
    disp_new_dest = _short_path(new_dest, h)
    create_label = f"🆕 Create new private repo: {new_slug}"
    create_desc = _truncate(
        f"Creates a new private GitHub repo ({new_slug}) cloned to {disp_new_dest}, sets the card's repo field, and unblocks autogrind.",
        240,
    )
    options.append({"label": create_label, "description": create_desc})
    options_meta.append({
        "label": create_label,
        "action": "create_private",
        "slug": new_slug,
        "owner": new_owner,
        "name": new_name,
        "dest": new_dest,
        "display_path": disp_new_dest,
        "private": True,
    })

    options.append("✏️ Other (type or dictate a reply)")

    reask_prefix = "New question (not the earlier menu): " if int(attempt) > 1 else ""
    stack_bit = f" (stack: `{st}`)" if st else ""
    shown_cands = len([m for m in options_meta if m.get("action") != "create_private"])
    cand_bit = (
        f"Top {shown_cands} match(es) from local ~/Github (rig + Mac), GitHub (user + ExampleOrgAltAI), and local GitLab:"
        if shown_cands else
        "No matching repo found across local ~/Github (rig + Mac), GitHub (user + ExampleOrgAltAI), or local GitLab."
    )
    if recommend_first:
        cand_bit = f"Recommended: {options_meta[0]['display_path']}, the default repo of this stack.\n{cand_bit}"
    err_bit = f"\nPrevious attempt failed: {_truncate(last_error, 180)}" if str(last_error or "").strip() else ""
    q_text = (
        f"{reask_prefix}📁 `{cid}`{stack_bit}: {title}\n"
        f"Autogrind cannot start this card because it has no target repo ({short_why}).{err_bit}\n"
        f"{cand_bit} Pick an existing repo, create a new private repo, or type a path/slug in Other."
    )
    qid = missing_repo_qid(cid, attempt)
    ask_payload = {
        "questions": [{
            "id": qid,
            "question": q_text,
            "options": options,
            "multi": False,
            "gate": "owner-fact",
            **({"recommended": 0} if recommend_first else {}),
        }]
    }
    head = (
        f"📁 Autogrind needs a target repo for `{cid}`"
        + (f" (re-ask #{int(attempt)})" if int(attempt) > 1 else "")
        + "."
    )
    text = f"{head}\n```ask\n{json.dumps(ask_payload, ensure_ascii=False)}\n```"
    return text, ask_payload, options_meta


# ---------------------------------------------------------------- asks.json inspection

def read_asks(asks_path: str | None) -> dict | None:
    """Return parsed `asks.json` dict, or `None` if unreadable/corrupt/missing (fail-closed signal for review H5)."""
    if not asks_path:
        return None
    try:
        with open(asks_path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return None
    return d if isinstance(d, dict) else None


def open_menu_ids(asks_path: str | None) -> set[str] | None:
    """Message IDs of currently open, non-cancelled, unanswered owner menus in `asks.json`.

    Returns `None` when `asks_path` is provided and cannot be read/parsed so callers fail closed instead of
    spamming re-prompts during transient I/O errors (review H5).
    """
    if not asks_path:
        return set()
    d = read_asks(asks_path)
    if d is None:
        return None
    out: set[str] = set()
    for s in (d.get("sets") or []):
        if not isinstance(s, dict) or s.get("cancelled") or s.get("answered"):
            continue
        mids = s.get("messageIds") or {}
        answers = s.get("answers") or {}
        clarify = s.get("clarify") or {}
        responded = s.get("responded") or {}
        for i, q in enumerate(s.get("questions") or []):
            qid = str((q or {}).get("id") or "")
            mid = mids.get(str(i)) or mids.get(qid)
            if not mid:
                continue
            if clarify.get(qid):
                out.add(str(mid))
                continue
            if not answers.get(qid) and not responded.get(str(i)):
                out.add(str(mid))
    return out


def find_menu_answer(
    asks_path: str | None,
    menu_id: str = "",
    qid: str = "",
    card_id: str = "",
) -> dict | None:
    """Find a verified owner answer for a missing-repo ask in `asks.json`.

    - Never matches cancelled sets or bot auto-answers (`answerVia == "auto"` or `status == "autoAnswered"`).
    - When `menu_id` is provided, matches strictly on `m_id == menu_id` (review M3).
    - Reads both structured `answers[qid]` AND single-question reply/voice/text `s["answer"]` (review H3).
    - Searches newest closed sets first (review M3).
    """
    d = read_asks(asks_path)
    if d is None:
        return None
    target_mid = str(menu_id or "").strip()
    target_qid = str(qid or "").strip()
    target_cid = str(card_id or "").strip()
    if not target_mid and not target_qid:
        return None

    open_sets = [s for s in (d.get("sets") or []) if isinstance(s, dict)]
    closed_sets = sorted(
        (s for s in (d.get("closed") or []) if isinstance(s, dict)),
        key=lambda s: int(s.get("answeredAt") or s.get("createdAt") or 0),
        reverse=True,
    )
    for s in [*open_sets, *closed_sets]:
        if s.get("cancelled"):
            continue
        if s.get("answerVia") == "auto" or s.get("status") == "autoAnswered":
            continue
        scard = str(s.get("card") or "").strip()
        if target_cid and scard and scard != target_cid:
            continue
        mids = s.get("messageIds") or {}
        answers = s.get("answers") or {}
        clarify = s.get("clarify") or {}
        qs = s.get("questions") or []
        for i, q in enumerate(qs):
            q_id = str((q or {}).get("id") or "")
            m_id = str(mids.get(str(i)) or mids.get(q_id) or "")
            if target_mid:
                if m_id != target_mid:
                    continue
            else:
                if q_id != target_qid:
                    continue
                if target_cid and scard != target_cid:
                    continue
            if clarify.get(q_id):
                continue
            texts = _answer_texts(answers.get(q_id))
            if not texts and s.get("answered") and len(qs) == 1:
                # Reply/voice/text answers recorded by AskStore.markAnswered() populate s["answer"] (review H3)
                texts = _answer_texts(s.get("answer"))
            if texts:
                return {
                    "menuId": m_id or target_mid,
                    "qid": q_id,
                    "texts": texts,
                    "answerVia": str(s.get("answerVia") or ""),
                    "answeredAt": int(s.get("answeredAt") or 0),
                }
    return None


# ---------------------------------------------------------------- due detection (never float)

def _has_open_blockers(c: dict, by_id: dict) -> bool:
    """True when card `c` lists at least one `blockedBy` ref that is not a done card."""
    raw = c.get("blockedBy")
    if not raw:
        return False
    refs = [raw] if isinstance(raw, str) else list(raw)
    for r in refs:
        ref = str(r or "").strip()
        if not ref:
            continue
        b = by_id.get(ref)
        if b is None or b.get("s") != "done":
            return True
    return False


def _card_manually_held(c: dict, holds: set | None = None) -> bool:
    cid = str(c.get("id") or "")
    if holds and cid in holds:
        return True
    if c.get("owner") in (True, "true", "1", 1):
        return True
    if _card_tags(c) & _MANUAL_TAGS:
        return True
    note = str(c.get("n") or "")
    if _STOPPED_OR_PAUSED_RE.search(note):
        return True
    return False


def missing_repo_due(
    cards: list[dict],
    skipped: list[tuple[str, str]],
    ctx: dict,
    led: dict,
    now_ms: int,
    asks_path: str | None = None,
    resolve_fn=None,
    task_path_fn=None,
    reprompt_cooldown_s: int = REPROMPT_COOLDOWN_S,
    ask_backoff_h: int = ASK_BACKOFF_H,
    recheck_ledger: bool = True,
    keep_stacks=(),
) -> list[tuple[dict, str, str, int]]:
    """Return `[(card, stack, reason, attempt)]` for every missing-repo card that has no live open menu.

    Checks:
    1. Cards skipped in `pick()` with `"no repo..."`.
    2. Cards waiting in `ctx["waits"]` (slot/budget/lane) that also lack a repo when `resolve_fn` is provided.
    3. Cards already in `led` whose previous ask menu expired/closed/was unresolved and still have no repo
       (when `recheck_ledger=True`; skipped for manually stopped/paused/held cards per review H5).
    """
    by_id = {c.get("id"): c for c in cards if isinstance(c, dict) and c.get("id")}
    open_ids = open_menu_ids(asks_path)
    asks_unreadable = open_ids is None
    open_set = open_ids if open_ids is not None else set()
    own_stack = ctx.get("stackOf") or (lambda c: str(c.get("stack") or c.get("area") or ""))
    holds = set(ctx.get("holds") or ())

    def stack_of(c: dict) -> str:  # a unit-example-org-* card is in the stack infra, and its repo is the one of example-org
        return mc_stack_repos.routing_stack(c, own_stack(c))

    def _task_text(c: dict) -> str:
        if not task_path_fn:
            return ""
        tp = task_path_fn(c)
        if not tp:
            return ""
        try:
            return open(tp, encoding="utf-8", errors="replace").read(200_000)
        except OSError:
            return ""

    missing_map: dict[str, tuple[dict, str, str]] = {}
    for cid, why in skipped or ():
        if str(why or "").startswith("no repo") and cid in by_id:
            c = by_id[cid]
            missing_map[cid] = (c, stack_of(c), str(why))

    if resolve_fn:
        for cid in (ctx.get("waits") or {}):
            if cid in missing_map or cid not in by_id:
                continue
            c = by_id[cid]
            st = stack_of(c)
            repo, how = resolve_fn(c, _task_text(c), st)
            if not repo:
                missing_map[cid] = (c, st, f"no repo ({how})")

    for cid in list(led.keys()):
        c = by_id.get(cid)
        if not c or c.get("s") in ("done", "running"):
            led.pop(cid, None)
            continue
        if c.get("s") == "backlog" and cid not in missing_map:
            led.pop(cid, None)
            continue
        if c.get("s") == "blocked" and _has_open_blockers(c, by_id):
            continue
        if resolve_fn:
            st = stack_of(c)
            repo, how = resolve_fn(c, _task_text(c), st)
            if repo:
                entry = led.get(cid) or {}
                if st not in keep_stacks or not (_waits_on_own_menu(c, entry) or owner_answered(asks_path, cid, entry)):
                    led.pop(cid, None)  # a kept entry: release_defaulted_asks or apply_missing_repo_answers takes it next run
                continue
            if recheck_ledger and cid not in missing_map:
                missing_map[cid] = (c, st, f"no repo ({how})")
        elif recheck_ledger and cid not in missing_map and not str(c.get("repo") or "").strip():
            missing_map[cid] = (c, stack_of(c), str((led.get(cid) or {}).get("reason") or "no repo"))

    due: list[tuple[dict, str, str, int]] = []
    for cid, (c, st, why) in missing_map.items():
        if c.get("s") in ("done", "running") or _card_manually_held(c, holds):
            continue
        if c.get("s") == "blocked" and _has_open_blockers(c, by_id):
            continue
        entry = led.get(cid) or {}
        if st in keep_stacks and not entry.get("handledMenuId") and _menu_answer(asks_path, cid, entry):
            continue  # apply_missing_repo_answers takes this answer next run; a new question would hide it
        q_mid = _discord_msg_id(c.get("q"))
        led_mid = str(entry.get("menuId") or "")

        # Fail closed when asks.json is unreadable and a menu link already exists (review H5)
        if asks_unreadable and (q_mid or led_mid):
            continue
        if (q_mid and q_mid in open_set) or (led_mid and led_mid in open_set):
            continue

        post_fail_ms = int(entry.get("postFailedMs") or 0)
        if post_fail_ms and (now_ms - post_fail_ms) < ask_backoff_h * 3600_000:
            continue
        resolved_ms = int(entry.get("resolvedMs") or 0)
        card_cts = int(c.get("cts") or 0)
        if resolved_ms and (card_cts <= resolved_ms or (now_ms - resolved_ms) < ask_backoff_h * 3600_000):
            continue
        asked_ms = int(entry.get("askedMs") or 0)
        if asked_ms and (now_ms - asked_ms) < reprompt_cooldown_s * 1000:
            continue
        if not entry and q_mid and not asks_path:
            continue

        attempt = (int(entry.get("attempt") or 1) + 1) if asked_ms else 1
        due.append((c, st, why, attempt))

    return due


# ---------------------------------------------------------------- posting asks

def _post_discord_ask(post_url: str, channel_id: str, text: str, card_id: str, timeout: float = DEFAULT_POST_TIMEOUT_S) -> dict:
    body = json.dumps({"channel": channel_id, "text": text, "card": card_id}).encode("utf-8")
    req = urllib.request.Request(post_url, data=body, headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read())


def _extract_menu_url(res: dict, qid: str) -> tuple[str, bool]:
    """Return `(menu_url, is_still_open)` ONLY from real ask menus (`asks` or `stillOpen`).

    Delegates to mc_steps.extract_post_menu (card ux-audit-c): non-owner `decided` takes precedence over
    `asks`, and bare prose `res["url"]` is never returned.
    """
    urls, is_still_open, _ = mc_steps.extract_post_menu(res, qid=qid)
    return (urls[0], is_still_open) if urls else ("", False)


def ask_missing_repo(
    due: list[tuple[dict, str, str, int]],
    led: dict,
    dry_run: bool = False,
    limit: int = 5,
    *,
    post_url: str = "http://127.0.0.1:47821/post",
    channel_id: str = CHIEF_ID,
    mc_bin: str = "mc",
    repo_root: str | None = None,
    state_dir: str | None = None,
    stacks_file: str | None = None,
    default_owner: str = "",
    catalog: list[dict] | None = None,
    catalog_fn=None,
    post_fn=None,
    run_fn=None,
    now_ms_fn=None,
    log_fn=None,
    task_path_fn=None,
    budget_s: float = DEFAULT_STEP_BUDGET_S,
) -> list[dict]:
    """Search repos, post one owner ask per due missing-repo card (up to `limit` within `budget_s`), and link `q` + `waiting`."""
    if not due:
        return []
    t_start = time.monotonic()
    now_fn = now_ms_fn or (lambda: int(time.time() * 1000))
    logger = log_fn or (lambda _msg: None)
    runner = run_fn or subprocess.run
    poster = post_fn or (lambda ch, txt, cid: _post_discord_ask(post_url, ch, txt, cid))

    if catalog is None:
        catalog = (catalog_fn or (lambda: load_repo_catalog(repo_root=repo_root, state_dir=state_dir)))()

    # A second clone of a stack's default repo is never an option (card fm-autogrind-stack-default-repo).
    catalog = mc_stack_repos.with_defaults(catalog, os.path.expanduser(repo_root or DEFAULT_REPOS_ROOT), parse_git_remote_slug)
    offered = mc_stack_repos.drop_duplicates(catalog, mc_stack_repos.load())

    posted: list[dict] = []
    for c, st, why, attempt in due[:limit]:
        if budget_s > 0 and (time.monotonic() - t_start) >= budget_s:
            logger(f"missing-repo ask: wall-clock budget ({budget_s:.0f}s) reached; deferring remaining cards")
            break
        cid = str(c["id"])
        try:
            task_text = ""
            if task_path_fn:
                tp = task_path_fn(c)
                if tp:
                    try:
                        task_text = open(tp, encoding="utf-8", errors="replace").read(200_000)
                    except OSError:
                        task_text = ""
            prev_entry = led.get(cid) or {}
            cands = rank_candidates(c, text=task_text, stack=st, catalog=offered, reason=why.split(mc_stack_repos.DEFAULT_KEPT)[0], limit=MAX_CANDIDATES)
            default = mc_stack_repos.offer(c, st, offered)
            if default:  # owner rule 2026-12-27: the stack's default repo is always the first, recommended option
                cands = ([default] + [e for e in cands if e.get("path") != default["path"]])[:MAX_CANDIDATES]
            text, ask_payload, options_meta = build_missing_repo_ask(
                c, cands, stack=st, reason=why, attempt=attempt,
                repo_root=repo_root, stacks_file=stacks_file, default_owner=default_owner,
                last_error=str(prev_entry.get("lastError") or prev_entry.get("lastUnresolved") or ""),
                recommend_first=bool(default),
            )
            qid = ask_payload["questions"][0]["id"]
            prop_owner, _ = propose_repo_slug(c, stack=st, default_owner=default_owner)
            if dry_run:
                posted.append({"card": cid, "dryRun": True, "attempt": attempt, "candidates": len(cands), "text": text})
                continue
            try:
                res = poster(channel_id, text, cid)
            except Exception as e:
                logger(f"missing-repo ask post FAILED for {cid}: {str(e)[:200]}")
                led.setdefault(cid, {})["postFailedMs"] = now_fn()
                continue

            urls, is_still_open, outcome = mc_steps.extract_post_menu(res, qid=qid)
            url = urls[0] if urls else ""
            if not url:
                if outcome in ("decided", "alreadyAnswered"):
                    logger(f"missing-repo ask {cid}: /post {outcome}; not setting waiting")
                    led.setdefault(cid, {}).update({"resolvedMs": now_fn(), "resolvedOutcome": outcome})
                else:
                    logger(f"missing-repo ask {cid}: /post returned no menu URL ({outcome})")
                    led.setdefault(cid, {})["postFailedMs"] = now_fn()
                continue

            raw_note = str(c.get("n") or "").strip()
            prev_note = prev_entry.get("prevNote")
            if prev_note is None:
                prev_note = raw_note.replace(MISSING_REPO_NOTE_PREFIX, "").strip()
            wait_note = f"{MISSING_REPO_NOTE_PREFIX} {prev_note}".strip()[:400]

            prev_q = str(c.get("q") or "").strip() or "-"
            from_states = (
                "planned,backlog,partial,blocked,open,waiting"
                if c.get("s") == "backlog"
                else "planned,partial,blocked,open,waiting"
            )
            rq = runner([mc_bin, "q", cid, url], capture_output=True, text=True, timeout=30)
            rs = (
                runner(
                    [mc_bin, "set", cid, "waiting", wait_note,
                     "--action", MISSING_REPO_ACTION,
                     "--from", from_states],
                    capture_output=True, text=True, timeout=30,
                )
                if getattr(rq, "returncode", 1) == 0 else None
            )
            rs_out = str(getattr(rs, "stdout", "") or "").strip() if rs is not None else ""
            converted_away = (
                rs is not None
                and getattr(rs, "returncode", 1) == 0
                and bool(rs_out)
                and ("-> waiting" not in rs_out)
            )
            if rs is None or getattr(rs, "returncode", 1) != 0 or converted_away:
                if not converted_away and getattr(rq, "returncode", 1) == 0:
                    runner([mc_bin, "q", cid, prev_q], capture_output=True, text=True, timeout=30)
                if converted_away:
                    led.setdefault(cid, {}).update({"resolvedMs": now_fn(), "resolvedOutcome": "mc-converted"})
                    logger(f"missing-repo ask {cid}: mc set converted away from waiting ({rs_out[:120]})")
                else:
                    led.setdefault(cid, {})["postFailedMs"] = now_fn()
                    logger(f"missing-repo ask {cid}: card NOT set waiting")
                continue

            mid = _discord_msg_id(url)
            # When adopting a stillOpen menu that we already tracked, preserve its original qid & options (review H2)
            preserve = is_still_open and prev_entry.get("menuId") == mid and bool(prev_entry.get("options"))
            led[cid] = {
                "askedMs": int(prev_entry.get("askedMs") or now_fn()) if preserve else now_fn(),
                "url": url,
                "menuId": mid,
                "qid": prev_entry["qid"] if preserve else qid,
                "attempt": int(prev_entry.get("attempt") or attempt) if preserve else attempt,
                "stack": st,
                "defaultOwner": prop_owner,
                "reason": why,
                "prevNote": prev_note,
                "options": prev_entry["options"] if preserve else options_meta,
                **({"ownerAnswered": True} if prev_entry.get("handledMenuId") or prev_entry.get("ownerAnswered") else {}),
            }
            c["s"] = "waiting"
            c["q"] = url
            c["action"] = MISSING_REPO_ACTION
            c["n"] = wait_note
            logger(f"missing-repo ask {cid} (attempt {led[cid]['attempt']}, {len(cands)} candidates): {url}; {_truncate(why, 260)}")
            posted.append({"card": cid, "url": url, "menuId": mid, "attempt": led[cid]["attempt"], "candidates": len(cands)})
        except Exception as e:  # noqa: BLE001 — isolate per-card failures so batch continues (review C2)
            logger(f"missing-repo ask error for {cid}: {type(e).__name__}: {str(e)[:200]}")
            if not dry_run:
                led.setdefault(cid, {})["postFailedMs"] = now_fn()
    return posted


# ---------------------------------------------------------------- applying owner answers

def _strip_opt_decor(text: str) -> str:
    s = re.sub(r"^\s*\d+[.)]\s*", "", str(text or "").strip())
    return re.sub(r"^[^\w~/]+", "", s).strip().lower()


def _matches_option_label(text: str, entry: dict) -> bool:
    ans = str(text or "").strip()
    if not ans:
        return False
    norm = _strip_opt_decor(ans)
    for opt in (entry.get("options") or []):
        lbl = str(opt.get("label") or "").strip()
        if lbl and (ans == lbl or norm == _strip_opt_decor(lbl)):
            return True
    return False


def resolve_owner_answer(
    texts: list[str],
    entry: dict,
    *,
    catalog: list[dict] | None = None,
    repo_root: str | None = None,
    stacks_file: str | None = None,
    default_owner: str = "",
    git_top_fn=None,
) -> dict:
    """Interpret the owner's recorded answer text(s) against the menu's `options` metadata or free-text reply."""
    if not texts:
        return {"kind": "unresolved", "why": "empty answer"}
    ans = str(texts[0] or "").strip()
    if any(_OTHER_PREFIX_RE.match(str(t)) for t in texts[1:]):  # ["Create ...", "Other: the first, but not today"]; a plain pick has no "Other:"
        return {"kind": "unresolved", "why": "more words beside the option"}
    opts = entry.get("options") or []
    st = str(entry.get("stack") or "")
    eff_owner = str(entry.get("defaultOwner") or default_owner or (mc_pr_owners.EXAMPLE_ORG_GITHUB_ORG if st == "example-org" else "")).strip()
    root = os.path.expanduser(repo_root or DEFAULT_REPOS_ROOT)
    top_fn = git_top_fn or (lambda p: _git_top(p, repo_root=root))

    # 1. Exact or normalized match against one of the posted menu options
    for opt in opts:
        lbl = str(opt.get("label") or "").strip()
        if lbl and (ans == lbl or _strip_opt_decor(ans) == _strip_opt_decor(lbl)):
            act = str(opt.get("action") or "")
            if act == "local":
                return {"kind": "local", "path": opt["path"], "display_path": opt.get("display_path") or opt["path"]}
            if act in ("clone_github", "clone_gitlab", "clone_remote_local", "create_private"):
                return {"kind": act, **{k: v for k, v in opt.items() if k != "action"}}

    # 2. Free-text `✏️ Other: ...` or direct reply/voice answer
    other_body = _OTHER_PREFIX_RE.sub("", ans).strip() if _OTHER_PREFIX_RE.match(ans) else ans
    if not other_body:
        return {"kind": "unresolved", "why": "blank reply"}
    if _REPOLESS_ANSWER_RE.match(other_body):
        return {"kind": "repoless"}

    # Check explicit create / local path / repo slug BEFORE deferral words (review M7: "wait-queue" must work)
    m_create = _CREATE_ANSWER_RE.match(other_body)
    if m_create:
        raw_spec = m_create.group(1).strip().strip("`'\".,;")
        try:
            if "/" in raw_spec and _SAFE_GITHUB_SLUG_RE.match(raw_spec):
                ow, nm = raw_spec.split("/", 1)
                dest = destination_for_repo(nm, stack=st, owner=ow, repo_root=root, stacks_file=stacks_file)
                return {"kind": "create_private", "slug": raw_spec, "owner": ow, "name": nm, "dest": dest, "private": True}
            clean_nm = re.sub(r"[^a-z0-9._-]+", "-", raw_spec.lower()).strip("-")[:63]
            if _SAFE_REPO_NAME_RE.match(clean_nm):
                slug = f"{eff_owner}/{clean_nm}" if eff_owner else clean_nm
                dest = destination_for_repo(clean_nm, stack=st, owner=eff_owner, repo_root=root, stacks_file=stacks_file)
                return {"kind": "create_private", "slug": slug, "owner": eff_owner, "name": clean_nm, "dest": dest, "private": True}
        except ValueError as e:
            return {"kind": "unresolved", "why": f"unsafe new repo name: {e}"}

    def _item_to_choice(item: dict) -> dict | None:
        try:
            if item.get("source") == "local" and item.get("path"):
                return {"kind": "local", "path": item["path"], "display_path": item.get("display_path") or item["path"]}
            if item.get("source") == "github":
                slug = str(item["slug"])
                ow, nm = slug.split("/", 1)
                dest = destination_for_repo(nm, stack=st, owner=ow, repo_root=root, stacks_file=stacks_file)
                return {"kind": "clone_github", "slug": slug, "owner": ow, "name": nm, "dest": dest}
            if item.get("source") == "gitlab":
                slug = str(item["slug"])
                ow = slug.split("/", 1)[0]
                nm = str(item.get("name") or slug.split("/")[-1])
                dest = destination_for_repo(nm, stack=st, owner=ow, repo_root=root, stacks_file=stacks_file)
                return {"kind": "clone_gitlab", "slug": slug, "owner": ow, "name": nm, "dest": dest,
                        "clone_url": str(item.get("clone_url") or f"gitlab-rig:{slug}.git")}
            if item.get("source") == "remote_local":
                host = str(item.get("host") or "").strip()
                rpath = str(item.get("remote_path") or item.get("display_path") or "").strip()
                nm = str(item.get("name") or "").strip()
                dest = destination_for_repo(nm, stack=st, owner="", repo_root=root, stacks_file=stacks_file)
                return {"kind": "clone_remote_local", "host": host, "remote_path": rpath, "name": nm,
                        "dest": dest, "clone_url": f"{host}:{rpath}"}
        except ValueError:
            return None
        return None

    def _is_plausible_uncataloged_slug(tok: str) -> bool:
        if tok.lower() in _TRIVIAL_SLASH_SLUGS:
            return False
        ow, nm = tok.split("/", 1)
        if len(ow) < 2 or len(nm) < 2 or mc_stack_repos.is_choice_pair(tok, other_body):
            return False
        if not any(ch.isalpha() for ch in ow):
            return False
        return True

    defaults = mc_stack_repos.load()
    offered = mc_stack_repos.drop_duplicates(catalog or [], defaults)
    default_paths = {os.path.expanduser(p) for k, p in defaults.get(st, {}).items() if k in ("code", "docs")}

    def _explicit_choice(tok: str) -> dict | None:
        """The repo of one path or `owner/repo` word; None when it is neither."""
        m = _GITHUB_PATH_RE.search(tok)
        if m or tok.startswith(("~/", "/")):
            top = top_fn(os.path.expanduser((m.group(1) if m else tok).rstrip(".")))
            if top:
                return {"kind": "local", "path": top, "display_path": _short_path(top)}
            return {"kind": "unresolved", "why": f"{tok[:100]} is not a git repo here"}
        if not _SAFE_GITHUB_SLUG_RE.match(tok):
            return None
        hits = [
            item for item in (catalog or ())
            if tok.lower() in (str(item.get("slug") or "").lower(), str(item.get("remote_slug") or "").lower())
        ]
        ch = _item_to_choice(hits[0]) if len(hits) == 1 else None
        if not ch and set(tok.lower().split("/")) <= {str(item.get("name") or "").lower() for item in offered}:
            return {"kind": "unresolved", "why": f"{tok} names two repos"}
        if ch or not _is_plausible_uncataloged_slug(tok) or _OPEN_OR_DEFER_RE.search(other_body):
            return ch
        try:
            ow, nm = tok.split("/", 1)
            dest = destination_for_repo(nm, stack=st, owner=ow, repo_root=root, stacks_file=stacks_file)
            return {"kind": "clone_github", "slug": tok, "owner": ow, "name": nm, "dest": dest}
        except ValueError as e:
            return {"kind": "unresolved", "why": f"unsafe repo slug: {e}"}

    def _read(part: str, exception: bool = False) -> tuple[dict | None, bool]:
        """(choice, True when the part says something about a repo that is no plain answer)."""
        explicit, items, ruled_out, doubt = mc_repo_answer.named_repos(
            part, offered, strict=exception, stopwords=_STOPWORDS, generic=_GENERIC_NAME_TOKENS, defaults=default_paths)
        exact = [ch for ch in map(_explicit_choice, explicit) if ch]
        if doubt and (exception or not exact):
            return None, True
        found = exact + [ch for ch in map(_item_to_choice, items) if ch]
        distinct = {str(ch.get("path") or ch.get("slug") or ch.get("remote_path") or ch): ch for ch in found}
        if len(distinct) > 1:
            return {"kind": "unresolved", "why": f"ambiguous repo name in reply ({len(distinct)} matches)"}, True
        return next(iter(distinct.values()), None), ruled_out

    # A repo in an exception or an example ("unless I say otherwise, like put this in docs repo") is not the answer (card
    # autogrind-repo-answer-docs-misread). An example counts only when the reply says nothing else about a repo.
    main_part, aside, exception, used = mc_repo_answer.split_asides(mc_repo_answer.clean(other_body))
    if used or mc_repo_answer.asks_for_no_repo_yet(main_part):
        return {"kind": "unresolved", "why": f"owner deferred, asked back or made an exception: {other_body[:100]}"}
    choice, unclear = _read(main_part, exception)
    if choice is None and not exception and not unclear and not _read(main_part, True)[1]:
        choice, _ = _read(aside)
    if choice is not None:
        return choice

    if _OPEN_OR_DEFER_RE.search(other_body):
        return {"kind": "unresolved", "why": f"owner deferred or asked back: {other_body[:100]}"}

    return {"kind": "unresolved", "why": f"could not map reply to a repo: {other_body[:100]}"}


def _bootstrap_empty_repo(dest: str, name: str, runner, log_fn=None) -> str:
    """If a newly created repo has no HEAD commit yet, make an initial README commit and push so worktrees work.

    Returns `""` on success (HEAD exists), or an error string if the repo remains unborn (review M4).
    """
    logger = log_fn or (lambda _m: None)
    head = runner(["git", "-C", dest, "rev-parse", "--verify", "HEAD"], capture_output=True, text=True, timeout=15)
    if getattr(head, "returncode", 1) == 0:
        return ""
    readme = os.path.join(dest, "README.md")
    if not os.path.exists(readme):
        with open(readme, "w", encoding="utf-8") as f:
            f.write(f"# {name}\n")
    runner(["git", "-C", dest, "add", "README.md"], capture_output=True, text=True, timeout=15)
    c = runner(["git", "-C", dest, "commit", "-m", "Initial commit"], capture_output=True, text=True, timeout=30)
    if getattr(c, "returncode", 1) != 0:
        # Retry once with fallback identity in case systemd/headless env has no global git user.name/email
        c = runner(
            ["git", "-C", dest, "-c", "user.name=Chief", "-c", "user.email=chief@rig.local",
             "commit", "-m", "Initial commit"],
            capture_output=True, text=True, timeout=30,
        )
        if getattr(c, "returncode", 1) != 0:
            err = (getattr(c, "stderr", "") or getattr(c, "stdout", "") or "git commit failed").strip()[:160]
            return f"failed to initialize empty repo {name}: {err}"
    p = runner(["git", "-C", dest, "push", "-u", "origin", "HEAD"], capture_output=True, text=True, timeout=30)
    if getattr(p, "returncode", 1) != 0:
        logger(f"missing-repo bootstrap push warning for {name}: {(getattr(p, 'stderr', '') or '')[:160]}")
    return ""


def materialize_repo_choice(
    choice: dict,
    *,
    repo_root: str | None = None,
    gh_bin: str = "gh",
    run_fn=None,
    git_top_fn=None,
    clone_timeout: float = DEFAULT_CLONE_TIMEOUT_S,
    log_fn=None,
) -> tuple[str, str]:
    """Execute a resolved choice (`local`, `clone_github`, `clone_gitlab`, `create_private`).

    Returns `(resolved_local_path, error_message)`. On success `error_message == ""`.
    """
    kind = str(choice.get("kind") or "")
    root = os.path.expanduser(repo_root or DEFAULT_REPOS_ROOT)
    runner = run_fn or subprocess.run
    top_fn = git_top_fn or (lambda p: _git_top(p, repo_root=root))

    if kind == "local":
        p = os.path.expanduser(str(choice.get("path") or ""))
        top = top_fn(p)
        return (top, "") if top else ("", f"local path is not a git repo: {p}")

    dest = os.path.expanduser(str(choice.get("dest") or ""))
    if not dest or not _safe_within_root(dest, root):
        return "", f"unsafe destination path: {dest}"

    if kind == "clone_github":
        slug = mc_pr_owners.github_slug(str(choice.get("slug") or "").strip())
        if not _SAFE_GITHUB_SLUG_RE.match(slug) or ".." in slug:
            return "", f"invalid GitHub slug: {slug}"
        if os.path.isdir(dest):
            top = top_fn(dest)
            if top:
                return top, ""
            return "", f"destination exists and is not a git repo: {dest}"
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        r = runner([gh_bin, "repo", "clone", slug, dest], capture_output=True, text=True, timeout=clone_timeout)
        if getattr(r, "returncode", 1) != 0:
            return "", f"gh repo clone {slug} failed: {(r.stderr or r.stdout or '').strip()[:200]}"
        top = top_fn(dest)
        return (top, "") if top else ("", f"cloned repo not valid git checkout: {dest}")

    if kind == "clone_gitlab":
        slug = str(choice.get("slug") or "").strip()
        if not _SAFE_GITLAB_SLUG_RE.match(slug) or ".." in slug:
            return "", f"invalid GitLab project path: {slug}"
        clone_url = f"gitlab-rig:{slug}.git"
        if os.path.isdir(dest):
            top = top_fn(dest)
            if top:
                return top, ""
            return "", f"destination exists and is not a git repo: {dest}"
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        r = runner(["git", "clone", "--", clone_url, dest], capture_output=True, text=True, timeout=clone_timeout)
        if getattr(r, "returncode", 1) != 0:
            return "", f"git clone {clone_url} failed: {(r.stderr or r.stdout or '').strip()[:200]}"
        top = top_fn(dest)
        return (top, "") if top else ("", f"cloned GitLab repo not valid git checkout: {dest}")

    if kind == "clone_remote_local":
        host = str(choice.get("host") or "").strip()
        rpath = str(choice.get("remote_path") or "").strip()
        if not host or not _SAFE_SSH_HOST_RE.match(host) or not _SAFE_REMOTE_GITHUB_PATH_RE.match(rpath) or ".." in rpath:
            return "", f"invalid remote local repo: {host}:{rpath}"
        clone_url = f"{host}:{rpath}"
        if os.path.isdir(dest):
            top = top_fn(dest)
            if top:
                return top, ""
            return "", f"destination exists and is not a git repo: {dest}"
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        r = runner(["git", "clone", "--", clone_url, dest], capture_output=True, text=True, timeout=clone_timeout)
        if getattr(r, "returncode", 1) != 0:
            return "", f"git clone {clone_url} failed: {(r.stderr or r.stdout or '').strip()[:200]}"
        top = top_fn(dest)
        return (top, "") if top else ("", f"cloned peer repo not valid git checkout: {dest}")

    if kind == "create_private":
        slug = mc_pr_owners.github_slug(str(choice.get("slug") or "").strip())
        name = str(choice.get("name") or slug.split("/")[-1]).strip()
        if "/" in slug:
            if not _SAFE_GITHUB_SLUG_RE.match(slug) or ".." in slug:
                return "", f"invalid new repo slug: {slug}"
        elif not _SAFE_REPO_NAME_RE.match(slug) or ".." in slug:
            return "", f"invalid new repo name: {slug}"
        if os.path.isdir(dest):
            top = top_fn(dest)
            if top:
                head = runner(["git", "-C", top, "rev-parse", "--verify", "HEAD"], capture_output=True, text=True, timeout=15)
                if getattr(head, "returncode", 1) == 0:
                    return "", f"destination already exists as an existing repo: {dest}"
                boot_err = _bootstrap_empty_repo(top, name, runner, log_fn=log_fn)
                return ("", boot_err) if boot_err else (top, "")
            return "", f"destination exists and is not a git repo: {dest}"
        parent = os.path.dirname(dest)
        os.makedirs(parent, exist_ok=True)
        # Always --private (AGENTS.md: Example Org and auto-created repos are never public).
        r = runner([gh_bin, "repo", "create", slug, "--private", "--clone"],
                   cwd=parent, capture_output=True, text=True, timeout=clone_timeout)
        if getattr(r, "returncode", 1) != 0:
            return "", f"gh repo create {slug} --private failed: {(r.stderr or r.stdout or '').strip()[:200]}"
        if not os.path.isdir(dest):
            alt = os.path.join(parent, name)
            if os.path.isdir(alt):
                dest = alt
        top = top_fn(dest)
        if not top:
            return "", f"created repo not found at {dest}"
        boot_err = _bootstrap_empty_repo(top, name, runner, log_fn=log_fn)
        if boot_err:
            return "", boot_err
        if log_fn and mc_pr_owners.archived_example_org(slug):
            log_fn(f"{slug} is new: add it to DEFAULT_OWNERS in kit/bin/mc_pr_owners.py, else its PRs do not update cards")
        return top, ""

    return "", f"unsupported choice kind: {kind}"


def _write_task_repo_none(tp: str) -> None:
    """Set or replace any `Repo:` line in task file `tp` with `Repo: none` (review H4)."""
    if not tp or not os.path.exists(tp):
        return
    try:
        raw_t = open(tp, encoding="utf-8", errors="replace").read()
        if re.search(r"(?im)^\s*[-*]?\s*repo\s*:.*$", raw_t):
            new_t = re.sub(r"(?im)^\s*[-*]?\s*repo\s*:.*$", "Repo: none", raw_t)
        else:
            new_t = "Repo: none\n" + raw_t
        with open(tp, "w", encoding="utf-8") as f:
            f.write(new_t)
    except OSError:
        pass


def _transition_to_planned_and_clear(
    cid: str,
    c: dict,
    note: str,
    mc_bin: str,
    runner,
    logger,
    withdraw: bool = False,
) -> bool:
    """Move card to `planned` FIRST, then clear `q` and `action` (review C1: `kit/bin/mc` refuses `action -` while waiting).
    The note is written in full: the ledger entry with the only other copy goes away. `withdraw`: nobody answered, so the lock
    side of mc refuses a card that the owner parked or answered meanwhile, and a question link that is not the one of `c`."""
    states = "waiting,planned" if withdraw else "waiting,partial,open,blocked,planned,backlog"
    guard = ["--unless-parked", "--not-reopened-after", str(int(time.time() * 1000))] if withdraw else []
    if c.get("s") in ("waiting", "partial", "open", "blocked", "planned", "backlog"):
        rs = runner(
            [mc_bin, "set", cid, "planned", note, "--from", states, *guard],
            capture_output=True, text=True, timeout=30,
        )
        if getattr(rs, "returncode", 1) != 0:
            logger(f"missing-repo apply {cid}: mc set planned failed: {(getattr(rs, 'stderr', '') or getattr(rs, 'stdout', '')).strip()[:200]}")
            return False
    expect = ["--expect", str(c.get("q") or "").strip()] if withdraw else []
    rq = runner([mc_bin, "q", cid, "-", *expect], capture_output=True, text=True, timeout=30)
    if getattr(rq, "returncode", 1) != 0:
        logger(f"missing-repo apply {cid}: mc q - failed: {(getattr(rq, 'stderr', '') or getattr(rq, 'stdout', '')).strip()[:200]}")
        return False
    ra = runner([mc_bin, "action", cid, "-"], capture_output=True, text=True, timeout=30)
    if getattr(ra, "returncode", 1) != 0:
        logger(f"missing-repo apply {cid}: mc action - failed: {(getattr(ra, 'stderr', '') or getattr(ra, 'stdout', '')).strip()[:200]}")
        return False
    return True


def apply_missing_repo_answers(
    cards: list[dict],
    led: dict,
    *,
    dry_run: bool = False,
    limit: int = DEFAULT_APPLY_LIMIT,
    budget_s: float = DEFAULT_STEP_BUDGET_S,
    asks_path: str | None = None,
    mc_bin: str = "mc",
    repo_root: str | None = None,
    state_dir: str | None = None,
    stacks_file: str | None = None,
    default_owner: str = "",
    gh_bin: str = "gh",
    catalog: list[dict] | None = None,
    catalog_fn=None,
    run_fn=None,
    git_top_fn=None,
    task_path_fn=None,
    log_fn=None,
    clone_timeout: float = DEFAULT_CLONE_TIMEOUT_S,
) -> list[dict]:
    """Apply owner answers to missing-repo ask menus: clone/create if needed, set `repo`, clear hold -> `planned`."""
    if not led:
        return []
    t_start = time.monotonic()
    by_id = {c.get("id"): c for c in (cards or ()) if isinstance(c, dict) and c.get("id")}
    runner = run_fn or subprocess.run
    logger = log_fn or (lambda _msg: None)
    loaded_catalog = catalog
    applied: list[dict] = []
    processed = 0

    for cid in list(led.keys()):
        if processed >= limit:
            break
        if budget_s > 0 and (time.monotonic() - t_start) >= budget_s:
            logger(f"missing-repo apply: wall-clock budget ({budget_s:.0f}s) reached; deferring remaining answers")
            break
        c = by_id.get(cid)
        if not c or c.get("s") in ("done", "running"):
            continue
        entry = led.get(cid) or {}
        mid = str(entry.get("menuId") or "")
        qid = str(entry.get("qid") or "")
        if not mid and not qid:
            continue
        try:
            ans = find_menu_answer(asks_path, menu_id=mid, qid=qid, card_id=cid)
            if not ans:
                continue
            if ans.get("menuId") and ans["menuId"] == entry.get("handledMenuId"):
                continue

            first_text = str((ans.get("texts") or [""])[0])
            if loaded_catalog is None and not _matches_option_label(first_text, entry):
                loaded_catalog = (catalog_fn or (lambda: load_repo_catalog(repo_root=repo_root, state_dir=state_dir)))()

            choice = resolve_owner_answer(
                ans["texts"], entry,
                catalog=loaded_catalog,
                repo_root=repo_root,
                stacks_file=stacks_file,
                default_owner=default_owner,
                git_top_fn=git_top_fn,
            )
            kind = choice.get("kind")

            if kind == "unresolved":
                if not dry_run:
                    # Keep askedMs intact so attempt increments and saysNew prefix is preserved on re-prompt (review L3)
                    entry["handledMenuId"] = ans.get("menuId") or mid
                    entry["lastUnresolved"] = choice.get("why") or "unresolved"
                logger(f"missing-repo answer for {cid} unresolved ({choice.get('why')}): will re-prompt")
                continue

            if dry_run:
                applied.append({"card": cid, "dryRun": True, "choice": choice})
                processed += 1
                continue

            processed += 1
            if kind == "repoless":
                # Clear broken repo field first so repo_choice() doesn't fail before checking Repo: none (review H4)
                if str(c.get("repo") or "").strip():
                    rc_clr = runner([mc_bin, "field", cid, "repo", "-"], capture_output=True, text=True, timeout=30)
                    if getattr(rc_clr, "returncode", 1) != 0:
                        logger(f"missing-repo apply {cid}: mc field repo - failed")
                        continue
                tp = task_path_fn(c) if task_path_fn else None
                if tp:
                    _write_task_repo_none(tp)
                prev_note = str(entry.get("prevNote") or "").strip()
                note = (f"Repo: none. {prev_note}".strip() if prev_note else "Repo: none (owner confirmed repoless)")
                if not _transition_to_planned_and_clear(cid, c, note, mc_bin, runner, logger):
                    continue
                c["s"] = "planned"
                c["n"] = note
                c.pop("repo", None)
                c.pop("q", None)
                c.pop("action", None)
                c.pop("queued", None)
                led.pop(cid, None)
                applied.append({"card": cid, "kind": "repoless"})
                continue

            try:
                resolved_path, err = materialize_repo_choice(
                    choice, repo_root=repo_root, gh_bin=gh_bin, run_fn=runner,
                    git_top_fn=git_top_fn, clone_timeout=clone_timeout, log_fn=logger,
                )
            except (OSError, subprocess.SubprocessError) as e:  # a clone timeout or no `gh`: the same as a failed clone
                resolved_path, err = "", f"{type(e).__name__}: {e}"
            if err or not resolved_path:
                logger(f"missing-repo apply FAILED for {cid} ({kind}): {err}")
                entry["handledMenuId"] = ans.get("menuId") or mid
                entry["lastError"] = err[:200]
                continue

            rf = runner([mc_bin, "field", cid, "repo", resolved_path], capture_output=True, text=True, timeout=30)
            if getattr(rf, "returncode", 1) != 0:
                logger(f"missing-repo apply {cid}: mc field repo failed: {(rf.stderr or rf.stdout or '').strip()[:200]}")
                continue
            prev_note = str(entry.get("prevNote") or "").strip()
            disp = _short_path(resolved_path)
            note = prev_note if prev_note else f"Owner selected repo {disp}"
            if not _transition_to_planned_and_clear(cid, c, note, mc_bin, runner, logger):
                continue
            c["s"] = "planned"
            c["n"] = note
            c["repo"] = resolved_path
            c.pop("q", None)
            c.pop("action", None)
            c.pop("queued", None)
            led.pop(cid, None)
            logger(f"missing-repo resolved {cid} ({kind}) -> {disp}")
            applied.append({"card": cid, "kind": kind, "repo": resolved_path})
        except Exception as e:  # noqa: BLE001 — isolate per-card errors so remaining answers apply (review C2)
            logger(f"missing-repo apply error for {cid}: {type(e).__name__}: {str(e)[:200]}")

    return applied


# ---------------------------------------------------------------- mc-unblock / heal helper

def _menu_answer(asks_path, cid: str, entry: dict) -> dict | None:
    return find_menu_answer(asks_path, menu_id=str(entry.get("menuId") or ""), qid=str(entry.get("qid") or ""), card_id=cid)


def owner_answered(asks_path, cid: str, entry: dict) -> bool:
    """True when the owner answered this which-repo question, also when the answer could not be used yet (a clone that
    failed) and the question was posted again. True when asks.json cannot be read: an answer could be there."""
    if entry.get("handledMenuId") or entry.get("ownerAnswered") or read_asks(asks_path) is None:
        return True
    return bool(_menu_answer(asks_path, cid, entry))


def _waits_on_own_menu(c: dict, entry: dict) -> bool:
    """True when the card waits on the which-repo menu of its ledger entry, not on another question. "planned": an `mc` call
    failed halfway through its release."""
    mid = str((entry or {}).get("menuId") or "")
    return bool(mid) and c.get("s") in ("waiting", "planned") and _discord_msg_id(c.get("q")) == mid


def _note_before_ask(entry: dict, c: dict) -> str:
    """The note of the card without the text of the ask. The ask wrote at most 400 characters of the old note; the ledger
    has all of it. Text that somebody added to the note since then stays."""
    old, now = str(entry.get("prevNote") or "").strip(), str(c.get("n") or "")
    asked = f"{MISSING_REPO_NOTE_PREFIX} {old}".strip()[:400].strip()
    return now.replace(asked if asked in now else MISSING_REPO_NOTE_PREFIX, old if asked in now else "", 1).strip()


def _card_unchanged(cid: str, c: dict, mc_bin: str, runner) -> bool:
    """True when the live card still has the state, note and question link of `c`, and no unread owner reply or owner park."""
    try:
        live = json.loads(runner([mc_bin, "get", cid], capture_output=True, text=True, timeout=30).stdout)
        return all(str(live.get(k) or "") == str(c.get(k) or "") for k in ("s", "n", "q", "queued", "parkedBy"))
    except (AttributeError, OSError, TypeError, ValueError, subprocess.SubprocessError):
        return False


def release_defaulted_asks(cards, led, resolve_fn, stacks, *, stack_of=None, holds=None, asks_path=None, dry_run=False, mc_bin="mc",
                           run_fn=None, task_path_fn=None, log_fn=None) -> list[str]:
    """Card gr-repo-always-os: a card of an "always" stack (`stacks`) that still waits on its own which-repo menu now has a
    repo, so it goes back to planned with its old note and without the question. missing_repo_due only drops the ledger entry,
    and nothing else moves a waiting card. A question with an owner answer is never released: apply_missing_repo_answers
    handles it, and always_default leaves the card to the normal routing (REPO_ANSWERED). The menu in Discord stays under the close rule of the bot. Returns the ids."""
    logger, runner, out = log_fn or (lambda _msg: None), run_fn or subprocess.run, []
    by_id = {c.get("id"): c for c in cards or () if isinstance(c, dict) and c.get("id")}
    for cid, entry in list((led or {}).items()):
        c = by_id.get(cid)
        stack = mc_stack_repos.routing_stack(c, stack_of(c) if stack_of else str(c.get("stack") or c.get("area") or "")) if c else ""
        if stack not in stacks or not _waits_on_own_menu(c, entry) or _card_manually_held(c, holds):
            continue
        try:
            if owner_answered(asks_path, cid, entry):
                continue
            before = {**c, "s": "planned", "n": _note_before_ask(entry, c)}
            tp = task_path_fn(c) if task_path_fn else None
            text = ""
            if tp and os.path.exists(tp):
                with open(tp, encoding="utf-8", errors="replace") as f:
                    text = f.read(200_000)
            repo, _how = resolve_fn(before, text, stack)
            if not repo:
                continue
            note = before["n"] or f"Repo {_short_path(repo)} is the default of {stack}: no question needed"
            if not dry_run:
                if not _card_unchanged(cid, c, mc_bin, runner):  # `cards` was read at the start of the run
                    logger(f"missing-repo release {cid}: the card changed meanwhile; next run")
                    continue
                if not _transition_to_planned_and_clear(cid, c, note, mc_bin, runner, logger, withdraw=True):
                    continue
                c.update(s="planned", n=note)
                for k in ("q", "action", "queued"):
                    c.pop(k, None)
                led.pop(cid, None)
                logger(f"missing-repo question of {cid} withdrawn: {_short_path(repo)} is the default")
            out.append(cid)
        except Exception as e:  # noqa: BLE001 - one card never stops the others
            logger(f"missing-repo release error for {cid}: {type(e).__name__}: {str(e)[:200]}")
    return out


def _task_declares_repo_or_none(tp: str | None, repo_root: str | None = None, git_top_fn=None) -> bool:
    if not tp or not os.path.exists(tp):
        return False
    try:
        text = open(tp, encoding="utf-8", errors="replace").read(200_000)
    except OSError:
        return False
    none_src = re.sub(r"(?s)```.*?```", "", text)
    if re.search(r"(?im)^\s*[-*]?\s*repo\s*:\s*`?(?:none|n/a|-)`?(?:\s|$|\(|[,.;)])", none_src):
        return True
    top_fn = git_top_fn or (lambda p: _git_top(p, repo_root=repo_root))
    for raw in re.findall(r"(?im)^\s*[-*]?\s*repo\s*:\s*`?([~/][^\s`]+)", text):
        if "-wt-" not in raw and top_fn(os.path.expanduser(raw.rstrip(".,);:"))):
            return True
    return False


def heal_missing_repos(
    traces: dict,
    inp: dict,
    led: dict,
    *,
    dry: bool = False,
    limit: int = 5,
    asks_path: str | None = None,
    post_url: str = "http://127.0.0.1:47821/post",
    channel_id: str = CHIEF_ID,
    mc_bin: str = "mc",
    repo_root: str | None = None,
    state_dir: str | None = None,
    stacks_file: str | None = None,
    catalog: list[dict] | None = None,
    catalog_fn=None,
    post_fn=None,
    run_fn=None,
    git_top_fn=None,
    task_path_fn=None,
    log_fn=None,
) -> tuple[int, int]:
    """Called by `mc-unblock` (`--heal` and `--all`) so no `repo`-gated trace ever stays floating.

    Returns `(applied_count, asked_count)`.
    """
    cards = list((inp or {}).get("cards") or [])
    now_ms = int((inp or {}).get("now") or int(time.time() * 1000))
    applied = apply_missing_repo_answers(
        cards, led,
        dry_run=dry,
        asks_path=asks_path,
        mc_bin=mc_bin,
        repo_root=repo_root,
        state_dir=state_dir,
        stacks_file=stacks_file,
        catalog=catalog,
        catalog_fn=catalog_fn,
        run_fn=run_fn,
        git_top_fn=git_top_fn,
        task_path_fn=task_path_fn,
        log_fn=log_fn,
    )
    applied_ids = {r["card"] for r in applied if isinstance(r, dict) and r.get("card")}
    by_id = {c.get("id"): c for c in cards if isinstance(c, dict) and c.get("id")}
    top_fn = git_top_fn or (lambda p: _git_top(p, repo_root=repo_root))
    _note_repo_none = re.compile(r"(?im)^\s*[-*]?\s*repo\s*:\s*`?(?:none|n/a|-)`?(?:\s|$|\(|[,.;)])")

    def _has_resolved_repo(c: dict) -> bool:
        raw_repo = str(c.get("repo") or "").strip()
        if raw_repo and top_fn(os.path.expanduser(raw_repo)):
            return True
        tp = task_path_fn(c) if task_path_fn else None
        if tp and os.path.exists(tp):
            return _task_declares_repo_or_none(tp, repo_root=repo_root, git_top_fn=top_fn)
        return bool(_note_repo_none.search(str(c.get("n") or "")))

    skipped: list[tuple[str, str]] = []
    for cid, tr in (traces or {}).items():
        if cid in applied_ids:
            continue
        c = by_id.get(cid) or {}
        if _has_resolved_repo(c):
            continue
        for g in (tr.get("gates") or []):
            if g.get("rule") == "repo":
                skipped.append((cid, str(g.get("reason") or "no repo")))
                break

    holds, always = set((inp or {}).get("holds") or ()), mc_stack_repos.always_stacks()

    def stack_name(c: dict) -> str:  # the area "example org" is the stack "example-org"
        raw = str(c.get("stack") or c.get("area") or "")
        slug = raw.strip().lower().replace(" ", "-")
        return slug if slug in always else raw

    # In mc-unblock, only re-ask cards that are still repo-gated in traces, or still `waiting` in our ledger
    # (review H5 + R2 M5: never override manually fixed cards in planned/backlog/partial, and honor holds).
    def _unblock_resolve(c, text, stack):
        if _has_resolved_repo(c):
            return "/tmp", "resolved"
        tr = (traces or {}).get(c.get("id")) or {}
        if any(g.get("rule") == "repo" for g in (tr.get("gates") or [])):
            return None, "repo gate in trace"
        if stack in always and not owner_answered(asks_path, str(c.get("id")), led.get(c.get("id")) or {}):
            return "/tmp", "stack default"  # the scheduler withdraws the question (release_defaulted_asks)
        if c.get("id") in led and c.get("s") == "waiting" and not _card_manually_held(c, holds):
            return None, str((led.get(c.get("id")) or {}).get("reason") or "no repo")
        return "/tmp", "not-repo-gated"

    due = missing_repo_due(
        cards, skipped,
        {"stackOf": stack_name, "waits": {}, "holds": holds},
        led, now_ms,
        asks_path=asks_path,
        resolve_fn=_unblock_resolve,
        task_path_fn=task_path_fn,
        keep_stacks=always,
    )
    asked = ask_missing_repo(
        due, led,
        dry_run=dry,
        limit=limit,
        post_url=post_url,
        channel_id=channel_id,
        mc_bin=mc_bin,
        repo_root=repo_root,
        state_dir=state_dir,
        stacks_file=stacks_file,
        catalog=catalog,
        catalog_fn=catalog_fn,
        post_fn=post_fn,
        run_fn=run_fn,
        now_ms_fn=lambda: now_ms,
        log_fn=log_fn,
        task_path_fn=task_path_fn,
    )
    return len(applied), len(asked)


def load_ledger(state_dir: str) -> dict:
    p = os.path.join(state_dir, LEDGER_NAME)
    d = _read_json(p, {})
    return d if isinstance(d, dict) else {}


def save_ledger(state_dir: str, led: dict) -> bool:
    return _atomic_write_json(os.path.join(state_dir, LEDGER_NAME), led)
