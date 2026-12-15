"""Shared multi-repo routing helpers for kit/bin/fm and scripts/fm-autogrind.

Card fix-overseer-card-repo-routing (2026-12-03): keeps target-phrase,
negative/exclusion-phrase, and multi-repo disambiguation rules in one module so
`fm add --why-not-fixed other-repo:` (`derive_place`) and `fm-autogrind`
(`repo_choice`, `explicit_repo_phrase`) never drift.

Card fmspawn-wrong-repo-gr-os-1214 (2026-12-14): adds remote URL parsing,
local `.git/config` remote indexing, and org + host disambiguation so checkouts
sharing a repo name under different orgs/hosts (e.g. GitHub
`ExampleOrgAltAI/example-org-os` in `~/Github/example-org/os` vs GitLab
`ExampleOrgAI/example-org-os` in `~/Github/example-org/example-org-os`) never collide.
"""

import glob
import os
import re

_REPO_NAME = r"(?:[a-z][a-z0-9]*|[0-9]+[a-z][a-z0-9]*)(?:[-_.][a-z0-9]+)*"
_PATH_PREFIX = r"(?:(?P<gh_root>(?:~|/[\w.-]+(?:/[\w.-]+)*?)/Github/)(?:(?P<cat>[\w.-]+)/)?)"
_BOUNDARY_AFTER = r"(?!(?:[\w-]|\.[a-z0-9]))"
_NON_NAMESPACE_DIRS = frozenset({
    "app", "apps", "artifacts", "assets", "bin", "config", "data", "dist", "doc", "docs",
    "infra", "kit", "lib", "out", "packages", "pkg", "plans", "public", "reports",
    "script", "scripts", "src", "static", "tasks", "test", "tests", "tmp", "tools", "web",
})
_PLATFORM_NOUNS = frozenset({
    "actions", "ci", "cd", "cli", "issue", "issues", "mr", "mrs", "org", "orgs",
    "pages", "pr", "prs", "proxy", "release", "releases", "remote", "remotes",
    "repo", "repos", "runner", "runners", "token", "tokens", "tunnel", "url", "urls",
    "webhook", "webhooks",
})
_GITHUB_RESERVED_OWNERS = frozenset({
    "about", "apps", "codespaces", "collections", "copilot", "enterprise", "events",
    "explore", "features", "issues", "login", "marketplace", "new", "notifications",
    "orgs", "pricing", "pulls", "search", "security", "settings", "signup", "sponsors",
    "topics", "trending", "users",
})
_GITHUB_WEB_SEGS = frozenset({
    "actions", "blob", "branches", "commit", "commits", "compare", "discussions",
    "graphs", "issues", "network", "packages", "pull", "pulls", "releases", "security",
    "settings", "tags", "tree", "wiki",
})
_SEG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*$")

_HOST_HINT_CORE = r"github(?:\.com)?|gitlab-rig|rig[- ]gitlab|gitlab\.com|gitlab"
_HOST_PREFIX = rf"(?:\b(?P<host_hint>{_HOST_HINT_CORE})\s+)?"
_HOST_SUFFIX = rf"(?:\s*\(\s*(?P<host_hint_after>{_HOST_HINT_CORE})\s*\))?"

_REMOTE_URL_CORE = (
    r"(?:"
    r"https?://(?:[^@\s/]+@)?(?:www\.)?(?:github|gitlab)\.com/[^\s`'\"<>()\[\],;]+"
    r"|https?://(?:[^@\s/]+@)?(?:127\.0\.0\.1|localhost|omarchy-rig[\w.-]*|[A-Za-z0-9.-]+\.ts\.net):(?:8446|8929)/[^\s`'\"<>()\[\],;]+"
    r"|https?://(?:[^@\s/]+@)?(?:127\.0\.0\.1|localhost|omarchy-rig[\w.-]*|[A-Za-z0-9.-]+\.ts\.net):\d+/[^\s`'\"<>()\[\],;]+(?:/-/[^\s`'\"<>()\[\],;]*|\.git(?![\w-]))"
    r"|https?://(?:[^@\s/]+@)?[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::\d+)?/[^\s`'\"<>()\[\],;]+\.git(?![\w-])"
    r"|ssh://git@[A-Za-z0-9._-]+(?::\d+)?/[^\s`'\"<>()\[\],;]+"
    r"|(?:git@[A-Za-z0-9._-]+|gitlab-rig):[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+"
    r")"
)
_EXTRACT_REMOTE_URL_RE = re.compile(rf"(?<![\w/.@!-]){_REMOTE_URL_CORE}", re.I)

_TARGET_TOKEN = (
    rf"{_HOST_PREFIX}(?:repo\s+)?"
    rf"(?:"
    rf"(?<![\w/.@!-])`?(?P<url>{_REMOTE_URL_CORE})`?"
    rf"|(?<![\w/.@!-])`?(?:(?P<prefix>{_PATH_PREFIX})|(?P<ns>[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*)/)?(?P<name>{_REPO_NAME})`?{_BOUNDARY_AFTER}"
    rf")"
    rf"{_HOST_SUFFIX}"
)

# Negative / contrast anchors that exclude a repo from being chosen as the target.
# Note: `without <repo>` is intentionally NOT included (it denotes a missing target repo).
# Bare `<repo> checkout|worktree|sandbox` without a negation anchor is NOT excluded.
_CONTRAST_EXCL_RE = re.compile(
    r"\b(?:outside|not(?:\s+in)?|rather\s+than|instead\s+of)\s+"
    r"(?:the\s+)?(?:current\s+)?"
    rf"{_TARGET_TOKEN}"
    r"(?:/[^\s`'\"<>()\[\],;]*)?"
    r"(?:\s+(?:checkout|worktree|sandbox|repo)\b)?",
    re.I,
)
_CALLER_SCOPE_EXCL_RE = re.compile(
    r"\b(?:this|current)\s+job'?s\s+scope\s+is\s+"
    r"(?:the\s+)?"
    rf"{_TARGET_TOKEN}"
    r"(?:/[^\s`'\"<>()\[\],;]*)?",
    re.I,
)

_NEG_CLAUSE = (
    r"(?P<neg>\b(?:does\s+not|doesn't|do\s+not|don't|is\s+not|isn't|are\s+not|aren't|"
    r"did\s+not|didn't|will\s+not|won't|cannot|can't|not|never|no\s+longer)\s+)?"
)

