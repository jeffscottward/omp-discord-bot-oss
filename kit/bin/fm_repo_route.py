"""Shared multi-repo routing helpers for kit/bin/fm and scripts/fm-autogrind.

Card fix-overseer-card-repo-routing (2026-12-03): keeps target-phrase,
negative/exclusion-phrase, and multi-repo disambiguation rules in one module so
`fm add --why-not-fixed other-repo:` (`derive_place`) and `fm-autogrind`
(`repo_choice`, `explicit_repo_phrase`) never drift.
"""

import os
import re

_REPO_NAME = r"[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*"
_PATH_PREFIX = r"(?:(?P<gh_root>(?:~|/[\w.-]+(?:/[\w.-]+)*?)/Github/)(?:(?P<cat>[\w.-]+)/)?)"
_BOUNDARY_AFTER = r"(?!(?:[\w-]|\.[a-z0-9]))"
_NON_NAMESPACE_DIRS = frozenset({
    "app", "apps", "artifacts", "assets", "bin", "config", "data", "dist", "doc", "docs",
    "infra", "kit", "lib", "out", "packages", "pkg", "plans", "public", "reports",
    "script", "scripts", "src", "static", "tasks", "test", "tests", "tmp", "tools", "web",
})
_TARGET_TOKEN = rf"(?<![\w/.@!-])`?(?:(?P<prefix>{_PATH_PREFIX})|(?P<ns>[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*)/)?(?P<name>{_REPO_NAME})`?{_BOUNDARY_AFTER}"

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
    r"\b(?:"
    r"(?:lives?|sits?)\s+in\s+|belongs?\s+(?:in|to)\s+|(?:target\s+)?repo(?:\s+is\s+|:\s*)"
    r"|(?:into|edit|update|wire|add|put|sync|commit|push|change|modify|patch|fix|create|migrate|write)\b(?:(?!\.\s)[^\n;]){0,120}?"
    r"`?(?<![\w/])[\w./-]*\.(?:ya?ml|json|toml|py|ts|js|sh|md)`?\s+(?:in|into|of|under|inside)\s+"
    r")"
    r"(?:all\s+)?(?:the\s+)?(?:rig[- ]only\s+)?(?:gitlab\s+)?(?:repo\s+)?"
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
def _resolve_match(m, idx, path_map=None):
    """Resolve regex match `m` to a repo path via original-case `path_map` or lowercased exact `idx`.

    For `~/Github/<cat>/<name>`, checks the two-segment path first and falls back to the top-level
    repo (`~/Github/<cat>`) so `~/Github/<top-repo>/<subpath>` resolves to `<top-repo>`. When a
    `Github/` prefix is present without `path_map`, compares relative paths under `Github/` so
    mismatched categories or subpaths of uncloned repos never match an unrelated repo by basename.
    """
    raw_name = m.group("name")
    name = raw_name.lower()
    gd = m.groupdict()
    prefix = gd.get("prefix")
    gh_root = gd.get("gh_root")
    cat = gd.get("cat")
    ns = gd.get("ns")
    if prefix:
        full = _norm(prefix + raw_name)
        top_full = _norm(gh_root + cat) if (gh_root and cat) else ""
        if path_map:
            if full in path_map:
                return path_map[full]
            if top_full and top_full in path_map:
                return path_map[top_full]
            return None
        two_seg_rel = f"{cat}/{raw_name}".lower() if cat else name
        hit = idx.get(name)
        if hit and (_norm(hit) == full or (cat and _ends_with_rel(hit, two_seg_rel)) or _gh_rel(hit) == two_seg_rel):
            return hit
        if cat:
            cat_hit = idx.get(cat.lower())
            if cat_hit and (_norm(cat_hit) == top_full or _gh_rel(cat_hit) == cat.lower()):
                return cat_hit
        return None
    if ns:
        ns_l = ns.lower()
        ns_first = ns_l.split("/", 1)[0]
        if ns_first in idx:
            if "/" not in ns_l and name in idx and name not in _NON_NAMESPACE_DIRS and idx[ns_first] != idx[name]:
                return None  # reject slash-separated candidate comparison like `repo-a/repo-b`
            return idx[ns_first]
        if ns_first in _NON_NAMESPACE_DIRS:
            return None
        return idx.get(name)
    return idx.get(name)
def find_excluded_repos(text, idx, path_map=None):
    """Set of repo paths explicitly excluded by contrast/negation or `this job's scope is` phrases."""
    out = set()
    if not text or (not idx and not path_map):
        return out
    for rx in (_CONTRAST_EXCL_RE, _CALLER_SCOPE_EXCL_RE):
        for m in rx.finditer(text):
            top = _resolve_match(m, idx, path_map=path_map)
            if top:
                out.add(top)
    return out