# Tier 1: strong target phrases (lives/sits in, belongs in/to, target repo is/:, repo is/:, or editing a file in a repo).
_TIER1_TARGET_RE = re.compile(
    rf"{_NEG_CLAUSE}"
    r"(?<![\w-])(?:"
    r"(?:lives?|sits?)\s+in\s+|belongs?\s+(?:in|to)\s+|(?P<repo_decl>(?:target\s+)?repo(?:\s+is\s+|:\s*))"
    r"|(?:into|edit|update|wire|add|put|sync|commit|push|change|modify|patch|fix|create|migrate|write)\b(?:(?!\.\s)[^\n;]){0,120}?"
    r"`?(?<![\w/])[\w./-]*\.(?:ya?ml|json|toml|py|ts|js|sh|md)`?\s+(?:in|into|of|under|inside)\s+"
    r")"
    r"(?:all\s+)?(?:the\s+)?(?:rig[- ]only\s+)?"
    rf"{_TARGET_TOKEN}(?<!\.yml)(?<!\.yaml)(?<!\.json)(?<!\.toml)(?<!\.py)(?<!\.ts)(?<!\.js)(?<!\.sh)(?<!\.md)",
    re.I,
)

# Tier 2: weaker work/scope phrases ("work is in X", "work in X", "scope is X", "items are in X").
# Captures optional `this/current job's` before `scope` and optional negation after `is/are` so they are skipped.
_TIER2_TARGET_RE = re.compile(
    rf"{_NEG_CLAUSE}"
    r"\b(?:"
    r"(?P<caller_scope>(?:this|current)\s+job'?s\s+)?scope(?:\s+is\s+|:\s*)"
    r"|work\s+in\s+"
    r"|(?:items?|changes?|fix(?:es)?|work|code|files?|this)\s+(?:is|are)\s+"
    r"(?P<neg2>(?:not|never|no\s+longer)\s+)?(?:all\s+)?(?:in|into|to|on|under|for)\s+"
    r")"
    r"(?:the\s+)?"
    rf"{_TARGET_TOKEN}",
    re.I,
)

_SUBPATH_RE = re.compile(
    rf"(?<![\w/.@-])`?(?P<name>{_REPO_NAME})/(?P<subseg>[a-z0-9._-]+)",
    re.I,
)

_GITHUB_PATH_STRIP_RE = re.compile(r"(?:~|\$HOME|\$\{HOME\}|/[\w.-]+(?:/[\w.-]+)*)/Github(?:/[^\s`'\"<>()\[\],;]*)?", re.I)
_ANY_URL_STRIP_RE = re.compile(
    r"(?:https?|ssh|git)://[^\s`'\"<>()\[\],;]+|(?:git@[A-Za-z0-9._-]+|gitlab-rig):[^\s`'\"<>()\[\],;]+",
    re.I,
)
_GITLAB_WEB_SUFFIX_RE = re.compile(
    r"/-/(?:tree|blob|merge_requests|issues|commits?|pipelines|jobs|releases|settings|wikis|branches|tags|compare|graphs|network|environments|deployments|packages|container_registry)(?:/.*)?$",
    re.I,
)
_SCP_REMOTE_RE = re.compile(
    r"^(?:(?P<user>git)@)?(?P<host>[A-Za-z0-9._-]+):(?P<path>[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+)$"
)
_URL_REMOTE_RE = re.compile(
    r"^(?P<scheme>https?|ssh)://(?:(?P<userinfo>[^@\s/]+)@)?(?P<host>[A-Za-z0-9._-]+)(?::(?P<port>\d+))?/(?P<path>[^\s?#]+)$",
    re.I,
)
_HOST_REPO_RE = re.compile(
    rf"(?:"
    rf"\b(?P<h1>{_HOST_HINT_CORE})\s+(?:repo\s+)?`?(?P<r1>{_REPO_NAME})`?(?!(?:[\w/-]|\.[a-z0-9]))"
    rf"|(?<![\w/.@!-])`?(?P<r2>{_REPO_NAME})`?\s*\(\s*(?P<h2>{_HOST_HINT_CORE})\s*\)"
    rf")",
    re.I,
)
_ORG_REPO_RE = re.compile(
    rf"{_HOST_PREFIX}(?<![\w/.@!-])`?(?P<ns>[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*)/(?P<repo>{_REPO_NAME})`?(?!(?:[\w-]|\.[a-z0-9])){_HOST_SUFFIX}",
    re.I,
)
_INLINE_REPO_SPEC_RE = re.compile(
    r"(?i)(?:^|[\n.;:(]\s*)\*?\*?(?:target\s+)?repo\*?\*?\s*:\s*(?P<val>[^\n;]+?)(?=\s*(?:;|\.(?=\s|$)|,\s|$))"
)
_FENCE_RE = re.compile(r"(?s)```.*?```")


def _norm(p):
    return os.path.realpath(os.path.expanduser(p)) if p else ""


def _gh_rel(p):
    """Lowercased relative path after `/Github/`, or '' if absent."""
    s = str(p or "").replace("\\", "/")
    m = re.search(r"/github/(.+)$", s, re.I)
    return m.group(1).strip("/").lower() if m else ""


def _ends_with_rel(p, rel):
    """True when normalized path `p` ends with `/<rel>` (case-insensitive), independent of repo root name."""
    s = str(p or "").replace("\\", "/").rstrip("/").lower()
    r = str(rel or "").strip("/").lower()
    return bool(s and r and (s.endswith("/" + r) or s == r))


def normalize_host_hint(raw):
    """Canonicalize a host hint string (`github`, `gitlab-rig`, `gitlab.com`, `gitlab`, or host)."""
    s = re.sub(r"\s+", " ", str(raw or "").strip().lower())
    if not s:
        return ""
    if s in ("github", "github.com", "www.github.com"):
        return "github"
    if s in ("gitlab-rig", "rig-gitlab", "rig gitlab"):
        return "gitlab-rig"
    if s in ("gitlab.com", "www.gitlab.com"):
        return "gitlab.com"
    if s == "gitlab":
        return "gitlab"
    return s


def host_matches(query_host, remote_host):
    """True when `remote_host` satisfies `query_host` (empty `query_host` matches any)."""
    qh = normalize_host_hint(query_host)
    if not qh:
        return True
    rh = normalize_host_hint(remote_host)
    if not rh:
        return False
    if qh == rh:
        return True
    if qh == "gitlab" and (rh in ("gitlab-rig", "gitlab.com") or rh.startswith("gitlab.")):
        return True
    return False


def _valid_seg(seg):
    return bool(seg and seg != ".." and seg != "." and _SEG_RE.fullmatch(seg))


def parse_remote_url(url):
    """Parse a git remote URL or known repo web URL into `(host_kind, org, repo)` (all lowercased), else None.

    Rejects local filesystem paths (`/path`, `./path`, `../path`, `~/path`, `file://`).
    """
    raw = str(url or "").strip().strip("`'\"<>")
    raw = raw.rstrip(".,;:!?)\"'`")
    if not raw:
        return None
    low = raw.lower()
    if low.startswith(("/", "./", "../", "~/", "file://")):
        return None
    raw = re.split(r"[?#]", raw, maxsplit=1)[0].rstrip("/")
    if not raw:
        return None

    host = ""
    port = None
    path = ""
    scheme = ""

    m_url = _URL_REMOTE_RE.match(raw)
    if m_url:
        scheme = m_url.group("scheme").lower()
        host = m_url.group("host").lower()
        port = m_url.group("port")
        path = m_url.group("path").strip("/")
    else:
        m_scp = _SCP_REMOTE_RE.match(raw)
        if not m_scp:
            return None
        user = (m_scp.group("user") or "").lower()
        host = m_scp.group("host").lower()
        if not user and host != "gitlab-rig":
            return None
        scheme = "ssh"
        path = m_scp.group("path").strip("/")

    if not path or "/" not in path:
        return None

    if host in ("github.com", "www.github.com") or host.startswith("github.") or host.startswith("github-") or host == "github":
        host_kind = "github"
    elif (
        host in ("gitlab-rig", "127.0.0.1", "localhost")
        or host.startswith("omarchy-rig")
        or (host.endswith(".ts.net") and port is not None)
    ):
        # Localhost/loopback/tailnet web URLs without a port or pointing at /reports/ are not git remotes.
        if scheme in ("http", "https") and port is None and host != "gitlab-rig":
            return None
        if scheme in ("http", "https") and (path.lower() == "reports" or path.lower().startswith("reports/")):
            return None
        host_kind = "gitlab-rig"
    elif host in ("gitlab.com", "www.gitlab.com"):
        host_kind = "gitlab.com"
    else:
        if scheme in ("http", "https") and "." not in host:
            return None
        host_kind = host

    if host_kind == "github":
        segs = [s for s in path.split("/") if s]
        if len(segs) < 2:
            return None
        if segs[0].lower() in _GITHUB_RESERVED_OWNERS:
            return None
        if len(segs) > 2 and segs[2].lower() not in _GITHUB_WEB_SEGS:
            return None
        org = segs[0].lower()
        repo = segs[1].lower()
    else:
        path = _GITLAB_WEB_SUFFIX_RE.sub("", path).strip("/")
        if "/" not in path:
            return None
        org, repo = path.rsplit("/", 1)
        org = org.strip("/").lower()
        repo = repo.lower()

    if repo.endswith(".git"):
        repo = repo[:-4]
    if not org or not repo:
        return None
    if not _valid_seg(repo) or not all(_valid_seg(s) for s in org.split("/")):
        return None
    return host_kind, org, repo


def extract_remote_urls(text):
    """Return list of `(start, end, host_kind, org, repo)` for known git/repo URLs in `text`."""
    if not text:
        return []
    out = []
    for m in _EXTRACT_REMOTE_URL_RE.finditer(text):
        raw = m.group(0)
        trimmed = raw.rstrip(".,;:!?)\"'`")
        if not trimmed:
            continue
        parsed = parse_remote_url(trimmed)
        if parsed:
            end = m.start() + len(trimmed)
            out.append((m.start(), end, parsed[0], parsed[1], parsed[2]))
    return out


def read_origin_remote(repo_dir):
    """Read `[remote "origin"]` `url =` from `repo_dir/.git/config` without invoking git.

    Requires `.git` to be a directory (skips worktree `.git` files). Streams up to 256 KB.
    """
    if not repo_dir:
        return None
    git_dir = os.path.join(repo_dir, ".git")
    if not os.path.isdir(git_dir):
        return None
    cfg_path = os.path.join(git_dir, "config")
    try:
        with open(cfg_path, encoding="utf-8", errors="replace") as fh:
            raw = fh.read(262_144)
    except OSError:
        return None
    in_origin = False
    for line in raw.splitlines():
        s = line.strip()
        if not s or s.startswith(("#", ";")):
            continue
        if s.startswith("["):
            in_origin = bool(re.match(r'^\[remote\s+"origin"\]$', s, re.I))
            continue
        if in_origin:
            m = re.match(r"^url\s*=\s*(.+)$", s, re.I)
            if m:
                val = m.group(1).strip()
                # Strip inline comments only outside quotes (URLs never contain unencoded `#` comments after space)
                val = re.split(r"\s+[#;]", val, maxsplit=1)[0].strip().strip("\"'")
                return parse_remote_url(val)
    return None


def build_remote_index(repo_root):
    """Return `{_norm(top): (host_kind, org, repo)}` for git repos at `repo_root/*` and `repo_root/*/*`."""
    out = {}
    if not repo_root or not os.path.isdir(repo_root):
        return out
    for pat in ("*", "*/*"):
        for d in sorted(glob.glob(os.path.join(repo_root, pat, ".git"))):
            if not os.path.isdir(d):
                continue
            top = os.path.dirname(d)
            if "-wt-" in os.path.basename(top).lower():
                continue
            parsed = read_origin_remote(top)
            if parsed:
                out[_norm(top)] = parsed
    return out


def remotes_for_paths(paths):
    """Hermetically read origin remotes only for existing local git repos in `paths`."""
    out = {}
    for p in paths or ():
        if not p:
            continue
        np = _norm(p)
        if np in out or not os.path.isdir(np):
            continue
        parsed = read_origin_remote(np)
        if parsed:
            out[np] = parsed
    return out


def _norm_remotes(remotes):
    """Normalize a remotes mapping to `{_norm(p): (host, org, repo)}` (also keeping raw path map)."""
    normed = {}
    raw_for_norm = {}
    for p, spec in (remotes or {}).items():
        if not p or not spec or len(spec) != 3:
            continue
        h, o, r = spec
        if not r:
            continue
        np = _norm(p)
        normed[np] = (normalize_host_hint(h), str(o or "").strip("/").lower(), str(r or "").strip().lower())
        raw_for_norm.setdefault(np, p)
    return normed, raw_for_norm