def strip_negative_spans(text, idx=None, path_map=None):
    """Replace negative/contrast spans that reference a known repo (or all when idx is None) with spaces."""
    if not text:
        return ""

    def repl(m):
        if idx is not None or path_map is not None:
            if not _resolve_match(m, idx or {}, path_map=path_map):
                return m.group(0)
        return " "

    out = _CONTRAST_EXCL_RE.sub(repl, text)
    out = _CALLER_SCOPE_EXCL_RE.sub(repl, out)
    return out


def _explicit_target_result(text, idx, excluded=None, generic_names=(), path_map=None):
    """Return `(repo_path, conflicted)` from Tier 1 then Tier 2 explicit target phrases.

    - Exact repo-name matching only (no partial-word fallback; `generic_names` skipped).
    - Skips negated clauses and `this/current job's scope is ...`.
    - Skips repos in `excluded`.
    - Returns `(repo, False)` only when exactly one distinct repo matches at the winning tier.
    - Returns `(None, True)` when multiple distinct repos match at the same tier (fail closed).
    """
    if not text or (not idx and not path_map):
        return None, False
    excl = set(excluded or ()) | {_norm(p) for p in (excluded or ()) if p}
    gen = set(generic_names or ())

    for rx in (_TIER1_TARGET_RE, _TIER2_TARGET_RE):
        hits = set()
        for m in rx.finditer(text):
            gd = m.groupdict()
            if gd.get("neg") or gd.get("neg2") or gd.get("caller_scope"):
                continue
            name = m.group("name").lower()
            ns_first = ((gd.get("ns") or "").lower()).split("/", 1)[0]
            if not gd.get("prefix") and not (ns_first and ns_first in idx) and name in gen:
                continue
            top = _resolve_match(m, idx, path_map=path_map)
            if top and top not in excl and _norm(top) not in excl:
                hits.add(top)
        if len(hits) == 1:
            return hits.pop(), False
        if len(hits) > 1:
            return None, True
    return None, False


def explicit_target_repo(text, idx, excluded=None, generic_names=(), path_map=None):
    """Single repo path named by an explicit target phrase, or None (fails closed on conflict)."""
    repo, _ = _explicit_target_result(
        text, idx, excluded=excluded, generic_names=generic_names, path_map=path_map
    )
    return repo


def remaining_candidates(text, candidates, caller_repo=None):
    """Return normalized candidate repo paths remaining after contrast/scope exclusions and `caller_repo`."""
    cand_set = {_norm(p) for p in (candidates or ()) if p}
    if not cand_set:
        return set()
    by_name = {}
    for p in sorted(cand_set):
        by_name.setdefault(os.path.basename(p).lower(), []).append(p)
    idx = {k: v[0] for k, v in by_name.items() if len(v) == 1}
    path_map = {p: p for p in cand_set}
    excluded = find_excluded_repos(text or "", idx, path_map=path_map)
    remaining = set(cand_set) - excluded
    if caller_repo:
        remaining.discard(_norm(caller_repo))
    return remaining


def resolve_multi_repo(text, candidates, caller_repo=None):
    """Disambiguate 1 or more candidate repo paths from `text`.

    Order:
    1. Exclude repos matched by contrast/negation/`this job's scope is` and exclude `caller_repo`.
       If 0 remain -> None (fail closed).
    2. If 1 remains -> return it.
    3. Explicit target phrase on remaining candidates -> return if 1 matches; None if conflicting.
    4. `<repo>/<subpath>` on remaining candidates (excluding negative spans and slash-separated
       candidate pairs like `repo-a/repo-b`) -> return if 1 matches.
    5. Otherwise -> None (fail closed).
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

    excluded = find_excluded_repos(text or "", idx, path_map=path_map)
    remaining = set(cand_set) - excluded
    if caller_repo:
        remaining.discard(_norm(caller_repo))

    if not remaining:
        return None
    if len(remaining) == 1:
        return remaining.pop()
    rem_idx = {k: v for k, v in idx.items() if v in remaining}
    rem_paths = {p: p for p in remaining}
    target, conflicted = _explicit_target_result(
        text or "", rem_idx, excluded=excluded, path_map=rem_paths
    )
    if target:
        return target
    if conflicted:
        return None

    stripped = strip_negative_spans(text or "", idx=idx, path_map=path_map)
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
    return None