def _excluded_norms(excluded, remotes=None):
    out = set()
    for p in excluded or ():
        if p:
            out.add(p)
            out.add(_norm(p))
    if out and remotes:
        rem_norm, raw_for_norm = _norm_remotes(remotes)
        excl_keys = {rem_norm[np] for np in list(out) if np in rem_norm}
        if excl_keys:
            for np, spec in rem_norm.items():
                if spec in excl_keys:
                    out.add(np)
                    out.add(raw_for_norm[np])
    return out


def _resolve_grouped_candidates(groups, repo_l, excl_set):
    """Deduplicate multi-clone groups by `(r_host, r_org, r_repo)` before checking exclusions.

    Returns `(path | None, conflicted: bool, any_excluded: bool)`.
    """
    reps = []
    any_excluded = False
    for key in sorted(groups):
        paths = sorted(set(groups[key]))
        if any((p in excl_set or _norm(p) in excl_set) for p in paths):
            any_excluded = True
            continue
        if len(paths) == 1:
            reps.append(paths[0])
            continue
        exact_base = [p for p in paths if os.path.basename(p).lower() == repo_l]
        if len(exact_base) == 1:
            reps.append(exact_base[0])
        else:
            return None, True, any_excluded
    if len(reps) == 1:
        return reps[0], False, any_excluded
    if len(reps) > 1:
        return None, True, any_excluded
    return None, False, any_excluded


def resolve_remote_spec(org, repo_name, remotes, idx=None, host_hint="", excluded=None, generic_names=()):
    """Resolve `(host_hint, org, repo_name)` against local `remotes` (and remote-less `idx` fallback).

    Returns `(resolved_path | None, conflicted: bool)`:
    - Rejects any `idx[repo_name]` checkout whose known remote org or host contradicts the request.
    - Deduplicates multi-clone remotes per `(r_host, r_org, r_repo)` before checking `excluded`.
    - Never tiebreaks across distinct hosts or orgs.
    """
    org_l = str(org or "").strip("/").lower()
    repo_l = str(repo_name or "").strip().lower()
    host_l = normalize_host_hint(host_hint)
    if not repo_l:
        return None, False

    rem_norm, raw_for_norm = _norm_remotes(remotes)
    excl = _excluded_norms(excluded)

    if org_l:
        groups = {}
        for np, (rh, ro, rr) in rem_norm.items():
            if ro == org_l and rr == repo_l and host_matches(host_l, rh):
                groups.setdefault((rh, ro, rr), []).append(raw_for_norm[np])
        rep, conflicted, any_excluded = _resolve_grouped_candidates(groups, repo_l, excl)
        if rep or conflicted or any_excluded:
            return rep, conflicted
        cand = (idx or {}).get(repo_l)
        if cand and cand not in excl and _norm(cand) not in excl:
            if _norm(cand) in rem_norm:
                return None, False  # known remote org/host contradicts request -> reject
            return cand, False
        return None, False

    if host_l:
        gen = set(generic_names or ())
        if len(repo_l) < 3 or repo_l in _PLATFORM_NOUNS or repo_l in gen:
            return None, False
        exact_groups = {}
        base_groups = {}
        for np, (rh, ro, rr) in rem_norm.items():
            if not host_matches(host_l, rh):
                continue
            if rr == repo_l:
                exact_groups.setdefault((rh, ro, rr), []).append(raw_for_norm[np])
            elif os.path.basename(np).lower() == repo_l:
                base_groups.setdefault((rh, ro, rr), []).append(raw_for_norm[np])
        groups = exact_groups or base_groups
        rep, conflicted, any_excluded = _resolve_grouped_candidates(groups, repo_l, excl)
        if rep or conflicted or any_excluded:
            return rep, conflicted
        cand = (idx or {}).get(repo_l)
        if cand and cand not in excl and _norm(cand) not in excl:
            if _norm(cand) in rem_norm:
                return None, False  # known remote host contradicts request -> reject
            return cand, False
        return None, False

    return None, False


def _resolve_remote_only_prefix(ns_l, name_l, remotes, host_hint="", excluded=None):
    """Exact remote-only lookup (no `idx` fallback), walking prefixes for `<org>/<repo>/<subpath>` vs subgroups.

    Returns `(path | None, conflicted: bool, any_excluded: bool)`.
    """
    if not remotes or not ns_l or not name_l:
        return None, False, False
    rem_norm, raw_for_norm = _norm_remotes(remotes)
    if not rem_norm:
        return None, False, False
    excl = _excluded_norms(excluded)
    host_l = normalize_host_hint(host_hint)

    segs = [s for s in (ns_l.split("/") + [name_l]) if s]
    # Walk from full length down to 2 segments so 3-level GitLab subgroups (`a/b/ci-config`) beat shorter prefixes,
    # while `<org>/<repo>/<subpath>` still finds `(org, repo)`.
    for end in range(len(segs), 1, -1):
        cand_org = "/".join(segs[: end - 1])
        cand_repo = segs[end - 1]
        if cand_org.split("/", 1)[0] in _NON_NAMESPACE_DIRS:
            continue
        groups = {}
        for np, (rh, ro, rr) in rem_norm.items():
            if ro == cand_org and rr == cand_repo and host_matches(host_l, rh):
                groups.setdefault((rh, ro, rr), []).append(raw_for_norm[np])
        if groups:
            return _resolve_grouped_candidates(groups, cand_repo, excl)
    return None, False, False


def find_remote_peers(repo_name, remotes, idx=None, excluded=None):
    """Return deduplicated local checkouts matching bare `repo_name` (one per distinct `(r_host, r_org)`)."""
    repo_l = str(repo_name or "").strip().lower()
    if not repo_l:
        return []
    rem_norm, raw_for_norm = _norm_remotes(remotes)
    excl = _excluded_norms(excluded, remotes=remotes)

    # Group by exact (r_host, r_org, r_repo), preferring groups where r_repo == repo_l when non-empty.
    exact_groups = {}
    base_groups = {}
    for np, (rh, ro, rr) in rem_norm.items():
        if rr == repo_l:
            exact_groups.setdefault((rh, ro, rr), []).append(raw_for_norm[np])
        elif os.path.basename(np).lower() == repo_l:
            base_groups.setdefault((rh, ro, rr), []).append(raw_for_norm[np])
    by_spec = exact_groups or base_groups

    peers = []
    seen_norms = set()
    for key in sorted(by_spec):
        paths = sorted(set(by_spec[key]))
        if any((p in excl or _norm(p) in excl) for p in paths):
            continue
        exact_base = [p for p in paths if os.path.basename(p).lower() == repo_l]
        chosen = exact_base if len(exact_base) == 1 else paths
        for p in chosen:
            if _norm(p) not in seen_norms:
                peers.append(p)
                seen_norms.add(_norm(p))

    cand = (idx or {}).get(repo_l)
    if cand and cand not in excl and _norm(cand) not in excl:
        nc = _norm(cand)
        if nc not in rem_norm and nc not in seen_norms:
            peers.append(cand)
            seen_norms.add(nc)
    return peers


def disambiguate_by_context(text, peers, remotes):
    """Narrow colliding bare-name `peers` using org or host cues in `text`.

    Strips negative spans, `~/Github/...` paths, and all URLs first so local paths or unrelated links never leak
    `"github"`. Intersects org-narrowed and host-narrowed sets when both appear (contradiction -> unchanged).
    """
    if not text or not peers or len(peers) <= 1 or not remotes:
        return list(peers or ())
    rem_norm, _ = _norm_remotes(remotes)
    cleaned = strip_negative_spans(text)
    cleaned = _GITHUB_PATH_STRIP_RE.sub(" ", cleaned)
    cleaned = _ANY_URL_STRIP_RE.sub(" ", cleaned)
    cleaned_l = cleaned.lower()

    # 1. Org cues: match each peer's remote org with word boundaries.
    org_hits = []
    for p in peers:
        spec = rem_norm.get(_norm(p))
        if not spec:
            continue
        r_org = spec[1]
        if not r_org:
            continue
        # Match full org (or top-level org for subgroups)
        if re.search(rf"(?<![\w-]){re.escape(r_org)}(?![\w-])", cleaned_l):
            org_hits.append(p)

    # 2. Host cues: detect explicit platform words in cleaned prose (strict non-hyphenated boundaries so
    # `boat-gitlab.allow`, `gitlab-gated`, or `non-github` never trigger host cues).
    host_hints = set()
    if re.search(r"(?<![\w-])(?:gitlab-rig|rig[- ]gitlab)(?![\w-])", cleaned_l):
        host_hints.add("gitlab-rig")
    if re.search(r"(?<![\w-])gitlab\.com(?![\w-])", cleaned_l):
        host_hints.add("gitlab.com")
    no_spec_gl = re.sub(r"(?<![\w-])(?:gitlab-rig|rig[- ]gitlab|gitlab\.com)(?![\w-])", " ", cleaned_l)
    if re.search(r"(?<![\w-])gitlab(?![\w-]|\.[a-z0-9])", no_spec_gl):
        host_hints.add("gitlab")
    if re.search(r"(?<![\w-])github(?:\.com)?(?![\w-])", cleaned_l):
        host_hints.add("github")

    host_hits = None
    if host_hints:
        host_hits = [
            p for p in peers
            if _norm(p) in rem_norm and all(host_matches(hh, rem_norm[_norm(p)][0]) for hh in host_hints)
        ]

    if org_hits and host_hits is not None:
        both = [p for p in org_hits if p in host_hits]
        return both if len(both) == 1 else list(peers)
    if org_hits:
        return org_hits if len(org_hits) == 1 else list(peers)
    if host_hits is not None:
        return host_hits if len(host_hits) == 1 else list(peers)
    return list(peers)


def _merge_host_hints(h1, h2):
    """Combine prefix and suffix host hints; return `(hint, ok)` (`ok=False` on contradiction)."""
    n1 = normalize_host_hint(h1)
    n2 = normalize_host_hint(h2)
    if not n1:
        return n2, True
    if not n2:
        return n1, True
    if n1 == n2:
        return n1, True
    if n1 == "gitlab" and host_matches(n1, n2):
        return n2, True
    if n2 == "gitlab" and host_matches(n2, n1):
        return n1, True
    return "", False


def parse_repo_spec_detail(raw):
    """Parse a remote repo spec string into `((host_hint, org, repo) | None, contradicted: bool)`.

    Accepts:
    - Git/repo URLs (`https://github.com/org/repo(.git)`, `git@github.com:org/repo`, `gitlab-rig:org/repo`,
      scheme-less `github.com/org/repo`, `gitlab.com/org/repo`)
    - `[host] org/repo [(host)]` (including GitLab subgroups `org/sub/repo`, with optional backticks/quotes)
    - `<host> <repo>` or `<repo> (<host>)`
    Returns `(None, True)` when prefix/suffix/URL hosts contradict each other (e.g. `GitHub org/repo (GitLab)`).
    """
    s = str(raw or "").strip()
    if not s:
        return None, False
    s = re.sub(r"^\*+|\*+$", "", s).strip()
    # Strip trailing punctuation and unbalanced ')' from parenthesized prose like "(Repo: ExampleOrgAltAI/example-org-os)"
    s = s.rstrip(".,;:!?")
    while s.endswith(")") and s.count(")") > s.count("("):
        s = s[:-1].strip()
    # Drop trailing parenthetical notes that are NOT host hints, e.g. "(chosen by fm-autogrind ...)"
    s = re.sub(r"\s*\((?!(?:\s*(?:github(?:\.com)?|gitlab-rig|rig[- ]gitlab|gitlab\.com|gitlab)\s*\)))[^)]*\)\s*$", "", s, flags=re.I).strip()
    s = s.rstrip(".,;:!?").strip()
    # Strip matching outer quotes/backticks around the whole value (e.g. `"ExampleOrgAltAI/example-org-os".`)
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "`'\"":
        s = s[1:-1].strip()
    if not s:
        return None, False
    low = s.lower()
    if low in ("none", "n/a", "-", "tbd", "unknown") or low.startswith(("~/", "/", "./", "../")):
        return None, False

    q = r"[`'\"]?"
    # 1. URL form (possibly with leading/trailing host label like `GitHub https://...` or `` `https://...` (GitHub) ``)
    m_pref_url = re.match(
        rf"^(?:(?P<h1>{_HOST_HINT_CORE})\s+)?{q}(?P<u1>{_REMOTE_URL_CORE}){q}(?:\s*\(\s*(?P<h2>{_HOST_HINT_CORE})\s*\))?$",
        s,
        re.I,
    )
    if m_pref_url:
        parsed = parse_remote_url(m_pref_url.group("u1"))
        if not parsed:
            return None, False
        hh, ok = _merge_host_hints(m_pref_url.group("h1"), m_pref_url.group("h2"))
        if not ok or (hh and not host_matches(hh, parsed[0])):
            return None, True
        return parsed, False

    # 1b. Scheme-less `github.com/org/repo` or `gitlab.com/org/repo`
    m_schemeless = re.match(
        rf"^(?:(?P<h1>{_HOST_HINT_CORE})\s+)?{q}(?P<dom>(?:www\.)?(?:github|gitlab)\.com)/(?P<rest>[^\s`'\"]+){q}(?:\s*\(\s*(?P<h2>{_HOST_HINT_CORE})\s*\))?$",
        s,
        re.I,
    )
    if m_schemeless:
        parsed = parse_remote_url("https://" + m_schemeless.group("dom") + "/" + m_schemeless.group("rest"))
        if not parsed:
            return None, False
        hh, ok = _merge_host_hints(m_schemeless.group("h1"), m_schemeless.group("h2"))
        if not ok or (hh and not host_matches(hh, parsed[0])):
            return None, True
        return parsed, False

    # 2. `[host] org/repo [(host)]`
    m_slug = re.match(
        rf"^{_HOST_PREFIX}(?:repo\s+)?{q}(?P<ns>[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*)/(?P<repo>{_REPO_NAME})(?:\.git)?{q}{_HOST_SUFFIX}$",
        s,
        re.I,
    )
    if m_slug:
        hh, ok = _merge_host_hints(m_slug.group("host_hint"), m_slug.group("host_hint_after"))
        if not ok:
            return None, True
        ns_l = m_slug.group("ns").lower()
        repo_l = m_slug.group("repo").lower()
        if ns_l.split("/", 1)[0] in _NON_NAMESPACE_DIRS:
            return None, False
        return (hh, ns_l, repo_l), False

    # 3. `<host> <repo>` or `<repo> (<host>)`
    m_hr = re.match(
        rf"^(?:(?P<h1>{_HOST_HINT_CORE})\s+(?:repo\s+)?{q}(?P<r1>{_REPO_NAME}){q}(?:\s*\(\s*(?P<h1b>{_HOST_HINT_CORE})\s*\))?|{q}(?P<r2>{_REPO_NAME}){q}\s*\(\s*(?P<h2>{_HOST_HINT_CORE})\s*\))$",
        s,
        re.I,
    )
    if m_hr:
        if m_hr.group("h1"):
            hh, ok = _merge_host_hints(m_hr.group("h1"), m_hr.group("h1b"))
            if not ok:
                return None, True
            repo_l = m_hr.group("r1").lower()
        else:
            hh = normalize_host_hint(m_hr.group("h2"))
            repo_l = m_hr.group("r2").lower()
        if len(repo_l) < 3 or repo_l in _PLATFORM_NOUNS:
            return None, False
        return (hh, "", repo_l), False

    return None, False


def parse_repo_spec(raw):
    """Parse a remote repo spec string into `(host_hint, org, repo)` (all lowercased), else None."""
    spec, _ = parse_repo_spec_detail(raw)
    return spec


def _trim_parenthesized_repo_val(raw_val):
    """Trim trailing prose after an enclosing `)` in `(Repo: ExampleOrgAltAI/example-org-os) fix lock`."""
    depth = 0
    for idx_c, ch in enumerate(raw_val):
        if ch == "(":
            depth += 1
        elif ch == ")":
            if depth == 0:
                return raw_val[:idx_c].strip()
            depth -= 1
    return raw_val.strip()


def find_inline_repo_specs(text):
    """Extract explicit `Repo: <remote-spec>` declarations (start-of-line or inline, outside code fences).

    Returns list of `(raw_val, (host_hint, org, repo) | None)` — `None` indicates a contradictory-host spec that
    must fail closed.
    """
    if not text:
        return []
    cleaned = _FENCE_RE.sub(" ", text)
    out = []
    for m in _INLINE_REPO_SPEC_RE.finditer(cleaned):
        raw_val = _trim_parenthesized_repo_val(m.group("val").strip())
        if not raw_val or raw_val.lstrip("`'\"").startswith(("~/", "/")):
            continue
        spec, contradicted = parse_repo_spec_detail(raw_val)
        if spec:
            out.append((raw_val, spec))
        elif contradicted:
            out.append((raw_val, None))
    return out


def _resolve_match_detail(m, idx, path_map=None, remotes=None, context_text="", excluded=None, generic_names=(), mode="target"):
    """Resolve regex match `m` to `(hits: set[str], conflicted: bool, rejected: bool)`.

    `mode`: `"target"` (explicit target phrase) or `"exclude"` (exclusion/contrast phrase).
    """
    gd = m.groupdict()
    host_hint, host_ok = _merge_host_hints(gd.get("host_hint"), gd.get("host_hint_after"))
    if not host_ok:
        return set(), True, True
    rem_norm, raw_for_norm = _norm_remotes(remotes) if remotes else ({}, {})
    url_raw = gd.get("url")
    if url_raw:
        parsed = parse_remote_url(url_raw)
        if not parsed:
            return set(), False, False
        if host_hint and not host_matches(host_hint, parsed[0]):
            return set(), True, True
        if mode == "exclude":
            all_hits = {
                raw_for_norm[np] for np, (rh, ro, rr) in rem_norm.items()
                if ro == parsed[1] and rr == parsed[2] and host_matches(parsed[0], rh)
            }
            if all_hits:
                return all_hits, False, False
            cand = (idx or {}).get(parsed[2])
            if cand and _norm(cand) not in rem_norm:
                return {cand}, False, False
            return set(), False, True
        rep, conf = resolve_remote_spec(
            parsed[1], parsed[2], remotes, idx=idx, host_hint=parsed[0], excluded=excluded, generic_names=generic_names
        )
        if rep:
            return {rep}, False, False
        return set(), conf, not conf

    raw_name = gd.get("name")
    if not raw_name:
        return set(), False, False
    name = raw_name.lower()
    prefix = gd.get("prefix")
    gh_root = gd.get("gh_root")
    cat = gd.get("cat")
    ns = gd.get("ns")

    if prefix:
        full = _norm(prefix + raw_name)
        top_full = _norm(gh_root + cat) if (gh_root and cat) else ""
        if path_map:
            if full in path_map:
                return {path_map[full]}, False, False
            if top_full and top_full in path_map:
                return {path_map[top_full]}, False, False
            return set(), False, False
        two_seg_rel = f"{cat}/{raw_name}".lower() if cat else name
        hit = idx.get(name)
        if hit and (_norm(hit) == full or (cat and _ends_with_rel(hit, two_seg_rel)) or _gh_rel(hit) == two_seg_rel):
            return {hit}, False, False
        if cat:
            cat_hit = idx.get(cat.lower())
            if cat_hit and (_norm(cat_hit) == top_full or _gh_rel(cat_hit) == cat.lower()):
                return {cat_hit}, False, False
        return set(), False, False

    if ns:
        ns_l = ns.lower()
        ns_first = ns_l.split("/", 1)[0]
        # Exact 4-step order:
        # 1. Exact remote-only match in remotes (supports <org>/<repo>/<subpath> and 3-level GitLab subgroups).
        if remotes:
            if mode == "exclude":
                segs = [s for s in (ns_l.split("/") + [name]) if s]
                for end in range(len(segs), 1, -1):
                    c_org = "/".join(segs[: end - 1])
                    c_repo = segs[end - 1]
                    if c_org.split("/", 1)[0] in _NON_NAMESPACE_DIRS:
                        continue
                    all_hits = {
                        raw_for_norm[np] for np, (rh, ro, rr) in rem_norm.items()
                        if ro == c_org and rr == c_repo and host_matches(host_hint, rh)
                    }
                    if all_hits:
                        return all_hits, False, False
            else:
                rep, conf, any_excl = _resolve_remote_only_prefix(ns_l, name, remotes, host_hint=host_hint, excluded=excluded)
                if rep:
                    return {rep}, False, False
                if conf:
                    return set(), True, False
                if any_excl:
                    return set(), False, False
        # 2. Local subpath check (`ns_first in idx`).
        if ns_first in idx:
            if "/" not in ns_l and name in idx and name not in _NON_NAMESPACE_DIRS and idx[ns_first] != idx[name]:
                return set(), False, False  # reject slash-separated candidate comparison like `repo-a/repo-b`
            hit = idx[ns_first]
            if host_hint and remotes:
                spec = rem_norm.get(_norm(hit))
                if spec and not host_matches(host_hint, spec[0]):
                    return set(), False, True
            return {hit}, False, False
        # 3. Non-namespace directory guard.
        if ns_first in _NON_NAMESPACE_DIRS:
            return set(), False, False
        # 4. Unmatched org fallback (`idx[name]` only if it has no contradicting remote).
        rep, conf = resolve_remote_spec(ns_l, name, remotes, idx=idx, host_hint=host_hint, excluded=excluded, generic_names=generic_names)
        if rep:
            return {rep}, False, False
        return set(), conf, True

    # Bare repo name (optionally with host_hint).
    if host_hint:
        if mode == "exclude":
            gen = set(generic_names or ())
            if len(name) >= 3 and name not in _PLATFORM_NOUNS and name not in gen:
                exact_hits = {
                    raw_for_norm[np] for np, (rh, ro, rr) in rem_norm.items()
                    if rr == name and host_matches(host_hint, rh)
                }
                base_hits = {
                    raw_for_norm[np] for np, (rh, ro, rr) in rem_norm.items()
                    if os.path.basename(np).lower() == name and host_matches(host_hint, rh)
                }
                all_hits = exact_hits or base_hits
                if all_hits:
                    return all_hits, False, False
                cand = (idx or {}).get(name)
                if cand and _norm(cand) not in rem_norm:
                    return {cand}, False, False
            return set(), False, True
        rep, conf = resolve_remote_spec("", name, remotes, idx=idx, host_hint=host_hint, excluded=excluded, generic_names=generic_names)
        if rep:
            return {rep}, False, False
        return set(), conf, True

    if remotes:
        if mode == "exclude":
            all_hits = {
                raw_for_norm[np] for np, (rh, ro, rr) in rem_norm.items()
                if rr == name or os.path.basename(np).lower() == name
            }
            cand = (idx or {}).get(name)
            if cand and _norm(cand) not in rem_norm:
                all_hits.add(cand)
            return all_hits, False, False
        peers = find_remote_peers(name, remotes, idx=idx, excluded=excluded)
        if len(peers) > 1:
            narrowed = disambiguate_by_context(context_text, peers, remotes)
            if len(narrowed) == 1:
                return {narrowed[0]}, False, False
            return set(), True, False
        if len(peers) == 1:
            return {peers[0]}, False, False

    hit = idx.get(name)
    if hit and (not remotes or _norm(hit) not in rem_norm):
        return {hit}, False, False
    return set(), False, False


def _resolve_match(m, idx, path_map=None, remotes=None):
    """Resolve regex match `m` to a single repo path via `path_map`, `remotes`, or `idx`, else None."""
    hits, conflicted, _ = _resolve_match_detail(m, idx, path_map=path_map, remotes=remotes)
    if conflicted or len(hits) != 1:
        return None
    return next(iter(hits))


def find_excluded_repos(text, idx, path_map=None, remotes=None):
    """Set of repo paths explicitly excluded by contrast/negation or `this job's scope is` phrases."""
    out = set()
    if not text or (not idx and not path_map and not remotes):
        return out
    for rx in (_CONTRAST_EXCL_RE, _CALLER_SCOPE_EXCL_RE):
        for m in rx.finditer(text):
            hits, _, _ = _resolve_match_detail(m, idx or {}, path_map=path_map, remotes=remotes, mode="exclude")
            out.update(hits)
    if out and remotes:
        rem_norm, raw_for_norm = _norm_remotes(remotes)
        excl_keys = {rem_norm[_norm(p)] for p in list(out) if _norm(p) in rem_norm}
        for np, spec in rem_norm.items():
            if spec in excl_keys:
                out.add(raw_for_norm[np])
    return out


def strip_negative_spans(text, idx=None, path_map=None, remotes=None):
    """Replace negative/contrast spans that reference a known repo (or all when idx/path_map/remotes are None) with spaces."""
    if not text:
        return ""

    def repl(m):
        if idx is not None or path_map is not None or remotes is not None:
            hits, conf, rej = _resolve_match_detail(m, idx or {}, path_map=path_map, remotes=remotes, mode="exclude")
            if not hits and not conf and not rej:
                return m.group(0)
        return " "

    out = _CONTRAST_EXCL_RE.sub(repl, text)
    out = _CALLER_SCOPE_EXCL_RE.sub(repl, out)
    return out


def _explicit_target_result(text, idx, excluded=None, generic_names=(), path_map=None, remotes=None):
    """Return `(repo_path, conflicted)` from Tier 1 then Tier 2 explicit target phrases.

    - Exact repo-name matching only (no partial-word fallback; `generic_names` skipped for bare names).
    - Skips negated clauses and `this/current job's scope is ...`.
    - Skips repos in `excluded`.
    - Returns `(repo, False)` only when exactly one distinct repo matches at the winning tier.
    - Returns `(None, True)` when multiple distinct repos match, bare peers conflict, or an explicit
      `Repo:` / `target repo:` remote spec fails to match (fail closed).
    """
    if not text or (not idx and not path_map and not remotes):
        return None, False
    text = _FENCE_RE.sub(" ", text)
    excl = _excluded_norms(excluded)
    gen = set(generic_names or ())

    for rx in (_TIER1_TARGET_RE, _TIER2_TARGET_RE):
        hits = set()
        saw_conflict = False
        for m in rx.finditer(text):
            gd = m.groupdict()
            if gd.get("neg") or gd.get("neg2") or gd.get("caller_scope"):
                continue
            is_bare = not gd.get("url") and not gd.get("prefix") and not gd.get("ns") and not gd.get("host_hint") and not gd.get("host_hint_after")
            name = (gd.get("name") or "").lower()
            if is_bare and name in gen:
                continue
            m_hits, conf, rej = _resolve_match_detail(
                m, idx or {}, path_map=path_map, remotes=remotes, context_text=text, excluded=excl, generic_names=gen, mode="target"
            )
            if conf:
                saw_conflict = True
            if rej and gd.get("repo_decl"):
                saw_conflict = True
            for top in m_hits:
                if top and top not in excl and _norm(top) not in excl:
                    hits.add(top)
        if saw_conflict:
            return None, True
        if len(hits) == 1:
            return hits.pop(), False
        if len(hits) > 1:
            return None, True
    return None, False


def explicit_target_repo(text, idx, excluded=None, generic_names=(), path_map=None, remotes=None):
    """Single repo path named by an explicit target phrase, or None (fails closed on conflict)."""
    repo, _ = _explicit_target_result(
        text, idx, excluded=excluded, generic_names=generic_names, path_map=path_map, remotes=remotes
    )
    return repo


def _scope_remotes(remotes, allowed_norms):
    if not remotes:
        return None
    scoped = {p: spec for p, spec in remotes.items() if _norm(p) in allowed_norms}
    return scoped or None


def remaining_candidates(text, candidates, caller_repo=None, remotes=None):
    """Return normalized candidate repo paths remaining after contrast/scope exclusions and `caller_repo`."""
    cand_set = {_norm(p) for p in (candidates or ()) if p}
    if not cand_set:
        return set()
    by_name = {}
    for p in sorted(cand_set):
        by_name.setdefault(os.path.basename(p).lower(), []).append(p)
    idx = {k: v[0] for k, v in by_name.items() if len(v) == 1}
    path_map = {p: p for p in cand_set}
    scoped_rem = _scope_remotes(remotes, cand_set)
    excluded = find_excluded_repos(text or "", idx, path_map=path_map, remotes=scoped_rem)
    excl_inputs = set(excluded)
    if caller_repo:
        excl_inputs.add(_norm(caller_repo))
    excl_norms = _excluded_norms(excl_inputs, remotes=scoped_rem)
    remaining = {p for p in cand_set if p not in excl_norms}
    return remaining


def resolve_multi_repo(text, candidates, caller_repo=None, remotes=None):
    """Disambiguate 1 or more candidate repo paths from `text`.

    Order:
    1. Exclude repos matched by contrast/negation/`this job's scope is` and exclude `caller_repo`.
       If 0 remain -> None (fail closed).
    2. If 1 remains -> return it.
    3. Explicit target phrase on remaining candidates -> return if 1 matches; None if conflicting.
    4. `<repo>/<subpath>` on remaining candidates (excluding negative spans and slash-separated
       candidate pairs like `repo-a/repo-b`) -> return if 1 matches.
    5. Context org/host disambiguation across remaining candidates if `remotes` distinguishes them.
    6. Otherwise -> None (fail closed).
    """
    cand_set = {_norm(p) for p in (candidates or ()) if p}
    if not cand_set:
        return None

    # Build basename index only for unique basenames among candidates; always keep full path_map.
    by_name = {}
    for p in sorted(cand_set):
        by_name.setdefault(os.path.basename(p).lower(), []).append(p)
    idx = {k: v[0] for k, v in by_name.items() if len(v) == 1}
    path_map = {p: p for p in cand_set}
    scoped_all = _scope_remotes(remotes, cand_set)

    excluded = find_excluded_repos(text or "", idx, path_map=path_map, remotes=scoped_all)
    excl_inputs = set(excluded)
    if caller_repo:
        excl_inputs.add(_norm(caller_repo))
    excl_norms = _excluded_norms(excl_inputs, remotes=scoped_all)
    remaining = {p for p in cand_set if p not in excl_norms}

    if not remaining:
        return None
    if len(remaining) == 1:
        return remaining.pop()
    rem_idx = {k: v for k, v in idx.items() if v in remaining}
    rem_paths = {p: p for p in remaining}
    scoped_rem = _scope_remotes(remotes, remaining)
    target, conflicted = _explicit_target_result(
        text or "", rem_idx, excluded=excl_norms, path_map=rem_paths, remotes=scoped_rem
    )
    if target:
        return _norm(target)
    if conflicted:
        return None

    stripped = strip_negative_spans(text or "", idx=idx, path_map=path_map, remotes=scoped_all)
    all_basenames = set(by_name.keys())
    sub_hits = set()
    for m in _SUBPATH_RE.finditer(stripped):
        name = m.group("name").lower()
        subseg = m.group("subseg").lower()
        if subseg in all_basenames:
            continue  # reject slash-separated candidate comparison like `repo-a/repo-b`
        top = rem_idx.get(name)
        if top:
            sub_hits.add(top)
    if len(sub_hits) == 1:
        return sub_hits.pop()

    if scoped_rem:
        narrowed = disambiguate_by_context(stripped, sorted(remaining), scoped_rem)
        if len(narrowed) == 1:
            return _norm(narrowed[0])
    return None
